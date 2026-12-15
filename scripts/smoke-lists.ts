// v1.76.0 checks on a full shop: every long list comes a page at a time, misses no row, and is read straight off an index.
import { randomUUID } from 'node:crypto';
import mongoose, { type Types } from 'mongoose';
import { check, crash, finish, out, section, startHarness, type Client, type Res } from './lib/harness';

// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- test helper: the caller names the shape
const data = <T>(r: Res) => r.json.data as T;
const code = (r: Res) => `${String(r.status)} ${r.json.error?.code ?? ''} ${r.json.error?.message ?? ''}`;
const DAY = 86_400_000;
const ist = (d: Date) => new Date(d.getTime() + 5.5 * 3_600_000).toISOString().slice(0, 10);
const range = (n: number) => Array.from({ length: n }, (_, i) => i);
const units = { type: 'COUNT', base: 'TABLET', sale: 'STRIP', salePack: 10, purchase: 'BOX', purchasePack: 10, allowLooseSale: true };
/** A page may read this many documents for each row it shows (the row, its look-ahead, a few lookups). */
const READ = 400;

type Doc = Record<string, unknown> & { _id: Types.ObjectId };
interface Meta { hasMore?: boolean; nextCursor?: string | null; total?: number }
interface Call { coll: string; method: string; args: unknown[] }

const shopBody = (name: string) => ({
  owner: { name: 'Rohit Agarwal', phone: '98300 41122' },
  shop: { name, address: { line1: '14B Park Street', city: 'Kolkata', state: 'West Bengal', pincode: '700016' }, phone: '033 2229 4410', drugLicenseNumber: 'WB/KOL/RLF20B/2021/0418', drugLicenseExpiry: '2031-03', pricingMode: 'MRP_INCLUSIVE' },
  termsVersion: '2026-11',
  agree: true,
});

/** Every stage and the documents read, wherever the planner put them in an explain. */
function planOf(x: unknown, got = { stages: new Set<string>(), docs: 0, scans: 0 }): typeof got {
  if (Array.isArray(x)) x.forEach((v) => planOf(v, got));
  else if (x && typeof x === 'object') {
    const o = x as Record<string, unknown>;
    // Plans the planner threw away say nothing about the query.
    for (const [k, v] of Object.entries(o)) if (!['rejectedPlans', 'allPlansExecution', 'command', 'queryPlanner'].includes(k)) planOf(v, got);
    if (typeof o.stage === 'string') got.stages.add(o.stage);
    if (typeof o.totalDocsExamined === 'number') got.docs += o.totalDocsExamined;
    if (typeof o.collectionScans === 'number') got.scans += o.collectionScans;
  }
  return got;
}

async function main() {
  const h = await startHarness();
  const db = () => mongoose.connection;
  const { ShopModel } = await import('../src/modules/shops/shop.model.js');
  const { SUBSCRIPTION_STATUSES, SubscriptionModel, statusAt } = await import('../src/modules/subscription/subscription.model.js');
  const { SubscriptionPaymentModel } = await import('../src/modules/subscription/billing.model.js');
  const { ProductModel } = await import('../src/modules/products/product.model.js');
  const { BatchModel } = await import('../src/modules/stock/batch.model.js');
  const { MovementModel } = await import('../src/modules/stock/movement.model.js');
  const { AdjustmentModel } = await import('../src/modules/stock/adjustment.model.js');
  const { CustomerModel, CustomerPaymentModel, DoctorModel, OldUdhaarModel } = await import('../src/modules/customers/customer.model.js');
  const { SupplierModel } = await import('../src/modules/suppliers/supplier.model.js');
  const { PurchaseModel, PurchaseReturnModel, SupplierPaymentModel, SupplierRefundModel } = await import('../src/modules/purchases/purchase.model.js');
  const { SaleModel } = await import('../src/modules/sales/sale.model.js');
  const { SaleReturnModel } = await import('../src/modules/sales/sale-return.model.js');
  const { ExpenseModel } = await import('../src/modules/expenses/expense.model.js');
  const { OrderModel } = await import('../src/modules/orders/order.model.js');
  const { LoyaltyModel } = await import('../src/modules/loyalty/loyalty.model.js');
  const { DayCloseModel } = await import('../src/modules/dayclose/dayclose.model.js');
  const { AuditLogModel } = await import('../src/modules/audit/audit.model.js');
  const { ReferralModel } = await import('../src/modules/referral/referral.model.js');
  const { BlogPostModel } = await import('../src/modules/blog/blog.model.js');
  const { AdminUserModel, AdminAuditModel } = await import('../src/modules/admin/admin.model.js');
  const { SupportAccessModel } = await import('../src/modules/admin/support.js');
  const { StockTransferModel } = await import('../src/modules/transfers/transfer.model.js');
  const { totpAt } = await import('../src/utils/totp.js');

  section('A shop with everything in it once, through the app');
  const owner = await h.signIn('rohit@lists1.test');
  const shop = data<{ id: string }>(await owner.post('/shops', shopBody('Krishna Medical'))).id;
  owner.shopId = shop;
  const other = await h.signIn('anita@lists2.test');
  other.shopId = data<{ id: string }>(await other.post('/shops', shopBody('Neighbour Pharmacy'))).id;
  const sid = new mongoose.Types.ObjectId(shop);
  const ok = async (what: string, p: Promise<Res>) => {
    const r = await p;
    if (r.status >= 300) throw new Error(`${what}: ${code(r)} ${r.text.slice(0, 300)}`);
    return data<{ id: string }>(r);
  };
  const tablet = data<{ id: string; name: string }[]>(await owner.get('/categories')).find((c) => c.name === 'Tablet')?.id ?? '';
  const supplier = (await ok('supplier', owner.post('/suppliers', { name: 'Sharma Distributors', contactPerson: '', phone: '98311 22334', email: '', gstin: '', drugLicense: '', creditDays: 30, address: '' }))).id;
  const product = (await ok('product', owner.post('/products', { name: 'Dolo 650', company: 'Micro Labs', salt: 'Paracetamol', strength: '650 mg', categoryId: tablet, scheduleType: 'OTC', storageType: 'NORMAL', hsnCode: '30049099', gstRate: 12, units, packSize: '', defaultRack: 'A-1', reorderLevel: 20, reorderQuantity: 100 }))).id;
  await ok('purchase', owner.post('/purchases', { clientRequestId: randomUUID(), supplierId: supplier, invoiceNumber: 'INV-1', invoiceDate: ist(new Date()), lines: [{ productId: product, batchNumber: 'DL1', expiry: '2029-06', quantity: 500, freeQuantity: 0, unit: 'STRIP', rate: 3000, discountPercent: 0, mrp: 4000, gstRate: 12, rack: 'A-1' }] }));
  const batch = await BatchModel.findOne({ shopId: sid }).lean();
  await ok('paid', owner.post(`/suppliers/${supplier}/payments`, { clientRequestId: randomUUID(), amount: 10_000, mode: 'UPI', fromDrawer: false, reference: '' }));
  await ok('sent back', owner.post('/purchase-returns', { clientRequestId: randomUUID(), supplierId: supplier, reason: 'DAMAGED', lines: [{ batchId: String(batch?._id), quantity: 10 }] }));
  const customer = (await ok('customer', owner.post('/customers', { name: 'Ratna Sen', phone: '98300 12345', creditLimit: 50_000_000 }))).id;
  const sale = (await ok('bill', owner.post('/sales', { clientRequestId: randomUUID(), customerId: customer, items: [{ productId: product, quantity: 2, unit: 'STRIP' }], payments: [{ mode: 'CREDIT', amount: 8000 }] }))).id;
  await ok('brought back', owner.post('/sale-returns', { clientRequestId: randomUUID(), saleId: sale, refundMode: 'CASH', items: [{ line: 0, quantity: 10, reason: 'Doctor changed it' }] }));
  await ok('collected', owner.post(`/customers/${customer}/payments`, { clientRequestId: randomUUID(), amount: 1000, mode: 'CASH', reference: '' }));
  await ok('damage', owner.post('/stock/adjustments', { clientRequestId: randomUUID(), type: 'DAMAGE', reason: 'Water leak', lines: [{ batchId: String(batch?._id), quantity: 1 }] }));
  await ok('expense', owner.post('/expenses', { clientRequestId: randomUUID(), category: 'Electricity', amount: 50_000, date: ist(new Date()), paymentMode: 'UPI' }));
  await ok('order', owner.post('/orders', { clientRequestId: randomUUID(), customer: { name: 'Ratna Sen', phone: '98300 12345' }, items: [{ productId: product, name: 'Dolo 650', qty: 2 }], advance: 0, demandIds: [] }));
  await ok('doctor', owner.post('/doctors', { name: 'Dr. A. Sen', specialization: '', registrationNumber: '', phone: '', clinic: '' }));

  section('The same shop after a few years, and its neighbour');
  const counts: Record<string, number> = {};
  /** Copies of one real document, with what must differ changed; the neighbour's shop gets the same. */
  const fill = async (model: { collection: { name: string } }, n: number, change: (i: number) => Record<string, unknown>, from?: Doc, keep = false) => {
    const coll = db().collection(model.collection.name);
    const first: Doc | null = from ?? (await coll.findOne<Doc>({ shopId: sid }));
    if (!first) throw new Error(`nothing to copy in ${model.collection.name}`);
    for (const s of keep ? [sid] : [sid, new mongoose.Types.ObjectId(other.shopId)]) {
      const docs = range(n).map((i) => ({ ...first, shopId: s, ...change(i), _id: new mongoose.Types.ObjectId() }));
      for (let at = 0; at < docs.length; at += 1000) await coll.insertMany(docs.slice(at, at + 1000), { ordered: false });
    }
    counts[model.collection.name] = n;
  };
  const S = { shopId: sid };
  const ago = (i: number, step = 1) => new Date(Date.now() - (i + 1) * step * 3_600_000);
  const p0 = (await ProductModel.findById(product).setOptions({ crossTenant: true }).lean()) as unknown as Doc & { stock: Record<string, unknown> };
  const state = (i: number) => (i % 4 === 0 ? 'out' : i % 4 === 1 ? 'low' : 'ok');
  await fill(ProductModel, 2000, (i) => ({
    name: `Medicine ${String(i).padStart(4, '0')}`, nameLower: `medicine ${String(i).padStart(4, '0')}`, searchKey: `medicine ${String(i).padStart(4, '0')} salt${String(i % 300)} company${String(i % 40)}`, company: `Company ${String(i % 40)}`, salt: `Salt${String(i % 299)}x`, saltKey: `salt${String(i % 299)}x`, createdAt: ago(i),
    reorderLevel: 100, stock: { ...p0.stock, status: state(i), sellable: state(i) === 'out' ? 0 : state(i) === 'low' ? i % 90 : 5000, onHand: 5000, value: i * 10, expirySort: new Date(Date.now() + i * DAY), nextExpiry: new Date(Date.now() + i * DAY), validUntil: new Date(Date.now() + 4000 * DAY) }, lastSoldAt: ago(i),
  }), p0);
  const ids = (await ProductModel.find({ shopId: sid, name: /^Medicine/ }).sort({ nameLower: 1 }).select('_id').lean()).map((p) => p._id);
  const pid = (i: number) => ids[i % ids.length];
  await fill(SupplierModel, 400, (i) => ({ name: `Supplier ${String(i).padStart(3, '0')}`, nameLower: `supplier ${String(i).padStart(3, '0')}`, code: `S${String(i)}`, phone: `97000${String(10_000 + i)}`, payableBalance: (i % 9) * 100 }));
  const sups = (await SupplierModel.find({ shopId: sid }).select('_id').lean()).map((s) => s._id);
  await fill(BatchModel, 4000, (i) => ({ productId: pid(i), batchNumber: `B${String(i)}`, batchNumberUpper: `B${String(i)}`, expiryDate: new Date(Date.now() + (i % 1200) * DAY - 100 * DAY), quantity: 100 + i, rack: `R-${String(i % 80)}`, supplierId: i % 8 ? sups[i % sups.length] : new mongoose.Types.ObjectId(supplier) }));
  await fill(MovementModel, 6000, (i) => ({ productId: pid(i), at: ago(i) }));
  await fill(CustomerModel, 2000, (i) => ({ name: `Customer ${String(i)}`, nameLower: `customer ${String(i)}`, phone: `+9190000${String(10_000 + i)}`, creditBalance: i % 3 ? 0 : i * 10, creditLimit: i % 6 ? 0 : 100, createdAt: ago(i - (i % 45)), pointsToken: null, loyaltyPoints: 0 }));
  await fill(DoctorModel, 500, (i) => ({ name: `Dr. ${String(i).padStart(3, '0')}`, nameLower: `dr. ${String(i).padStart(3, '0')}` }));
  const oneIn = (i: number, n: number, id: string, rest: Types.ObjectId | null) => (i % n === 0 ? new mongoose.Types.ObjectId(id) : rest);
  await fill(SaleModel, 5000, (i) => ({ billNumber: `OLD/${String(i)}`, clientRequestId: randomUUID(), billDate: ago(i, 2), createdAt: ago(i, 2), customerId: oneIn(i, 25, customer, null), customerPhone: `+9190000${String(10_000 + i)}`, ...(i % 75 === 0 ? { status: 'cancelled', cancelledAt: ago(i, 2 - 0.01), cancelledDue: 8000, dueAmount: 0 } : {}) }));
  await fill(SaleReturnModel, 600, (i) => ({ returnNumber: `SR-${String(i)}`, clientRequestId: randomUUID(), returnDate: ago(i, 5), customerId: oneIn(i, 12, customer, null), adjusted: i % 24 ? 350 : 0 }));
  await fill(CustomerPaymentModel, 600, (i) => ({ receiptNumber: `RC-${String(i)}`, clientRequestId: randomUUID(), paymentDate: ago(i, 7), customerId: oneIn(i, 10, customer, new mongoose.Types.ObjectId()) }));
  const khata = { shopId: sid, customerId: new mongoose.Types.ObjectId(customer), customerName: 'Ratna Sen', amount: 1, since: new Date(), note: '', createdBy: new mongoose.Types.ObjectId(), createdByName: 'Rohit' } as unknown as Doc;
  await fill(OldUdhaarModel, 6, (i) => ({ amount: i % 2 ? -700 : 12_500, since: ago(i, 900), note: i % 3 ? 'old book' : '' }), khata, true);
  const line0 = (await PurchaseModel.findOne(S).lean())?.lines[0] as unknown as Doc;
  // Only half of the medicines were ever bought; the rest have no supplier yet.
  await fill(PurchaseModel, 1500, (i) => ({ lines: [{ ...line0, productId: pid((i * 2) % 1000) }], purchaseNumber: `PUR-${String(i)}`, clientRequestId: randomUUID(), invoiceNumber: `OLD-${String(i)}`, invoiceNumberLower: `old-${String(i)}`, invoiceDate: ago(i, 8), createdAt: ago(i, 8), supplierId: oneIn(i, 5, supplier, sups[i % sups.length] ?? null), status: i % 7 ? 'active' : 'cancelled', ...(i % 7 ? {} : { cancelledAt: ago(i, 7), cancelReason: 'Wrong bill' }) }));
  await fill(PurchaseReturnModel, 300, (i) => ({ returnNumber: `PR-${String(i)}`, clientRequestId: randomUUID(), returnDate: ago(i, 9), createdAt: ago(i, 9), supplierId: oneIn(i, 6, supplier, sups[i % sups.length] ?? null), credit: i % 4 ? 9000 : undefined, total: 11_000 }));
  const refund = { shopId: sid, supplierId: new mongoose.Types.ObjectId(supplier), supplierName: 'Sharma Distributors', paymentMode: 'UPI', referenceNumber: '', amount: 4200, createdBy: new mongoose.Types.ObjectId(), createdByName: 'Rohit' } as unknown as Doc;
  await fill(SupplierRefundModel, 20, (i) => ({ refundNumber: `MB-${String(i)}`, clientRequestId: randomUUID(), refundDate: ago(i, 400), createdAt: ago(i, 400) }), refund, true);
  await fill(SupplierPaymentModel, 800, (i) => ({ paymentNumber: `SP-${String(i)}`, clientRequestId: randomUUID(), paymentDate: ago(i, 10), createdAt: ago(i, 10), supplierId: oneIn(i, 4, supplier, sups[i % sups.length] ?? null) }));
  await fill(AdjustmentModel, 500, (i) => ({ adjustmentNumber: `ADJ-${String(i)}`, clientRequestId: randomUUID(), createdAt: ago(i) }));
  await fill(ExpenseModel, 600, (i) => ({ expenseNumber: `EX-${String(i)}`, clientRequestId: randomUUID(), date: ago(i, 6) }));
  await fill(OrderModel, 600, (i) => ({ orderNumber: `ORD-${String(i)}`, clientRequestId: randomUUID(), createdAt: ago(i), status: i % 10 ? 'completed' : 'open' }));
  await fill(AuditLogModel, 4000, (i) => ({ createdAt: ago(i), module: i % 2 ? 'sales' : 'stock' }));
  const close = { shopId: sid, fy: '2026-27', from: 'x', days: 1, opening: 0, expected: 100, counted: 100, diff: 0, note: '', byName: 'Rohit', by: new mongoose.Types.ObjectId(), at: new Date(), cash: {}, lines: [] } as unknown as Doc;
  await fill(DayCloseModel, 400, (i) => ({ day: ist(new Date(Date.now() - (i + 3) * DAY)), dayStart: new Date(Date.now() - (i + 3) * DAY) }), close);
  const points = { shopId: sid, customerId: new mongoose.Types.ObjectId(customer), customerName: 'Ratna Sen', type: 'EARN', points: 1, balanceAfter: 1, remaining: 0, refType: 'SALE', refNumber: '', reason: '', userName: 'Rohit' } as unknown as Doc;
  await fill(LoyaltyModel, 1500, (i) => ({ createdAt: ago(i), type: i % 3 ? 'EARN' : 'REDEEM' }), points);

  const s0 = (await ShopModel.findById(sid).lean()) as unknown as Doc;
  const sub0 = (await SubscriptionModel.findOne({ shopId: sid }).lean()) as unknown as Doc;
  const shopIds = range(300).map(() => new mongoose.Types.ObjectId());
  await db().collection(ShopModel.collection.name).insertMany(shopIds.map((_id, i) => ({ ...s0, _id, name: `Shop ${String(i)}`, gstin: undefined, publicCode: `PC${String(i)}`, referralCode: `RC${String(i)}`, createdAt: ago(i, 3), lastActiveAt: ago(i, 3) })), { ignoreUndefined: true });
  // Every state a plan can be in, spread so that a filter has to look past page one.
  const planOf10 = (i: number) => [{ planCode: 'trial', status: 'trial', end: -40 }, { planCode: 'm1', status: 'active', end: -3 }, { planCode: 'm1', status: 'cancelled', end: 20 }, { planCode: 'm1', status: 'active', end: 4 }, { planCode: 'demo', status: 'active', end: -100 }, { planCode: 'm1', status: 'trial', end: 30 }][i % 10] ?? { planCode: 'trial', status: 'trial', end: 20 };
  await db().collection(SubscriptionModel.collection.name).insertMany(shopIds.map((shopId, i) => ({ ...sub0, _id: new mongoose.Types.ObjectId(), shopId, planCode: planOf10(i).planCode, status: planOf10(i).status, endDate: new Date(Date.now() + planOf10(i).end * DAY) })));
  const user = new mongoose.Types.ObjectId();
  await SubscriptionPaymentModel.insertMany(range(500).map((i) => ({ shopId: shopIds[i % 300], planCode: 'm1', planName: 'Monthly', durationDays: 30, maxUsers: 3, amount: 50_000, gst: 7627, razorpayOrderId: `order_${String(i)}`, status: i % 5 ? 'paid' : 'failed', source: 'test', createdBy: user, createdByName: 'x', paidAt: ago(i, 4), createdAt: ago(i, 4) })));
  await ReferralModel.insertMany(range(299).map((i) => ({ referrerShopId: shopIds[0], refereeShopId: shopIds[i + 1], source: 'signup', code: 'RC0', newShopPct: 10, newShopUntil: new Date(), rewardPct: 10, qualifyDays: 90, setBy: 'x', createdAt: ago(i, 5) })));
  await BlogPostModel.insertMany(range(700).map((i) => ({ slug: `post-${String(i)}`, lang: (['en', 'hi', 'bn'] as const)[i % 3], title: `Post about stock ${String(i)}`, description: 'x'.repeat(120), content: { type: 'doc', content: [] }, text: 'word '.repeat(400), status: i % 6 ? 'published' : 'draft', featured: i % 50 === 0, publishedAt: i % 6 ? new Date(Date.now() + (i % 12 === 1 ? 5 * DAY : -(i + 1) * 4 * 3_600_000)) : null, words: 400, createdBy: 'x', updatedBy: 'x' })), { timestamps: false });
  await BlogPostModel.collection.updateMany({}, { $set: { updatedAt: ago(1), createdAt: ago(1) } });
  await SupportAccessModel.insertMany(range(260).map((i) => ({ shopId: shopIds[i % 300], adminUserId: user, agentName: 'Asha', reason: 'GST figures look wrong', hours: 2, status: i % 9 ? 'ended' : 'pending', createdAt: ago(i, 2) })));
  await AdminAuditModel.insertMany(range(600).map((i) => ({ adminUserId: user, adminName: 'Asha', action: 'x', reason: 'y', text: 'z', createdAt: ago(i) })));
  await AdminUserModel.create({ email: 'root@lists.test', name: 'Root', role: 'super' });
  const root = h.client({ origin: 'http://localhost:3001' });
  await h.seedOtp('root@lists.test', '135790', 'admin');
  const v = data<{ secret?: string }>(await root.post('/admin/auth/verify', { email: 'root@lists.test', otp: '135790' }));
  const inAs = await root.post('/admin/auth/totp', { code: totpAt(v.secret ?? '', Math.floor(Date.now() / 30_000)) });
  check('the admin is signed in', inAs.status === 200, code(inAs));
  out(`  ${Object.entries(counts).map(([k, n]) => `${k} ${String(n)}`).join(' · ')}\n`);

  let calls: Call[] = [];
  mongoose.set('debug', (coll: string, method: string, ...args: unknown[]) => { calls.push({ coll, method, args }); });
  const plans = async () => {
    const list = calls;
    calls = [];
    const bad: string[] = [];
    let docs = 0;
    for (const c of list) {
      if (!['find', 'findOne', 'aggregate'].includes(c.method)) continue;
      const [a, b] = c.args as [Record<string, unknown> | Record<string, unknown>[], Record<string, unknown> | undefined];
      const coll = db().collection(c.coll);
      const opts = { ...(b ?? {}) } as { sort?: Record<string, 1 | -1>; limit?: number; skip?: number };
      const pick = { ...(opts.sort ? { sort: opts.sort } : {}), ...(opts.skip ? { skip: opts.skip } : {}), ...(c.method === 'findOne' ? { limit: 1 } : opts.limit ? { limit: opts.limit } : {}) };
      const plan = planOf(Array.isArray(a) ? await coll.aggregate(a, c.method === 'aggregate' && b?.hint ? { hint: b.hint as Record<string, 1 | -1> } : {}).explain('executionStats') : await coll.find(a, pick).explain('executionStats'));
      docs += plan.docs;
      // A handful of rows (blog categories) is fine to read whole.
      if ((plan.stages.has('COLLSCAN') || plan.scans) && (await coll.estimatedDocumentCount()) > 50) bad.push(`${c.coll}.${c.method} reads the whole collection`);
      if (plan.stages.has('SORT') && plan.docs > 2 * READ) bad.push(`${c.coll}.${c.method} sorts ${String(plan.docs)} rows in memory ${JSON.stringify(pick.sort ?? {})}`);
    }
    return { docs, bad };
  };

  /** Page one's queries must come off an index; then every page to the end, each row once, as many as the database has. */
  const list = async (label: string, who: Client, path: string, want: number | null, opts: { read?: number; pick?: (r: Res) => { id?: string }[]; limit?: number } = {}) => {
    const size = opts.limit ?? 30;
    const at = (cursor?: string | null) => `${path}${path.includes('?') ? '&' : '?'}limit=${String(size)}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
    const rowsOf = opts.pick ?? ((r: Res) => data<{ id?: string }[]>(r));
    calls = [];
    const first = await who.get(at());
    if (first.status !== 200) { check(label, false, code(first)); return; }
    const p1 = await plans();
    const meta = (r: Res) => (r.json as { meta?: Meta }).meta;
    const n1 = rowsOf(first).length;
    check(`${label}: a page of ${String(n1)} · ${(first.body.length / 1024).toFixed(0)} KB · ${String(p1.docs)} documents read`, n1 <= size && p1.bad.length === 0 && p1.docs <= (opts.read ?? READ), p1.bad.join('; ') || (n1 > size ? 'the whole list came at once' : ''));
    if (want === null) return;
    const seen = rowsOf(first).map((r) => r.id ?? '');
    let pages = 1;
    for (let cur = meta(first)?.nextCursor; cur && pages < 400; pages++) {
      const r = await who.get(at(cur));
      if (r.status !== 200) { check(`…page ${String(pages + 1)}`, false, code(r)); return; }
      seen.push(...rowsOf(r).map((x) => x.id ?? ''));
      cur = meta(r)?.nextCursor;
    }
    check(`…all ${String(want)} in ${String(pages)} pages, none twice`, seen.length === want && new Set(seen).size === want, `got ${String(seen.length)}, ${String(new Set(seen).size)} different`);
    if (who !== owner) return;
    const theirs = await other.get(at());
    const mine = new Set(seen);
    if (theirs.status !== 200 || rowsOf(theirs).some((r) => mine.has(r.id ?? ''))) leaks.push(`${path} ${String(theirs.status)}`);
  };

  const leaks: string[] = [];
  section('1. Products and stock');
  await list('Products by name', owner, '/products', await ProductModel.countDocuments({ ...S, isActive: true }));
  await list('Products by expiry', owner, '/products?sort=expiry', null);
  await list('Products by value', owner, '/products?sort=value', null);
  await list('Products · low only', owner, '/products?status=low', await ProductModel.countDocuments({ ...S, isActive: true, 'stock.status': 'low' }));
  await list('Products of one company', owner, '/products?company=Company%207', await ProductModel.countDocuments({ ...S, isActive: true, company: 'Company 7' }));
  await list('Reorder', owner, '/stock/reorder?target=30', await ProductModel.countDocuments({ ...S, isActive: true, 'stock.status': { $in: ['low', 'out'] } }), { read: 4000 });
  await list('Expired', owner, '/stock/expiry?bucket=expired', await BatchModel.countDocuments({ ...S, status: 'active', quantity: { $gt: 0 }, expiryDate: { $lt: new Date() } }), { pick: (r) => data<{ items: { id: string }[] }>(r).items, read: 4000 });
  await list('Stock ledger', owner, '/stock/movements', await MovementModel.countDocuments(S), { limit: 100 });
  await list('Stock ledger of one medicine', owner, `/stock/movements?productId=${String(pid(3))}`, await MovementModel.countDocuments({ ...S, productId: pid(3) }));
  await list('Adjustments', owner, '/stock/adjustments', await AdjustmentModel.countDocuments(S));

  section('2. Sales');
  await list('Bills', owner, '/sales', await SaleModel.countDocuments(S), { limit: 100 });
  await list('One customer’s bills', owner, `/sales?customerId=${customer}`, await SaleModel.countDocuments({ ...S, customerId: customer }));
  await list('Returns', owner, '/sale-returns', await SaleReturnModel.countDocuments(S));
  await list('Open orders', owner, '/orders?status=open', await OrderModel.countDocuments({ ...S, status: 'open' }));
  await list('Expenses', owner, '/expenses', await ExpenseModel.countDocuments({ ...S, status: 'active' }));
  await list('Days closed', owner, '/day-close/history', await DayCloseModel.countDocuments(S));

  section('3. People');
  await list('Customers', owner, '/customers', await CustomerModel.countDocuments(S));
  await list('Customers with udhaar', owner, '/customers?filter=udhaar', await CustomerModel.countDocuments({ ...S, creditBalance: { $gt: 0 } }));
  await list('Doctors', owner, '/doctors', await DoctorModel.countDocuments({ ...S, isActive: true }));
  await list('Points of every customer', owner, '/loyalty/transactions', await LoyaltyModel.countDocuments(S));
  await list('Audit log', owner, '/audit', await AuditLogModel.countDocuments(S), { limit: 100 });
  await list('Audit log · stock', owner, '/audit?module=stock', null);

  section('4. Buying');
  await list('Purchases', owner, '/purchases', await PurchaseModel.countDocuments(S));
  await list('Purchases of one supplier', owner, `/purchases?supplierId=${supplier}`, await PurchaseModel.countDocuments({ ...S, supplierId: supplier }));
  await list('Purchase returns', owner, '/purchase-returns', await PurchaseReturnModel.countDocuments(S));
  // Beside the rows: the oldest unpaid bill of each supplier shown.
  await list('Suppliers', owner, '/suppliers', await SupplierModel.countDocuments(S), { read: 1500 });
  await list('Suppliers A to Z', owner, '/suppliers?sort=name', await SupplierModel.countDocuments(S), { read: 1500 });
  await list('What can go back to a supplier', owner, `/purchase-returns/candidates?supplierId=${supplier}`, await BatchModel.countDocuments({ ...S, supplierId: supplier, status: { $ne: 'returned' }, quantity: { $gt: 0 } }));

  section('5. Admin console');
  await list('Shops', root, '/admin/shops', await ShopModel.countDocuments({}));
  await list('Shops whose plan is over', root, '/admin/shops?status=expired', 30);
  await list('Payments', root, '/admin/payments', 500);
  await list('Referrals', root, '/admin/referrals', 299, { pick: (r) => data<{ rows: { id: string }[] }>(r).rows });
  await list('Support access', root, '/admin/support', 260);
  await list('Admin log', root, '/admin/audit', await AdminAuditModel.countDocuments({}));
  await list('Blog posts', root, '/admin/blog/posts', 700, { pick: (r) => data<{ posts: { id: string }[] }>(r).posts });
  await list('Blog · drafts', root, '/admin/blog/posts?state=draft', await BlogPostModel.countDocuments({ status: 'draft' }), { pick: (r) => data<{ posts: { id: string }[] }>(r).posts });

  mongoose.set('debug', false);

  section('6. The neighbour');
  check('no list showed the shop next door a single row of this one', leaks.length === 0, leaks.join(', '));
  for (const path of [`/customers/${customer}/ledger?limit=30`, `/suppliers/${supplier}/ledger`]) check(`…nor ${path.split('/')[1] ?? ''} accounts`, (await other.get(path)).status === 404);

  section('7. The same money as adding every entry up by hand');
  interface Line { at: string; kind: string; ref: string; debit: number; credit: number; balance: number }
  const same = (a: Line[], b: Line[]) => a.length === b.length && a.every((x, i) => ['at', 'kind', 'ref', 'debit', 'credit', 'balance'].every((k) => x[k as keyof Line] === b[i]?.[k as keyof Line]));
  const firstWrong = (a: Line[], b: Line[]) => `${String(a.length)} against ${String(b.length)} rows; ${JSON.stringify(a.find((x, i) => !same([x], b[i] ? [b[i]] : [])))}`;
  const running = (rows: Omit<Line, 'balance'>[]) => { let balance = 0; return rows.map((r) => ({ ...r, balance: (balance += r.debit - r.credit) })); };
  const cid = new mongoose.Types.ObjectId(customer);
  const iso = (d?: Date | null) => (d ?? new Date(0)).toISOString();
  const bills = await SaleModel.find({ ...S, customerId: cid, 'payments.mode': 'CREDIT' }).lean();
  const hand = running([
    ...bills.map((b) => ({ at: iso(b.billDate), kind: 'Bill', ref: b.billNumber, debit: b.payments.filter((x) => x.mode === 'CREDIT').reduce((n, x) => n + x.amount, 0), credit: 0 })),
    ...bills.filter((b) => b.status === 'cancelled' && b.cancelledAt && b.cancelledDue).map((b) => ({ at: iso(b.cancelledAt), kind: 'Cancelled', ref: b.billNumber, debit: 0, credit: b.cancelledDue ?? 0 })),
    ...(await CustomerPaymentModel.find({ ...S, customerId: cid }).lean()).map((x) => ({ at: iso(x.paymentDate), kind: 'Paid', ref: `${x.receiptNumber} · ${x.paymentMode}`, debit: 0, credit: x.amount })),
    ...(await SaleReturnModel.find({ ...S, customerId: cid, adjusted: { $gt: 0 } }).lean()).map((x) => ({ at: iso(x.returnDate), kind: 'Return', ref: x.returnNumber, debit: 0, credit: x.adjusted })),
    ...(await OldUdhaarModel.find({ ...S, customerId: cid }).lean()).map((x) => ({ at: iso(x.since), kind: x.amount > 0 ? 'Old balance' : 'Correction', ref: x.amount > 0 ? x.note || 'Khata' : x.note, debit: Math.max(x.amount, 0), credit: Math.max(-x.amount, 0) })),
  ].sort((a, b) => a.at.localeCompare(b.at)));
  check(`the udhaar account under test has every kind of entry (${String(hand.length)})`, new Set(hand.map((r) => r.kind)).size === 6, [...new Set(hand.map((r) => r.kind))].join());
  interface Ledger { rows: Line[]; older: string | null; open: { saleId: string; due: number }[] }
  const whole = data<Ledger>(await owner.get(`/customers/${customer}/ledger`));
  check('an app from before this release still gets the whole statement, to the paisa', same(whole.rows, hand) && whole.older === null, firstWrong(whole.rows, hand));
  for (const size of [1, 7, 100]) {
    let rows: Line[] = [];
    let cur: string | null | undefined;
    let pages = 0;
    do {
      const l: Ledger = data<Ledger>(await owner.get(`/customers/${customer}/ledger?limit=${String(size)}${cur ? `&cursor=${cur}` : ''}`));
      rows = [...l.rows, ...rows];
      cur = l.older;
      pages++;
    } while (cur && pages < (size === 1 ? 12 : 1000));
    const part = size === 1 ? hand.slice(-12) : hand;
    check(`…and ${String(size)} at a time the pages join into the same one`, same(rows, part), firstWrong(rows, part));
  }
  const owed = bills.filter((b) => b.status !== 'cancelled' && b.dueAmount > 0);
  check('what is still owed lists every open bill, whatever the page', data<Ledger>(await owner.get(`/customers/${customer}/ledger?limit=1`)).open.length === owed.length && owed.length > 100);

  const supId = new mongoose.Types.ObjectId(supplier);
  const bought = await PurchaseModel.find({ ...S, supplierId: supId }).lean();
  const order = ['Invoice', 'Return', 'Payment', 'Money back', 'Cancelled'];
  const account = running([
    ...bought.map((x) => ({ at: iso(x.invoiceDate), seq: iso(x.createdAt), kind: 'Invoice', ref: `${x.invoiceNumber} · ${x.purchaseNumber}`, debit: x.grandTotal, credit: 0 })),
    ...bought.filter((x) => x.status === 'cancelled' && x.cancelledAt).map((x) => ({ at: iso(x.cancelledAt), seq: iso(x.cancelledAt), kind: 'Cancelled', ref: `${x.purchaseNumber} · ${x.cancelReason ?? ''}`, debit: 0, credit: x.grandTotal })),
    ...(await SupplierPaymentModel.find({ ...S, supplierId: supId }).lean()).map((x) => ({ at: iso(x.paymentDate), seq: iso(x.createdAt), kind: 'Payment', ref: [x.paymentNumber, x.paymentMode, x.referenceNumber].filter(Boolean).join(' · '), debit: 0, credit: x.amount })),
    ...(await PurchaseReturnModel.find({ ...S, supplierId: supId }).lean()).map((x) => ({ at: iso(x.returnDate), seq: iso(x.createdAt), kind: 'Return', ref: [x.returnNumber, x.creditNoteNumber].filter(Boolean).join(' · '), debit: 0, credit: x.credit ?? x.total })),
    ...(await SupplierRefundModel.find({ ...S, supplierId: supId }).lean()).map((x) => ({ at: iso(x.refundDate), seq: iso(x.createdAt), kind: 'Money back', ref: [x.refundNumber, x.paymentMode, x.referenceNumber].filter(Boolean).join(' · '), debit: x.amount, credit: 0 })),
  ].sort((a, b) => a.at.localeCompare(b.at) || a.seq.localeCompare(b.seq) || order.indexOf(a.kind) - order.indexOf(b.kind)));
  interface Account { opening: number; closing: number; total: number; rows: Line[] }
  check(`the supplier account under test has every kind of entry (${String(account.length)})`, new Set(account.map((r) => r.kind)).size === 5);
  const all = data<Account>(await owner.get(`/suppliers/${supplier}/ledger?from=2000-01-01`));
  check('a supplier’s account from the start, entry by entry', same(all.rows, account) && all.opening === 0 && all.closing === account.at(-1)?.balance, firstWrong(all.rows, account));
  for (const back of [30, 111, 200, 400, 3000]) {
    const from = ist(new Date(Date.now() - back * DAY));
    const start = new Date(`${from}T00:00:00+05:30`).toISOString();
    const rest = account.filter((r) => r.at >= start);
    const l = data<Account>(await owner.get(`/suppliers/${supplier}/ledger?from=${from}`));
    const opening = account.filter((r) => r.at < start).at(-1)?.balance ?? 0;
    check(`…from ${String(back)} days back it opens at what stood then (${String(rest.length)} rows after)`, l.opening === opening && same(l.rows, rest) && l.total === account.at(-1)?.balance, `opens ${String(l.opening)}, by hand ${String(opening)}; ${firstWrong(l.rows, rest)}`);
  }
  const [f1, t1] = [ist(new Date(Date.now() - 200 * DAY)), ist(new Date(Date.now() - 100 * DAY))];
  const mid = data<Account>(await owner.get(`/suppliers/${supplier}/ledger?from=${f1}&to=${t1}`));
  const until = new Date(new Date(`${t1}T00:00:00+05:30`).getTime() + DAY).toISOString();
  check('…and between two days it closes at what stood on the last one', mid.closing === account.filter((r) => r.at < until).at(-1)?.balance);

  section('8. Reorder, group by group');
  interface Group { id: string | null; name: string; count: number }
  const groups = data<Group[]>(await owner.get('/stock/reorder/suppliers'));
  const lowAll = await ProductModel.countDocuments({ ...S, isActive: true, 'stock.status': { $in: ['low', 'out'] } });
  check(`${String(groups.length)} suppliers, or none yet, add up to every low product (${String(lowAll)})`, groups.length > 20 && groups.at(-1)?.id === null && groups.reduce((n, g) => n + g.count, 0) === lowAll);
  for (const g of [...groups.slice(0, 3), ...groups.slice(-1)]) {
    const r = await owner.get(`/stock/reorder?target=30&limit=300&supplierId=${g.id ?? 'none'}`);
    const rows = data<{ lastSupplier: { id: string } | null }[]>(r);
    check(`…${g.name || 'never bought'}: ${String(g.count)} products, all of them its own`, (r.json as { meta?: Meta }).meta?.total === g.count && rows.every((x) => (x.lastSupplier?.id ?? null) === g.id) && rows.length === Math.min(g.count, 300), `${String(rows.length)} rows`);
  }
  const toSend = data<{ lines: { name: string; saleUnits: number }[] }>(await owner.get('/stock/reorder/order?target=30')).lines;
  check('the list to share has all of them, not only the page on screen', toSend.length === lowAll);
  const urgent = data<{ sellable: number; reorderLevel: number }[]>(await owner.get('/stock/reorder?target=30&limit=300')).map((x) => x.sellable / Math.max(x.reorderLevel, 1));
  check('the emptiest shelf comes first', urgent.every((x, i) => i === 0 || (urgent[i - 1] ?? 0) <= x));

  section('9. The shop keeps working while someone scrolls');
  const scroll = async (path: string, between: () => Promise<unknown>) => {
    const got: string[] = [];
    let cur: string | null | undefined;
    let n = 0;
    do {
      const r: Res = await owner.get(`${path}${path.includes('?') ? '&' : '?'}limit=25${cur ? `&cursor=${encodeURIComponent(cur)}` : ''}`);
      got.push(...data<{ id: string }[]>(r).map((x) => x.id));
      cur = (r.json as { meta?: Meta }).meta?.nextCursor;
      if (n++ === 1) await between();
    } while (cur);
    return got;
  };
  const before = (await SaleModel.find({ ...S, customerId: cid }).select('_id').lean()).map((x) => String(x._id));
  const scrolled = await scroll(`/sales?customerId=${customer}`, () => ok('bill while scrolling', owner.post('/sales', { clientRequestId: randomUUID(), customerId: customer, items: [{ productId: product, quantity: 1, unit: 'STRIP' }], payments: [{ mode: 'CREDIT', amount: 4000 }] })));
  check('a bill made meanwhile neither repeats a row nor hides one', new Set(scrolled).size === scrolled.length && before.every((x) => scrolled.includes(x)));
  const gone = await ProductModel.findOne({ ...S, name: 'Medicine 0030' }).select('_id').lean();
  const prodBefore = (await ProductModel.find({ ...S, isActive: true, company: 'Company 7' }).select('_id').lean()).map((x) => String(x._id));
  const prods = await scroll('/products?company=Company%207', () => ProductModel.updateOne({ ...S, _id: gone?._id }, { $set: { isActive: false } }));
  check('a product put away meanwhile skips nothing', prodBefore.every((x) => prods.includes(x)) && new Set(prods).size === prods.length);

  section('10. An app opened before this release');
  const bare = async (path: string) => { const r = await owner.get(path); return { r, rows: data<unknown[]>(r) }; };
  for (const [path, most] of [['/doctors', 200], ['/stock/reorder?target=30', 300], [`/purchase-returns/candidates?supplierId=${supplier}`, 300], ['/day-close/history', 30]] as const) {
    const { r, rows } = await bare(path);
    check(`${path.split('?')[0] ?? ''} without a page size still answers as before (${String(rows.length)})`, r.status === 200 && Array.isArray(rows) && rows.length === most, code(r));
  }
  for (const [path, most] of [['/admin/support', 100], ['/admin/referrals', 200], ['/admin/blog/posts', 500]] as const) {
    const r = await root.get(path);
    const d = data<unknown>(r) as { rows?: unknown[]; posts?: unknown[] } | unknown[];
    const rows = Array.isArray(d) ? d : (d.rows ?? d.posts ?? []);
    check(`${path} too (${String(rows.length)})`, r.status === 200 && rows.length === most, code(r));
  }

  section('11. Wrong input is turned down, never a crash');
  const paths = ['/products', '/customers', '/doctors', '/suppliers', '/sales', '/purchases', '/purchase-returns', `/purchase-returns/candidates?supplierId=${supplier}`, '/stock/reorder?target=30', '/stock/movements', '/stock/adjustments', '/expenses', '/day-close/history', '/audit', '/loyalty/transactions', '/orders?status=open', `/customers/${customer}/ledger`];
  const junk = ['x', '%00', '-1', '1e9', Buffer.from('{"v":{"$gt":""},"id":"1"}').toString('base64url'), Buffer.from('{"v":"a","id":"zzz"}').toString('base64url'), Buffer.from('[]').toString('base64url'), Buffer.from('null').toString('base64url')];
  const crashed: string[] = [];
  for (const path of paths) {
    const and = path.includes('?') ? '&' : '?';
    for (const c of junk) { const r = await owner.get(`${path}${and}cursor=${c}`); if (r.status !== 400 && r.status !== 422) crashed.push(`${path} cursor ${c}: ${String(r.status)}`); }
    for (const n of ['0', '-5', '100000', 'abc', '1.5']) { const r = await owner.get(`${path}${and}limit=${n}`); if (r.status !== 422) crashed.push(`${path} limit ${n}: ${String(r.status)}`); }
  }
  check(`${String(paths.length * (junk.length + 5))} wrong pages and sizes, every one a 400 or 422`, crashed.length === 0, crashed.slice(0, 6).join('; '));
  const odd: string[] = [];
  for (const path of ['/products', '/customers', '/doctors', '/suppliers', '/sales', '/purchases', `/purchase-returns/candidates?supplierId=${supplier}`]) {
    for (const q of ['(.*', '[', '\\', '$ne', '+91 (98300)', '😀', '   ', "' or 1=1"]) { const r = await owner.get(`${path}${path.includes('?') ? '&' : '?'}q=${encodeURIComponent(q)}`); if (r.status >= 500) odd.push(`${path} ${q}`); }
  }
  check('strange letters in a search box are only letters', odd.length === 0, odd.join('; '));
  check('a half-typed symbol does not match everything', data<unknown[]>(await owner.get(`/doctors?q=${encodeURIComponent('(.*')}`)).length === 0);

  section('12. Searches and filters look at the whole list');
  check('a doctor far past page one is found', data<{ name: string }[]>(await owner.get('/doctors?q=dr.%20487&limit=5')).some((d) => d.name === 'Dr. 487'));
  const supNames = data<{ id: string; name: string }[]>(await owner.get('/suppliers/names'));
  check('the supplier filter has every supplier, A to Z', supNames.length === (await SupplierModel.countDocuments(S)) && supNames.every((x, i) => i === 0 || (supNames[i - 1]?.name.toLowerCase() ?? '') <= x.name.toLowerCase()));
  check('a supplier is found by the person to ask for', (await SupplierModel.updateOne({ ...S, name: 'Supplier 377' }, { $set: { contactPerson: 'Mrinal Da' } })).modifiedCount === 1 && data<{ name: string }[]>(await owner.get('/suppliers?q=mrinal&sort=name')).map((x) => x.name).join() === 'Supplier 377');
  const back = async (q: string) => data<{ id: string; batchNumber: string; productName: string }[]>(await owner.get(`/purchase-returns/candidates?supplierId=${supplier}&limit=50&${q}`));
  const farBatch = await BatchModel.findOne({ ...S, supplierId: supId, quantity: { $gt: 0 } }).sort({ expiryDate: -1 }).lean();
  check('a batch to send back is found by its number', (await back(`q=${farBatch?.batchNumber ?? ''}`)).some((b) => b.id === String(farBatch?._id)));
  const farName = (await ProductModel.findOne({ ...S, _id: farBatch?.productId }).select('name').lean())?.name ?? '';
  check('…and by its medicine', (await back(`q=${encodeURIComponent(farName)}`)).some((b) => b.id === String(farBatch?._id)), farName);
  const ticked = await back(`batchIds=${String(farBatch?._id)}`);
  check('…and the ones ticked in the expiry centre come by themselves', ticked.length === 1 && ticked[0]?.id === String(farBatch?._id));
  check('another shop’s batch is never among them', data<unknown[]>(await other.get(`/purchase-returns/candidates?supplierId=${supplier}&batchIds=${String(farBatch?._id)}`)).length === 0);
  const live = data<{ status: string }[]>(await owner.get(`/purchases?supplierId=${supplier}&status=active&limit=100`));
  check('purchases that stand, without the cancelled', live.length === 100 && live.every((x) => x.status === 'active'));
  const lastIn = await ProductModel.findOne({ ...S, 'stock.status': 'ok', isActive: true }).sort({ nameLower: -1 }).lean();
  const asks = await ProductModel.findOne({ ...S, 'stock.status': 'out', salt: lastIn?.salt, isActive: true }).lean();
  const salt = asks ? data<{ options: { id: string }[] }>(await owner.get(`/pos/same-salt/${String(asks._id)}`)).options : [];
  const inStock = await ProductModel.countDocuments({ ...S, isActive: true, salt: asks?.salt ?? 'none', strength: asks?.strength ?? '', 'stock.sellable': { $gt: 0 } });
  check(`same salt reads only that salt (${String(salt.length)} of ${String(inStock)} in stock)`, asks === null || inStock > 0 && salt.length === Math.min(6, inStock), asks?.name);

  section('13. Stock sent between shops, years of it');
  const side = (id: string) => ({ name: id === shop ? 'Krishna Medical' : 'Neighbour Pharmacy', city: 'Kolkata' });
  const move = (i: number, from: string, to: string, status: string) => ({ _id: new mongoose.Types.ObjectId(), fromShopId: new mongoose.Types.ObjectId(from), toShopId: new mongoose.Types.ObjectId(to), number: `TRF-${String(i)}`, kind: 'challan', status, lines: [], value: 100, tax: 0, total: 100, from: side(from), to: side(to), note: '', sentByName: 'Rohit', sentAt: ago(i - (i % 7)), createdAt: ago(i), updatedAt: ago(i) });
  await StockTransferModel.collection.insertMany([...range(130).map((i) => move(i, other.shopId ?? '', shop, i % 9 ? 'received' : 'cancelled')), ...range(3).map((i) => move(500 + i, other.shopId ?? '', shop, 'sent')), ...range(95).map((i) => move(1000 + i, shop, other.shopId ?? '', 'received'))]);
  interface Moves { incoming: { id: string; status: string }[]; outgoing: { id: string }[]; more: { in: string | null; out: string | null } }
  const trf = data<Moves>(await owner.get('/transfers'));
  check('everything still on its way is there, however old', trf.incoming.filter((x) => x.status === 'sent').length === 3);
  for (const [way, want, start] of [['in', 130, trf.incoming.filter((x) => x.status !== 'sent')], ['out', 95, trf.outgoing]] as const) {
    const seen = start.map((x) => x.id);
    for (let cur = trf.more[way]; cur; ) {
      const r: Res = await owner.get(`/transfers/past?way=${way}&cursor=${encodeURIComponent(cur)}`);
      seen.push(...data<{ id: string }[]>(r).map((x) => x.id));
      cur = (r.json as { meta?: Meta }).meta?.nextCursor ?? null;
    }
    check(`…and all ${String(want)} past ones (${way}) by asking for older`, seen.length === want && new Set(seen).size === want, String(seen.length));
  }

  section('14. Admin filters count as the plan rules do');
  const now = new Date();
  const subs = await SubscriptionModel.find({}).setOptions({ crossTenant: true }).select('shopId status planCode endDate').lean();
  for (const st of SUBSCRIPTION_STATUSES) {
    const want = subs.filter((x) => statusAt(x, now) === st).map((x) => String(x.shopId)).sort();
    const got: string[] = [];
    let cur: string | null | undefined;
    do {
      const r: Res = await root.get(`/admin/shops?status=${st}&limit=100${cur ? `&cursor=${encodeURIComponent(cur)}` : ''}`);
      got.push(...data<{ id: string }[]>(r).map((x) => x.id));
      cur = (r.json as { meta?: Meta }).meta?.nextCursor;
    } while (cur);
    check(`${st}: ${String(want.length)} shops`, want.length > 0 && got.sort().join() === want.join(), `${String(got.length)} shown`);
  }
  const view = data<{ byStatus: Record<string, number>; endingSoon: number; ending: { endDate: string }[] }>(await root.get('/admin/overview'));
  const real = subs.filter((x) => x.planCode !== 'demo');
  check('the overview counts the same, the demo shop left out', SUBSCRIPTION_STATUSES.every((st) => view.byStatus[st] === real.filter((x) => statusAt(x, now) === st).length), JSON.stringify(view.byStatus));
  const soon = real.filter((x) => ['trial', 'active'].includes(statusAt(x, now)) && x.endDate.getTime() - now.getTime() < 7 * DAY);
  check(`…and ${String(soon.length)} plans ending within a week, the first eight by day`, view.endingSoon === soon.length && soon.length > 0 && view.ending.length === Math.min(8, soon.length) && view.ending.every((e, i) => i === 0 || (view.ending[i - 1]?.endDate ?? '') <= e.endDate));
  interface Blog { posts: { slug: string; status: string; scheduled: boolean; featured: boolean; lang: string; title: string }[]; counts: Record<string, number>; categories: unknown[] }
  const blog = async (q: string) => data<Blog>(await root.get(`/admin/blog/posts?limit=500&${q}`));
  const b0 = await blog('');
  check('blog counts: live + scheduled + draft = all', (b0.counts.live ?? 0) + (b0.counts.scheduled ?? 0) + (b0.counts.draft ?? 0) === b0.counts.all && b0.counts.all === 700, JSON.stringify(b0.counts));
  for (const [st, ok1] of [['live', (x: Blog['posts'][0]) => x.status === 'published' && !x.scheduled], ['scheduled', (x: Blog['posts'][0]) => x.scheduled], ['draft', (x: Blog['posts'][0]) => x.status === 'draft'], ['featured', (x: Blog['posts'][0]) => x.featured]] as const) {
    const d = await blog(`state=${st}`);
    check(`…${st}: ${String(b0.counts[st])} posts, all of them so`, d.posts.length === Math.min(500, b0.counts[st] ?? -1) && d.posts.length > 0 && d.posts.every(ok1));
  }
  check('…one language and a word in the title together', (await blog('lang=hi&q=stock%2069')).posts.every((x) => x.lang === 'hi' && x.title.includes('69')) && (await blog('lang=hi&q=stock%2069')).posts.length > 0);
  const asked = await blog('slugs=post-3,post-699,not-there');
  check('an import asks only for the posts it brings', asked.posts.map((x) => x.slug).sort().join() === 'post-3,post-699');
  section('Indexes a longer one replaced');
  const names = async (m: { collection: { indexes: () => Promise<{ name?: string }[]> } }) => (await m.collection.indexes()).map((x) => x.name ?? '');
  await ProductModel.collection.createIndex({ shopId: 1, createdAt: -1 }, {}, {});
  await BatchModel.collection.createIndex({ shopId: 1, expiryDate: 1, status: 1 }, {}, {});
  const { dropOldIndexes } = await import('../src/config/old-indexes.js');
  const went = await dropOldIndexes();
  const [pi, bi] = [await names(ProductModel), await names(BatchModel)];
  check('the old ones go, the new ones stay', went === 2 && !pi.includes('shopId_1_createdAt_-1') && pi.includes('shopId_1_createdAt_-1__id_-1') && !bi.includes('shopId_1_expiryDate_1_status_1') && bi.includes('shopId_1_expiryDate_1__id_1'), `${String(went)} ${pi.join()} ${bi.join()}`);
  check('a second worker finds nothing to do', (await dropOldIndexes()) === 0);
  const sales = mongoose.connection.collection('sales');
  const byDay = (await sales.indexes()).find((x) => x.name === 'shopId_1_billDate_-1_status_1');
  const { listCounts } = await import('../src/modules/activity/work.service.js');
  const withIt = await listCounts([sid]);
  await sales.dropIndex('shopId_1_billDate_-1_status_1');
  const without = await listCounts([sid]);
  check('while the bills index is still building, the admin list works the same', Boolean(byDay) && JSON.stringify([...withIt]) === JSON.stringify([...without]) && (withIt.get(String(sid))?.bills7 ?? 0) > 0, JSON.stringify([...withIt]));

  await h.close();
  finish();
}

main().catch(crash);
