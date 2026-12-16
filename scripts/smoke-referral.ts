// D80 + D129 checks: referral codes at signup, the new shop's discount, the referrer's free months once the new shop
// really uses MedBox24, older referrals on their old terms, and the admin setting the terms and the referrer.
import { Types } from 'mongoose';
import { oldPriceList } from './lib/basic-plans';
import { check, crash, finish, section, startHarness, type Res } from './lib/harness';

// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- test helper: the caller names the shape
const data = <T>(r: Res) => r.json.data as T;
const code = (r: Res) => `${r.status} ${r.json.error?.code ?? ''} ${r.json.error?.message ?? ''}`;
const fieldOf = (r: Res) => ((r.json.error?.details as { field: string; message: string }[] | undefined) ?? [])[0];

const shopBody = (name: string, referralCode?: string) => ({
  owner: { name: 'Rohit Agarwal', phone: '98300 41122' },
  shop: { name, address: { line1: '14B Park Street', city: 'Kolkata', state: 'West Bengal', pincode: '700016' }, phone: '033 2229 4410', drugLicenseNumber: 'WB/KOL/RLF20B/2021/0418', drugLicenseExpiry: '2031-03', pricingMode: 'MRP_INCLUSIVE' },
  termsVersion: '2026-11',
  agree: true,
  ...(referralCode === undefined ? {} : { referralCode }),
});

interface Offer { kind: 'welcome' | 'reward'; pct: number; until: string | null }
interface Sub { status: string; offer: Offer | null; plans: { code: string; price: number; pay: number }[]; endDate: string }
interface Use { months: number; needDays: number; needProducts: number; days: number; products: number }
interface Ref { use: Use | null; id: string; referee: { id: string; name: string }; referrer: { id: string; name: string }; source: string; status: string; streakDays: number; qualifyDays: number; reward: string; rewardPct: number; welcome: { pct: number; used: boolean } }
interface Mine { enabled: boolean; code: string; newShopPct: number; newShopDays: number; rewardMonths: number; needDays: number; needProducts: number; offer: Offer | null; referredBy: Ref | null; referred: Ref[]; rewardsReady: number }
interface Pay { id: string; amount: number; gst: number; invoiceNumber: string | null; discount: { kind: string; pct: number; off: number; listAmount: number } | null }

const DAY = 86_400_000;

async function main() {
  const h = await startHarness();
  // Payment mechanics on the list before D113 (₹499 / ₹3,600, GST inside); the D113 list is smoke-plans'.
  await oldPriceList();
  const { ReferralModel } = await import('../src/modules/referral/referral.model.js');
  const { SubscriptionModel } = await import('../src/modules/subscription/subscription.model.js');
  const { SubscriptionPaymentModel } = await import('../src/modules/subscription/billing.model.js');
  const { ShopModel } = await import('../src/modules/shops/shop.model.js');
  const { AdminUserModel, AdminAuditModel } = await import('../src/modules/admin/admin.model.js');
  const { totpAt } = await import('../src/utils/totp.js');

  const ownerOf = async (email: string, name: string, ref?: string) => {
    const c = await h.signIn(email);
    const r = await c.post('/shops', shopBody(name, ref));
    if (r.status !== 201) throw new Error(`shop ${name}: ${code(r)}`);
    const id = data<{ id: string }>(r).id;
    c.shopId = id;
    return Object.assign(c, { id });
  };
  type Owner = Awaited<ReturnType<typeof ownerOf>>;
  const mine = async (o: Owner) => data<Mine>(await o.get('/referral'));
  const sub = async (o: Owner) => data<Sub>(await o.get('/subscription'));
  const payPlan = async (o: Owner, planCode: string) => {
    const ord = data<{ orderId: string; amount: number }>(await o.post('/subscription/order', { planCode }));
    const r = await o.post('/subscription/test-pay', { orderId: ord.orderId });
    if (r.status !== 200) throw new Error(`pay: ${code(r)}`);
    return { order: ord, pay: data<Pay>(r) };
  };
  const refOf = async (shopId: string) => ReferralModel.findOne({ refereeShopId: shopId }).lean();
  /** A referral made before D129: a % off the referrer's payment after paid months in a row. */
  const oldTerms = async (shopId: string, rewardPct = 10, qualifyDays = 90) => ReferralModel.updateOne({ refereeShopId: shopId }, { $set: { rule: 'paid', rewardPct, qualifyDays }, $unset: { rewardMonths: 1, needDays: 1, needProducts: 1 } });
  /** The plan ran out 10 days ago (past the 7 days' grace): the next payment starts a new run. */
  const lapse = async (shopId: string) => SubscriptionModel.updateOne({ shopId }, { $set: { endDate: new Date(Date.now() - 10 * DAY) } });

  section('1. Every shop has its own code; a new owner types it at signup');
  const a = await ownerOf('arjun@ref1.test', 'Shri Ram Medical Store');
  const ma = await mine(a);
  check('the code is the name and 3 digits (SHRIR482), and the program is on with 10% / 30 days, and 2 months free for bills on 20 days and 50 products', /^SHRIR[2-9]{3}$/.test(ma.code) && ma.enabled && ma.newShopPct === 10 && ma.newShopDays === 30 && ma.rewardMonths === 2 && ma.needDays === 20 && ma.needProducts === 50, JSON.stringify(ma));
  check('asked again → the same code', (await mine(a)).code === ma.code);
  const bUser = await h.signIn('bina@ref1.test');
  const typed = `${ma.code.slice(0, 4).toLowerCase()} ${ma.code.slice(4)}`;
  const chk = await bUser.get(`/referral/check?code=${encodeURIComponent(typed)}`);
  check('typed in small letters with a space → found: Shri Ram, 10% within 30 days', chk.status === 200 && data<{ shopName: string; newShopPct: number }>(chk).shopName === 'Shri Ram Medical Store' && data<{ newShopPct: number }>(chk).newShopPct === 10, code(chk));
  const own = await a.get(`/referral/check?code=${ma.code}`);
  check('the owner checks their own code → 422 "your own shop’s code"', own.status === 422 && /own shop/.test(fieldOf(own)?.message ?? ''), code(own));
  check('a code nobody has → 422', (await bUser.get('/referral/check?code=NOPE999')).status === 422);
  const badShop = await bUser.post('/shops', shopBody('Bina Medicos', 'NOPE999'));
  check('signup with a wrong code → 422 on referralCode, and no shop is made', badShop.status === 422 && fieldOf(badShop)?.field === 'body.referralCode' && !(await ShopModel.exists({ name: 'Bina Medicos' })), code(badShop));
  const okShop = await bUser.post('/shops', shopBody('Bina Medicos', typed));
  const b = Object.assign(bUser, { id: data<{ id: string }>(okShop).id });
  b.shopId = b.id;
  const rb = await refOf(b.id);
  check('signup with the code → the shop, and a referral from Shri Ram (signup, 10%, 30 days; 2 months for 20 days and 50 products)', okShop.status === 201 && rb?.source === 'signup' && String(rb.referrerShopId) === a.id && rb.newShopPct === 10 && rb.rule === 'use' && rb.rewardMonths === 2 && rb.needDays === 20 && rb.needProducts === 50 && Math.abs(rb.newShopUntil.getTime() - Date.now() - 30 * DAY) < 60_000, code(okShop));
  const a2 = await a.post('/shops', shopBody('Shri Ram Branch 2', ma.code));
  check('the same owner opening a second shop with their own code → 422', a2.status === 422 && fieldOf(a2)?.field === 'body.referralCode', code(a2));

  section('2. The new shop’s welcome: off its first payment only');
  // Sections 2 to 5: referrals made before D129 keep the terms they were made with.
  await oldTerms(b.id);
  const sb = await sub(b);
  const monthly = sb.plans.find((p) => p.code === 'monthly');
  check('Plan shows the welcome 10%: Monthly ₹499 → pay ₹449 (whole rupees)', sb.offer?.kind === 'welcome' && sb.offer.pct === 10 && monthly?.price === 49_900 && monthly.pay === 44_900, JSON.stringify(sb.offer));
  check('Shri Ram itself has nothing to take yet', (await sub(a)).offer === null);
  const p1 = await payPlan(b, 'monthly');
  // v1.51.0: the discount first, then 2% on what is left — ₹449 + ₹8.98 (charging first would make ₹458.08).
  check('the order is ₹449 + 2% online payment charge ₹8.98 = ₹457.98; GST worked out on each part', p1.order.amount === 45_798 && p1.pay.amount === 45_798 && p1.pay.gst === 6_849 + 137, JSON.stringify(p1.pay));
  check('the payment says what came off: welcome 10% = ₹50 of ₹499', p1.pay.discount?.kind === 'welcome' && p1.pay.discount.pct === 10 && p1.pay.discount.off === 5_000 && p1.pay.discount.listAmount === 49_900);
  const inv = await b.get(`/subscription/payments/${p1.pay.id}/invoice`);
  check('its tax invoice downloads', inv.status === 200 && inv.headers.get('content-type') === 'application/pdf', code(inv));
  const sb2 = await sub(b);
  check('after the first payment the welcome is gone: full price again', sb2.offer === null && sb2.plans.find((p) => p.code === 'monthly')?.pay === 49_900);
  const rb2 = await refOf(b.id);
  check('referral: welcome used, 30 days paid of 90, still waiting', Boolean(rb2?.welcomePaymentId) && rb2?.streakDays === 30 && rb2.status === 'pending' && rb2.reward === 'none');

  section('3. Old terms — the referrer’s reward: 3 months in a row; a lapse starts again');
  await payPlan(b, 'monthly');
  check('second month while the first runs → 60 days in a row, still waiting', (await refOf(b.id))?.streakDays === 60 && (await refOf(b.id))?.status === 'pending');
  await lapse(b.id);
  await payPlan(b, 'monthly');
  check('the plan ran out, then paid → the run starts again at 30 (not 90)', (await refOf(b.id))?.streakDays === 30 && (await refOf(b.id))?.status === 'pending', String((await refOf(b.id))?.streakDays));
  check('Shri Ram still has no reward', (await sub(a)).offer === null && (await mine(a)).rewardsReady === 0);
  await payPlan(b, 'monthly');
  await payPlan(b, 'monthly');
  const rb3 = await refOf(b.id);
  check('three months in a row → qualified; Shri Ram’s reward is ready', rb3?.status === 'qualified' && rb3.streakDays === 90 && rb3.reward === 'ready' && Boolean(rb3.qualifiedAt));
  const ma2 = await mine(a);
  check('Shri Ram sees Bina Medicos as qualified, 1 reward ready', ma2.rewardsReady === 1 && ma2.referred[0]?.referee.name === 'Bina Medicos' && ma2.referred[0].status === 'qualified');
  check('Bina sees who referred it', (await mine(b)).referredBy?.referrer.name === 'Shri Ram Medical Store');
  const sa = await sub(a);
  check('Shri Ram’s plan screen: reward 10% → Yearly ₹3,600 → pay ₹3,240', sa.offer?.kind === 'reward' && sa.offer.pct === 10 && sa.plans.find((p) => p.code === 'yearly')?.pay === 324_000, JSON.stringify(sa.offer));
  const pa = await payPlan(a, 'monthly');
  check('Shri Ram pays Monthly with the reward → ₹449 + ₹8.98 charge, reward used on that payment', pa.pay.amount === 45_798 && pa.pay.discount?.kind === 'reward' && (await refOf(b.id))?.reward === 'used' && String((await refOf(b.id))?.rewardPaymentId) === pa.pay.id);
  check('the next payment is full price again (one reward, one payment)', (await sub(a)).offer === null);

  section('4. Old terms — yearly qualifies at once; two rewards are two payments');
  const d = await ownerOf('dev@ref1.test', 'Dev Pharmacy', ma.code);
  const e = await ownerOf('esha@ref1.test', 'Esha Medicals', ma.code);
  await oldTerms(d.id);
  await oldTerms(e.id);
  const pd = await payPlan(d, 'yearly');
  check('Dev pays Yearly with the welcome → ₹3,240 + ₹64.80 charge, and qualifies with one payment (365 ≥ 90)', pd.pay.amount === 330_480 && (await refOf(d.id))?.status === 'qualified');
  await payPlan(e, 'yearly');
  check('Esha too → Shri Ram has 2 rewards ready', (await mine(a)).rewardsReady === 2);
  const pa2 = await payPlan(a, 'monthly');
  check('Shri Ram pays once → only one reward is spent (the older, Dev’s), one still waits', pa2.pay.discount?.kind === 'reward' && (await refOf(d.id))?.reward === 'used' && (await refOf(e.id))?.reward === 'ready' && (await mine(a)).rewardsReady === 1);

  section('5. A fully refunded month doesn’t count; the welcome has a deadline');
  const f = await ownerOf('farid@ref1.test', 'Farid Drug House', ma.code);
  await oldTerms(f.id);
  const pf = await payPlan(f, 'monthly');
  await SubscriptionPaymentModel.updateOne({ _id: pf.pay.id }, { $set: { refunded: pf.pay.amount } });
  await payPlan(f, 'monthly');
  await payPlan(f, 'monthly');
  check('3 months paid but the first was refunded in full → 60 days, not qualified', (await refOf(f.id))?.streakDays === 60 && (await refOf(f.id))?.status === 'pending', String((await refOf(f.id))?.streakDays));
  const late = await ownerOf('gita@ref1.test', 'Gita Medical Hall', ma.code);
  await ReferralModel.updateOne({ refereeShopId: late.id }, { $set: { newShopUntil: new Date(Date.now() - DAY) } });
  check('a new shop that pays after its 30 days → no welcome', (await sub(late)).offer === null && (await sub(late)).plans.find((p) => p.code === 'monthly')?.pay === 49_900);

  section('6. Admin: the terms, and the referrer an owner forgot to type');
  await AdminUserModel.create({ email: 'boss@medshop.test', name: 'Boss', role: 'super' });
  await AdminUserModel.create({ email: 'help@medshop.test', name: 'Helpdesk', role: 'support' });
  await AdminUserModel.create({ email: 'view@medshop.test', name: 'Viewer', role: 'viewer' });
  const login = async (email: string) => {
    const c = h.client({ origin: 'http://localhost:3001' });
    await h.seedOtp(email, '135790', 'admin');
    const s = data<{ secret?: string }>(await c.post('/admin/auth/verify', { email, otp: '135790' })).secret ?? '';
    await c.post('/admin/auth/totp', { code: totpAt(s, Math.floor(Date.now() / 30_000)) });
    return c;
  };
  const boss = await login('boss@medshop.test');
  const help = await login('help@medshop.test');
  const viewer = await login('view@medshop.test');
  const list = await viewer.get('/admin/referrals');
  check('every admin sees the referral list: 5 referrals, newest first', list.status === 200 && data<{ rows: Ref[] }>(list).rows.length === 5 && data<{ rows: Ref[] }>(list).rows[0]?.referee.name === 'Gita Medical Hall', code(list));
  const terms = { enabled: true, newShopPct: 5, newShopDays: 60, rewardMonths: 3, needDays: 10, needProducts: 5 };
  check('support can’t change the terms → 403', (await help.put('/admin/referrals/settings', { settings: terms, reason: 'New offer for October' })).status === 403);
  check('no reason → 422', (await boss.put('/admin/referrals/settings', { settings: terms, reason: '' })).status === 422);
  check('more than 50%, 13 months, 31 of 30 days or the old percent terms → 422', (await Promise.all([{ ...terms, newShopPct: 60 }, { ...terms, rewardMonths: 13 }, { ...terms, needDays: 31 }, { ...terms, rewardPct: 10 }].map((settings) => boss.put('/admin/referrals/settings', { settings, reason: 'New offer for October' })))).every((r) => r.status === 422));
  const saved = await boss.put('/admin/referrals/settings', { settings: terms, reason: 'New offer for October' });
  check('super sets 5% within 60 days, 3 months for 10 days and 5 products → saved and on the admin log', saved.status === 200 && (await mine(a)).rewardMonths === 3 && (await mine(a)).needDays === 10 && (await mine(a)).needProducts === 5 && Boolean(await AdminAuditModel.exists({ action: 'referral_settings', reason: 'New offer for October' })), code(saved));
  check('a promise already made doesn’t move: Shri Ram’s waiting reward is still 10%', (await sub(a)).offer?.pct === 10);

  const g = await ownerOf('hari@ref1.test', 'Hari Medicine Centre');
  check('a shop that skipped the code has no discount', (await sub(g)).offer === null && !(await refOf(g.id)));
  const found = await help.get(`/admin/shops?q=${ma.code.toLowerCase()}`);
  check('admin finds Shri Ram by its code', data<{ id: string }[]>(found).map((s) => s.id).join() === a.id, code(found));
  check('viewer can’t set a referrer → 403', (await viewer.put(`/admin/shops/${g.id}/referrer`, { referrerShopId: a.id, reason: 'Owner called us' })).status === 403);
  check('a shop as its own referrer → 422', (await help.put(`/admin/shops/${g.id}/referrer`, { referrerShopId: g.id, reason: 'Owner called us' })).status === 422);
  const loop = await help.put(`/admin/shops/${a.id}/referrer`, { referrerShopId: b.id, reason: 'Owner called us' });
  check('Bina was referred by Shri Ram → Shri Ram can’t be Bina’s → 422', loop.status === 422 && /other way round/.test(fieldOf(loop)?.message ?? ''), code(loop));
  const set = await help.put(`/admin/shops/${g.id}/referrer`, { referrerShopId: a.id, reason: 'Owner called us' });
  const rg = await refOf(g.id);
  check('support sets Shri Ram as Hari’s referrer → saved with today’s terms (5%, 3 months for 10 days and 5 products)', set.status === 200 && rg?.source === 'admin' && rg.newShopPct === 5 && rg.rule === 'use' && rg.rewardMonths === 3 && rg.needDays === 10 && rg.needProducts === 5 && data<{ referral: { referredBy: Ref | null } }>(set).referral.referredBy?.referrer.name === 'Shri Ram Medical Store', code(set));
  const sg = await sub(g);
  check('Hari now gets 5% off its first payment: ₹499 → ₹474', sg.offer?.kind === 'welcome' && sg.offer.pct === 5 && sg.plans.find((p) => p.code === 'monthly')?.pay === 47_400, JSON.stringify(sg.offer));
  const moved = await help.put(`/admin/shops/${g.id}/referrer`, { referrerShopId: b.id, reason: 'Wrong shop, it was Bina' });
  check('changed to Bina → saved; the shop’s own log says who it was before', moved.status === 200 && String((await refOf(g.id))?.referrerShopId) === b.id && Boolean(await AdminAuditModel.exists({ shopId: g.id, action: 'referral_set', text: { $regex: 'was Shri Ram' } })));
  await oldTerms(g.id, 15, 30);
  await payPlan(g, 'monthly');
  check('old terms, 1 month: Hari pays one month → qualified, Bina’s 15% reward is ready', (await refOf(g.id))?.status === 'qualified' && (await sub(b)).offer?.pct === 15);
  const settled = await help.put(`/admin/shops/${g.id}/referrer`, { referrerShopId: a.id, reason: 'Change it back' });
  check('after the reward is earned the referrer can’t change → 409', settled.status === 409, code(settled));
  const acc = await (async () => {
    await AdminUserModel.create({ email: 'acc@medshop.test', name: 'Accounts', role: 'accounts' });
    return login('acc@medshop.test');
  })();
  const man = await acc.post('/admin/payments/manual', { shopId: b.id, planCode: 'monthly', reference: 'UTR 4455', reason: 'Paid by bank transfer' });
  check('a payment the accounts desk records takes the reward too: ₹499 − 15% = ₹424, and no online payment charge', man.status === 200 && data<Pay>(man).amount === 42_400 && !(data<Pay>(man) as Pay & { charge?: unknown }).charge && data<Pay>(man).discount?.kind === 'reward', code(man));
  const removeFrom = await ownerOf('isha@ref1.test', 'Isha Pharma');
  await help.put(`/admin/shops/${removeFrom.id}/referrer`, { referrerShopId: a.id, reason: 'Owner called us' });
  const rm = await help.put(`/admin/shops/${removeFrom.id}/referrer`, { referrerShopId: null, reason: 'Owner was wrong' });
  check('a waiting referral can be removed', rm.status === 200 && !(await refOf(removeFrom.id)) && (await sub(removeFrom)).offer === null, code(rm));
  check('remove again → 409', (await help.put(`/admin/shops/${removeFrom.id}/referrer`, { referrerShopId: null, reason: 'Owner was wrong' })).status === 409);
  const page = data<{ referral: { code: string; referred: Ref[] } }>(await viewer.get(`/admin/shops/${a.id}`));
  check('the shop page shows its code and the shops it brought (Dev, Esha, Farid, Gita, Bina)', page.referral.code === ma.code && page.referral.referred.length === 5);

  section('7. Program off: no new codes, earned rewards still count');
  await boss.put('/admin/referrals/settings', { settings: { ...terms, enabled: false }, reason: 'Pause the offer' });
  const meta = data<{ referral: { enabled: boolean } }>(await (await h.signIn('jai@ref1.test')).get('/shops/onboarding'));
  check('onboarding hides the box (enabled: false)', !meta.referral.enabled);
  const j = await h.signIn('jai@ref1.test');
  const off = await j.post('/shops', shopBody('Jai Medical', ma.code));
  check('signup with a code while off → 422 on referralCode', off.status === 422 && fieldOf(off)?.field === 'body.referralCode', code(off));
  check('Shri Ram’s reward from Esha still applies', (await sub(a)).offer?.kind === 'reward');

  section('8. D129: free months for the referrer once the new shop really uses MedBox24');
  const { settleUse, bestWindow } = await import('../src/modules/referral/referral.service.js');
  const { tick } = await import('../src/modules/notifications/jobs.js');
  const { refreshUsage } = await import('../src/modules/activity/work.service.js');
  const { SaleModel } = await import('../src/modules/sales/sale.model.js');
  const { ProductModel } = await import('../src/modules/products/product.model.js');
  const { NotificationModel } = await import('../src/modules/notifications/notification.model.js');
  const { AuditLogModel } = await import('../src/modules/audit/audit.model.js');
  const { addMonths } = await import('../src/utils/date.js');
  const iso = (n: number) => new Date(Date.UTC(2026, 10, n)).toISOString().slice(0, 10);
  check('20 days spread over 30 count; the same 20 over 31 are 19', bestWindow([...Array.from({ length: 19 }, (_, i) => iso(i + 1)), iso(30)]) === 20 && bestWindow([...Array.from({ length: 19 }, (_, i) => iso(i + 1)), iso(31)]) === 19);
  check('no bills → 0; two bills on a day are one day', bestWindow([]) === 0 && bestWindow([iso(3), iso(3), iso(4)]) === 2);

  await boss.put('/admin/referrals/settings', { settings: { enabled: true, newShopPct: 10, newShopDays: 30, rewardMonths: 2, needDays: 20, needProducts: 50 }, reason: 'Two months for real use' });
  let serial = 0;
  /** Bills at 12:00 UTC on these days ago. */
  const bills = async (shopId: string, daysAgo: number[], status = 'completed') => {
    const noon = Math.floor(Date.now() / DAY) * DAY;
    await SaleModel.collection.insertMany(daysAgo.map((n) => ({ shopId: new Types.ObjectId(shopId), billDate: new Date(Math.min(Date.now(), noon + DAY / 2) - n * DAY), status, billNumber: `T-${String(++serial)}`, clientRequestId: `t-${String(serial)}`, fy: '2026-27', lines: [], payments: [], grandTotal: 0, totalDiscount: 0 })));
  };
  const products = async (shopId: string, n: number, isActive = true) => {
    await ProductModel.collection.insertMany(Array.from({ length: n }, () => ({ shopId: new Types.ObjectId(shopId), name: `Item ${String(++serial)}`, nameLower: `item ${String(serial)}`, isActive, createdAt: new Date() })));
  };
  const span = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
  const settle = async () => {
    await ShopModel.updateMany({}, { $set: { lastActiveAt: new Date() } });
    await refreshUsage();
    return settleUse();
  };
  const endOf = async (shopId: string) => (await SubscriptionModel.findOne({ shopId }).lean())?.endDate ?? new Date(0);

  const boss1 = await ownerOf('karan@ref1.test', 'Karan Medical Stores');
  const kc = (await mine(boss1)).code;
  const n1 = await ownerOf('lata@ref1.test', 'Lata Pharmacy', kc);
  check('new shop, nothing done yet → 0 of 20 days, 0 of 50 products', JSON.stringify((await mine(boss1)).referred[0]?.use) === JSON.stringify({ months: 2, needDays: 20, needProducts: 50, days: 0, products: 0 }), JSON.stringify((await mine(boss1)).referred[0]));
  await bills(n1.id, span(1, 19));
  await bills(n1.id, [1, 2, 3]);
  await bills(n1.id, [20], 'cancelled');
  await products(n1.id, 60);
  await products(n1.id, 5, false);
  const before = await endOf(boss1.id);
  check('19 days with a bill, more bills on the same days, and one day where the only bill was cancelled → no reward', (await settle()) === 0 && (await refOf(n1.id))?.status === 'pending');
  const half = (await mine(boss1)).referred[0];
  check('the referrer sees 19 of 20 days and 50 of 50 — never the shop’s real 60 products', half?.use?.days === 19 && half.use.products === 50 && half.reward === 'none', JSON.stringify(half?.use));
  await bills(n1.id, [21]);
  await ShopModel.updateMany({}, { $set: { lastActiveAt: new Date() } });
  const ran = await tick();
  const after = await endOf(boss1.id);
  const won = await refOf(n1.id);
  check('the 20th day → the hourly job gives Karan 2 calendar months from the end of the trial', ran.ran.includes('referral:1') && after.getTime() === addMonths(before, 2).getTime() && won?.status === 'qualified' && won.reward === 'given' && Boolean(won.rewardUsedAt), `${ran.ran.join()} ${before.toISOString()} → ${after.toISOString()}`);
  check('the new shop’s own plan is untouched', Math.abs((await endOf(n1.id)).getTime() - Date.now() - 30 * DAY) < 600_000);
  const bell = data<{ items: { type: string; title: string; body: string }[] }>(await boss1.get('/notifications')).items.find((i) => i.type === 'REFERRAL_REWARD');
  check('Karan hears it on the bell, with the new end', bell?.title === 'Thank you! 2 more months free' && bell.body.startsWith('Lata Pharmacy, the shop you referred, now bills on MedBox24 regularly. Your plan runs till '), JSON.stringify(bell));
  check('and it is in Karan’s own log', Boolean(await AuditLogModel.exists({ shopId: boss1.id, userName: 'MedBox24', text: { $regex: 'added 2 months free for referring Lata Pharmacy' } })));
  await Promise.all([settleUse(), settleUse(), settle()]);
  check('run again, three at once → still one reward, one bell', (await endOf(boss1.id)).getTime() === after.getTime() && (await NotificationModel.countDocuments({ shopId: boss1.id, type: 'REFERRAL_REWARD' })) === 1);
  check('it is free time, not a discount: the next payment is full price', (await sub(boss1)).offer === null && (await mine(boss1)).rewardsReady === 0);

  const n2 = await ownerOf('mohan@ref1.test', 'Mohan Medicals', kc);
  await bills(n2.id, span(1, 25));
  await products(n2.id, 49);
  check('25 days but 49 products → not yet', (await settle()) === 0);
  await products(n2.id, 1);
  await SubscriptionModel.updateOne({ shopId: boss1.id }, { $set: { endDate: new Date(Date.now() - 40 * DAY) } });
  check('the 50th product → the reward; Karan’s plan had ended, so 2 months from today', (await settle()) === 1 && Math.abs((await endOf(boss1.id)).getTime() - addMonths(new Date(), 2).getTime()) < 60_000 && (await sub(boss1)).status === 'trial');

  const n3 = await ownerOf('neha@ref1.test', 'Neha Medico', kc);
  await bills(n3.id, [...span(1, 10), ...span(50, 62)]);
  await products(n3.id, 80);
  check('23 days with bills, but never 20 within 30 days → no reward', (await settle()) === 0);

  const raceEnd = await endOf(boss1.id);
  const n4 = await ownerOf('omar@ref1.test', 'Omar Chemist', kc);
  await bills(n4.id, span(1, 22));
  await products(n4.id, 50);
  await ShopModel.updateMany({}, { $set: { lastActiveAt: new Date() } });
  await refreshUsage();
  const race = await Promise.all([settleUse(), settleUse(), settleUse()]);
  check('three runs at the same moment → the months are added once', race.reduce((x, y) => x + y, 0) === 1 && (await endOf(boss1.id)).getTime() === addMonths(raceEnd, 2).getTime(), race.join());

  const n5 = await ownerOf('priya@ref1.test', 'Priya Pharma');
  await bills(n5.id, span(40, 62));
  await products(n5.id, 55);
  const endB = await endOf(boss1.id);
  const late5 = await help.put(`/admin/shops/${n5.id}/referrer`, { referrerShopId: boss1.id, reason: 'Owner forgot the code' });
  check('support adds a forgotten referrer to a shop that already did it → the months come at once', late5.status === 200 && (await endOf(boss1.id)).getTime() === addMonths(endB, 2).getTime() && data<{ referral: { referredBy: Ref | null } }>(late5).referral.referredBy?.reward === 'given', code(late5));
  const twin = await n5.post('/shops', shopBody('Priya Pharma Two'));
  const same = await help.put(`/admin/shops/${data<{ id: string }>(twin).id}/referrer`, { referrerShopId: n5.id, reason: 'Owner asked us' });
  check('two shops of one owner → 422, not even by the admin', same.status === 422 && /same owner/.test(fieldOf(same)?.message ?? ''), code(same));

  await boss.put('/admin/referrals/settings', { settings: { enabled: false, newShopPct: 10, newShopDays: 30, rewardMonths: 6, needDays: 1, needProducts: 0 }, reason: 'Pause the offer again' });
  const n3end = await endOf(boss1.id);
  check('easier new terms don’t touch a referral already made', (await settle()) === 0 && (await endOf(boss1.id)).getTime() === n3end.getTime());
  await bills(n3.id, span(11, 20));
  check('codes paused → a referral already made still earns its 2 months', (await settle()) === 1 && (await endOf(boss1.id)).getTime() === addMonths(n3end, 2).getTime());
  const rows = data<{ rows: Ref[] }>(await viewer.get('/admin/referrals')).rows;
  check('the admin list shows both kinds: use with its counts, old ones without', rows.some((r) => r.use?.days === 20 && r.reward === 'given') && rows.some((r) => r.use === null && r.reward === 'used'));

  await h.close();
  finish();
}

main().catch(crash);
