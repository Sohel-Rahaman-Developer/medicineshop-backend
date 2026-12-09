import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isOpenSlot, slotDays, slotLabel } from '../../src/modules/callbacks/slots';

// Wed 9 Dec 2026, 12:00 IST.
const now = new Date('2026-12-09T06:30:00Z');
const ist = (day: string, h: number) => new Date(`${day}T${String(h).padStart(2, '0')}:00:00+05:30`);

void test('help line: 7 days, Mon–Fri 10 am – 7 pm booked, evenings and weekends open, nothing sooner than 30 min', () => {
  const days = slotDays(now);
  assert.equal(days.length, 7);
  assert.deepEqual(days.map((d) => d.day), ['2026-12-09', '2026-12-10', '2026-12-11', '2026-12-12', '2026-12-13', '2026-12-14', '2026-12-15']);
  const today = days[0]?.slots.map((s) => `${String(s.hour)}:${s.state}`);
  assert.deepEqual(today, ['10:past', '11:past', '12:past', '13:booked', '14:booked', '15:booked', '16:booked', '17:booked', '18:booked', '19:open', '20:open', '21:open']);
  const sat = days.find((d) => d.day === '2026-12-12');
  assert.equal(sat?.weekday, 6);
  assert.ok(sat.slots.every((s) => s.state === 'open') && sat.slots.length === 12);
  assert.equal(days.find((d) => d.day === '2026-12-14')?.slots.filter((s) => s.state === 'open').length, 3, 'Monday: evenings only');
});

void test('help line: only an open slot start can be picked', () => {
  assert.ok(isOpenSlot(ist('2026-12-12', 10), now), 'Saturday 10 am');
  assert.ok(isOpenSlot(ist('2026-12-09', 19), now), 'today 7 pm');
  assert.ok(!isOpenSlot(ist('2026-12-10', 15), now), 'Thursday 3 pm is booked');
  assert.ok(!isOpenSlot(new Date(ist('2026-12-09', 19).getTime() + 30 * 60_000), now), 'not on the hour');
  assert.ok(!isOpenSlot(ist('2026-12-16', 19), now), 'the 8th day');
  assert.ok(!isOpenSlot(ist('2026-12-12', 22), now), 'after the last slot');
  assert.ok(!isOpenSlot(new Date('2026-12-09T06:45:00Z'), now), 'within 30 min');
});

void test('help line: times read on the IST clock', () => {
  assert.equal(slotLabel(ist('2026-12-12', 19)), 'Sat 12 Dec, 7 pm – 8 pm');
  assert.equal(slotLabel(ist('2026-12-13', 11)), 'Sun 13 Dec, 11 am – 12 pm');
  assert.equal(slotLabel(ist('2026-12-09', 21)), 'Wed 9 Dec, 9 pm – 10 pm');
});
