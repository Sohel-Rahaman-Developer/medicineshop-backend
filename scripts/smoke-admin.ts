// B9a checks: email code + TOTP, admin and shop sessions never mix, roles, every action needs a reason and is audited twice.
import { check, crash, finish, section, startHarness, type Res, unzip } from './lib/harness';
import { Types } from 'mongoose';

// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- test helper: the caller names the shape
const data = <T>(r: Res) => r.json.data as T;
const code = (r: Res) => `${r.status} ${r.json.error?.code ?? ''} ${r.json.error?.message ?? ''}`;

const shopBody = (name: string) => ({
  owner: { name: 'Rohit Agarwal', phone: '98300 41122' },
  shop: { name, address: { line1: '14B Park Street', city: 'Kolkata', state: 'West Bengal', pincode: '700016' }, phone: '033 2229 4410', drugLicenseNumber: 'WB/KOL/RLF20B/2021/0418', drugLicenseExpiry: '2031-03', pricingMode: 'MRP_INCLUSIVE' },
  termsVersion: '2026-11',
  agree: true,
});
const DAY = 86_400_000;

const ALL_FEATURES = ['analytics', 'registers', 'report:sales-register', 'pnl', 'loyalty', 'doctors', 'orders', 'roles', 'ask', 'ai'];

async function main() {
  const h = await startHarness();
  const { AdminUserModel, AdminAuditModel, AdminSessionModel } = await import('../src/modules/admin/admin.model.js');
  const { AuditLogModel } = await import('../src/modules/audit/audit.model.js');
  const { SubscriptionModel } = await import('../src/modules/subscription/subscription.model.js');
  const { SubscriptionPaymentModel } = await import('../src/modules/subscription/billing.model.js');
  const { totpAt } = await import('../src/utils/totp.js');
  const step = () => Math.floor(Date.now() / 30_000);

  // One shop to look after.
  const owner = await h.signIn('rohit@adm1.test');
  const shopId = data<{ id: string }>(await owner.post('/shops', shopBody('Shri Ram Medical Store'))).id;
  owner.shopId = shopId;

  await AdminUserModel.create({ email: 'root@medshop.test', name: 'Root', role: 'super' });
  /** Email code → TOTP; returns the signed-in admin client and its secret. */
  const login = async (email: string, secret?: string, offset = 0) => {
    const c = h.client({ origin: 'http://localhost:3001' });
    await h.seedOtp(email, '135790', 'admin');
    const v = await c.post('/admin/auth/verify', { email, otp: '135790' });
    const r = data<{ stage: string; secret?: string }>(v);
    const s = secret ?? r.secret ?? '';
    const t = await c.post('/admin/auth/totp', { code: totpAt(s, step() + offset) });
    return { c, secret: s, first: r, verify: v, totp: t };
  };

  section('1. Signing in: email code, then authenticator');
  const anon = h.client({ origin: 'http://localhost:3001' });
  const askNon = await anon.post('/admin/auth/code', { email: 'stranger@x.test' });
  const askRoot = await anon.post('/admin/auth/code', { email: 'root@medshop.test' });
  check('a stranger and an admin get the same answer', askNon.status === 200 && askRoot.status === 200 && askNon.json.message === askRoot.json.message);
  check('wrong email code → 401', (await anon.post('/admin/auth/verify', { email: 'root@medshop.test', otp: '000000' })).status === 401);
  const r1 = await login('root@medshop.test');
  check('first sign-in asks to set up the authenticator, then signs in', r1.first.stage === 'setup' && (r1.first.secret?.length ?? 0) >= 32 && r1.totp.status === 200, code(r1.totp));
  const root = r1.c;
  check('/admin/me → super', data<{ role: string }>(await root.get('/admin/me')).role === 'super');
  const stored = await AdminUserModel.findOne({ email: 'root@medshop.test' }).lean();
  check('the secret is stored sealed, never plain', Boolean(stored?.totpSecretEnc) && !stored?.totpSecretEnc?.includes(r1.secret));
  const pre = h.client({ origin: 'http://localhost:3001' });
  await h.seedOtp('root@medshop.test', '135790', 'admin');
  const v2 = await pre.post('/admin/auth/verify', { email: 'root@medshop.test', otp: '135790' });
  check('next time: authenticator only (no new secret)', data<{ stage: string }>(v2).stage === 'totp');
  check('after the email code alone, the console is shut → 401', (await pre.get('/admin/overview')).status === 401);
  check('the code just used can’t sign in again (replay) → 401', (await pre.post('/admin/auth/totp', { code: totpAt(r1.secret, step()) })).status === 401);
  for (let i = 0; i < 5; i++) await pre.post('/admin/auth/totp', { code: '000000' });
  check('5 wrong authenticator codes → start again', (await pre.post('/admin/auth/totp', { code: totpAt(r1.secret, step() + 1) })).status === 401);

  section('2. Admin and shop sessions never mix');
  check('a shop owner’s cookie on /admin → 401', (await owner.get('/admin/overview')).status === 401);
  const shopTry = await root.get('/auth/me');
  check('the admin’s cookie on shop routes → 401', shopTry.status === 401, code(shopTry));

  section('3. Shops, without their private data');
  const list = data<{ id: string; name: string; plan: { status: string } }[]>(await root.get('/admin/shops'));
  check('the shop is listed with its plan', list.some((s) => s.id === shopId && s.plan.status === 'trial'));
  const detail = data<Record<string, unknown>>(await root.get(`/admin/shops/${shopId}`));
  check('detail has owner, plan, users, payments — no bills, stock or customers', ['owner', 'plan', 'users', 'payments'].every((k) => k in detail) && !['sales', 'products', 'customers', 'stock'].some((k) => k in detail));

  section('4. Every action needs a reason and is audited twice');
  const before = (await SubscriptionModel.findOne({ shopId }).lean())?.endDate.getTime() ?? 0;
  check('add days with no reason → 422', (await root.post(`/admin/shops/${shopId}/extend`, { days: 10 })).status === 422);
  const ext = await root.post(`/admin/shops/${shopId}/extend`, { days: 10, reason: 'Goodwill after a support call' });
  const after = (await SubscriptionModel.findOne({ shopId }).lean())?.endDate.getTime() ?? 0;
  check('10 days added to the trial', ext.status === 200 && after - before === 10 * DAY, code(ext));
  check('admin audit has who, what, why', Boolean(await AdminAuditModel.exists({ action: 'plan_extend', reason: 'Goodwill after a support call', adminName: 'Root', shopId })));
  check('the shop’s own audit log shows MedBox24 did it (D15)', Boolean(await AuditLogModel.exists({ shopId, text: { $regex: '^MedBox24 \\(Root\\) added 10 days' } })));
  const sus = await root.post(`/admin/shops/${shopId}/status`, { status: 'suspended', reason: 'Licence under review' });
  check('suspend → the shop can’t open (403)', sus.status === 200 && (await owner.get('/staff')).status === 403);
  await root.post(`/admin/shops/${shopId}/status`, { status: 'active', reason: 'Licence verified' });
  check('turn back on → opens again', (await owner.get('/staff')).status === 200);

  section('5. Roles');
  await root.post('/admin/team', { email: 'sara@medshop.test', name: 'Sara', role: 'support', reason: 'New support hire' });
  await root.post('/admin/team', { email: 'amit@medshop.test', name: 'Amit', role: 'accounts', reason: 'Accounts desk' });
  await root.post('/admin/team', { email: 'vee@medshop.test', name: 'Vee', role: 'viewer', reason: 'Investor read access' });
  const sara = (await login('sara@medshop.test')).c;
  const amit = (await login('amit@medshop.test')).c;
  const vee = (await login('vee@medshop.test')).c;
  check('viewer reads shops but can’t add days → 403', (await vee.get('/admin/shops')).status === 200 && (await vee.post(`/admin/shops/${shopId}/extend`, { days: 1, reason: 'trying it out' })).status === 403);
  check('support adds days, can’t see payments or record money → 403', (await sara.post(`/admin/shops/${shopId}/extend`, { days: 1, reason: 'support fix' })).status === 200 && (await sara.get('/admin/payments')).status === 403 && (await sara.post('/admin/payments/manual', { shopId, planCode: 'monthly', reference: 'UTR123', reason: 'bank transfer' })).status === 403);
  check('only super changes plans, settings and the team', (await amit.put('/admin/packages', { packages: [], plans: [], reason: 'x'.repeat(6) })).status === 403 && (await sara.get('/admin/team')).status === 403);

  section('5b. Who used the shop, when and where — never what was in it');
  const { MembershipModel } = await import('../src/modules/memberships/membership.model.js');
  const { ShopModel } = await import('../src/modules/shops/shop.model.js');
  const { UserModel } = await import('../src/modules/user/user.model.js');
  const { SignInModel, UsageDayModel } = await import('../src/modules/activity/activity.model.js');
  const { backfillActivity } = await import('../src/modules/activity/activity.service.js');
  const settle = () => new Promise((r) => setTimeout(r, 400));
  const ANDROID = 'Mozilla/5.0 (Linux; Android 14; SM-A546E) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
  await h.seedOtp('rohit@adm1.test', '246810');
  const phone = h.client();
  const again = await phone.raw('POST', '/auth/otp/verify', { email: 'rohit@adm1.test', otp: '246810' }, { 'user-agent': ANDROID, 'x-csrf-token': await phone.loadCsrf() });
  check('the owner signs in a second time, from a phone', again.status === 200, code(again));
  const ownerUser = await UserModel.findOne({ email: 'rohit@adm1.test' }).lean();
  check('every email-code sign-in is counted (2)', ownerUser?.signIns === 2, String(ownerUser?.signIns));
  const back = () => MembershipModel.updateOne({ shopId: new Types.ObjectId(shopId), userId: ownerUser?._id }, { $set: { lastAreaAt: new Date(Date.now() - 2 * 60_000), lastActiveAt: new Date(Date.now() - 6 * 60_000) } });
  await back();
  await owner.get('/products');
  await settle();
  await back();
  await owner.get('/notifications');
  await settle();
  const act = await root.get(`/admin/shops/${shopId}/activity`);
  const a = data<{ signIns: { total: number; last30: number }; activeDays30: number; usage30: { area: string; days: number }[]; people: { email: string; signIns: number; lastArea: string | null; device: string | null; ip: string | null }[]; history: { at: string; device: string; ip: string | null }[]; ipShown: boolean }>(act);
  const me = a.people.find((p) => p.email === 'rohit@adm1.test');
  check('activity → the owner with 2 sign-ins and the phone as last device', act.status === 200 && me?.signIns === 2 && me.device === 'Chrome · Android', JSON.stringify(me));
  check('last area is Products — a polled bell (notifications) does not move it', me?.lastArea === 'Products', String(me?.lastArea));
  check('30 days: one active day, Staff and Products each on it', a.activeDays30 === 1 && ['Staff', 'Products'].every((x) => a.usage30.some((u) => u.area === x && u.days === 1)), JSON.stringify(a.usage30));
  check('history newest first, with IP for a super admin', a.history.length === 2 && a.history[0]?.device === 'Chrome · Android' && Boolean(a.history[0].ip) && a.ipShown && a.signIns.last30 === 2);
  const outside = Object.fromEntries(Object.entries(data<Record<string, unknown>>(act)).filter(([k]) => k !== 'work'));
  check('outside the counts block: no bills, stock or customers in it', !/"(sales|products|customers|stock|bills)"\s*:/.test(JSON.stringify(outside)));
  const va = data<{ history: { ip: string | null }[]; people: { ip: string | null }[]; ipShown: boolean }>(await vee.get(`/admin/shops/${shopId}/activity`));
  check('a viewer sees the same times and devices, never an IP', !va.ipShown && va.history.length === 2 && va.history.every((x) => x.ip === null) && va.people.every((x) => x.ip === null));
  const ids = async (query: string) => data<{ id: string }[]>(await root.get(`/admin/shops?${query}`)).map((s) => s.id);
  check('list: used today → in; idle 7+ days → out', (await ids('seen=today')).includes(shopId) && !(await ids('seen=idle7')).includes(shopId));
  await ShopModel.updateOne({ _id: shopId }, { $set: { lastActiveAt: new Date(Date.now() - 10 * DAY) } });
  const mina = await h.signIn('mina@adm1.test');
  const minaShop = data<{ id: string }>(await mina.post('/shops', shopBody('Mina Medical Hall'))).id;
  const { EmailJobModel: mails } = await import('../src/services/mail-queue.js');
  const newShop = await mails.find({ kind: 'new_shop' }).lean();
  check('a new shop mails every super and support admin — not accounts or viewer', newShop.map((m) => m.to).sort().join() === 'root@medshop.test,sara@medshop.test', JSON.stringify(newShop.map((m) => m.to)));
  const body = newShop[0]?.text ?? '';
  check('…with its details: shop, owner email and phone, address, licence, trial, how it came, link to the console', newShop[0]?.subject.includes('Mina Medical Hall') === true && ['Owner email: mina@adm1.test', 'Owner phone: +919830041122', '14B Park Street, Kolkata, West Bengal, 700016', 'WB/KOL/RLF20B/2021/0418', 'Free trial till', 'Came by: On its own (no code)', `/shops/${minaShop}`].every((x) => body.includes(x)), body);
  await ShopModel.updateOne({ _id: minaShop }, { $set: { lastActiveAt: new Date(Date.now() - 20 * DAY) } });
  check('ten quiet days → idle 7+ in, idle 30+ out', (await ids('seen=idle7')).includes(shopId) && !(await ids('seen=idle30')).includes(shopId));
  const byNew = await ids('sort=new');
  const byActive = await ids('sort=active');
  check('newest first puts the later shop on top; last active puts the one used 10 days ago above the one used 20 days ago', byNew.indexOf(minaShop) < byNew.indexOf(shopId) && byActive.indexOf(shopId) < byActive.indexOf(minaShop), JSON.stringify({ byNew, byActive }));
  check('a bad filter → 422', (await root.get('/admin/shops?seen=never')).status === 422);
  await SignInModel.deleteMany({});
  await UserModel.updateOne({ _id: ownerUser?._id }, { $set: { signIns: 0 } });
  await ShopModel.updateOne({ _id: shopId }, { $unset: { lastActiveAt: 1 } });
  await backfillActivity();
  const twice = await backfillActivity();
  const shopAfter = await ShopModel.findById(shopId).select('lastActiveAt').lean();
  check('backfill from kept sessions: log and count come back, run twice → no copies', (await SignInModel.countDocuments({ userId: ownerUser?._id })) === 2 && (await UserModel.findById(ownerUser?._id).lean())?.signIns === 2 && twice.users === 0 && Boolean(shopAfter?.lastActiveAt), JSON.stringify({ log: await SignInModel.countDocuments({ userId: ownerUser?._id }), count: (await UserModel.findById(ownerUser?._id).lean())?.signIns, twice, shopAfter }));
  check('usage days are kept per shop and day', (await UsageDayModel.countDocuments({ shopId })) === 1);

  section('5c. Is the shop using it — counts and dates only (D117)');
  const { ProductModel } = await import('../src/modules/products/product.model.js');
  const { SaleModel } = await import('../src/modules/sales/sale.model.js');
  const { refreshUsage, stageOf } = await import('../src/modules/activity/work.service.js');
  const sid = new Types.ObjectId(shopId);
  const by = ownerUser?._id ?? new Types.ObjectId();
  const prod = (name: string, at: Date) => ({ shopId: sid, name, nameLower: name.toLowerCase(), isActive: true, createdBy: by, createdByName: 'Rohit Agarwal', createdAt: at, updatedAt: at });
  await ProductModel.collection.insertMany([prod('Zincovit Tablet', new Date()), prod('Dolo 650 Tablet', new Date()), prod('Old Syrup', new Date(Date.now() - 40 * DAY))]);
  type Work = { stage: string; products: { total: number; added30: number }; bills: { today: number; d7: number; d30: number; lastAt: string | null; byDay: { day: string; n: number }[] }; purchases: { d30: number }; customers: { total: number } };
  const work = async () => data<{ work: Work }>(await root.get(`/admin/shops/${shopId}/activity`)).work;
  const w1 = await work();
  check('3 products, 2 added in 30 days, no bill yet → "setting up"', w1.stage === 'setting_up' && w1.products.total === 3 && w1.products.added30 === 2 && w1.bills.d30 === 0, JSON.stringify(w1));
  await refreshUsage();
  const use = async (stage: string) => data<{ id: string; use: { stage: string; products: number; bills7: number } }[]>(await root.get(`/admin/shops?use=${stage}`)).find((x) => x.id === shopId);
  check('list: in "setting up", not in "billing"', (await use('setting_up'))?.use.stage === 'setting_up' && !(await use('billing')), JSON.stringify(await use('setting_up')));
  const bill = (n: number, at: Date, status = 'completed') => ({ shopId: sid, billNumber: `T-${String(n)}`, clientRequestId: `t-${String(n)}`, billDate: at, status, grandTotal: 99_900, createdAt: at, updatedAt: at });
  const billIds = (await SaleModel.collection.insertMany([bill(1, new Date()), bill(2, new Date()), bill(3, new Date(Date.now() - 3 * DAY)), bill(4, new Date(Date.now() - 10 * DAY)), bill(5, new Date(), 'cancelled')])).insertedIds;
  const w2 = await work();
  check('bills: 2 today, 3 in 7 days, 4 in 30 — a cancelled bill is not counted', w2.bills.today === 2 && w2.bills.d7 === 3 && w2.bills.d30 === 4 && w2.bills.byDay.length === 30 && w2.bills.byDay.at(-1)?.n === 2 && w2.stage === 'billing', JSON.stringify(w2.bills));
  const ww = await root.get(`/admin/shops/${shopId}/activity`);
  check('never a product name or a bill amount (999)', !ww.text.includes('Zincovit') && !ww.text.includes('99900') && !ww.text.includes('grandTotal'));
  await refreshUsage();
  const row = await use('billing');
  check('list row: "billing", 3 products, 3 bills in 7 days; gone from "setting up"', row?.use.stage === 'billing' && row.use.products === 3 && row.use.bills7 === 3 && !(await use('setting_up')), JSON.stringify(row));
  const at = (days: number) => new Date(Date.now() - days * DAY);
  check('stages: bill 8 days ago → slowed; 31 days + product 5 days → setting up; both old → not using', stageOf(at(8), null) === 'slowed' && stageOf(at(31), at(5)) === 'setting_up' && stageOf(at(31), at(31)) === 'not_using' && stageOf(null, null) === 'not_using');
  // Later sections read the sales register: these bare rows are only for counting.
  await SaleModel.collection.deleteMany({ _id: { $in: Object.values(billIds) } });

  section('5d. Help line: a shop asks for a call at two times (D119)');
  type Line = { days: { day: string; slots: { at: string; state: string }[] }[]; active: { id: string; language: string } | null; phone: string };
  const line = data<Line>(await owner.get('/callbacks'));
  const all = line.days.flatMap((d) => d.slots);
  const open = all.filter((s) => s.state === 'open').map((s) => s.at);
  const booked = all.find((s) => s.state === 'booked')?.at ?? '';
  check('7 days of slots, nothing asked yet, the owner’s phone filled in', line.days.length === 7 && line.active === null && line.phone === '+919830041122' && open.length >= 2 && Boolean(booked), JSON.stringify({ days: line.days.length, open: open.length, booked }));
  const pick = { phone: '98300 41122', note: 'How do I add stock from a bill?', language: 'hi', slots: [open[1], open[0]] };
  check('no language for the call, or one not offered → 422', (await owner.post('/callbacks', { ...pick, language: undefined })).status === 422 && (await owner.post('/callbacks', { ...pick, language: 'ur' })).status === 422);
  check('one time only → 422', (await owner.post('/callbacks', { ...pick, slots: [open[0]] })).status === 422);
  check('the same time twice → 422', (await owner.post('/callbacks', { ...pick, slots: [open[0], open[0]] })).status === 422);
  check('a weekday office-hours time (booked) → 422', (await owner.post('/callbacks', { ...pick, slots: [open[0], booked] })).status === 422);
  const asked = await owner.post('/callbacks', pick);
  const cb = data<{ id: string; slots: string[]; phone: string }>(asked);
  check('two open times → asked, earliest first, phone saved as +91', asked.status === 201 && cb.slots[0] === open[0] && cb.phone === '+919830041122', code(asked));
  const cbMail = await mails.find({ kind: 'callback' }).lean();
  check('every super and support admin gets an email — not accounts or viewer', cbMail.map((m) => m.to).sort().join() === 'root@medshop.test,sara@medshop.test', JSON.stringify(cbMail.map((m) => m.to)));
  check('…with shop, number, the language, both times and what it is about', ['Shop: Shri Ram Medical Store', 'Call on: +919830041122', 'Speak in: Hindi', 'First time:', 'Or:', 'About: How do I add stock from a bill?', '/callbacks'].every((x) => cbMail[0]?.text.includes(x)), cbMail[0]?.text);
  check('asking again while one waits → 409', (await owner.post('/callbacks', pick)).status === 409);
  const seen = data<Line>(await owner.get('/callbacks')).active;
  check('the shop sees what it asked, in Hindi', seen?.id === cb.id && seen.language === 'hi', JSON.stringify(seen));
  mina.shopId = minaShop;
  check('another shop can’t cancel it → 404', (await mina.post(`/callbacks/${cb.id}/cancel`, {})).status === 404);
  const cbList = data<{ open: { id: string; phone: string; language: string }[] }>(await vee.get('/admin/callbacks'));
  check('the console lists it with the number and language (viewer reads too)', cbList.open.some((c) => c.id === cb.id && c.phone === '+919830041122' && c.language === 'hi'));
  check('a viewer can’t mark it called → 403; no outcome → 422', (await vee.post(`/admin/callbacks/${cb.id}/done`, { outcome: 'Called' })).status === 403 && (await sara.post(`/admin/callbacks/${cb.id}/done`, { outcome: '' })).status === 422);
  const called = await sara.post(`/admin/callbacks/${cb.id}/done`, { outcome: 'Showed how to read a supplier bill' });
  check('support marks it called: who and what came of it, in both audit logs', called.status === 200 && data<{ status: string; doneBy: string }>(called).doneBy === 'Sara' && Boolean(await AdminAuditModel.exists({ action: 'callback_done', shopId })) && Boolean(await AuditLogModel.exists({ shopId, text: { $regex: 'called the shop back' } })), code(called));
  check('marked twice → 404', (await sara.post(`/admin/callbacks/${cb.id}/done`, { outcome: 'again' })).status === 404);
  const next = data<{ id: string }>(await owner.post('/callbacks', pick));
  check('after the call the shop can ask again, and cancel it', Boolean(next.id) && (await owner.post(`/callbacks/${next.id}/cancel`, {})).status === 200 && data<Line>(await owner.get('/callbacks')).active === null);
  const minaSub = await SubscriptionModel.findOne({ shopId: minaShop }).lean();
  await SubscriptionModel.updateOne({ shopId: minaShop }, { $set: { status: 'expired', endDate: new Date(Date.now() - 40 * DAY) } });
  const ro = await mina.post('/callbacks', { ...pick, phone: '98300 55555' });
  check('a read-only shop (plan ended) can still ask for a call; other writes stay shut', ro.status === 201 && (await mina.post('/demands', { name: 'Zincovit' })).status === 402, `${code(ro)} ${String((await mina.post('/demands', { name: 'Zincovit' })).status)}`);
  await SubscriptionModel.updateOne({ shopId: minaShop }, { $set: { status: minaSub?.status, endDate: minaSub?.endDate } });

  section('6. Money taken by hand (accounts)');
  const man = await amit.post('/admin/payments/manual', { shopId, planCode: 'monthly', reference: 'UTR998877', reason: 'Bank transfer received' });
  const pay = await SubscriptionPaymentModel.findOne({ shopId, source: 'manual' }).lean();
  const sub = await SubscriptionModel.findOne({ shopId }).lean();
  check('recorded: paid, invoice issued, shop on Monthly', man.status === 200 && pay?.status === 'paid' && /^MS-/.test(pay.invoiceNumber ?? '') && sub?.planCode === 'monthly', code(man));
  check('accounts sees all payments', data<unknown[]>(await amit.get('/admin/payments')).length >= 1);
  const ov = data<{ trend: { day: string; paid: number; signups: number }[]; recent: { shopName: string; amount: number; invoiceNumber: string | null }[]; ending: unknown[] }>(await amit.get('/admin/overview'));
  const today = new Date(Date.now() + 19_800_000).toISOString().slice(0, 10);
  check('overview: 30 IST days, today holds the payment and the new shop', ov.trend.length === 30 && ov.trend.at(-1)?.day === today && (ov.trend.at(-1)?.paid ?? 0) >= (pay?.amount ?? 1) && (ov.trend.at(-1)?.signups ?? 0) >= 1, JSON.stringify(ov.trend.at(-1)));
  check('overview: recent payments name the shop and the invoice', ov.recent[0]?.shopName === 'Shri Ram Medical Store' && ov.recent[0].invoiceNumber === pay?.invoiceNumber && Array.isArray(ov.ending));

  section('7. Plans and platform settings (super)');
  // D113: the packages carry the features and users; a plan its price before GST.
  const packs = data<{ packages: { tier: string; name: string; maxUsers: number; features: string[] }[] }>(await root.get('/admin/packages')).packages;
  const pl = await root.put('/admin/packages', { packages: packs.map((p) => ({ tier: p.tier, name: p.name, maxUsers: p.maxUsers, features: p.tier === 'pro' ? ALL_FEATURES : p.features })), plans: [{ code: 'monthly', name: 'Pro Monthly', tier: 'pro', basePrice: 99_900, durationDays: 30, isActive: true }, { code: 'yearly', name: 'Pro Yearly', tier: 'pro', basePrice: 999_000, durationDays: 365, isActive: true }], reason: 'New price list for 2027' });
  // ₹999 × 1.18 = ₹1,178.82.
  check('new price shows on the public plan list: ₹999 + 18% GST = ₹1,178.82', pl.status === 200 && data<{ code: string; price: number }[]>(await h.client().get('/plans')).find((p) => p.code === 'monthly')?.price === 117_882, code(pl));
  const st = await root.put('/admin/settings', { settings: { trialDays: 21, trialMaxUsers: 4, graceDays: 3, supportEmail: 'help@medshop.test', supportPhone: '1800 000 000', maintenance: { on: false, message: '' } }, reason: 'Longer trial for the launch' });
  check('settings saved', st.status === 200, code(st));
  await root.put('/admin/settings', { settings: { trialDays: 21, trialMaxUsers: 4, graceDays: 3, supportEmail: 'help@medshop.test', supportPhone: '1800 000 000', legalName: 'MedBox24 Test LLP', address: '12 Park Street, Kolkata 700016', grievanceOfficer: 'Rina Das', maintenance: { on: true, message: 'Upgrade tonight 11 pm' } }, reason: 'Planned upgrade window' });
  const pub = data<{ maintenance: { on: boolean; message: string }; supportEmail: string; legalName: string; address: string; grievanceOfficer: string }>(await h.client().get('/platform'));
  check('the shop app sees the maintenance notice and support email (public)', pub.maintenance.on && pub.maintenance.message === 'Upgrade tonight 11 pm' && pub.supportEmail === 'help@medshop.test');
  check('the legal pages get the company name, address and grievance officer (public)', pub.legalName === 'MedBox24 Test LLP' && pub.address === '12 Park Street, Kolkata 700016' && pub.grievanceOfficer === 'Rina Das', JSON.stringify(pub));
  const o2 = await h.signIn('kakoli@adm2.test');
  const s2 = data<{ id: string }>(await o2.post('/shops', shopBody('Kakoli Pharmacy'))).id;
  const sub2 = await SubscriptionModel.findOne({ shopId: s2 }).lean();
  check('a new shop now gets a 21-day trial for 4 users', Boolean(sub2) && Math.round(((sub2?.endDate.getTime() ?? 0) - Date.now()) / DAY) === 21 && sub2?.maxUsers === 4);
  o2.shopId = s2;
  await SubscriptionModel.updateOne({ shopId: s2 }, { $set: { endDate: new Date(Date.now() - 4 * DAY) } });
  check('grace is 3 days now: 4 days past the end → read-only (402)', (await o2.post('/expenses', { clientRequestId: crypto.randomUUID(), date: new Date().toISOString().slice(0, 10), category: 'Rent', description: '', amount: 100, paymentMode: 'UPI', fromDrawer: false, vendor: '', referenceNumber: '' })).status === 402);

  section('8. Support access: the owner decides, read-only, for the hours given (A16)');
  const { SupportAccessModel } = await import('../src/modules/admin/support.js');
  const range = `from=${new Date(Date.now() + 19_800_000).toISOString().slice(0, 10)}&to=${new Date(Date.now() + 19_800_000).toISOString().slice(0, 10)}`;
  const req1 = await root.post(`/admin/shops/${shopId}/support`, { hours: 4, reason: 'Owner says a bill total looks wrong' });
  const acc = data<{ id: string; status: string }>(req1);
  check('support asks for 4 hours → pending', req1.status === 200 && acc.status === 'pending', code(req1));
  check('a second open request → 409', (await root.post(`/admin/shops/${shopId}/support`, { hours: 1, reason: 'one more time' })).status === 409);
  const mine = data<{ id: string; status: string }[]>(await owner.get('/support-access'));
  const bell = data<{ items: { type: string }[] }>(await owner.get('/notifications'));
  check('the owner sees it in the app and on the bell', mine[0]?.id === acc.id && bell.items.some((i) => i.type === 'SUPPORT_ACCESS'));
  check('before the owner says yes → 403 (also for Products added)', (await root.get(`/admin/support/${acc.id}/r/sales-register?${range}`)).status === 403 && (await root.get(`/admin/support/${acc.id}/r/products-added?${range}`)).status === 403);
  const ok = await owner.post(`/support-access/${acc.id}/approve`, {});
  check('owner approves → running for 4 hours', ok.status === 200 && data<{ status: string }>(ok).status === 'approved');
  const view = await root.get(`/admin/support/${acc.id}/r/sales-register?${range}`);
  check('support reads the sales register', view.status === 200 && Array.isArray(data<{ rows: unknown[] }>(view).rows), code(view));
  check('the shop’s audit shows “MedBox24 Support (Root) viewed Sales register”', Boolean(await AuditLogModel.exists({ shopId, text: 'MedBox24 Support (Root) viewed Sales register' })));
  const added = await root.get(`/admin/support/${acc.id}/r/products-added?${range}`);
  const addedRows = data<{ rows: { product: string; by: string }[] }>(added).rows;
  check('D117: with the owner’s yes, support sees the products added today — names, who added them; the 40-day-old one is outside the range', added.status === 200 && addedRows.map((r) => r.product).sort().join() === 'Dolo 650 Tablet,Zincovit Tablet' && addedRows.every((r) => r.by === 'Rohit Agarwal'), code(added));
  check('…and the shop’s audit says MedBox24 Support viewed Products added', Boolean(await AuditLogModel.exists({ shopId, text: 'MedBox24 Support (Root) viewed Products added' })));
  const zr = await root.get(`/admin/support/${acc.id}/files.zip`);
  const zipNames = zr.status === 200 ? [...unzip(zr.body).keys()] : [];
  check('support downloads the shop’s photos as a ZIP, one folder <name>_<id>/', zr.status === 200 && zr.headers.get('content-type') === 'application/zip' && zipNames.length > 0 && zipNames.every((n) => n.split('/')[0]?.endsWith('_' + shopId)) && zipNames.some((n) => n.endsWith('/index.csv')), code(zr) + ' ' + zipNames.join(' | '));
  check('the ZIP is on the shop’s audit and the admin audit', Boolean(await AuditLogModel.exists({ shopId, entityName: 'Photos ZIP', text: /^MedBox24 Support \(Root\) downloaded/ })) && Boolean(await AdminAuditModel.exists({ shopId, action: 'support_files' })));
  check('ZIP: accounts / viewer → 403, another admin → 404', (await amit.get(`/admin/support/${acc.id}/files.zip`)).status === 403 && (await vee.get(`/admin/support/${acc.id}/files.zip`)).status === 403 && (await sara.get(`/admin/support/${acc.id}/files.zip`)).status === 404);
  check('accounts and viewer can’t use it → 403; another admin’s access → 404', (await amit.get(`/admin/support/${acc.id}/r/sales-register?${range}`)).status === 403 && (await vee.get(`/admin/support/${acc.id}/r/sales-register?${range}`)).status === 403 && (await sara.get(`/admin/support/${acc.id}/r/sales-register?${range}`)).status === 404);
  check('the owner stops it → 403 at once', (await owner.post(`/support-access/${acc.id}/revoke`, {})).status === 200 && (await root.get(`/admin/support/${acc.id}/r/sales-register?${range}`)).status === 403 && (await root.get(`/admin/support/${acc.id}/files.zip`)).status === 403);
  const acc2 = data<{ id: string }>(await root.post(`/admin/shops/${shopId}/support`, { hours: 1, reason: 'Second look at stock' }));
  await owner.post(`/support-access/${acc2.id}/approve`, {});
  await SupportAccessModel.updateOne({ shopId, _id: acc2.id }, { $set: { endsAt: new Date(Date.now() - 1000) } });
  check('time up → 403 and it reads “ended”', (await root.get(`/admin/support/${acc2.id}/r/stock-on-hand`)).status === 403 && data<{ id: string; status: string }[]>(await root.get('/admin/support')).find((x) => x.id === acc2.id)?.status === 'ended');
  check('a decided request can’t be decided again → 409', (await owner.post(`/support-access/${acc2.id}/deny`, {})).status === 409);
  const roles = data<{ id: string; key: string | null }[]>(await owner.get('/roles'));
  await owner.post('/staff', { email: 'vikram@adm1.test', name: 'vikram', roleId: roles.find((r) => r.key === 'manager')?.id });
  const mgr = await h.signIn('vikram@adm1.test');
  await mgr.post(`/invitations/${data<{ id: string }[]>(await mgr.get('/invitations'))[0]?.id ?? ''}/accept`, { name: 'vikram' });
  mgr.shopId = shopId;
  const acc3 = data<{ id: string }>(await root.post(`/admin/shops/${shopId}/support`, { hours: 1, reason: 'Third look' }));
  check('only the owner decides: a manager → 403', (await mgr.post(`/support-access/${acc3.id}/approve`, {})).status === 403);
  await owner.post(`/support-access/${acc3.id}/deny`, {});

  section('9. A shop’s own price (PLAN §36.1)');
  const planOf = async () => data<{ plans: { code: string; price: number; listPrice: number; upcoming: { price: number; from: string } | null }[] }>(await owner.get('/subscription')).plans.find((p) => p.code === 'monthly');
  const cut = await amit.put(`/admin/shops/${shopId}/prices`, { prices: [{ code: 'monthly', price: 59_900 }], reason: 'Launch discount for an early shop' });
  const m1 = await planOf();
  check('a cut applies now: ₹599 (list ₹1,178.82)', cut.status === 200 && m1?.price === 59_900 && m1.listPrice === 117_882 && m1.upcoming === null, code(cut));
  check('support can’t set prices → 403', (await sara.put(`/admin/shops/${shopId}/prices`, { prices: [{ code: 'monthly', price: 1000 }], reason: 'trying it out' })).status === 403);
  await amit.put(`/admin/shops/${shopId}/prices`, { prices: [{ code: 'monthly', price: 129_900 }], reason: 'Discount period over' });
  const m2 = await planOf();
  check('a rise waits 30 days: still ₹599, ₹1,299 from then', m2?.price === 59_900 && m2.upcoming?.price === 129_900 && Math.round((new Date(m2.upcoming.from).getTime() - Date.now()) / DAY) === 30, JSON.stringify(m2));
  check('an order now is at ₹599 + 2% online payment charge ₹11.98', ((o) => o.price === 59_900 && o.amount === 61_098)(data<{ amount: number; price: number }>(await owner.post('/subscription/order', { planCode: 'monthly' }))));
  const { ShopTermsModel } = await import('../src/modules/subscription/terms.js');
  const from1 = (await ShopTermsModel.findOne({ shopId }).lean())?.priceFrom?.getTime();
  await amit.put(`/admin/shops/${shopId}/prices`, { prices: [{ code: 'yearly', price: 899_000 }], reason: 'Yearly cut too' });
  check('another edit doesn’t restart the 30 days', (await ShopTermsModel.findOne({ shopId }).lean())?.priceFrom?.getTime() === from1);
  await ShopTermsModel.updateOne({ shopId }, { $set: { priceFrom: new Date(Date.now() - 1000) } });
  check('after the notice: ₹1,299', (await planOf())?.price === 129_900);
  check('the admin log has old → new', Boolean(await AdminAuditModel.exists({ action: 'price_update', text: { $regex: 'monthly ₹599.00 → ₹1,299.00' } })));

  section('10. Health');
  const hl = await vee.get('/admin/health');
  check('health: mail queue, jobs, webhooks', hl.status === 200 && ['mail', 'jobs', 'webhooks'].every((k) => k in (hl.json.data as object)), code(hl));
  const { CHANGELOG } = await import('../src/modules/release/changelog.js');
  const nobody = h.client();
  const live = data<{ version: string; deployedAt: string; db: { pingMs: number | null } }>(await nobody.get('/health'));
  check('public /health pings the database and gives the time', typeof live.db.pingMs === 'number' && live.db.pingMs >= 0, JSON.stringify(live.db));
  check('public /health carries the version and deploy time', live.version === CHANGELOG[0]?.version && !Number.isNaN(Date.parse(live.deployedAt)), JSON.stringify(live));
  const rel = await nobody.get('/release');
  const relData = data<{ version: string; notes: { version: string; items: string[] }[]; commits?: unknown }>(rel);
  // An admin-only release has no shop notes; the shop sees the newest one that has.
  const newestShop = CHANGELOG.find((n) => n.shop.length);
  check('public /release: shop notes only, newest first, no commits', rel.status === 200 && relData.notes[0]?.version === newestShop?.version && relData.notes[0]?.items.join() === newestShop?.shop.join() && relData.notes.every((n) => n.items.length > 0) && !('commits' in relData), code(rel));
  check('admin /release needs an admin session', (await nobody.get('/admin/release')).status === 401);
  const adm = data<{ version: string; commits: Record<string, unknown>; notes: { admin: string[]; api: string[] }[] }>(await vee.get('/admin/release'));
  check('admin /release: every note with admin + API items, and the commits', adm.version === CHANGELOG[0]?.version && 'backend' in adm.commits && adm.notes.length === CHANGELOG.length && JSON.stringify(adm.notes.map((n) => [n.admin.length, n.api.length])) === JSON.stringify(CHANGELOG.map((n) => [n.admin.length, n.api.length])));

  section('13. Monitoring: a limit crossed emails the super admins');
  const { SignalModel, signal } = await import('../src/services/monitor.js');
  const { checkAlerts } = await import('../src/modules/notifications/jobs.js');
  const { EmailJobModel } = await import('../src/services/mail-queue.js');
  const fails = async () => (await SignalModel.aggregate<{ n: number }>([{ $match: { kind: 'admin_login_fail' } }, { $group: { _id: null, n: { $sum: '$n' } } }]))[0]?.n ?? 0;
  const f0 = await fails();
  await h.seedOtp('vee@medshop.test', '135790', 'admin');
  await h.client({ origin: 'http://localhost:3001' }).post('/admin/auth/verify', { email: 'vee@medshop.test', otp: '000000' });
  check('a wrong admin email code is counted', (await fails()) === f0 + 1, `${String(f0)} → ${String(await fails())}`);
  // Three days ahead at hh:20, so nothing real falls in the 15-minute window.
  const T = new Date(Math.ceil((Date.now() + 3 * DAY) / 3_600_000) * 3_600_000 + 20 * 60_000);
  for (let i = 0; i < 4; i++) await signal('server_error', T);
  await signal('webhook_bad_signature', T);
  await EmailJobModel.deleteMany({ kind: 'monitor_alert' });
  const a1 = await checkAlerts(T);
  const alertMails = await EmailJobModel.find({ kind: 'monitor_alert' }).lean();
  check('1 bad webhook signature → alert; 4 server errors (limit 5) → not yet', a1.join() === 'webhook_bad_signature', a1.join());
  check('the alert goes to the active super admins only', alertMails.length === 1 && alertMails[0]?.to === 'root@medshop.test' && /bad signature/.test(alertMails.map((m) => m.subject).join()), alertMails.map((m) => m.to).join());
  await signal('server_error', T);
  const a2 = await checkAlerts(new Date(T.getTime() + 60_000));
  check('the 5th server error alerts; the webhook one isn’t sent again this hour', a2.join() === 'server_error', a2.join());
  const a3 = await checkAlerts(new Date(T.getTime() + 2 * 60_000));
  check('nothing new → no new email', a3.length === 0 && (await EmailJobModel.countDocuments({ kind: 'monitor_alert' })) === 2);
  check('an hour later the window is clear → quiet', (await checkAlerts(new Date(T.getTime() + 60 * 60_000))).length === 0);
  const sig = data<{ signals: { kind: string; last24h: number; limit: number }[] }>(await vee.get('/admin/health')).signals;
  check('health lists every signal with its limit and 24-hour count', sig.length === 14 && sig.find((s) => s.kind === 'autopay_stop_fail')?.limit === 1 && sig.find((s) => s.kind === 'ai_paused')?.limit === 1 && sig.find((s) => s.kind === 'ai_credit_low')?.limit === 1 && sig.find((s) => s.kind === 'ai_fail')?.limit === 3 && sig.find((s) => s.kind === 'demo_locked')?.limit === 1 && sig.find((s) => s.kind === 'ask_budget')?.limit === 1 && (sig.find((s) => s.kind === 'admin_login_fail')?.last24h ?? 0) >= 1, JSON.stringify(sig));

  section('12. Idle lock: PIN or authenticator to carry on (the session stays)');
  await AdminUserModel.create({ email: 'lock@medshop.test', name: 'Lena', role: 'support' });
  const lk = await login('lock@medshop.test');
  const lena = lk.c;
  const me0 = data<{ hasPin: boolean; idleMinutes: number }>(await lena.get('/admin/me'));
  check('signed in: no PIN yet, locks after 15 idle minutes', !me0.hasPin && me0.idleMinutes === 15);
  const lenaId = (await AdminUserModel.findOne({ email: 'lock@medshop.test' }).lean())?._id;
  await AdminSessionModel.updateMany({ adminUserId: lenaId, stage: 'full' }, { $set: { lastUsedAt: new Date(Date.now() - 16 * 60_000) } });
  const idle = await lena.get('/admin/shops');
  check('16 idle minutes → 423 LOCKED, asks for the authenticator (no PIN)', idle.status === 423 && /authenticator/.test(idle.json.error?.message ?? ''), code(idle));
  check('…and the session is not ended — still locked, not 401', (await lena.get('/admin/me')).status === 423);
  const badCode = await lena.post('/admin/auth/unlock', { code: '000000' });
  check('wrong authenticator code → 422 with tries left', badCode.status === 422 && /4 tries left/.test(badCode.json.error?.message ?? ''), code(badCode));
  const goodCode = totpAt(lk.secret, step() + 1);
  const un1 = await lena.post('/admin/auth/unlock', { code: goodCode });
  check('authenticator code → unlocked, pages open again', un1.status === 200 && (await lena.get('/admin/shops')).status === 200, code(un1));
  await lena.post('/admin/auth/lock');
  check('Lock now → 423 at once', (await lena.get('/admin/overview')).status === 423);
  check('the same authenticator code can’t unlock twice (replay)', (await lena.post('/admin/auth/unlock', { code: goodCode })).status === 422);
  check('a PIN when none is set → 422', (await lena.post('/admin/auth/unlock', { pin: '2468' })).status === 422);
  await AdminUserModel.updateOne({ _id: lenaId }, { $set: { totpLastStep: 0, pinFails: 0 } });
  await lena.post('/admin/auth/unlock', { code: totpAt(lk.secret, step()) });
  check('setting a PIN without an authenticator code → 400/422', [400, 422].includes((await lena.put('/admin/me/pin', { pin: '2468' })).status));
  check('setting a PIN with a wrong authenticator code → 422', (await lena.put('/admin/me/pin', { pin: '2468', code: '000000' })).status === 422);
  await AdminUserModel.updateOne({ _id: lenaId }, { $set: { totpLastStep: 0 } });
  const setPin = await lena.put('/admin/me/pin', { pin: '2468', code: totpAt(lk.secret, step()) });
  const stored2 = await AdminUserModel.findOne({ _id: lenaId }).lean();
  check('PIN saved with a fresh authenticator code, stored hashed, audited', setPin.status === 200 && data<{ hasPin: boolean }>(setPin).hasPin && Boolean(stored2?.pinHash) && !stored2?.pinHash?.includes('2468') && Boolean(await AdminAuditModel.exists({ adminUserId: lenaId, action: 'pin_set' })), code(setPin));
  await lena.post('/admin/auth/lock');
  const locked2 = await lena.get('/admin/shops');
  check('locked with a PIN set → the message asks for the PIN', locked2.status === 423 && /PIN/.test(locked2.json.error?.message ?? ''));
  check('wrong PIN → 422, 4 tries left', /4 tries left/.test((await lena.post('/admin/auth/unlock', { pin: '1111' })).json.error?.message ?? ''));
  const unPin = await lena.post('/admin/auth/unlock', { pin: '2468' });
  check('right PIN → unlocked; the wrong-try count resets', unPin.status === 200 && (await AdminUserModel.findOne({ _id: lenaId }).lean())?.pinFails === 0, code(unPin));
  await lena.post('/admin/auth/lock');
  for (let i = 0; i < 4; i++) await lena.post('/admin/auth/unlock', { pin: '1111' });
  const fifth = await lena.post('/admin/auth/unlock', { pin: '1111' });
  check('5 wrong PINs → the session ends (401), sign in again', fifth.status === 401 && (await lena.get('/admin/me')).status === 401, code(fifth));
  check('…the session is revoked in the database', (await AdminSessionModel.countDocuments({ adminUserId: lenaId, stage: 'full', revokedAt: null })) === 0);
  const other = await login('lock@medshop.test', lk.secret, 1);
  check('a new sign-in still works; the PIN survives for next time', other.totp.status === 200 && data<{ hasPin: boolean }>(await other.c.get('/admin/me')).hasPin, code(other.totp));
  const cleared = await other.c.del('/admin/me/pin');
  check('remove the PIN → hasPin false, audited', cleared.status === 200 && !data<{ hasPin: boolean }>(cleared).hasPin && Boolean(await AdminAuditModel.exists({ adminUserId: lenaId, action: 'pin_cleared' })));

  section('11. Team and sessions');
  const team = data<{ id: string; email: string }[]>(await root.get('/admin/team'));
  const saraId = team.find((u) => u.email === 'sara@medshop.test')?.id ?? '';
  check('can’t change yourself → 409', (await root.patch(`/admin/team/${team.find((u) => u.email === 'root@medshop.test')?.id ?? ''}`, { status: 'disabled', reason: 'testing myself' })).status === 409);
  await root.patch(`/admin/team/${saraId}`, { status: 'disabled', reason: 'Left the company' });
  check('a turned-off member’s open session stops at once → 401', (await sara.get('/admin/shops')).status === 401);
  await AdminSessionModel.updateMany({ adminUserId: (await AdminUserModel.findOne({ email: 'amit@medshop.test' }).lean())?._id }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
  check('an 8-hour session past its end → 401', (await amit.get('/admin/overview')).status === 401);
  await root.post('/admin/auth/logout');
  check('sign out → 401', (await root.get('/admin/overview')).status === 401);
  check('every admin action is in the admin log (8+)', (await AdminAuditModel.countDocuments({})) >= 8);

  await h.close();
  finish();
}

main().catch(crash);
