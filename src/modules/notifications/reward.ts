import type { Types } from 'mongoose';
import { dayLabel } from '../../utils/date';
import { emit } from './notifications.service';

/** The owner's thank-you in the bell for an accepted report; kept here so its words follow the shop's language. */
export const rewardNotice = (shopId: Types.ObjectId, months: number, reason: string, end: Date, now: Date) =>
  emit(shopId, { key: `REPORT_REWARD:${String(now.getTime())}`, type: 'REPORT_REWARD', priority: 'medium', title: `Thank you! ${String(months)} more months free`, body: `For what you sent us: ${reason}. Your plan now runs till ${dayLabel(end)}.`, route: '/settings/plan', roles: ['owner'] });
