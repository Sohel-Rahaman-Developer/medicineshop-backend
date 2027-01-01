import { createHmac, timingSafeEqual } from 'node:crypto';
import { Schema, Types, model } from 'mongoose';
import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { afterCursor, page, sortOf } from '../../core/cursor';
import { AppError } from '../../core/errors';
import { LANGS, type Lang } from '../../core/lang';
import { greetingEmail } from '../../services/email-templates';
import { EmailJobModel } from '../../services/mail-queue';
import { sendMail } from '../../services/mailer';
import { istDayStart } from '../../utils/date';
import { isDemoEmail } from '../demo/demo.model';
import { ShopModel } from '../shops/shop.model';
import { UserModel } from '../user/user.model';
import type { AdminActor } from './admin-auth';
import { log } from './admin.service';

const DAY = 86_400_000;
const MIN = 60_000;
/** Wishes share the mailbox with sign-in codes, so they go slowly and never fill its daily limit. */
export const PER_MINUTE = 10;
export const PER_DAY = 200;
/** The same festival reaches a person once in this many days, however often Send is pressed. */
const ONCE_DAYS = 30;

const greetingSchema = new Schema(
  {
    festival: { type: String, required: true },
    slug: { type: String, required: true },
    by: { type: String, required: true },
    total: { type: Number, required: true },
    stoppedAt: { type: Date },
    /** Held only while the emails are being queued: a double click cannot queue them twice. */
    lock: { type: String },
  },
  { timestamps: { createdAt: true, updatedAt: false }, versionKey: false },
);
greetingSchema.index({ createdAt: -1 });
greetingSchema.index({ lock: 1 }, { unique: true, partialFilterExpression: { lock: { $type: 'string' } } });
export const GreetingModel = model('Greeting', greetingSchema);

export interface GreetingText { subject: string; message: string }
export interface GreetingInput { festival: string; emoji: string; texts: Record<Lang, GreetingText> }
interface Person { userId: Types.ObjectId; email: string; owner: string; shop: string; lang: Lang }

const slugOf = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, '-');
const mac = (userId: string) => createHmac('sha256', env.CSRF_SECRET).update(`greetings:${userId}`).digest('base64url').slice(0, 32);
export const OFF_TOKEN = /^[a-f0-9]{24}[A-Za-z0-9_-]{32}$/;
export const offToken = (userId: string) => `${userId}${mac(userId)}`;
const offLink = (userId: string) => `${env.SHOP_APP_URL}/wishes/${offToken(userId)}`;

/** One email per owner (their first shop's name), however many shops or branches; the demo shop and closed shops never. */
async function audience(): Promise<{ people: Person[]; off: number }> {
  const shops = await ShopModel.find({ status: 'active', demo: { $ne: true } }).sort({ createdAt: 1 }).select('name ownerUserId settings.notifications.emailEnabled').lean();
  const first = new Map<string, (typeof shops)[number]>();
  for (const s of shops) if (!first.has(String(s.ownerUserId))) first.set(String(s.ownerUserId), s);
  const users = await UserModel.find({ _id: { $in: [...first.keys()] }, status: 'active', emailVerifiedAt: { $ne: null } }).select('email name lang noGreetings').lean();
  const people: Person[] = [];
  let off = 0;
  for (const u of users) {
    const shop = first.get(String(u._id));
    if (!shop || isDemoEmail(u.email)) continue;
    if (u.noGreetings || shop.settings.notifications?.emailEnabled === false) off++;
    else people.push({ userId: u._id, email: u.email, owner: u.name || shop.name, shop: shop.name, lang: u.lang ?? 'en' });
  }
  return { people, off };
}

function mailFor(input: GreetingInput, p: Omit<Person, 'email' | 'userId'>, link: string) {
  const fill = (s: string) => s.replace(/\{(owner|shop)\}/g, (_, k: string) => (k === 'owner' ? p.owner : p.shop));
  const t = input.texts[p.lang];
  return greetingEmail({ emoji: input.emoji, subject: fill(t.subject), message: fill(t.message), offLink: link, lang: p.lang });
}

/** To the admin's own inbox, at once, so the wish is seen before anyone else gets it. */
export async function testGreeting(a: AdminActor, input: GreetingInput, lang: Lang) {
  try {
    await sendMail({ to: a.email, ...mailFor(input, { owner: a.name, shop: 'Shri Ram Medical Store', lang }, `${env.SHOP_APP_URL}/wishes/test`) });
  } catch (err) {
    logger.error({ err }, 'Test wish not sent');
    throw AppError.serviceUnavailable('We could not send the email right now. Please try again in a few minutes.');
  }
  return { to: a.email };
}

export async function sendGreeting(a: AdminActor, input: GreetingInput, ip?: string, now = new Date()) {
  const slug = slugOf(input.festival);
  await GreetingModel.updateMany({ lock: slug, createdAt: { $lt: new Date(now.getTime() - 2 * MIN) } }, { $unset: { lock: 1 } });
  const row = await GreetingModel.create({ festival: input.festival, slug, by: a.name, total: 0, lock: slug, createdAt: now }).catch((err: unknown) => {
    if ((err as { code?: number }).code === 11000) throw AppError.conflict('This wish is being sent right now');
    throw err;
  });
  try {
    const before = await GreetingModel.find({ slug, _id: { $ne: row._id }, createdAt: { $gte: new Date(now.getTime() - ONCE_DAYS * DAY) } }).distinct('_id');
    const [{ people }, had, today] = await Promise.all([
      audience(),
      EmailJobModel.distinct('to', { greetingId: { $in: before }, status: { $ne: 'failed' } }),
      EmailJobModel.countDocuments({ kind: 'greeting', scheduledFor: { $gte: istDayStart(now) } }),
    ]);
    const wished = new Set(had);
    const todo = people.filter((p) => !wished.has(p.email));
    if (!todo.length) throw AppError.conflict(people.length ? `Everyone already has the ${input.festival} wish` : 'No shop owner to send to');
    await EmailJobModel.insertMany(
      todo.map((p, i) => {
        // Other wishes of today count too: two festivals in a day still stay under PER_DAY.
        const n = today + i;
        const at = new Date(now.getTime() + Math.floor(n / PER_DAY) * DAY + Math.floor((n % PER_DAY) / PER_MINUTE) * MIN);
        const link = offLink(String(p.userId));
        return { kind: 'greeting', greetingId: row._id, to: p.email, unsubscribe: link, scheduledFor: at, ...mailFor(input, p, link) };
      }),
    );
    await GreetingModel.updateOne({ _id: row._id }, { $set: { total: todo.length }, $unset: { lock: 1 } });
    await log(a, 'greeting_send', input.festival, `sent the ${input.festival} wish to ${String(todo.length)} shop owner${todo.length === 1 ? '' : 's'}`, undefined, undefined, ip);
    return { total: todo.length };
  } catch (err) {
    await EmailJobModel.deleteMany({ greetingId: row._id, status: 'pending' });
    await GreetingModel.deleteOne({ _id: row._id });
    throw err;
  }
}

/** Whoever has not got it yet does not get it; sending again later reaches only them. */
export async function stopGreeting(a: AdminActor, id: string, ip?: string, now = new Date()) {
  const g = await GreetingModel.findById(id).lean();
  if (!g) throw AppError.notFound('Wish not found');
  const r = await EmailJobModel.deleteMany({ greetingId: g._id, status: 'pending' });
  if (!r.deletedCount) throw AppError.conflict('Nothing is waiting to go');
  await GreetingModel.updateOne({ _id: g._id }, { $set: { stoppedAt: now }, $inc: { total: -r.deletedCount } });
  await log(a, 'greeting_stop', g.festival, `stopped the ${g.festival} wish — ${String(r.deletedCount)} not sent`, undefined, undefined, ip);
  return { stopped: r.deletedCount };
}

export async function greetings() {
  const [{ people, off }, list] = await Promise.all([audience(), GreetingModel.find().sort({ createdAt: -1 }).limit(20).lean()]);
  const counts = await EmailJobModel.aggregate<{ _id: { g: Types.ObjectId; s: string }; n: number; last: Date }>([
    { $match: { greetingId: { $in: list.map((g) => g._id) } } },
    { $group: { _id: { g: '$greetingId', s: '$status' }, n: { $sum: 1 }, last: { $max: '$scheduledFor' } } },
  ]);
  const langs = Object.fromEntries(LANGS.map((l) => [l, people.filter((p) => p.lang === l).length])) as Record<Lang, number>;
  return {
    people: people.length,
    off,
    langs,
    perMinute: PER_MINUTE,
    perDay: PER_DAY,
    sent: list.map((g) => {
      const mine = counts.filter((c) => String(c._id.g) === String(g._id));
      const of = (...s: string[]) => mine.filter((c) => s.includes(c._id.s)).reduce((n, c) => n + c.n, 0);
      const waiting = of('pending', 'sending');
      const failed = of('failed');
      // Email jobs are kept 90 days; after that the total is all that is left.
      return { id: String(g._id), festival: g.festival, by: g.by, at: g.createdAt, total: g.total, waiting, failed, sent: g.total - waiting - failed, stoppedAt: g.stoppedAt ?? null, until: waiting ? (mine.find((c) => c._id.s === 'pending')?.last ?? null) : null };
    }),
  };
}

export const WISH_STATES = ['sent', 'waiting', 'failed'] as const;
const STATUSES = { sent: ['sent' as const], waiting: ['pending' as const, 'sending' as const], failed: ['failed' as const] };

/** Who one wish went to, by name; the rows live as long as the email jobs do (90 days). */
export async function greetingPeople(id: string, q: { state?: (typeof WISH_STATES)[number]; cursor?: string; limit: number }) {
  const sort = { field: '_id', dir: 1 as const, unique: true };
  const found = await EmailJobModel.find({ greetingId: new Types.ObjectId(id), ...(q.state ? { status: { $in: STATUSES[q.state] } } : {}), ...afterCursor(q.cursor, sort) })
    .sort(sortOf(sort))
    .limit(q.limit + 1)
    .select('to status sentAt scheduledFor lastError')
    .lean();
  const { items, meta } = page(found, q.limit, (r) => String(r._id));
  const users = await UserModel.find({ email: { $in: items.map((r) => r.to) } }).select('email name').lean();
  const shops = await ShopModel.find({ ownerUserId: { $in: users.map((u) => u._id) } }).sort({ createdAt: 1 }).select('name ownerUserId').lean();
  const byEmail = new Map(users.map((u) => [u.email, { name: u.name, shop: shops.find((s) => String(s.ownerUserId) === String(u._id)) }]));
  return {
    items: items.map((r) => {
      const u = byEmail.get(r.to);
      const state = r.status === 'sent' || r.status === 'failed' ? r.status : 'waiting';
      return { id: String(r._id), email: r.to, owner: u?.name ?? '', shop: u?.shop?.name ?? '', shopId: u?.shop ? String(u.shop._id) : null, state, at: state === 'sent' ? (r.sentAt ?? null) : r.scheduledFor, error: state === 'failed' ? r.lastError : '' };
    }),
    meta,
  };
}

async function userOfToken(token: string) {
  const id = token.slice(0, 24);
  if (!timingSafeEqual(Buffer.from(token.slice(24)), Buffer.from(mac(id)))) throw AppError.notFound('This link is not valid');
  const u = await UserModel.findById(id).select('email noGreetings').lean();
  if (!u) throw AppError.notFound('This link is not valid');
  return u;
}

/** The link in a wish: no sign-in, and it only turns wishes off or on — every other email stays. */
export async function wishesByLink(token: string) {
  return { on: !(await userOfToken(token)).noGreetings };
}

export async function setWishesByLink(token: string, on: boolean) {
  const u = await userOfToken(token);
  await UserModel.updateOne({ _id: u._id }, on ? { $unset: { noGreetings: 1 } } : { $set: { noGreetings: true } });
  if (!on) await EmailJobModel.deleteMany({ kind: 'greeting', to: u.email, status: 'pending' });
  return { on };
}
