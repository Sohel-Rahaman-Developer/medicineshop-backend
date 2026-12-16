// v1.76.0 checks: one request makes about the same number of database calls for 3 items as for 30 — never one per item.
import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import type { Units } from '../src/utils/units';
import { check, crash, finish, section, startHarness, type Client, type Res } from './lib/harness';

// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- test helper: the caller names the shape
const data = <T>(r: Res) => r.json.data as T;
const code = (r: Res) => `${String(r.status)} ${r.json.error?.code ?? ''} ${r.json.error?.message ?? ''}`;
const units = { type: 'COUNT', base: 'TABLET', sale: 'STRIP', salePack: 10, purchase: 'BOX', purchasePack: 10, allowLooseSale: true };
const FEW = 3;
const MANY = 30;
/** What a longer list may add: a retry or a paged read, never a call an item. */
const SLACK = 3;

const shopBody = (name: string, gstin?: string) => ({
  owner: { name: 'Rohit Agarwal', phone: '98300 41122' },
  shop: { name, address: { line1: '14B Park Street', city: 'Kolkata', state: 'West Bengal', pincode: '700016' }, phone: '033 2229 4410', drugLicenseNumber: 'WB/KOL/RLF20B/2021/0418', drugLicenseExpiry: '2031-03', pricingMode: 'MRP_INCLUSIVE', ...(gstin ? { gstin } : {}) },
  termsVersion: '2026-11',
  agree: true,
});
const today = () => new Date(Date.now() + 5.5 * 3_600_000).toISOString().slice(0, 10);
const range = (n: number) => Array.from({ length: n }, (_, i) => i);

async function main() {
  const h = await startHarness();
  const { BatchModel } = await import('../src/modules/stock/batch.model.js');
  const { MovementModel } = await import('../src/modules/stock/movement.model.js');
  const { ProductModel } = await import('../src/modules/products/product.model.js');
  const { ShopModel } = await import('../src/modules/shops/shop.model.js');
  const { rollup } = await import('../src/modules/stock/stock.domain.js');
  const { salePack } = await import('../src/utils/units.js');
  const { versionOf } = await import('../src/core/version.js');

  let calls = 0;
  let seen: string[] = [];
  mongoose.set('debug', (coll: string, method: string) => {
    if (method === 'createIndex') return;
    calls++;
    seen.push(`${coll}.${method}`);
  });
  const count = async (work: () => Promise<Res>) => {
    // Writes left running by the last request (activity, speed totals) must not count here.
    await new Promise((r) => setTimeout(r, 150));
    calls = 0;
    seen = [];
    const res = await work();
    return { res, n: calls, seen };
  };
  const most = (names: string[]) => [...names.reduce((m, x) => m.set(x, (m.get(x) ?? 0) + 1), new Map<string, number>())].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k, v]) => `${k} ×${String(v)}`).join(', ');
  const flat = async (label: string, work: (n: number) => Promise<Res>) => {
    const few = await count(() => work(FEW));
    const many = await count(() => work(MANY));
    const ok = few.res.status < 300 && many.res.status < 300;
    check(`${label}: ${String(few.n)} calls for ${String(FEW)}, ${String(many.n)} for ${String(MANY)}`, ok && many.n <= few.n + SLACK, ok ? most(many.seen) : `${code(few.res)} | ${code(many.res)}`);
    return { few: few.res, many: many.res };
  };

  const owner = await h.signIn('rohit@calls1.test');
  const shop = data<{ id: string }>(await owner.post('/shops', shopBody('Krishna Medical', '19ABCDE1234F1Z5'))).id;
  owner.shopId = shop;
  const tablet = data<{ id: string; name: string }[]>(await owner.get('/categories')).find((c) => c.name === 'Tablet')?.id ?? '';
  const supplier = data<{ id: string }>(await owner.post('/suppliers', { name: 'Sharma Distributors', contactPerson: '', phone: '98311 22334', email: '', gstin: '', drugLicense: '', creditDays: 30, address: '' })).id;

  const row = (name: string, i: number, over: Record<string, unknown> = {}) => ({ name, salt: `Salt ${name}`, strength: '10 mg', saleUnit: 'STRIP', baseUnit: 'TABLET', pack: '10', category: 'Tablet', gst: '12', batch: `B${String(i)}`, expiry: '08/29', quantity: '50', mrp: '40', rate: '30', rack: `R-${String(i)}`, ...over });
  const importing = (rows: unknown[]) => owner.post('/products/import', { clientRequestId: randomUUID(), dryRun: false, rows });

  section('1. Excel import');
  await flat('new products with stock', (n) => importing(range(n).map((i) => row(`New${String(n)} Tab ${String(i)}`, i))));
  await flat('the same products again, another sell price, stock into the same batch', (n) => importing(range(n).map((i) => row(`New${String(n)} Tab ${String(i)}`, i, { sellPrice: '38' }))));
  const merged = await BatchModel.find({ shopId: shop, batchNumber: 'B7' }).lean();
  check('…batch B7: 50 + 50 strips, one batch, not two', merged.length === 1 && merged[0]?.quantity === 1000 && merged[0].initialQuantity === 1000, JSON.stringify(merged.map((b) => b.quantity)));

  const pick = async (n: number) => (await ProductModel.find({ shopId: shop, name: /^New30 Tab/ }).sort({ createdAt: 1, _id: 1 }).limit(n).lean()).map((p) => String(p._id));
  const ids = await pick(MANY);
  const batchOf = async (n: number) => (await BatchModel.find({ shopId: shop, productId: { $in: ids.slice(0, n) }, status: 'active', quantity: { $gt: 0 } }).lean()).filter((b, i, a) => a.findIndex((x) => x.productId.equals(b.productId)) === i);

  section('2. A bill');
  const sell = (n: number) => owner.post('/sales', { clientRequestId: randomUUID(), items: ids.slice(0, n).map((productId) => ({ productId, quantity: 2, unit: 'STRIP' })), payments: [{ mode: 'CASH', amount: n * 7600 }] });
  const sales = await flat('saved', sell);
  const bills = new Map([[FEW, data<{ id: string }>(sales.few).id], [MANY, data<{ id: string }>(sales.many).id]]);
  await flat('some of it brought back', (n) => owner.post('/sale-returns', { clientRequestId: randomUUID(), saleId: bills.get(n), refundMode: 'CASH', items: range(n).map((line) => ({ line, quantity: 10, reason: 'Doctor changed it' })) }));
  const next = await Promise.all([sell(FEW), sell(MANY)]);
  const open = new Map([[FEW, data<{ id: string }>(next[0]).id], [MANY, data<{ id: string }>(next[1]).id]]);
  await flat('cancelled', (n) => owner.post(`/sales/${open.get(n) ?? ''}/cancel`, { reason: 'Customer changed mind' }));

  section('3. A purchase');
  let inv = 0;
  const buy = (n: number, mark: string) => owner.post('/purchases', {
    clientRequestId: randomUUID(), supplierId: supplier, invoiceNumber: `INV-${String(++inv)}`, invoiceDate: today(),
    lines: ids.slice(0, n).map((productId, i) => ({ productId, batchNumber: `${mark}${String(n)}${String(i)}`, expiry: '2029-06', quantity: 5, freeQuantity: 0, unit: 'STRIP', rate: 3000, discountPercent: 0, mrp: 4100, sellPrice: 3900 + inv, gstRate: 12, rack: `P-${String(i)}` })),
  });
  const buys = await flat('saved, with new sell prices and racks', (n) => buy(n, 'PA'));
  const bought = new Map([[FEW, data<{ id: string }>(buys.few).id], [MANY, data<{ id: string }>(buys.many).id]]);
  await flat('what the entry screen asks for its lines', (n) => owner.get(`/purchases/line-infos?ids=${ids.slice(0, n).join(',')}`));
  await flat('cancelled', (n) => owner.post(`/purchases/${bought.get(n) ?? ''}/cancel`, { reason: 'Wrong supplier' }));
  await buy(FEW, 'PB');
  await buy(MANY, 'PB');
  await flat('returned to the supplier', async (n) => {
    const from = await BatchModel.find({ shopId: shop, batchNumber: n === FEW ? /^PB3\d$/ : /^PB30/, quantity: { $gt: 0 } }).limit(n).lean();
    return owner.post('/purchase-returns', { clientRequestId: randomUUID(), supplierId: supplier, reason: 'DAMAGED', lines: from.map((b) => ({ batchId: String(b._id), quantity: b.quantity })) });
  });

  section('4. A supplier bill file');
  const line = (name: string, i: number) => ({ name, pack: '10', batchNumber: `F${String(i)}`, expiry: '2029-06', mrp: 4100, rate: 3000, quantity: 5 });
  const pv = await flat('preview of known and unknown names', (n) => owner.post('/purchases/import/preview', { supplierId: supplier, lines: range(n).map((i) => line(i % 3 ? `New${String(MANY)} Tab ${String(i)}` : `Unknown ${String(i)}`, i)) }));
  const found = data<{ lines: { status: string; product: { name: string } | null }[] }>(pv.many).lines;
  check('…each line finds its own product', found.every((l, i) => (i % 3 ? l.product?.name === `New${String(MANY)} Tab ${String(i)}` : l.product === null)), JSON.stringify(found.slice(0, 4)));
  const fresh = (name: string) => ({ name, company: 'Generic', salt: '', strength: '', categoryId: tablet, scheduleType: 'OTC', storageType: 'NORMAL', hsnCode: '30049099', gstRate: 12, barcode: '', units, packSize: '', noExpiry: false, defaultRack: '', reorderLevel: 0, reorderQuantity: 0 });
  await flat('saved, every line a new product', (n) => owner.post('/purchases/import', {
    clientRequestId: randomUUID(), supplierId: supplier, invoiceNumber: `BF-${String(n)}`, invoiceDate: today(),
    lines: range(n).map((i) => ({ newProduct: fresh(`Bill${String(n)} Med ${String(i)}`), batchNumber: `N${String(i)}`, expiry: '2029-06', quantity: 5, freeQuantity: 0, unit: 'STRIP', rate: 3000, discountPercent: 0, mrp: 4100, gstRate: 12, rack: '', billName: `BILL MED ${String(i)}`, billPack: '10' })),
  }));

  section('5. Stock');
  await flat('damage in many batches', async (n) => owner.post('/stock/adjustments', { clientRequestId: randomUUID(), type: 'DAMAGE', reason: 'Water leak', lines: (await batchOf(n)).map((b) => ({ batchId: String(b._id), quantity: 1 })) }));
  await owner.post('/racks', { code: 'Z-1', name: 'New shelf', storageType: 'NORMAL' });
  await flat('many batches to another rack', async (n) => {
    if (n === MANY) await BatchModel.updateMany({ shopId: shop, rack: 'Z-1' }, { $set: { rack: 'A-1' } });
    return owner.post('/stock/adjustments', { clientRequestId: randomUUID(), type: 'TRANSFER', reason: 'New shelf', lines: (await batchOf(n)).map((b) => ({ batchId: String(b._id), rackTo: 'Z-1' })) });
  });
  await importing(range(FEW + MANY).map((i) => row(`Grid Tab ${String(i)}`, i)));
  await flat('quick edit grid: products and their opening batches', async (n) => {
    const ps = await ProductModel.find({ shopId: shop, name: /^Grid Tab/ }).sort({ _id: 1 }).skip(n === FEW ? 0 : FEW).limit(n);
    const bs = await BatchModel.find({ shopId: shop, productId: { $in: ps.map((p) => p._id) } }).lean();
    return owner.put('/products/grid', {
      products: ps.map((p) => ({ id: String(p._id), version: versionOf(p), company: 'Torrent', defaultRack: 'G-1', sellPrice: 3700 })),
      batches: bs.map((b, i) => ({ id: String(b._id), batchNumber: `GX${String(n)}${String(i)}`, quantity: 300, mrp: 4400 })),
    });
  });
  await flat('own barcodes for products without one', async (n) => owner.post('/labels/barcodes', { productIds: (await ProductModel.find({ shopId: shop, name: /^Bill30 Med/, barcode: { $in: [null, ''] } }).limit(n).lean()).map((p) => String(p._id)) }));

  section('6. Stock to another shop of the owner');
  const b2 = await owner.post('/branches', { name: 'Krishna Salt Lake', address: { line1: 'Main Road', city: 'Salt Lake', state: 'West Bengal', pincode: '700064' }, phone: '033 2321 5566', drugLicenseNumber: 'WB/KOL/RLF20B/2021/0777', drugLicenseExpiry: '2031-03', billPrefix: 'SLT', gst: 'main' });
  const to = data<{ id: string }>(b2).id;
  check('a branch opened', b2.status === 201, code(b2));
  const there: Client = await h.signIn('rohit@calls1.test');
  there.shopId = to;
  const sent = new Map<number, string>();
  await flat('sent', async (n) => {
    const from = n === FEW ? await BatchModel.find({ shopId: shop, batchNumber: /^GX3/ }).limit(n).lean() : await batchOf(n);
    const r = await owner.post('/transfers', { clientRequestId: randomUUID(), toShopId: to, lines: from.map((b) => ({ batchId: String(b._id), quantity: 10 })) });
    sent.set(n, data<{ id: string } | undefined>(r)?.id ?? '');
    return r;
  });
  await flat('received, none of them in the branch yet', (n) => there.post(`/transfers/${sent.get(n) ?? ''}/receive`));
  const back = new Map<number, string>();
  for (const n of [FEW, MANY]) back.set(n, data<{ id: string }>(await owner.post('/transfers', { clientRequestId: randomUUID(), toShopId: to, lines: (await batchOf(n)).map((b) => ({ batchId: String(b._id), quantity: 10 })) })).id);
  await flat('taken back', (n) => owner.post(`/transfers/${back.get(n) ?? ''}/cancel`, { reason: 'Not needed' }));

  section('7. Screens and the minute job');
  await flat('same salt in stock, for every medicine out of stock', (n) => owner.get(`/pos/same-salt?ids=${ids.slice(0, n).join(',')}`));
  const plan = await count(() => owner.get('/subscription'));
  check(`the plans page reads the shop's prices once (${String(plan.n)} calls)`, plan.res.status === 200 && plan.seen.filter((x) => x.startsWith('shopterms')).length <= 1, most(plan.seen));
  const { refreshUsage } = await import('../src/modules/activity/work.service.js');
  const one = await ShopModel.findById(shop).lean();
  await ShopModel.collection.insertMany(range(20).map((i) => ({ ...one, _id: new mongoose.Types.ObjectId(), name: `Shop ${String(i)}`, publicCode: `calls${String(i)}`, referralCode: `CALLS${String(i)}`, usageAt: undefined })), { ignoreUndefined: true });
  await ShopModel.updateMany({}, { $unset: { usageAt: 1 } });
  calls = 0;
  const done = await refreshUsage();
  check(`“is it used” for ${String(done)} shops in ${String(calls)} calls`, done >= 22 && calls <= 3);
  const used = await ShopModel.findById(shop).select('lastBillAt lastProductAt').lean<{ lastBillAt?: Date | null; lastProductAt?: Date | null }>();
  check('…with the right newest bill and product', Boolean(used?.lastBillAt && used.lastProductAt));

  const { ReferralModel } = await import('../src/modules/referral/referral.model.js');
  const { settleUse } = await import('../src/modules/referral/referral.service.js');
  const others = await ShopModel.find({ name: /^Shop \d+$/ }).select('_id').lean();
  await ShopModel.updateMany({ _id: { $in: others.map((o) => o._id) } }, { $set: { lastBillAt: new Date() } }, { timestamps: false });
  await ReferralModel.insertMany(others.map((o) => ({ referrerShopId: shop, refereeShopId: o._id, source: 'signup', code: 'CALLS', rule: 'use', newShopPct: 10, newShopUntil: new Date(), rewardMonths: 2, needDays: 20, needProducts: 50, setBy: 'Test' })));
  calls = 0;
  const earned = await settleUse();
  check(`who has earned the referral months, for ${String(others.length)} waiting shops, in ${String(calls)} calls`, others.length === 20 && earned === 0 && calls === 3);
  const refer = await count(() => owner.get('/referral'));
  check(`the Refer a shop card with ${String(others.length)} shops (${String(refer.n)} calls)`, refer.res.status === 200 && refer.seen.filter((x) => /^(products|sales)\./.test(x)).length === 2, most(refer.seen));

  section('8. Two counters at once, and one batch on many rows');
  await importing([0, 1].map((i) => row(`Race Tab ${String(i)}`, i, { quantity: '4' })));
  await importing([0, 1].map((i) => row(`Busy Tab ${String(i)}`, i, { quantity: '40' })));
  const named = async (name: RegExp) => (await ProductModel.find({ shopId: shop, name }).sort({ name: 1 }).lean()).map((p) => String(p._id));
  const sellAll = (list: string[], quantity: number) => owner.post('/sales', { clientRequestId: randomUUID(), items: list.map((productId) => ({ productId, quantity, unit: 'STRIP' })), payments: [{ mode: 'CASH', amount: list.length * quantity * 4000 }] });
  const raceIds = await named(/^Race Tab/);
  const race = await Promise.all([sellAll(raceIds, 4), sellAll([...raceIds].reverse(), 4), sellAll(raceIds, 4)]);
  check('three two-medicine bills for the same last 4 strips → one 201, two 409', race.filter((r) => r.status === 201).length === 1 && race.filter((r) => r.status === 409).length === 2, race.map(code).join(' | '));
  const left = await BatchModel.find({ shopId: shop, productId: { $in: raceIds } }).lean();
  check('…both batches at 0, never below', left.length === 2 && left.every((b) => b.quantity === 0), left.map((b) => b.quantity).join());
  const busyIds = await named(/^Busy Tab/);
  const busy = await Promise.all(range(5).map((i) => sellAll(i % 2 ? [...busyIds].reverse() : busyIds, 2)));
  const after = await BatchModel.find({ shopId: shop, productId: { $in: busyIds } }).lean();
  check('five bills at once with stock for all → all saved, 30 strips left of each', busy.every((r) => r.status === 201) && after.every((b) => b.quantity === 300), `${busy.map(code).join(' | ')} · ${after.map((b) => b.quantity).join()}`);
  const dup = (over: Record<string, unknown>) => row('Twice Tab', 0, { batch: 'DUP', quantity: '10', ...over });
  const twice = await importing([dup({}), dup({ rate: '20' }), dup({ mrp: '45' }), dup({ mrp: '50' }), dup({ batch: 'DUP-A', mrp: '45' })]);
  const lots = await BatchModel.find({ shopId: shop, batchNumberUpper: /^DUP/ }).sort({ batchNumber: 1 }).lean();
  check('one file, batch DUP on four rows: same MRP adds up at the average cost, other MRPs become -A and -B', twice.status === 200 && lots.map((b) => `${b.batchNumber}:${String(b.quantity)}:${String(b.costPerBaseUnit)}:${String(b.mrp)}`).join(' ') === 'DUP:200:250:4000 DUP-A:200:300:4500 DUP-B:100:300:5000', `${code(twice)} ${lots.map((b) => `${b.batchNumber}:${String(b.quantity)}:${String(b.costPerBaseUnit)}:${String(b.mrp)}`).join(' ')}`);
  const steps = await MovementModel.find({ shopId: shop, batchId: lots[0]?._id }).sort({ _id: 1 }).lean();
  check('…its ledger: 0 → 100 → 200, each at the cost of that moment', steps.map((m) => `${String(m.balanceBefore)}>${String(m.balanceAfter)}@${String(m.costPerBaseUnit)}`).join(' ') === '0>100@300 100>200@250', steps.map((m) => `${String(m.balanceBefore)}>${String(m.balanceAfter)}@${String(m.costPerBaseUnit)}`).join(' '));
  const clash = await importing([row('Fresh One', 1), row('Fresh Two', 2, { barcode: '8901111111111' }), row('Fresh Three', 3, { barcode: '8901111111111' })]);
  check('two new products with one barcode → 422, nothing saved', clash.status === 422 && (await ProductModel.countDocuments({ shopId: shop, name: /^Fresh/ })) === 0, code(clash));

  section('9. The books still add up');
  for (const sid of [shop, to]) {
    const batches = await BatchModel.find({ shopId: sid }).lean();
    const moves = await MovementModel.aggregate<{ _id: mongoose.Types.ObjectId; q: number }>([{ $match: { shopId: new mongoose.Types.ObjectId(sid) } }, { $group: { _id: '$batchId', q: { $sum: '$quantity' } } }]);
    const sum = new Map(moves.map((m) => [String(m._id), m.q]));
    const off = batches.filter((b) => (sum.get(String(b._id)) ?? 0) !== b.quantity);
    check(`movements sum = quantity on all ${String(batches.length)} batches`, batches.length > 0 && !off.length, off.slice(0, 3).map((b) => b.batchNumber).join());
    const products = await ProductModel.find({ shopId: sid }).lean();
    const wrong = products.filter((p) => {
      const r = rollup(batches.filter((b) => b.productId.equals(p._id) && b.status !== 'returned'), { reorderLevel: p.reorderLevel, salePack: salePack(p.units as Units) }, new Date());
      return r.onHand !== p.stock.onHand || r.sellable !== p.stock.sellable || r.value !== p.stock.value;
    });
    check(`every product's stock total is right (${String(products.length)})`, products.length > 0 && !wrong.length, wrong.slice(0, 3).map((p) => p.name).join());
  }

  await h.close();
}

main().then(finish).catch(crash);
