import writeXlsxFile from 'write-excel-file/node';
import { getOrderOfSiblings, insertElementMarkupAccordingToOrderOfSiblings, sanitizeAttributeValue } from 'write-excel-file/utility';
import { Schema, Types, model, type ClientSession } from 'mongoose';
import { z } from 'zod';
import { AppError } from '../../core/errors';
import { once } from '../../core/idempotency';
import type { TenantContext } from '../../core/middleware/tenant';
import { clientRequestId } from '../../core/zod';
import { istYmd, monthEndIST, monthLabel } from '../../utils/date';
import { ALL_UNITS, UNITS, UNIT_TYPES, fromBase, salePack as packOf, toUnits, unitsProblem, type UnitType, type Units, type UnitsInput } from '../../utils/units';
import { type AuditEntry, audit, auditMany } from '../audit/audit.model';
import { CategoryModel, categoryKey } from '../categories/category.model';
import { RackModel } from '../racks/rack.model';
import { ShopModel } from '../shops/shop.model';
import { lotOf } from '../stock/stock.domain';
import { openingOf, receiveBatches } from '../stock/stock.service';
import { ensureRacks, refreshRollups } from '../stock/stock.ledger';
import type { Actor } from '../user/actor';
import { BatchModel } from '../stock/batch.model';
import { MovementModel } from '../stock/movement.model';
import { ProductModel, SCHEDULE_TYPES } from './product.model';
import { LOCKED_WHY, correctBatches, type BatchEdit } from './products.grid';
import { inr } from '../../utils/money';
import { ratesOf } from '../tax/tax.service';
import { duplicateOf, saltKeyOf, searchKeyOf, seesCost, sellChange } from './products.service';
import { TEXT_MAX } from './products.validation';

// Long text is a row error (TEXT_MAX) so the rest of the file still shows; this cap only stops junk.
const cell = z.union([z.string().max(2000), z.number()]).optional().transform((v) => (v === undefined ? '' : String(v).trim().replace(/\s+/g, ' ')));

const rowSchema = z
  .object({
    name: cell, company: cell, salt: cell, strength: cell, category: cell, schedule: cell, gst: cell, hsn: cell, barcode: cell,
    baseUnit: cell, saleUnit: cell, pack: cell, purchaseUnit: cell, purchasePack: cell, storage: cell, hasExpiry: cell,
    batch: cell, expiry: cell, quantity: cell, mrp: cell, rate: cell, rateWithGst: cell, sellPrice: cell, minPrice: cell, rack: cell,
  })
  .strict();

export const importSchema = z
  // correct: a row whose batch is already in stock (hand-typed, untouched) replaces its numbers instead of adding to them.
  .object({ clientRequestId, dryRun: z.boolean(), mode: z.enum(['add', 'correct']).default('add'), rows: z.array(rowSchema).min(1, 'The file has no rows').max(200, 'Send at most 200 rows at a time') })
  .strict();
export type ImportInput = z.infer<typeof importSchema>;
type Row = z.infer<typeof rowSchema>;

const CATEGORY_BY_BASE: Record<string, string> = { TABLET: 'Tablet', CAPSULE: 'Capsule', BOTTLE: 'Syrup', VIAL: 'Injection', TUBE: 'Ointment', GM: 'Ayurvedic' };
const LONG_TEXT: [keyof typeof TEXT_MAX, string][] = [['name', 'Product name'], ['company', 'Company'], ['salt', 'Salt / composition'], ['strength', 'Strength']];
const MAX_PAISE = 1_000_000_000;
const MAX_QTY = 10_000_000;

// Excel reads a typed 02/31 as 1931 (two-digit years 30–99 go to the 1900s); no expiry is ever in that range.
const centuryFix = (year: number) => (year >= 1930 && year <= 1999 ? year + 100 : year);

/** "12/26", "12/2026", "12-2026" or "2026-12" → month end IST. */
function parseExpiry(v: string): Date | null {
  let m = /^(\d{1,2})[/-](\d{2}|\d{4})$/.exec(v);
  if (m) {
    const month = Number(m[1]);
    const year = m[2]?.length === 2 ? 2000 + Number(m[2]) : centuryFix(Number(m[2]));
    return month >= 1 && month <= 12 ? monthEndIST(year, month) : null;
  }
  m = /^(\d{4})-(\d{1,2})$/.exec(v);
  if (m) {
    const month = Number(m[2]);
    return month >= 1 && month <= 12 ? monthEndIST(centuryFix(Number(m[1])), month) : null;
  }
  return null;
}

/** "30", "30.5", "₹1,234.50" → paise. */
function rupees(v: string): number | null {
  const [whole = '', frac = '', extra] = v.replace(/[₹,\s]/g, '').split('.');
  if (extra !== undefined || !/^\d+$/.test(whole) || !/^\d{0,2}$/.test(frac)) return null;
  return Number(whole) * 100 + Number(frac.padEnd(2, '0'));
}

/** A price with GST → the price before it, paise rounded: 2352 at 12% → 2100. */
export const exGst = (withGst: number, gstRate: number) => Math.round((withGst * 100) / (100 + gstRate));

const unitTypeOf = (u: string): UnitType | undefined => UNIT_TYPES.find((t) => UNITS[t].includes(u));

interface Plan {
  row: number;
  name: string;
  product: 'existing' | 'new';
  productId?: Types.ObjectId;
  draft?: Record<string, unknown>;
  /** The product's sell price from now on, paise per sale unit; undefined = keep. */
  sellPrice?: number;
  /** null: a product-only row — stock comes later (Add stock or a purchase). */
  stock: { batchNumber: string; expiry: Date; quantity: number; mrp: number; minPrice: number | null; purchaseRate: number; rack: string } | null;
  /** Correct mode: the batch in stock this row puts right. */
  fix?: BatchEdit;
  changes: { field: 'quantity' | 'mrp' | 'expiry' | 'rate'; from: string; to: string }[];
  quantityLabel: string;
  errors: string[];
  bad: string[][];
  warnings: string[];
}

type Mode = ImportInput['mode'];
const LOT = 'LOT-';

async function plan(t: TenantContext, rows: Row[], mode: Mode, session?: ClientSession): Promise<Plan[]> {
  const shop = await ShopModel.findById(t.shopId).select('settings.tax.defaultGstRate').lean();
  const defaultGst = shop?.settings.tax?.defaultGstRate ?? 5;
  const rates = (await ratesOf(t, session)).map((r) => r.rate);
  const cats = await CategoryModel.find({ shopId: t.shopId }).select('name key').lean();
  const catByKey = new Map(cats.map((c) => [c.key, c]));
  const names = [...new Set(rows.map((r) => r.name.toLowerCase()).filter(Boolean))];
  const existing = await ProductModel.find({ shopId: t.shopId, nameLower: { $in: names } }).select('name nameLower units isActive scheduleType noExpiry sellPrice gstRate').session(session ?? null).lean();
  const lotDay = istYmd(new Date());
  const byName = new Map(existing.map((p) => [p.nameLower, p]));
  const codes = rows.filter((r) => r.barcode && !byName.has(r.name.toLowerCase())).map((r) => r.barcode);
  const takenCodes = new Set((await ProductModel.find({ shopId: t.shopId, barcode: { $in: codes } }).select('barcode').session(session ?? null).lean()).map((p) => p.barcode));
  const newUnits = new Map<string, string>();
  // Correct mode: the batches of the products named, and how many stock moves each has had (one read each).
  const knownIds = mode === 'correct' ? existing.map((p) => p._id) : [];
  const stockOf = knownIds.length ? await BatchModel.find({ shopId: t.shopId, productId: { $in: knownIds }, status: { $ne: 'returned' } }).select('productId batchNumber batchNumberUpper expiryDate quantity initialQuantity mrp purchaseRate source status').session(session ?? null).lean() : [];
  const moveCount = new Map((stockOf.length ? await MovementModel.aggregate<{ _id: Types.ObjectId; n: number }>([{ $match: { shopId: t.shopId, batchId: { $in: stockOf.map((b) => b._id) }, type: { $ne: 'RACK_MOVE' } } }, { $group: { _id: '$batchId', n: { $sum: 1 } } }]).session(session ?? null) : []).map((m) => [String(m._id), m.n]));
  const cost = seesCost(t);
  const usedBatches = new Set<string>();

  return rows.map((r, i) => {
    const errors: string[] = [];
    const warnings: string[] = [];
    // The columns each problem is about, in the same order: the screen marks them in any language.
    const bad: string[][] = [];
    const fail = (keys: string[], text: string) => {
      errors.push(text);
      bad.push(keys);
    };
    if (!r.name) fail(['name'], 'Product name is missing');
    for (const [key, label] of LONG_TEXT) {
      const max = TEXT_MAX[key];
      if (r[key].length > max) fail([key], `${label} is at most ${String(max)} characters`);
    }
    const known = byName.get(r.name.toLowerCase());
    if (known && !known.isActive) fail(['name'], `${known.name} is deactivated`);

    let units: UnitsInput | null = null;
    let draft: Record<string, unknown> | undefined;
    const no = /^(n|no|false|0|none|never)$/i.test(r.hasExpiry);
    if (r.hasExpiry && !no && !/^(y|yes|true|1)$/i.test(r.hasExpiry)) fail(['hasExpiry'], 'Has expiry is Yes or No');
    let scheduleOf = known?.scheduleType ?? 'OTC';
    let gstOf = known?.gstRate ?? defaultGst;
    const noExpiry = known ? known.noExpiry : no;
    if (!known && r.name) {
      const sale = r.saleUnit.toUpperCase() || 'PIECE';
      const pack = r.pack ? Number(r.pack) : 1;
      const base = r.baseUnit.toUpperCase() || (pack === 1 ? sale : '');
      if (!r.saleUnit && !r.baseUnit) warnings.push('New product sold as single PIECE — check its units after import');
      if (!Number.isInteger(pack) || pack < 1) fail(['pack'], 'Units per sale unit must be a whole number');
      else if (!base) fail(['baseUnit'], 'Base unit is needed when one sale unit holds more than one (e.g. TABLET)');
      else if (!ALL_UNITS.includes(sale) || !ALL_UNITS.includes(base)) fail(['saleUnit', 'baseUnit'], `Unknown unit — use one of ${ALL_UNITS.join(', ')}`);
      else {
        const type = unitTypeOf(base) ?? 'COUNT';
        const purchase = r.purchaseUnit.toUpperCase() || sale;
        const pPack = purchase === sale ? 1 : Number(r.purchasePack || '0');
        if (!ALL_UNITS.includes(purchase)) fail(['purchaseUnit'], `Unknown purchase unit — use one of ${ALL_UNITS.join(', ')}`);
        units = { type, base, sale, salePack: pack, purchase, purchasePack: pPack, allowLooseSale: base !== sale };
        const problem = unitsProblem(units);
        if (problem) fail(['saleUnit', 'baseUnit', 'pack', 'purchaseUnit', 'purchasePack'], problem);
      }
      const catName = r.category || CATEGORY_BY_BASE[base] || 'FMCG';
      const cat = catByKey.get(categoryKey(catName));
      if (!cat) fail(['category'], `Category “${r.category}” doesn’t exist — ask for it in Settings → Inventory (MedBox24 adds it for every shop) or leave it blank`);
      const schedule = (r.schedule.toUpperCase().replace(/^SCHEDULE\s*/, '').replace(/[\s-]/g, '_') || 'OTC') as (typeof SCHEDULE_TYPES)[number];
      if (!SCHEDULE_TYPES.includes(schedule)) fail(['schedule'], 'Schedule is OTC, H, H1, X or NON_DRUG');
      scheduleOf = schedule;
      const gst = r.gst ? Number(r.gst.replace(/%/g, '')) : defaultGst;
      gstOf = gst;
      if (!rates.includes(gst)) fail(['gst'], `GST ${r.gst || String(gst)} is not in your tax list (${rates.join(', ')}) — add it in Settings → Tax`);
      const storage = /^(cold|fridge|2-8)/i.test(r.storage) ? 'COLD' : /^(controlled|locked)/i.test(r.storage) ? 'CONTROLLED' : 'NORMAL';
      if (r.storage && !/^(normal|cold|fridge|2-8|controlled|locked)/i.test(r.storage)) fail(['storage'], 'Storage is Normal, Cold or Controlled');
      if (r.hsn && !/^\d{4,8}$/.test(r.hsn)) fail(['hsn'], 'HSN has 4 to 8 digits');
      if (r.barcode && !/^[A-Za-z0-9-]{4,32}$/.test(r.barcode)) fail(['barcode'], 'Barcode has 4 to 32 letters or digits');
      if (r.barcode && takenCodes.has(r.barcode)) fail(['barcode'], 'Another product already has this barcode');
      const sig = units ? `${units.base}/${units.sale}/${units.salePack}` : '';
      const first = newUnits.get(r.name.toLowerCase());
      if (first === undefined) newUnits.set(r.name.toLowerCase(), sig);
      else if (first !== sig) warnings.push('Units differ from an earlier row of this product — the first row’s units are used');
      if (units && cat) {
        const input = { name: r.name, salt: r.salt, company: r.company };
        draft = {
          name: r.name, nameLower: r.name.toLowerCase(), searchKey: searchKeyOf(input), company: r.company, salt: r.salt, saltKey: saltKeyOf(r.salt, r.strength),
          strength: r.strength, categoryId: cat._id, scheduleType: schedule, storageType: storage, hsnCode: r.hsn, gstRate: gst, barcode: r.barcode || undefined,
          units: toUnits(units), packSize: '', noExpiry, defaultRack: r.rack.toUpperCase(), reorderLevel: 0, reorderQuantity: 0,
        };
      }
    }

    const salePack = known ? packOf(known.units as Units) : (units?.salePack ?? 1);
    const saleName = known ? (known.units as Units).sale : (units?.sale ?? 'PIECE');
    const sell = r.sellPrice ? rupees(r.sellPrice) : undefined;
    if (r.sellPrice && (sell === null || sell === undefined || sell < 1 || sell > MAX_PAISE)) fail(['sellPrice'], 'Sell price should be a price like 30.00');
    const sellPrice = sell ?? undefined;
    if (draft && sellPrice) Object.assign(draft, { sellPrice, sellPriceAt: new Date() });
    // Stock columns are optional together: all blank = the product only (or, for one you have, its new sell price).
    const hasStock = [r.batch, r.expiry, r.quantity, r.mrp, r.rate, r.rateWithGst, r.minPrice].some(Boolean);
    if (!hasStock) {
      // A product you have with nothing new (an exported list sent back) is skipped, not an error.
      if (known && !sellPrice) warnings.push('Already in your products and nothing new on this row — skipped. Fill batch, quantity, MRP and rate to add stock, or a sell price to change it');
      const label = known && sellPrice ? `Sell price ${inr(sellPrice)}` : '—';
      return { row: i + 1, name: r.name, product: known ? 'existing' : 'new', productId: known?._id, draft, sellPrice, stock: null, changes: [], quantityLabel: label, errors, bad, warnings } satisfies Plan;
    }
    if (r.batch && !/^[A-Za-z0-9/-]{1,20}$/.test(r.batch)) fail(['batch'], 'Batch number: letters, numbers, / and - only');
    const parsed = r.expiry ? parseExpiry(r.expiry) : undefined;
    if (r.expiry && !parsed && !noExpiry) fail(['expiry'], 'Expiry should look like 12/26 or 12/2026');
    const lot = lotOf({ noExpiry, scheduleType: scheduleOf }, r.batch.toUpperCase(), parsed ?? undefined, lotDay);
    // A typed expiry that can't be read already has its own message.
    if ('field' in lot && !(lot.field === 'expiry' && r.expiry)) fail(lot.field === 'expiry' ? ['expiry', 'hasExpiry'] : ['batch'], lot.field === 'expiry' ? 'Expiry is missing (MM/YY) — or write No under Has expiry for a device' : 'Batch number is missing — only a non-medicine may leave it blank');
    const expiry = 'field' in lot ? null : lot.expiry;
    if (expiry && expiry.getTime() < Date.now()) warnings.push('Already expired — it will not sell');
    const qty = Number(r.quantity);
    if (!r.quantity || !Number.isInteger(qty) || qty < 1) fail(['quantity'], `Quantity must be a whole number of ${saleName}`);
    const mrp = rupees(r.mrp);
    if (mrp === null || mrp < 1 || mrp > MAX_PAISE) fail(['mrp'], 'MRP should be a price like 30.00');
    // Stock keeps the rate before GST (GST paid comes back as input credit); a rate with GST is taken back out of it.
    const withGst = r.rateWithGst && !r.rate ? rupees(r.rateWithGst) : undefined;
    if (r.rate && r.rateWithGst) fail(['rate', 'rateWithGst'], 'Fill one purchase rate — before GST or with GST, not both');
    if (withGst === null) fail(['rateWithGst'], 'Purchase rate with GST should be a price like 23.52');
    // Blank rate = no cost counted, as on the Add product screen; the next purchase brings the real one.
    const rate = withGst != null ? exGst(withGst, gstOf) : r.rate ? rupees(r.rate) : 0;
    if (rate === null || rate > MAX_PAISE) fail(r.rate ? ['rate'] : ['rate', 'rateWithGst'], 'Purchase rate should be a price like 21.00');
    const minPrice = r.minPrice ? rupees(r.minPrice) : null;
    if (r.minPrice && (minPrice === null || minPrice > MAX_PAISE)) fail(['minPrice'], 'Lowest price should be a price like 25.00');
    if (minPrice !== null && mrp !== null && minPrice > mrp) warnings.push('Lowest price is above the MRP — check it');
    if (sellPrice && mrp !== null && sellPrice > mrp) warnings.push('Sell price is above this batch’s MRP — bills stop at the MRP');
    if (r.rack && !/^[A-Za-z0-9][A-Za-z0-9-]{0,11}$/.test(r.rack)) fail(['rack'], 'Rack: letters, numbers and dashes, like A-2-1');
    const quantity = qty * salePack;
    if (quantity > MAX_QTY) fail(['quantity'], 'Quantity is too large');
    const stock = { batchNumber: 'field' in lot ? r.batch : lot.batchNumber, expiry: expiry ?? new Date(0), quantity, mrp: mrp ?? 0, minPrice, purchaseRate: rate ?? 0, rack: r.rack.toUpperCase() };
    const quantityLabel = `${String(qty)} ${saleName}`;
    const base = { row: i + 1, name: r.name, product: known ? ('existing' as const) : ('new' as const), productId: known?._id, draft, sellPrice, quantityLabel, errors, bad, warnings };

    if (mode === 'correct' && known && !errors.length) {
      const mine = stockOf.filter((b) => b.productId.equals(known._id));
      const upper = r.batch.toUpperCase();
      const same = r.batch ? mine.filter((b) => b.batchNumberUpper === upper) : mine.filter((b) => b.batchNumberUpper.startsWith(LOT));
      const exact = noExpiry ? undefined : same.find((b) => b.expiryDate.getTime() === stock.expiry.getTime());
      const b = exact ?? (same.length === 1 ? same[0] : undefined);
      if (!b && same.length > 1) {
        fail(['batch'], r.batch ? 'This batch number is in your stock more than once — correct it in Quick entry' : 'This product has more than one stock entry without a batch number — correct it in Quick entry');
        return { ...base, stock: null, changes: [] };
      }
      if (!b) {
        warnings.push('Not in your stock yet — it will be added as new stock');
        return { ...base, stock, changes: [] };
      }
      const untouched = b.source === 'opening' && b.status === 'active' && b.quantity === b.initialQuantity && moveCount.get(String(b._id)) === 1;
      if (!untouched) fail(['quantity'], LOCKED_WHY);
      else if (!cost) fail(['quantity'], 'Only people who see costs can correct a batch');
      else if (usedBatches.has(String(b._id))) fail(['batch'], 'This batch is on an earlier row too');
      if (errors.length) return { ...base, stock: null, changes: [] };
      usedBatches.add(String(b._id));
      const u = known.units as Units;
      const rateGiven = Boolean(r.rate || r.rateWithGst);
      const changes: Plan['changes'] = [];
      if (quantity !== b.quantity) changes.push({ field: 'quantity', from: fromBase(b.quantity, u), to: fromBase(quantity, u) });
      if (stock.mrp !== b.mrp) changes.push({ field: 'mrp', from: inr(b.mrp), to: inr(stock.mrp) });
      if (!noExpiry && stock.expiry.getTime() !== b.expiryDate.getTime()) changes.push({ field: 'expiry', from: monthLabel(b.expiryDate), to: monthLabel(stock.expiry) });
      if (rateGiven && stock.purchaseRate !== b.purchaseRate) changes.push({ field: 'rate', from: inr(b.purchaseRate), to: inr(stock.purchaseRate) });
      if (!changes.length) {
        warnings.push('Same as your stock — nothing to change');
        return { ...base, stock: null, changes };
      }
      const fix: BatchEdit = { id: String(b._id), quantity, mrp: stock.mrp, ...(noExpiry ? {} : { expiry: stock.expiry }), ...(rateGiven ? { purchaseRate: stock.purchaseRate } : {}) };
      return { ...base, stock: null, fix, changes };
    }

    return {
      row: i + 1,
      name: r.name,
      product: known ? 'existing' : 'new',
      productId: known?._id,
      draft,
      sellPrice,
      stock,
      changes: [],
      quantityLabel,
      errors,
      bad,
      warnings,
    };
  });
}

const view = (p: Plan[]) => ({
  rows: p.map(({ row, name, product, quantityLabel, errors, bad, warnings, stock, changes }) => ({ row, name, product, batch: stock?.batchNumber ?? '', quantity: quantityLabel, errors, bad, warnings, changes })),
  summary: {
    rows: p.length,
    errors: p.filter((x) => x.errors.length).length,
    newProducts: new Set(p.filter((x) => x.product === 'new').map((x) => x.name.toLowerCase())).size,
    corrections: p.filter((x) => x.fix).length,
  },
});

// Rows saved so far per running import, for the progress bar — in the database, so whichever API worker gets the poll
// can answer it. Outside the import's transaction; gone 10 minutes after the last write.
const progressSchema = new Schema({ _id: { type: String, required: true }, done: { type: Number, required: true }, total: { type: Number, required: true }, at: { type: Date, required: true } }, { versionKey: false });
progressSchema.index({ at: 1 }, { expireAfterSeconds: 600 });
const ImportProgressModel = model('ImportProgress', progressSchema);
const progressKey = (t: TenantContext, id: string) => `${String(t.shopId)}|${id}`;
const lastWrite = new Map<string, number>();
function setProgress(key: string, done: number, total: number) {
  const now = Date.now();
  // A write at most every 400 ms, the last one always; $max keeps a late write from moving the bar back.
  if (done > 0 && done < total && now - (lastWrite.get(key) ?? 0) < 400) return;
  if (done >= total) lastWrite.delete(key);
  else lastWrite.set(key, now);
  void ImportProgressModel.updateOne({ _id: key }, { $max: { done }, $set: { total, at: new Date(now) } }, { upsert: true }).catch(() => undefined);
}
function dropProgress(key: string) {
  lastWrite.delete(key);
  void ImportProgressModel.deleteOne({ _id: key }).catch(() => undefined);
}

/** How far a running import is: rows saved, out of rows + 1 (the closing step). 0 / 0 when unknown. */
export async function importProgress(t: TenantContext, clientRequestId: string) {
  const p = await ImportProgressModel.findById(progressKey(t, clientRequestId)).lean();
  return { done: p?.done ?? 0, total: p?.total ?? 0 };
}

export async function importRows(t: TenantContext, actor: Actor, input: ImportInput, ip?: string) {
  const preview = await plan(t, input.rows, input.mode);
  if (input.dryRun) return { ...view(preview), saved: false };
  if (preview.some((p) => p.errors.length)) throw AppError.validation('Fix the rows with errors first', view(preview).rows.filter((r) => r.errors.length));

  const tracking = progressKey(t, input.clientRequestId);
  const total = input.rows.length + 1;
  setProgress(tracking, 0, total);
  const { result } = await once(t.shopId, 'import', input.clientRequestId, async (session) => {
    const rows = await plan(t, input.rows, input.mode, session);
    const now = new Date();
    // New products first: one for every row that names it.
    const fresh = [...new Map(rows.flatMap((r) => (!r.productId && r.draft ? [[r.name.toLowerCase(), r] as const] : [])).reverse()).values()].reverse();
    const made = fresh.length
      ? await ProductModel.insertMany(fresh.map((r) => ({ shopId: t.shopId, ...r.draft, createdBy: new Types.ObjectId(actor.id), createdByName: actor.name })), { session }).catch((err: unknown) => {
          const dup = duplicateOf(err);
          if (dup) throw AppError.validation(`Row ${String(fresh[dup.index]?.row ?? 1)}: another product already has this name or barcode`);
          throw err;
        })
      : [];
    const created = new Map(fresh.map((r, i) => [r.name.toLowerCase(), made[i]?._id]));
    // A product-only row's new rack joins the rack list too (stock rows get theirs in receiveBatches).
    await ensureRacks(t.shopId, fresh.map((r) => ({ code: typeof r.draft?.defaultRack === 'string' ? r.draft.defaultRack : '', storageType: typeof r.draft?.storageType === 'string' ? r.draft.storageType : 'NORMAL' })), session);
    setProgress(tracking, Math.ceil(rows.length / 3), total);

    const idOf = (r: (typeof rows)[number]) => {
      const id = r.productId ?? created.get(r.name.toLowerCase());
      if (!id) throw AppError.internal();
      return id;
    };
    const products = new Map((await ProductModel.find({ shopId: t.shopId, _id: { $in: rows.map(idOf) } }).select('name sellPrice units storageType defaultRack').session(session).lean()).map((p) => [String(p._id), p]));
    const productOf = (r: (typeof rows)[number]) => {
      const p = products.get(String(idOf(r)));
      if (!p) throw AppError.internal();
      return p;
    };

    const changes = rows.flatMap((r) => {
      if (!r.productId || !r.sellPrice) return [];
      const p = productOf(r);
      const change = sellChange(p.sellPrice, r.sellPrice);
      if (!change) return [];
      p.sellPrice = r.sellPrice;
      return [{ p, sellPrice: r.sellPrice, change }];
    });
    const priced = changes.length;
    if (priced) {
      await ProductModel.bulkWrite(changes.map(({ p, sellPrice }) => ({ updateOne: { filter: { shopId: t.shopId, _id: p._id }, update: { $set: { sellPrice, sellPriceAt: now }, $inc: { version: 1 } } } })), { session });
      await auditMany(changes.map(({ p, change }) => ({ shopId: t.shopId, userId: actor.id, userName: actor.name, action: 'update' as const, module: 'products', entityId: String(p._id), entityName: p.name, text: `${actor.name} changed ${p.name}: ${change} (Excel import)`, ip })), session);
    }
    const fixing = rows.filter((r) => r.fix);
    const logs: AuditEntry[] = [];
    const touched = new Set<string>();
    const corrected = await correctBatches(t, actor, fixing.flatMap((r) => (r.fix ? [r.fix] : [])), session, { via: 'Excel import', at: (i) => `body.rows.${String((fixing[i]?.row ?? 1) - 1)}`, ip }, logs, touched);
    await auditMany(logs, session);
    const receipts = rows.flatMap((r) => (r.stock ? [openingOf(productOf(r), { ...r.stock, mrpChoice: 'separate' })] : []));
    const merged = (await receiveBatches(t.shopId, receipts, actor, session, now)).filter((x) => x.how === 'merged').length;
    setProgress(tracking, rows.length, total);
    await refreshRollups(t.shopId, [...new Map([...receipts.map((x) => [String(x.p._id), x.p._id] as const), ...[...touched].map((id) => [id, new Types.ObjectId(id)] as const)]).values()], session, now);
    const stocked = rows.filter((r) => r.stock).length;
    await audit({ shopId: t.shopId, userId: actor.id, userName: actor.name, action: 'create', module: 'stock', entityName: 'Excel import', text: `${actor.name} imported ${String(rows.length)} rows — ${String(created.size)} new products, ${String(stocked)} stock rows${corrected ? `, ${String(corrected)} batches corrected` : ''}${priced ? `, ${String(priced)} sell prices changed` : ''}`, ip }, session);
    return { rows: rows.length, newProducts: created.size, merged, stockRows: stocked, corrected, sellPrices: priced };
  }).catch((err: unknown) => {
    dropProgress(tracking);
    throw err;
  });
  setProgress(tracking, total, total);
  return { ...view(preview), saved: true, result };
}


// Header text matches the import screen's column names, so a filled template maps itself ("(optional)" is ignored there).
// The columns that must be filled come first, in green; every other header says "(optional)".
type ColKey = keyof Row;
const COLUMNS: [key: ColKey, label: string, width: number, required?: true][] = [
  ['name', 'Product name', 30, true], ['batch', 'Batch number', 13, true], ['expiry', 'Expiry (MM/YY)', 10, true], ['quantity', 'Quantity (sale units)', 11, true], ['mrp', 'MRP (per sale unit)', 11, true],
  ['schedule', 'Schedule', 12], ['saleUnit', 'Sale unit', 12], ['baseUnit', 'Base unit', 12], ['pack', 'Units per sale unit', 12],
  ['rate', 'Purchase rate (per sale unit)', 14], ['rateWithGst', 'Purchase rate with GST (per sale unit)', 15], ['sellPrice', 'Sell price (per sale unit)', 13], ['minPrice', 'Lowest price (per sale unit)', 14],
  ['company', 'Company', 16], ['gst', 'GST %', 9], ['rack', 'Rack', 10], ['salt', 'Salt / composition', 22], ['strength', 'Strength', 11], ['category', 'Category', 18],
  ['hsn', 'HSN', 11], ['barcode', 'Barcode', 15], ['purchaseUnit', 'Purchase unit', 12], ['purchasePack', 'Sale units per purchase unit', 13], ['storage', 'Storage', 11], ['hasExpiry', 'Has expiry (Yes/No)', 12],
];
const headerOf = ([, label, , required]: (typeof COLUMNS)[number]) => (required ? label : `${label} (optional)`);
export const TEMPLATE_KEYS = COLUMNS.map(([key]) => key);
/** Our own column names, safe to keep when a row error is logged for the platform (D132). */
export const COLUMN_LABELS: readonly string[] = [...LONG_TEXT.map(([, l]) => l), ...COLUMNS.map(([, l]) => l)];

const ahead = (months: number) => ({ months });

// One sample per kind of thing a pharmacy sells (D59), written in SAMPLE_KEYS order. GST: copy the rate from the
// supplier's invoice. Expiry is months from today, so the sample never goes stale.
const SAMPLE_KEYS: ColKey[] = ['name', 'company', 'salt', 'strength', 'category', 'schedule', 'gst', 'hsn', 'barcode', 'saleUnit', 'baseUnit', 'pack', 'purchaseUnit', 'purchasePack', 'storage', 'hasExpiry', 'batch', 'expiry', 'quantity', 'mrp', 'rate', 'rateWithGst', 'sellPrice', 'minPrice', 'rack'];
const SAMPLE: (string | number | { months: number })[][] = [
  ['Dolo 650 Tablet', 'Micro Labs', 'Paracetamol', '650 mg', 'Tablet', 'OTC', 5, '30049099', '8901234567890', 'STRIP', 'TABLET', 15, 'BOX', 10, 'Normal', 'Yes', 'DL2409', ahead(10), 30, 33.5, 23.4, '', 33, 32, 'A-2-1'],
  ['Dolo 650 Tablet', 'Micro Labs', 'Paracetamol', '650 mg', 'Tablet', 'OTC', 5, '30049099', '8901234567890', 'STRIP', 'TABLET', 15, 'BOX', 10, 'Normal', 'Yes', 'DL2501', ahead(17), 20, 34, '', 25.2, '', '', 'A-2-1'],
  ['Mox 500 Capsule', 'Sun Pharma', 'Amoxicillin', '500 mg', 'Capsule', 'H', 5, '30041010', '', 'STRIP', 'CAPSULE', 10, 'BOX', 10, 'Normal', 'Yes', 'MX1123', ahead(13), 15, 72.5, 51, '', '', '', 'A-3-1'],
  ['Alprax 0.25 Tablet', 'Torrent', 'Alprazolam', '0.25 mg', 'Tablet', 'H1', 5, '30049099', '', 'STRIP', 'TABLET', 15, 'BOX', 10, 'Normal', 'Yes', 'AL0425', ahead(8), 10, 45, 28, '', '', '', 'B-1-1'],
  ['Benadryl Syrup 100 ml', 'J&J', 'Diphenhydramine', '', 'Syrup', 'OTC', 5, '30049099', '', 'BOTTLE', 'BOTTLE', 1, 'BOX', 24, 'Normal', 'Yes', 'BD8812', ahead(4), 9, 143, 101, '', '', '', 'C-2-1'],
  ['Huminsulin R 40IU Vial', 'Lilly', 'Human insulin', '40 IU/ml', 'Injection', 'H', 5, '30043110', '', 'VIAL', 'VIAL', 1, 'BOX', 10, 'Cold', 'Yes', 'HR2206', ahead(7), 4, 158, 120, '', '', '', 'FRIDGE-1'],
  ['Betadine Ointment 20 g', 'Win-Medicare', 'Povidone iodine', '5%', 'Ointment', 'OTC', 5, '30049099', '', 'TUBE', 'TUBE', 1, 'BOX', 12, 'Normal', 'Yes', 'BT3301', ahead(11), 6, 125, 88, '', '', '', 'D-1-2'],
  ['Moxiflox Eye Drops 5 ml', 'Cipla', 'Moxifloxacin', '0.5%', 'Drops', 'H', 5, '30049099', '', 'BOTTLE', 'BOTTLE', 1, 'BOX', 20, 'Normal', 'Yes', 'MF7710', ahead(2), 5, 96, 66, '', '', '', 'D-2-1'],
  ['Cadbury Dairy Milk Silk 60 g', 'Mondelez', '', '', 'Chocolate & snacks', 'NON_DRUG', 5, '1806', '', 'BAR', 'BAR', 1, 'BOX', 24, 'Normal', 'Yes', '', ahead(6), 12, 80, 68, '', '', '', 'COUNTER'],
  ['Coca-Cola 300 ml Can', 'Coca-Cola', '', '', 'Drinks', 'NON_DRUG', 40, '2202', '', 'CAN', 'CAN', 1, 'CASE', 24, 'Normal', 'Yes', '', ahead(3), 24, 40, 30, '', '', '', 'FRIDGE-2'],
  ["Johnson's Baby Lotion 100 ml", 'J&J', '', '', 'Baby care', 'NON_DRUG', 18, '3304', '', 'BOTTLE', 'BOTTLE', 1, 'BOX', 12, 'Normal', 'Yes', 'JB5501', ahead(12), 6, 185, 140, '', '', '', 'E-1-1'],
  ['Omron BP Monitor HEM-7120', 'Omron', '', '', 'Device', 'NON_DRUG', 5, '9018', '', 'PIECE', 'PIECE', 1, 'BOX', 10, 'Normal', 'No', '', '', 2, 2450, 1800, '', 2350, 2200, 'E-2-1'],
  ['Surgical Gloves (pair)', 'Kanam', '', '', 'Surgical', 'NON_DRUG', 5, '4015', '', 'PAIR', 'PAIR', 1, 'BOX', 50, 'Normal', 'Yes', 'KG1201', ahead(21), 50, 15, 9, '', '', '', 'E-3-1'],
  ['Pan 40 Tablet', 'Alkem', 'Pantoprazole', '40 mg', 'Tablet', 'H', 5, '30049099', '', 'STRIP', 'TABLET', 15, 'BOX', 10, 'Normal', 'Yes', '', '', '', '', '', '', '', '', 'A-1-3'],
];

/** The sample rows in the template's column order, expiry as MM/YY counted from `now`. */
export function templateRows(now = new Date()): (string | number)[][] {
  return SAMPLE.map((r) => {
    const byKey = new Map(SAMPLE_KEYS.map((k, i) => [k, r[i] ?? ''] as const));
    return TEMPLATE_KEYS.map((k) => {
      const v = byKey.get(k) ?? '';
      if (typeof v !== 'object') return v;
      const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + v.months, 1));
      return `${String(d.getUTCMonth() + 1).padStart(2, '0')}/${String(d.getUTCFullYear() % 100).padStart(2, '0')}`;
    });
  });
}

const HOW_TO: [column: string, needed: string, what: string][] = [
  ['Your products (first sheet)', '—', 'Write your products here, one row each (a second batch of the same product = another row), then import this file. Only the first sheet is imported; Sample only shows how.'],
  ['Header colours', '—', 'Green = must fill (the first 5 columns). Every other column says (optional): leave it blank if you don’t have it.'],
  ['Dropdowns', '—', 'Schedule, units, GST %, Rack, Category, Storage and Has expiry have a list (the arrow in the cell), taken from your shop when you download this file. Added a category, GST rate or rack? Download the file again.'],
  ['Product name', 'Yes', 'As on the pack. The same name twice = another batch of the same product (see Dolo 650 rows).'],
  ['Batch number', 'Yes (medicines)', 'Printed on the strip or box. A non-medicine may leave it blank — it gets today’s lot number (LOT-YYMMDD).'],
  ['Expiry (MM/YY)', 'Yes (if it expires)', 'Month and year on the pack, like 08/27. It runs to the end of that month. Blank only for things that never expire (write No under Has expiry).'],
  ['Quantity (sale units)', 'Yes', 'How many sale units are on the shelf now: 30 = 30 strips, not tablets.'],
  ['MRP (per sale unit)', 'Yes', 'The MRP printed on one sale unit — GST is already in it, add nothing. Dolo 650: 1 strip = 15 tablets, write the strip’s MRP 33.50, not one tablet’s. MedBox24 works out one tablet (2.23) itself.'],
  ['Schedule', 'No', 'Pick from the list: OTC (no prescription) · H (prescription) · H1 (doctor + patient on the bill) · X (narcotic) · NON_DRUG (not a medicine). Blank = OTC.'],
  ['Sale unit · Base unit · Units per sale unit', 'No', 'How you sell and how stock is counted: STRIP of 15 TABLET → STRIP, TABLET, 15. A bottle, bar or can → the same unit twice and 1. Blank = sold as a single PIECE.'],
  ['Purchase rate (per sale unit)', 'No', 'What you paid for one sale unit (one strip), before GST — the Rate on the supplier’s bill, like 23.40. Blank = no cost counted for this stock until the next purchase brings it.'],
  ['Purchase rate with GST (per sale unit)', 'No', 'Only if your bill shows the rate with GST: fill this instead of Purchase rate and MedBox24 takes the GST out (24.57 at 5% → 23.40). Fill one of the two, not both.'],
  ['Sell price (per sale unit)', 'No', 'Only if you sell under the MRP — it changes for the whole product (old stock too) and never goes above a batch’s MRP. Blank = keep it (a new product sells at MRP). Only a product you have + its sell price, stock columns blank = just the new price.'],
  ['Lowest price (per sale unit)', 'No', 'A price floor for the seller — billing only flags a sale under it, never blocks.'],
  ['Company', 'No', 'Manufacturer.'],
  ['GST %', 'No', 'Pick one of your rates (Settings → Tax). Copy it from the supplier’s invoice — you decide the right rate; most medicines are 5% since 22 Sep 2025. Blank = the shop’s default.'],
  ['Rack', 'No', 'Pick one of your racks, or type a new one like A-2-1.'],
  ['Salt / composition · Strength', 'No', 'Helps search by salt and shows similar medicines.'],
  ['Category', 'No', 'Pick one of your categories from the list. Blank = from the base unit (TABLET → Tablet), else FMCG.'],
  ['HSN · Barcode', 'No', 'HSN 4–8 digits from the invoice. Barcode from the pack (4–32 letters or digits).'],
  ['Purchase unit · Sale units per purchase unit', 'No', 'How the supplier sells it: BOX of 10 STRIP → BOX, 10. Blank = same as the sale unit. PACK and PACKET mean the same; the list shows PACK.'],
  ['Storage', 'No', 'Pick from the list: Normal · Cold (fridge 2–8°C, insulin) · Controlled (locked, Schedule X). Blank = Normal.'],
  ['Has expiry (Yes/No)', 'No', 'Pick Yes or No. No for things that never expire (BP monitor, thermometer): expiry is not asked. Blank = Yes.'],
  ['Stock columns all blank', '—', 'Adds the product only (see Pan 40). Add its stock later from the product screen or a purchase entry.'],
  ['A wrong quantity, MRP, expiry or rate', '—', 'Already imported with a mistake? Fix it in this same file and import it again with “Correct my stock”: a batch already in stock takes the new numbers instead of adding to them. Importing again with “Add stock” would add the quantities twice.'],
];

/** Columns Excel must keep as typed: 08/27 would turn into a date, a 13-digit barcode into 8.9E+12, HSN 0401 into 401. */
const AS_TEXT = new Set<ColKey>(['strength', 'hsn', 'barcode', 'batch', 'expiry', 'rack']);
const BLANK_ROWS = 1000;

const headColour = (required?: true) => (required ? '#8FD3A8' : '#E7E7E7');
const FILL_SHEET = 'Your products';
const LISTS_SHEET = 'Lists';

type XlsxFeature = NonNullable<NonNullable<Parameters<typeof writeXlsxFile>[1]>['features']>[number];
interface DropList { title: string; columns: ColKey[]; values: (string | number)[]; strict: boolean; error: string }

const letterOf = (key: ColKey) => String.fromCharCode(65 + TEMPLATE_KEYS.indexOf(key));

/** A dropdown on every fill row, its values in the hidden Lists sheet; a strict one refuses anything else typed in. */
function dropdowns(lists: DropList[]): XlsxFeature {
  const last = String(BLANK_ROWS + 1);
  const rules = lists.flatMap((l, i) => {
    if (!l.values.length) return [];
    const at = String.fromCharCode(65 + i);
    const errorAttrs = l.strict ? `showErrorMessage="1" errorTitle="Pick from the list" error="${sanitizeAttributeValue(l.error)}"` : 'showErrorMessage="0"';
    return l.columns.map((key) => {
      const c = letterOf(key);
      return `<dataValidation type="list" allowBlank="1" ${errorAttrs} sqref="${c}2:${c}${last}"><formula1>${LISTS_SHEET}!$${at}$2:$${at}$${String(l.values.length + 1)}</formula1></dataValidation>`;
    });
  });
  const xml = `<dataValidations count="${String(rules.length)}">${rules.join('')}</dataValidations>`;
  return {
    files: {
      transform: {
        'xl/workbook.xml': { transformElementAttributes: (tag, attrs) => (tag === 'sheet' && attrs.name === LISTS_SHEET ? { ...attrs, state: 'hidden' } : attrs) },
        'xl/worksheets/sheet{id}.xml': {
          transform: (content, options) => (options.sheet === FILL_SHEET && rules.length ? insertElementMarkupAccordingToOrderOfSiblings(content, xml, getOrderOfSiblings('xl/worksheets/sheet{id}.xml', 'worksheet') ?? [], 'worksheet') : content),
        },
      },
    },
  };
}

/** The import template: an empty first sheet to fill, a filled sample for every kind of product, and how to fill each column. */
export async function importTemplate(t: TenantContext, now = new Date()): Promise<Buffer> {
  const [cats, rates, racks] = await Promise.all([
    CategoryModel.find({ shopId: t.shopId }).select('name').sort({ name: 1 }).lean(),
    ratesOf(t),
    RackModel.find({ shopId: t.shopId, isActive: true }).select('code').sort({ code: 1 }).lean(),
  ]);
  const lists: DropList[] = [
    { title: 'Category', columns: ['category'], values: cats.map((c) => c.name), strict: true, error: 'Pick one of your categories. Need another? Ask in Settings → Inventory.' },
    { title: 'Schedule', columns: ['schedule'], values: [...SCHEDULE_TYPES], strict: true, error: 'Pick OTC, H, H1, X or NON_DRUG.' },
    { title: 'GST %', columns: ['gst'], values: rates.map((r) => r.rate), strict: true, error: 'Pick one of your GST rates. Add a rate in Settings → Tax.' },
    { title: 'Unit', columns: ['saleUnit', 'baseUnit', 'purchaseUnit'], values: ALL_UNITS.filter((u) => u !== 'PACKET'), strict: true, error: 'Pick a unit from the list.' },
    { title: 'Storage', columns: ['storage'], values: ['Normal', 'Cold', 'Controlled'], strict: true, error: 'Pick Normal, Cold or Controlled.' },
    { title: 'Has expiry', columns: ['hasExpiry'], values: ['Yes', 'No'], strict: true, error: 'Pick Yes or No.' },
    // Not strict: a new rack is fine, the import creates the code as typed.
    { title: 'Rack', columns: ['rack'], values: racks.map((r) => r.code), strict: false, error: '' },
  ];
  const listRows = Array.from({ length: Math.max(...lists.map((l) => l.values.length)) }, (_, r) => lists.map((l) => { const v = l.values[r]; return v === undefined ? null : { value: v }; }));
  const head = COLUMNS.map((c) => ({ value: headerOf(c), fontWeight: 'bold' as const, backgroundColor: headColour(c[3]) }));
  const text = (value: string | number) => ({ value: String(value), type: String, format: '@' });
  const columns = COLUMNS.map(([, , width]) => ({ width }));
  const blank = TEMPLATE_KEYS.map((k) => (AS_TEXT.has(k) ? text('') : null));
  const sample = templateRows(now).map((r) => r.map((v, i) => (AS_TEXT.has(TEMPLATE_KEYS[i] ?? 'name') ? text(v) : { value: v })));
  const bold = (value: string) => ({ value, fontWeight: 'bold' as const });
  return writeXlsxFile([
    { sheet: FILL_SHEET, data: [head, ...Array.from({ length: BLANK_ROWS }, () => blank)], columns, stickyRowsCount: 1 },
    { sheet: 'Sample', data: [head, ...sample], columns, stickyRowsCount: 1 },
    { sheet: 'How to fill', data: [[bold('Column'), bold('Needed?'), bold('What to write')], ...HOW_TO.map((r) => r.map((value) => ({ value })))], columns: [{ width: 34 }, { width: 16 }, { width: 110 }] },
    { sheet: LISTS_SHEET, data: [lists.map((l) => bold(l.title)), ...listRows] },
  ], { features: [dropdowns(lists)] }).toBuffer();
}
