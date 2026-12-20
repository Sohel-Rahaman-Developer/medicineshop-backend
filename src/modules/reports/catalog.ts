// S61 report centre (PLAN §20, sandbox insights.js): every report is built on the server from ledgers and bill snapshots.
import { Types } from 'mongoose';
import type { TenantContext } from '../../core/middleware/tenant';
import { istIsoDay } from '../../utils/date';
import { fromBase, type Units } from '../../utils/units';
import { CustomerModel } from '../customers/customer.model';
import { ExpenseModel } from '../expenses/expense.model';
import { LoyaltyModel } from '../loyalty/loyalty.model';
import { ProductModel } from '../products/product.model';
import { PurchaseModel, PurchaseReturnModel, SupplierPaymentModel, SupplierRefundModel } from '../purchases/purchase.model';
import { SaleReturnModel } from '../sales/sale-return.model';
import { SaleModel } from '../sales/sale.model';
import { ShopModel } from '../shops/shop.model';
import { BatchModel } from '../stock/batch.model';
import { expiryRange, NO_EXPIRY } from '../stock/stock.domain';
import { MovementModel } from '../stock/movement.model';
import { OldSaleModel } from '../oldsales/old-sale.model';
import { SupplierModel } from '../suppliers/supplier.model';
import { StockTransferModel } from '../transfers/transfer.model';
import { daybook, pnl, pnlByDay } from './pnl.service';

const DAY = 24 * 60 * 60 * 1000;
const MAX = 5000;

export type ColKind = 'text' | 'num' | 'money' | 'date' | 'datetime' | 'pct';
export interface Col {
  key: string;
  label: string;
  kind: ColKind;
}
export type Cell = string | number | null;
/** `__total: 1` marks the total row. */
export type Row = Record<string, Cell>;
export type RangeKind = 'range' | 'none' | 'month';
export interface Params {
  from: Date;
  to: Date;
  month: string;
  /** v1.25.3: every shop on one GSTIN together (GST reports only). */
  shops?: Types.ObjectId[];
  /** GST reports: add the sales imported from the old software (off unless ticked). */
  imported?: boolean;
}

export interface Report {
  key: string;
  group: 'Sales' | 'Stock' | 'Purchase' | 'Customers' | 'Tax & compliance' | 'Money';
  name: string;
  range: RangeKind;
  note?: string;
  cols: Col[];
  rows: (t: TenantContext, p: Params) => Promise<Row[]>;
}

const c = (key: string, label: string, kind: ColKind = 'text'): Col => ({ key, label, kind });
const end = (p: Params) => new Date(p.to.getTime() + DAY);
const inRange = (p: Params) => ({ $gte: p.from, $lt: end(p) });
const live = { status: { $ne: 'cancelled' as const } };
const pct = (part: number, whole: number) => (whole ? Math.round((part * 10_000) / whole) / 100 : 0);
const sum = <T>(rows: readonly T[], f: (r: T) => number) => rows.reduce((s, r) => s + f(r), 0);
const totalRow = (rows: Row[], label: Record<string, Cell>, keys: string[]): Row[] => (rows.length ? [...rows, { ...label, ...Object.fromEntries(keys.map((k) => [k, sum(rows, (r) => Number(r[k] ?? 0))])), __total: 1 }] : rows);
const mrpOf = (mrp: number, qty: number, salePack: number) => Math.floor((mrp * qty) / salePack + 0.5);
const exp = (d: Date | null | undefined) => (d && d.getTime() < NO_EXPIRY.getTime() ? istIsoDay(d).slice(0, 7) : '—');

async function productUnits(t: TenantContext, ids: Types.ObjectId[]) {
  const rows = await ProductModel.find({ shopId: t.shopId, _id: { $in: ids } }).select('name units categoryId').lean();
  return new Map(rows.map((p) => [String(p._id), p]));
}

const REPORTS: Report[] = [
  {
    key: 'sales-register',
    group: 'Sales',
    name: 'Sales register',
    range: 'range',
    cols: [c('bill', 'Bill'), c('date', 'Date', 'datetime'), c('customer', 'Customer'), c('items', 'Items', 'num'), c('discount', 'Discount', 'money'), c('tax', 'Tax', 'money'), c('total', 'Total', 'money'), c('mode', 'Mode'), c('status', 'Status'), c('by', 'By')],
    note: 'Bills marked Imported came from your old software: they are in these totals, never in stock or the drawer.',
    rows: async (t, p) => {
      const [s, old] = await Promise.all([
        SaleModel.find({ shopId: t.shopId, billDate: inRange(p) }).sort({ billDate: -1 }).limit(MAX).select('billNumber billDate customerName lines totalDiscount totalTax grandTotal paymentMode status createdByName').lean(),
        oldBills(t.shopId, p),
      ]);
      const rows = [
        ...s.map((x) => ({ bill: x.billNumber, date: x.billDate.toISOString(), customer: x.customerName, items: x.lines.length, discount: x.totalDiscount, tax: x.totalTax, total: x.grandTotal, mode: x.paymentMode, status: x.status, by: x.createdByName })),
        ...old.map((x) => ({ bill: x.bill, date: x.date.toISOString(), customer: x.customer || 'Walk-in', items: x.items, discount: 0, tax: x.tax, total: x.total, mode: '—', status: 'Imported', by: '—' })),
      ].sort((a, b) => b.date.localeCompare(a.date));
      return totalRow(rows.filter((r) => r.status !== 'cancelled'), { bill: 'Total (not cancelled)' }, ['items', 'discount', 'tax', 'total']).concat(rows.filter((r) => r.status === 'cancelled'));
    },
  },
  {
    key: 'sales-summary',
    group: 'Sales',
    name: 'Sales summary (day-wise)',
    range: 'range',
    note: 'Revenue is ex-GST and net of returns; cost is each batch’s landing cost.',
    cols: [c('day', 'Day', 'date'), c('bills', 'Bills', 'num'), c('revenue', 'Revenue', 'money'), c('cost', 'Cost', 'money'), c('profit', 'Profit', 'money'), c('margin', 'Margin %', 'pct')],
    rows: async (t, p) => {
      const rows: Row[] = (await pnlByDay(t, p.from, p.to))
        .filter((x) => x.bills || x.returns)
        .map((x) => ({ day: x.day, bills: x.bills, revenue: x.revenue, cost: x.cogs, profit: x.gross, margin: x.grossPct }))
        .reverse();
      const tot = totalRow(rows, { day: 'Total' }, ['bills', 'revenue', 'cost', 'profit']);
      const last = tot.at(-1);
      if (last?.__total) last.margin = pct(Number(last.profit), Number(last.revenue));
      return tot;
    },
  },
  {
    key: 'product-sales',
    group: 'Sales',
    name: 'Product-wise sales',
    range: 'range',
    note: 'Bills in the range, before returns.',
    cols: [c('product', 'Product'), c('qty', 'Qty sold'), c('revenue', 'Revenue (ex-GST)', 'money'), c('cost', 'Cost', 'money'), c('profit', 'Profit', 'money'), c('margin', 'Margin %', 'pct')],
    rows: async (t, p) => {
      const g = await SaleModel.aggregate<{ _id: Types.ObjectId; name: string; qty: number; revenue: number; cost: number }>([
        { $match: { shopId: t.shopId, billDate: inRange(p), ...live } },
        { $unwind: '$lines' },
        { $group: { _id: '$lines.productId', name: { $first: '$lines.productName' }, qty: { $sum: '$lines.quantityInBase' }, revenue: { $sum: '$lines.taxableAmount' }, cost: { $sum: '$lines.lineCost' } } },
        { $sort: { revenue: -1 } },
        { $limit: MAX },
      ]);
      const units = await productUnits(t, g.map((x) => x._id));
      const rows = g.map((x) => {
        const u = units.get(String(x._id))?.units as Units | undefined;
        return { product: x.name, qty: u ? fromBase(x.qty, u) : String(x.qty), revenue: x.revenue, cost: x.cost, profit: x.revenue - x.cost, margin: pct(x.revenue - x.cost, x.revenue) };
      });
      return totalRow(rows, { product: 'Total', qty: '' }, ['revenue', 'cost', 'profit']);
    },
  },
  {
    key: 'batch-sales',
    group: 'Sales',
    name: 'Batch-wise sales',
    range: 'range',
    cols: [c('product', 'Product'), c('batch', 'Batch'), c('expiry', 'Expiry'), c('qty', 'Qty (base)', 'num'), c('revenue', 'Revenue (ex-GST)', 'money'), c('cost', 'Cost', 'money'), c('profit', 'Profit', 'money')],
    rows: async (t, p) => {
      const g = await SaleModel.aggregate<{ _id: Types.ObjectId; name: string; batch: string; expiry: Date; qty: number; revenue: number; cost: number }>([
        { $match: { shopId: t.shopId, billDate: inRange(p), ...live } },
        { $unwind: '$lines' },
        { $group: { _id: '$lines.batchId', name: { $first: '$lines.productName' }, batch: { $first: '$lines.batchNumber' }, expiry: { $first: '$lines.expiryDate' }, qty: { $sum: '$lines.quantityInBase' }, revenue: { $sum: '$lines.taxableAmount' }, cost: { $sum: '$lines.lineCost' } } },
        { $sort: { name: 1, expiry: 1 } },
        { $limit: MAX },
      ]);
      return totalRow(g.map((x) => ({ product: x.name, batch: x.batch, expiry: exp(x.expiry), qty: x.qty, revenue: x.revenue, cost: x.cost, profit: x.revenue - x.cost })), { product: 'Total' }, ['revenue', 'cost', 'profit']);
    },
  },
  {
    key: 'old-sales',
    group: 'Sales',
    name: 'Imported sales (old software)',
    range: 'range',
    note: 'Sales brought in from your old software, line by line. Reports only: no stock, drawer or bill numbers were changed.',
    cols: [c('date', 'Date', 'date'), c('bill', 'Bill'), c('customer', 'Customer'), c('gstin', 'GSTIN'), c('item', 'Product'), c('hsn', 'HSN'), c('qty', 'Qty', 'num'), c('rate', 'GST %', 'pct'), c('taxable', 'Taxable', 'money'), c('tax', 'GST', 'money'), c('total', 'Total', 'money'), c('pay', 'Payment')],
    rows: async (t, p) => {
      const lines = await OldSaleModel.find({ shopId: t.shopId, billDate: inRange(p) }).sort({ billDate: -1, billNumber: 1 }).limit(MAX).lean();
      const rows = lines.map((x) => ({ date: istIsoDay(x.billDate), bill: x.billNumber, customer: x.customerName || 'Walk-in', gstin: x.buyerGstin || '—', item: x.item, hsn: x.hsnCode || '—', qty: x.quantity ?? null, rate: x.gstRate, taxable: x.taxable, tax: x.cgst + x.sgst + x.igst, total: x.total, pay: x.paymentMode || '—' }));
      return totalRow(rows, { date: 'Total', rate: null, qty: null }, ['taxable', 'tax', 'total']);
    },
  },
  {
    key: 'staff',
    group: 'Sales',
    name: 'Staff performance',
    range: 'range',
    cols: [c('staff', 'Staff'), c('bills', 'Bills', 'num'), c('value', 'Sales', 'money'), c('avg', 'Avg bill', 'money'), c('discount', 'Discount given', 'money')],
    rows: async (t, p) => {
      const g = await SaleModel.aggregate<{ _id: Types.ObjectId; name: string; bills: number; value: number; discount: number }>([
        { $match: { shopId: t.shopId, billDate: inRange(p), ...live } },
        { $group: { _id: '$createdBy', name: { $first: '$createdByName' }, bills: { $sum: 1 }, value: { $sum: '$grandTotal' }, discount: { $sum: '$totalDiscount' } } },
        { $sort: { value: -1 } },
      ]);
      return totalRow(g.map((x) => ({ staff: x.name, bills: x.bills, value: x.value, avg: x.bills ? Math.round(x.value / x.bills) : 0, discount: x.discount })), { staff: 'Total', avg: null }, ['bills', 'value', 'discount']);
    },
  },
  {
    key: 'discounts',
    group: 'Sales',
    name: 'Discount register',
    range: 'range',
    note: 'Every bill not sold at MRP — below it (line, bill and typed-price discounts together) or above it. “Above limit” = more than the shop’s maximum at the time; it was allowed, logged and the owner was told. Points are not a discount.',
    cols: [c('date', 'Date', 'datetime'), c('bill', 'Bill'), c('by', 'Staff'), c('customer', 'Customer'), c('mrp', 'MRP value', 'money'), c('discount', 'Discount', 'money'), c('pct', '%', 'pct'), c('over', 'Above limit'), c('above', 'Above MRP', 'money'), c('total', 'Bill total', 'money')],
    rows: async (t, p) => {
      const s = await SaleModel.find({ shopId: t.shopId, billDate: inRange(p), ...live, $or: [{ totalDiscount: { $gt: 0 } }, { aboveMrpAmount: { $gt: 0 } }] }).sort({ billDate: -1 }).limit(MAX).select('billNumber billDate createdByName customerName subtotal totalDiscount discountPercent discountAboveLimit aboveMrpAmount grandTotal').lean();
      const rows = s.map((x) => ({ date: x.billDate.toISOString(), bill: x.billNumber, by: x.createdByName, customer: x.customerName, mrp: x.subtotal, discount: x.totalDiscount, pct: x.discountPercent, over: x.discountAboveLimit ? 'Yes' : '', above: x.aboveMrpAmount, total: x.grandTotal }));
      const tot = totalRow(rows, { date: null, bill: `${String(rows.length)} bills`, over: `${String(rows.filter((r) => r.over).length)} above` }, ['mrp', 'discount', 'above', 'total']);
      const last = tot.at(-1);
      if (last?.__total) last.pct = pct(Number(last.discount), Number(last.mrp));
      return tot;
    },
  },
  {
    key: 'stock-on-hand',
    group: 'Stock',
    name: 'Stock on hand',
    range: 'none',
    cols: [c('product', 'Product'), c('batch', 'Batch'), c('expiry', 'Expiry'), c('qty', 'Qty'), c('cost', 'Cost value', 'money'), c('mrp', 'MRP value', 'money'), c('rack', 'Rack')],
    rows: async (t) => {
      const b = await BatchModel.find({ shopId: t.shopId, status: 'active', quantity: { $gt: 0 } }).sort({ expiryDate: 1 }).limit(MAX).select('productId batchNumber expiryDate quantity costPerBaseUnit mrp salePack rack').lean();
      const units = await productUnits(t, [...new Set(b.map((x) => String(x.productId)))].map((id) => new Types.ObjectId(id)));
      const rows = b.map((x) => {
        const p = units.get(String(x.productId));
        return { product: p?.name ?? '', batch: x.batchNumber, expiry: exp(x.expiryDate), qty: p ? fromBase(x.quantity, p.units as Units) : String(x.quantity), cost: x.quantity * x.costPerBaseUnit, mrp: mrpOf(x.mrp, x.quantity, x.salePack), rack: x.rack };
      });
      return totalRow(rows.sort((a, z) => a.product.localeCompare(z.product)), { product: 'Total', qty: '' }, ['cost', 'mrp']);
    },
  },
  {
    key: 'valuation',
    group: 'Stock',
    name: 'Stock valuation',
    range: 'none',
    note: 'Sellable stock today, by category. Potential profit = MRP value − cost value (before GST and discounts).',
    cols: [c('category', 'Category'), c('cost', 'Cost value', 'money'), c('mrp', 'MRP value', 'money'), c('potential', 'Potential profit', 'money')],
    rows: async (t) => {
      const g = await BatchModel.aggregate<{ _id: string; cost: number; mrp: number }>([
        { $match: { shopId: t.shopId, status: 'active', quantity: { $gt: 0 }, expiryDate: { $gte: new Date() } } },
        // Summed per product, then per category, so the lookups run once per product and category, not per batch.
        { $group: { _id: '$productId', cost: { $sum: { $multiply: ['$quantity', '$costPerBaseUnit'] } }, mrp: { $sum: { $floor: { $add: [{ $divide: [{ $multiply: ['$mrp', '$quantity'] }, '$salePack'] }, 0.5] } } } } },
        { $lookup: { from: 'products', localField: '_id', foreignField: '_id', as: 'p', pipeline: [{ $project: { categoryId: 1 } }] } },
        { $group: { _id: { $first: '$p.categoryId' }, cost: { $sum: '$cost' }, mrp: { $sum: '$mrp' } } },
        { $lookup: { from: 'categories', localField: '_id', foreignField: '_id', as: 'c', pipeline: [{ $project: { name: 1 } }] } },
        { $group: { _id: { $ifNull: [{ $first: '$c.name' }, 'Other'] }, cost: { $sum: '$cost' }, mrp: { $sum: '$mrp' } } },
        { $sort: { cost: -1 } },
      ]);
      return totalRow(g.map((x) => ({ category: x._id, cost: x.cost, mrp: x.mrp, potential: x.mrp - x.cost })), { category: 'Total' }, ['cost', 'mrp', 'potential']);
    },
  },
  {
    key: 'expiry',
    group: 'Stock',
    name: 'Expiry report (next 90 days)',
    range: 'none',
    cols: [c('product', 'Product'), c('batch', 'Batch'), c('expiry', 'Expiry', 'date'), c('days', 'Days left', 'num'), c('qty', 'Qty'), c('value', 'Cost value', 'money')],
    rows: async (t) => batchRows(t, 'soon'),
  },
  {
    key: 'expired',
    group: 'Stock',
    name: 'Expired stock',
    range: 'none',
    cols: [c('product', 'Product'), c('batch', 'Batch'), c('expiry', 'Expired on', 'date'), c('days', 'Days ago', 'num'), c('qty', 'Qty'), c('value', 'Loss value (cost)', 'money')],
    rows: async (t) => batchRows(t, 'expired'),
  },
  {
    key: 'dead',
    group: 'Stock',
    name: 'Dead stock (no sale in 90 days)',
    range: 'none',
    cols: [c('product', 'Product'), c('last', 'Last sold', 'date'), c('qty', 'On hand'), c('value', 'Stuck at cost', 'money')],
    rows: async (t) => {
      const cut = new Date(Date.now() - 90 * DAY);
      const p = await ProductModel.find({ shopId: t.shopId, isActive: true, 'stock.onHand': { $gt: 0 }, $or: [{ lastSoldAt: { $lt: cut } }, { lastSoldAt: null }] }).sort({ 'stock.value': -1 }).limit(MAX).select('name units stock.onHand stock.value lastSoldAt').lean();
      return totalRow(p.map((x) => ({ product: x.name, last: x.lastSoldAt ? x.lastSoldAt.toISOString() : null, qty: fromBase(x.stock.onHand, x.units as Units), value: x.stock.value })), { product: 'Total', qty: '' }, ['value']);
    },
  },
  {
    key: 'movements',
    group: 'Stock',
    name: 'Stock movement ledger',
    range: 'range',
    cols: [c('date', 'Date', 'datetime'), c('product', 'Product'), c('batch', 'Batch'), c('type', 'Type'), c('qty', 'Qty (base)', 'num'), c('balance', 'Balance', 'num'), c('ref', 'Ref'), c('by', 'User')],
    rows: async (t, p) => {
      const m = await MovementModel.find({ shopId: t.shopId, at: inRange(p), type: { $ne: 'RACK_MOVE' } }).sort({ at: -1 }).limit(MAX).select('at productId batchId type quantity balanceAfter refNumber userName').lean();
      const units = await productUnits(t, [...new Set(m.map((x) => String(x.productId)))].map((id) => new Types.ObjectId(id)));
      const batches = new Map((await BatchModel.find({ shopId: t.shopId, _id: { $in: m.map((x) => x.batchId) } }).select('batchNumber').lean()).map((b) => [String(b._id), b.batchNumber]));
      return m.map((x) => ({ date: x.at.toISOString(), product: units.get(String(x.productId))?.name ?? '', batch: batches.get(String(x.batchId)) ?? '', type: x.type, qty: x.quantity, balance: x.balanceAfter, ref: x.refNumber ?? '', by: x.userName }));
    },
  },
  {
    key: 'purchase-register',
    group: 'Purchase',
    name: 'Purchase register',
    range: 'range',
    cols: [c('invoice', 'Invoice'), c('date', 'Date', 'date'), c('supplier', 'Supplier'), c('items', 'Items', 'num'), c('taxable', 'Taxable', 'money'), c('tax', 'GST', 'money'), c('total', 'Total', 'money'), c('paid', 'Paid', 'money'), c('due', 'Due', 'money')],
    rows: async (t, p) => {
      const x = await PurchaseModel.find({ shopId: t.shopId, status: 'active', invoiceDate: inRange(p) }).sort({ invoiceDate: -1 }).limit(MAX).select('invoiceNumber invoiceDate supplierName lines taxableAmount cgst sgst grandTotal paidAmount dueAmount').lean();
      return totalRow(x.map((r) => ({ invoice: r.invoiceNumber, date: r.invoiceDate.toISOString(), supplier: r.supplierName, items: r.lines.length, taxable: r.taxableAmount, tax: r.cgst + r.sgst, total: r.grandTotal, paid: r.paidAmount, due: r.dueAmount })), { invoice: 'Total', date: null }, ['items', 'taxable', 'tax', 'total', 'paid', 'due']);
    },
  },
  {
    key: 'supplier-ledger',
    group: 'Purchase',
    name: 'Supplier ledger',
    range: 'none',
    note: 'Balance = purchases − payments − returns + money back, per supplier (all time).',
    cols: [c('supplier', 'Supplier'), c('purchases', 'Purchases', 'money'), c('paid', 'Paid', 'money'), c('returns', 'Returns', 'money'), c('back', 'Money back', 'money'), c('balance', 'Balance', 'money')],
    rows: async (t) => {
      const [s, pur, pay, ret, back] = await Promise.all([
        SupplierModel.find({ shopId: t.shopId }).sort({ name: 1 }).select('name payableBalance').lean(),
        PurchaseModel.aggregate<{ _id: Types.ObjectId; v: number }>([{ $match: { shopId: t.shopId, status: 'active' } }, { $group: { _id: '$supplierId', v: { $sum: '$grandTotal' } } }]),
        SupplierPaymentModel.aggregate<{ _id: Types.ObjectId; v: number }>([{ $match: { shopId: t.shopId } }, { $group: { _id: '$supplierId', v: { $sum: '$amount' } } }]),
        PurchaseReturnModel.aggregate<{ _id: Types.ObjectId; v: number }>([{ $match: { shopId: t.shopId } }, { $group: { _id: '$supplierId', v: { $sum: { $ifNull: ['$credit', '$total'] } } } }]),
        SupplierRefundModel.aggregate<{ _id: Types.ObjectId; v: number }>([{ $match: { shopId: t.shopId } }, { $group: { _id: '$supplierId', v: { $sum: '$amount' } } }]),
      ]);
      const get = (rows: { _id: Types.ObjectId; v: number }[], id: Types.ObjectId) => rows.find((r) => String(r._id) === String(id))?.v ?? 0;
      return totalRow(s.map((x) => ({ supplier: x.name, purchases: get(pur, x._id), paid: get(pay, x._id), returns: get(ret, x._id), back: get(back, x._id), balance: x.payableBalance })), { supplier: 'Total' }, ['purchases', 'paid', 'returns', 'back', 'balance']);
    },
  },
  {
    key: 'supplier-outstanding',
    group: 'Purchase',
    name: 'Supplier outstanding',
    range: 'none',
    cols: [c('supplier', 'Supplier'), c('due', 'Total due', 'money'), c('oldest', 'Oldest unpaid bill', 'date'), c('days', 'Days', 'num'), c('overdue', 'Overdue', 'money')],
    rows: async (t) => {
      const today = Date.now();
      const g = await PurchaseModel.aggregate<{ _id: Types.ObjectId; name: string; due: number; oldest: Date; overdue: number }>([
        { $match: { shopId: t.shopId, status: 'active', dueAmount: { $gt: 0 } } },
        { $group: { _id: '$supplierId', name: { $first: '$supplierName' }, due: { $sum: '$dueAmount' }, oldest: { $min: '$invoiceDate' }, overdue: { $sum: { $cond: [{ $lt: ['$dueDate', new Date()] }, '$dueAmount', 0] } } } },
        { $sort: { due: -1 } },
      ]);
      return totalRow(g.map((x) => ({ supplier: x.name, due: x.due, oldest: x.oldest.toISOString(), days: Math.floor((today - x.oldest.getTime()) / DAY), overdue: x.overdue })), { supplier: 'Total', oldest: null, days: null }, ['due', 'overdue']);
    },
  },
  {
    key: 'customer-outstanding',
    group: 'Customers',
    name: 'Customer outstanding (udhaar)',
    range: 'none',
    cols: [c('customer', 'Customer'), c('phone', 'Phone'), c('due', 'Udhaar', 'money'), c('oldest', 'Oldest bill', 'date'), c('days', 'Days', 'num')],
    rows: async (t) => {
      const [cs, old] = await Promise.all([
        CustomerModel.find({ shopId: t.shopId, creditBalance: { $gt: 0 } }).sort({ creditBalance: -1 }).limit(MAX).select('name phone creditBalance oldDue oldDueSince').lean(),
        SaleModel.aggregate<{ _id: Types.ObjectId; oldest: Date }>([{ $match: { shopId: t.shopId, dueAmount: { $gt: 0 }, ...live } }, { $group: { _id: '$customerId', oldest: { $min: '$billDate' } } }]),
      ]);
      const o = new Map(old.map((x) => [String(x._id), x.oldest]));
      return totalRow(cs.map((x) => {
        const bill = o.get(String(x._id));
        const d = x.oldDue > 0 && x.oldDueSince && (!bill || x.oldDueSince < bill) ? x.oldDueSince : bill;
        return { customer: x.name, phone: x.phone, due: x.creditBalance, oldest: d ? d.toISOString() : null, days: d ? Math.floor((Date.now() - d.getTime()) / DAY) : null };
      }), { customer: 'Total', phone: '', oldest: null, days: null }, ['due']);
    },
  },
  {
    key: 'top-customers',
    group: 'Customers',
    name: 'Top customers',
    range: 'range',
    cols: [c('customer', 'Customer'), c('bills', 'Bills', 'num'), c('spend', 'Spend', 'money'), c('avg', 'Avg bill', 'money'), c('points', 'Points now', 'num'), c('tier', 'Tier')],
    rows: async (t, p) => {
      const g = await SaleModel.aggregate<{ _id: Types.ObjectId; bills: number; spend: number }>([
        { $match: { shopId: t.shopId, billDate: inRange(p), ...live, customerId: { $ne: null } } },
        { $group: { _id: '$customerId', bills: { $sum: 1 }, spend: { $sum: '$grandTotal' } } },
        { $sort: { spend: -1 } },
        { $limit: 100 },
      ]);
      const cs = new Map((await CustomerModel.find({ shopId: t.shopId, _id: { $in: g.map((x) => x._id) } }).select('name loyaltyPoints tier').lean()).map((x) => [String(x._id), x]));
      return g.map((x) => {
        const cu = cs.get(String(x._id));
        return { customer: cu?.name ?? '', bills: x.bills, spend: x.spend, avg: Math.round(x.spend / x.bills), points: cu?.loyaltyPoints ?? 0, tier: cu?.tier ?? '' };
      });
    },
  },
  {
    key: 'loyalty',
    group: 'Customers',
    name: 'Loyalty points',
    range: 'range',
    note: 'Issued and used in the range; outstanding and its value as of today.',
    cols: [c('issued', 'Issued', 'num'), c('redeemed', 'Used on bills', 'num'), c('expired', 'Expired', 'num'), c('other', 'Manual / returns', 'num'), c('outstanding', 'Outstanding now', 'num'), c('liability', 'Worth now', 'money')],
    rows: async (t, p) => {
      const [g, [o], shop] = await Promise.all([
        LoyaltyModel.aggregate<{ _id: string; points: number }>([{ $match: { shopId: t.shopId, createdAt: inRange(p) } }, { $group: { _id: '$type', points: { $sum: '$points' } } }]),
        CustomerModel.aggregate<{ points: number }>([{ $match: { shopId: t.shopId } }, { $group: { _id: null, points: { $sum: '$loyaltyPoints' } } }]),
        ShopModel.findById(t.shopId).select('settings.loyalty.pointValue').lean(),
      ]);
      const by = (types: string[]) => sum(g.filter((x) => types.includes(x._id)), (x) => x.points);
      const outstanding = o?.points ?? 0;
      return [{ issued: by(['EARN', 'SIGNUP', 'BIRTHDAY']), redeemed: -by(['REDEEM']), expired: -by(['EXPIRE']), other: by(['MANUAL_ADD', 'MANUAL_DEDUCT', 'REVERSAL']), outstanding, liability: outstanding * (shop?.settings.loyalty?.pointValue ?? 100) }];
    },
  },
  {
    key: 'gst-sales',
    group: 'Tax & compliance',
    name: 'GST sales summary (HSN-wise)',
    range: 'range',
    note: 'From each bill line’s own rate and HSN (snapshot), less returns. A guide for your CA — not a filing.',
    cols: [c('hsn', 'HSN'), c('rate', 'Rate %', 'pct'), c('taxable', 'Taxable', 'money'), c('cgst', 'CGST', 'money'), c('sgst', 'SGST', 'money'), c('igst', 'IGST', 'money'), c('total', 'Total', 'money')],
    rows: async (t, p) => {
      const rows = (await gstSales(t, p)).map((x) => ({ hsn: x.hsn || '—', rate: x.rate, taxable: x.taxable, cgst: x.cgst, sgst: x.sgst, igst: x.igst, total: x.taxable + x.cgst + x.sgst + x.igst }));
      return totalRow(rows, { hsn: 'Total', rate: null }, ['taxable', 'cgst', 'sgst', 'igst', 'total']);
    },
  },
  {
    key: 'gst-purchase',
    group: 'Tax & compliance',
    name: 'GST purchase summary (supplier-wise)',
    range: 'range',
    cols: [c('gstin', 'Supplier GSTIN'), c('supplier', 'Supplier'), c('invoices', 'Invoices', 'num'), c('taxable', 'Taxable', 'money'), c('tax', 'GST', 'money'), c('total', 'Total', 'money')],
    rows: async (t, p) => {
      const rows = (await gstPurchases(t, p)).map((x) => ({ gstin: x.gstin || '—', supplier: x.supplier, invoices: x.invoices, taxable: x.taxable, tax: x.cgst + x.sgst + x.igst, total: x.taxable + x.cgst + x.sgst + x.igst }));
      return totalRow(rows, { gstin: 'Total', supplier: '' }, ['invoices', 'taxable', 'tax', 'total']);
    },
  },
  {
    key: 'h1',
    group: 'Tax & compliance',
    name: 'Schedule H1 register',
    range: 'range',
    note: 'Kept for drug-inspector visits: date, bill, patient, doctor, drug, batch, quantity.',
    cols: [c('date', 'Date', 'datetime'), c('bill', 'Bill'), c('patient', 'Patient'), c('doctor', 'Doctor'), c('drug', 'Drug'), c('batch', 'Batch'), c('qty', 'Qty (base)', 'num')],
    rows: async (t, p) => scheduleRows(t, p, 'H1'),
  },
  {
    key: 'x',
    group: 'Tax & compliance',
    name: 'Schedule X register',
    range: 'range',
    cols: [c('date', 'Date', 'datetime'), c('bill', 'Bill'), c('patient', 'Patient'), c('doctor', 'Doctor'), c('drug', 'Drug'), c('batch', 'Batch'), c('qty', 'Qty (base)', 'num')],
    rows: async (t, p) => scheduleRows(t, p, 'X'),
  },
  {
    key: 'expenses',
    group: 'Money',
    name: 'Expense report',
    range: 'range',
    cols: [c('date', 'Date', 'date'), c('number', 'Number'), c('category', 'Category'), c('description', 'Description'), c('amount', 'Amount', 'money'), c('mode', 'Mode'), c('drawer', 'From drawer'), c('by', 'By')],
    rows: async (t, p) => {
      const e = await ExpenseModel.find({ shopId: t.shopId, status: 'active', date: inRange(p) }).sort({ date: -1 }).limit(MAX).lean();
      return totalRow(e.map((x) => ({ date: x.date.toISOString(), number: x.expenseNumber, category: x.category, description: x.description, amount: x.amount, mode: x.paymentMode, drawer: x.fromDrawer ? 'Yes' : '', by: x.createdByName })), { date: null, number: 'Total' }, ['amount']);
    },
  },
  {
    key: 'daybook',
    group: 'Money',
    name: 'Day-wise sales, purchases & profit',
    range: 'month',
    note: 'Net = gross profit − expenses − write-offs − points used. The total matches Profit & Loss for the month.',
    cols: [c('day', 'Day', 'date'), c('bills', 'Bills', 'num'), c('sales', 'Sales', 'money'), c('returns', 'Returns', 'money'), c('purchases', 'Purchases', 'money'), c('gross', 'Gross profit', 'money'), c('expenses', 'Expenses', 'money'), c('writeOff', 'Write-offs', 'money'), c('points', 'Points', 'money'), c('net', 'Net profit', 'money')],
    rows: async (t, p) => {
      const d = await daybook(t, p.month);
      return [...d.days.reverse().map((x) => ({ ...x })), { day: 'Total', ...d.total, __total: 1 }];
    },
  },
  {
    key: 'pnl',
    group: 'Money',
    name: 'Profit & Loss',
    range: 'range',
    cols: [c('line', 'Line'), c('amount', 'Amount', 'money')],
    rows: async (t, p) => {
      const x = await pnl(t, p.from, p.to);
      const out: Row[] = [
        { line: 'Revenue (net of returns, ex-GST)', amount: x.revenue },
        { line: '− Cost of goods sold', amount: x.cogs },
        { line: '= Gross profit', amount: x.gross, __total: 1 },
        { line: '− Expenses', amount: x.expenses },
        { line: '− Expiry / damage write-offs (and supplier credit short of cost)', amount: x.writeOff },
        { line: '− Points used by customers', amount: x.points },
        { line: '= Net profit', amount: x.net, __total: 1 },
      ];
      return out;
    },
  },
];

async function batchRows(t: TenantContext, kind: 'soon' | 'expired') {
  const now = new Date();
  const r = expiryRange('expired', now);
  const q = kind === 'expired' ? { $lt: r.to } : { $gte: now, $lte: new Date(now.getTime() + 90 * DAY) };
  const b = await BatchModel.find({ shopId: t.shopId, status: 'active', quantity: { $gt: 0 }, expiryDate: q }).sort({ expiryDate: 1 }).limit(MAX).select('productId batchNumber expiryDate quantity costPerBaseUnit').lean();
  const units = await productUnits(t, [...new Set(b.map((x) => String(x.productId)))].map((id) => new Types.ObjectId(id)));
  const rows = b.map((x) => {
    const p = units.get(String(x.productId));
    return { product: p?.name ?? '', batch: x.batchNumber, expiry: x.expiryDate.toISOString(), days: Math.abs(Math.floor((x.expiryDate.getTime() - now.getTime()) / DAY)), qty: p ? fromBase(x.quantity, p.units as Units) : String(x.quantity), value: x.quantity * x.costPerBaseUnit };
  });
  return totalRow(rows, { product: 'Total', expiry: null, days: null, qty: '' }, ['value']);
}

async function scheduleRows(t: TenantContext, p: Params, schedule: string) {
  const s = await SaleModel.aggregate<{ billNumber: string; billDate: Date; patientName: string; customerName: string; doctorName: string; line: { productName: string; batchNumber: string; quantityInBase: number } }>([
    { $match: { shopId: t.shopId, billDate: inRange(p), ...live, 'lines.schedule': schedule } },
    { $unwind: '$lines' },
    { $match: { 'lines.schedule': schedule } },
    { $sort: { billDate: -1 } },
    { $limit: MAX },
    { $project: { billNumber: 1, billDate: 1, patientName: 1, customerName: 1, doctorName: 1, line: '$lines' } },
  ]);
  return s.map((x) => ({ date: x.billDate.toISOString(), bill: x.billNumber, patient: x.patientName || x.customerName, doctor: x.doctorName, drug: x.line.productName, batch: x.line.batchNumber, qty: x.line.quantityInBase }));
}

/** HSN + rate from each line's snapshot (D62), returns taken out at their own line's rate. */
/** Imported old bills in a range: one row a bill (number + day). */
export async function oldBills(shopId: Types.ObjectId | { $in: Types.ObjectId[] }, p: Pick<Params, 'from' | 'to'>, b2bOnly = false) {
  return OldSaleModel.aggregate<{ bill: string; date: Date; customer: string; gstin: string; items: number; taxable: number; cgst: number; sgst: number; igst: number; tax: number; total: number }>([
    { $match: { shopId, billDate: inRange({ ...p, month: '' }), ...(b2bOnly ? { buyerGstin: { $ne: '' } } : {}) } },
    { $group: { _id: { b: '$billNumber', d: '$billDate' }, customer: { $first: '$customerName' }, gstin: { $first: '$buyerGstin' }, items: { $sum: 1 }, taxable: { $sum: '$taxable' }, cgst: { $sum: '$cgst' }, sgst: { $sum: '$sgst' }, igst: { $sum: '$igst' }, total: { $sum: '$total' } } },
    { $sort: { '_id.d': -1 } },
    { $limit: MAX },
    { $project: { _id: 0, bill: '$_id.b', date: '$_id.d', customer: 1, gstin: 1, items: 1, taxable: 1, cgst: 1, sgst: 1, igst: 1, tax: { $add: ['$cgst', '$sgst', '$igst'] }, total: 1 } },
  ]);
}

export const shopsOf = (t: TenantContext, p: { shops?: Types.ObjectId[] }) => (p.shops ? { $in: p.shops } : t.shopId);

/** Same state: CGST + SGST halves (as on the transfer's invoice); another state: IGST. */
export const splitTax = (tax: number, intra: boolean) => (intra ? { cgst: Math.floor(tax / 2), sgst: tax - Math.floor(tax / 2), igst: 0 } : { cgst: 0, sgst: 0, igst: tax });
type TaxAgg = { _id: { hsn: string; rate: number; intra?: boolean }; taxable: number; cgst: number; sgst: number; igst: number };
const sameState = { $eq: ['$from.stateCode', '$to.stateCode'] };

/** v1.25.1 tax invoices to the owner's shop on another GSTIN: the sender's outward supply (sent, not cancelled). */
export async function transfersOut(t: TenantContext, p: Params) {
  const rows = await StockTransferModel.aggregate<TaxAgg>([
    { $match: { fromShopId: shopsOf(t, p), kind: 'invoice', status: { $ne: 'cancelled' }, sentAt: inRange(p) } },
    { $unwind: '$lines' },
    { $group: { _id: { hsn: '$lines.hsnCode', rate: '$lines.gstRate', intra: sameState }, taxable: { $sum: '$lines.value' }, cgst: { $sum: 0 }, sgst: { $sum: 0 }, igst: { $sum: '$lines.tax' } } },
  ]);
  return rows.map((x) => ({ ...x, ...splitTax(x.igst, x._id.intra === true) }));
}

export async function gstSales(t: TenantContext, p: Params) {
  const key = { hsn: '$lines.hsn', rate: '$lines.gstRate' };
  const sid = shopsOf(t, p);
  const [s, r, tr, old] = await Promise.all([
    SaleModel.aggregate<TaxAgg>([{ $match: { shopId: sid, billDate: inRange(p), ...live } }, { $unwind: '$lines' }, { $group: { _id: key, taxable: { $sum: '$lines.taxableAmount' }, cgst: { $sum: '$lines.cgst' }, sgst: { $sum: '$lines.sgst' }, igst: { $sum: '$lines.igst' } } }]),
    SaleReturnModel.aggregate<TaxAgg>([{ $match: { shopId: sid, returnDate: inRange(p) } }, { $unwind: '$lines' }, { $group: { _id: key, taxable: { $sum: '$lines.taxable' }, cgst: { $sum: '$lines.cgst' }, sgst: { $sum: '$lines.sgst' }, igst: { $sum: '$lines.igst' } } }]),
    transfersOut(t, p),
    // Imported lines add up under their HSN when the file had one, else under their rate alone.
    p.imported ? OldSaleModel.aggregate<TaxAgg>([{ $match: { shopId: sid, billDate: inRange(p) } }, { $group: { _id: { hsn: '$hsnCode', rate: '$gstRate' }, taxable: { $sum: '$taxable' }, cgst: { $sum: '$cgst' }, sgst: { $sum: '$sgst' }, igst: { $sum: '$igst' } } }]) : Promise.resolve([]),
  ]);
  const m = new Map<string, { hsn: string; rate: number; taxable: number; cgst: number; sgst: number; igst: number }>();
  const add = (x: (typeof s)[number], sign: number) => {
    const k = `${x._id.hsn}|${String(x._id.rate)}`;
    const v = m.get(k) ?? { hsn: x._id.hsn, rate: x._id.rate, taxable: 0, cgst: 0, sgst: 0, igst: 0 };
    v.taxable += sign * x.taxable;
    v.cgst += sign * x.cgst;
    v.sgst += sign * x.sgst;
    v.igst += sign * x.igst;
    m.set(k, v);
  };
  s.forEach((x) => { add(x, 1); });
  tr.forEach((x) => { add(x, 1); });
  old.forEach((x) => { add(x, 1); });
  r.forEach((x) => { add(x, -1); });
  return [...m.values()].sort((a, b) => a.rate - b.rate || b.taxable - a.taxable);
}

type PurRow = { gstin: string; supplier: string; invoices: number; taxable: number; cgst: number; sgst: number; igst: number };

export async function gstPurchases(t: TenantContext, p: Params) {
  const sid = shopsOf(t, p);
  const [g, tr] = await Promise.all([
    PurchaseModel.aggregate<{ _id: Types.ObjectId; supplier: string; invoices: number; taxable: number; cgst: number; sgst: number }>([
      { $match: { shopId: sid, status: 'active', invoiceDate: inRange(p) } },
      { $group: { _id: '$supplierId', supplier: { $first: '$supplierName' }, invoices: { $sum: 1 }, taxable: { $sum: '$taxableAmount' }, cgst: { $sum: '$cgst' }, sgst: { $sum: '$sgst' } } },
    ]),
    // v1.25.1 tax invoices from the owner's shop on another GSTIN, once received here.
    StockTransferModel.aggregate<{ _id: { gstin: string; intra: boolean }; supplier: string; invoices: number; taxable: number; tax: number }>([
      { $match: { toShopId: sid, kind: 'invoice', status: 'received', sentAt: inRange(p) } },
      { $group: { _id: { gstin: '$from.gstin', intra: sameState }, supplier: { $first: '$from.name' }, invoices: { $sum: 1 }, taxable: { $sum: '$value' }, tax: { $sum: '$tax' } } },
    ]),
  ]);
  const gstin = new Map((await SupplierModel.find({ shopId: sid, _id: { $in: g.map((x) => x._id) } }).select('gstin').lean()).map((x) => [String(x._id), x.gstin]));
  // Every shop keeps its own supplier records: on one GSTIN the same supplier GSTIN is one row.
  const rows = new Map<string, PurRow>();
  const put = (k: string, v: PurRow) => {
    const o = rows.get(k);
    rows.set(k, o ? { ...o, invoices: o.invoices + v.invoices, taxable: o.taxable + v.taxable, cgst: o.cgst + v.cgst, sgst: o.sgst + v.sgst, igst: o.igst + v.igst } : v);
  };
  for (const x of g) {
    const gst = gstin.get(String(x._id)) ?? '';
    put(gst ? `g:${gst}` : `s:${String(x._id)}`, { gstin: gst, supplier: x.supplier, invoices: x.invoices, taxable: x.taxable, cgst: x.cgst, sgst: x.sgst, igst: 0 });
  }
  for (const x of tr) put(`g:${x._id.gstin}`, { gstin: x._id.gstin, supplier: x.supplier, invoices: x.invoices, taxable: x.taxable, ...splitTax(x.tax, x._id.intra) });
  return [...rows.values()].sort((a, b) => b.taxable - a.taxable);
}

export const reportByKey = (key: string) => REPORTS.find((r) => r.key === key);
export const reportList = () => REPORTS.map(({ key, group, name, range, note }) => ({ key, group, name, range, note: note ?? null }));
