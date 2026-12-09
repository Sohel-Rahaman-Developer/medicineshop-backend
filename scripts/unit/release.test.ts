import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { CHANGELOG } from '../../src/modules/release/changelog';
import { shopNotes } from '../../src/modules/release/release';

const parts = (v: string) => v.split('.').map(Number);
const newer = (a: string, b: string) => {
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  return false;
};

void test('changelog: the top entry is the package version, newest first, every entry well formed', () => {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as { version: string };
  assert.equal(CHANGELOG[0]?.version, pkg.version, 'bump package.json and add a changelog entry together');
  for (const [i, n] of CHANGELOG.entries()) {
    assert.match(n.version, /^\d+\.\d+\.\d+$/);
    assert.match(n.date, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(n.title.trim() && n.shop.length + n.admin.length + n.api.length > 0, `${n.version} says nothing`);
    const next = CHANGELOG[i + 1];
    if (next) {
      assert.ok(newer(n.version, next.version), `${n.version} must be newer than ${next.version}`);
      assert.ok(n.date >= next.date, `${n.version} dated before ${next.version}`);
    }
  }
});

void test('shops never read the admin side: admin-only releases are left out, nothing names the admin', () => {
  const notes = shopNotes();
  const adminOnly = CHANGELOG.filter((n) => !n.shop.length).map((n) => n.version);
  assert.ok(adminOnly.includes('1.67.0') && adminOnly.includes('1.68.0'));
  for (const v of adminOnly) assert.ok(!notes.some((n) => n.version === v), `${v} is admin-only and must not reach the shop app`);
  for (const n of notes) {
    assert.ok(n.items.length > 0, n.version);
    assert.doesNotMatch(n.title, /\badmin\b/i, `${n.version}: give it a shopTitle`);
  }
  assert.equal(notes.find((n) => n.version === '1.66.0')?.title, 'Safety update');
  assert.doesNotMatch(JSON.stringify(notes), /Admin update|\badmin\b|in the console|its console|who used each shop|IP address|sign-ins and use/i, 'no admin detail in shop notes');
});
