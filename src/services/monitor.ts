import { Schema, model } from 'mongoose';
import { logger } from '../config/logger';

export const SIGNALS = {
  server_error: { label: 'Server errors (5xx)', limit: 5 },
  login_fail: { label: 'Wrong shop sign-in codes', limit: 30 },
  admin_login_fail: { label: 'Wrong admin codes (email, authenticator, unlock)', limit: 5 },
  webhook_bad_signature: { label: 'Payment webhooks with a bad signature', limit: 1 },
  job_fail: { label: 'Scheduled jobs that failed', limit: 1 },
  mail_fail: { label: 'Emails given up after 3 tries', limit: 1 },
  code_mail_fail: { label: 'Sign-in code emails the mail server refused — nobody can sign in by email', limit: 1 },
  code_limited: { label: 'Sign-in code requests stopped by the limit — many in a row from one email or one network', limit: 20 },
  ai_fail: { label: 'AI calls that failed — bill reads and chat (key, Anthropic down)', limit: 3 },
  ask_budget: { label: 'Shop chat stopped: this month’s AI budget is used up', limit: 1 },
  ai_credit_low: { label: 'An AI provider said its credit is used up — bill reading and the chat fail until it is topped up', limit: 1 },
  ai_paused: { label: 'AI paused for a shop — its AI cost reached what it paid for, or a price could lose money', limit: 1 },
  demo_locked: { label: 'Demo sign-in locked after 10 wrong codes in an hour', limit: 1 },
  autopay_stop_fail: { label: 'A Basic autopay Razorpay would not stop after an upgrade to Pro — stop it in Shops before it charges', limit: 1 },
} as const;
export type Signal = keyof typeof SIGNALS;
export const ALERT_WINDOW_MIN = 15;

const BUCKET_MS = 5 * 60_000;
// `what`: the last few names of what went wrong (a job's name), so the alert can say which.
const schema = new Schema({ kind: { type: String, required: true }, at: { type: Date, required: true }, n: { type: Number, default: 0 }, what: { type: [String], default: undefined } }, { versionKey: false });
schema.index({ kind: 1, at: 1 }, { unique: true });
schema.index({ at: 1 }, { expireAfterSeconds: 30 * 24 * 60 * 60 });
export const SignalModel = model('MonitorSignal', schema);

/** Counts one event into its 5-minute bucket. Never throws: monitoring must not break the request it watches. */
export async function signal(kind: Signal, now = new Date(), what?: string) {
  const at = new Date(Math.floor(now.getTime() / BUCKET_MS) * BUCKET_MS);
  await SignalModel.updateOne({ kind, at }, { $inc: { n: 1 }, ...(what ? { $push: { what: { $each: [what.slice(0, 80)], $slice: -10 } } } : {}) }, { upsert: true }).catch((err: unknown) => {
    logger.warn({ err, kind }, 'Monitor signal not saved');
  });
}

async function totals(from: Date, to: Date) {
  const rows = await SignalModel.aggregate<{ _id: Signal; n: number; what: string[][] }>([{ $match: { at: { $gte: from, $lte: to } } }, { $group: { _id: '$kind', n: { $sum: '$n' }, what: { $push: { $ifNull: ['$what', []] } } } }]);
  return new Map(rows.map((r) => [r._id, { n: r.n, what: [...new Set(r.what.flat())].slice(-10) }]));
}

/** Signals at or over their limit in the last 15 minutes. */
export async function overLimit(now = new Date()) {
  const n = await totals(new Date(now.getTime() - ALERT_WINDOW_MIN * 60_000), now);
  return (Object.keys(SIGNALS) as Signal[]).filter((k) => (n.get(k)?.n ?? 0) >= SIGNALS[k].limit).map((k) => ({ kind: k, n: n.get(k)?.n ?? 0, what: n.get(k)?.what ?? [], ...SIGNALS[k] }));
}

/** Every signal's count over the last 24 hours and the last 15 minutes, for the admin health page. */
export async function signalSummary(now = new Date()) {
  const [day, recent] = await Promise.all([totals(new Date(now.getTime() - 24 * 60 * 60_000), now), totals(new Date(now.getTime() - ALERT_WINDOW_MIN * 60_000), now)]);
  return (Object.keys(SIGNALS) as Signal[]).map((k) => ({ kind: k, label: SIGNALS[k].label, limit: SIGNALS[k].limit, last24h: day.get(k)?.n ?? 0, last15m: recent.get(k)?.n ?? 0 }));
}
