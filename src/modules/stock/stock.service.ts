import { Types, type ClientSession } from 'mongoose';
import { afterCursor, page, pageBySkip, skipOf } from '../../core/cursor';
import { AppError } from '../../core/errors';
import { once } from '../../core/idempotency';
import type { TenantContext } from '../../core/middleware/tenant';
import { inTransaction } from '../../core/transaction';
import { istMonth, istYmd, monthEndIST, monthLabel } from '../../utils/date';
import { fyOf } from '../../utils/fy';
import { amountFor, inr, rhu } from '../../utils/money';
import { fromBase, salePack, unitWords, type Units } from '../../utils/units';
import { audit } from '../audit/audit.model';
import { CategoryModel } from '../categories/category.model';
import { nextNumber } from '../counters/counter.model';
import { MembershipModel } from '../memberships/membership.model';
import { photoUrl } from '../products/photo';
import { ProductModel } from '../products/product.model';
import { seesCost } from '../products/products.service';
import { RackModel } from '../racks/rack.model';
import { can } from '../rbac/permissions';
import type { Actor } from '../user/actor';
import { UserModel } from '../user/user.model';
import { askedCounts } from '../demands/demands.service';
import { PurchaseModel } from '../purchases/purchase.model';
import { SupplierModel } from '../suppliers/supplier.model';
import { AdjustmentModel, type AdjustmentType } from './adjustment.model';
import { BatchModel, type Batch } from './batch.model';
import { MovementModel, type MovementType } from './movement.model';
import { bucketOf, daysLeftOut, type ExpiryBucket, expiryRange, lotOf, mergedCost, suggestReorder } from './stock.domain';
import { applyMoves, ensureRacks, type Move, refreshRollups, refreshStale } from './stock.ledger';
import type { AdjustmentInput, ExpiryQuery, MovementsQuery, OpeningInput, ReorderQuery } from './stock.validation';

const oid = (id: string) => new Types.ObjectId(id);

async function productNames(shopId: Types.ObjectId, ids: Types.ObjectId[]) {
  const rows = await ProductModel.find({ shopId, _id: { $in: ids } }).select('name units storageType').lean();
  return new Map(rows.map((p) => [String(p._id), { name: p.name, units: p.units as Units, storageType: p.storageType }]));
}

const unitsBrief = (u?: Units) => (u ? { base: u.base, sale: u.sale, salePack: salePack(u) } : { base: '', sale: '', salePack: 1 });

const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('');

/** DL2401 taken at another MRP → DL2401-A, then -B (PLAN §9 merge rule, option b). */
function freeSuffix(used: Set<string>) {
  const letter = LETTERS.find((l) => !used.has(l));
  if (!letter) throw AppError.conflict('Too many batches share this number and expiry. Use another batch number.');
  return letter;
}

/** The -A, -B… letters already used, per product and batch number. */
async function usedSuffixes(shopId: Types.ObjectId, lots: { productId: Types.ObjectId; upper: string }[], session: ClientSession) {
  const numbers = [...new Set(lots.map((l) => l.upper))].flatMap((u) => LETTERS.map((l) => `${u}-${l}`));
  const taken = await BatchModel.find({ shopId, productId: { $in: lots.map((l) => l.productId) }, batchNumberUpper: { $in: numbers } }).select('productId batchNumberUpper').session(session).lean();
  const used = new Map<string, Set<string>>();
  for (const b of taken) {
    const key = `${String(b.productId)}|${b.batchNumberUpper.slice(0, -2)}`;
    used.set(key, (used.get(key) ?? new Set()).add(b.batchNumberUpper.slice(-1)));
  }
  return used;
}

export interface Receive {
  batchNumber: string;
  expiry: Date;
  mfg?: Date;
  quantity: number;
  mrp: number;
  minPrice?: number | null;
  purchaseRate: number;
  rack: string;
  mrpChoice?: 'merge' | 'separate';
}

type ProductForStock = { _id: Types.ObjectId; name: string; units?: unknown; storageType: string; defaultRack: string };

/** Where received stock came from: the ledger entry and the batch's purchase trail. */
export interface ReceiveSource {
  source: 'opening' | 'purchase' | 'transfer';
  /** Base units, free goods included. */
  quantity: number;
  freeQuantity: number;
  purchaseRate: number;
  purchaseUnit: string;
  costPerBaseUnit: number;
  supplierId?: Types.ObjectId;
  purchaseId?: Types.ObjectId;
  /** v1.25.1: stock that came from another shop of the group. */
  transferId?: Types.ObjectId;
  invoiceNumber?: string;
  refNumber?: string;
}

export const lotKey = (productId: Types.ObjectId | string, batchNumber: string, expiry: Date) => `${String(productId)}|${batchNumber.toUpperCase()}|${String(expiry.getTime())}`;

/** Batches the PLAN §9 merge rule would add to — same product, batch number and expiry — by lotKey, the oldest of each. */
export async function mergeTargets(shopId: Types.ObjectId, lots: { productId: Types.ObjectId; batchNumber: string }[], session: ClientSession) {
  if (!lots.length) return new Map<string, Batch & { _id: Types.ObjectId }>();
  const rows = await BatchModel.find({ shopId, productId: { $in: lots.map((l) => l.productId) }, batchNumberUpper: { $in: lots.map((l) => l.batchNumber.toUpperCase()) }, status: { $ne: 'returned' } })
    .sort({ _id: 1 })
    .session(session)
    .lean<(Batch & { _id: Types.ObjectId })[]>();
  const out = new Map<string, Batch & { _id: Types.ObjectId }>();
  for (const b of rows) {
    const key = lotKey(b.productId, b.batchNumberUpper, b.expiryDate);
    if (!out.has(key)) out.set(key, b);
  }
  return out;
}

export const mrpDiffers = (b: { _id: Types.ObjectId; batchNumber: string; expiryDate: Date; mrp: number }, mrp: number, extra: Record<string, unknown> = {}) =>
  AppError.conflict(`Batch ${b.batchNumber} (exp ${monthLabel(b.expiryDate)}) is already in stock at MRP ${inr(b.mrp)}, not ${inr(mrp)}.`, {
    reason: 'MRP_DIFFERS',
    batch: { id: String(b._id), batchNumber: b.batchNumber, mrp: b.mrp },
    ...extra,
  });

export interface Receipt {
  p: ProductForStock;
  input: Omit<Receive, 'quantity' | 'purchaseRate'>;
  src: ReceiveSource;
}
export interface Received {
  batchId: string;
  batchNumber: string;
  how: 'new' | 'merged' | 'separate';
  mrpBefore: number | null;
  rack: string;
}

/** Stock typed in by hand, as a receipt for receiveBatches. */
export function openingOf(p: ProductForStock, input: Receive): Receipt {
  const u = p.units as Units;
  return { p, input, src: { source: 'opening', quantity: input.quantity, freeQuantity: 0, purchaseRate: input.purchaseRate, purchaseUnit: u.sale, costPerBaseUnit: rhu(input.purchaseRate, salePack(u)) } };
}

const FROM = {
  opening: { type: 'OPENING', refType: 'OPENING' },
  purchase: { type: 'PURCHASE', refType: 'PURCHASE' },
  transfer: { type: 'TRANSFER_IN', refType: 'TRANSFER' },
} as const;

/**
 * Puts received stock into batches (merge, MRP update, or a new -A batch) and writes the ledger entries, a whole bill in
 * the same few round trips as one line. Lines are worked out in order, so two lines of one batch add up. Runs inside the
 * caller's transaction.
 */
export async function receiveBatches(shopId: Types.ObjectId, items: Receipt[], actor: Actor, session: ClientSession, now = new Date()): Promise<Received[]> {
  if (!items.length) return [];
  const rackOf = (x: Receipt) => x.input.rack || x.p.defaultRack;
  await ensureRacks(shopId, items.map((x) => ({ code: rackOf(x), storageType: x.p.storageType })), session);
  const lots = items.map((x) => ({ productId: x.p._id, batchNumber: x.input.batchNumber, upper: x.input.batchNumber.toUpperCase() }));
  const known = await mergeTargets(shopId, lots, session);
  let suffixes: Awaited<ReturnType<typeof usedSuffixes>> | null = null;
  const made = new Map<string, Batch & { _id: Types.ObjectId }>();
  const changed = new Map<string, Batch & { _id: Types.ObjectId }>();
  const moves: Move[] = [];
  const out: Received[] = [];

  for (const { p, input, src } of items) {
    const upper = input.batchNumber.toUpperCase();
    const key = lotKey(p._id, upper, input.expiry);
    const same = known.get(key);
    const mrpBefore = same?.mrp ?? null;
    const cost = src.costPerBaseUnit;
    let b: Batch & { _id: Types.ObjectId };
    let how: Received['how'] = 'new';
    if (same && (same.mrp === input.mrp || input.mrpChoice === 'merge')) {
      same.costPerBaseUnit = mergedCost(same.quantity, same.costPerBaseUnit, src.quantity, cost);
      same.mrp = input.mrp;
      same.initialQuantity += src.quantity;
      same.freeQuantity += src.freeQuantity;
      if (input.minPrice != null) same.minPrice = input.minPrice;
      if (!made.has(String(same._id))) changed.set(String(same._id), same);
      b = same;
      how = 'merged';
    } else if (same && !input.mrpChoice) {
      throw mrpDiffers(same, input.mrp);
    } else {
      let batchNumber = input.batchNumber;
      if (same) {
        suffixes ??= await usedSuffixes(shopId, lots, session);
        const here = [...made.values()].filter((m) => m.productId.equals(p._id) && m.batchNumberUpper.slice(0, -1) === `${upper}-`).map((m) => m.batchNumberUpper.slice(-1));
        batchNumber = `${input.batchNumber}-${freeSuffix(new Set([...(suffixes.get(`${String(p._id)}|${upper}`) ?? []), ...here]))}`;
        how = 'separate';
      }
      b = {
        _id: new Types.ObjectId(),
        shopId,
        productId: p._id,
        batchNumber,
        batchNumberUpper: batchNumber.toUpperCase(),
        expiryDate: input.expiry,
        mfgDate: input.mfg,
        mrp: input.mrp,
        minPrice: input.minPrice ?? undefined,
        purchaseRate: src.purchaseRate,
        purchaseUnit: src.purchaseUnit,
        salePack: salePack(p.units as Units),
        costPerBaseUnit: cost,
        quantity: 0,
        initialQuantity: src.quantity,
        freeQuantity: src.freeQuantity,
        rack: input.rack || p.defaultRack,
        source: src.source,
        supplierId: src.supplierId,
        purchaseId: src.purchaseId,
        purchaseInvoiceNumber: src.invoiceNumber,
        status: 'active',
        receivedAt: now,
      } as Batch & { _id: Types.ObjectId };
      made.set(String(b._id), b);
      const own = lotKey(p._id, batchNumber, input.expiry);
      if (!known.has(own)) known.set(own, b);
    }
    const refId = src.source === 'purchase' ? src.purchaseId : src.source === 'transfer' ? src.transferId : b._id;
    moves.push({ batchId: b._id, qty: src.quantity, cost: b.costPerBaseUnit, meta: { ...FROM[src.source], refId, refNumber: src.refNumber ?? b.batchNumber, actor, at: now } });
    b.quantity += src.quantity;
    out.push({ batchId: String(b._id), batchNumber: b.batchNumber, how, mrpBefore, rack: b.rack });
  }

  // Quantity itself is written by the ledger alone.
  if (made.size) await BatchModel.insertMany([...made.values()].map((b) => ({ ...b, quantity: 0 })), { session });
  if (changed.size) {
    await BatchModel.bulkWrite(
      [...changed.values()].map((b) => ({ updateOne: { filter: { shopId, _id: b._id }, update: { $set: { costPerBaseUnit: b.costPerBaseUnit, mrp: b.mrp, initialQuantity: b.initialQuantity, freeQuantity: b.freeQuantity, ...(b.minPrice != null ? { minPrice: b.minPrice } : {}) } } } })),
      { session },
    );
  }
  await applyMoves(shopId, moves, session);
  const lastMrp = new Map(items.map((x) => [String(x.p._id), x.input.mrp]));
  await ProductModel.bulkWrite([...lastMrp].map(([id, mrp]) => ({ updateOne: { filter: { shopId, _id: oid(id) }, update: { $set: { lastMrp: mrp } } } })), { session });
  return out;
}

export async function addOpening(t: TenantContext, actor: Actor, input: OpeningInput, ip?: string) {
  return once(t.shopId, 'opening', input.clientRequestId, async (session) => {
    const p = await ProductModel.findOne({ shopId: t.shopId, _id: oid(input.productId) }).session(session).lean();
    if (!p) throw AppError.notFound('Product not found');
    if (!p.isActive) throw AppError.conflict(`${p.name} is deactivated. Reactivate it first.`);
    const now = new Date();
    const lot = lotOf(p, input.batchNumber, input.expiry, istYmd(now));
    if ('field' in lot) throw AppError.validation(lot.message, [{ field: `body.${lot.field}`, message: lot.message }]);
    const [out] = await receiveBatches(t.shopId, [openingOf(p, { ...input, ...lot })], actor, session, now);
    if (!out) throw AppError.internal();
    await refreshRollups(t.shopId, [p._id], session, now);
    await audit(
      { shopId: t.shopId, userId: actor.id, userName: actor.name, action: 'create', module: 'stock', entityId: out.batchId, entityName: `${p.name} · ${out.batchNumber}`, text: `${actor.name} added opening stock: ${fromBase(input.quantity, p.units as Units)} of ${p.name}, batch ${out.batchNumber}`, ip },
      session,
    );
    return out;
  });
}

export async function setMinPrice(t: TenantContext, actor: Actor, batchId: string, minPrice: number | null, ip?: string) {
  const b = await BatchModel.findOne({ shopId: t.shopId, _id: oid(batchId) });
  if (!b) throw AppError.notFound('Batch not found');
  const p = await ProductModel.findOne({ shopId: t.shopId, _id: b.productId }).select('name units').lean();
  const was = b.minPrice ?? null;
  if (was === minPrice) return { minPrice };
  b.set('minPrice', minPrice ?? undefined);
  await b.save();
  const per = (p?.units as Units | undefined)?.sale.toLowerCase() ?? 'unit';
  await audit({ shopId: t.shopId, userId: actor.id, userName: actor.name, action: 'update', module: 'stock', entityId: batchId, entityName: b.batchNumber, text: `${actor.name} set the lowest price of ${p?.name ?? ''} ${b.batchNumber}: ${was === null ? 'none' : inr(was)} → ${minPrice === null ? 'none' : inr(minPrice)} per ${per}`, ip });
  return { minPrice };
}

export async function setBlocked(t: TenantContext, actor: Actor, batchId: string, block: boolean, reason: string, ip?: string) {
  if (block && !reason) throw AppError.validation('A reason is required', [{ field: 'body.reason', message: 'A reason is required' }]);
  return inTransaction(async (session) => {
    const b = await BatchModel.findOne({ shopId: t.shopId, _id: oid(batchId) }).session(session);
    if (!b) throw AppError.notFound('Batch not found');
    if (b.status === 'returned') throw AppError.conflict('This batch went back to the supplier');
    if ((b.status === 'blocked') === block) return { status: b.status };
    b.set(block ? { status: 'blocked', blockedAt: new Date(), blockReason: reason } : { status: 'active', blockedAt: undefined, blockReason: undefined });
    await b.save({ session });
    await refreshRollups(t.shopId, [b.productId], session);
    await audit(
      { shopId: t.shopId, userId: actor.id, userName: actor.name, action: 'update', module: 'stock', entityId: batchId, entityName: b.batchNumber, text: `${actor.name} ${block ? 'blocked' : 'unblocked'} batch ${b.batchNumber}${reason ? ` · ${reason}` : ''}`, ip },
      session,
    );
    return { status: b.status };
  });
}

const OUT_TYPE: Record<'DAMAGE' | 'EXPIRY_WRITE_OFF' | 'SELF_USE', MovementType> = { DAMAGE: 'DAMAGE', EXPIRY_WRITE_OFF: 'EXPIRY_WRITE_OFF', SELF_USE: 'SELF_USE' };
const TYPE_LABEL: Record<AdjustmentType, string> = { PHYSICAL_COUNT: 'physical count', DAMAGE: 'damage', EXPIRY_WRITE_OFF: 'expiry write-off', SELF_USE: 'self use', TRANSFER: 'rack transfer' };

export async function adjust(t: TenantContext, actor: Actor, input: AdjustmentInput, ip?: string) {
  if (input.type === 'EXPIRY_WRITE_OFF' && !can(t.permissions, 'stock', 'approve')) {
    throw AppError.forbidden('Write-offs need stock: approve. Ask the owner or a manager.');
  }
  return once(t.shopId, 'adjustment', input.clientRequestId, async (session) => {
    const now = new Date();
    const ids = input.lines.map((l) => oid(l.batchId));
    const batches = await BatchModel.find({ shopId: t.shopId, _id: { $in: ids } }).session(session).lean();
    if (batches.length !== ids.length) throw AppError.notFound('One of the batches was not found');
    const byId = new Map(batches.map((b) => [String(b._id), b]));
    const productIds = [...new Set(batches.map((b) => String(b.productId)))].map(oid);
    const products = await productNames(t.shopId, productIds);
    const returned = batches.find((b) => b.status === 'returned');
    if (returned) throw AppError.conflict(`Batch ${returned.batchNumber} went back to the supplier`);

    if (input.type === 'TRANSFER') {
      const codes = [...new Set(input.lines.map((l) => l.rackTo))];
      const found = await RackModel.countDocuments({ shopId: t.shopId, code: { $in: codes } }).session(session);
      if (found !== codes.length) throw AppError.validation('Choose a rack from the list', [{ field: 'body.lines', message: 'Choose a rack from the list' }]);
    }

    const adjId = new Types.ObjectId();
    const number = await nextNumber(t.shopId, 'adjustment', now, session);
    const meta = (type: MovementType, extra: { rackFrom?: string; rackTo?: string } = {}) => ({ type, refType: 'ADJUSTMENT', refId: adjId, refNumber: number, reason: input.reason, actor, at: now, ...extra });
    const lines = [];
    const moves: Move[] = [];
    const racks: { id: Types.ObjectId; rack: string }[] = [];
    let totalValue = 0;

    for (const l of input.lines) {
      const b = byId.get(l.batchId);
      if (!b) throw AppError.notFound('Batch not found');
      const p = products.get(String(b.productId));
      const base = { productId: b.productId, productName: p?.name ?? '', batchId: b._id, batchNumber: b.batchNumber, systemQty: b.quantity };
      if ('rackTo' in l) {
        if (b.rack === l.rackTo) throw AppError.validation(`${b.batchNumber} is already on ${l.rackTo}`, [{ field: 'body.lines', message: `${b.batchNumber} is already on ${l.rackTo}` }]);
        racks.push({ id: b._id, rack: l.rackTo });
        moves.push({ batchId: b._id, qty: 0, meta: meta('RACK_MOVE', { rackFrom: b.rack, rackTo: l.rackTo }) });
        lines.push({ ...base, actualQty: b.quantity, difference: 0, value: 0, rackFrom: b.rack, rackTo: l.rackTo });
        continue;
      }
      let diff: number;
      if ('counted' in l) {
        if (b.quantity !== l.expected) throw AppError.conflict(`Stock of ${b.batchNumber} changed while you were counting (now ${b.quantity}). Count it again.`);
        diff = l.counted - b.quantity;
        if (diff) moves.push({ batchId: b._id, qty: diff, meta: meta(diff > 0 ? 'ADJUST_IN' : 'ADJUST_OUT') });
      } else {
        if (l.quantity > b.quantity) throw AppError.conflict(`Only ${unitWords(b.quantity, p?.units.base ?? 'unit')} left in batch ${b.batchNumber}`);
        diff = -l.quantity;
        moves.push({ batchId: b._id, qty: diff, meta: meta(OUT_TYPE[input.type as keyof typeof OUT_TYPE]) });
      }
      const value = diff * b.costPerBaseUnit;
      totalValue += value;
      lines.push({ ...base, actualQty: b.quantity + diff, difference: diff, value });
    }
    if (racks.length) await BatchModel.bulkWrite(racks.map((r) => ({ updateOne: { filter: { shopId: t.shopId, _id: r.id }, update: { $set: { rack: r.rack } } } })), { session });
    await applyMoves(t.shopId, moves, session);

    await AdjustmentModel.create(
      [
        {
          _id: adjId,
          shopId: t.shopId,
          fy: fyOf(now),
          clientRequestId: input.clientRequestId,
          adjustmentNumber: number,
          type: input.type,
          lines,
          totalValue,
          reason: input.reason,
          notes: input.notes,
          approvedBy: input.type === 'EXPIRY_WRITE_OFF' ? actor.name : undefined,
          createdBy: oid(actor.id),
          createdByName: actor.name,
        },
      ],
      { session },
    );
    await refreshRollups(t.shopId, productIds, session, now);
    await audit(
      { shopId: t.shopId, userId: actor.id, userName: actor.name, action: 'create', module: 'stock', entityId: String(adjId), entityName: number, text: `${actor.name} saved ${number} · ${TYPE_LABEL[input.type]} · ${lines.length} ${lines.length === 1 ? 'batch' : 'batches'}`, ip },
      session,
    );
    return { id: String(adjId), adjustmentNumber: number, lines: lines.length, totalValue };
  });
}

export async function listAdjustments(t: TenantContext, cursor: string | undefined, limit: number) {
  const sort = { field: 'createdAt', dir: -1 as const };
  const rows = await AdjustmentModel.find({ shopId: t.shopId, ...afterCursor(cursor, sort) }).sort({ createdAt: -1, _id: -1 }).limit(limit + 1).lean();
  const { items, meta } = page(rows, limit, (r) => r.createdAt);
  const cost = seesCost(t);
  return {
    items: items.map((a) => ({
      id: String(a._id),
      adjustmentNumber: a.adjustmentNumber,
      type: a.type,
      createdAt: a.createdAt,
      lines: a.lines.length,
      difference: a.lines.reduce((s, l) => s + l.difference, 0),
      reason: a.reason,
      createdByName: a.createdByName,
      approvedBy: a.approvedBy ?? null,
      ...(cost ? { totalValue: a.totalValue } : {}),
    })),
    meta,
  };
}

export async function getAdjustment(t: TenantContext, id: string) {
  const a = await AdjustmentModel.findOne({ shopId: t.shopId, _id: oid(id) }).lean();
  if (!a) throw AppError.notFound('Adjustment not found');
  const cost = seesCost(t);
  const products = await productNames(t.shopId, a.lines.map((l) => l.productId));
  return {
    id: String(a._id),
    adjustmentNumber: a.adjustmentNumber,
    type: a.type,
    createdAt: a.createdAt,
    reason: a.reason,
    notes: a.notes,
    createdByName: a.createdByName,
    approvedBy: a.approvedBy ?? null,
    hasPhoto: a.hasPhoto,
    ...(cost ? { totalValue: a.totalValue } : {}),
    lines: a.lines.map((l) => ({
      productId: String(l.productId),
      productName: l.productName,
      batchId: String(l.batchId),
      batchNumber: l.batchNumber,
      systemQty: l.systemQty,
      actualQty: l.actualQty,
      difference: l.difference,
      rackFrom: l.rackFrom ?? null,
      rackTo: l.rackTo ?? null,
      units: unitsBrief(products.get(String(l.productId))?.units),
      ...(cost ? { value: l.value } : {}),
    })),
  };
}

export async function movements(t: TenantContext, q: MovementsQuery) {
  const sort = { field: 'at', dir: -1 as const };
  const filter: Record<string, unknown> = { shopId: t.shopId };
  if (q.productId) filter.productId = oid(q.productId);
  if (q.batchId) filter.batchId = oid(q.batchId);
  if (q.type) filter.type = q.type;
  if (q.userId) filter.userId = oid(q.userId);
  if (q.from || q.to) filter.at = { ...(q.from ? { $gte: q.from } : {}), ...(q.to ? { $lte: q.to } : {}) };
  const after = afterCursor(q.cursor, sort);
  const rows = await MovementModel.find(Object.keys(after).length ? { ...filter, $and: [after] } : filter)
    .sort({ at: -1, _id: -1 })
    .limit(q.limit + 1)
    .lean();
  const { items, meta } = page(rows, q.limit, (r) => r.at);
  const [products, batches] = await Promise.all([
    productNames(t.shopId, [...new Set(items.map((m) => String(m.productId)))].map(oid)),
    BatchModel.find({ shopId: t.shopId, _id: { $in: items.map((m) => m.batchId) } }).select('batchNumber').lean(),
  ]);
  const bn = new Map(batches.map((b) => [String(b._id), b.batchNumber]));
  return {
    items: items.map((m) => ({
      id: String(m._id),
      at: m.at,
      productId: String(m.productId),
      productName: products.get(String(m.productId))?.name ?? '',
      units: unitsBrief(products.get(String(m.productId))?.units),
      batchId: String(m.batchId),
      batchNumber: bn.get(String(m.batchId)) ?? '',
      type: m.type,
      quantity: m.quantity,
      balanceBefore: m.balanceBefore,
      balanceAfter: m.balanceAfter,
      refType: m.refType,
      refId: m.refId ? String(m.refId) : null,
      refNumber: m.refNumber ?? null,
      reason: m.reason ?? null,
      rackFrom: m.rackFrom ?? null,
      rackTo: m.rackTo ?? null,
      userName: m.userName,
    })),
    meta,
  };
}

/** People who can appear in the ledger: everyone who ever had a place in this shop. */
export async function movementPeople(t: TenantContext) {
  const ms = await MembershipModel.find({ shopId: t.shopId, status: { $in: ['active', 'suspended', 'removed'] } }).select('userId').lean();
  const users = await UserModel.find({ _id: { $in: ms.map((m) => m.userId) } }).select('name email').lean();
  return users.map((u) => ({ id: String(u._id), name: u.name || u.email })).sort((a, b) => a.name.localeCompare(b.name));
}

/** "Why did stock change?" — one batch's ledger summed by type; the sum must equal the batch quantity. */
export async function why(t: TenantContext, batchId: string) {
  const b = await BatchModel.findOne({ shopId: t.shopId, _id: oid(batchId) }).lean();
  if (!b) throw AppError.notFound('Batch not found');
  const p = await ProductModel.findOne({ shopId: t.shopId, _id: b.productId }).select('name units').lean();
  const groups = await MovementModel.aggregate<{ _id: string; quantity: number; count: number; first: Date }>([
    { $match: { shopId: t.shopId, batchId: b._id } },
    { $group: { _id: '$type', quantity: { $sum: '$quantity' }, count: { $sum: 1 }, first: { $min: '$at' } } },
    { $sort: { first: 1 } },
  ]);
  return {
    batch: { id: String(b._id), batchNumber: b.batchNumber, quantity: b.quantity, productId: String(b.productId), productName: p?.name ?? '', units: unitsBrief(p?.units as Units | undefined) },
    byType: groups.map((g) => ({ type: g._id, quantity: g.quantity, count: g.count })),
    ledgerTotal: groups.reduce((s, g) => s + g.quantity, 0),
    count: groups.reduce((s, g) => s + g.count, 0),
    since: groups[0]?.first ?? null,
  };
}

const BUCKETS: Exclude<ExpiryBucket, 'later'>[] = ['expired', 'd30', 'd60', 'd90'];

export async function expiry(t: TenantContext, q: ExpiryQuery) {
  const now = new Date();
  const cost = seesCost(t);
  const live: Record<string, unknown> = { shopId: t.shopId, status: 'active', quantity: { $gt: 0 } };
  const ranges = BUCKETS.map((k) => ({ k, r: expiryRange(k, now) }));
  const summary = await Promise.all(
    ranges.map(async ({ k, r }) => {
      const match: Record<string, unknown> = { ...live, expiryDate: { ...(r.from ? { [k === 'd30' ? '$gte' : '$gt']: r.from } : {}), ...(r.to ? { [k === 'expired' ? '$lt' : '$lte']: r.to } : {}) } };
      const [s] = await BatchModel.aggregate<{ count: number; qty: number; cost: number; mrp: number }>([
        { $match: match },
        {
          $group: {
            _id: null,
            count: { $sum: 1 },
            qty: { $sum: '$quantity' },
            cost: { $sum: { $multiply: ['$quantity', '$costPerBaseUnit'] } },
            mrp: { $sum: { $floor: { $add: [{ $divide: [{ $multiply: ['$mrp', '$quantity'] }, '$salePack'] }, 0.5] } } },
          },
        },
      ]);
      return { bucket: k, count: s?.count ?? 0, quantity: s?.qty ?? 0, mrpValue: s?.mrp ?? 0, ...(cost ? { value: s?.cost ?? 0 } : {}), match };
    }),
  );
  const chosen = summary.find((s) => s.bucket === q.bucket) ?? summary[0];
  const sort = { field: 'expiryDate', dir: 1 as const };
  const after = afterCursor(q.cursor, sort);
  const rows = await BatchModel.find(Object.keys(after).length ? { ...chosen?.match, $and: [after] } : (chosen?.match ?? live))
    .sort({ expiryDate: 1, _id: 1 })
    .limit(q.limit + 1)
    .lean();
  const { items, meta } = page(rows, q.limit, (r) => r.expiryDate);
  const products = await productNames(t.shopId, [...new Set(items.map((b) => String(b.productId)))].map(oid));
  const sups = await SupplierModel.find({ shopId: t.shopId, _id: { $in: [...new Set(items.flatMap((b) => (b.supplierId ? [String(b.supplierId)] : [])))].map(oid) } }).select('name').lean();
  const supName = new Map(sups.map((x) => [String(x._id), x.name]));
  return {
    summary: summary.map(({ match: _m, ...s }) => s),
    items: items.map((b) => {
      const p = products.get(String(b.productId));
      return {
        id: String(b._id),
        productId: String(b.productId),
        productName: p?.name ?? '',
        storageType: p?.storageType ?? 'NORMAL',
        units: unitsBrief(p?.units),
        batchNumber: b.batchNumber,
        expiryDate: b.expiryDate,
        daysLeft: daysLeftOut(b.expiryDate, now),
        quantity: b.quantity,
        rack: b.rack,
        source: b.source,
        supplierId: b.supplierId ? String(b.supplierId) : null,
        supplierName: b.supplierId ? (supName.get(String(b.supplierId)) ?? '') : null,
        mrpValue: amountFor(b.mrp, b.quantity, b.salePack),
        ...(cost ? { value: b.quantity * b.costPerBaseUnit } : {}),
      };
    }),
    meta,
  };
}

/** Batches picked elsewhere (expiry centre, a product) brought into an adjustment. */
export async function batchesByIds(t: TenantContext, ids: string[]) {
  const now = new Date();
  const rows = await BatchModel.find({ shopId: t.shopId, _id: { $in: ids.map(oid) }, status: { $ne: 'returned' } }).lean();
  const products = await productNames(t.shopId, [...new Set(rows.map((b) => String(b.productId)))].map(oid));
  const cost = seesCost(t);
  return rows.map((b) => {
    const p = products.get(String(b.productId));
    return {
      id: String(b._id),
      productId: String(b.productId),
      productName: p?.name ?? '',
      units: unitsBrief(p?.units),
      batchNumber: b.batchNumber,
      expiryDate: b.expiryDate,
      quantity: b.quantity,
      rack: b.rack,
      bucket: bucketOf(b, now),
      ...(cost ? { costPerBaseUnit: b.costPerBaseUnit } : {}),
    };
  });
}

/** Everything on one rack, for the rack sheet and a rack-wise physical count. */
export async function rackBatches(t: TenantContext, rack: string) {
  const now = new Date();
  const rows = await BatchModel.find({ shopId: t.shopId, rack, status: { $ne: 'returned' }, quantity: { $gt: 0 } }).lean();
  const products = await productNames(t.shopId, [...new Set(rows.map((b) => String(b.productId)))].map(oid));
  return rows
    .map((b) => {
      const p = products.get(String(b.productId));
      return {
        id: String(b._id),
        productId: String(b.productId),
        productName: p?.name ?? '',
        units: unitsBrief(p?.units),
        batchNumber: b.batchNumber,
        expiryDate: b.expiryDate,
        quantity: b.quantity,
        bucket: bucketOf(b, now),
      };
    })
    .sort((a, b) => a.productName.localeCompare(b.productName) || a.expiryDate.getTime() - b.expiryDate.getTime());
}

interface LowRow { _id: Types.ObjectId; name: string; photo?: { data?: unknown } | null; units: unknown; stock: { sellable: number; status: string }; reorderLevel: number; reorderQuantity: number }
const LOW: { $in: ('low' | 'out')[] } = { $in: ['low', 'out'] };

const lowIds = async (shopId: Types.ObjectId) => (await ProductModel.find({ shopId, isActive: true, 'stock.status': LOW }).select('_id').lean()).map((p) => p._id);

/** Low or out, the emptiest against its own level first. */
const lowRows = (shopId: Types.ObjectId, ids: Types.ObjectId[] | null, skip: number, limit: number | null) =>
  ProductModel.aggregate<LowRow>([
    { $match: { shopId, isActive: true, 'stock.status': LOW, ...(ids ? { _id: { $in: ids } } : {}) } },
    { $project: { name: 1, nameLower: 1, ...(limit ? { photo: 1 } : {}), units: 1, 'stock.sellable': 1, 'stock.status': 1, reorderLevel: 1, reorderQuantity: 1 } },
    { $addFields: { left: { $divide: ['$stock.sellable', { $max: ['$reorderLevel', 1] }] } } },
    { $sort: { left: 1, nameLower: 1, _id: 1 } },
    ...(skip ? [{ $skip: skip }] : []),
    ...(limit ? [{ $limit: limit }] : []),
  ]);

const suggestionOf = (p: LowRow, target: number) => suggestReorder({ reorderQuantity: p.reorderQuantity, salePack: salePack(p.units as Units) }, p.stock.sellable, 0, target);

/** The low products last bought from one supplier (`none` = never bought), or all of them. */
async function lowOf(shopId: Types.ObjectId, supplierId: string | undefined) {
  if (!supplierId) return null;
  const ids = await lowIds(shopId);
  const last = await lastPurchases(shopId, ids);
  return ids.filter((id) => (supplierId === 'none' ? !last.has(String(id)) : String(last.get(String(id))?.supplierId) === supplierId));
}

/** Below reorder level or out, a page at a time. Daily sales join in B4; until then the reorder quantity drives the suggestion. */
export async function reorder(t: TenantContext, q: ReorderQuery) {
  await refreshStale(t.shopId);
  const cost = seesCost(t);
  const skip = skipOf(q.cursor);
  const [only, total] = await Promise.all([lowOf(t.shopId, q.supplierId), ProductModel.countDocuments({ shopId: t.shopId, isActive: true, 'stock.status': LOW })]);
  const { items, meta } = pageBySkip(await lowRows(t.shopId, only, skip, q.limit + 1), q.limit, skip);
  const ids = items.map((p) => p._id);
  const [last, asked] = await Promise.all([lastPurchases(t.shopId, ids), askedCounts(t.shopId, ids)]);
  return {
    items: items.map((p) => {
      const l = last.get(String(p._id));
      return {
        id: String(p._id),
        name: p.name,
        photo: photoUrl(p.photo),
        units: unitsBrief(p.units as Units),
        sellable: p.stock.sellable,
        status: p.stock.status,
        reorderLevel: p.reorderLevel,
        reorderQuantity: p.reorderQuantity,
        perDay: 0,
        daysLeft: null,
        suggestion: suggestionOf(p, q.target),
        lastSupplier: l ? { id: String(l.supplierId), name: l.supplierName } : null,
        asked: asked.get(String(p._id)) ?? 0,
        ...(cost ? { lastRate: l ? { rate: l.rate, unit: l.unit } : null } : {}),
      };
    }),
    meta: { ...meta, total: only ? only.length : total },
  };
}

/** How many low products were last bought from each supplier; the rows come when one is opened. */
export async function reorderSuppliers(t: TenantContext) {
  await refreshStale(t.shopId);
  const ids = await lowIds(t.shopId);
  const last = await lastPurchases(t.shopId, ids);
  const by = new Map<string, { id: string | null; name: string; count: number }>();
  for (const id of ids) {
    const l = last.get(String(id));
    const key = l ? String(l.supplierId) : 'none';
    const g = by.get(key) ?? { id: l ? key : null, name: l?.supplierName ?? '', count: 0 };
    g.count++;
    by.set(key, g);
  }
  return [...by.values()].sort((a, b) => Number(a.id === null) - Number(b.id === null) || b.count - a.count || a.name.localeCompare(b.name));
}

/** The whole list to send a supplier: name and how much, nothing else. */
export async function reorderOrder(t: TenantContext, target: number, supplierId?: string) {
  await refreshStale(t.shopId);
  const rows = await lowRows(t.shopId, await lowOf(t.shopId, supplierId), 0, null);
  const name = supplierId ? (await SupplierModel.findOne({ shopId: t.shopId, _id: oid(supplierId) }).select('name').lean())?.name : null;
  return {
    supplier: name ?? null,
    lines: rows.map((p) => ({ name: p.name, sellable: p.stock.sellable, saleUnits: suggestionOf(p, target).saleUnits, units: unitsBrief(p.units as Units) })),
  };
}

/** The newest active purchase line of each product: who sent it last and at what rate. */
export async function lastPurchases(shopId: Types.ObjectId, productIds: Types.ObjectId[]) {
  const rows = await PurchaseModel.aggregate<{ _id: Types.ObjectId; supplierId: Types.ObjectId; supplierName: string; rate: number; unit: string; at: Date }>([
    { $match: { shopId, status: 'active', 'lines.productId': { $in: productIds } } },
    { $sort: { invoiceDate: -1, createdAt: -1 } },
    { $unwind: '$lines' },
    { $match: { 'lines.productId': { $in: productIds } } },
    { $group: { _id: '$lines.productId', supplierId: { $first: '$supplierId' }, supplierName: { $first: '$supplierName' }, rate: { $first: '$lines.rate' }, unit: { $first: '$lines.unit' }, at: { $first: '$invoiceDate' } } },
  ]);
  return new Map(rows.map((r) => [String(r._id), r]));
}

const AGING_GROUPS: [RegExp, string][] = [
  [/tablet|capsule/i, 'Tablets & capsules'],
  [/syrup/i, 'Syrups'],
  [/injection/i, 'Injections'],
  [/ointment|drop|cream|gel/i, 'Topicals & drops'],
];

/** Next 6 months of expiring value by category group (sandbox analytics.expiryAging); expired stock counts in this month. */
export async function expiryAging(t: TenantContext, months = 6) {
  const now = new Date();
  const cost = seesCost(t);
  const [y = 0, m = 1] = istMonth(now).split('-').map(Number);
  const labels = Array.from({ length: months }, (_, i) => istMonth(monthEndIST(y, m + i)));
  const end = monthEndIST(y, m + months - 1);
  const value = cost ? { $multiply: ['$quantity', '$costPerBaseUnit'] } : { $floor: { $add: [{ $divide: [{ $multiply: ['$mrp', '$quantity'] }, '$salePack'] }, 0.5] } };
  const rows = await BatchModel.aggregate<{ _id: { p: Types.ObjectId; m: string }; value: number }>([
    { $match: { shopId: t.shopId, status: 'active', quantity: { $gt: 0 }, expiryDate: { $lte: end } } },
    { $group: { _id: { p: '$productId', m: { $dateToString: { format: '%Y-%m', date: '$expiryDate', timezone: '+05:30' } } }, value: { $sum: value } } },
  ]);
  const [products, cats] = await Promise.all([
    ProductModel.find({ shopId: t.shopId, _id: { $in: [...new Set(rows.map((r) => String(r._id.p)))].map(oid) } }).select('categoryId').lean(),
    CategoryModel.find({ shopId: t.shopId }).select('name').lean(),
  ]);
  const catName = new Map(cats.map((c) => [String(c._id), c.name]));
  const groupOf = new Map(products.map((p) => [String(p._id), AGING_GROUPS.find(([re]) => re.test(catName.get(String(p.categoryId)) ?? ''))?.[1] ?? 'Other']));
  const series = new Map<string, number[]>();
  for (const r of rows) {
    const i = Math.max(0, labels.indexOf(r._id.m));
    const g = groupOf.get(String(r._id.p)) ?? 'Other';
    const arr = series.get(g) ?? labels.map(() => 0);
    arr[i] = (arr[i] ?? 0) + r.value;
    series.set(g, arr);
  }
  return { months: labels, basis: cost ? 'cost' : 'mrp', series: [...series.entries()].map(([name, data]) => ({ name, data })) };
}
