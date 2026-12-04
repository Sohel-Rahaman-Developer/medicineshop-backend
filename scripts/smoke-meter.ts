// D109 checks: AI is paid by what it really used. Tokens become ₹0.10 each once (bought tokens keep their value, free
// ones go), each shop gets up to ₹10 of real AI cost free an IST month (used first, reset — never added up), and a job
// holds its worst case before it runs and takes its real cost × the margin after.
import { startFakeClaude } from './lib/fake-claude';
import { check, crash, finish, section, startHarness, type Res } from './lib/harness';
import { MA_AI } from './lib/ma-bill';

// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- test helper: the caller names the shape
const data = <T>(r: Res) => r.json.data as T;
const code = (r: Res) => `${r.status} ${r.json.error?.code ?? ''} ${r.json.error?.message ?? ''}`;
const reason = (r: Res) => (r.json.error as { details?: { reason?: string } } | undefined)?.details?.reason;
const shopBody = (name: string) => ({
  owner: { name: 'Rohit Agarwal', phone: '98300 41122' },
  shop: { name, address: { line1: '14B Park Street', city: 'Kolkata', state: 'West Bengal', pincode: '700016' }, phone: '033 2229 4410', drugLicenseNumber: 'WB/KOL/RLF20B/2021/0418', drugLicenseExpiry: '2031-03', pricingMode: 'MRP_INCLUSIVE' },
  termsVersion: '2026-11',
  agree: true,
});
const PHOTO = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(4000, 7)]);
const LEGACY = [{ code: 'c25', name: 'Starter', coins: 25, price: 29_900 }, { code: 'c100', name: 'Shop', coins: 100, price: 99_900 }, { code: 'c500', name: 'Busy shop', coins: 500, price: 449_900 }];

async function main() {
  const fake = await startFakeClaude();
  process.env.AI_BASE_URL = fake.url;
  const h = await startHarness({ freeMonthPaise: 1000 });
  const { AdminUserModel } = await import('../src/modules/admin/admin.model.js');
  const { AiReadModel, AiSettingsModel, CoinEntryModel, CoinOrderModel, CoinWalletModel } = await import('../src/modules/ai/ai.model.js');
  const { coinsPaid, moveCoins } = await import('../src/modules/ai/coins.js');
  const { settleJob, tokensToOnePaise, tokensToTenPaise } = await import('../src/modules/ai/meter.js');
  const { settleStuckReads } = await import('../src/modules/ai/bill-ai.js');
  const { coinValue, roomOf } = await import('../src/modules/ai/guard.js');
  const { aiSettings } = await import('../src/modules/ai/ai-settings.js');
  const { inTransaction } = await import('../src/core/transaction.js');
  const { istMonth } = await import('../src/utils/date.js');
  const { totpAt } = await import('../src/utils/totp.js');
  const { Types } = await import('mongoose');

  const owner = await h.signIn('rohit@meter1.test');
  const shopId = data<{ id: string }>(await owner.post('/shops', shopBody('Shri Ram Medical Store'))).id;
  owner.shopId = shopId;
  const shop = new Types.ObjectId(shopId);
  const ma = data<{ id: string }>(await owner.post('/suppliers', { name: 'M.A. Pharma', contactPerson: '', phone: '98360 90271', email: '', gstin: '', drugLicense: '', creditDays: 15, address: 'Hridaypur' })).id;
  const other = await h.signIn('mina@meter2.test');
  const otherShop = new Types.ObjectId(data<{ id: string }>(await other.post('/shops', shopBody('Mina Medical'))).id);
  const give = (s: InstanceType<typeof Types.ObjectId>, kind: 'purchase' | 'welcome' | 'grant', n: number) => inTransaction((session) => moveCoins(s, kind, n, `test ${kind}`, 'smoke', 'smoke', session));
  const wallet = async (s = shop) => CoinWalletModel.findOne({ shopId: s }).lean();

  section('1. Once: tokens become ₹0.10 each — bought tokens keep their value, free ones go');
  await AiSettingsModel.updateOne({ _id: 'ai' }, { $set: { packs: LEGACY, welcomeCoins: 100 } });
  await give(shop, 'purchase', 25);
  await give(shop, 'welcome', 10);
  await give(otherShop, 'welcome', 100);
  const moved = await tokensToTenPaise();
  const s1 = await aiSettings();
  check('packs: price ÷ 10 paise — ₹299 = 2,990, ₹999 = 9,990, ₹4,499 = 44,990 tokens; no more welcome tokens', s1.packs.map((p) => p.coins).join() === '2990,9990,44990' && s1.welcomeCoins === 0 && s1.oldCoinPaise === 762 && s1.tokensAt !== null, JSON.stringify(s1.packs));
  check('a shop that bought 25 (and was given 10): its 25 bought × ₹7.62 ÷ ₹0.08 = 2,381 new tokens; the 10 free go', moved === 2 && (await wallet())?.balance === 2381 && (await wallet())?.oldFreeGone === 10, JSON.stringify(await wallet()));
  check('…one “convert” line in its ledger saying so', Boolean(await CoinEntryModel.exists({ shopId: shop, kind: 'convert', coins: 2381 - 35, balance: 2381, text: { $regex: '25 bought tokens = 2381 new tokens' } })));
  check('a shop with only free tokens (100): 0 now, told the monthly free AI replaces them', (await wallet(otherShop))?.balance === 0 && Boolean(await CoinEntryModel.exists({ shopId: otherShop, kind: 'convert', coins: -100, balance: 0 })));
  check('…the guard no longer counts the 100 it no longer has', (await roomOf(otherShop, s1)).giftedPaise === 0);
  check('runs once: a second time changes nothing', (await tokensToTenPaise()) === 0 && (await wallet())?.balance === 2381);

  section('2. ₹10 of tokens free every month (100 at ₹0.10; as AI cost ₹10 × 0.8 ÷ 1.5 = ₹5.33), used first');
  await AdminUserModel.create({ email: 'root@meter.test', name: 'Root', role: 'super' });
  const root = h.client({ origin: 'http://localhost:3001' });
  await h.seedOtp('root@meter.test', '135790', 'admin');
  const secret = data<{ secret?: string }>(await root.post('/admin/auth/verify', { email: 'root@meter.test', otp: '135790' })).secret ?? '';
  await root.post('/admin/auth/totp', { code: totpAt(secret, Math.floor(Date.now() / 30_000)) });
  await root.put('/admin/ai/key', { apiKey: fake.key, reason: 'new key from Anthropic console' });
  const on = await root.put('/admin/ai/settings', { settings: { enabled: true, model: 'claude-sonnet-5-5', effort: 'low', coinsPerPage: 1, maxPages: 5, welcomeCoins: 0, targetMargin: 1.5, usdInr: 88, packs: s1.packs }, reason: 'AI reading on' });
  check('reading on (Sonnet: a page’s worst ₹7.92)', on.status === 200, code(on));
  // Start this part at 0 tokens without a take-back (a take-back rightly lowers what the guard lets the shop spend).
  await CoinWalletModel.updateOne({ shopId: shop }, { $set: { balance: 0 } });
  fake.answer = { bill: MA_AI, input: 3200, output: 2400 };
  const read = () => owner.post('/purchases/import/ai', { supplierId: ma, fileName: 'bill.jpg', data: `data:image/jpeg;base64,${PHOTO.toString('base64')}` });
  type Offer = { coinsPerPage: number; mostPerPage: number; free: { leftPaise: number; monthPaise: number; resetsOn: string; tokens: number; tokensLeft: number }; balance: number };
  const offer = async () => data<Offer>(await owner.get('/ai/offer'));
  const o0 = await offer();
  check('0 tokens, 100 free tokens (₹5.33 of AI): a page’s worst ₹7.92 needs ⌈(₹7.92 − ₹5.33) × 1.5 ÷ ₹0.08⌉ = 49 more, 149 without the free', o0.coinsPerPage === 49 && o0.mostPerPage === 149 && o0.free.leftPaise === 533 && o0.free.monthPaise === 533 && o0.free.tokens === 100 && o0.free.tokensLeft === 100 && o0.balance === 0, JSON.stringify(o0));
  await give(shop, 'grant', 49);
  const r1 = await read();
  const a1 = data<{ ai: { coins: number; freePaise: number; balance: number } }>(r1).ai;
  check('given the 49 → read: its real ₹2.68 came from the free AI, 0 tokens taken, the 49 back', r1.status === 200 && a1.coins === 0 && a1.freePaise === 268 && a1.balance === 49, code(r1));
  const w1 = await wallet();
  check('…₹2.68 of this month used, the month noted; one ledger line, 0 tokens, saying the free tokens paid', w1?.freeUsedPaise === 268 && w1.freeTotalPaise === 268 && w1.freeMonth === istMonth(new Date()) && w1.held === 0 && Boolean(await CoinEntryModel.exists({ shopId: shop, kind: 'read', coins: 0, text: { $regex: '[0-9]+ of this month’s free tokens' } })));
  const o1 = await offer();
  check('₹2.65 of free AI left (50 of the 100 tokens): the next page needs ⌈(₹7.92 − ₹2.65) × 1.5 ÷ ₹0.08⌉ = 99 tokens', o1.free.leftPaise === 265 && o1.coinsPerPage === 99 && o1.free.tokensLeft === 50, JSON.stringify(o1));
  const r2 = await read();
  check('with 49 tokens → 409 “buy tokens”, nothing used', r2.status === 409 && reason(r2) === 'NOT_ENOUGH_COINS' && (await wallet())?.freeUsedPaise === 268, code(r2));
  await give(shop, 'grant', 50);
  const r3 = await read();
  const a3 = data<{ ai: { coins: number; freePaise: number; balance: number } }>(r3).ai;
  check('given 50 more → read: the last ₹2.65 free, the other 3 paise × 1.5 ÷ ₹0.08 = 1 token, 98 left', r3.status === 200 && a3.coins === 1 && a3.freePaise === 265 && a3.balance === 98 && (await wallet())?.freeUsedPaise === 533 && (await wallet())?.held === 0, code(r3));
  const m = data<{ on: boolean; balance: number; free: { usedPaise: number; leftPaise: number; monthPaise: number; tokens: number; tokensLeft: number } }>(await owner.get('/ai/meter'));
  check('the header: 98 tokens, free 100 of 100 used', m.on && m.balance === 98 && m.free.usedPaise === 533 && m.free.leftPaise === 0 && m.free.tokens === 100 && m.free.tokensLeft === 0, JSON.stringify(m));
  check('the guard counts the free AI used: given 99 × ₹0.08 + free ₹5.33 ≥ the AI cost ₹5.36', (await roomOf(shop, await aiSettings())).leftPaise >= 0 && (await roomOf(shop, await aiSettings())).giftedPaise === 99 * 8 + 533);

  section('3. A new month starts the free AI again — never added up');
  await CoinWalletModel.updateOne({ shopId: shop }, { $set: { freeMonth: '2026-01' } });
  const o2 = await offer();
  check('last month’s free AI used doesn’t count: 100 free tokens again, never more', o2.free.leftPaise === 533 && o2.free.tokensLeft === 100 && o2.coinsPerPage === 49, JSON.stringify(o2));
  const r4 = await read();
  check('the month’s first read starts from 0: ₹2.68 used this month', r4.status === 200 && (await wallet())?.freeUsedPaise === 268 && (await wallet())?.freeMonth === istMonth(new Date()) && (await wallet())?.freeTotalPaise === 801, code(r4));

  section('4. Once: tokens become ₹0.01 each (₹1 = 100 tokens) — every balance × 10, the same money, AI never paused');
  // Room for one more page while a stopped read still counts at its worst.
  await give(shop, 'grant', 200);
  const sBefore = await aiSettings();
  const roomBefore = await roomOf(shop, sBefore);
  const bal = (await wallet())?.balance ?? 0;
  const old = new Date(Date.now() - 30 * 60_000);
  const month = istMonth(new Date());
  const readDoc = (id: InstanceType<typeof Types.ObjectId>, s: InstanceType<typeof Types.ObjectId>, coins: number, at: Date) => ({ _id: id, shopId: s, shopName: 'Shop', userId: new Types.ObjectId(), userName: 'Rohit', supplierName: 'M.A. Pharma', fileName: 'bill.jpg', fileType: 'image', kind: 'bill', pages: 1, coins, hold: { coins, freePaise: 0, month }, model: 'claude-sonnet-5-5', status: 'running', refunded: false, lines: 0, costPaise: 0, inputTokens: 0, outputTokens: 0, createdAt: at, updatedAt: at });
  // A read that stopped 30 minutes ago still holding 5 tokens, and 2 more held that no job accounts for.
  const deadId = new Types.ObjectId();
  await AiReadModel.collection.insertOne(readDoc(deadId, shop, 5, old));
  await CoinWalletModel.updateOne({ shopId: shop }, { $inc: { held: 7 } });
  // A read still running on the other shop, holding 3.
  await give(otherShop, 'grant', 40);
  const liveId = new Types.ObjectId();
  await AiReadModel.collection.insertOne(readDoc(liveId, otherShop, 3, new Date()));
  await CoinWalletModel.updateOne({ shopId: otherShop }, { $inc: { balance: -3, held: 3 } });
  // An order for a ₹299 pack made in ₹0.10 tokens (2,990), paid after the move.
  await CoinOrderModel.collection.insertOne({ shopId: shop, packCode: 'c25', packName: 'Starter', coins: 2990, amount: 29_900, gst: 4561, razorpayOrderId: 'order_paise_1', status: 'created', source: 'test', createdBy: new Types.ObjectId(), createdByName: 'Rohit', createdAt: new Date(), updatedAt: new Date() });
  // A shop the old move (v1.60.0–1.60.3) had already moved — its wallet and its stopped read's hold × 10 — while AI stayed paused.
  const third = new Types.ObjectId();
  await CoinWalletModel.collection.insertOne({ shopId: third, balance: 500, held: 50, tokenPaise: 1, freeUsedPaise: 0, freeTotalPaise: 0, oldFreeGone: 0, askFree: 0, askAi: false, createdAt: old, updatedAt: old });
  const thirdRead = new Types.ObjectId();
  await AiReadModel.collection.insertOne(readDoc(thirdRead, third, 50, old));
  // A wallet from before `held` existed (live: 14 Oct shop) — × 10 on the missing field was NaN, every 10 min.
  const legacy = new Types.ObjectId();
  await CoinWalletModel.collection.insertOne({ shopId: legacy, balance: 0, askAi: true, askFree: 0, createdAt: old, updatedAt: old });
  await AiSettingsModel.updateOne({ _id: 'ai' }, { $set: { tokensMoving: true } });

  const firstRun = await tokensToOnePaise();
  const sAfter = await aiSettings();
  check('at once: the packs × 10 — ₹299 = 29,900 tokens — and AI is not paused', sAfter.packs.map((p) => p.coins).join() === '29900,99900,449900' && sAfter.paiseAt !== null && !sAfter.tokensMoving && sAfter.tenCoinPaise === 8, JSON.stringify(sAfter.packs));
  const w4 = await wallet();
  check(`…and every wallet in the same run: this shop ${String(bal)} → ${String(bal * 10)} tokens, its 7 held → 70`, firstRun === 3 && w4?.balance === bal * 10 && w4.held === 70 && w4.tokenPaise === 1, `${String(firstRun)} ${JSON.stringify(w4)}`);
  check('…one “convert” line in its history: the same money', Boolean(await CoinEntryModel.exists({ shopId: shop, kind: 'convert', coins: bal * 9, balance: bal * 10, text: { $regex: 'the same money' } })));
  const ow = await wallet(otherShop);
  check('a shop with a read still running moves too — nothing waits: 37 → 370, its 3 held → 30', ow?.balance === 370 && ow.held === 30 && ow.tokenPaise === 1, JSON.stringify(ow));
  const lw = await wallet(legacy);
  check('a wallet with no “held” field moves too: 0 tokens, 0 held, no NaN', lw?.balance === 0 && lw.held === 0 && lw.tokenPaise === 1, JSON.stringify(lw));
  const tw = await wallet(third);
  check('a shop the old move had already moved is not moved again (500, 50 held); its stopped read’s hold is marked as ₹0.01 tokens', tw?.balance === 500 && tw.held === 50 && (await AiReadModel.findById(thirdRead).lean())?.hold?.tokenPaise === 1, JSON.stringify(tw));
  const roomAfter = await roomOf(shop, sAfter);
  check(`the guard’s money is the same before and after: given ₹${(roomBefore.giftedPaise / 100).toFixed(2)}, may cost up to ₹${(roomBefore.allowancePaise / 100).toFixed(2)} in all`, roomAfter.giftedPaise === roomBefore.giftedPaise && roomAfter.allowancePaise === roomBefore.allowancePaise, JSON.stringify([roomBefore, roomAfter]));
  check('a token now brings in ₹0.0084 (₹0.01 less 18% GST, rounded down)', coinValue(sAfter) === 0.84, String(coinValue(sAfter)));

  const ended = await inTransaction((session) => settleJob(otherShop, sAfter, { coins: 3, freePaise: 0, month }, 0, { kind: 'read', text: '', byName: 'smoke', ref: String(liveId) }, session));
  check('a read that started before the move and ends after it: its 3 ₹0.10 tokens come back as 30', ended.balance === 400 && (await wallet(otherShop))?.held === 0, JSON.stringify(ended));
  await AiReadModel.updateOne({ _id: liveId }, { $set: { status: 'failed' } });
  const back = await settleStuckReads();
  check('stopped reads give back theirs: this shop’s 5 → 50; the shop moved earlier gets 50 (not 500)', back >= 2 && (await wallet())?.balance === bal * 10 + 50 && (await wallet())?.held === 20 && (await wallet(third))?.balance === 550 && (await wallet(third))?.held === 0, JSON.stringify([await wallet(), await wallet(third)]));
  const paid = await coinsPaid('order_paise_1', 'pay_paise_1', 29_900, 'test', null);
  check('the order made for 2,990 ₹0.10 tokens, paid after the move → 29,900 tokens (₹299, the same money)', !paid.replayed && paid.balance === bal * 10 + 50 + 29_900, JSON.stringify(paid.balance));
  const o4 = await offer();
  check('a page now: ⌈₹7.92 × 1.5 ÷ ₹0.0084⌉ = 1,415 tokens at most (₹14.15 — was 149 × ₹0.10)', o4.mostPerPage === 1415, JSON.stringify(o4));
  check('₹10 free is now 1,000 tokens (₹10 × 0.84 ÷ 1.5 = ₹5.60 of AI)', o4.free.tokens === 1000 && o4.free.monthPaise === 560, JSON.stringify(o4.free));
  const r5 = await read();
  const newest = await AiReadModel.findOne({ shopId: shop, status: { $ne: 'running' } }).sort({ createdAt: -1 }).lean();
  check('AI runs straight away; a new hold is in ₹0.01 tokens', r5.status === 200 && newest?.hold?.tokenPaise === 1, code(r5));
  check('runs once: a second time moves nothing', (await tokensToOnePaise()) === 0 && (await wallet(otherShop))?.balance === 400);

  await fake.close();
  await h.close();
  finish();
}

main().catch(crash);
