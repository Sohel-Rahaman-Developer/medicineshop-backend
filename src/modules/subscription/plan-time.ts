import type { ClientSession, Types } from 'mongoose';
import { SubscriptionModel, statusAt } from './subscription.model';

/** More time on the current plan: a running one grows from its end, an ended one restarts from today. */
export async function addPlanTime(shopId: Types.ObjectId, later: (from: Date) => Date, now: Date, session?: ClientSession) {
  const sub = await SubscriptionModel.findOne({ shopId }).session(session ?? null);
  if (!sub) return null;
  const status = statusAt(sub, now);
  const before = sub.endDate;
  const end = later(status === 'trial' || status === 'active' ? before : now);
  sub.set({ endDate: end, status: statusAt({ status: sub.status === 'cancelled' ? 'active' : sub.status, planCode: sub.planCode, endDate: end }, now), ...(sub.planCode === 'trial' ? { trialExtensions: sub.trialExtensions + 1 } : {}), cancelledAt: undefined, cancelReason: undefined });
  await sub.save({ session });
  return { before, end };
}
