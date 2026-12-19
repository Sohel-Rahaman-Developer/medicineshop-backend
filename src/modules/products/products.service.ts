import { Types, type ClientSession } from 'mongoose';
import { afterCursor, page, sortOf, type SortSpec } from '../../core/cursor';
import { AppError } from '../../core/errors';
import { inTransaction } from '../../core/transaction';
import type { TenantContext } from '../../core/middleware/tenant';
import { versionOf } from '../../core/version';
import { amountFor, inr } from '../../utils/money';
import { purchasePack, salePack, toUnits, type Units } from '../../utils/units';
import { audit, auditMany } from '../audit/audit.model';
import { assertRate, ratesOf } from '../tax/tax.service';
import { CategoryModel } from '../categories/category.model';
import { can } from '../rbac/permissions';
import { PurchaseModel } from '../purchases/purchase.model';
import { BatchModel } from '../stock/batch.model';
import { MovementModel } from '../stock/movement.model';
import { type BatchLike, bucketOf, daysLeftOut, fefo } from '../stock/stock.domain';
import { ensureRacks, followRack, freshRead, refreshRollups } from '../stock/stock.ledger';
import type { Actor } from '../user/actor';
import { photoUrl, processPhoto } from './photo';
import { ProductModel, type Product } from './product.model';
import type { CreateProductInput, ListQuery, PricesInput, UpdateProductInput } from './products.validation';

const DAY = 24 * 60 * 60 * 1000;

export const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export const searchKeyOf = (p: { name: string; salt: string; company: string }) => norm(`${p.name} ${p.salt} ${p.company}`);
export const saltKeyOf = (salt: string, strength: string) => (norm(salt) ? `${norm(salt)}|${norm(strength)}` : '');

/** Rate, landing cost and stock value need reports:view (PLAN §7) — without it the fields are not sent at all. */
export const seesCost = (t: TenantContext) => can(t.permissions, 'reports', 'view');

type Lean = Product & { _id: Types.ObjectId; version?: number; createdAt?: Date };

function unitsOut(u: Units) {
  return { ...u, salePack: salePack(u), purchasePack: purchasePack(u) };
}

function stockOut(p: Lean, cost: boolean) {
  const s = p.stock;
  return {
    onHand: s.onHand,
    sellable: s.sellable,
    expired: s.expired,
    blocked: s.blocked,
    batches: s.batches,
    mrpValue: s.mrpValue,
    nextExpiry: s.nextExpiry ?? null,
    status: s.status,
    ...(cost ? { value: s.value } : {}),
  };
}

async function categoryNames(shopId: Types.ObjectId) {
  const cats = await CategoryModel.find({ shopId }).select('name').lean();
  return new Map(cats.map((c) => [String(c._id), c.name]));
}

function detailShape(p: Lean, category: string, cost: boolean) {
  return {
    id: String(p._id),
    name: p.name,
    company: p.company,
    salt: p.salt,
    strength: p.strength,
    categoryId: String(p.categoryId),
    category,
    scheduleType: p.scheduleType,
    storageType: p.storageType,
    hsnCode: p.hsnCode,
    gstRate: p.gstRate,
    barcode: p.barcode ?? '',
    altBarcodes: p.altBarcodes ?? [],
    units: unitsOut(p.units as Units),
    packSize: p.packSize,
    noExpiry: p.noExpiry,
    defaultRack: p.defaultRack,
    reorderLevel: p.reorderLevel,
    reorderQuantity: p.reorderQuantity,
    photo: photoUrl(p.photo),
    isActive: p.isActive,
    stock: stockOut(p, cost),
    lastMrp: p.lastMrp ?? null,
    sellPrice: p.sellPrice ?? null,
    sellPriceAt: p.sellPriceAt ?? null,
    createdAt: p.createdAt,
    createdByName: p.createdByName,
    version: p.version ?? 0,
  };
}

const SORTS: Record<ListQuery['sort'], SortSpec> = {
  name: { field: 'nameLower', dir: 1, unique: true },
  expiry: { field: 'stock.expirySort', dir: 1 },
  value: { field: 'stock.value', dir: -1 },
};

export async function list(t: TenantContext, q: ListQuery) {
  const now = new Date();
  const cost = seesCost(t);
  const sort = SORTS[q.sort === 'value' && !cost ? 'name' : q.sort];
  const filter: Record<string, unknown> = { shopId: t.shopId, isActive: q.status !== 'inactive' };
  const and: Record<string, unknown>[] = [];
  if (q.categoryId) filter.categoryId = new Types.ObjectId(q.categoryId);
  if (q.schedule) filter.scheduleType = q.schedule;
  if (q.status === 'h1') and.push({ scheduleType: { $in: ['H1', 'X'] } });
  if (q.status === 'ok' || q.status === 'low' || q.status === 'out') filter['stock.status'] = q.status;
  if (q.storage) filter.storageType = q.storage;
  if (q.company) filter.company = q.company;
  if (q.expiring) filter['stock.nextExpiry'] = { $ne: null, $lte: new Date(now.getTime() + 90 * DAY) };
  if (q.rack) {
    const ids = await BatchModel.distinct('productId', { shopId: t.shopId, rack: q.rack, quantity: { $gt: 0 }, status: { $ne: 'returned' } });
    filter._id = { $in: ids };
  }
  const tokens = norm(q.q).split(' ').filter(Boolean).slice(0, 6);
  if (tokens.length) {
    const words = { $and: tokens.map((w) => ({ searchKey: { $regex: `(^| )${escape(w)}` } })) };
    and.push(/^[A-Za-z0-9-]{4,32}$/.test(q.q) ? { $or: [{ barcode: q.q }, { altBarcodes: q.q }, words] } : words);
  }
  const after = afterCursor(q.cursor, sort);
  if (Object.keys(after).length) and.push(after);
  if (and.length) filter.$and = and;

  // The page and its sellable batches in one query, beside the category names and the stale check.
  const sellableOf = { $lookup: { from: BatchModel.collection.name, let: { pid: '$_id' }, pipeline: [{ $match: { shopId: t.shopId, status: 'active', quantity: { $gt: 0 }, expiryDate: { $gte: now }, $expr: { $eq: ['$productId', '$$pid'] } } }, { $project: { mrp: 1, minPrice: 1, rack: 1, expiryDate: 1, receivedAt: 1, quantity: 1, status: 1, costPerBaseUnit: 1 } }], as: 'sellable' } };
  const [names, rows] = await Promise.all([
    categoryNames(t.shopId),
    freshRead(t.shopId, () => ProductModel.aggregate<Lean & { sellable: (BatchLike & { rack: string; minPrice?: number })[] }>([{ $match: filter }, { $sort: sortOf(sort) }, { $limit: q.limit + 1 }, sellableOf]), now),
  ]);
  const { items, meta } = page(rows, q.limit, (r) => (sort.field === 'nameLower' ? r.nameLower : sort.field === 'stock.value' ? r.stock.value : r.stock.expirySort));

  return {
    items: items.map((p) => {
      const sellable = fefo(p.sellable, now);
      const mrps = sellable.map((b) => b.mrp);
      const u = p.units as Units;
      return {
        id: String(p._id),
        name: p.name,
        salt: p.salt,
        strength: p.strength,
        company: p.company,
        category: names.get(String(p.categoryId)) ?? '',
        scheduleType: p.scheduleType,
        storageType: p.storageType,
        units: { base: u.base, sale: u.sale, salePack: salePack(u) },
        photo: photoUrl(p.photo),
        rack: sellable[0]?.rack || p.defaultRack,
        mrp: mrps.length ? { min: Math.min(...mrps), max: Math.max(...mrps) } : null,
        sellPrice: p.sellPrice ?? null,
        // The lowest price of the batch that sells next (FEFO).
        minPrice: sellable[0]?.minPrice ?? null,
        stock: stockOut(p, cost),
      };
    }),
    meta,
  };
}

export async function summary(t: TenantContext) {
  const [s] = await freshRead(t.shopId, () => ProductModel.aggregate<Record<string, number>>([
    { $match: { shopId: t.shopId, isActive: true } },
    {
      $group: {
        _id: null,
        products: { $sum: 1 },
        ok: { $sum: { $cond: [{ $eq: ['$stock.status', 'ok'] }, 1, 0] } },
        low: { $sum: { $cond: [{ $eq: ['$stock.status', 'low'] }, 1, 0] } },
        out: { $sum: { $cond: [{ $eq: ['$stock.status', 'out'] }, 1, 0] } },
        cold: { $sum: { $cond: [{ $eq: ['$storageType', 'COLD'] }, 1, 0] } },
        h1: { $sum: { $cond: [{ $in: ['$scheduleType', ['H1', 'X']] }, 1, 0] } },
        value: { $sum: '$stock.value' },
        mrpValue: { $sum: '$stock.mrpValue' },
      },
    },
  ]));
  const n = (k: string) => s?.[k] ?? 0;
  return {
    products: n('products'),
    inStock: n('ok') + n('low'),
    low: n('low'),
    out: n('out'),
    cold: n('cold'),
    h1: n('h1'),
    mrpValue: n('mrpValue'),
    ...(seesCost(t) ? { value: n('value') } : {}),
  };
}

/** Per category, how this shop set up its newest product there — a new product starts from it; every box stays editable. */
export async function categoryDefaults(t: TenantContext) {
  const rows = await ProductModel.aggregate<{ _id: Types.ObjectId; name: string; gstRate: number; hsnCode: string; scheduleType: string; storageType: string; units: Units; noExpiry: boolean }>([
    { $match: { shopId: t.shopId, isActive: true } },
    { $sort: { createdAt: -1, _id: -1 } },
    { $group: { _id: '$categoryId', name: { $first: '$name' }, gstRate: { $first: '$gstRate' }, hsnCode: { $first: '$hsnCode' }, scheduleType: { $first: '$scheduleType' }, storageType: { $first: '$storageType' }, units: { $first: '$units' }, noExpiry: { $first: '$noExpiry' } } },
  ]);
  return rows.map((r) => ({ categoryId: String(r._id), from: r.name, gstRate: r.gstRate, hsnCode: r.hsnCode, scheduleType: r.scheduleType, storageType: r.storageType, units: unitsOut(r.units), noExpiry: r.noExpiry }));
}

export async function companies(t: TenantContext) {
  const list = await ProductModel.distinct('company', { shopId: t.shopId, isActive: true, company: { $ne: '' } });
  return list.sort((a, b) => a.localeCompare(b));
}

async function load(t: TenantContext, id: string) {
  const p = await ProductModel.findOne({ shopId: t.shopId, _id: new Types.ObjectId(id) }).lean<Lean>();
  if (!p) throw AppError.notFound('Product not found');
  return p;
}

export async function get(t: TenantContext, id: string) {
  const [p, names] = await Promise.all([freshRead(t.shopId, () => load(t, id)), categoryNames(t.shopId)]);
  return detailShape(p, names.get(String(p.categoryId)) ?? '', seesCost(t));
}

export async function batchesOf(t: TenantContext, id: string) {
  const now = new Date();
  const cost = seesCost(t);
  const [p, batches] = await Promise.all([load(t, id), BatchModel.find({ shopId: t.shopId, productId: new Types.ObjectId(id), status: { $ne: 'returned' }, quantity: { $gt: 0 } }).lean()]);
  const pack = salePack(p.units as Units);
  const order = fefo(batches, now);
  const next = order[0] ? String(order[0]._id) : null;
  const rank = (b: (typeof batches)[number]) => {
    const i = order.indexOf(b);
    return i >= 0 ? i : order.length + b.expiryDate.getTime() / 1e13;
  };
  return batches
    .sort((a, b) => rank(a) - rank(b))
    .map((b) => ({
      id: String(b._id),
      batchNumber: b.batchNumber,
      expiryDate: b.expiryDate,
      daysLeft: daysLeftOut(b.expiryDate, now),
      quantity: b.quantity,
      mrp: b.mrp,
      mrpValue: amountFor(b.mrp, b.quantity, pack),
      minPrice: b.minPrice ?? null,
      rack: b.rack,
      bucket: bucketOf(b, now),
      sellsNext: String(b._id) === next,
      blockReason: b.status === 'blocked' ? (b.blockReason ?? '') : null,
      source: b.source,
      receivedAt: b.receivedAt,
      ...(cost ? { purchaseRate: b.purchaseRate, purchaseUnit: b.purchaseUnit, costPerBaseUnit: b.costPerBaseUnit, value: b.quantity * b.costPerBaseUnit } : {}),
    }));
}

/** Every receipt, newest first, from the ledger — a purchase merged into an older batch still shows up. */
export async function received(t: TenantContext, id: string) {
  const cost = seesCost(t);
  const [, moves] = await Promise.all([load(t, id), MovementModel.find({ shopId: t.shopId, productId: new Types.ObjectId(id), type: { $in: ['OPENING', 'PURCHASE'] } }).sort({ at: -1, _id: -1 }).limit(100).lean()]);
  const [batches, purchases] = await Promise.all([
    BatchModel.find({ shopId: t.shopId, _id: { $in: moves.map((m) => m.batchId) } }).select('batchNumber expiryDate mrp purchaseRate purchaseUnit').lean(),
    PurchaseModel.find({ shopId: t.shopId, _id: { $in: moves.flatMap((m) => (m.type === 'PURCHASE' && m.refId ? [m.refId] : [])) } }).select('purchaseNumber invoiceNumber supplierName status lines').lean(),
  ]);
  const bmap = new Map(batches.map((b) => [String(b._id), b]));
  const pmap = new Map(purchases.map((x) => [String(x._id), x]));
  return moves.map((m) => {
    const b = bmap.get(String(m.batchId));
    const pur = m.type === 'PURCHASE' && m.refId ? pmap.get(String(m.refId)) : undefined;
    const line = pur?.lines.find((l) => String(l.batchId) === String(m.batchId));
    return {
      id: String(m._id),
      batchId: String(m.batchId),
      batchNumber: line?.batchNumber ?? b?.batchNumber ?? '',
      receivedAt: m.at,
      source: m.type === 'PURCHASE' ? 'purchase' : 'opening',
      invoiceNumber: pur?.invoiceNumber ?? null,
      purchaseId: pur ? String(pur._id) : null,
      purchaseNumber: pur?.purchaseNumber ?? null,
      supplierName: pur?.supplierName ?? null,
      cancelled: pur?.status === 'cancelled',
      quantity: m.quantity,
      freeQuantity: line?.freeInBase ?? 0,
      mrp: line?.mrp ?? b?.mrp ?? 0,
      expiryDate: line?.expiryDate ?? b?.expiryDate ?? null,
      ...(cost ? { purchaseRate: line?.rate ?? b?.purchaseRate ?? 0, purchaseUnit: line?.unit ?? b?.purchaseUnit ?? '' } : {}),
    };
  });
}

/** Same salt + strength + category with sellable stock; the pharmacist confirms (PLAN O20). */
export async function similar(t: TenantContext, id: string) {
  const p = await load(t, id);
  if (!p.saltKey) return [];
  const rows = await ProductModel.find({ shopId: t.shopId, saltKey: p.saltKey, categoryId: p.categoryId, _id: { $ne: p._id }, isActive: true, 'stock.sellable': { $gt: 0 } })
    .sort({ nameLower: 1 })
    .limit(10)
    .lean<Lean[]>();
  return rows.map((x) => ({
    id: String(x._id),
    name: x.name,
    company: x.company,
    salt: x.salt,
    strength: x.strength,
    photo: photoUrl(x.photo),
    units: { base: (x.units as Units).base, sale: (x.units as Units).sale, salePack: salePack(x.units as Units) },
    sellable: x.stock.sellable,
  }));
}

async function assertCategory(t: TenantContext, categoryId: string) {
  const ok = await CategoryModel.exists({ shopId: t.shopId, _id: new Types.ObjectId(categoryId) });
  if (!ok) throw AppError.validation('Choose a category', [{ field: 'body.categoryId', message: 'Choose a category' }]);
}

/** Which unique index a write met, and which of the many documents; null for any other error. */
export function duplicateOf(err: unknown): { barcode: boolean; index: number } | null {
  const e = err as { code?: number; message?: string; keyPattern?: Record<string, number>; writeErrors?: { index?: number; errmsg?: string }[] };
  if (e.code !== 11000) return null;
  const w = e.writeErrors?.[0];
  return { barcode: e.keyPattern ? Boolean(e.keyPattern.barcode) : /barcode/.test(`${w?.errmsg ?? ''} ${e.message ?? ''}`.split('dup key')[0] ?? ''), index: w?.index ?? 0 };
}

const onDuplicate = (err: unknown): never => {
  const dup = duplicateOf(err);
  if (dup?.barcode) throw AppError.validation('Another product has this barcode', [{ field: 'body.barcode', message: 'Another product has this barcode' }]);
  if (dup) throw AppError.validation('A product with this name already exists', [{ field: 'body.name', message: 'A product with this name already exists' }]);
  throw err;
};

function masterFields(input: CreateProductInput) {
  return {
    name: input.name,
    nameLower: input.name.toLowerCase(),
    searchKey: searchKeyOf(input),
    company: input.company,
    salt: input.salt,
    saltKey: saltKeyOf(input.salt, input.strength),
    strength: input.strength,
    categoryId: new Types.ObjectId(input.categoryId),
    scheduleType: input.scheduleType,
    storageType: input.storageType,
    hsnCode: input.hsnCode,
    gstRate: input.gstRate,
    barcode: input.barcode || undefined,
    units: toUnits(input.units),
    packSize: input.packSize,
    noExpiry: input.noExpiry,
    defaultRack: input.defaultRack,
    reorderLevel: input.reorderLevel,
    reorderQuantity: input.reorderQuantity,
  };
}

/** Checks done before any transaction: category, GST rate, photo. */
/** Whoever already carries a code — as its barcode or a learnt one. */
async function holderOf(t: TenantContext, code: string, except?: Types.ObjectId) {
  return ProductModel.findOne({ shopId: t.shopId, $or: [{ barcode: code }, { altBarcodes: code }], ...(except ? { _id: { $ne: except } } : {}) }).select('name').lean();
}

async function assertFreeCode(t: TenantContext, code: string, except?: Types.ObjectId) {
  const other = code ? await holderOf(t, code, except) : null;
  if (other) throw AppError.validation(`Another product has this barcode (${other.name})`, [{ field: 'body.barcode', message: 'Another product has this barcode' }]);
}

const MAX_EXTRA = 10;

/** A code learnt at the counter (D91): the first becomes the barcode, later ones (strip, box, new pack) are kept as extra. */
export async function addBarcode(t: TenantContext, actor: Actor, id: string, code: string, ip?: string) {
  const doc = await ProductModel.findOne({ shopId: t.shopId, _id: new Types.ObjectId(id) }).select('name barcode altBarcodes').lean();
  if (!doc) throw AppError.notFound('Product not found');
  const extra = doc.altBarcodes ?? [];
  if (doc.barcode === code || extra.includes(code)) return { barcode: doc.barcode ?? '', altBarcodes: extra };
  const other = await holderOf(t, code, doc._id);
  if (other) throw AppError.conflict(`This barcode is already on ${other.name}`);
  if (doc.barcode && extra.length >= MAX_EXTRA) throw AppError.validation(`${doc.name} already has ${String(MAX_EXTRA)} extra barcodes — remove one first`);
  await ProductModel.updateOne({ shopId: t.shopId, _id: doc._id }, doc.barcode ? { $addToSet: { altBarcodes: code } } : { $set: { barcode: code } }).catch(onDuplicate);
  await audit({ shopId: t.shopId, userId: actor.id, userName: actor.name, action: 'update', module: 'products', entityId: id, entityName: doc.name, text: `${actor.name} linked barcode ${code} to ${doc.name}`, ip });
  return doc.barcode ? { barcode: doc.barcode, altBarcodes: [...extra, code] } : { barcode: code, altBarcodes: extra };
}

/** A wrongly learnt code comes off; the main barcode is changed in the product form. */
export async function removeBarcode(t: TenantContext, actor: Actor, id: string, code: string, ip?: string) {
  const doc = await ProductModel.findOneAndUpdate({ shopId: t.shopId, _id: new Types.ObjectId(id), altBarcodes: code }, { $pull: { altBarcodes: code } }, { returnDocument: 'after' }).select('name barcode altBarcodes').lean();
  if (!doc) throw AppError.notFound('That barcode is not an extra one on this product');
  await audit({ shopId: t.shopId, userId: actor.id, userName: actor.name, action: 'update', module: 'products', entityId: id, entityName: doc.name, text: `${actor.name} removed barcode ${code} from ${doc.name}`, ip });
  return { barcode: doc.barcode ?? '', altBarcodes: doc.altBarcodes ?? [] };
}

/** "sell price ₹10.00 → ₹15.00" for the audit; null when the price stays (undefined = keep). */
export function sellChange(before: number | null | undefined, after: number | null | undefined) {
  if (after === undefined || (after ?? null) === (before ?? null)) return null;
  return `sell price ${before ? inr(before) : 'MRP'} → ${after ? inr(after) : 'MRP'}`;
}

export async function prepareProduct(t: TenantContext, input: CreateProductInput) {
  await assertCategory(t, input.categoryId);
  await assertFreeCode(t, input.barcode);
  await assertRate(t, input.gstRate);
  return input.photo ? { ...(await processPhoto(input.photo)), updatedAt: new Date() } : null;
}

/** prepareProduct's checks for many new products at once (a supplier bill); their photos come later. */
export async function assertNewProducts(t: TenantContext, inputs: CreateProductInput[]) {
  if (!inputs.length) return;
  const cats = [...new Set(inputs.map((x) => x.categoryId))];
  const codes = [...new Set(inputs.map((x) => x.barcode).filter(Boolean))];
  const [found, holder, rates] = await Promise.all([
    CategoryModel.countDocuments({ shopId: t.shopId, _id: { $in: cats.map((id) => new Types.ObjectId(id)) } }),
    codes.length ? ProductModel.findOne({ shopId: t.shopId, $or: [{ barcode: { $in: codes } }, { altBarcodes: { $in: codes } }] }).select('name').lean() : null,
    ratesOf(t),
  ]);
  if (found !== cats.length) throw AppError.validation('Choose a category', [{ field: 'body.categoryId', message: 'Choose a category' }]);
  if (holder) throw AppError.validation(`Another product has this barcode (${holder.name})`, [{ field: 'body.barcode', message: 'Another product has this barcode' }]);
  const odd = inputs.find((x) => !rates.some((r) => r.rate === x.gstRate));
  if (odd) await assertRate(t, odd.gstRate);
}

export async function insertProducts(t: TenantContext, actor: Actor, items: { input: CreateProductInput; photo: Awaited<ReturnType<typeof prepareProduct>> }[], session: ClientSession, ip?: string) {
  if (!items.length) return [];
  await ensureRacks(t.shopId, items.map((x) => ({ code: x.input.defaultRack, storageType: x.input.storageType })), session);
  const made = await ProductModel.insertMany(
    items.map(({ input, photo }) => ({ shopId: t.shopId, ...masterFields(input), ...(input.sellPrice ? { sellPrice: input.sellPrice, sellPriceAt: new Date() } : {}), photo, createdBy: new Types.ObjectId(actor.id), createdByName: actor.name })),
    { session },
  );
  await auditMany(
    made.map((p, i) => {
      const price = items[i]?.input.sellPrice;
      return { shopId: t.shopId, userId: actor.id, userName: actor.name, action: 'create' as const, module: 'products', entityId: String(p._id), entityName: p.name, text: `${actor.name} added product ${p.name}${price ? ` · sell price ${inr(price)}` : ''}`, ip };
    }),
    session,
  );
  return made;
}

export async function insertProduct(t: TenantContext, actor: Actor, input: CreateProductInput, photo: Awaited<ReturnType<typeof prepareProduct>>, session: ClientSession, ip?: string) {
  const [p] = await insertProducts(t, actor, [{ input, photo }], session, ip).catch(onDuplicate);
  if (!p) throw AppError.internal();
  return p;
}

export async function create(t: TenantContext, actor: Actor, input: CreateProductInput, ip?: string) {
  const photo = await prepareProduct(t, input);
  const id = await inTransaction(async (session) => String((await insertProduct(t, actor, input, photo, session, ip))._id));
  return { id };
}

const LOCKED: (keyof ReturnType<typeof unitsOut>)[] = ['type', 'base', 'sale', 'salePack'];

export async function update(t: TenantContext, actor: Actor, id: string, input: UpdateProductInput, ip?: string) {
  const doc = await ProductModel.findOne({ shopId: t.shopId, _id: new Types.ObjectId(id) });
  if (!doc) throw AppError.notFound('Product not found');
  if (versionOf(doc) !== input.version) throw AppError.conflict('Someone else changed this product. Reload to see the latest.');
  await assertCategory(t, input.categoryId);
  await assertFreeCode(t, input.barcode, doc._id);
  const oldGst = doc.gstRate;
  // An unchanged rate stays valid even if the shop has since dropped it from the list.
  if (oldGst !== input.gstRate) await assertRate(t, input.gstRate);
  const before = unitsOut(doc.units as Units);
  const after = unitsOut(toUnits(input.units));
  const hasStock = async () => Boolean(await BatchModel.exists({ shopId: t.shopId, productId: doc._id }));
  if (LOCKED.some((k) => before[k] !== after[k]) && (await hasStock())) {
    throw AppError.conflict('Units can’t change once stock is added: the base unit, sale unit and pack size are fixed now.');
  }
  if (doc.noExpiry !== input.noExpiry && (await hasStock())) {
    throw AppError.conflict('“Has an expiry date” can’t change once stock is added.');
  }
  const photo = input.photo === undefined ? undefined : input.photo === null ? null : { ...(await processPhoto(input.photo)), updatedAt: new Date() };
  return inTransaction(async (session) => {
    await ensureRacks(t.shopId, [{ code: input.defaultRack, storageType: input.storageType }], session);
    const shelf = { productId: doc._id, from: doc.defaultRack, to: input.defaultRack };
    doc.set(masterFields(input));
    if (!input.barcode) doc.set('barcode', undefined);
    if (photo !== undefined) doc.set('photo', photo);
    const sell = sellChange(doc.sellPrice, input.sellPrice);
    if (sell) doc.set({ sellPrice: input.sellPrice ?? undefined, sellPriceAt: new Date() });
    await doc.save({ session }).catch(onDuplicate);
    await refreshRollups(t.shopId, [doc._id], session);
    const gst = oldGst === input.gstRate ? null : { before: { gstRate: oldGst }, after: { gstRate: input.gstRate } };
    const text = `${actor.name} updated product ${input.name}${gst ? ` · GST ${String(oldGst)}% → ${String(input.gstRate)}%` : ''}${sell ? ` · ${sell}` : ''}`;
    await audit({ shopId: t.shopId, userId: actor.id, userName: actor.name, action: 'update', module: 'products', entityId: id, entityName: input.name, text, ...(gst ? { changes: gst } : {}), ip }, session);
    return { moved: await followRack(t.shopId, [shelf], actor, session) };
  });
}

/** The lowest price above the sell price would flag every sale — refused, field by field. */
export function assertFloor(sellPrice: number | null | undefined, minPrice: number | null | undefined, field: string) {
  if (sellPrice && minPrice && minPrice > sellPrice) throw AppError.validation('The lowest price can’t be above the sell price', [{ field, message: 'The lowest price can’t be above the sell price' }]);
}

/** D111: one place for prices — the product's sell price, and the lowest price on every batch still in stock. */
export async function setPrices(t: TenantContext, actor: Actor, id: string, input: PricesInput, ip?: string) {
  const doc = await ProductModel.findOne({ shopId: t.shopId, _id: new Types.ObjectId(id) });
  if (!doc) throw AppError.notFound('Product not found');
  assertFloor(input.sellPrice, input.minPrice, 'body.minPrice');
  return inTransaction(async (session) => {
    const sell = sellChange(doc.sellPrice, input.sellPrice);
    if (sell) {
      doc.set({ sellPrice: input.sellPrice ?? undefined, sellPriceAt: new Date() });
      await doc.save({ session });
    }
    let batches = 0;
    if (input.minPrice !== undefined) {
      const inStock = { shopId: t.shopId, productId: doc._id, quantity: { $gt: 0 }, status: { $ne: 'returned' as const } };
      batches = (await BatchModel.updateMany(inStock, input.minPrice === null ? { $unset: { minPrice: 1 } } : { $set: { minPrice: input.minPrice } }, { session })).modifiedCount;
    }
    const floor = input.minPrice === undefined || !batches ? '' : ` · lowest price ${input.minPrice === null ? 'none' : inr(input.minPrice)} on ${String(batches)} batch${batches === 1 ? '' : 'es'}`;
    if (sell || floor) await audit({ shopId: t.shopId, userId: actor.id, userName: actor.name, action: 'update', module: 'products', entityId: id, entityName: doc.name, text: `${actor.name} set the prices of ${doc.name}${sell ? ` · ${sell}` : ''}${floor}`, ip }, session);
    return { sellPrice: doc.sellPrice ?? null, minPrice: input.minPrice ?? null, batches };
  });
}

export async function setActive(t: TenantContext, actor: Actor, id: string, isActive: boolean, version: number, ip?: string) {
  const doc = await ProductModel.findOne({ shopId: t.shopId, _id: new Types.ObjectId(id) });
  if (!doc) throw AppError.notFound('Product not found');
  if (versionOf(doc) !== version) throw AppError.conflict('Someone else changed this product. Reload to see the latest.');
  doc.set('isActive', isActive);
  await doc.save();
  await audit({ shopId: t.shopId, userId: actor.id, userName: actor.name, action: 'update', module: 'products', entityId: id, entityName: doc.name, text: `${actor.name} ${isActive ? 'reactivated' : 'deactivated'} ${doc.name}`, ip });
  return { isActive };
}
