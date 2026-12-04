import { Types } from 'mongoose';
import { AppError } from '../../core/errors';
import { istIsoDay } from '../../utils/date';
import { SessionModel } from '../auth/models/session.model';
import { MembershipModel } from '../memberships/membership.model';
import { ShopModel } from '../shops/shop.model';
import { UserModel } from '../user/user.model';
import { SignInModel, UsageDayModel } from './activity.model';
import { deviceOf } from './areas';
import { refreshUsage, shopWork } from './work.service';

const DAY = 86_400_000;
const TOUCH_MS = 5 * 60_000;
// A screen that asks two areas at once must not write on every request.
const AREA_SWITCH_MS = 60_000;

export async function recordSignIn(userId: Types.ObjectId, ctx: { ip?: string; userAgent?: string }, at: Date): Promise<void> {
  await SignInModel.create({ userId, at, ip: ctx.ip, userAgent: ctx.userAgent });
}

interface Seen {
  _id: Types.ObjectId;
  lastActiveAt?: Date | null;
  lastArea?: string | null;
  lastAreaAt?: Date | null;
}

let seenDay = '';
const seenAreas = new Set<string>();

/** Every shop request: at most one write per 5 minutes, or when the person moves to another area. */
export function touch(shopId: Types.ObjectId, m: Seen, area: string | null, now = new Date()): void {
  const t = now.getTime();
  const stale = !m.lastActiveAt || t - m.lastActiveAt.getTime() > TOUCH_MS;
  const moved = area !== null && (area !== m.lastArea ? !m.lastAreaAt || t - m.lastAreaAt.getTime() > AREA_SWITCH_MS : !m.lastAreaAt || t - m.lastAreaAt.getTime() > TOUCH_MS);
  if (stale || moved) {
    void MembershipModel.updateOne({ shopId, _id: m._id }, { $set: { lastActiveAt: now, ...(moved ? { lastArea: area, lastAreaAt: now } : {}) } }).exec().catch(() => undefined);
    void ShopModel.updateOne({ _id: shopId }, { $max: { lastActiveAt: now } }, { timestamps: false }).exec().catch(() => undefined);
  }
  if (area === null) return;
  const day = istIsoDay(now);
  if (day !== seenDay) {
    seenDay = day;
    seenAreas.clear();
  }
  const key = `${String(shopId)}|${area}`;
  if (seenAreas.has(key)) return;
  seenAreas.add(key);
  void UsageDayModel.updateOne({ shopId, day }, { $addToSet: { areas: area }, $setOnInsert: { at: now } }, { upsert: true }).exec().catch(() => {
    seenAreas.delete(key);
  });
}

/** Once at boot, safe to repeat: shops get a last-active date, users a count and log from the sessions still kept (180 days). */
export async function backfillActivity(): Promise<{ shops: number; users: number }> {
  const missing = await ShopModel.find({ lastActiveAt: { $exists: false } }).select('_id createdAt').lean<{ _id: Types.ObjectId; createdAt?: Date }[]>();
  for (const s of missing) {
    const [m] = await MembershipModel.aggregate<{ last: Date | null }>([{ $match: { shopId: s._id } }, { $group: { _id: null, last: { $max: '$lastActiveAt' } } }]);
    await ShopModel.updateOne({ _id: s._id, lastActiveAt: { $exists: false } }, { $set: { lastActiveAt: m?.last ?? s.createdAt ?? new Date() } }, { timestamps: false });
  }
  // Each email-code sign-in starts a session family; its first session is that sign-in.
  const firsts = await SessionModel.aggregate<{ _id: string; userId: Types.ObjectId; sid: Types.ObjectId; at: Date; ip?: string; ua?: string }>([
    { $sort: { createdAt: 1 } },
    { $group: { _id: '$familyId', userId: { $first: '$userId' }, sid: { $first: '$_id' }, at: { $first: '$createdAt' }, ip: { $first: '$ip' }, ua: { $first: '$userAgent' } } },
  ]);
  if (firsts.length) {
    await SignInModel.bulkWrite(
      firsts.map((f) => ({ updateOne: { filter: { _id: f.sid }, update: { $setOnInsert: { userId: f.userId, at: f.at, ip: f.ip, userAgent: f.ua } }, upsert: true } })),
      { ordered: false },
    );
  }
  const perUser = new Map<string, { id: Types.ObjectId; n: number }>();
  for (const f of firsts) {
    const row = perUser.get(String(f.userId)) ?? { id: f.userId, n: 0 };
    row.n += 1;
    perUser.set(String(f.userId), row);
  }
  const raised = perUser.size
    ? (await UserModel.bulkWrite([...perUser.values()].map((u) => ({ updateOne: { filter: { _id: u.id }, update: { $max: { signIns: u.n } }, timestamps: false } })), { ordered: false })).modifiedCount
    : 0;
  await refreshUsage();
  return { shops: missing.length, users: raised };
}

/** The admin's view of who used a shop and how — times, devices and area names; never its bills or stock. */
export async function shopActivity(id: string, withIp: boolean, now = new Date()) {
  const shopId = new Types.ObjectId(id);
  const shop = await ShopModel.findById(shopId).select('createdAt lastActiveAt').lean<{ createdAt?: Date; lastActiveAt?: Date }>();
  if (!shop) throw AppError.notFound('Shop not found');
  const members = await MembershipModel.find({ shopId, status: { $in: ['active', 'invited', 'suspended'] } })
    .select('userId designation status joinedAt invitedAt lastActiveAt lastArea lastAreaAt')
    .lean();
  const userIds = members.map((m) => m.userId);
  const since = new Date(now.getTime() - 30 * DAY);
  const [users, history, last30, days, first, lastSeen] = await Promise.all([
    UserModel.find({ _id: { $in: userIds } }).select('name email lastLoginAt signIns').lean(),
    SignInModel.find({ userId: { $in: userIds } }).sort({ at: -1 }).limit(20).lean(),
    SignInModel.countDocuments({ userId: { $in: userIds }, at: { $gte: since } }),
    UsageDayModel.find({ shopId, day: { $gte: istIsoDay(since) } }).select('areas').lean(),
    SignInModel.findOne({ userId: { $in: userIds } }).sort({ at: 1 }).select('at').lean(),
    SignInModel.aggregate<{ _id: Types.ObjectId; ua?: string; ip?: string }>([
      { $match: { userId: { $in: userIds } } },
      { $sort: { userId: 1, at: -1 } },
      { $group: { _id: '$userId', ua: { $first: '$userAgent' }, ip: { $first: '$ip' } } },
    ]),
  ]);
  const userOf = (uid: Types.ObjectId) => users.find((u) => u._id.equals(uid));
  const tally = new Map<string, number>();
  for (const d of days) for (const a of d.areas) tally.set(a, (tally.get(a) ?? 0) + 1);
  const lastActive = members.reduce<Date | null>((max, m) => (m.lastActiveAt && (!max || m.lastActiveAt > max) ? m.lastActiveAt : max), shop.lastActiveAt ?? null);
  const people = members
    .map((m) => {
      const u = userOf(m.userId);
      const seen = lastSeen.find((s) => s._id.equals(m.userId));
      return {
        name: u?.name ?? '',
        email: u?.email ?? '',
        designation: m.designation,
        status: m.status,
        joinedAt: m.joinedAt ?? m.invitedAt ?? null,
        lastLoginAt: u?.lastLoginAt ?? null,
        signIns: u?.signIns ?? 0,
        lastActiveAt: m.lastActiveAt ?? null,
        lastArea: m.lastArea ?? null,
        lastAreaAt: m.lastAreaAt ?? null,
        device: seen ? deviceOf(seen.ua) : null,
        ip: withIp ? (seen?.ip ?? null) : null,
      };
    })
    .sort((a, b) => (b.lastActiveAt?.getTime() ?? 0) - (a.lastActiveAt?.getTime() ?? 0));
  return {
    signedUpAt: shop.createdAt ?? null,
    lastActiveAt: lastActive,
    signIns: { total: people.reduce((n, p) => n + p.signIns, 0), last30, loggedSince: first?.at ?? null },
    activeDays30: days.length,
    usage30: [...tally].map(([area, n]) => ({ area, days: n })).sort((a, b) => b.days - a.days),
    people,
    history: history.map((h) => {
      const u = userOf(h.userId);
      return { name: u?.name ?? '', email: u?.email ?? '', at: h.at, device: deviceOf(h.userAgent), ip: withIp ? (h.ip ?? null) : null };
    }),
    ipShown: withIp,
    work: await shopWork(shopId, now),
  };
}
