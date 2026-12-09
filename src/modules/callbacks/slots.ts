import { istDayStart, istIsoDay } from '../../utils/date';

const HOUR = 3_600_000;
const IST_OFFSET_MS = 5.5 * HOUR;
/** One-hour slots from 10:00 to 22:00 IST; Mon–Fri 10:00–19:00 is the team's busy time and shows as booked. */
export const FIRST_HOUR = 10;
export const LAST_HOUR = 21;
export const BUSY_UNTIL = 19;
export const DAYS_AHEAD = 7;
/** A slot that starts sooner than this is too close to promise. */
const LEAD_MS = 30 * 60_000;

export type SlotState = 'open' | 'booked' | 'past';
export interface SlotDay { day: string; weekday: number; slots: { at: string; hour: number; state: SlotState }[] }

const weekdayOf = (dayStart: Date) => new Date(dayStart.getTime() + IST_OFFSET_MS).getUTCDay();

function stateOf(at: Date, now: Date): SlotState {
  if (at.getTime() - now.getTime() < LEAD_MS) return 'past';
  const ist = new Date(at.getTime() + IST_OFFSET_MS);
  const wd = ist.getUTCDay();
  return wd >= 1 && wd <= 5 && ist.getUTCHours() < BUSY_UNTIL ? 'booked' : 'open';
}

/** Today and the next six days (IST), each with every slot and whether it can be picked. */
export function slotDays(now = new Date()): SlotDay[] {
  const today = istDayStart(now);
  return Array.from({ length: DAYS_AHEAD }, (_, i) => {
    const start = new Date(today.getTime() + i * 24 * HOUR);
    const slots = [];
    for (let h = FIRST_HOUR; h <= LAST_HOUR; h++) {
      const at = new Date(start.getTime() + h * HOUR);
      slots.push({ at: at.toISOString(), hour: h, state: stateOf(at, now) });
    }
    return { day: istIsoDay(start), weekday: weekdayOf(start), slots };
  });
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const clock = (h: number) => `${String(h % 12 || 12)} ${h < 12 ? 'am' : 'pm'}`;

/** "Sat 12 Dec, 7 pm – 8 pm" on the IST clock. */
export function slotLabel(at: Date): string {
  const ist = new Date(at.getTime() + IST_OFFSET_MS);
  const h = ist.getUTCHours();
  return `${WEEKDAYS[ist.getUTCDay()] ?? ''} ${String(ist.getUTCDate())} ${MONTHS[ist.getUTCMonth()] ?? ''}, ${clock(h)} – ${clock(h + 1)}`;
}

/** True when the time is the start of a slot that can be picked now. */
export function isOpenSlot(at: Date, now = new Date()): boolean {
  return slotDays(now).some((d) => d.slots.some((s) => s.state === 'open' && s.at === at.toISOString()));
}
