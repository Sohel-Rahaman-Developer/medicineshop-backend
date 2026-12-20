import writeXlsxFile from 'write-excel-file/node';
import { Types, type ClientSession } from 'mongoose';
import { z } from 'zod';
import { AppError } from '../../core/errors';
import { once } from '../../core/idempotency';
import type { TenantContext } from '../../core/middleware/tenant';
import { clientRequestId } from '../../core/zod';
import { istIsoDay } from '../../utils/date';
import { GSTIN_RE } from '../../utils/india';
import { inr } from '../../utils/money';
import { audit } from '../audit/audit.model';
import { exGst } from '../products/products.import';
import { ShopModel } from '../shops/shop.model';
import type { Actor } from '../user/actor';
import { OldSaleImportModel, OldSaleModel } from './old-sale.model';

const cell = z.union([z.string().max(200), z.number()]).optional().transform((v) => (v === undefined ? '' : String(v).trim().replace(/\s+/g, ' ')));
const rowSchema = z.object({ date: cell, bill: cell, customer: cell, gstin: cell, item: cell, hsn: cell, qty: cell, gst: cell, amount: cell, taxable: cell, payment: cell }).strict();
export const oldSalesImportSchema = z
  .object({
    clientRequestId,
    dryRun: z.boolean(),
    fileName: z.string().trim().max(120).default(''),
    importId: z.string().regex(/^[a-f\d]{24}$/i).optional(),
    rows: z.array(rowSchema).min(1, 'The file has no rows').max(1000, 'Send at most 1000 rows at a time'),
  })
  .strict();
export type OldSalesImportInput = z.infer<typeof oldSalesImportSchema>;
type Row = z.infer<typeof rowSchema>;

const IST = 5.5 * 60 * 60 * 1000;
const DAY = 24 * 60 * 60 * 1000;
const GST_START = Date.UTC(2017, 6, 1);
// 40% since 22 Sep 2025 (cold drinks, tobacco); 12 and 28 stay for bills before it.
export const OLD_GST_RATES = [0, 0.25, 3, 5, 12, 18, 28, 40];

/** "2026-04-03", "03/04/2026", "3-4-26", "03.04.2026" → noon IST that day; day first, as Indian registers write it. */
export function parseDay(v: string, now = new Date()): Date | null {
  let y: number, m: number, d: number;
  let x = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(v);
  if (x) [y, m, d] = [Number(x[1]), Number(x[2]), Number(x[3])];
  else {
    x = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2}|\d{4})$/.exec(v);
    if (!x) return null;
    [d, m, y] = [Number(x[1]), Number(x[2]), x[3]?.length === 2 ? 2000 + Number(x[3]) : Number(x[3])];
  }
  const utc = Date.UTC(y, m - 1, d);
  const back = new Date(utc);
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== m - 1 || back.getUTCDate() !== d) return null;
  if (utc < GST_START || utc - IST > now.getTime()) return null;
  return new Date(utc + 12 * 60 * 60 * 1000 - IST);
}

/** Old registers write the mode many ways; the report shows one of these. */
const PAY: [RegExp, string][] = [
  [/^(cash|nagad)$/, 'Cash'],
  [/^(upi|gpay|google pay|phonepe|phone pe|paytm|bhim)$/, 'UPI'],
  [/^(card|debit card|credit card|pos|swipe)$/, 'Card'],
  [/^(credit|udhaar|udhar|due|on credit|khata)$/, 'Credit'],
  [/^(cheque|check|chq)$/, 'Cheque'],
  [/^(bank|neft|rtgs|imps|bank transfer)$/, 'Bank'],
];
export const payOf = (v: string) => PAY.find(([re]) => re.test(v.toLowerCase()))?.[1] ?? null;

/** "1,234.50", "₹30", "-12" → paise (sign kept); anything else null. */
function money(v: string): number | null {
  const s = v.replace(/[₹,\s]/g, '').replace(/^Rs\.?/i, '');
  if (!/^-?\d+(\.\d{1,2})?$/.test(s)) return null;
  return Math.round(Number(s) * 100);
}

type Line = { billNumber: string; billDate: Date; customerName: string; buyerGstin: string; item: string; hsnCode: string; paymentMode: string; quantity: number | null; gstRate: number; taxable: number; cgst: number; sgst: number; igst: number; total: number };
/** `bad`: the columns each error is about, in the same order (the screen marks them in any language). */
type Checked = { row: number; errors: string[]; bad: string[][]; line: Line | null };

function check(r: Row, i: number, shopState: string, now: Date): Checked {
  const errors: string[] = [];
  const bad: string[][] = [];
  const fail = (keys: string[], text: string) => {
    errors.push(text);
    bad.push(keys);
  };
  const billDate = parseDay(r.date, now);
  if (!r.date) fail(['date'], 'Date is needed');
  else if (!billDate) fail(['date'], `Date “${r.date}”: write it like 03/04/2026, from 1 July 2017 to today`);
  if (!r.bill) fail(['bill'], 'Bill no. is needed');
  else if (r.bill.length > 40) fail(['bill'], 'Bill no. is at most 40 characters');
  if (!r.item) fail(['item'], 'Product is needed');
  const hsnCode = r.hsn.replace(/\s/g, '');
  if (hsnCode && !(/^\d+$/.test(hsnCode) && [4, 6, 8].includes(hsnCode.length))) fail(['hsn'], `HSN “${r.hsn}”: 4, 6 or 8 digits, like 3004`);
  const paymentMode = r.payment ? payOf(r.payment) : '';
  if (paymentMode === null) fail(['payment'], `Payment “${r.payment}”: write Cash, UPI, Card, Credit, Cheque or Bank`);
  const gstin = r.gstin.toUpperCase();
  if (gstin && !GSTIN_RE.test(gstin)) fail(['gstin'], `GSTIN “${r.gstin}” looks wrong — 15 characters, like 19ABCDE1234F1Z5`);
  const gstRate = Number(r.gst.replace(/%$/, '').trim());
  if (!r.gst || !OLD_GST_RATES.includes(gstRate)) fail(['gst'], `GST % “${r.gst}”: write 0, 5, 12, 18, 28 or 40`);
  let quantity: number | null = null;
  if (r.qty) {
    const q = Number(r.qty.replace(/,/g, ''));
    if (!Number.isFinite(q) || q <= 0 || q > 1_000_000) fail(['qty'], `Qty “${r.qty}” is not a number above 0`);
    else quantity = Math.round(q * 1000) / 1000;
  }
  const amount = r.amount ? money(r.amount) : null;
  const taxableIn = r.taxable ? money(r.taxable) : null;
  if (r.amount && amount === null) fail(['amount'], `Amount “${r.amount}” is not a rupee amount`);
  if (r.taxable && taxableIn === null) fail(['taxable'], `Amount before GST “${r.taxable}” is not a rupee amount`);
  if (!r.amount && !r.taxable) fail(['amount', 'taxable'], 'Amount is needed (with GST, or before GST)');
  if ((amount ?? 0) < 0 || (taxableIn ?? 0) < 0) fail((amount ?? 0) < 0 ? ['amount'] : ['taxable'], 'A minus amount: leave returns out of this file');
  if ((amount ?? 0) > 1_000_000_000 || (taxableIn ?? 0) > 1_000_000_000) fail((amount ?? 0) > 1_000_000_000 ? ['amount'] : ['taxable'], 'Amount is too large');
  if (errors.length || !billDate) return { row: i + 1, errors, bad, line: null };
  const rate = gstRate;
  const taxable = taxableIn ?? exGst(amount ?? 0, rate);
  const total = amount ?? taxable + Math.round((taxable * rate) / 100);
  const tax = total - taxable;
  if (tax < 0) {
    fail(['amount', 'taxable'], 'Amount with GST is less than the amount before GST');
    return { row: i + 1, errors, bad, line: null };
  }
  // Another state's GSTIN pays IGST; everyone else CGST + SGST.
  const inter = Boolean(gstin && shopState && gstin.slice(0, 2) !== shopState);
  const half = Math.floor(tax / 2);
  return {
    row: i + 1,
    errors: [],
    bad: [],
    line: { billNumber: r.bill, billDate, customerName: r.customer.slice(0, 80), buyerGstin: gstin, item: r.item.slice(0, 120), hsnCode, paymentMode: paymentMode ?? '', quantity, gstRate: rate, taxable, cgst: inter ? 0 : half, sgst: inter ? 0 : tax - half, igst: inter ? tax : 0, total },
  };
}

const dayKey = (d: Date) => istIsoDay(d);

type Summary = { rows: number; bills: number; from: Date | null; to: Date | null; taxable: number; tax: number; total: number };
type ImportOut = { saved: boolean; importId: string | null; summary: Summary; errors: { row: number; errors: string[]; bad: string[][] }[] };
/** A save that found problems: nothing is written and the retry key stays free. */
class NotSaved extends Error {
  constructor(readonly out: ImportOut) {
    super('not saved');
  }
}

async function evaluate(t: TenantContext, input: OldSalesImportInput, now: Date, session: ClientSession | null) {
  const shop = await ShopModel.findOne({ _id: t.shopId }).select('address.stateCode').session(session).lean();
  const state = shop?.address?.stateCode ?? '';
  const checked = input.rows.map((r, i) => check(r, i, state, now));
  const lines = checked.flatMap((c) => (c.line ? [c.line] : []));
  const importId = input.importId ? new Types.ObjectId(input.importId) : null;
  if (importId && !(await OldSaleImportModel.exists({ shopId: t.shopId, _id: importId }).session(session))) throw AppError.notFound('Import not found');
  // A bill already brought in by an earlier file (same number, same day) is not taken twice.
  const earlier = await OldSaleModel.find({ shopId: t.shopId, billNumber: { $in: [...new Set(lines.map((l) => l.billNumber))] }, ...(importId ? { importId: { $ne: importId } } : {}) }).select('billNumber billDate').session(session).lean();
  const seen = new Set(earlier.map((e) => `${e.billNumber}|${dayKey(e.billDate)}`));
  for (const c of checked) {
    const { line, errors, bad } = c;
    if (!line || !seen.has(`${line.billNumber}|${dayKey(line.billDate)}`)) continue;
    bad.push(['bill', 'date']);
    errors.push(`Bill ${line.billNumber} of ${dayKey(line.billDate)} is already imported`);
    c.line = null;
  }
  const good = checked.flatMap((c) => (c.line ? [c.line] : []));
  const days = good.map((l) => l.billDate.getTime());
  const summary: Summary = {
    rows: good.length,
    bills: new Set(good.map((l) => `${l.billNumber}|${dayKey(l.billDate)}`)).size,
    from: days.length ? new Date(Math.min(...days)) : null,
    to: days.length ? new Date(Math.max(...days)) : null,
    taxable: good.reduce((s, l) => s + l.taxable, 0),
    tax: good.reduce((s, l) => s + l.cgst + l.sgst + l.igst, 0),
    total: good.reduce((s, l) => s + l.total, 0),
  };
  return { importId, good, summary, errors: checked.filter((c) => c.errors.length).map((c) => ({ row: c.row, errors: c.errors, bad: c.bad })) };
}

/** Checks every row; saves only when asked and nothing is wrong. Chunks of one file share the importId the first one made. */
export async function importOldSales(t: TenantContext, actor: Actor, input: OldSalesImportInput, ip?: string, now = new Date()): Promise<ImportOut> {
  if (input.dryRun) {
    const e = await evaluate(t, input, now, null);
    return { saved: false, importId: input.importId ?? null, summary: e.summary, errors: e.errors };
  }
  try {
    const { result } = await once(t.shopId, 'old-sales', input.clientRequestId, async (session): Promise<ImportOut> => {
      const e = await evaluate(t, input, now, session);
      if (e.errors.length) throw new NotSaved({ saved: false, importId: input.importId ?? null, summary: e.summary, errors: e.errors });
      const { summary } = e;
      let id = e.importId;
      if (id) await OldSaleImportModel.updateOne({ shopId: t.shopId, _id: id }, { $inc: { rows: summary.rows, total: summary.total }, $min: { from: summary.from }, $max: { to: summary.to } }, { session });
      else {
        const [made] = await OldSaleImportModel.create([{ shopId: t.shopId, fileName: input.fileName, rows: summary.rows, total: summary.total, from: summary.from, to: summary.to, createdBy: new Types.ObjectId(actor.id), createdByName: actor.name }], { session });
        if (!made) throw AppError.internal();
        id = made._id;
      }
      await OldSaleModel.insertMany(e.good.map((l) => ({ ...l, shopId: t.shopId, importId: id })), { session });
      await audit({ shopId: t.shopId, userId: actor.id, userName: actor.name, action: 'create', module: 'sales', entityId: String(id), entityName: input.fileName || 'Old sales', text: `${actor.name} imported ${String(summary.bills)} old bills (${inr(summary.total)}) for reports only`, ip }, session);
      return { saved: true, importId: String(id), summary, errors: [] };
    });
    return result;
  } catch (err) {
    if (err instanceof NotSaved) return err.out;
    throw err;
  }
}

export async function listImports(t: TenantContext) {
  const rows = await OldSaleImportModel.find({ shopId: t.shopId }).sort({ createdAt: -1 }).limit(50).lean();
  return rows.map((r) => ({ id: String(r._id), fileName: r.fileName, rows: r.rows, from: r.from ?? null, to: r.to ?? null, total: r.total, by: r.createdByName, at: (r as { createdAt?: Date }).createdAt ?? null }));
}

export async function removeImport(t: TenantContext, actor: Actor, id: string, ip?: string) {
  const imp = await OldSaleImportModel.findOne({ shopId: t.shopId, _id: new Types.ObjectId(id) }).lean();
  if (!imp) throw AppError.notFound('Import not found');
  const { deletedCount } = await OldSaleModel.deleteMany({ shopId: t.shopId, importId: imp._id });
  await OldSaleImportModel.deleteOne({ shopId: t.shopId, _id: imp._id });
  await audit({ shopId: t.shopId, userId: actor.id, userName: actor.name, action: 'delete', module: 'sales', entityId: id, entityName: imp.fileName || 'Old sales', text: `${actor.name} removed imported old sales: ${imp.fileName || 'a file'} · ${String(deletedCount)} rows · ${inr(imp.total)}`, ip });
  return { rows: deletedCount };
}

/** For the reports: old sales in a range, one shop or a GSTIN family. */
export const oldSalesIn = (shopId: Types.ObjectId | { $in: Types.ObjectId[] }, from: Date, to: Date) => ({ shopId, billDate: { $gte: from, $lt: new Date(to.getTime() + DAY) } });

export const OLD_COLUMNS: [string, number][] = [
  ['Date', 14], ['Bill no.', 14], ['Customer', 24], ['Customer GSTIN', 20], ['Product', 34], ['HSN', 10], ['Qty', 8], ['GST %', 8], ['Amount with GST', 16], ['Amount before GST', 18], ['Payment', 12],
];
const HOW_TO: [string, string, string][] = [
  ['Date', 'Yes', 'The bill date, like 03/04/2026 (day/month/year).'],
  ['Bill no.', 'Yes', 'The bill number from your old software. Every line of one bill has the same number.'],
  ['Customer', 'No', 'The customer or shop name. Empty = walk-in.'],
  ['Customer GSTIN', 'No', 'Only for a business buyer with GST. It shows in the B2B part of the GST report.'],
  ['Product', 'Yes', 'The medicine or item name, as on the bill.'],
  ['HSN', 'No', 'The HSN code, 4, 6 or 8 digits (medicines are mostly 3004). With it, the GST report’s HSN summary shows these sales under their code.'],
  ['Qty', 'No', 'How many were sold on that line.'],
  ['GST %', 'Yes', 'The rate on the bill that day: 0, 5, 12, 18, 28 or 40 (40 since 22 Sep 2025, like cold drinks).'],
  ['Amount with GST', 'One of the two', 'The line total the customer paid, GST included.'],
  ['Amount before GST', 'One of the two', 'The taxable value. With both amounts, GST = the difference.'],
  ['Payment', 'No', 'Cash, UPI, Card, Credit (udhaar), Cheque or Bank. Shown in the Imported sales report.'],
  ['', '', ''],
  ['Note', '', 'Old sales are for reports only: they never change stock, the cash drawer, day close or your MedBox24 bill numbers.'],
  ['Note', '', 'Leave out returns and cancelled bills. The GST report counts imported sales only when you tick “Include imported sales”.'],
];

// Grey header = may stay empty; green = needed (one of the two amounts).
const OPTIONAL = ['Customer', 'Customer GSTIN', 'HSN', 'Qty', 'Payment'];

export async function oldSalesTemplate(now = new Date()): Promise<Buffer> {
  const head = OLD_COLUMNS.map(([value]) => ({ value, fontWeight: 'bold' as const, backgroundColor: OPTIONAL.includes(value) ? '#E7E7E7' : '#8FD3A8' }));
  const columns = OLD_COLUMNS.map(([, width]) => ({ width }));
  const text = (value: string) => ({ value, type: String, format: '@' });
  const d = (back: number) => { const x = new Date(now.getTime() - back * DAY + IST); return `${String(x.getUTCDate()).padStart(2, '0')}/${String(x.getUTCMonth() + 1).padStart(2, '0')}/${String(x.getUTCFullYear())}`; };
  const sample = [
    [d(40), 'A-1021', '', '', 'Dolo 650 Tablet', '3004', '2', '12', '67.20', '', 'Cash'],
    [d(40), 'A-1021', '', '', 'Vicks Vaporub 25 g', '3004', '1', '18', '165.00', '', 'Cash'],
    [d(39), 'A-1022', 'Sen Clinic', '19AAACA1234B1Z5', 'Azithral 500 Tablet', '3004', '10', '12', '', '1050.00', 'Credit'],
  ].map((r) => r.map(text));
  const bold = (value: string) => ({ value, fontWeight: 'bold' as const });
  return writeXlsxFile([
    { sheet: 'Your old sales', data: [head, ...Array.from({ length: 200 }, () => OLD_COLUMNS.map(() => text('')))], columns, stickyRowsCount: 1 },
    { sheet: 'Sample', data: [head, ...sample], columns, stickyRowsCount: 1 },
    { sheet: 'How to fill', data: [[bold('Column'), bold('Needed?'), bold('What to write')], ...HOW_TO.map((r) => r.map((value) => ({ value })))], columns: [{ width: 22 }, { width: 16 }, { width: 110 }] },
  ]).toBuffer();
}
