import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { sweepTestDbs } from '../lib/sweep-test-dbs';

void test('old mongo-mem folders go, fresh ones and anything else stay', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sweep-'));
  const make = (name: string, hoursAgo: number) => {
    const p = join(dir, name);
    mkdirSync(p);
    writeFileSync(join(p, 'WiredTiger'), 'x');
    const t = new Date(Date.now() - hoursAgo * 3_600_000);
    utimesSync(p, t, t);
    return p;
  };
  const old = make('mongo-mem-old1', 13);
  const fresh = make('mongo-mem-new1', 1);
  const other = make('medshop-e2e-db-5000', 48);
  assert.deepEqual(sweepTestDbs(dir), ['mongo-mem-old1']);
  assert.equal(existsSync(old), false);
  assert.equal(existsSync(fresh), true);
  assert.equal(existsSync(other), true);
  rmSync(dir, { recursive: true, force: true });
});
