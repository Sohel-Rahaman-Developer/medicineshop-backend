import { randomInt } from 'node:crypto';
import { Types, type ClientSession } from 'mongoose';
import { z } from 'zod';
import { logger } from '../../config/logger';
import { afterCursor, page, sortOf } from '../../core/cursor';
import { AppError } from '../../core/errors';
import { inTransaction } from '../../core/transaction';
import { signal } from '../../services/monitor';
import { addMonths, dayLabel } from '../../utils/date';
import { useIn } from '../activity/work.service';
import { audit } from '../audit/audit.model';
import { FieldStaffModel } from '../field/field.model';
import { emit } from '../notifications/notifications.service';
import { ShopModel } from '../shops/shop.model';
import { SubscriptionPaymentModel } from '../subscription/billing.model';
import { addPlanTime } from '../subscription/plan-time';
import { ReferralModel, ReferralSettingsModel } from './referral.model';

const DAY = 24 * 60 * 60 * 1000;
/** D129: bills are counted on any 30 days in a row, looked for this far back. */
const WINDOW_DAYS = 30;
const LOOK_BACK_DAYS = 120;

export const referralSettingsSchema = z
  .object({
    enabled: z.boolean(),
    newShopPct: z.number().int().min(0).max(50),
    newShopDays: z.number().int().min(1).max(365),
    rewardMonths: z.number().int().min(0).max(12),
    needDays: z.number().int().min(1).max(WINDOW_DAYS),
    needProducts: z.number().int().min(0).max(5000),
  })
  .strict();
export type ReferralSettings = z.infer<typeof referralSettingsSchema>;

export async function referralSettings(): Promise<ReferralSettings> {
  const s = await ReferralSettingsModel.findById('referral').lean();
  return { enabled: s?.enabled ?? true, newShopPct: s?.newShopPct ?? 10, newShopDays: s?.newShopDays ?? 30, rewardMonths: s?.rewardMonths ?? 2, needDays: s?.needDays ?? 20, needProducts: s?.needProducts ?? 50 };
}

export async function saveReferralSettings(input: ReferralSettings, by: string) {
  await ReferralSettingsModel.updateOne({ _id: 'referral' }, { $set: { ...input, updatedBy: by } }, { upsert: true });
  return referralSettings();
}

/** The terms a referral is made with, frozen on it. */
const termsOf = (st: ReferralSettings) => ({ rule: 'use' as const, newShopPct: st.newShopPct, rewardMonths: st.rewardMonths, needDays: st.needDays, needProducts: st.needProducts });

const DIGITS = '23456789';
export const normCode = (c: string) => c.trim().toUpperCase().replace(/[\s-]/g, '');
const codeError = (message: string) => AppError.validation(message, [{ field: 'body.referralCode', message }]);

/** The shop's own code — up to 5 letters of its name and 3 digits (SHRIR482) — made once, on first ask. */
export async function codeOf(shopId: Types.ObjectId): Promise<string> {
  const s = await ShopModel.findById(shopId).select('name referralCode').lean();
  if (!s) throw AppError.notFound('Shop not found');
  if (s.referralCode) return s.referralCode;
  const stem = `${s.name.toUpperCase().replace(/[^A-Z]/g, '')}MEDBOX`.slice(0, 5);
  for (let i = 0; i < 8; i++) {
    const code = stem + Array.from({ length: i < 4 ? 3 : 5 }, () => DIGITS[randomInt(DIGITS.length)]).join('');
    // A field staff code (D100) is typed in the same box; never hand a shop the same one.
    if (await FieldStaffModel.exists({ $or: [{ code }, { 'moreCodes.code': code }] })) continue;
    try {
      if ((await ShopModel.updateOne({ _id: shopId, referralCode: { $exists: false } }, { $set: { referralCode: code } })).modifiedCount === 1) return code;
      const won = await ShopModel.findById(shopId).select('referralCode').lean();
      if (won?.referralCode) return won.referralCode;
    } catch (err) {
      if ((err as { code?: number }).code !== 11000) throw err;
    }
  }
  throw AppError.internal();
}

async function referrerBy(code: string, userId: Types.ObjectId, session?: ClientSession) {
  const c = normCode(code);
  const shop = c ? await ShopModel.findOne({ referralCode: c, demo: { $ne: true } }).select('name ownerUserId').session(session ?? null).lean() : null;
  if (!shop) throw codeError('No shop has this referral code — check it, or leave the box empty');
  if (shop.ownerUserId.equals(userId)) throw codeError('This is your own shop’s code — it works only for another owner');
  return shop;
}

/** Onboarding: whose code is it, and what the new shop gets. */
export async function checkCode(userId: string, code: string) {
  const st = await referralSettings();
  if (!st.enabled) throw codeError('Referral codes are not taken right now');
  const shop = await referrerBy(code, new Types.ObjectId(userId));
  return { code: normCode(code), shopName: shop.name, newShopPct: st.newShopPct, newShopDays: st.newShopDays };
}

/** Inside the new shop's transaction: a bad code stops the shop from being made, so the owner can fix it. */
export async function linkAtSignup(shopId: Types.ObjectId, userId: Types.ObjectId, code: string, by: string, now: Date, session: ClientSession) {
  const st = await referralSettings();
  if (!st.enabled) throw codeError('Referral codes are not taken right now — leave the box empty');
  const ref = await referrerBy(code, userId, session);
  await ReferralModel.create([{ referrerShopId: ref._id, refereeShopId: shopId, source: 'signup', code: normCode(code), ...termsOf(st), newShopUntil: new Date(now.getTime() + st.newShopDays * DAY), setBy: by }], { session });
}

export interface Offer { kind: 'welcome' | 'reward'; pct: number; referralId: Types.ObjectId; until: Date | null }

/** One discount per payment: the new shop's welcome on its first payment, else the oldest reward waiting. */
export async function discountFor(shopId: Types.ObjectId, now = new Date()): Promise<Offer | null> {
  const mine = await ReferralModel.findOne({ refereeShopId: shopId }).lean();
  if (mine && !mine.welcomePaymentId && mine.newShopPct > 0 && now < mine.newShopUntil && !(await SubscriptionPaymentModel.exists({ shopId, status: 'paid' }))) return { kind: 'welcome', pct: mine.newShopPct, referralId: mine._id, until: mine.newShopUntil };
  const r = await ReferralModel.findOne({ referrerShopId: shopId, reward: 'ready' }).sort({ qualifiedAt: 1, _id: 1 }).lean();
  return r && r.rewardPct > 0 ? { kind: 'reward', pct: r.rewardPct, referralId: r._id, until: null } : null;
}

/** Whole rupees off, so the bill reads cleanly. */
export function withOffer(price: number, o: Offer | null) {
  const off = o ? Math.round((price * o.pct) / 10_000) * 100 : 0;
  return { amount: price - off, off };
}

/** A `paid` referral's streak: paid days in a row, reset by a lapse or a full refund. Qualifies once, then stays. */
export async function evaluate(shopId: Types.ObjectId, now: Date, session?: ClientSession) {
  const r = await ReferralModel.findOne({ refereeShopId: shopId }).session(session ?? null);
  if (!r || r.rule === 'use' || r.status === 'qualified') return;
  // An upgrade (D113) moves days already counted to Pro — it adds none to the streak.
  const paid = await SubscriptionPaymentModel.find({ shopId, status: 'paid', kind: { $ne: 'upgrade' } }).sort({ paidAt: 1, _id: 1 }).select('durationDays continued amount refunded').session(session ?? null).lean();
  let streak = 0;
  for (const p of paid) streak = p.refunded >= p.amount ? 0 : (p.continued ? streak : 0) + p.durationDays;
  r.set({ streakDays: streak, ...(streak >= r.qualifyDays ? { status: 'qualified', qualifiedAt: now, reward: r.rewardPct > 0 ? 'ready' : 'none' } : {}) });
  await r.save({ session });
}

/** markPaid's transaction: spend the discount it carried, then move the streak on. */
export async function afterPaid(pay: { _id: Types.ObjectId; shopId: Types.ObjectId; discount?: { kind: string; referralId: Types.ObjectId } | null }, now: Date, session: ClientSession) {
  const d = pay.discount;
  if (d?.kind === 'welcome') await ReferralModel.updateOne({ _id: d.referralId, welcomePaymentId: { $exists: false } }, { $set: { welcomePaymentId: pay._id } }, { session });
  if (d?.kind === 'reward') await ReferralModel.updateOne({ _id: d.referralId, reward: 'ready' }, { $set: { reward: 'used', rewardPaymentId: pay._id, rewardUsedAt: now } }, { session });
  await evaluate(pay.shopId, now, session);
}

/** The most of these days (YYYY-MM-DD) that fall in any `size` days in a row. */
export function bestWindow(days: string[], size = WINDOW_DAYS): number {
  const ns = [...new Set(days)].map((d) => Math.round(Date.parse(`${d}T00:00:00Z`) / DAY)).sort((a, b) => a - b);
  let best = 0;
  let from = 0;
  ns.forEach((n, i) => {
    while (n - (ns[from] ?? n) >= size) from++;
    best = Math.max(best, i - from + 1);
  });
  return best;
}

/** D129, every hour: new shops that now really use MedBox24 → their referrer's free months, each once. `only`: one shop, at once. */
export async function settleUse(now = new Date(), only?: Types.ObjectId): Promise<number> {
  // Nothing changes for a shop that stopped billing: look only at those with a bill lately.
  const live = only ? [] : [
    { $lookup: { from: ShopModel.collection.name, localField: 'refereeShopId', foreignField: '_id', as: 'live', pipeline: [{ $match: { lastBillAt: { $gte: new Date(now.getTime() - 3 * DAY) } } }, { $project: { _id: 1 } }] } },
    { $match: { 'live.0': { $exists: true } } },
  ];
  const waiting = await ReferralModel.aggregate<Row>([{ $match: { rule: 'use', status: 'pending', ...(only ? { refereeShopId: only } : {}) } }, ...live, { $project: { live: 0 } }]);
  const use = await useIn(waiting.map((r) => r.refereeShopId), new Date(now.getTime() - (LOOK_BACK_DAYS - 1) * DAY));
  let given = 0;
  for (const r of waiting) {
    const u = use.get(String(r.refereeShopId));
    if (!u || bestWindow(u.days) < (r.needDays ?? 0) || u.products < (r.needProducts ?? 0)) continue;
    try {
      if (await giveMonths(r, now)) given++;
    } catch (err) {
      logger.error({ err, referralId: String(r._id) }, 'Referral reward failed');
      await signal('job_fail', now, 'Referral reward');
    }
  }
  return given;
}

/** The reward, the longer plan, the log and the bell together — or none of them. */
async function giveMonths(r: Row, now: Date): Promise<boolean> {
  const months = r.rewardMonths ?? 0;
  const shops = await names([r.referrerShopId, r.refereeShopId]);
  const nameOf = (id: Types.ObjectId) => shops.find((s) => s._id.equals(id))?.name ?? '';
  return inTransaction(async (session) => {
    const won = await ReferralModel.updateOne({ _id: r._id, status: 'pending', referrerShopId: r.referrerShopId }, { $set: { status: 'qualified', qualifiedAt: now, ...(months ? { reward: 'given', rewardUsedAt: now } : {}) } }, { session });
    if (!won.modifiedCount) return false;
    if (!months) return true;
    const t = await addPlanTime(r.referrerShopId, (from) => addMonths(from, months), now, session);
    if (!t) throw AppError.internal();
    const shop = nameOf(r.refereeShopId);
    const till = dayLabel(t.end);
    await audit({ shopId: r.referrerShopId, userId: r.referrerShopId, userName: 'MedBox24', action: 'update', module: 'subscription', entityId: String(r._id), entityName: shop, text: `MedBox24 added ${String(months)} ${months === 1 ? 'month' : 'months'} free for referring ${shop} — now valid till ${till}` }, session);
    await emit(r.referrerShopId, {
      key: `REFERRAL_REWARD:${String(r._id)}`,
      type: 'REFERRAL_REWARD',
      priority: 'medium',
      title: months === 1 ? 'Thank you! 1 more month free' : `Thank you! ${String(months)} more months free`,
      body: `${shop}, the shop you referred, now bills on MedBox24 regularly. Your plan runs till ${till}.`,
      route: '/settings/plan',
      roles: ['owner'],
    }, session);
    return true;
  });
}

const names = async (ids: Types.ObjectId[]) => ShopModel.find({ _id: { $in: ids } }).select('name').lean();
interface Row { rule?: string; rewardMonths?: number; needDays?: number; needProducts?: number; _id: Types.ObjectId; referrerShopId: Types.ObjectId; refereeShopId: Types.ObjectId; source: string; status: string; streakDays: number; qualifyDays: number; reward: string; rewardPct: number; newShopPct: number; newShopUntil: Date; welcomePaymentId?: Types.ObjectId | null; qualifiedAt?: Date | null; rewardUsedAt?: Date | null; setBy: string; createdAt?: Date }
type Use = Awaited<ReturnType<typeof useIn>>;
/** Bills and products so far, only for those still waiting. */
const useNow = (rows: Row[], now = new Date()) => useIn(rows.filter((r) => r.rule === 'use' && r.status === 'pending').map((r) => r.refereeShopId), new Date(now.getTime() - (WINDOW_DAYS - 1) * DAY));
function progress(r: Row, use: Use) {
  if (r.rule !== 'use') return null;
  const u = use.get(String(r.refereeShopId));
  const [needDays, needProducts] = [r.needDays ?? 0, r.needProducts ?? 0];
  // Never past what is needed: another shop's owner reads this too.
  return { months: r.rewardMonths ?? 0, needDays, needProducts, days: r.status === 'qualified' ? needDays : Math.min(needDays, u?.days.length ?? 0), products: r.status === 'qualified' ? needProducts : Math.min(needProducts, u?.products ?? 0) };
}
const shape = (r: Row, list: { _id: Types.ObjectId; name: string }[], use: Use) => ({
  id: String(r._id),
  referrer: { id: String(r.referrerShopId), name: list.find((s) => s._id.equals(r.referrerShopId))?.name ?? '' },
  referee: { id: String(r.refereeShopId), name: list.find((s) => s._id.equals(r.refereeShopId))?.name ?? '' },
  source: r.source, status: r.status, streakDays: r.streakDays, qualifyDays: r.qualifyDays, reward: r.reward, rewardPct: r.rewardPct,
  use: progress(r, use),
  welcome: { pct: r.newShopPct, until: r.newShopUntil, used: Boolean(r.welcomePaymentId) },
  qualifiedAt: r.qualifiedAt ?? null, rewardUsedAt: r.rewardUsedAt ?? null, setBy: r.setBy, at: r.createdAt ?? null,
});

/** Both sides of one shop: who brought it, and whom it brought. */
export async function referralsOf(shopId: Types.ObjectId) {
  const [mine, given] = await Promise.all([ReferralModel.findOne({ refereeShopId: shopId }).lean<Row>(), ReferralModel.find({ referrerShopId: shopId }).sort({ createdAt: -1 }).limit(200).lean<Row[]>()]);
  const [list, use] = await Promise.all([names([...(mine ? [mine.referrerShopId, mine.refereeShopId] : []), ...given.map((g) => g.refereeShopId), shopId]), useNow([...(mine ? [mine] : []), ...given])]);
  return { referredBy: mine ? shape(mine, list, use) : null, referred: given.map((g) => shape(g, list, use)) };
}

/** The owner's Refer a shop card. */
export async function forShop(shopId: Types.ObjectId, now = new Date()) {
  const [st, code, offer, both] = await Promise.all([referralSettings(), codeOf(shopId), discountFor(shopId, now), referralsOf(shopId)]);
  return { ...st, code, offer: offer ? { kind: offer.kind, pct: offer.pct, until: offer.until } : null, ...both, rewardsReady: both.referred.filter((r) => r.reward === 'ready').length };
}

/** Admin: every referral, newest first, a page at a time. */
export async function allReferrals(q: { cursor?: string; limit: number }) {
  const sort = { field: 'createdAt', dir: -1 as const };
  const found = await ReferralModel.find(afterCursor(q.cursor, sort)).sort(sortOf(sort)).limit(q.limit + 1).lean<(Row & { createdAt: Date })[]>();
  const { items: rows, meta } = page(found, q.limit, (r) => r.createdAt);
  const [list, use] = await Promise.all([names([...new Set(rows.flatMap((r) => [String(r.referrerShopId), String(r.refereeShopId)]))].map((id) => new Types.ObjectId(id))), useNow(rows)]);
  return { items: rows.map((r) => shape(r, list, use)), meta };
}

/**
 * Admin, when an owner forgot the code: set, change or remove who referred a shop. Once it has earned the reward
 * it is settled and can't move. The terms are today's settings; the welcome window still counts from the shop's start.
 */
export async function assignReferrer(shopId: Types.ObjectId, referrerId: Types.ObjectId | null, by: string, now = new Date()) {
  const shop = await ShopModel.findById(shopId).select('name ownerUserId createdAt').lean<{ _id: Types.ObjectId; name: string; ownerUserId: Types.ObjectId; createdAt: Date }>();
  if (!shop) throw AppError.notFound('Shop not found');
  const existing = await ReferralModel.findOne({ refereeShopId: shopId });
  if (existing?.status === 'qualified') throw AppError.conflict('This referral has already earned its reward — it can’t be changed');
  const before = existing ? ((await ShopModel.findById(existing.referrerShopId).select('name').lean())?.name ?? '') : null;
  if (!referrerId) {
    if (!existing) throw AppError.conflict('No one is set as the referrer');
    await existing.deleteOne();
    return { shop: shop.name, before, after: null };
  }
  const field = (message: string) => AppError.validation(message, [{ field: 'body.referrerShopId', message }]);
  if (referrerId.equals(shopId)) throw field('A shop can’t refer itself');
  const ref = await ShopModel.findById(referrerId).select('name ownerUserId').lean();
  if (!ref) throw field('Shop not found');
  if (ref.ownerUserId.equals(shop.ownerUserId)) throw field('Both shops have the same owner — a referral is for another owner’s shop');
  if (await ReferralModel.exists({ refereeShopId: referrerId, referrerShopId: shopId })) throw field(`${ref.name} was referred by this shop — it can’t be the other way round too`);
  if (existing?.referrerShopId.equals(referrerId)) throw AppError.conflict(`${ref.name} is already the referrer`);
  const code = await codeOf(referrerId);
  if (existing) {
    existing.set({ referrerShopId: referrerId, code, source: 'admin', setBy: by });
    await existing.save();
  } else {
    const st = await referralSettings();
    await ReferralModel.create({ referrerShopId: referrerId, refereeShopId: shopId, source: 'admin', code, ...termsOf(st), newShopUntil: new Date(shop.createdAt.getTime() + st.newShopDays * DAY), setBy: by });
  }
  // Payments and bills made before the referrer was set still count.
  await evaluate(shopId, now);
  await settleUse(now, shopId);
  return { shop: shop.name, before, after: ref.name };
}
