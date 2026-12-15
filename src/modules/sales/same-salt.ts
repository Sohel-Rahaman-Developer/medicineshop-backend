import { Types } from 'mongoose';
import { AppError } from '../../core/errors';
import type { TenantContext } from '../../core/middleware/tenant';
import { ProductModel } from '../products/product.model';
import { posSearch } from './sales.service';

// D110: medicines in stock with the same salt and strength, from the shop's own products — no AI. Salts compare as
// sets of words, so "Amoxycillin + Clavulanic Acid IP" and "clavulanic acid amoxycillin" are the same salt.

const SKIP = new Set(['ip', 'bp', 'usp', 'and', 'with', 'mg', 'mcg', 'ml', 'gm', 'iu', 'g', 'w', 'v']);

/** "Vit. B 12" and "B12" → "vitaminb12", so B12, D3 and C stay three salts; "60,000" and "60K" → "60000". */
export const tidySalt = (s: string) => s.toLowerCase()
  .replace(/(\d),(?=\d{3})/g, '$1')
  .replace(/\b(?:i|b|u\.? ?s)\. ?p\b/g, ' ')
  .replace(/\b(?:vit(?:amin)?s?\W*)?(?:(b)\W?(12|[1-9])|(d)\W?([23])|(k)\W?([127]))(?![\w.]|\s*(?:mg|mcg|iu|g)\b)/g, (_, ...m: (string | undefined)[]) => ` vitamin${m.slice(0, 6).join('')} `)
  .replace(/\bvit(?:amin)?s?\W*([a-k])\b/g, ' vitamin$1 ')
  .replace(/(?<![\d.])(\d+)\s*k\b/g, '$1000');
export const saltWords = (s: string) => [...new Set((tidySalt(s).match(/vitamin[a-k]\d+|[a-z]+/g) ?? []).filter((w) => !SKIP.has(w)))].sort().join(' ');
export const saltNumbers = (s: string) => [...new Set((tidySalt(s).replace(/vitamin[a-k]\d*/g, ' ').match(/\d[\d.]*/g) ?? []).map((x) => Number(x.replace(/\.+$/, ''))))].sort((a, b) => a - b).join(' ');

/** What a product's stored salt must contain to be worth reading: the longest word, or the vitamin as shops write it. */
const rawWord = (want: string) => {
  const words = want.split(' ').sort((a, b) => b.length - a.length);
  const plain = words.find((w) => !w.startsWith('vitamin'));
  const v = /^vitamin([a-k])(\d+)$/.exec(words[0] ?? '');
  return plain && plain.length > 2 ? plain : v ? `vit|\\b${v[1] ?? ''}\\W?${v[2] ?? ''}\\b` : 'vit';
};

type Asked = { salt: string; strength: string; notId: string | null };

/** For each salt (and its strength numbers, when given), up to six in-stock products as POS hits — the shelf read once. */
async function sameSaltFor(t: TenantContext, asked: Asked[]) {
  const wants = asked.map((a) => ({ want: saltWords(a.salt), nums: saltNumbers(`${a.salt} ${a.strength}`), notId: a.notId }));
  if (wants.every((w) => w.want.length < 3)) return asked.map(() => []);
  // Only products whose salt has one of these words are read.
  const words = [...new Set(wants.flatMap((w) => (w.want.length < 3 ? [] : [rawWord(w.want)])))];
  const rows = (await ProductModel.find({ shopId: t.shopId, isActive: true, 'stock.sellable': { $gt: 0 }, saltKey: { $regex: words.join('|') } }).select('salt strength').lean()).map((p) => ({ id: String(p._id), want: saltWords(p.salt), nums: saltNumbers(`${p.salt} ${p.strength}`) }));
  const picks = wants.map((w) => (w.want.length < 3 ? [] : rows.filter((p) => p.id !== w.notId && p.want === w.want && (!w.nums || p.nums === w.nums)).slice(0, 6).map((p) => p.id)));
  const ids = [...new Set(picks.flat())];
  const hits = ids.length ? (await posSearch(t, '', ids.length, ids)).items : [];
  return picks.map((list) => hits.filter((h) => list.includes(h.id)));
}

export const sameSaltIn = async (t: TenantContext, salt: string, strength: string, notId: string | null = null) => (await sameSaltFor(t, [{ salt, strength, notId }]))[0] ?? [];

/** For every product out of stock in a search: what else in stock has its salt and strength. */
export async function sameSaltMany(t: TenantContext, ids: string[]) {
  const found = await ProductModel.find({ shopId: t.shopId, _id: { $in: ids.map((id) => new Types.ObjectId(id)) } }).select('salt strength').lean();
  const options = await sameSaltFor(t, found.map((p) => ({ salt: p.salt, strength: p.strength, notId: String(p._id) })));
  return found.map((p, i) => ({ id: String(p._id), salt: [p.salt, p.strength].filter(Boolean).join(' '), options: options[i] ?? [] }));
}

/** For a product out of stock at the counter: what else in stock has its salt and strength. */
export async function sameSaltOf(t: TenantContext, id: string) {
  const p = await ProductModel.findOne({ shopId: t.shopId, _id: new Types.ObjectId(id) }).select('salt strength').lean();
  if (!p) throw AppError.notFound('Product not found');
  return { salt: [p.salt, p.strength].filter(Boolean).join(' '), options: await sameSaltIn(t, p.salt, p.strength, id) };
}
