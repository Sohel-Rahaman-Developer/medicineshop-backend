import assert from 'node:assert/strict';
import { test } from 'node:test';
import { saltNumbers, saltWords } from '../../src/modules/sales/same-salt';

void test('one vitamin written many ways is one salt', () => {
  for (const s of ['Vitamin B12', 'Vit. B 12', 'vitamin b-12', 'VitaminB12', 'B12', 'Vitamin B12 500mcg', 'Vit B12 IP']) assert.equal(saltWords(s), 'vitaminb12', s);
  for (const s of ['Vitamin C', 'Vit. C', 'Vitamin C 500 mg', 'Vitamin C I.P.']) assert.equal(saltWords(s), 'vitaminc', s);
  for (const s of ['Vitamin D3', 'D3', 'Vit D3 60,000 IU', 'vit d 3 60K']) assert.equal(saltWords(s), 'vitamind3', s);
});

void test('different vitamins and letters stay different', () => {
  const all = ['Vitamin A', 'Vitamin B1', 'Vitamin B6', 'Vitamin B12', 'Vitamin C', 'Vitamin D', 'Vitamin D2', 'Vitamin D3', 'Vitamin E', 'Vitamin K', 'Vitamin K1', 'B Complex', 'Hepatitis A Vaccine', 'Hepatitis B Vaccine', 'Amlodipine', 'S-Amlodipine'].map(saltWords);
  assert.equal(new Set(all).size, all.length, all.join(' / '));
});

void test('a dose beside the letter is not part of the vitamin', () => {
  assert.equal(saltWords('Vitamin D 2 mcg'), 'vitamind');
  assert.equal(saltWords('Vitamin B12 + Folic Acid'), 'acid folic vitaminb12');
});

void test('the order of salts, IP / BP and units do not matter', () => {
  assert.equal(saltWords('Amoxycillin + Clavulanic Acid IP'), saltWords('clavulanic acid, amoxycillin B.P.'));
  assert.equal(saltWords('Paracetamol 500mg'), saltWords('Paracetamol I.P.'));
});

void test('strength numbers: commas, K, repeats; the 12 of B12 is not a strength', () => {
  assert.equal(saltNumbers('Vitamin D3 60,000 IU'), '60000');
  assert.equal(saltNumbers('Vitamin D3 60K'), '60000');
  assert.equal(saltNumbers('Paracetamol 650 650 mg'), '650');
  assert.equal(saltNumbers('Amoxycillin 500mg + 125 mg'), '125 500');
  assert.equal(saltNumbers('Vitamin B12'), '');
  assert.equal(saltNumbers('Budesonide 0.5 mg.'), '0.5');
});
