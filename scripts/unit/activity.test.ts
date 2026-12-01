import assert from 'node:assert/strict';
import { test } from 'node:test';
import { areaOf, deviceOf } from '../../src/modules/activity/areas';

void test('a request path names its area; polls and unknown paths name none', () => {
  assert.equal(areaOf('/sales/66f0/pdf'), 'Billing');
  assert.equal(areaOf('/pos'), 'Billing');
  assert.equal(areaOf('/purchase-returns'), 'Purchases');
  assert.equal(areaOf('/purchases/import/read'), 'Purchases');
  assert.equal(areaOf('/purchases/import/chat/switch'), null);
  assert.equal(areaOf('/notifications'), null);
  assert.equal(areaOf('/notifications/read-all'), null);
  assert.equal(areaOf('/ai/meter'), null);
  assert.equal(areaOf('/ai/bill'), 'Ask AI');
  assert.equal(areaOf('/support-access'), null);
  assert.equal(areaOf(''), null);
});

void test('a user agent becomes browser · system', () => {
  assert.equal(deviceOf('Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36'), 'Chrome · Android');
  assert.equal(deviceOf('Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1'), 'Safari · iPhone');
  assert.equal(deviceOf('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0'), 'Edge · Windows');
  assert.equal(deviceOf('Mozilla/5.0 (Macintosh; Intel Mac OS X 14.6; rv:133.0) Gecko/20100101 Firefox/133.0'), 'Firefox · Mac');
  assert.equal(deviceOf('Mozilla/5.0 (Linux; Android 13; SM-S911B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/26.0 Chrome/122.0.0.0 Mobile Safari/537.36'), 'Samsung Internet · Android');
  assert.equal(deviceOf(undefined), 'Unknown device');
  assert.equal(deviceOf('curl/8.5.0'), 'curl/8.5.0');
});
