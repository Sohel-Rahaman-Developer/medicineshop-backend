// v1.78 checks: old sales from the shop's previous software, for reports only — stock, drawer, bill numbers and customers never move.
import { randomUUID } from 'node:crypto';
import { check, crash, finish, section, startHarness, type Res } from './lib/harness';

// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- test helper: the caller names the shape
const data = <T>(r: Res) => r.json.data as T;
const code = (r: Res) => `${r.status} ${r.json.error?.code ?? ''} ${r.json.error?.message ?? ''}`;

const shopBody = (name: string) => ({
  owner: { name: 'Rohit Agarwal', phone: '98300 41122' },
  shop: { name, address: { line1: '14B Park Street', city: 'Kolkata', state: 'West Bengal', pincode: '700016' }, phone: '033 2229 4410', drugLicenseNumber: 'WB/KOL/RLF20B/2021/0418', drugLicenseExpiry: '2031-03', pricingMode: 'MRP_INCLUSIVE' },
  termsVersion: '2026-11',
  agree: true,
});
const units15 = { type: 'COUNT', base: 'TABLET', sale: 'STRIP', salePack: 15, purchase: 'BOX', purchasePack: 10, allowLooseSale: true };

const IST = 5.5 * 60 * 60 * 1000;
const DAY = 86_400_000;
const isoDay = (offset = 0) => new Date(Date.now() + IST + offset * DAY).toISOString().slice(0, 10);
const indian = (iso: string) => iso.split('-').reverse().join('/');

type Line = Record<string, string>;
interface Out { saved: boolean; importId: string | null; summary: { rows: number; bills: number; taxable: number; tax: number; total: number }; errors: { row: number; errors: string[]; bad: string[][] }[] }
type Row = Record<string, string | number | null>;
interface Report { rows: Row[]; total: Row | null; count: number }
interface Gst { outTax: number; salesTaxable: number; sales: { hsn: string; rate: number; taxable: number }[]; b2b: { billNumber: string; gstin: string; taxable: number; cgst: number; sgst: number; igst: number; imported?: boolean }[]; imported: { included: boolean; lines: number } }

async function main() {
  const h = await startHarness();
  const { BatchModel } = await import('../src/modules/stock/batch.model.js');
  const { SaleModel } = await import('../src/modules/sales/sale.model.js');
  const { CustomerModel } = await import('../src/modules/customers/customer.model.js');
  const { CounterModel } = await import('../src/modules/counters/counter.model.js');
  const { AuditLogModel } = await import('../src/modules/audit/audit.model.js');
  const { OldSaleModel } = await import('../src/modules/oldsales/old-sale.model.js');
  const { SubscriptionModel } = await import('../src/modules/subscription/subscription.model.js');

  const owner = await h.signIn('rohit@old1.test');
  const shop1 = data<{ id: string }>(await owner.post('/shops', shopBody('Shri Ram Medical Store'))).id;
  owner.shopId = shop1;
  await SubscriptionModel.updateOne({ shopId: shop1 }, { $set: { maxUsers: 10 } });
  const roles = data<{ id: string; key: string | null }[]>(await owner.get('/roles'));
  const invite = async (email: string, key: string) => {
    await owner.post('/staff', { email, name: email.split('@')[0], roleId: roles.find((r) => r.key === key)?.id });
    const c = await h.signIn(email);
    await c.post(`/invitations/${data<{ id: string }[]>(await c.get('/invitations'))[0]?.id ?? ''}/accept`, { name: email.split('@')[0] });
    c.shopId = shop1;
    return c;
  };
  const cashier = await invite('sunita@old1.test', 'cashier');
  const accountant = await invite('meera@old1.test', 'accountant');
  const cats = data<{ id: string; name: string }[]>(await owner.get('/categories'));
  const dolo = data<{ id: string }>(await owner.post('/products', { name: 'Dolo 650 Tablet', company: 'Micro Labs', salt: 'Paracetamol', strength: '650 mg', categoryId: cats.find((c) => c.name === 'Tablet')?.id, scheduleType: 'OTC', storageType: 'NORMAL', hsnCode: '30049099', gstRate: 12, units: units15, packSize: '', defaultRack: '', reorderLevel: 0, reorderQuantity: 0 })).id;
  await owner.post('/stock/opening', { clientRequestId: randomUUID(), rack: '', productId: dolo, batchNumber: 'DL1', expiry: '2028-12', quantity: 150, mrp: 3000, purchaseRate: 1950 });
  const first = await owner.post('/sales', { clientRequestId: randomUUID(), items: [{ productId: dolo, quantity: 2, unit: 'STRIP' }], payments: [{ mode: 'CASH', amount: 6000 }] });
  check('one MedBox24 bill today (₹60)', first.status === 201, code(first));

  // 45 and 44 days back always sit in an earlier month than today.
  const d1 = isoDay(-45);
  const d2 = isoDay(-44);
  const month = d1.slice(0, 7);
  const good: Line[] = [
    { date: indian(d1), bill: 'A-1', item: 'Dolo 650 Tablet', qty: '2', gst: '12', amount: '67.20', payment: 'GPay' },
    { date: indian(d1), bill: 'A-1', item: 'Vicks Vaporub 25 g', qty: '1', gst: '18%', amount: '165' },
    { date: d2, bill: 'A-2', customer: 'Sen Clinic', gstin: '19aaaca1234b1z5', item: 'Azithral 500 Tablet', hsn: '3004', qty: '10', gst: '12', taxable: '1,050.00', payment: 'udhaar' },
    { date: indian(d2), bill: 'A-3', customer: 'Patil Medicals', gstin: '27AAACA1234B1Z5', item: 'Pan 40 Tablet', gst: '5', amount: '105', taxable: '100' },
  ];
  const send = (rows: Line[], dryRun: boolean, over: Record<string, unknown> = {}, who = owner) => who.post('/old-sales/import', { clientRequestId: randomUUID(), dryRun, fileName: 'marg-sales.xlsx', rows, ...over });
  const before = {
    batches: (await BatchModel.find({ shopId: shop1 }).select('quantity').lean()).map((b) => b.quantity).join(','),
    counters: JSON.stringify(await CounterModel.find({ shopId: shop1 }).select('_id seq').sort({ _id: 1 }).lean()),
    customers: await CustomerModel.countDocuments({ shopId: shop1 }),
  };

  section('1. Template and who may');
  const tpl = await owner.raw('GET', '/old-sales/template');
  check('the template downloads as a spreadsheet', tpl.status === 200 && (tpl.headers.get('content-type') ?? '').includes('spreadsheetml'), String(tpl.status));
  check('cashier can’t download it or import → 403', (await cashier.raw('GET', '/old-sales/template')).status === 403 && (await send(good, true, {}, cashier)).status === 403);
  check('accountant (reports: view) sees the list but can’t import → 403', (await accountant.get('/old-sales/imports')).status === 200 && (await send(good, true, {}, accountant)).status === 403);

  section('2. Check the file: every wrong cell named, nothing saved');
  const bad: Line[] = [
    { date: '31/02/2026', bill: 'B-1', item: 'X', gst: '12', amount: '10' },
    { date: indian(isoDay(2)), bill: 'B-2', item: 'X', gst: '12', amount: '10' },
    { date: indian(d1), bill: '', item: '', gst: '7', amount: '-10' },
    { date: indian(d1), bill: 'B-4', item: 'X', gstin: '19ABC', gst: '12' },
    { date: '15/06/2017', bill: 'B-5', item: 'X', gst: '12', amount: '10' },
    { date: indian(d1), bill: 'B-6', item: 'X', gst: '12', amount: '100', taxable: '120' },
    { date: indian(d1), bill: 'B-7', item: 'X', gst: '12', amount: '10', hsn: '30A', payment: 'barter' },
  ];
  const chk = data<Out>(await send([...good, ...bad], true));
  const errs = (row: number) => chk.errors.find((e) => e.row === row)?.errors ?? [];
  check('4 good rows, 7 rows with problems, row numbers as in the file', chk.summary.rows === 4 && chk.errors.map((e) => e.row).join(',') === '5,6,7,8,9,10,11', JSON.stringify(chk.errors));
  check('31 Feb and a day after today → the date problem', errs(5)[0]?.startsWith('Date “31/02/2026”') === true && errs(6)[0]?.startsWith('Date “') === true);
  check('no bill, no product, GST 7%, a minus amount → four problems on one row', errs(7).length === 4 && errs(7).includes('Bill no. is needed') && errs(7).includes('Product is needed') && errs(7).some((e) => e.startsWith('GST % “7”')) && errs(7).includes('A minus amount: leave returns out of this file'), JSON.stringify(errs(7)));
  const r7 = chk.errors.find((e) => e.row === 7);
  check('…each problem names its columns, same order: bill, item, gst, amount', r7?.bad.map((b) => b.join('+')).join() === 'bill,item,gst,amount', JSON.stringify(r7?.bad));
  check('a bad GSTIN, no amount → both named', errs(8).some((e) => e.startsWith('GSTIN “19ABC”')) && errs(8).includes('Amount is needed (with GST, or before GST)'), JSON.stringify(errs(8)));
  check('before GST came in (1 July 2017) → the date problem', errs(9)[0]?.startsWith('Date “15/06/2017”') === true);
  check('with GST less than before GST → named', errs(10).includes('Amount with GST is less than the amount before GST'), JSON.stringify(errs(10)));
  check('HSN “30A” and Payment “barter” → both named', errs(11).length === 2 && errs(11)[0] === 'HSN “30A”: 4, 6 or 8 digits, like 3004' && errs(11)[1] === 'Payment “barter”: write Cash, UPI, Card, Credit, Cheque or Bank', JSON.stringify(errs(11)));
  const c40 = data<Out>(await send([{ date: indian(d1), bill: 'C-1', item: 'Coca-Cola 300 ml Can', gst: '40', amount: '42' }], true));
  check('GST 40% (since 22 Sep 2025, cold drinks) → fine: ₹30 + ₹12 GST', c40.errors.length === 0 && c40.summary.total === 4200 && c40.summary.tax === 1200, JSON.stringify(c40));
  const notSaved = data<Out>(await send([...good, ...bad], false));
  check('Save with problems left → not saved, nothing written', !notSaved.saved && (await OldSaleModel.countDocuments({ shopId: shop1 })) === 0);
  owner.lang = 'hi';
  const hi = data<Out>(await send([bad[2] ?? {}], true));
  check('hi: the row problems in Hindi', hi.errors[0]?.errors.includes('बिल नंबर ज़रूरी है') === true, JSON.stringify(hi.errors));
  check('hi: the columns stay as keys (the screen marks the same boxes in any language)', hi.errors[0]?.bad.some((b) => b.join() === 'bill') === true && hi.errors[0].bad.length === hi.errors[0].errors.length, JSON.stringify(hi.errors[0]?.bad));
  owner.lang = undefined;

  section('3. Save: GST worked out per line, B2B in or out of the state');
  const okDry = data<Out>(await send(good, true));
  // 67.20 @12% → 60.00 + 7.20; 165 @18% → 139.83 + 25.17; 1050 + 12% = 126; 105 = 100 + 5.
  check('the check adds up: 3 bills, 4 lines, ₹1,513.20 with ₹163.37 GST', okDry.summary.bills === 3 && okDry.summary.rows === 4 && okDry.summary.total === 151_320 && okDry.summary.tax === 16_337 && okDry.summary.taxable === 134_983, JSON.stringify(okDry.summary));
  const rid = randomUUID();
  const saved = await send(good, false, { clientRequestId: rid });
  const s1 = data<Out>(saved);
  check('saved · “3 old bills imported”', saved.status === 200 && s1.saved && saved.json.message === '3 old bills imported' && Boolean(s1.importId), code(saved));
  const again = data<Out>(await send(good, false, { clientRequestId: rid }));
  check('the same request again (a retry) → same import, no second copy', again.importId === s1.importId && (await OldSaleModel.countDocuments({ shopId: shop1 })) === 4);
  const lines = await OldSaleModel.find({ shopId: shop1 }).sort({ billNumber: 1, total: 1 }).lean();
  const a2 = lines.find((l) => l.billNumber === 'A-2');
  const a3 = lines.find((l) => l.billNumber === 'A-3');
  check('A-2 (West Bengal GSTIN, in capitals): ₹63 CGST + ₹63 SGST', a2?.buyerGstin === '19AAACA1234B1Z5' && a2.cgst === 6300 && a2.sgst === 6300 && a2.igst === 0 && a2.quantity === 10, JSON.stringify(a2));
  check('HSN and payment kept, payment in one word: A-2 3004 · Credit; A-1 Dolo UPI; none → empty', a2?.hsnCode === '3004' && a2.paymentMode === 'Credit' && lines.find((l) => l.item.startsWith('Dolo'))?.paymentMode === 'UPI' && a3?.hsnCode === '' && a3.paymentMode === '', JSON.stringify(lines.map((l) => [l.hsnCode, l.paymentMode])));
  check('A-3 (Maharashtra GSTIN): ₹5 IGST', a3?.igst === 500 && a3.cgst === 0 && a3.sgst === 0, JSON.stringify(a3));
  const dup = data<Out>(await send(good, true));
  check('the same bills in another file → “already imported”, row by row', dup.errors.length === 4 && dup.errors[0]?.errors[0] === `Bill A-1 of ${d1} is already imported`, JSON.stringify(dup.errors[0]));

  section('4. Nothing else moved');
  check('stock is the same', (await BatchModel.find({ shopId: shop1 }).select('quantity').lean()).map((b) => b.quantity).join(',') === before.batches);
  check('bill numbers and every other counter are the same', JSON.stringify(await CounterModel.find({ shopId: shop1 }).select('_id seq').sort({ _id: 1 }).lean()) === before.counters);
  check('no customer was made from Sen Clinic or Patil Medicals', (await CustomerModel.countDocuments({ shopId: shop1 })) === before.customers);
  check('no MedBox24 bill was made', (await SaleModel.countDocuments({ shopId: shop1 })) === 1);
  const next = data<{ billNumber: string }>(await owner.post('/sales', { clientRequestId: randomUUID(), items: [{ productId: dolo, quantity: 1, unit: 'STRIP' }], payments: [{ mode: 'CASH', amount: 3000 }] }));
  check('the next MedBox24 bill carries on its own series (…0002)', next.billNumber.endsWith('0002'), next.billNumber);
  check('audit: “imported 3 old bills (₹1,513.20) for reports only”', (await AuditLogModel.countDocuments({ shopId: shop1, text: /imported 3 old bills \(₹1,513\.20\) for reports only/ })) === 1);

  section('5. Reports: marked Imported; GST only when ticked');
  const range = `from=${isoDay(-50)}&to=${isoDay()}`;
  const reg = data<Report>(await owner.get(`/reports/r/sales-register?${range}`));
  const imp = reg.rows.filter((r) => r.status === 'Imported');
  check('sales register: 3 Imported bills beside the 2 of MedBox24; total ₹1,513.20 + ₹90', imp.length === 3 && reg.rows.length === 5 && reg.total?.total === 151_320 + 9000 && imp.find((r) => r.bill === 'A-1')?.items === 2 && imp.find((r) => r.bill === 'A-2')?.customer === 'Sen Clinic', JSON.stringify(reg.rows));
  const old = data<Report>(await owner.get(`/reports/r/old-sales?${range}`));
  check('Imported sales report: 4 lines, ₹1,513.20; HSN and payment columns (— when not given)', old.count === 4 && old.total?.total === 151_320 && old.total.tax === 16_337 && old.rows.some((r) => r.bill === 'A-2' && r.hsn === '3004' && r.pay === 'Credit') && old.rows.some((r) => r.bill === 'A-3' && r.hsn === '—' && r.pay === '—'), JSON.stringify(old.rows));
  const g0 = data<Gst>(await owner.get(`/reports/gst?month=${month}`));
  check(`GST ${month} without the tick: nothing counted, 4 imported lines offered`, g0.outTax === 0 && g0.b2b.length === 0 && !g0.imported.included && g0.imported.lines === 4, JSON.stringify({ o: g0.outTax, i: g0.imported }));
  const g1 = data<Gst>(await owner.get(`/reports/gst?month=${month}&imported=1`));
  check('with the tick: ₹163.37 GST on ₹1,349.83, two B2B bills marked imported (A-3 as IGST)', g1.outTax === 16_337 && g1.salesTaxable === 134_983 && g1.b2b.length === 2 && g1.b2b.every((b) => b.imported) && g1.b2b.find((b) => b.billNumber === 'A-3')?.igst === 500, JSON.stringify(g1.b2b));
  const gs = data<Report>(await owner.get(`/reports/r/gst-sales?from=${month}-01&to=${d2}&imported=1`));
  check('GST sales summary with the tick: A-2 under HSN 3004 (₹1,050), the rest by rate with no HSN (—), ₹1,349.83 in all', gs.total?.taxable === 134_983 && gs.rows.some((r) => r.hsn === '3004' && r.rate === 12 && r.taxable === 105_000) && gs.rows.filter((r) => r.hsn !== '3004').every((r) => r.hsn === '—'), JSON.stringify(gs.rows));
  check('…without it: empty', data<Report>(await owner.get(`/reports/r/gst-sales?from=${month}-01&to=${d2}`)).count === 0);
  const an = data<{ trend: { day: string; sales: number; imported: number }[] }>(await owner.get(`/reports/analytics?tab=sales&${range}`));
  check('sales chart: ₹1,513.20 imported beside ₹90 of MedBox24, apart', an.trend.reduce((x, d) => x + d.imported, 0) === 151_320 && an.trend.reduce((x, d) => x + d.sales, 0) === 9000, JSON.stringify(an.trend.filter((d) => d.imported)));

  section('6. One file in two parts, the list, take it out');
  const part1 = data<Out>(await send([{ date: indian(d1), bill: 'C-1', item: 'ORS', gst: '5', amount: '21' }], false));
  const part2 = await send([{ date: indian(d1), bill: 'C-1', item: 'Crocin', gst: '12', amount: '33.60' }], false, { importId: part1.importId });
  check('the second part of the same bill joins the first import', part2.status === 200 && data<Out>(part2).importId === part1.importId, code(part2));
  const list = data<{ id: string; rows: number; total: number; fileName: string; by: string }[]>(await owner.get('/old-sales/imports'));
  check('imports list: newest first · 2 rows ₹54.60, then 4 rows ₹1,513.20', list.length === 2 && list[0]?.rows === 2 && list[0].total === 5460 && list[1]?.rows === 4 && list[1].fileName === 'marg-sales.xlsx' && list[1].by === 'Rohit Agarwal', JSON.stringify(list));
  check('cashier can’t take it out → 403', (await cashier.del(`/old-sales/imports/${s1.importId ?? ''}`)).status === 403);
  const other = await h.signIn('kakoli@old2.test');
  other.shopId = data<{ id: string }>(await other.post('/shops', shopBody('Kakoli Pharmacy'))).id;
  check('another shop: an empty list, and taking it out → 404', data<unknown[]>(await other.get('/old-sales/imports')).length === 0 && (await other.del(`/old-sales/imports/${s1.importId ?? ''}`)).status === 404);
  const del = await owner.del(`/old-sales/imports/${s1.importId ?? ''}`);
  check('owner takes the first file out → its 4 rows gone, the other file stays', del.status === 200 && data<{ rows: number }>(del).rows === 4 && (await OldSaleModel.countDocuments({ shopId: shop1 })) === 2, code(del));
  check('…the register now shows only C-1 as Imported', data<Report>(await owner.get(`/reports/r/sales-register?${range}`)).rows.filter((r) => r.status === 'Imported').map((r) => r.bill).join() === 'C-1');
  check('…and the same file can come in again', data<Out>(await send(good, true)).errors.length === 0);
  check('audit: removed, with the rows and money', (await AuditLogModel.countDocuments({ shopId: shop1, text: /removed imported old sales: marg-sales\.xlsx · 4 rows · ₹1,513\.20/ })) === 1);

  await h.close();
  finish();
}

main().catch(crash);
