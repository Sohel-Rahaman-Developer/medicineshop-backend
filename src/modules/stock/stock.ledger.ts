import type { ClientSession, Types } from 'mongoose';
import { AppError } from '../../core/errors';
import { fyOf } from '../../utils/fy';
import { salePack, type Units } from '../../utils/units';
import { ProductModel } from '../products/product.model';
import { RackModel, type StorageType } from '../racks/rack.model';
import type { Actor } from '../user/actor';
import { BatchModel } from './batch.model';
import { MovementModel, type MovementType } from './movement.model';
import { rollup, type BatchLike } from './stock.domain';

export interface MoveMeta {
  type: MovementType;
  refType: string;
  refId?: Types.ObjectId;
  refNumber?: string;
  reason?: string;
  rackFrom?: string;
  rackTo?: string;
  actor: Actor;
  at: Date;
}

const gone = () => AppError.conflict('Not enough stock in this batch. Someone may have just used it — reload and try again.');

const entryOf = (shopId: Types.ObjectId, m: { productId: Types.ObjectId; batchId: Types.ObjectId; qty: number; before: number; cost: number }, meta: MoveMeta) => ({
  shopId,
  fy: fyOf(meta.at),
  productId: m.productId,
  batchId: m.batchId,
  type: meta.type,
  quantity: m.qty,
  balanceBefore: m.before,
  balanceAfter: m.before + m.qty,
  costPerBaseUnit: m.cost,
  refType: meta.refType,
  refId: meta.refId,
  refNumber: meta.refNumber,
  reason: meta.reason,
  rackFrom: meta.rackFrom,
  rackTo: meta.rackTo,
  userId: meta.actor.id,
  userName: meta.actor.name,
  at: meta.at,
});

/**
 * With applyMoves below, the only writer of Batch.quantity (PLAN §12). The `quantity >= need` filter is the lock: two
 * requests can't both take the last strip — the second one finds nothing and gets a 409.
 */
export async function applyMove(shopId: Types.ObjectId, batchId: Types.ObjectId, qty: number, meta: MoveMeta, session: ClientSession) {
  const filter = qty < 0 ? { shopId, _id: batchId, quantity: { $gte: -qty } } : { shopId, _id: batchId };
  const before = await BatchModel.findOneAndUpdate(filter, { $inc: { quantity: qty } }, { session, returnDocument: 'before' }).lean();
  if (!before) throw gone();
  await MovementModel.create([entryOf(shopId, { productId: before.productId, batchId, qty, before: before.quantity, cost: before.costPerBaseUnit }, meta)], { session });
  return { before: before.quantity, after: before.quantity + qty, productId: before.productId };
}

export interface Move {
  batchId: Types.ObjectId;
  qty: number;
  meta: MoveMeta;
  /** Cost for the ledger line, when a later move in the same list changes the batch's cost. */
  cost?: number;
}

/**
 * Many moves of one entry in three round trips, however long the bill. The same lock: each batch's update is pinned to
 * the quantity just read, and a bill running beside it makes the transaction start again. Gives each batch's quantity after.
 */
export async function applyMoves(shopId: Types.ObjectId, moves: Move[], session: ClientSession): Promise<Map<string, number>> {
  const [only] = moves;
  if (!only) return new Map();
  if (moves.length === 1) return new Map([[String(only.batchId), (await applyMove(shopId, only.batchId, only.qty, only.meta, session)).after]]);
  const ids = [...new Set(moves.map((m) => String(m.batchId)))];
  const rows = await BatchModel.find({ shopId, _id: { $in: ids } }).select('productId quantity costPerBaseUnit').session(session).lean();
  const byId = new Map(rows.map((b) => [String(b._id), b]));
  const after = new Map(rows.map((b) => [String(b._id), b.quantity]));
  const entries = moves.map((m) => {
    const key = String(m.batchId);
    const b = byId.get(key);
    const before = after.get(key);
    if (!b || before === undefined || (m.qty < 0 && before < -m.qty)) throw gone();
    after.set(key, before + m.qty);
    return entryOf(shopId, { productId: b.productId, batchId: b._id, qty: m.qty, before, cost: m.cost ?? b.costPerBaseUnit }, m.meta);
  });
  const res = await BatchModel.bulkWrite(
    rows.map((b) => ({ updateOne: { filter: { shopId, _id: b._id, quantity: b.quantity }, update: { $inc: { quantity: (after.get(String(b._id)) ?? b.quantity) - b.quantity } } } })),
    { session },
  );
  if (res.matchedCount !== rows.length) throw gone();
  await MovementModel.insertMany(entries, { session });
  return after;
}

/** Batches emptied by going back to the supplier are done with. */
export async function markReturned(shopId: Types.ObjectId, after: Map<string, number>, session: ClientSession) {
  const empty = [...after].filter(([, left]) => left === 0).map(([id]) => id);
  if (empty.length) await BatchModel.updateMany({ shopId, _id: { $in: empty } }, { $set: { status: 'returned' } }, { session });
}

const staleIds = async (shopId: Types.ObjectId, now: Date) => (await ProductModel.find({ shopId, 'stock.validUntil': { $lt: now } }).select('_id').limit(500).lean()).map((p) => p._id);

/** Many rollups in three round trips: the products, their batches, one bulk write. Reads can't run side by side in a transaction. */
async function refreshIds(shopId: Types.ObjectId, ids: Types.ObjectId[], now: Date, session?: ClientSession) {
  if (!ids.length) return;
  const readProducts = () => ProductModel.find({ shopId, _id: { $in: ids } }).select('reorderLevel units stock.rev').session(session ?? null).lean();
  const readBatches = () =>
    BatchModel.find({ shopId, productId: { $in: ids }, status: { $ne: 'returned' } })
      .select('productId quantity status expiryDate receivedAt costPerBaseUnit mrp')
      .session(session ?? null)
      .lean<(BatchLike & { productId: Types.ObjectId })[]>();
  const [products, batches] = session ? [await readProducts(), await readBatches()] : await Promise.all([readProducts(), readBatches()]);
  if (!products.length) return;
  const byProduct = new Map<string, BatchLike[]>();
  for (const b of batches) {
    const key = String(b.productId);
    const list = byProduct.get(key);
    if (list) list.push(b);
    else byProduct.set(key, [b]);
  }
  await ProductModel.bulkWrite(
    products.map((p) => ({
      updateOne: {
        filter: { shopId, _id: p._id, 'stock.rev': p.stock.rev },
        update: { $set: { stock: { ...rollup(byProduct.get(String(p._id)) ?? [], { reorderLevel: p.reorderLevel, salePack: salePack(p.units as Units) }, now), rev: p.stock.rev + 1 } } },
      },
    })),
    { ordered: false, session },
  );
}

/** Rewrites product rollups inside the caller's transaction; a concurrent change makes the transaction retry. */
export async function refreshRollups(shopId: Types.ObjectId, productIds: Types.ObjectId[], session: ClientSession, now = new Date()) {
  await refreshIds(shopId, productIds, now, session);
}

/** Expiry only happens at month end, so a rollup goes stale only when its next sellable batch expires. */
export async function refreshStale(shopId: Types.ObjectId, now = new Date()) {
  await refreshIds(shopId, await staleIds(shopId, now), now);
}

/** Reads beside the stale check; only when a rollup went stale does it refresh and read again — one round trip most days. */
export async function freshRead<T>(shopId: Types.ObjectId, read: () => Promise<T>, now = new Date()): Promise<T> {
  const [stale, first] = await Promise.all([staleIds(shopId, now), read()]);
  if (!stale.length) return first;
  await refreshIds(shopId, stale, now);
  return read();
}

/** A product's new rack takes its stock along: batches on the old rack or on none move, each with a RACK_MOVE line. */
export async function followRack(shopId: Types.ObjectId, changes: { productId: Types.ObjectId; from: string; to: string }[], actor: Actor, session: ClientSession, at = new Date()) {
  const live = changes.filter((c) => c.to && c.to !== c.from);
  if (!live.length) return 0;
  const byProduct = new Map(live.map((c) => [String(c.productId), c]));
  const batches = await BatchModel.find({ shopId, productId: { $in: live.map((c) => c.productId) }, status: { $ne: 'returned' }, quantity: { $gt: 0 } }).select('productId rack').session(session).lean();
  const moving = batches.flatMap((b) => {
    const c = byProduct.get(String(b.productId));
    return c && b.rack !== c.to && (b.rack === c.from || b.rack === '') ? [{ id: b._id, from: b.rack, to: c.to }] : [];
  });
  if (!moving.length) return 0;
  await BatchModel.bulkWrite(moving.map((m) => ({ updateOne: { filter: { shopId, _id: m.id }, update: { $set: { rack: m.to } } } })), { session });
  await applyMoves(shopId, moving.map((m) => ({ batchId: m.id, qty: 0, meta: { type: 'RACK_MOVE', refType: 'PRODUCT', reason: 'Product rack changed', rackFrom: m.from, rackTo: m.to, actor, at } })), session);
  return moving.length;
}

/** Rack codes are free text (PLAN §11); an unknown one joins the rack master so it autocompletes next time. */
export async function ensureRacks(shopId: Types.ObjectId, racks: { code: string; storageType: string }[], session: ClientSession) {
  const types = new Map<string, StorageType>();
  for (const r of racks) if (r.code && !types.has(r.code)) types.set(r.code, r.storageType === 'COLD' ? 'COLD' : 'NORMAL');
  if (!types.size) return;
  await RackModel.bulkWrite(
    [...types].map(([code, storageType]) => ({ updateOne: { filter: { shopId, code }, update: { $setOnInsert: { shopId, code, name: '', storageType, isActive: true } }, upsert: true } })),
    { session },
  );
}
