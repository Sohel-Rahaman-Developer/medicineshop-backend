import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Types } from 'mongoose';
import { sayNotes, shapeOf, translate } from '../../src/core/lang';
import { inviteEmail, otpEmail } from '../../src/services/email-templates';
import hi from '../../src/content/words/hi.json';
import ta from '../../src/content/words/ta.json';
import te from '../../src/content/words/te.json';

void test('API messages: exact, filled-in, nested pieces; English and unknown text pass through', () => {
  assert.equal(translate('hi', 'Product not found'), 'Product नहीं मिला');
  assert.equal(translate('bn', 'Product not found'), 'Product পাওয়া যায়নি');
  assert.equal(translate('en', 'Product not found'), 'Product not found');
  assert.equal(translate('hi', 'Rack A-2-1 added'), 'Rack A-2-1 जुड़ गया');
  assert.equal(translate('hi', 'Category “Ayurveda” added'), 'Category “Ayurveda” जुड़ गई');
  assert.equal(translate('hi', 'Line 3: Calpol 500 is deactivated'), 'लाइन 3: Calpol 500 बंद किया हुआ है');
  assert.equal(translate('hi', 'Could not read the bill: the AI is busy, try again in a minute. The AI’s work took 3 tokens'), 'बिल नहीं पढ़ा जा सका: AI अभी व्यस्त है, एक मिनट में फिर कोशिश कीजिए। AI के काम में 3 टोकन लगे');
  assert.equal(translate('hi', 'Line 2: Calpol — Expiry is required'), 'लाइन 2: Calpol — Expiry ज़रूरी है');
  assert.equal(translate('hi', 'Paid Ram'), 'Ram को चुका दिया');
  assert.equal(translate('hi', 'Ram Paid saved'), 'Ram Paid सेव हो गए');
  assert.equal(translate('hi', 'constructor'), 'constructor');
  assert.equal(translate('hi', 'Something nobody wrote'), 'Something nobody wrote');
});

void test('every Hindi entry keeps its {placeholders}', () => {
  const holes = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(',');
  for (const [k, v] of Object.entries(hi)) assert.equal(holes(v), holes(k), k);
});

void test('preview notes translate; ids, dates and other strings stay as they are', () => {
  const id = new Types.ObjectId();
  const at = new Date('2026-10-25T00:00:00Z');
  const out = sayNotes('hi', { rows: [{ id, at, name: 'Product not found', errors: ['Product name is missing'], warnings: [] }], notes: 'Product not found' });
  const [row] = out.rows;
  assert.ok(row);
  assert.equal(row.id, id);
  assert.equal(row.at, at);
  assert.equal(row.name, 'Product not found');
  assert.deepEqual(row.errors, ['Product का नाम नहीं है']);
  assert.equal(out.notes, 'Product not found');
  assert.equal(sayNotes('en', out), out);
});

void test('emails: the sign-in code and the invitation read in the chosen language; English stays the default', () => {
  const hiOtp = otpEmail('482913', 10, 'hi');
  assert.match(hiOtp.subject, /^482913 आपका .+ sign-in code है$/);
  assert.match(hiOtp.html, /<html lang="hi">/);
  assert.match(hiOtp.text, /यह 10 मिनट तक चलेगा।/);
  assert.match(otpEmail('482913', 10).subject, /^482913 is your .+ sign-in code$/);
  const bnInvite = inviteEmail({ shopName: 'Shri Ram Medical', roleName: 'Cashier', inviterName: 'Rohit Das', appUrl: 'https://x.test' }, 'bn');
  assert.match(bnInvite.subject, /^Rohit Das আপনাকে .+-এ Shri Ram Medical-এ আমন্ত্রণ জানিয়েছেন$/);
});

void test('v1.74: Tamil and Telugu — messages, filled-in pieces, every placeholder kept, and the sign-in email', () => {
  assert.equal(translate('ta', 'Product not found'), 'Product கிடைக்கவில்லை');
  assert.equal(translate('te', 'Rack A-2-1 added'), 'Rack A-2-1 జోడించబడింది');
  const holes = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(',');
  for (const book of [ta, te]) for (const [k, v] of Object.entries(book)) assert.equal(holes(v), holes(k), k);
  assert.deepEqual(Object.keys(ta), Object.keys(hi));
  assert.deepEqual(Object.keys(te), Object.keys(hi));
  const taOtp = otpEmail('482913', 10, 'ta');
  assert.match(taOtp.html, /<html lang="ta">/);
  assert.match(taOtp.text, /இது 10 நிமிடங்கள் வேலை செய்யும்\./);
});

void test('D132 import log: a shown message keeps our words and numbers, never the shop\u2019s own text', () => {
  const ours = new Set(['Salt / composition']);
  assert.equal(shapeOf('Calpol 500 is deactivated'), '{name} is deactivated');
  assert.equal(shapeOf('Salt / composition is at most 500 characters', ours), 'Salt / composition is at most 500 characters');
  assert.equal(shapeOf('Salt / composition is at most 500 characters'), '{label} is at most 500 characters');
  assert.equal(shapeOf('Some of the details are not valid'), 'Some of the details are not valid');
  assert.equal(shapeOf('Ram Kumar owes 300'), '(a message that is not in the word list)');
  assert.equal(shapeOf('Calpol — Expiry should look like 12/26 or 12/2026'), '… — Expiry should look like 12/26 or 12/2026');
  assert.doesNotMatch(shapeOf('Category “Ayurveda Special” doesn’t exist — ask for it in Settings → Inventory (MedBox24 adds it for every shop) or leave it blank'), /Ayurveda Special/);
});
