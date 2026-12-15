import { Types, type ClientSession } from 'mongoose';
import { afterCursor, page } from '../../core/cursor';
import { AppError } from '../../core/errors';
import { once } from '../../core/idempotency';
import type { TenantContext } from '../../core/middleware/tenant';
import { inTransaction } from '../../core/transaction';
import { istYmd } from '../../utils/date';
import { fyOf } from '../../utils/fy';
import { inr } from '../../utils/money';
import { conv, salePack, type Units } from '../../utils/units';
import { audit, auditMany } from '../audit/audit.model';
import { nextNumber } from '../counters/counter.model';
import { ProductModel } from '../products/product.model';
import { sellChange } from '../products/products.service';
import { BatchModel } from '../stock/batch.model';
import { applyMoves, markReturned, type MoveMeta, refreshRollups } from '../stock/stock.ledger';
import { lotOf } from '../stock/stock.domain';
import { lotKey, mergeTargets, mrpDiffers, receiveBatches, type Receipt } from '../stock/stock.service';
import { chargeInvoice, credit, reverseInvoice } from '../suppliers/supplier.ledger';
import { SupplierModel } from '../suppliers/supplier.model';
import { refundIn } from '../suppliers/suppliers.service';
import type { Actor } from '../user/actor';
import { purchaseLine, purchaseTotals } from './purchase.domain';
import { PurchaseModel, PurchaseReturnModel, SupplierPaymentModel, type PayMode } from './purchase.model';
import type { PurchaseInput, PurchaseListQuery } from './purchases.validation';

const DAY = 24 * 60 * 60 * 1000;
const oid = (id: string) => new Types.ObjectId(id);
const unitsBrief = (u: Units) => ({ base: u.base, sale: u.sale, purchase: u.purchase, salePack: salePack(u), conversions: u.conversions });
const lineError = (i: number, message: string) => AppError.validation(message, [{ field: `body.lines.${String(i)}`, message }]);

/** Everything the entry screen pre-fills for a product: last purchase, last MRP and batches the merge rule would hit. */
export async function lineInfo(t: TenantContext, productId: string) {
  const [one] = await lineInfos(t, [productId]);
  if (!one) throw AppError.notFound('Product not found');
  return one;
}

/** The same for every line of a bill at once; a product not found is left out. */
export async function lineInfos(t: TenantContext, productIds: string[]) {
  const ids = [...new Set(productIds)].map(oid);
  const [products, lasts, batches] = await Promise.all([
    ProductModel.find({ shopId: t.shopId, _id: { $in: ids } }).select('name company units gstRate defaultRack storageType isActive scheduleType noExpiry sellPrice').lean(),
    PurchaseModel.aggregate<{ _id: Types.ObjectId; line: { rate: number; unit: string; discountPercent: number; gstRate: number; mrp: number; rack: string }; supplierName: string; invoiceDate: Date }>([
      { $match: { shopId: t.shopId, status: 'active', 'lines.productId': { $in: ids } } },
      { $project: { supplierName: 1, invoiceDate: 1, createdAt: 1, lines: { $filter: { input: '$lines', cond: { $in: ['$$this.productId', ids] } } } } },
      { $unwind: { path: '$lines', includeArrayIndex: 'at' } },
      { $sort: { invoiceDate: -1, createdAt: -1, at: 1 } },
      { $group: { _id: '$lines.productId', supplierName: { $first: '$supplierName' }, invoiceDate: { $first: '$invoiceDate' }, line: { $first: '$lines' } } },
    ]),
    BatchModel.aggregate<{ _id: Types.ObjectId; latest: { mrp: number; minPrice?: number }; batches: { _id: Types.ObjectId; batchNumber: string; expiryDate: Date; mrp: number; quantity: number; status: string }[] }>([
      { $match: { shopId: t.shopId, productId: { $in: ids } } },
      { $sort: { receivedAt: -1, _id: -1 } },
      { $group: { _id: '$productId', latest: { $first: { mrp: '$mrp', minPrice: '$minPrice' } }, batches: { $push: { _id: '$_id', batchNumber: '$batchNumber', expiryDate: '$expiryDate', mrp: '$mrp', quantity: '$quantity', status: '$status' } } } },
      { $project: { latest: 1, batches: { $slice: [{ $filter: { input: '$batches', cond: { $ne: ['$$this.status', 'returned'] } } }, 60] } } },
    ]),
  ]);
  const lastOf = new Map(lasts.map((x) => [String(x._id), x]));
  const stockOf = new Map(batches.map((x) => [String(x._id), x]));
  return products.map((p) => {
    const last = lastOf.get(String(p._id));
    const stock = stockOf.get(String(p._id));
    return {
      product: { id: String(p._id), name: p.name, company: p.company, units: unitsBrief(p.units as Units), gstRate: p.gstRate, defaultRack: p.defaultRack, storageType: p.storageType, isActive: p.isActive, scheduleType: p.scheduleType, noExpiry: p.noExpiry, sellPrice: p.sellPrice ?? null },
      last: last
        ? { rate: last.line.rate, unit: last.line.unit, discountPercent: last.line.discountPercent, gstRate: last.line.gstRate, mrp: last.line.mrp, rack: last.line.rack, supplierName: last.supplierName, invoiceDate: last.invoiceDate }
        : null,
      lastMrp: stock?.latest.mrp ?? null,
      lastMinPrice: stock?.latest.minPrice ?? null,
      batches: (stock?.batches ?? []).map((b) => ({ id: String(b._id), batchNumber: b.batchNumber, expiryDate: b.expiryDate, mrp: b.mrp, quantity: b.quantity })),
    };
  });
}

export async function create(t: TenantContext, actor: Actor, input: PurchaseInput, ip?: string) {
  return once(t.shopId, 'purchase', input.clientRequestId, (session) => savePurchase(t, actor, input, session, ip));
}

/** The purchase itself — stock in, supplier charged, audit. The caller owns the transaction (purchase entry, bill import). */
export async function savePurchase(t: TenantContext, actor: Actor, input: PurchaseInput, session: ClientSession, ip?: string) {
  const now = new Date();
  const sup = await SupplierModel.findOne({ shopId: t.shopId, _id: oid(input.supplierId) }).session(session).lean();
  if (!sup) throw AppError.notFound('Supplier not found');
  if (!sup.isActive) throw AppError.conflict(`${sup.name} is deactivated. Reactivate the supplier first.`);
  const invoiceLower = input.invoiceNumber.toLowerCase();
  if (await PurchaseModel.exists({ shopId: t.shopId, supplierId: sup._id, invoiceNumberLower: invoiceLower, status: 'active' }).session(session)) {
    throw AppError.conflict(`Invoice ${input.invoiceNumber} from ${sup.name} is already entered.`, { reason: 'DUPLICATE_INVOICE' });
  }

  const ids = [...new Set(input.lines.map((l) => l.productId))].map(oid);
  const products = await ProductModel.find({ shopId: t.shopId, _id: { $in: ids } }).session(session).lean();
  const byId = new Map(products.map((p) => [String(p._id), p]));
  const seen = new Set<string>();
  const lots: { batchNumber: string; expiry: Date }[] = [];
  const lotDay = istYmd(input.invoiceDate);
  for (const [i, l] of input.lines.entries()) {
    const p = byId.get(l.productId);
    if (!p) throw lineError(i, `Line ${String(i + 1)}: product not found`);
    if (!p.isActive) throw lineError(i, `Line ${String(i + 1)}: ${p.name} is deactivated`);
    const u = p.units as Units;
    if (l.unit !== u.sale && l.unit !== u.purchase) throw lineError(i, `Line ${String(i + 1)}: buy ${p.name} in ${u.purchase} or ${u.sale}`);
    const lot = lotOf(p, l.batchNumber, l.expiry, lotDay);
    if ('field' in lot) throw lineError(i, `Line ${String(i + 1)}: ${p.name} — ${lot.message}`);
    lots.push(lot);
    if (lot.expiry.getTime() < now.getTime()) throw lineError(i, `Line ${String(i + 1)}: batch ${lot.batchNumber} has already expired — don’t take it into stock`);
    const key = `${l.productId}|${lot.batchNumber.toUpperCase()}|${String(lot.expiry.getTime())}`;
    if (seen.has(key)) throw lineError(i, `Line ${String(i + 1)}: ${p.name} batch ${lot.batchNumber} is listed twice — put it on one line`);
    seen.add(key);
  }
  const latest = await BatchModel.aggregate<{ _id: Types.ObjectId; mrp: number }>([
    { $match: { shopId: t.shopId, productId: { $in: ids } } },
    { $sort: { receivedAt: -1, _id: -1 } },
    { $group: { _id: '$productId', mrp: { $first: '$mrp' } } },
  ]).session(session);
  const lastMrp = new Map(latest.map((x) => [String(x._id), x.mrp]));
  const unsaid = input.lines.flatMap((l, i) => (l.mrpChoice ? [] : [{ i, l, lot: lots[i] }]));
  const onShelf = await mergeTargets(t.shopId, unsaid.map(({ l, lot }) => ({ productId: oid(l.productId), batchNumber: lot?.batchNumber ?? '' })), session);
  const conflicts = unsaid.flatMap(({ i, l, lot }) => {
    const same = lot && onShelf.get(lotKey(l.productId, lot.batchNumber, lot.expiry));
    return same && same.mrp !== l.mrp ? [{ index: i, productName: byId.get(l.productId)?.name ?? '', batch: { id: String(same._id), batchNumber: same.batchNumber, mrp: same.mrp }, mrp: l.mrp }] : [];
  });
  const first = conflicts[0];
  if (first) {
    const b = { _id: oid(first.batch.id), batchNumber: first.batch.batchNumber, expiryDate: lots[first.index]?.expiry ?? now, mrp: first.batch.mrp };
    throw mrpDiffers(b, first.mrp, { lines: conflicts });
  }

  const purchaseId = new Types.ObjectId();
  const number = await nextNumber(t.shopId, 'purchase', now, session);
  const lines = [];
  const mrpChanges = [];
  const work = input.lines.map((l, i) => {
    const p = byId.get(l.productId);
    const lot = lots[i];
    if (!p || !lot) throw AppError.internal();
    const c = conv(p.units as Units, l.unit);
    const calc = purchaseLine({ quantity: l.quantity, freeQuantity: l.freeQuantity, rate: l.rate, discountPercent: l.discountPercent, gstRate: l.gstRate, conv: c });
    const receipt: Receipt = {
      p,
      input: { batchNumber: lot.batchNumber, expiry: lot.expiry, mfg: l.mfg, mrp: l.mrp, minPrice: l.minPrice, rack: l.rack, mrpChoice: l.mrpChoice },
      src: { source: 'purchase', quantity: calc.baseQty, freeQuantity: calc.freeBase, purchaseRate: l.rate, purchaseUnit: l.unit, costPerBaseUnit: calc.costPerBaseUnit, supplierId: sup._id, purchaseId, invoiceNumber: input.invoiceNumber, refNumber: number },
    };
    return { l, p, lot, c, calc, receipt };
  });
  const received = await receiveBatches(t.shopId, work.map((w) => w.receipt), actor, session, now);
  for (const [i, { l, p, lot, c, calc }] of work.entries()) {
    const got = received[i];
    if (!got) throw AppError.internal();
    const before = got.how === 'merged' ? got.mrpBefore : (lastMrp.get(l.productId) ?? null);
    if (before !== null && before !== l.mrp) mrpChanges.push({ productId: p._id, productName: p.name, batchNumber: got.batchNumber, from: before, to: l.mrp });
    lines.push({
      productId: p._id,
      productName: p.name,
      batchId: oid(got.batchId),
      batchNumber: got.batchNumber,
      expiryDate: lot.expiry,
      mfgDate: l.mfg,
      quantity: l.quantity,
      freeQuantity: l.freeQuantity,
      unit: l.unit,
      conv: c,
      quantityInBase: calc.baseQty,
      freeInBase: calc.freeBase,
      rate: l.rate,
      discountPercent: l.discountPercent,
      grossAmount: calc.gross,
      discountAmount: calc.discount,
      taxableAmount: calc.taxable,
      gstRate: l.gstRate,
      cgst: calc.cgst,
      sgst: calc.sgst,
      igst: 0,
      totalAmount: calc.total,
      mrp: l.mrp,
      minPrice: l.minPrice ?? undefined,
      sellPrice: l.sellPrice ?? undefined,
      landingPerUnit: calc.landingPerUnit,
      costPerBaseUnit: calc.costPerBaseUnit,
      rack: got.rack,
      how: got.how,
    });
  }
  const tt = purchaseTotals(lines.map((l) => ({ gross: l.grossAmount, discount: l.discountAmount, taxable: l.taxableAmount, cgst: l.cgst, sgst: l.sgst })));
  const pay = input.payment;
  const paying = pay.full && pay.mode !== 'CREDIT' ? tt.grandTotal : pay.amount;
  if (pay.amount > tt.grandTotal) throw AppError.validation(`Paid can’t be more than the total ${inr(tt.grandTotal)}`, [{ field: 'body.payment.amount', message: `Paid can’t be more than the total ${inr(tt.grandTotal)}` }]);

  const dupInvoice = (err: unknown): never => {
    if ((err as { code?: number }).code === 11000) throw AppError.conflict(`Invoice ${input.invoiceNumber} from ${sup.name} is already entered.`, { reason: 'DUPLICATE_INVOICE' });
    throw err;
  };
  await PurchaseModel.create(
    [
      {
        _id: purchaseId,
        shopId: t.shopId,
        fy: fyOf(input.invoiceDate),
        clientRequestId: input.clientRequestId,
        purchaseNumber: number,
        invoiceNumber: input.invoiceNumber,
        invoiceNumberLower: invoiceLower,
        supplierId: sup._id,
        supplierName: sup.name,
        invoiceDate: input.invoiceDate,
        dueDate: input.dueDate ?? new Date(input.invoiceDate.getTime() + sup.creditDays * DAY),
        receivedDate: now,
        lines,
        subtotal: tt.subtotal,
        totalDiscount: tt.discount,
        taxableAmount: tt.taxable,
        cgst: tt.cgst,
        sgst: tt.sgst,
        igst: 0,
        roundOff: tt.roundOff,
        grandTotal: tt.grandTotal,
        paidAmount: 0,
        dueAmount: tt.grandTotal,
        paymentStatus: 'unpaid',
        mrpChanges,
        notes: input.notes,
        createdBy: oid(actor.id),
        createdByName: actor.name,
      },
    ],
    { session },
  ).catch(dupInvoice);
  const fromAdvance = await chargeInvoice(t.shopId, sup._id, purchaseId, tt.grandTotal, now, session);
  let payment = null;
  if (paying > 0) {
    const mode: PayMode = pay.mode === 'CREDIT' ? 'CASH' : pay.mode;
    payment = await recordPayment(t, actor, sup, { amount: paying, mode, fromDrawer: mode === 'CASH' ? pay.fromDrawer : false, reference: pay.reference, notes: `With ${number}`, clientRequestId: input.clientRequestId }, now, session, purchaseId);
  }
  // New stock may bring a new sell price: one per product, the last line wins.
  const sells = new Map(input.lines.filter((l) => l.sellPrice !== undefined).map((l) => [l.productId, l.sellPrice ?? null]));
  const priced = [...sells].flatMap(([id, price]) => {
    const p = byId.get(id);
    const change = p ? sellChange(p.sellPrice, price) : null;
    return p && change ? [{ p, price, change }] : [];
  });
  if (priced.length) {
    await ProductModel.bulkWrite(priced.map(({ p, price }) => ({ updateOne: { filter: { shopId: t.shopId, _id: p._id }, update: { ...(price ? { $set: { sellPrice: price, sellPriceAt: now } } : { $set: { sellPriceAt: now }, $unset: { sellPrice: 1 } }), $inc: { version: 1 } } } })), { session });
    await auditMany(priced.map(({ p, change }) => ({ shopId: t.shopId, userId: actor.id, userName: actor.name, action: 'update', module: 'products', entityId: String(p._id), entityName: p.name, text: `${actor.name} changed ${p.name}: ${change} (purchase ${number})`, ip })), session);
  }
  await refreshRollups(t.shopId, ids, session, now);
  await audit(
    { shopId: t.shopId, userId: actor.id, userName: actor.name, action: 'create', module: 'purchases', entityId: String(purchaseId), entityName: number, text: `${actor.name} entered ${number} from ${sup.name} · ${inr(tt.grandTotal)} · ${String(lines.length)} ${lines.length === 1 ? 'line' : 'lines'}`, ip },
    session,
  );
  return { id: String(purchaseId), purchaseNumber: number, grandTotal: tt.grandTotal, lines: lines.length, fromAdvance, paymentNumber: payment?.paymentNumber ?? null };
}

interface PayArgs {
  amount: number;
  mode: PayMode;
  fromDrawer: boolean;
  reference: string;
  notes: string;
  clientRequestId: string;
}

/** Writes a SupplierPayment and spreads it; the caller owns the transaction. */
export async function recordPayment(t: TenantContext, actor: Actor, sup: { _id: Types.ObjectId; name: string }, a: PayArgs, now: Date, session: import('mongoose').ClientSession, preferId?: Types.ObjectId) {
  const id = new Types.ObjectId();
  const paymentNumber = await nextNumber(t.shopId, 'supplierPayment', now, session);
  const { applied, advanceAdded } = await credit(t.shopId, sup._id, a.amount, { kind: 'payment', refId: id, refNumber: paymentNumber, at: now }, session, preferId);
  await SupplierPaymentModel.create(
    [
      {
        _id: id,
        shopId: t.shopId,
        fy: fyOf(now),
        clientRequestId: a.clientRequestId,
        paymentNumber,
        supplierId: sup._id,
        supplierName: sup.name,
        amount: a.amount,
        applied,
        advanceAdded,
        paymentMode: a.mode,
        fromDrawer: a.mode === 'CASH' ? a.fromDrawer : false,
        referenceNumber: a.reference,
        paymentDate: now,
        notes: a.notes,
        createdBy: oid(actor.id),
        createdByName: actor.name,
      },
    ],
    { session },
  );
  return { id: String(id), paymentNumber, amount: a.amount, applied: applied.map((x) => ({ ...x, purchaseId: String(x.purchaseId) })), advanceAdded };
}

function listItem(p: { _id: Types.ObjectId; purchaseNumber: string; invoiceNumber: string; invoiceDate: Date; dueDate: Date; supplierId: Types.ObjectId; supplierName: string; lines: unknown[]; grandTotal: number; paidAmount: number; dueAmount: number; paymentStatus: string; status: string }) {
  return {
    id: String(p._id),
    purchaseNumber: p.purchaseNumber,
    invoiceNumber: p.invoiceNumber,
    invoiceDate: p.invoiceDate,
    dueDate: p.dueDate,
    supplierId: String(p.supplierId),
    supplierName: p.supplierName,
    lines: p.lines.length,
    grandTotal: p.grandTotal,
    paidAmount: p.paidAmount,
    dueAmount: p.dueAmount,
    paymentStatus: p.paymentStatus,
    status: p.status,
  };
}

const dayEnd = (d: Date) => new Date(d.getTime() + DAY - 1);

export async function list(t: TenantContext, q: PurchaseListQuery) {
  const filter: Record<string, unknown> = { shopId: t.shopId };
  if (q.supplierId) filter.supplierId = oid(q.supplierId);
  if (q.status) filter.status = q.status;
  if (q.paymentStatus) Object.assign(filter, { paymentStatus: q.paymentStatus, status: 'active' });
  if (q.from || q.to) filter.invoiceDate = { ...(q.from ? { $gte: q.from } : {}), ...(q.to ? { $lte: dayEnd(q.to) } : {}) };
  const sort = { field: 'invoiceDate', dir: -1 as const };
  const after = afterCursor(q.cursor, sort);
  const rows = await PurchaseModel.find(Object.keys(after).length ? { ...filter, $and: [after] } : filter)
    .sort({ invoiceDate: -1, _id: -1 })
    .limit(q.limit + 1)
    .select('-lines.productName -allocations -mrpChanges')
    .lean();
  const { items, meta } = page(rows, q.limit, (r) => r.invoiceDate);
  return { items: items.map(listItem), meta };
}

/** Tiles for a date range: invoices, paid, due, returns (cancelled invoices count nowhere). */
export async function summary(t: TenantContext, from: Date, to: Date) {
  const end = dayEnd(to);
  const [p] = await PurchaseModel.aggregate<{ count: number; total: number; paid: number; due: number }>([
    { $match: { shopId: t.shopId, status: 'active', invoiceDate: { $gte: from, $lte: end } } },
    { $group: { _id: null, count: { $sum: 1 }, total: { $sum: '$grandTotal' }, paid: { $sum: '$paidAmount' }, due: { $sum: '$dueAmount' } } },
  ]);
  const [r] = await PurchaseReturnModel.aggregate<{ count: number; total: number }>([
    { $match: { shopId: t.shopId, returnDate: { $gte: from, $lte: end } } },
    { $group: { _id: null, count: { $sum: 1 }, total: { $sum: '$total' } } },
  ]);
  return { invoices: p?.count ?? 0, total: p?.total ?? 0, paid: p?.paid ?? 0, due: p?.due ?? 0, returns: r?.total ?? 0, returnCount: r?.count ?? 0 };
}

export async function get(t: TenantContext, id: string) {
  const p = await PurchaseModel.findOne({ shopId: t.shopId, _id: oid(id) }).lean();
  if (!p) throw AppError.notFound('Purchase not found');
  const [sup, products, batches] = await Promise.all([
    SupplierModel.findOne({ shopId: t.shopId, _id: p.supplierId }).select('name contactPerson phone gstin creditDays').lean(),
    ProductModel.find({ shopId: t.shopId, _id: { $in: p.lines.map((l) => l.productId) } }).select('units').lean(),
    BatchModel.find({ shopId: t.shopId, _id: { $in: p.lines.map((l) => l.batchId) } }).select('purchaseId quantity status').lean(),
  ]);
  const units = new Map(products.map((x) => [String(x._id), x.units as Units]));
  return {
    ...listItem(p),
    receivedDate: p.receivedDate,
    supplier: sup ? { id: String(sup._id), name: sup.name, contactPerson: sup.contactPerson, phone: sup.phone, gstin: sup.gstin, creditDays: sup.creditDays } : null,
    lines: p.lines.map((l) => {
      const u = units.get(String(l.productId));
      return {
        productId: String(l.productId),
        productName: l.productName,
        batchId: String(l.batchId),
        batchNumber: l.batchNumber,
        expiryDate: l.expiryDate,
        quantity: l.quantity,
        freeQuantity: l.freeQuantity,
        unit: l.unit,
        conv: l.conv,
        quantityInBase: l.quantityInBase,
        rate: l.rate,
        discountPercent: l.discountPercent,
        grossAmount: l.grossAmount,
        discountAmount: l.discountAmount,
        taxableAmount: l.taxableAmount,
        gstRate: l.gstRate,
        cgst: l.cgst,
        sgst: l.sgst,
        totalAmount: l.totalAmount,
        mrp: l.mrp,
        landingPerUnit: l.landingPerUnit,
        costPerBaseUnit: l.costPerBaseUnit,
        rack: l.rack,
        how: l.how,
        base: u?.base ?? '',
        sale: u?.sale ?? '',
      };
    }),
    subtotal: p.subtotal,
    totalDiscount: p.totalDiscount,
    taxableAmount: p.taxableAmount,
    cgst: p.cgst,
    sgst: p.sgst,
    roundOff: p.roundOff,
    allocations: p.allocations.map((a) => ({ kind: a.kind, refId: a.refId ? String(a.refId) : null, refNumber: a.refNumber ?? null, amount: a.amount, at: a.at })),
    mrpChanges: p.mrpChanges.map((m) => ({ productName: m.productName, batchNumber: m.batchNumber, from: m.from, to: m.to })),
    cancelReason: p.cancelReason ?? null,
    cancelledBy: p.cancelledBy ?? null,
    cancelledAt: p.cancelledAt ?? null,
    advanceLeft: p.advanceLeft ?? null,
    hasPhoto: p.hasPhoto,
    notes: p.notes,
    createdByName: p.createdByName,
    canCancel: p.status === 'active' && cancellable(p.lines, batches, p._id),
    source: p.source,
    // Added from the stock chat: Undo is offered until 24 hours after saving, while nothing of it is used.
    undoUntil: p.source === 'chat' && p.status === 'active' && cancellable(p.lines, batches, p._id) ? new Date(p.createdAt.getTime() + UNDO_MS) : null,
  };
}

type BatchState = { _id: Types.ObjectId; purchaseId?: Types.ObjectId | null; quantity: number; status: string };

/** Only while every unit this purchase brought in is still on the shelf (sandbox purchaseOps.canCancel). */
function cancellable(lines: readonly { batchId: Types.ObjectId; quantityInBase: number }[], batches: readonly BatchState[], purchaseId: Types.ObjectId) {
  const byId = new Map(batches.map((b) => [String(b._id), b]));
  return lines.every((l) => {
    const b = byId.get(String(l.batchId));
    return b !== undefined && b.status !== 'returned' && String(b.purchaseId) === String(purchaseId) && b.quantity >= l.quantityInBase;
  });
}

export async function cancel(t: TenantContext, actor: Actor, id: string, reason: string, ip?: string) {
  return inTransaction(async (session) => cancelIn(t, actor, id, reason, session, ip));
}

async function cancelIn(t: TenantContext, actor: Actor, id: string, reason: string, session: ClientSession, ip?: string) {
    const now = new Date();
    const p = await PurchaseModel.findOne({ shopId: t.shopId, _id: oid(id) }).session(session).lean();
    if (!p) throw AppError.notFound('Purchase not found');
    if (p.status !== 'active') throw AppError.conflict(`${p.purchaseNumber} is already cancelled`);
    const batches = await BatchModel.find({ shopId: t.shopId, _id: { $in: p.lines.map((l) => l.batchId) } }).session(session).lean();
    if (!cancellable(p.lines, batches, p._id)) throw AppError.conflict('Some of its stock is already sold, moved or merged. Use a purchase return for what is left.', { reason: 'STOCK_USED' });

    const move: MoveMeta = { type: 'PURCHASE_CANCEL', refType: 'PURCHASE_CANCEL', refId: p._id, refNumber: p.purchaseNumber, reason, actor, at: now };
    await markReturned(t.shopId, await applyMoves(t.shopId, p.lines.map((l) => ({ batchId: l.batchId, qty: -l.quantityInBase, meta: move })), session), session);
    const res = await PurchaseModel.updateOne(
      { shopId: t.shopId, _id: p._id, status: 'active' },
      { $set: { status: 'cancelled', cancelReason: reason, cancelledBy: actor.name, cancelledAt: now, dueAmount: 0, advanceLeft: p.paidAmount } },
      { session },
    );
    if (res.modifiedCount !== 1) throw AppError.conflict(`${p.purchaseNumber} is already cancelled`);
    await reverseInvoice(t.shopId, p.supplierId, p.grandTotal, p.paidAmount, now, session);
    await refreshRollups(t.shopId, [...new Set(p.lines.map((l) => String(l.productId)))].map(oid), session, now);
    await audit(
      {
        shopId: t.shopId,
        userId: actor.id,
        userName: actor.name,
        action: 'cancel',
        module: 'purchases',
        entityId: id,
        entityName: p.purchaseNumber,
        text: `${actor.name} cancelled ${p.purchaseNumber} · reason: ${reason}${p.paidAmount ? ` · ${inr(p.paidAmount)} already paid stays with ${p.supplierName} as advance` : ''}`,
        ip,
      },
      session,
    );
    return { purchaseNumber: p.purchaseNumber, advanceLeft: p.paidAmount };
}

export const UNDO_MS = 24 * 60 * 60 * 1000;

/** Undo within 24 hours of saving: the purchase cancelled, cash paid on the spot back, the products it made put away. */
export async function undo(t: TenantContext, actor: Actor, id: string, mayAny: boolean, ip?: string) {
  return inTransaction(async (session) => {
    const p = await PurchaseModel.findOne({ shopId: t.shopId, _id: oid(id) }).select('createdAt createdBy supplierId paidAmount madeProductIds status purchaseNumber source').session(session).lean();
    if (!p) throw AppError.notFound('Purchase not found');
    // Only the stock chat's purchases: any other is cancelled, which needs the approve permission.
    if (p.source !== 'chat') throw AppError.conflict('Only purchases added from the stock chat can be undone — cancel this one instead', { reason: 'NOT_CHAT' });
    if (Date.now() - p.createdAt.getTime() > UNDO_MS) throw AppError.conflict('Undo is open for 24 hours after saving — cancel the purchase instead', { reason: 'UNDO_CLOSED' });
    if (!mayAny && String(p.createdBy) !== actor.id) throw AppError.forbidden('Only the person who added it can undo it');
    const out = await cancelIn(t, actor, id, 'Undone within 24 hours', session, ip);
    let moneyBack = 0;
    const sup = await SupplierModel.findOne({ shopId: t.shopId, _id: p.supplierId }).select('market advance').session(session).lean();
    if (sup?.market && p.paidAmount > 0 && sup.advance >= p.paidAmount) {
      // A cash buy undone: the money comes back the way it went — into the drawer only if it left the drawer.
      const paid = await SupplierPaymentModel.findOne({ shopId: t.shopId, supplierId: p.supplierId, 'applied.purchaseId': p._id }).select('paymentMode fromDrawer').session(session).lean();
      const mode = paid?.paymentMode ?? 'CASH';
      await refundIn(t, actor, String(p.supplierId), { clientRequestId: `undo-${id}`, amount: p.paidAmount, mode, toDrawer: mode === 'CASH' && paid?.fromDrawer === true, reference: '', notes: `Undo of ${p.purchaseNumber}` }, session, ip);
      moneyBack = p.paidAmount;
    }
    const kept = await BatchModel.distinct('productId', { shopId: t.shopId, productId: { $in: p.madeProductIds }, status: { $ne: 'returned' } }).session(session);
    const going = await ProductModel.find({ shopId: t.shopId, _id: { $in: p.madeProductIds, $nin: kept }, isActive: true }).select('name').session(session).lean();
    if (going.length) await ProductModel.updateMany({ shopId: t.shopId, _id: { $in: going.map((x) => x._id) } }, { $set: { isActive: false }, $inc: { version: 1 } }, { session });
    await auditMany(going.map((x) => ({ shopId: t.shopId, userId: actor.id, userName: actor.name, action: 'update' as const, module: 'products', entityId: String(x._id), entityName: x.name, text: `${actor.name} put away ${x.name} — added by ${p.purchaseNumber}, which was undone`, ip })), session);
    const putAway = going.length;
    return { ...out, moneyBack, putAway };
  });
}
