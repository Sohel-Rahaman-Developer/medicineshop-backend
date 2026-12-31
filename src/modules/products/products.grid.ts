import { type ClientSession, Types } from 'mongoose';
import { z } from 'zod';
import { AppError } from '../../core/errors';
import type { TenantContext } from '../../core/middleware/tenant';
import { inTransaction } from '../../core/transaction';
import { versionOf } from '../../core/version';
import { monthEnd, objectId, paise } from '../../core/zod';
import { inr, rhu } from '../../utils/money';
import { fromBase, salePack, type Units } from '../../utils/units';
import { type AuditEntry, auditMany } from '../audit/audit.model';
import { assertRate, ratesOf } from '../tax/tax.service';
import { taxRate } from '../tax/tax.validation';
import { BatchModel } from '../stock/batch.model';
import { MovementModel } from '../stock/movement.model';
import { ensureRacks, followRack, refreshRollups } from '../stock/stock.ledger';
import type { Actor } from '../user/actor';
import { ProductModel } from './product.model';
import { duplicateOf, searchKeyOf, seesCost, sellChange } from './products.service';
import { rackCode } from './products.validation';

const PAGE = 100;

export const gridQuerySchema = z.object({ q: z.string().trim().max(60).default(''), page: z.coerce.number().int().min(0).max(1000).default(0) }).strict();
export type GridQuery = z.infer<typeof gridQuerySchema>;

export const gridSaveSchema = z
  .object({
    products: z
      .array(
        z
          .object({
            id: objectId,
            version: z.number().int().nonnegative(),
            name: z.string().trim().min(2, 'Give the product a name').max(120).transform((v) => v.replace(/\s+/g, ' ')).optional(),
            company: z.string().trim().max(80).optional(),
            gstRate: taxRate.optional(),
            sellPrice: paise('Sell price').min(1, 'Sell price must be more than ₹0').nullable().optional(),
            defaultRack: rackCode.optional(),
          })
          .strict(),
      )
      .max(300),
    batches: z
      .array(
        z
          .object({
            id: objectId,
            batchNumber: z.string().trim().min(1, 'Batch number is required').max(20).regex(/^[A-Za-z0-9/-]+$/, 'Use letters, numbers, / and -').optional(),
            expiry: monthEnd.optional(),
            /** Base units. */
            quantity: z.number().int('Quantity must be a whole number').min(1, 'Quantity must be at least 1').max(10_000_000).optional(),
            mrp: paise('MRP').min(1, 'MRP is required').optional(),
            /** Paise per sale unit, before GST. */
            purchaseRate: paise('Purchase rate').optional(),
          })
          .strict(),
      )
      .max(500),
  })
  .strict();
export type GridSave = z.infer<typeof gridSaveSchema>;

/** Only stock typed in by hand and not touched since (one OPENING move, nothing sold or moved; a rack move counts no stock) can be put right in place. */
export const LOCKED_WHY = 'Stock has been sold or moved from this batch — change it with an adjustment';

/** The shop's products with their batches in stock, a page at a time, for the edit grid. */
export async function gridRows(t: TenantContext, q: GridQuery) {
  const filter: Record<string, unknown> = { shopId: t.shopId, isActive: true };
  if (q.q) filter.nameLower = { $regex: q.q.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&') };
  const list = await ProductModel.find(filter).sort({ nameLower: 1, _id: 1 }).skip(q.page * PAGE).limit(PAGE + 1).lean();
  const products = list.slice(0, PAGE);
  const batches = await BatchModel.find({ shopId: t.shopId, productId: { $in: products.map((p) => p._id) }, status: { $ne: 'returned' }, quantity: { $gt: 0 } }).sort({ expiryDate: 1, _id: 1 }).lean();
  const moves = await MovementModel.aggregate<{ _id: Types.ObjectId; n: number }>([{ $match: { shopId: t.shopId, batchId: { $in: batches.map((b) => b._id) }, type: { $ne: 'RACK_MOVE' } } }, { $group: { _id: '$batchId', n: { $sum: 1 } } }]);
  const moved = new Map(moves.map((m) => [String(m._id), m.n]));
  const cost = seesCost(t);
  return {
    products: products.map((p) => {
      const units = p.units as Units;
      return {
        id: String(p._id),
        version: (p as { version?: number }).version ?? 0,
        name: p.name,
        company: p.company,
        gstRate: p.gstRate,
        sellPrice: p.sellPrice ?? null,
        defaultRack: p.defaultRack,
        noExpiry: p.noExpiry,
        units: { base: units.base, sale: units.sale, salePack: salePack(units), purchase: units.purchase },
        batches: batches
          .filter((b) => b.productId.equals(p._id))
          .map((b) => {
            const editable = b.source === 'opening' && b.status === 'active' && b.quantity === b.initialQuantity && moved.get(String(b._id)) === 1;
            return {
              id: String(b._id),
              batchNumber: b.batchNumber,
              expiryDate: b.expiryDate,
              quantity: b.quantity,
              mrp: b.mrp,
              ...(cost ? { purchaseRate: b.purchaseRate, purchaseUnit: b.purchaseUnit } : {}),
              editable: editable && cost,
              locked: editable ? (cost ? null : 'Only people who see costs can correct a batch') : LOCKED_WHY,
            };
          }),
      };
    }),
    more: list.length > PAGE,
  };
}

const fail = (field: string, message: string) => AppError.validation(message, [{ field, message }]);

const openMoves = (shopId: Types.ObjectId, ids: string[], session: ClientSession) => MovementModel.find({ shopId, batchId: { $in: ids }, type: { $ne: 'RACK_MOVE' } }).session(session);

/** Saves the edit grid: product details and hand-typed batches put right, all or nothing. */
export async function saveGrid(t: TenantContext, actor: Actor, input: GridSave, ip?: string) {
  if (input.batches.length && !seesCost(t)) throw AppError.forbidden('Only people who see costs can correct a batch');
  const rates = [...new Set(input.products.flatMap((p) => (p.gstRate === undefined ? [] : [p.gstRate])))];
  const known = rates.length ? new Set((await ratesOf(t)).map((r) => r.rate)) : new Set<number>();
  const odd = rates.find((r) => !known.has(r));
  if (odd !== undefined) await assertRate(t, odd);
  const now = new Date();
  return inTransaction(async (session) => {
    const touched = new Set<string>();
    const logs: AuditEntry[] = [];
    const docs = new Map((input.products.length ? await ProductModel.find({ shopId: t.shopId, _id: { $in: input.products.map((x) => x.id) } }).session(session) : []).map((d) => [String(d._id), d]));
    const saving: { doc: NonNullable<ReturnType<typeof docs.get>>; at: string }[] = [];
    const racks: { code: string; storageType: string }[] = [];
    const shelves: { productId: Types.ObjectId; from: string; to: string }[] = [];
    for (const [i, x] of input.products.entries()) {
      const at = `body.products.${String(i)}`;
      const doc = docs.get(x.id);
      if (!doc) throw fail(`${at}.name`, 'Product not found');
      if (versionOf(doc) !== x.version) throw fail(`${at}.name`, `Someone else changed ${doc.name}. Reload to see the latest.`);
      const notes: string[] = [];
      if (x.name !== undefined && x.name !== doc.name) {
        notes.push(`name ${doc.name} → ${x.name}`);
        doc.set({ name: x.name, nameLower: x.name.toLowerCase(), searchKey: searchKeyOf({ name: x.name, salt: doc.salt, company: x.company ?? doc.company }) });
      }
      if (x.company !== undefined && x.company !== doc.company) {
        notes.push(`company “${doc.company}” → “${x.company}”`);
        doc.set({ company: x.company, searchKey: searchKeyOf({ name: x.name ?? doc.name, salt: doc.salt, company: x.company }) });
      }
      if (x.gstRate !== undefined && x.gstRate !== doc.gstRate) {
        notes.push(`GST ${String(doc.gstRate)}% → ${String(x.gstRate)}%`);
        doc.set({ gstRate: x.gstRate });
      }
      const sell = sellChange(doc.sellPrice, x.sellPrice);
      if (sell) {
        notes.push(sell);
        doc.set({ sellPrice: x.sellPrice ?? undefined, sellPriceAt: now });
      }
      if (x.defaultRack !== undefined && x.defaultRack !== doc.defaultRack) {
        racks.push({ code: x.defaultRack, storageType: doc.storageType });
        shelves.push({ productId: doc._id, from: doc.defaultRack, to: x.defaultRack });
        notes.push(`rack ${doc.defaultRack || '—'} → ${x.defaultRack || '—'}`);
        doc.set({ defaultRack: x.defaultRack });
      }
      if (!notes.length) continue;
      saving.push({ doc, at });
      logs.push({ shopId: t.shopId, userId: actor.id, userName: actor.name, action: 'update', module: 'products', entityId: x.id, entityName: doc.name, text: `${actor.name} updated product ${doc.name} (edit grid): ${notes.join(' · ')}`, ip });
      touched.add(x.id);
    }
    await ensureRacks(t.shopId, racks, session);
    if (saving.length) {
      await ProductModel.bulkSave(saving.map((x) => x.doc), { session }).catch((err: unknown) => {
        const dup = duplicateOf(err);
        if (dup) throw fail(`${saving[dup.index]?.at ?? 'body.products.0'}.name`, 'A product with this name already exists');
        throw err;
      });
    }
    const products = saving.length;

    const fixedN = await correctBatches(t, actor, input.batches, session, { via: 'edit grid', at: (i) => `body.batches.${String(i)}`, ip }, logs, touched);
    // After the fixes, so a rack move's balance is the corrected quantity.
    const shelved = await followRack(t.shopId, shelves, actor, session, now);
    await auditMany(logs, session);
    await refreshRollups(t.shopId, [...touched].map((id) => new Types.ObjectId(id)), session, now);
    return { products, batches: fixedN, moved: shelved };
  });
}

export type BatchEdit = GridSave['batches'][number];

/** Hand-typed stock nothing has touched yet, put right in place (Quick entry and the Excel import's "Correct my stock"). */
export async function correctBatches(t: TenantContext, actor: Actor, edits: BatchEdit[], session: ClientSession, opts: { via: string; at: (i: number) => string; ip?: string }, logs: AuditEntry[], touched: Set<string>): Promise<number> {
  const ids = edits.map((x) => x.id);
  const rows = new Map((ids.length ? await BatchModel.find({ shopId: t.shopId, _id: { $in: ids } }).session(session) : []).map((b) => [String(b._id), b]));
  const ledger = new Map<string, Awaited<ReturnType<typeof openMoves>>>();
  for (const m of ids.length ? await openMoves(t.shopId, ids, session) : []) ledger.set(String(m.batchId), [...(ledger.get(String(m.batchId)) ?? []), m]);
  const productIds = [...rows.values()].map((b) => b.productId);
  const owners = new Map((ids.length ? await ProductModel.find({ shopId: t.shopId, _id: { $in: productIds } }).select('name units noExpiry lastMrp').session(session).lean() : []).map((p) => [String(p._id), p]));
  // Their other batches, so a corrected number can't land on one already in stock; kept up to date as rows are worked out.
  const inStock = new Map<string, { productId: Types.ObjectId; batchNumberUpper: string; expiryDate: Date }>((ids.length ? await BatchModel.find({ shopId: t.shopId, productId: { $in: productIds } }).select('productId batchNumberUpper expiryDate').session(session).lean() : []).map((b) => [String(b._id), b]));
  const fixed: NonNullable<ReturnType<typeof rows.get>>[] = [];
  const moved: Awaited<ReturnType<typeof openMoves>> = [];
  const mrps: { id: Types.ObjectId; mrp: number }[] = [];
  for (const [i, x] of edits.entries()) {
    const at = opts.at(i);
    const b = rows.get(x.id);
    if (!b) throw fail(`${at}.batchNumber`, 'Batch not found');
    const moves = ledger.get(x.id) ?? [];
    const opening = moves[0];
    if (b.source !== 'opening' || b.status !== 'active' || b.quantity !== b.initialQuantity || moves.length !== 1 || opening?.type !== 'OPENING') throw fail(`${at}.batchNumber`, LOCKED_WHY);
    const p = owners.get(String(b.productId));
    if (!p) throw AppError.internal();
    const units = p.units as Units;
    const pack = salePack(units);
    const next = {
      batchNumber: x.batchNumber?.toUpperCase() ?? b.batchNumber,
      expiryDate: p.noExpiry || !x.expiry ? b.expiryDate : x.expiry,
      quantity: x.quantity ?? b.quantity,
      mrp: x.mrp ?? b.mrp,
      purchaseRate: x.purchaseRate ?? b.purchaseRate,
    };
    if (x.quantity !== undefined && x.quantity % pack !== 0 && !units.allowLooseSale) throw fail(`${at}.quantity`, `Quantity must be whole ${units.sale.toLowerCase()}s`);
    const notes: string[] = [];
    if (next.batchNumber !== b.batchNumber) notes.push(`batch ${b.batchNumber} → ${next.batchNumber}`);
    if (next.expiryDate.getTime() !== b.expiryDate.getTime()) notes.push('expiry changed');
    if (next.quantity !== b.quantity) notes.push(`quantity ${fromBase(b.quantity, units)} → ${fromBase(next.quantity, units)}`);
    if (next.mrp !== b.mrp) notes.push(`MRP ${inr(b.mrp)} → ${inr(next.mrp)}`);
    if (next.purchaseRate !== b.purchaseRate) notes.push(`rate ${inr(b.purchaseRate)} → ${inr(next.purchaseRate)}`);
    if (!notes.length) continue;
    if (next.batchNumber !== b.batchNumber || next.expiryDate.getTime() !== b.expiryDate.getTime()) {
      const upper = next.batchNumber.toUpperCase();
      const clash = [...inStock].some(([id, o]) => id !== x.id && o.productId.equals(b.productId) && o.batchNumberUpper === upper && o.expiryDate.getTime() === next.expiryDate.getTime());
      if (clash) throw fail(`${at}.batchNumber`, `Batch ${next.batchNumber} with this expiry is already in stock`);
    }
    const cost = rhu(next.purchaseRate, pack);
    const oldMrp = b.mrp;
    b.set({ ...next, batchNumberUpper: next.batchNumber.toUpperCase(), initialQuantity: next.quantity, costPerBaseUnit: cost });
    inStock.set(x.id, { productId: b.productId, batchNumberUpper: b.batchNumberUpper, expiryDate: b.expiryDate });
    fixed.push(b);
    opening.set({ quantity: next.quantity, balanceAfter: opening.balanceBefore + next.quantity, costPerBaseUnit: cost, refNumber: next.batchNumber });
    moved.push(opening);
    if (p.lastMrp === oldMrp && next.mrp !== oldMrp) {
      p.lastMrp = next.mrp;
      mrps.push({ id: b.productId, mrp: next.mrp });
    }
    logs.push({ shopId: t.shopId, userId: actor.id, userName: actor.name, action: 'update', module: 'stock', entityId: String(b._id), entityName: `${p.name} · ${next.batchNumber}`, text: `${actor.name} corrected opening stock of ${p.name} (${opts.via}): ${notes.join(' · ')}`, ip: opts.ip });
    touched.add(String(b.productId));
  }
  if (fixed.length) {
    await BatchModel.bulkSave(fixed, { session });
    await MovementModel.bulkSave(moved, { session });
  }
  if (mrps.length) await ProductModel.bulkWrite(mrps.map((m) => ({ updateOne: { filter: { shopId: t.shopId, _id: m.id }, update: { $set: { lastMrp: m.mrp } } } })), { session });
  return fixed.length;
}
