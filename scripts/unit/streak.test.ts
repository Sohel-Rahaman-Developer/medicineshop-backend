import assert from 'node:assert/strict';
import { test } from 'node:test';
import { streakOf } from '../../src/modules/activity/work.service';

void test('days in a row count back from today, or from yesterday while today has no bill yet', () => {
  assert.deepEqual(streakOf(['2026-12-10', '2026-12-11', '2026-12-12'], '2026-12-12'), { now: 3, longest: 3, longestEnd: '2026-12-12' });
  assert.equal(streakOf(['2026-12-10', '2026-12-11'], '2026-12-12').now, 2);
  assert.equal(streakOf(['2026-12-09', '2026-12-10'], '2026-12-12').now, 0);
  assert.deepEqual(streakOf([], '2026-12-12'), { now: 0, longest: 0, longestEnd: null });
});

void test('the longest run is found across a gap and over a month end; the later one wins a tie', () => {
  const days = ['2026-11-28', '2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02', '2026-12-05', '2026-12-06', '2026-12-12'];
  assert.deepEqual(streakOf(days, '2026-12-12'), { now: 1, longest: 5, longestEnd: '2026-12-02' });
  assert.deepEqual(streakOf(['2026-12-01', '2026-12-02', '2026-12-08', '2026-12-09'], '2026-12-12'), { now: 0, longest: 2, longestEnd: '2026-12-09' });
});
