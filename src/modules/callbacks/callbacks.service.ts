import { Types } from 'mongoose';
import { z } from 'zod';
import { env } from '../../config/env';
import { AppError } from '../../core/errors';
import type { TenantContext } from '../../core/middleware/tenant';
import { callbackEmail } from '../../services/email-templates';
import { queueMail } from '../../services/mail-queue';
import { dayLabel, istClock } from '../../utils/date';
import { log } from '../admin/admin.service';
import type { AdminActor } from '../admin/admin-auth';
import { AdminUserModel } from '../admin/admin.model';
import { LANGS, type Lang } from '../ask/lang';
import { mobile } from '../shops/shops.validation';
import type { Actor } from '../user/actor';
import { UserModel } from '../user/user.model';
import { CallbackModel } from './callback.model';
import { isOpenSlot, slotDays, slotLabel } from './slots';

const HOUR = 3_600_000;
export const LANG_NAME: Record<Lang, string> = { en: 'English', hi: 'Hindi', bn: 'Bengali' };

export const askSchema = z
  .object({
    phone: mobile('Phone').refine((v) => v !== '', 'Phone is required'),
    note: z.string().trim().max(300).default(''),
    language: z.enum(LANGS, 'Pick a language for the call'),
    slots: z.array(z.coerce.date('Pick a time')).length(2, 'Pick two times'),
  })
  .strict();
export type AskInput = z.infer<typeof askSchema>;

type Doc = { _id: Types.ObjectId; shopId: Types.ObjectId; shopName: string; userName: string; phone: string; note?: string | null; language?: Lang | null; slots: Date[]; status: string; doneBy?: string | null; doneAt?: Date | null; outcome?: string | null; createdAt: Date };
const view = (c: Doc) => ({ id: String(c._id), shopId: String(c.shopId), shopName: c.shopName, userName: c.userName, phone: c.phone, note: c.note ?? '', language: c.language ?? 'en', slots: c.slots, status: c.status, doneBy: c.doneBy ?? null, doneAt: c.doneAt ?? null, outcome: c.outcome ?? '', at: c.createdAt });

/** An open request whose later time has not ended yet: the shop waits for it and cannot ask again. */
const waiting = (shopId: Types.ObjectId, now: Date) => ({ shopId, status: 'open' as const, slots: { $elemMatch: { $gt: new Date(now.getTime() - HOUR) } } });

export async function forShop(t: TenantContext, userId: string, now = new Date()) {
  const [active, user] = await Promise.all([
    CallbackModel.findOne(waiting(t.shopId, now)).sort({ createdAt: -1 }).lean(),
    UserModel.findById(userId).select('phone').lean(),
  ]);
  return { days: slotDays(now), active: active ? view(active) : null, phone: user?.phone ?? '' };
}

export async function ask(t: TenantContext, actor: Actor, input: AskInput, now = new Date()) {
  if (t.demo) throw AppError.forbidden('This is the MedBox24 demo shop — sign up for your own shop to ask for a call.');
  const slots = [...input.slots].sort((a, b) => a.getTime() - b.getTime());
  const [first, second] = slots;
  if (!first || !second || first.getTime() === second.getTime()) throw AppError.validation('Pick two different times');
  if (!slots.every((s) => isOpenSlot(s, now))) throw AppError.validation('One of the times can no longer be picked — choose again');
  if (await CallbackModel.exists(waiting(t.shopId, now))) throw AppError.conflict('You already asked for a call. Cancel it to pick other times.');
  const doc = await CallbackModel.create({ shopId: t.shopId, shopName: t.shopName, userId: new Types.ObjectId(actor.id), userName: actor.name, phone: input.phone, note: input.note, language: input.language, slots });
  await mailAdmins(view(doc.toObject()), actor.email, now);
  return view(doc.toObject());
}

async function mailAdmins(c: ReturnType<typeof view>, email: string, now: Date) {
  const admins = await AdminUserModel.find({ role: { $in: ['super', 'support'] }, status: 'active' }).select('email').lean();
  const [a, b] = c.slots.map((s) => slotLabel(s));
  const mail = callbackEmail({
    shopName: c.shopName,
    userName: c.userName,
    first: a ?? '',
    link: `${env.ADMIN_APP_URL}/callbacks`,
    rows: [['Shop', c.shopName], ['Asked by', `${c.userName} (${email})`], ['Call on', c.phone], ['Speak in', LANG_NAME[c.language]], ['First time', a ?? '—'], ['Or', b ?? '—'], ['About', c.note || '—'], ['Asked', `${dayLabel(now)}, ${istClock(now)} IST`]],
  });
  for (const admin of admins) await queueMail({ kind: 'callback', to: admin.email, ...mail }, now);
}

export async function cancel(t: TenantContext, id: string) {
  const r = await CallbackModel.updateOne({ _id: new Types.ObjectId(id), shopId: t.shopId, status: 'open' }, { $set: { status: 'cancelled' } });
  if (!r.modifiedCount) throw AppError.notFound('No open call request');
}

/** Open requests first, earliest time on top; then the last 50 closed. */
export async function adminList() {
  const [open, closed] = await Promise.all([
    CallbackModel.find({ status: 'open' }).lean(),
    CallbackModel.find({ status: { $ne: 'open' } }).sort({ updatedAt: -1 }).limit(50).lean(),
  ]);
  open.sort((x, y) => (x.slots[0]?.getTime() ?? 0) - (y.slots[0]?.getTime() ?? 0));
  return { open: open.map(view), closed: closed.map(view) };
}

export async function markDone(a: AdminActor, id: string, outcome: string, ip?: string, now = new Date()) {
  const doc = await CallbackModel.findOneAndUpdate({ _id: new Types.ObjectId(id), status: 'open' }, { $set: { status: 'done', doneBy: a.name, doneAt: now, outcome } }, { returnDocument: 'after' }).lean();
  if (!doc) throw AppError.notFound('No open call request');
  await log(a, 'callback_done', outcome, 'called the shop back', { id: doc.shopId, name: doc.shopName }, undefined, ip);
  return view(doc);
}
