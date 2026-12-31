// B2 product + stock checks: PLAN §9 worked example, merge rule, ledger = stock, adjustments, isolation, photo, import.
import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { check, crash, finish, section, startHarness, unzip, type Client, type Res } from './lib/harness';

// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- test helper: the caller names the shape
const data = <T>(r: Res) => r.json.data as T;
const code = (r: Res) => `${r.status} ${r.json.error?.code ?? ''} ${r.json.error?.message ?? ''}`;
const meta = (r: Res) => (r.json as { meta?: { nextCursor: string | null; hasMore: boolean } }).meta;

const shopBody = (name: string) => ({
  owner: { name: 'Rohit Agarwal', phone: '98300 41122' },
  shop: {
    name,
    address: { line1: '14B Park Street', city: 'Kolkata', state: 'West Bengal', pincode: '700016' },
    phone: '033 2229 4410',
    drugLicenseNumber: 'WB/KOL/RLF20B/2021/0418',
    drugLicenseExpiry: '2031-03',
    pricingMode: 'MRP_INCLUSIVE',
  },
  termsVersion: '2026-11',
  agree: true,
});

interface Category { id: string; name: string; isSystem: boolean; products: number }
interface Stock { sellable: number; expired: number; blocked: number; onHand: number; status: string; value?: number; mrpValue: number; nextExpiry: string | null }
interface Product { id: string; name: string; version: number; stock: Stock; photo: string | null; units: { salePack: number }; defaultRack: string }
interface Batch { id: string; batchNumber: string; quantity: number; bucket: string; sellsNext: boolean; mrp: number; rack: string; costPerBaseUnit?: number; purchaseRate?: number }

const units = { type: 'COUNT', base: 'TABLET', sale: 'STRIP', salePack: 15, purchase: 'BOX', purchasePack: 10, allowLooseSale: true };

async function main() {
  const h = await startHarness();
  const { MovementModel } = await import('../src/modules/stock/movement.model.js');
  const { BatchModel } = await import('../src/modules/stock/batch.model.js');
  const { ProductModel } = await import('../src/modules/products/product.model.js');
  const { monthEndIST } = await import('../src/utils/date.js');

  const owner = await h.signIn('rohit@stock1.test');
  const shop1 = data<{ id: string }>(await owner.post('/shops', shopBody('Shri Ram Medical Store'))).id;
  owner.shopId = shop1;

  section('1. Categories');
  const cats = data<Category[]>(await owner.get('/categories'));
  check('16 built-in categories on a new shop (medicines and everyday items, D59)', cats.length === 16 && cats.every((c) => c.isSystem));
  const tablet = cats.find((c) => c.name === 'Tablet')?.id ?? '';
  const ask = await owner.post('/categories', { name: 'Eye drops' });
  check('a new category is asked for: “Eye drops” → 202 pending', ask.status === 202 && data<{ status: string }>(ask).status === 'pending', code(ask));
  check('…not in the list until MedBox24 approves it', !data<Category[]>(await owner.get('/categories')).some((c) => c.name === 'Eye drops'));
  const clash = await owner.post('/categories', { name: ' TABLETS ' });
  check('“TABLETS” clashes with “Tablet” → 409', clash.status === 409 && clash.json.error?.message?.includes('Tablet') === true, code(clash));
  // A shop's own category from before v1.22.11 stays its own.
  const { CategoryModel } = await import('../src/modules/categories/category.model.js');
  const { Types: T } = await import('mongoose');
  const eye = await CategoryModel.create({ shopId: new T.ObjectId(shop1), name: 'Old eye drops', key: 'oldeyedrop', isSystem: false });
  check('built-in category can’t be removed → 403', (await owner.del(`/categories/${tablet}`)).status === 403);

  const product = (over: Record<string, unknown> = {}) => ({
    name: 'Dolo 650 Tablet', company: 'Micro Labs', salt: 'Paracetamol', strength: '650 mg', categoryId: tablet, scheduleType: 'OTC', storageType: 'NORMAL',
    hsnCode: '30049099', gstRate: 12, barcode: '8901234567890', units, packSize: '', defaultRack: 'a-2-1', reorderLevel: 300, reorderQuantity: 450, ...over,
  });

  section('2. Product master + units');
  const bad = await owner.post('/products', product({ units: { ...units, sale: 'TABLET' } }));
  check('sale = base with pack 15 → 422', bad.status === 422, code(bad));
  check('GST 7% → 422', (await owner.post('/products', product({ gstRate: 7 }))).status === 422);
  check('unknown field → 422', (await owner.post('/products', product({ shopId: shop1 }))).status === 422);
  check('VOLUME type with TABLET → 422', (await owner.post('/products', product({ units: { ...units, type: 'VOLUME' } }))).status === 422);
  const made = await owner.post('/products', product());
  check('Dolo created → 201', made.status === 201, code(made));
  const dolo = data<{ id: string }>(made).id;
  const dup = await owner.post('/products', product({ name: 'DOLO 650 tablet', barcode: '' }));
  check('same name, other case → 422 on name', dup.status === 422 && JSON.stringify(dup.json).includes('body.name'), code(dup));
  const spaced = await owner.post('/products', product({ name: '  Dolo   650  Tablet ', barcode: '' }));
  check('same name with extra spaces → 422 on name (no second Dolo)', spaced.status === 422 && JSON.stringify(spaced.json).includes('body.name'), code(spaced));
  const dupCode = await owner.post('/products', product({ name: 'Crocin 650' }));
  check('same barcode → 422 on barcode', dupCode.status === 422 && JSON.stringify(dupCode.json).includes('body.barcode'), code(dupCode));
  const racks = data<{ code: string; storageType: string }[]>(await owner.get('/racks'));
  check('default rack upper-cased and added to the rack master', racks.some((r) => r.code === 'A-2-1'));
  const p0 = data<Product>(await owner.get(`/products/${dolo}`));
  check('new product: out of stock, no photo', p0.stock.status === 'out' && p0.photo === null && p0.units.salePack === 15);

  section('3. Photo (SECURITY §6 B2)');
  const jpegWithGps = await sharp({ create: { width: 320, height: 240, channels: 3, background: '#d33' } })
    .jpeg()
    .withExif({ IFD0: { Copyright: 'secret-gps-28.61N' } })
    .toBuffer();
  const asUrl = (type: string, b: Buffer) => `data:${type};base64,${b.toString('base64')}`;
  const v0 = p0.version;
  const withPhoto = await owner.put(`/products/${dolo}`, { ...product(), photo: asUrl('image/jpeg', jpegWithGps), version: v0 });
  check('JPEG photo accepted', withPhoto.status === 200, code(withPhoto));
  const stored = await ProductModel.findOne({ shopId: shop1, _id: dolo }).lean();
  const buf = Buffer.from((stored?.photo?.data as unknown as { buffer: Uint8Array }).buffer);
  const pm = await sharp(buf).metadata();
  check('stored as 96 × 96 WebP', pm.format === 'webp' && pm.width === 96 && pm.height === 96, `${pm.format} ${String(pm.width)}`);
  check('at most 3 KB', buf.length <= 3072, String(buf.length));
  check('EXIF / GPS text stripped', !buf.includes('secret-gps') && !pm.exif);
  const p1 = data<Product>(await owner.get(`/products/${dolo}`));
  check('API returns it as a WebP data URL', p1.photo?.startsWith('data:image/webp;base64,') === true);
  const liar = await owner.put(`/products/${dolo}`, { ...product(), photo: asUrl('image/png', jpegWithGps), version: p1.version });
  check('PNG label on JPEG bytes → 422', liar.status === 422, code(liar));
  check('not an image → 422', (await owner.put(`/products/${dolo}`, { ...product(), photo: asUrl('image/png', Buffer.from('<svg onload=alert(1)>')), version: p1.version })).status === 422);
  check('SVG type → 422', (await owner.put(`/products/${dolo}`, { ...product(), photo: asUrl('image/svg+xml', Buffer.from('<svg/>')), version: p1.version })).status === 422);
  const huge = await sharp({ create: { width: 3000, height: 3000, channels: 3, background: '#fff' } }).png({ compressionLevel: 9 }).toBuffer();
  check('3000 × 3000 pixels → 422 (decompression bomb guard)', (await owner.put(`/products/${dolo}`, { ...product(), photo: asUrl('image/png', huge), version: p1.version })).status === 422, String(huge.length));
  check('over 90 KB body → 422', (await owner.put(`/products/${dolo}`, { ...product(), photo: `data:image/png;base64,${'A'.repeat(95_000)}`, version: p1.version })).status === 422);
  check('a rejected photo leaves the product as it was', data<Product>(await owner.get(`/products/${dolo}`)).version === p1.version);

  section('4. Opening stock — PLAN §9 worked example');
  const opening = (over: Record<string, unknown>) => ({ clientRequestId: randomUUID(), productId: dolo, batchNumber: 'DL2401', expiry: '2028-12', quantity: 330, mrp: 3000, purchaseRate: 1909, rack: '', ...over });
  const o1 = await owner.post('/stock/opening', opening({}));
  check('DL2401: 22 STRIP at ₹30 → 201 new', o1.status === 201 && data<{ how: string }>(o1).how === 'new', code(o1));
  const o2body = opening({ batchNumber: 'DL2409', expiry: '2029-08', quantity: 450, mrp: 3350, purchaseRate: 2340 });
  const o2 = await owner.post('/stock/opening', o2body);
  check('DL2409: 30 STRIP at ₹33.50 → 201 new', o2.status === 201, code(o2));
  const o2again = await owner.post('/stock/opening', o2body);
  check('same clientRequestId again → 200 with the same batch', o2again.status === 200 && data<{ batchId: string }>(o2again).batchId === data<{ batchId: string }>(o2).batchId, code(o2again));
  const p2 = data<Product>(await owner.get(`/products/${dolo}`));
  check('total 780 TABLET = 52 STRIP', p2.stock.sellable === 780 && p2.stock.sellable / 15 === 52, String(p2.stock.sellable));
  check('MRP value ₹660 + ₹1,005', p2.stock.mrpValue === 66000 + 100500, String(p2.stock.mrpValue));
  check('status ok (780 > 300 reorder level)', p2.stock.status === 'ok');
  let batches = data<Batch[]>(await owner.get(`/products/${dolo}/batches`));
  check('FEFO: DL2401 first and marked “sells next”', batches[0]?.batchNumber === 'DL2401' && batches[0].sellsNext && batches[1]?.sellsNext === false);
  check('landing cost per tablet = ₹19.09 / 15 rounded', batches[0]?.costPerBaseUnit === 127, String(batches[0]?.costPerBaseUnit));
  check('batch took the product’s default rack', batches[0]?.rack === 'A-2-1');

  const merge = await owner.post('/stock/opening', opening({ batchNumber: 'dl2409', expiry: '2029-08', quantity: 15, mrp: 3350, purchaseRate: 2340 }));
  check('same batch + expiry + MRP (any case) → merged into DL2409', merge.status === 201 && data<{ how: string; batchNumber: string }>(merge).how === 'merged' && data<{ batchNumber: string }>(merge).batchNumber === 'DL2409', code(merge));
  const mrpBody = opening({ batchNumber: 'DL2409', expiry: '2029-08', quantity: 15, mrp: 3500, purchaseRate: 2340 });
  const mrpDiff = await owner.post('/stock/opening', mrpBody);
  const details = (mrpDiff.json.error as { details?: { reason?: string } } | undefined)?.details;
  check('same batch, other MRP → 409 MRP_DIFFERS', mrpDiff.status === 409 && details?.reason === 'MRP_DIFFERS', code(mrpDiff));
  const sep = await owner.post('/stock/opening', { ...mrpBody, mrpChoice: 'separate' });
  check('“separate” → new batch DL2409-A', sep.status === 201 && data<{ batchNumber: string }>(sep).batchNumber === 'DL2409-A', code(sep));

  section('5. Validation of quantities and prices');
  const v = async (over: Record<string, unknown>) => (await owner.post('/stock/opening', opening(over))).status;
  check('negative quantity → 422', (await v({ quantity: -5 })) === 422);
  check('zero quantity → 422', (await v({ quantity: 0 })) === 422);
  check('1 billion → 422', (await v({ quantity: 1_000_000_000 })) === 422);
  check('fractional quantity → 422', (await v({ quantity: 1.5 })) === 422);
  check('MRP in rupees with decimals → 422 (paise only)', (await v({ mrp: 30.5 })) === 422);
  check('MRP 0 → 422', (await v({ mrp: 0 })) === 422);
  check('month 13 → 422', (await v({ expiry: '2026-13' })) === 422);
  check('made after expiry → 422', (await v({ mfg: '2029-01' })) === 422);
  check('quantity as a string → 422', (await v({ quantity: '10' })) === 422);
  check('purchase rate above the MRP → 422 (a typo)', (await v({ mrp: 3000, purchaseRate: 30000 })) === 422);

  section('6. Concurrency + idempotency');
  const raceBody = opening({ batchNumber: 'RACE1', quantity: 10 });
  const [r1, r2] = await Promise.all([owner.post('/stock/opening', raceBody), owner.post('/stock/opening', raceBody)]);
  const raceBatch = await BatchModel.findOne({ shopId: shop1, batchNumber: 'RACE1' }).lean();
  check('two identical requests at once → stock added once', raceBatch?.quantity === 10 && [r1.status, r2.status].every((s) => s === 200 || s === 201), `${String(raceBatch?.quantity)} ${String(r1.status)} ${String(r2.status)}`);

  section('7. Adjustments');
  const dl2401 = batches.find((b) => b.batchNumber === 'DL2401');
  const count = await owner.post('/stock/adjustments', { clientRequestId: randomUUID(), type: 'PHYSICAL_COUNT', reason: 'Monthly rack count', lines: [{ batchId: dl2401?.id, expected: 330, counted: 325 }] });
  check('count 325 of 330 → ADJ-2026-27-0001', count.status === 201 && data<{ adjustmentNumber: string }>(count).adjustmentNumber === 'ADJ-2026-27-0001', code(count));
  const stale = await owner.post('/stock/adjustments', { clientRequestId: randomUUID(), type: 'PHYSICAL_COUNT', reason: 'Recount', lines: [{ batchId: dl2401?.id, expected: 330, counted: 330 }] });
  check('count against a quantity that changed → 409 “count it again”', stale.status === 409 && /again/.test(stale.json.error?.message ?? ''), code(stale));
  const dmgBody = { clientRequestId: randomUUID(), type: 'DAMAGE', reason: 'Strip torn', lines: [{ batchId: dl2401?.id, quantity: 3 }] };
  const dmg = await owner.post('/stock/adjustments', dmgBody);
  check('damage 3 → 201, ADJ-…-0002', dmg.status === 201 && data<{ adjustmentNumber: string }>(dmg).adjustmentNumber.endsWith('0002'), code(dmg));
  const dmgAgain = await owner.post('/stock/adjustments', dmgBody);
  check('same damage request again → same number, stock not taken twice', dmgAgain.status === 200 && data<{ adjustmentNumber: string }>(dmgAgain).adjustmentNumber.endsWith('0002'));
  const tooMuch = await owner.post('/stock/adjustments', { clientRequestId: randomUUID(), type: 'SELF_USE', reason: 'Shop use', lines: [{ batchId: dl2401?.id, quantity: 100000 }] });
  check('more than on hand → 409', tooMuch.status === 409, code(tooMuch));
  check('no reason → 422', (await owner.post('/stock/adjustments', { clientRequestId: randomUUID(), type: 'DAMAGE', reason: '', lines: [{ batchId: dl2401?.id, quantity: 1 }] })).status === 422);
  check('same batch twice in one adjustment → 422', (await owner.post('/stock/adjustments', { clientRequestId: randomUUID(), type: 'DAMAGE', reason: 'x2', lines: [{ batchId: dl2401?.id, quantity: 1 }, { batchId: dl2401?.id, quantity: 1 }] })).status === 422);
  const dl = await BatchModel.findOne({ shopId: shop1, _id: dl2401?.id }).lean();
  check('DL2401 now 322 (330 − 5 − 3)', dl?.quantity === 322, String(dl?.quantity));

  await owner.post('/racks', { code: 'F-1', name: 'Fridge', storageType: 'COLD' });
  const dl2409 = batches.find((b) => b.batchNumber === 'DL2409');
  const move = await owner.post('/stock/adjustments', { clientRequestId: randomUUID(), type: 'TRANSFER', reason: 'Fridge space', lines: [{ batchId: dl2409?.id, rackTo: 'F-1' }] });
  check('rack transfer → 201', move.status === 201, code(move));
  check('to an unknown rack → 422', (await owner.post('/stock/adjustments', { clientRequestId: randomUUID(), type: 'TRANSFER', reason: 'x', lines: [{ batchId: dl2409?.id, rackTo: 'ZZ-9' }] })).status === 422);
  check('to the rack it is already on → 422', (await owner.post('/stock/adjustments', { clientRequestId: randomUUID(), type: 'TRANSFER', reason: 'x', lines: [{ batchId: dl2409?.id, rackTo: 'F-1' }] })).status === 422);
  const moved = await MovementModel.findOne({ shopId: shop1, type: 'RACK_MOVE' }).lean();
  check('RACK_MOVE movement with from → to and qty 0', moved?.rackFrom === 'A-2-1' && moved.rackTo === 'F-1' && moved.quantity === 0);

  const last = data<{ batchId: string }>(await owner.post('/stock/opening', opening({ batchNumber: 'LAST5', quantity: 5 }))).batchId;
  const take = () => owner.post('/stock/adjustments', { clientRequestId: randomUUID(), type: 'DAMAGE', reason: 'Race', lines: [{ batchId: last, quantity: 5 }] });
  const race = await Promise.all([take(), take(), take()]);
  const lastBatch = await BatchModel.findOne({ shopId: shop1, _id: last }).lean();
  check('three people take the last 5 at once → exactly one wins', race.filter((r) => r.status === 201).length === 1 && race.filter((r) => r.status === 409).length === 2, race.map((r) => r.status).join(','));
  check('…and the batch is 0, never negative', lastBatch?.quantity === 0, String(lastBatch?.quantity));

  const { applyMove } = await import('../src/modules/stock/stock.ledger.js');
  const { inTransaction } = await import('../src/core/transaction.js');
  const { Types } = await import('mongoose');
  const actor = { id: new Types.ObjectId().toString(), name: 'Ledger test', email: 'x@test.local' };
  let refused = '';
  try {
    await inTransaction((session) => applyMove(new Types.ObjectId(shop1), new Types.ObjectId(last), -1, { type: 'DAMAGE', refType: 'TEST', actor, at: new Date() }, session));
  } catch (err) {
    refused = (err as { code?: string }).code ?? 'other';
  }
  check('the ledger itself refuses to take stock that is not there (empty batch, −1)', refused === 'CONFLICT', refused);
  check('…and writes no movement for it', (await MovementModel.countDocuments({ shopId: shop1, refType: 'TEST' })) === 0);

  section('8. Ledger = stock (BUILD §9)');
  const all = await BatchModel.find({ shopId: shop1 }).lean();
  let ledgerOk = true;
  let chainOk = true;
  for (const b of all) {
    const ms = await MovementModel.find({ shopId: shop1, batchId: b._id }).sort({ at: 1, _id: 1 }).lean();
    if (ms.reduce((s, m) => s + m.quantity, 0) !== b.quantity) ledgerOk = false;
    let bal = 0;
    for (const m of ms) {
      if (m.balanceBefore !== bal || m.balanceAfter !== bal + m.quantity) chainOk = false;
      bal = m.balanceAfter;
    }
  }
  check(`every batch (${String(all.length)}): sum of movements = quantity`, ledgerOk);
  check('balance before → after chains with no gap', chainOk);
  const why = data<{ ledgerTotal: number; batch: { quantity: number }; byType: { type: string; quantity: number }[] }>(await owner.get(`/stock/batches/${dl2401?.id ?? ''}/why`));
  check('“why did stock change?” adds up to the batch', why.ledgerTotal === why.batch.quantity && why.byType.some((g) => g.type === 'OPENING' && g.quantity === 330));
  const p3 = await ProductModel.findOne({ shopId: shop1, _id: dolo }).lean();
  const sellable = all.filter((b) => String(b.productId) === dolo && b.status === 'active' && b.expiryDate > new Date()).reduce((s, b) => s + b.quantity, 0);
  check('product rollup = its batches', p3?.stock.sellable === sellable, `${String(p3?.stock.sellable)} vs ${String(sellable)}`);

  const picked = data<{ batchNumber: string; quantity: number }[]>(await owner.get(`/stock/batches?ids=${dl2401?.id ?? ''},${dl2409?.id ?? ''}`));
  check('batches by id for an adjustment', picked.length === 2 && picked.some((b) => b.batchNumber === 'DL2401' && b.quantity === 322));
  check('bad id in the list → 422', (await owner.get('/stock/batches?ids=xyz')).status === 422);

  section('9. Block / unblock');
  check('block without a reason → 422', (await owner.post(`/stock/batches/${dl2401?.id ?? ''}/block`, {})).status === 422);
  const blk = await owner.post(`/stock/batches/${dl2401?.id ?? ''}/block`, { reason: 'Supplier recall notice' });
  check('block → 200', blk.status === 200, code(blk));
  const p4 = data<Product>(await owner.get(`/products/${dolo}`));
  check('blocked stock leaves sellable', p4.stock.blocked === 322 && p4.stock.sellable === (p3?.stock.sellable ?? 0) - 322, JSON.stringify(p4.stock));
  batches = data<Batch[]>(await owner.get(`/products/${dolo}/batches`));
  check('“sells next” moves to the next batch to expire (RACE1), not the blocked one', batches.find((b) => b.sellsNext)?.batchNumber === 'RACE1', batches.find((b) => b.sellsNext)?.batchNumber);
  await owner.post(`/stock/batches/${dl2401?.id ?? ''}/unblock`, {});
  check('unblock → sellable again', data<Product>(await owner.get(`/products/${dolo}`)).stock.blocked === 0);

  section('10. Expiry centre + stale rollup');
  const syrup = data<{ id: string }>(
    await owner.post('/products', product({ name: 'Benadryl Syrup 100ml', salt: 'Diphenhydramine', barcode: '', categoryId: cats.find((c) => c.name === 'Syrup')?.id, units: { type: 'COUNT', base: 'BOTTLE', sale: 'BOTTLE', salePack: 1, purchase: 'BOX', purchasePack: 24, allowLooseSale: false }, reorderLevel: 5, reorderQuantity: 24, defaultRack: 'C-2-1' })),
  ).id;
  await owner.post('/stock/opening', { clientRequestId: randomUUID(), productId: syrup, batchNumber: 'BD8812', expiry: '2026-08', quantity: 9, mrp: 14300, purchaseRate: 10100, rack: '' });
  // This IST month: expires at its end, so 0–30 days on any day it runs.
  const thisMonth = new Date(Date.now() + 5.5 * 3_600_000).toISOString().slice(0, 7);
  await owner.post('/stock/opening', { clientRequestId: randomUUID(), productId: syrup, batchNumber: 'BD9001', expiry: thisMonth, quantity: 4, mrp: 14300, purchaseRate: 10100, rack: '' });
  const ex = data<{ summary: { bucket: string; count: number; value?: number }[]; items: { batchNumber: string; daysLeft: number }[] }>(await owner.get('/stock/expiry?bucket=expired'));
  const d30 = data<{ items: { batchNumber: string }[] }>(await owner.get('/stock/expiry?bucket=d30'));
  check('expired batch shows in the Expired tab', ex.items.some((i) => i.batchNumber === 'BD8812'));
  check('this month’s batch is in 0–30 days', ex.summary.find((s) => s.bucket === 'd30')?.count === 1 && d30.items.map((i) => i.batchNumber).join() === 'BD9001');
  const sy = data<Product>(await owner.get(`/products/${syrup}`));
  check('syrup: 4 sellable, 9 expired → low', sy.stock.sellable === 4 && sy.stock.expired === 9 && sy.stock.status === 'low', JSON.stringify(sy.stock));
  // Month end passes: the batch expires; the stored rollup must not keep calling it sellable.
  await BatchModel.updateOne({ shopId: shop1, batchNumber: 'BD9001' }, { $set: { expiryDate: monthEndIST(2026, 9) } });
  await ProductModel.updateOne({ shopId: shop1, _id: syrup }, { $set: { 'stock.validUntil': monthEndIST(2026, 9) } });
  const listAfter = data<{ id: string; stock: Stock }[]>(await owner.get('/products?q=benadryl'));
  check('after the month passes the list recomputes: 0 sellable, out', listAfter[0]?.stock.sellable === 0 && listAfter[0].stock.status === 'out', JSON.stringify(listAfter[0]?.stock));

  section('11. Product list — server search, filters, cursor');
  await owner.post('/products', product({ name: 'Pan 40 Tablet', salt: 'Pantoprazole', strength: '40 mg', company: 'Alkem', barcode: '8906000000040', reorderLevel: 0 }));
  await owner.post('/products', product({ name: 'Crocin Advance', salt: 'Paracetamol', strength: '650 mg', company: 'GSK', barcode: '8906000000650' }));
  const ids = (r: Res) => data<{ name: string }[]>(r).map((x) => x.name);
  check('“dolo” → Dolo', ids(await owner.get('/products?q=dolo')).join() === 'Dolo 650 Tablet');
  check('salt “para” → Crocin + Dolo', ids(await owner.get('/products?q=para')).join() === 'Crocin Advance,Dolo 650 Tablet');
  check('two words “650 micro” → Dolo', ids(await owner.get('/products?q=650%20micro')).join() === 'Dolo 650 Tablet');
  check('exact barcode → Pan 40', ids(await owner.get('/products?q=8906000000040')).join() === 'Pan 40 Tablet');
  check('regex characters are dropped, never run as a pattern', ids(await owner.get('/products?q=.*')).length === ids(await owner.get('/products')).length && ids(await owner.get('/products?q=d.l.o')).length === 0);
  check('status=out → Pan 40, Crocin, Benadryl', ids(await owner.get('/products?status=out')).join() === 'Benadryl Syrup 100ml,Crocin Advance,Pan 40 Tablet');
  check('rack=F-1 → Dolo', ids(await owner.get('/products?rack=F-1')).join() === 'Dolo 650 Tablet');
  const pageA = await owner.get('/products?limit=2');
  const pageB = await owner.get(`/products?limit=2&cursor=${meta(pageA)?.nextCursor ?? ''}`);
  check('cursor pages: 2 + 2, no repeats, then the end', ids(pageA).length === 2 && meta(pageA)?.hasMore === true && ids(pageB).length === 2 && meta(pageB)?.hasMore === false && !ids(pageB).some((n) => ids(pageA).includes(n)));
  check('broken cursor → 400', (await owner.get('/products?cursor=not-a-cursor')).status === 400);
  check('limit 500 → 422', (await owner.get('/products?limit=500')).status === 422);
  const sum = data<{ products: number; out: number; inStock: number; value?: number }>(await owner.get('/products/summary'));
  check('summary tiles', sum.products === 4 && sum.out === 3 && sum.inStock === 1 && typeof sum.value === 'number', JSON.stringify(sum));

  section('12. Edit rules');
  const pe = data<Product>(await owner.get(`/products/${dolo}`));
  const lock = await owner.put(`/products/${dolo}`, { ...product(), units: { ...units, salePack: 10 }, version: pe.version });
  check('pack size can’t change once stock exists → 409', lock.status === 409, code(lock));
  const okEdit = await owner.put(`/products/${dolo}`, { ...product(), units: { ...units, purchasePack: 12 }, reorderLevel: 1000, version: pe.version });
  check('purchase pack + reorder level can change', okEdit.status === 200, code(okEdit));
  check('reorder level change re-rates the status', data<Product>(await owner.get(`/products/${dolo}`)).stock.status === 'low');
  check('stale version → 409', (await owner.put(`/products/${dolo}`, { ...product(), version: pe.version })).status === 409);
  const reorder = data<{ name: string; suggestion: { saleUnits: number; basis: string } }[]>(await owner.get('/stock/reorder'));
  check('reorder list has Dolo with a suggestion from the reorder quantity', reorder.some((r) => r.name === 'Dolo 650 Tablet' && r.suggestion.basis === 'reorderQty'));

  section('13. Cashier and stock keeper');
  const roles = data<{ id: string; key: string | null }[]>(await owner.get('/roles'));
  const invite = async (email: string, key: string) => {
    await owner.post('/staff', { email, name: email.split('@')[0], roleId: roles.find((r) => r.key === key)?.id });
    const c = await h.signIn(email);
    const inv = data<{ id: string }[]>(await c.get('/invitations'))[0]?.id ?? '';
    await c.post(`/invitations/${inv}/accept`, { name: email.split('@')[0] });
    c.shopId = shop1;
    return c;
  };
  const cashier = await invite('sunita@stock1.test', 'cashier');
  const keeper = await invite('kamal@stock1.test', 'stockKeeper');
  const cp = data<Product>(await cashier.get(`/products/${dolo}`));
  check('cashier sees the product but no stock value', cp.name === 'Dolo 650 Tablet' && cp.stock.value === undefined);
  const cb = data<Batch[]>(await cashier.get(`/products/${dolo}/batches`));
  check('cashier: batches without rate or landing cost', cb.length > 0 && cb.every((b) => b.costPerBaseUnit === undefined && b.purchaseRate === undefined));
  check('cashier: summary without value', data<{ value?: number }>(await cashier.get('/products/summary')).value === undefined);
  check('cashier: expiry tiles without cost', data<{ summary: { value?: number }[] }>(await cashier.get('/stock/expiry')).summary.every((s) => s.value === undefined));
  check('cashier: adjustment list without value', data<{ totalValue?: number }[]>(await cashier.get('/stock/adjustments')).every((a) => a.totalValue === undefined));
  check('cashier: sort by value falls back to name', (await cashier.get('/products?sort=value')).status === 200);
  check('cashier → add product 403', (await cashier.post('/products', product({ name: 'X' }))).status === 403);
  check('cashier → opening stock 403', (await cashier.post('/stock/opening', opening({ batchNumber: 'X1' }))).status === 403);
  check('cashier → adjustment 403', (await cashier.post('/stock/adjustments', dmgBody)).status === 403);
  check('cashier → add category 403', (await cashier.post('/categories', { name: 'Baby care' })).status === 403);
  check('stock keeper sees cost (reports: view)', data<Batch[]>(await keeper.get(`/products/${dolo}/batches`)).every((b) => typeof b.costPerBaseUnit === 'number'));
  const wo = await keeper.post('/stock/adjustments', { clientRequestId: randomUUID(), type: 'EXPIRY_WRITE_OFF', reason: 'Expired', lines: [{ batchId: ex.items[0]?.batchNumber === 'BD8812' ? (await BatchModel.findOne({ shopId: shop1, batchNumber: 'BD8812' }).lean())?._id.toString() : '', quantity: 9 }] });
  check('stock keeper write-off → 403 (needs stock: approve)', wo.status === 403, code(wo));
  const bd = await BatchModel.findOne({ shopId: shop1, batchNumber: 'BD8812' }).lean();
  const woOwner = await owner.post('/stock/adjustments', { clientRequestId: randomUUID(), type: 'EXPIRY_WRITE_OFF', reason: 'Expired — writing off', lines: [{ batchId: String(bd?._id), quantity: 9 }] });
  check('owner write-off → 201, approved by the owner', woOwner.status === 201, code(woOwner));
  const adjs = await owner.get('/stock/adjustments?limit=2');
  check('adjustments list: newest first, cursor', data<{ type: string; approvedBy: string | null }[]>(adjs)[0]?.approvedBy === 'Rohit Agarwal' && meta(adjs)?.hasMore === true);

  section('14. Another shop can’t touch any of it');
  const other: Client = await h.signIn('sourav@stock2.test');
  const shop2 = data<{ id: string }>(await other.post('/shops', shopBody('Life Care Pharmacy'))).id;
  other.shopId = shop2;
  const rack1 = data<{ id: string; code: string }[]>(await owner.get('/racks')).find((r) => r.code === 'F-1')?.id ?? '';
  check('product of shop 1 → 404', (await other.get(`/products/${dolo}`)).status === 404);
  check('its batches → 404', (await other.get(`/products/${dolo}/batches`)).status === 404);
  check('edit it → 404', (await other.put(`/products/${dolo}`, { ...product({ categoryId: data<Category[]>(await other.get('/categories'))[0]?.id }), version: 0 })).status === 404);
  check('opening stock into it → 404', (await other.post('/stock/opening', opening({ batchNumber: 'EVIL' }))).status === 404);
  check('block its batch → 404', (await other.post(`/stock/batches/${dl2401?.id ?? ''}/block`, { reason: 'x' })).status === 404);
  check('adjust its batch → 404', (await other.post('/stock/adjustments', { clientRequestId: randomUUID(), type: 'DAMAGE', reason: 'evil', lines: [{ batchId: dl2401?.id, quantity: 1 }] })).status === 404);
  check('its batches by id → empty list', data<unknown[]>(await other.get(`/stock/batches?ids=${dl2401?.id ?? ''}`)).length === 0);
  check('its batch history → 404', (await other.get(`/stock/batches/${dl2401?.id ?? ''}/why`)).status === 404);
  check('rename its rack → 404', (await other.put(`/racks/${rack1}`, { code: 'X-1', name: '', storageType: 'NORMAL' })).status === 404);
  check('remove its category → 404', (await other.del(`/categories/${String(eye._id)}`)).status === 404);
  check('shop 1 category on a shop 2 product → 422', (await other.post('/products', product({ name: 'Foreign', barcode: '' }))).status === 422);
  check('shop 2 sees an empty product list', data<unknown[]>(await other.get('/products')).length === 0);
  check('shop 2 movements are empty', data<unknown[]>(await other.get('/stock/movements')).length === 0);
  check('the same rack code is fine in another shop', (await other.post('/racks', { code: 'F-1', name: '', storageType: 'COLD' })).status === 201);

  section('15. Racks');
  const a21 = data<{ id: string; code: string; products: number }[]>(await owner.get('/racks')).find((r) => r.code === 'A-2-1');
  const ren = await owner.put(`/racks/${a21?.id ?? ''}`, { code: 'A-2-9', name: 'Almirah A', storageType: 'NORMAL' });
  check('rename A-2-1 → A-2-9', ren.status === 200, code(ren));
  check('batches moved with it', (await BatchModel.countDocuments({ shopId: shop1, rack: 'A-2-1' })) === 0 && (await BatchModel.countDocuments({ shopId: shop1, rack: 'A-2-9' })) > 0);
  check('default racks moved with it', (await ProductModel.countDocuments({ shopId: shop1, defaultRack: 'A-2-1' })) === 0);
  const find = data<{ name: string; places: { rack: string }[] }[]>(await owner.get('/racks/find?q=dolo'));
  check('“Where is dolo?” → its racks', find[0]?.name === 'Dolo 650 Tablet' && find[0].places.some((p) => p.rack === 'F-1'));
  check('rename onto an existing code → 422', (await owner.put(`/racks/${a21?.id ?? ''}`, { code: 'F-1', name: '', storageType: 'NORMAL' })).status === 422);

  section('16. Excel import');
  const rows = [
    { name: 'Dolo 650 Tablet', batch: 'DL2501', expiry: '03/30', quantity: '10', mrp: '30.00', rate: '21.00', rack: 'A-2-9' },
    { name: 'Azithral 500', company: 'Alembic', saleUnit: 'STRIP', baseUnit: 'TABLET', pack: '5', category: 'Tablet', gst: '12', batch: 'AZ77', expiry: '2028-01', quantity: '20', mrp: '119.50', rate: '80' },
    { name: 'Cotton roll', batch: 'CR1', expiry: '12/2029', quantity: '7', mrp: '45', rate: '30' },
    { name: 'Bad row', batch: '', expiry: '13/26', quantity: '-1', mrp: 'abc', rate: '1' },
  ];
  const dry = await owner.post('/products/import', { clientRequestId: randomUUID(), dryRun: true, rows });
  const dr = data<{ rows: { row: number; product: string; errors: string[]; warnings: string[] }[]; summary: { errors: number; newProducts: number } }>(dry);
  check('dry run → per-row result', dry.status === 200 && dr.rows.length === 4, code(dry));
  check('row 4 has its errors listed, each once (a bad expiry is not also “missing”)', dr.rows[3]?.errors.length === 3 && !dr.rows[3].errors.some((e) => e.startsWith('Expiry is missing')), JSON.stringify(dr.rows[3]?.errors));
  const r4 = dr.rows[3] as { errors: string[]; bad?: string[][] } | undefined;
  check('…and the columns each error is about, in the same order (the screen marks them in any language)', r4?.bad?.length === r4?.errors.length && r4?.bad?.[r4.errors.findIndex((e) => e.startsWith('Expiry should'))]?.join() === 'expiry', JSON.stringify(r4?.bad));
  const twoRates = data<{ rows: { errors: string[]; bad: string[][] }[] }>(await owner.post('/products/import', { clientRequestId: randomUUID(), dryRun: true, rows: [{ name: 'Dolo 650 Tablet', batch: 'DLB1', expiry: '03/30', quantity: '1', mrp: '30', rate: '21', rateWithGst: '23' }] })).rows[0];
  check('both purchase rates → that error marks both rate columns', twoRates?.bad[twoRates.errors.findIndex((e) => e.startsWith('Fill one purchase rate'))]?.join() === 'rate,rateWithGst', JSON.stringify(twoRates));
  check('existing vs new products detected', dr.rows[0]?.product === 'existing' && dr.rows[1]?.product === 'new' && dr.summary.newProducts === 3);
  check('no units given → PIECE warning', dr.rows[2]?.warnings.some((w) => w.includes('PIECE')) === true);
  check('nothing written by a dry run', (await ProductModel.countDocuments({ shopId: shop1, nameLower: 'azithral 500' })) === 0);
  check('save with an error row → 422', (await owner.post('/products/import', { clientRequestId: randomUUID(), dryRun: false, rows })).status === 422);
  const importId = randomUUID();
  const saved = await owner.post('/products/import', { clientRequestId: importId, dryRun: false, rows: rows.slice(0, 3) });
  check('clean rows save → 200', saved.status === 200 && (saved.json.data as { saved: boolean }).saved, code(saved));
  const prog = await owner.get(`/products/import/progress/${importId}`);
  check('progress of that import: 3 rows + the closing step, all done', prog.status === 200 && JSON.stringify(prog.json.data) === '{"done":4,"total":4}', JSON.stringify(prog.json.data));
  check('shop 2 asks for shop 1’s import → nothing (0 / 0)', JSON.stringify((await other.get(`/products/import/progress/${importId}`)).json.data) === '{"done":0,"total":0}');
  check('an id never imported → 0 / 0; not an id → 422; cashier → 403', JSON.stringify((await owner.get(`/products/import/progress/${randomUUID()}`)).json.data) === '{"done":0,"total":0}' && (await owner.get('/products/import/progress/abc')).status === 422 && (await cashier.get(`/products/import/progress/${importId}`)).status === 403);
  await owner.post('/products/import', { clientRequestId: importId, dryRun: false, rows: rows.slice(0, 3) });
  check('same import sent twice → products and batches once', (await ProductModel.countDocuments({ shopId: shop1, nameLower: 'azithral 500' })) === 1 && (await BatchModel.countDocuments({ shopId: shop1, batchNumber: 'AZ77' })) === 1);
  const az = await ProductModel.findOne({ shopId: shop1, nameLower: 'azithral 500' }).lean();
  check('Azithral: 20 STRIP of 5 = 100 TABLET at ₹119.50', az?.stock.sellable === 100 && az.lastMrp === 11950, JSON.stringify(az?.stock));
  check('Dolo got batch DL2501 (150 tablets)', (await BatchModel.findOne({ shopId: shop1, batchNumber: 'DL2501' }).lean())?.quantity === 150);
  check('cashier can’t import → 403', (await cashier.post('/products/import', { clientRequestId: randomUUID(), dryRun: true, rows })).status === 403);
  check('201 rows → 422', (await owner.post('/products/import', { clientRequestId: randomUUID(), dryRun: true, rows: Array.from({ length: 201 }, () => rows[0]) })).status === 422);
  // 31 Dec: an Ayurvedic shop's file — long compositions, and Excel turning a typed 02/31 into 1931.
  const longSalt = Array.from({ length: 25 }, (_, i) => `Shuddha Herb ${String(i)}`).join(', ');
  const ayur = [
    { name: 'Long Salt Vati', salt: longSalt, saleUnit: 'TABLET', baseUnit: 'TABLET', pack: '1', category: 'Ayurvedic', gst: '5', batch: 'AY1', expiry: '1931-02', quantity: '10', mrp: '2.80' },
    { name: 'Too Long Salt Vati', salt: 'x'.repeat(501), batch: 'AY2', expiry: '02/31', quantity: '10', mrp: '3' },
    { name: 'Fine Neighbour Churna', batch: 'AY3', expiry: '10/1936', quantity: '5', mrp: '4' },
  ];
  const ay = await owner.post('/products/import', { clientRequestId: randomUUID(), dryRun: true, rows: ayur });
  const ayr = data<{ rows: { errors: string[]; bad: string[][]; warnings: string[] }[] }>(ay).rows;
  check(`a ${String(longSalt.length)}-character composition imports; 501 is only that row’s error (salt marked), not a 422 for the file`, ay.status === 200 && longSalt.length > 200 && longSalt.length <= 500 && ayr[0]?.errors.length === 0 && ayr[1]?.errors.join() === 'Salt / composition is at most 500 characters' && ayr[1].bad.join() === 'salt' && ayr[2]?.errors.length === 0, `${code(ay)} ${JSON.stringify(ayr)}`);
  check('Excel’s 1931 / a typed 10/1936 are 2031 / 2036 — never “already expired”', ayr.every((r) => !r.warnings.some((w) => w.startsWith('Already expired'))), JSON.stringify(ayr.map((r) => r.warnings)));
  const ays = await owner.post('/products/import', { clientRequestId: randomUUID(), dryRun: false, rows: [ayur[0], ayur[2]] });
  const ay1 = await BatchModel.findOne({ shopId: shop1, batchNumber: 'AY1' }).lean();
  const ay3 = await BatchModel.findOne({ shopId: shop1, batchNumber: 'AY3' }).lean();
  check('…saved with expiry Feb 2031 and Oct 2036', ays.status === 200 && ay1?.expiryDate.getTime() === monthEndIST(2031, 2).getTime() && ay3?.expiryDate.getTime() === monthEndIST(2036, 10).getTime(), `${code(ays)} ${String(ay1?.expiryDate.toISOString())} ${String(ay3?.expiryDate.toISOString())}`);
  check('the product form takes the same 500-character composition (an imported product saves again); 501 → 422', (await owner.post('/products', product({ name: 'Form Salt Vati', salt: 'y'.repeat(500), barcode: '' }))).status === 201 && (await owner.post('/products', product({ name: 'Form Salt Vati 2', salt: 'y'.repeat(501), barcode: '' }))).status === 422);
  const longRows = { clientRequestId: randomUUID(), dryRun: true, rows: Array.from({ length: 200 }, (_, i) => ({ name: `Bulk Ayur ${String(i)}`, salt: 'z'.repeat(480), batch: `BA${String(i)}`, expiry: '12/30', quantity: '1', mrp: '5' })) };
  const bk = await owner.post('/products/import', longRows);
  check(`200 rows with long compositions (${String(Math.round(Buffer.byteLength(JSON.stringify(longRows)) / 1024))} KB, past the usual 100 KB) are read`, bk.status === 200 && Buffer.byteLength(JSON.stringify(longRows)) > 100 * 1024, code(bk));

  // Every kind of shop item (D59): product-only rows, devices without expiry, lots, lowest price, purchase pack, cold storage.
  const tpl = await owner.get('/products/import/template');
  check('template: an .xlsx file', tpl.status === 200 && tpl.text.startsWith('PK') && (tpl.headers.get('content-disposition') ?? '').includes('MedBox24-product-import-template.xlsx'), code(tpl));
  check('cashier can’t download the template → 403', (await cashier.get('/products/import/template')).status === 403);
  const book = unzip(tpl.body);
  const workbook = book.get('xl/workbook.xml')?.toString('utf8') ?? '';
  const names = [...workbook.matchAll(/<sheet [^>]*name="([^"]+)"/g)].map((m) => m[1]).join(' | ');
  check('template sheets: Your products (to fill, imported) | Sample | How to fill | Lists (hidden)', names === 'Your products | Sample | How to fill | Lists' && /<sheet [^>]*name="Lists"[^>]*state="hidden"/.test(workbook) && !/<sheet [^>]*name="(Your products|Sample|How to fill)"[^>]*state=/.test(workbook), names);
  const blankSheet = book.get('xl/worksheets/sheet1.xml')?.toString('utf8') ?? '';
  const catCount = await CategoryModel.countDocuments({ shopId: shop1 });
  const shopRacks = data<{ code: string }[]>(await owner.get('/racks'));
  const rule = (col: string, list: string, n: number, strict: boolean) =>
    blankSheet.includes(`showErrorMessage="${strict ? '1' : '0'}"`) && blankSheet.includes(`sqref="${col}2:${col}1001"><formula1>Lists!$${list}$2:$${list}$${String(n + 1)}</formula1>`) && new RegExp(`showErrorMessage="${strict ? '1' : '0'}"[^<]*sqref="${col}2:`).test(blankSheet);
  check(`dropdowns on all 1,000 fill rows: the shop's ${String(catCount)} categories, 5 schedules, 6 GST rates, 21 units (no PACKET) on sale/base/purchase, 3 storages, Yes/No — strict`, catCount > 0 && rule('S', 'A', catCount, true) && rule('F', 'B', 5, true) && rule('O', 'C', 6, true) && ['G', 'H', 'V'].every((c) => rule(c, 'D', 21, true)) && rule('X', 'E', 3, true) && rule('Y', 'F', 2, true), blankSheet.slice(blankSheet.indexOf('<dataValidations'), blankSheet.indexOf('</dataValidations>')));
  check(`…rack: the shop's ${String(shopRacks.length)} racks, open (a new rack can be typed)`, shopRacks.length > 0 && rule('P', 'G', shopRacks.length, false) && blankSheet.includes('<dataValidations count="9">'));
  const listsSheet = book.get('xl/worksheets/sheet4.xml')?.toString('utf8') ?? '';
  check('…the Lists sheet holds them: one header + the longest list; Sample has no dropdowns', (listsSheet.match(/<row /g) ?? []).length === Math.max(catCount, 21, shopRacks.length) + 1 && !(book.get('xl/worksheets/sheet2.xml')?.toString('utf8') ?? '').includes('dataValidation'));
  const styles0 = book.get('xl/styles.xml')?.toString('utf8') ?? '';
  check('…headers coloured: green must fill, grey optional — no third colour', ['8FD3A8', 'E7E7E7'].every((c) => styles0.includes(c)) && !styles0.includes('BFDBF7'));
  // Header cells are shared strings (t="s", <v> = index into sharedStrings.xml) or inline (<is><t>).
  const shared = [...(book.get('xl/sharedStrings.xml')?.toString('utf8') ?? '').matchAll(/<si>(?:<t[^>]*>([^<]*)<\/t>)?/g)].map((m) => m[1] ?? '');
  const headCells = [...(blankSheet.split('<row ')[1] ?? '').matchAll(/<c [^>]*?(t="s")?[^>]*>(?:<v>(\d+)<\/v>|<is><t[^>]*>([^<]*)<\/t><\/is>)/g)].map((m) => (m[2] !== undefined ? (shared[Number(m[2])] ?? '') : (m[3] ?? '')));
  check('…the 5 must-fill columns first (name, batch, expiry, quantity, MRP), every other header says (optional)', headCells.slice(0, 5).join('|') === 'Product name|Batch number|Expiry (MM/YY)|Quantity (sale units)|MRP (per sale unit)' && headCells.length === 25 && headCells.slice(5).every((h) => h.endsWith(' (optional)')), headCells.join('|'));
  const styles = book.get('xl/styles.xml')?.toString('utf8') ?? '';
  check('Your products: only the header is filled, 1,000 rows ready with the header frozen', (blankSheet.match(/<row /g) ?? []).length === 1001 && blankSheet.split('<row ').slice(2).every((r) => !/<v>|<is>/.test(r)) && blankSheet.includes('<pane '));
  check('…batch, expiry, barcode, HSN, rack stay text (Excel can’t turn 08/27 into a date)', /formatCode="@"/.test(styles) && /<c r="C500" s="\d+"\/>/.test(blankSheet) && /<c r="U500" s="\d+"\/>/.test(blankSheet));
  const { templateRows, TEMPLATE_KEYS: KEYS } = await import('../src/modules/products/products.import.js');
  const sampleRows = templateRows().map((r) => Object.fromEntries(KEYS.map((k, i) => [k, r[i] ?? ''])));
  check(`every sample row has the template's ${String(KEYS.length)} columns`, templateRows().every((r) => r.length === KEYS.length), templateRows().map((r) => r.length).join());
  const fresh = await h.signIn('sample@stock1.test');
  fresh.shopId = data<{ id: string }>(await fresh.post('/shops', shopBody('Sample Check Pharmacy'))).id;
  const freshSheet = unzip((await fresh.get('/products/import/template')).body).get('xl/worksheets/sheet1.xml')?.toString('utf8') ?? '';
  check('a new shop with no racks: 8 dropdowns, none on Rack', freshSheet.includes('<dataValidations count="8">') && !freshSheet.includes('sqref="P2:'));
  check('a new shop’s default GST is 5% (most medicines since 22 Sep 2025)', data<{ defaultGstRate: number }>(await fresh.get('/tax')).defaultGstRate === 5);
  const sd = await fresh.post('/products/import', { clientRequestId: randomUUID(), dryRun: true, rows: sampleRows });
  const sdr = data<{ rows: { errors: string[]; warnings: string[] }[]; summary: { errors: number; newProducts: number } }>(sd);
  check(`the Sample sheet imports into a new shop: ${String(sampleRows.length)} rows, 0 errors, 0 warnings, 13 products`, sd.status === 200 && sdr.summary.errors === 0 && sdr.rows.every((r) => !r.warnings.length) && sdr.summary.newProducts === 13, JSON.stringify(sdr.rows.map((r) => [...r.errors, ...r.warnings]).filter((x) => x.length)));
  const in2028 = templateRows(new Date('2028-01-15T00:00:00Z'));
  check('sample expiry counts from today, never stale (Jan 2028 → Dolo 11/28)', in2028[0]?.[2] === '11/28', String(in2028[0]?.[2]));
  const kinds = [
    { name: 'Pantocid 40 Tablet', saleUnit: 'STRIP', baseUnit: 'TABLET', pack: '15', purchaseUnit: 'BOX', purchasePack: '10', category: 'Tablet', schedule: 'H', rack: 'A-1-3' },
    { name: 'Omron BP Monitor', saleUnit: 'PIECE', baseUnit: 'PIECE', pack: '1', category: 'Device', schedule: 'NON_DRUG', gst: '18', hasExpiry: 'No', quantity: '2', mrp: '2450', rate: '1800', minPrice: '2200' },
    { name: 'Dairy Milk Silk', saleUnit: 'BAR', baseUnit: 'BAR', pack: '1', category: 'Chocolate & snacks', schedule: 'NON_DRUG', gst: '5', expiry: '04/30', quantity: '12', mrp: '80', rate: '68' },
    { name: 'Coca-Cola 300 ml', saleUnit: 'CAN', baseUnit: 'CAN', pack: '1', purchaseUnit: 'CASE', purchasePack: '24', category: 'Drinks', schedule: 'NON_DRUG', gst: '40', expiry: '01/30', quantity: '24', mrp: '40', rate: '30' },
    { name: 'Huminsulin R', saleUnit: 'VIAL', baseUnit: 'VIAL', pack: '1', category: 'Injection', schedule: 'H', storage: 'Cold', batch: 'HR22', expiry: '05/30', quantity: '4', mrp: '158', rate: '120' },
  ];
  const kd = await owner.post('/products/import', { clientRequestId: randomUUID(), dryRun: true, rows: kinds });
  const kdr = data<{ rows: { quantity: string; batch: string; errors: string[] }[]; summary: { errors: number; newProducts: number } }>(kd);
  check('every kind passes the dry run (GST 40 too)', kd.status === 200 && kdr.summary.errors === 0 && kdr.summary.newProducts === 5, JSON.stringify(kdr.rows.map((r) => r.errors)));
  check('blank stock columns = product only', kdr.rows[0]?.quantity === '—' && kdr.rows[0].batch === '');
  check('chocolate without a batch number → today’s lot', /^LOT-\d{6}$/.test(kdr.rows[2]?.batch ?? ''), kdr.rows[2]?.batch);
  const ks = await owner.post('/products/import', { clientRequestId: randomUUID(), dryRun: false, rows: kinds });
  check('every kind saves', ks.status === 200, code(ks));
  check('a new rack on a product-only row (Pantocid, A-1-3) joins the rack list', data<{ code: string }[]>(await owner.get('/racks')).some((r) => r.code === 'A-1-3'));
  const pan = await ProductModel.findOne({ shopId: shop1, nameLower: 'pantocid 40 tablet' }).lean();
  check('Pantocid 40: product with no batch, bought by BOX of 10 STRIP, Schedule H', pan !== null && (await BatchModel.countDocuments({ shopId: shop1, productId: pan._id })) === 0 && pan.units?.purchase === 'BOX' && (pan.units.conversions as Record<string, number>).BOX === 150 && pan.scheduleType === 'H');
  const bp = await ProductModel.findOne({ shopId: shop1, nameLower: 'omron bp monitor' }).lean();
  const bpb = await BatchModel.findOne({ shopId: shop1, productId: bp?._id }).lean();
  check('BP monitor: no expiry, lot number, lowest ₹2,200', bp?.noExpiry === true && bpb?.expiryDate.getUTCFullYear() === 9999 && /^LOT-/.test(bpb.batchNumber) && bpb.minPrice === 220_000, JSON.stringify({ n: bp?.noExpiry, b: bpb?.batchNumber, m: bpb?.minPrice }));
  check('insulin goes in cold storage', (await ProductModel.findOne({ shopId: shop1, nameLower: 'huminsulin r' }).lean())?.storageType === 'COLD');
  const again = await owner.post('/products/import', { clientRequestId: randomUUID(), dryRun: true, rows: [{ name: 'Pantocid 40 Tablet' }] });
  check('an existing product with nothing new on the row → skipped with a note, not an error (an exported list sent back)', data<{ summary: { errors: number }; rows: { warnings: string[] }[] }>(again).summary.errors === 0 && data<{ rows: { warnings: string[] }[] }>(again).rows[0]?.warnings[0]?.startsWith('Already in your products and nothing new') === true);
  const medNoBatch = await owner.post('/products/import', { clientRequestId: randomUUID(), dryRun: true, rows: [{ name: 'Pantocid 40 Tablet', expiry: '03/30', quantity: '2', mrp: '150', rate: '100' }] });
  check('a medicine without a batch number → row error', data<{ rows: { errors: string[] }[] }>(medNoBatch).rows[0]?.errors.some((e) => e.includes('Batch number is missing')) === true);
  const noRate = await owner.post('/products/import', { clientRequestId: randomUUID(), dryRun: true, rows: [{ name: 'Rateless 10 Tablet', saleUnit: 'STRIP', baseUnit: 'TABLET', pack: '10', batch: 'RL01', expiry: '03/30', quantity: '2', mrp: '50' }] });
  check('purchase rate is optional, as on the Add product screen: no rate → no error', noRate.status === 200 && data<{ summary: { errors: number } }>(noRate).summary.errors === 0, code(noRate));
  const badExp = await owner.post('/products/import', { clientRequestId: randomUUID(), dryRun: true, rows: [{ name: 'Thing X', hasExpiry: 'maybe' }] });
  check('Has expiry must be Yes or No', data<{ rows: { errors: string[] }[] }>(badExp).rows[0]?.errors.includes('Has expiry is Yes or No') === true);

  section('17. Deactivate + categories in use');
  const pd = data<Product>(await owner.get(`/products/${dolo}`));
  check('deactivate → 200', (await owner.post(`/products/${dolo}/active`, { isActive: false, version: pd.version })).status === 200);
  check('no opening stock into a deactivated product → 409', (await owner.post('/stock/opening', opening({ batchNumber: 'X9' }))).status === 409);
  check('gone from the normal list, in “inactive”', !ids(await owner.get('/products')).includes('Dolo 650 Tablet') && ids(await owner.get('/products?status=inactive')).includes('Dolo 650 Tablet'));
  const tab = data<Category[]>(await owner.get('/categories')).find((c) => c.name === 'Old eye drops');
  check('unused custom category can be removed', (await owner.del(`/categories/${tab?.id ?? ''}`)).status === 200);
  const movers = data<{ type: string }[]>(await owner.get(`/stock/movements?productId=${dolo}&type=OPENING`));
  check('movements filter by product + type', movers.length > 0 && movers.every((m) => m.type === 'OPENING'));

  section('18. Add product with its first batch — one screen, both or neither');
  const strip3 = { type: 'COUNT', base: 'TABLET', sale: 'STRIP', salePack: 3, purchase: 'BOX', purchasePack: 10, allowLooseSale: true };
  const azikem = (stock: Record<string, unknown>, over: Record<string, unknown> = {}) => product({ name: 'Azikem 500 Tablet', company: 'Generic', salt: '', strength: '', scheduleType: 'H', barcode: '', units: strip3, defaultRack: '', reorderLevel: 0, reorderQuantity: 0, ...over, stock: { clientRequestId: randomUUID(), batchNumber: '25443288', expiry: '2028-01', quantity: 30, mrp: 7553, purchaseRate: 2819, rack: 'b-9', ...stock } });
  const noBatch = await owner.post('/products', azikem({ batchNumber: '' }));
  check('medicine without a batch → 422 on stock.batchNumber', noBatch.status === 422 && JSON.stringify(noBatch.json.error?.details).includes('body.stock.batchNumber'), code(noBatch));
  check('…and no product was saved', !(await ProductModel.exists({ shopId: shop1, name: 'Azikem 500 Tablet' })));
  check('medicine without expiry → 422', (await owner.post('/products', azikem({ expiry: undefined }))).status === 422);
  const firstBody = azikem({});
  const first = await owner.post('/products', firstBody);
  const azk = data<{ id: string; batchNumber: string }>(first);
  const azBatches = data<Batch[]>(await owner.get(`/products/${azk.id}/batches`));
  check('product + batch saved: 10 strips = 30 tablets, MRP ₹75.53, rack B-9', first.status === 201 && azBatches.length === 1 && azBatches[0]?.quantity === 30 && azBatches[0].mrp === 7553 && azBatches[0].rack === 'B-9', code(first));
  const repeat = await owner.post('/products', firstBody);
  check('same request repeat → same product, no second copy', data<{ id: string }>(repeat).id === azk.id && (await ProductModel.countDocuments({ shopId: shop1, name: 'Azikem 500 Tablet' })) === 1);
  check('ledger: one OPENING move of 30', (await MovementModel.countDocuments({ shopId: shop1, batchId: azBatches[0]?.id, type: 'OPENING', quantity: 30 })) === 1);
  const soap = await owner.post('/products', azikem({ batchNumber: '', expiry: undefined, purchaseRate: undefined, quantity: 1, mrp: 12725 }, { name: 'Ketokem Soap 75g', scheduleType: 'NON_DRUG', noExpiry: true, units: { type: 'COUNT', base: 'PIECE', sale: 'PIECE', salePack: 1, purchase: 'BOX', purchasePack: 12, allowLooseSale: false } }));
  const soapB = (await BatchModel.findOne({ shopId: shop1, productId: data<{ id: string }>(soap).id }).lean());
  check('non-medicine: no batch, no expiry, no rate → lot number, cost 0', soap.status === 201 && /^LOT-/.test(soapB?.batchNumber ?? '') && soapB?.costPerBaseUnit === 0, code(soap));
  check('cashier → 403', (await cashier.post('/products', azikem({}, { name: 'Cashier Pill' }))).status === 403);
  check('stock keeper can add with stock', (await keeper.post('/products', azikem({}, { name: 'Keeper Pill' }))).status === 201);
  const more = [
    { batchNumber: 'AZ2', expiry: '2028-06', quantity: 15, mrp: 7900, purchaseRate: 3000, rack: '' },
    { batchNumber: '25443288', expiry: '2028-01', quantity: 6, mrp: 8000, purchaseRate: 0, rack: '' },
  ];
  const badMore = await owner.post('/products', { ...azikem({}, { name: 'Multi Batch Pill' }), moreStock: [more[0], { ...more[1], expiry: undefined }] });
  check('a later batch without expiry → 422 on moreStock.1.expiry, nothing saved', badMore.status === 422 && JSON.stringify(badMore.json.error?.details).includes('body.moreStock.1.expiry') && !(await ProductModel.exists({ shopId: shop1, name: 'Multi Batch Pill' })), code(badMore));
  const noStock = { ...azikem({}, { name: 'Multi Batch Pill' }), stock: undefined };
  check('more batches without the first → 422', (await owner.post('/products', { ...noStock, moreStock: more })).status === 422);
  const multi = await owner.post('/products', { ...azikem({}, { name: 'Multi Batch Pill' }), moreStock: more });
  const mb = await BatchModel.find({ shopId: shop1, productId: data<{ id: string }>(multi).id }).sort({ batchNumber: 1 }).lean();
  check('3 batches in one save: own expiry, MRP and rate; the same batch number with another MRP stays apart (-A)', multi.status === 201 && mb.length === 3 && mb.map((b) => b.batchNumber).join() === '25443288,25443288-A,AZ2' && mb.reduce((n, b) => n + b.quantity, 0) === 30 + 15 + 6 && mb.find((b) => b.batchNumber === 'AZ2')?.costPerBaseUnit === 1000, JSON.stringify(mb.map((b) => [b.batchNumber, b.quantity, b.mrp, b.costPerBaseUnit])));
  const withGst = { name: 'Gst Rate Syrup', saleUnit: 'BOTTLE', baseUnit: 'BOTTLE', pack: '1', category: 'Syrup', gst: '12', batch: 'GR1', expiry: '08/29', quantity: '2', mrp: '40' };
  const both = data<{ rows: { errors: string[] }[] }>(await owner.post('/products/import', { clientRequestId: randomUUID(), dryRun: true, rows: [{ ...withGst, rate: '24', rateWithGst: '26.88' }] }));
  check('import: both rates on a row → asks for one', both.rows[0]?.errors.some((e) => e.includes('not both')) === true);
  check('import: rate with GST saves as before GST (26.88 at 12% → 24.00)', (await owner.post('/products/import', { clientRequestId: randomUUID(), dryRun: false, rows: [{ ...withGst, rateWithGst: '26.88' }] })).status === 200 && (await BatchModel.findOne({ shopId: shop1, batchNumber: 'GR1' }).lean())?.costPerBaseUnit === 2400);

  section('18b. Edit grid — fix what was typed, never what has moved');
  type GridBatch = { id: string; batchNumber: string; quantity: number; editable: boolean; locked: string | null };
  type GridProduct = { id: string; version: number; name: string; batches: GridBatch[] };
  const grid = data<{ products: GridProduct[]; more: boolean }>(await owner.get('/products/grid?q=multi%20batch'));
  const mp = grid.products.find((x) => x.name === 'Multi Batch Pill');
  const az2 = mp?.batches.find((b) => b.batchNumber === 'AZ2');
  const first25 = mp?.batches.find((b) => b.batchNumber === '25443288');
  check('grid: the product with its 3 batches, hand-typed ones open to fix', grid.products.length === 1 && mp?.batches.length === 3 && mp.batches.every((b) => b.editable && b.locked === null), JSON.stringify(grid));
  check('cashier can’t open the grid → 403', (await cashier.get('/products/grid')).status === 403);
  const adj = await owner.post('/stock/adjustments', { clientRequestId: randomUUID(), type: 'PHYSICAL_COUNT', reason: 'Count', lines: [{ batchId: first25?.id, expected: 30, counted: 27 }] });
  const after = data<{ products: GridProduct[] }>(await owner.get('/products/grid?q=multi%20batch')).products[0];
  check('a batch with a count after it is locked, with the reason', adj.status === 201 && after?.batches.find((b) => b.id === first25?.id)?.editable === false && /adjustment/.test(after.batches.find((b) => b.id === first25?.id)?.locked ?? ''), code(adj));
  const lockedSave = await owner.put('/products/grid', { products: [], batches: [{ id: first25?.id, mrp: 9000 }] });
  check('…and the server refuses to change it → 422 on batches.0', lockedSave.status === 422 && JSON.stringify(lockedSave.json.error?.details).includes('body.batches.0'), code(lockedSave));
  const fix = await owner.put('/products/grid', { products: [{ id: mp?.id, version: mp?.version, name: 'Multi Batch Pill 500', sellPrice: 7000, defaultRack: 'g-1' }], batches: [{ id: az2?.id, batchNumber: 'az3', expiry: '2028-07', quantity: 36, mrp: 8100, purchaseRate: 3300 }] });
  const az3 = await BatchModel.findOne({ shopId: shop1, _id: az2?.id }).lean();
  const az3Move = await MovementModel.find({ shopId: shop1, batchId: az2?.id, type: { $ne: 'RACK_MOVE' } }).lean();
  const renamed = await ProductModel.findOne({ shopId: shop1, _id: mp?.id }).lean();
  check('fix saved: batch AZ3, 12 strips, MRP ₹81, cost 1100/tablet; the opening move says 36 too', fix.status === 200 && az3?.batchNumber === 'AZ3' && az3.quantity === 36 && az3.initialQuantity === 36 && az3.mrp === 8100 && az3.costPerBaseUnit === 1100 && az3Move.length === 1 && az3Move[0]?.quantity === 36 && az3Move[0].balanceAfter === 36, JSON.stringify([code(fix), az3, az3Move]));
  check('product renamed, sell price ₹70, rack G-1 made', renamed?.name === 'Multi Batch Pill 500' && renamed.nameLower === 'multi batch pill 500' && renamed.sellPrice === 7000 && renamed.defaultRack === 'G-1' && renamed.stock.onHand === 27 + 36 + 6, JSON.stringify(renamed?.stock));
  check('the same old version again → 422, nothing changed', (await owner.put('/products/grid', { products: [{ id: mp?.id, version: mp?.version, company: 'Other' }], batches: [] })).status === 422 && (await ProductModel.findOne({ shopId: shop1, _id: mp?.id }).lean())?.company === 'Generic');
  const shelf = await BatchModel.find({ shopId: shop1, productId: mp?.id }).sort({ batchNumber: 1 }).lean();
  const rackMoves = await MovementModel.find({ shopId: shop1, productId: mp?.id, type: 'RACK_MOVE' }).lean();
  check('the new rack takes the stock along: batches on no rack → G-1, the one on B-9 stays; one rack move each', data<{ moved: number }>(fix).moved === 2 && shelf.map((b) => `${b.batchNumber}:${b.rack}`).join() === '25443288:B-9,25443288-A:G-1,AZ3:G-1' && rackMoves.length === 2 && rackMoves.every((m) => m.quantity === 0 && m.rackFrom === '' && m.rackTo === 'G-1' && m.refType === 'PRODUCT') && rackMoves.find((m) => String(m.batchId) === az2?.id)?.balanceAfter === 36, JSON.stringify([shelf.map((b) => [b.batchNumber, b.rack]), rackMoves]));
  const afterMove = data<{ products: GridProduct[] }>(await owner.get('/products/grid?q=multi%20batch')).products[0];
  check('…and a rack move doesn’t lock a hand-typed batch: AZ3 can still be put right', afterMove?.batches.find((b) => b.batchNumber === 'AZ3')?.editable === true, JSON.stringify(afterMove?.batches));
  check('the same rack again → nothing moves', data<{ moved: number }>(await owner.put('/products/grid', { products: [{ id: mp?.id, version: afterMove?.version, defaultRack: 'G-1' }], batches: [] })).moved === 0);
  const formBody = product({ name: 'Rack Follow Tablet', barcode: '', defaultRack: 'c-1' });
  const formMade = data<{ id: string }>(await owner.post('/products', { ...formBody, stock: { clientRequestId: randomUUID(), batchNumber: 'RF1', expiry: '2028-06', quantity: 30, mrp: 3000, purchaseRate: 2000 } }));
  const formV = data<{ version: number }>(await owner.get(`/products/${formMade.id}`)).version;
  const formSave = await owner.put(`/products/${formMade.id}`, { ...formBody, defaultRack: 'c-2', version: formV });
  const rf1 = await BatchModel.findOne({ shopId: shop1, productId: formMade.id }).lean();
  check('product form: rack C-1 → C-2 moves its stock and says so', formSave.status === 200 && rf1?.rack === 'C-2' && formSave.json.message === 'Rack Follow Tablet saved · stock moved to rack C-2' && (await MovementModel.countDocuments({ shopId: shop1, batchId: rf1._id, type: 'RACK_MOVE', rackFrom: 'C-1', rackTo: 'C-2' })) === 1, JSON.stringify([code(formSave), formSave.json.message, rf1?.rack]));
  const gridClash = await owner.put('/products/grid', { products: [], batches: [{ id: az2?.id, batchNumber: '25443288', expiry: '2028-01' }] });
  check('a fix onto a batch already in stock → 422', gridClash.status === 422, code(gridClash));

  section('18c. Excel import “Correct my stock” — the same file again replaces, never doubles (D133)');
  const { AuditLogModel } = await import('../src/modules/audit/audit.model.js');
  type FixRow = { row: number; errors: string[]; bad: string[][]; warnings: string[]; batch: string; changes: { field: string; from: string; to: string }[] };
  type FixOut = { rows: FixRow[]; summary: { corrections: number; newProducts: number } };
  const strip = { saleUnit: 'STRIP', baseUnit: 'TABLET', pack: '10', category: 'Tablet', gst: '5' };
  const fixFirst = [
    { name: 'Fix Me Tablet', ...strip, batch: 'FM1', expiry: '08/29', quantity: '10', mrp: '40', rate: '30', rack: 'R-7' },
    { name: 'Fix Sold Tablet', ...strip, batch: 'FS1', expiry: '08/29', quantity: '5', mrp: '40', rate: '30', rack: 'R-7' },
    { name: 'Fix Same Tablet', ...strip, batch: 'FX1', expiry: '08/29', quantity: '4', mrp: '40', rate: '30', rack: 'R-7' },
    { name: 'Fix Toy Car', saleUnit: 'PIECE', baseUnit: 'PIECE', pack: '1', category: 'Device', schedule: 'NON_DRUG', gst: '18', hasExpiry: 'No', quantity: '3', mrp: '100', rate: '70' },
  ];
  check('fixFirst import, as the shop did it (add)', (await owner.post('/products/import', { clientRequestId: randomUUID(), dryRun: false, rows: fixFirst })).status === 200);
  const fs1 = await BatchModel.findOne({ shopId: shop1, batchNumber: 'FS1' }).lean();
  const soldOut = await owner.post('/stock/adjustments', { clientRequestId: randomUUID(), type: 'PHYSICAL_COUNT', reason: 'Count', lines: [{ batchId: String(fs1?._id), expected: 50, counted: 48 }] });
  const fixed = [
    { ...fixFirst[0], expiry: '09/29', quantity: '20', mrp: '45' },
    { ...fixFirst[1], quantity: '6' },
    fixFirst[2],
    { ...fixFirst[3], quantity: '5' },
    { ...fixFirst[0], batch: 'FM9', quantity: '2' },
  ];
  const fixDry = data<FixOut>(await owner.post('/products/import', { clientRequestId: randomUUID(), dryRun: true, mode: 'correct', rows: fixed }));
  const [rFm1, rFs1, rFx1, rToy, rFm9] = fixDry.rows;
  check('preview: FM1 shows quantity, MRP and expiry changes', JSON.stringify(rFm1?.changes) === JSON.stringify([{ field: 'quantity', from: '10 STRIP', to: '20 STRIP' }, { field: 'mrp', from: '₹40.00', to: '₹45.00' }, { field: 'expiry', from: 'Aug 2029', to: 'Sep 2029' }]) && rFm1?.errors.length === 0, JSON.stringify(rFm1));
  check('preview: a batch counted after import is locked, on Quantity', soldOut.status === 201 && /adjustment/.test(rFs1?.errors[0] ?? '') && rFs1?.bad[0]?.[0] === 'quantity', JSON.stringify([code(soldOut), rFs1]));
  check('preview: a row the same as stock says so, nothing to change', rFx1?.warnings.some((w) => w.startsWith('Same as your stock')) === true && !rFx1.changes.length && !rFx1.errors.length, JSON.stringify(rFx1));
  check('preview: a no-batch device finds its LOT batch', rToy?.changes[0]?.field === 'quantity' && rToy.changes[0].to === '5 PIECE', JSON.stringify(rToy));
  check('preview: a batch not in stock will be added, and says so', rFm9?.warnings.some((w) => w.startsWith('Not in your stock yet')) === true && rFm9.batch === 'FM9', JSON.stringify(rFm9));
  check('preview counts 2 corrections', fixDry.summary.corrections === 2, JSON.stringify(fixDry.summary));
  const twice = data<FixOut>(await owner.post('/products/import', { clientRequestId: randomUUID(), dryRun: true, mode: 'correct', rows: [fixed[0], fixed[0]] }));
  check('the same batch on two rows → the second is an error', !twice.rows[0]?.errors.length && twice.rows[1]?.errors[0] === 'This batch is on an earlier row too', JSON.stringify(twice.rows));
  check('save with the locked row → 422, nothing changed', (await owner.post('/products/import', { clientRequestId: randomUUID(), dryRun: false, mode: 'correct', rows: fixed })).status === 422 && (await BatchModel.findOne({ shopId: shop1, batchNumber: 'FM1' }).lean())?.quantity === 100);
  const keep = [fixed[0], fixed[2], fixed[3], fixed[4]];
  const fixSave = await owner.post('/products/import', { clientRequestId: randomUUID(), dryRun: false, mode: 'correct', rows: keep });
  const fm1 = await BatchModel.findOne({ shopId: shop1, batchNumber: 'FM1' }).lean();
  const fm1Moves = await MovementModel.find({ shopId: shop1, batchId: fm1?._id, type: { $ne: 'RACK_MOVE' } }).lean();
  check('saved: FM1 is 20 strips, MRP ₹45, Sep 2029; its opening move says 200 too', fixSave.status === 200 && fm1?.quantity === 200 && fm1.initialQuantity === 200 && fm1.mrp === 4500 && fm1.expiryDate.getTime() === monthEndIST(2029, 9).getTime() && fm1Moves.length === 1 && fm1Moves[0]?.quantity === 200 && fm1Moves[0].balanceAfter === 200, JSON.stringify([code(fixSave), fm1, fm1Moves]));
  const fixMe = await ProductModel.findOne({ shopId: shop1, name: 'Fix Me Tablet' }).lean();
  const toy = await BatchModel.find({ shopId: shop1, productId: (await ProductModel.findOne({ shopId: shop1, name: 'Fix Toy Car' }).lean())?._id }).lean();
  check('the new batch FM9 was added; stock 200 + 20 tablets; the device is 5', fixMe?.stock.onHand === 220 && toy.length === 1 && toy[0]?.quantity === 5 && toy[0].batchNumber.startsWith('LOT-'), JSON.stringify([fixMe?.stock, toy.map((b) => [b.batchNumber, b.quantity])]));
  check('the audit says what changed, from the Excel import', (await AuditLogModel.countDocuments({ shopId: shop1, module: 'stock', text: /corrected opening stock of Fix Me Tablet \(Excel import\): expiry changed · quantity 10 STRIP → 20 STRIP · MRP ₹40\.00 → ₹45\.00$/ })) === 1 && (await AuditLogModel.countDocuments({ shopId: shop1, entityName: 'Excel import', text: /2 batches corrected/ })) === 1);
  const again2 = await owner.post('/products/import', { clientRequestId: randomUUID(), dryRun: false, mode: 'correct', rows: keep });
  const fixMe2 = await ProductModel.findOne({ shopId: shop1, name: 'Fix Me Tablet' }).lean();
  check('the same file again in correct mode → nothing doubles, no new batch', again2.status === 200 && fixMe2?.stock.onHand === 220 && (await BatchModel.countDocuments({ shopId: shop1, productId: fixMe2._id })) === 2, JSON.stringify([code(again2), fixMe2?.stock]));

  section('19. Fast product screens, and a new product set up like the last one');
  const queries = (r: Res) => Number(/db;dur=[\d.]+;desc="(\d+) queries"/.exec(r.headers.get('server-timing') ?? '')?.[1] ?? 999);
  const bulk = Array.from({ length: 40 }, (_, i) => ({ name: `Speed Tab ${String(i + 1)}`, saleUnit: 'STRIP', baseUnit: 'TABLET', pack: '10', category: 'Tablet', gst: '5', batch: `SP${String(i)}`, expiry: '08/29', quantity: '5', mrp: '40', rate: '30' }));
  check('40 products with stock imported', (await owner.post('/products/import', { clientRequestId: randomUUID(), dryRun: false, rows: bulk })).status === 200);
  // Month end: every rollup stale and wrong at once.
  await ProductModel.updateMany({ shopId: shop1, name: /^Speed Tab / }, { $set: { 'stock.validUntil': new Date(Date.now() - 60_000), 'stock.status': 'out', 'stock.sellable': 0 } });
  const first40 = await owner.raw('GET', '/products?q=speed%20tab&limit=100');
  const rows40 = data<Product[]>(first40);
  check('all 40 stale rollups put right in one load', rows40.length === 40 && rows40.every((p) => p.stock.status === 'ok' && p.stock.sellable === 50), JSON.stringify(rows40.slice(0, 2).map((p) => p.stock)));
  check(`…in a few queries, not 3 a product (${String(queries(first40))})`, queries(first40) <= 14);
  check('nothing stale is left', (await ProductModel.countDocuments({ shopId: shop1, 'stock.validUntil': { $lt: new Date() } })) === 0);
  const again40 = await owner.raw('GET', '/products?q=speed%20tab&limit=100');
  check(`the next load: the page with its batches in one query (${String(queries(again40))} in all)`, queries(again40) <= 8 && data<Product[]>(again40).length === 40);
  const one = rows40[0]?.id ?? '';
  const detail = await owner.raw('GET', `/products/${one}`);
  check(`a product page reads in one go (${String(queries(detail))})`, detail.status === 200 && queries(detail) <= 8);
  const bts = await owner.raw('GET', `/products/${one}/batches`);
  check(`its batches beside it (${String(queries(bts))})`, bts.status === 200 && data<Batch[]>(bts).length === 1 && queries(bts) <= 7);
  check('an unknown product still → 404', (await owner.get('/products/000000000000000000000000/batches')).status === 404 && (await owner.get('/products/000000000000000000000000/received')).status === 404);
  const defaults = data<{ categoryId: string; from: string; gstRate: number; hsnCode: string; units: { sale: string; salePack: number } }[]>(await owner.get('/products/defaults'));
  const tabDefault = defaults.find((d) => d.categoryId === tablet);
  check('defaults: a Tablet starts like the newest Tablet (GST, HSN, strip of 10)', tabDefault?.from.startsWith('Speed Tab') === true && tabDefault.gstRate === 5 && tabDefault.units.sale === 'STRIP' && tabDefault.units.salePack === 10, JSON.stringify(tabDefault));
  check('one row per category', new Set(defaults.map((d) => d.categoryId)).size === defaults.length);
  check('cashier (can’t add products) → 403', (await cashier.get('/products/defaults')).status === 403);

  await h.close();
  finish();
}

main().catch(crash);
