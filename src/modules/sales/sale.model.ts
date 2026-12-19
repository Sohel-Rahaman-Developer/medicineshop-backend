import { Schema, model, type InferSchemaType } from 'mongoose';
import { tenantScoped } from '../../core/tenant-scope';
import { DOSE_FREQS, DOSE_LANGS, DOSE_MEALS } from '../../content/dose-words';

// CREDIT = udhaar: needs a customer with a limit (PLAN §14, §16).
export const SALE_PAY_MODES = ['CASH', 'UPI', 'CARD', 'CREDIT'] as const;
export type SalePayMode = (typeof SALE_PAY_MODES)[number];
// The server adds these, the client never sends them: ADVANCE is an order's advance (PLAN §35.1),
// POINTS is loyalty redeemed — a settlement line, not a discount, until the CA decides (PLAN §14, Q17);
// CREDIT_NOTE is a sale return's credit spent on this bill (an exchange).
const STORED_MODES = [...SALE_PAY_MODES, 'ADVANCE', 'POINTS', 'CREDIT_NOTE'] as const;

// One line per batch: a cart line that spans two batches is two bill lines, each at its own MRP (PLAN §14).
const lineSchema = new Schema(
  {
    item: { type: Number, required: true },
    productId: { type: Schema.Types.ObjectId, ref: 'Product', required: true },
    productName: { type: String, required: true },
    category: { type: String, default: '' },
    hsn: { type: String, default: '' },
    schedule: { type: String, required: true },
    batchId: { type: Schema.Types.ObjectId, ref: 'Batch', required: true },
    batchNumber: { type: String, required: true },
    expiryDate: { type: Date, required: true },
    quantityInBase: { type: Number, required: true },
    unit: { type: String, required: true },
    baseUnit: { type: String, required: true },
    salePack: { type: Number, required: true },
    mrp: { type: Number, required: true },
    gross: { type: Number, required: true },
    /** The shop's sell price per sale unit when it was under MRP, and what that took off the line. */
    rate: { type: Number },
    shopOff: { type: Number },
    lineDiscount: { type: Number, required: true },
    billDiscountShare: { type: Number, required: true },
    discountAmount: { type: Number, required: true },
    typedPrice: { type: Boolean, required: true, default: false },
    aboveMrpAmount: { type: Number, required: true, default: 0 },
    minPrice: { type: Number },
    belowMinPrice: { type: Boolean, required: true, default: false },
    gstRate: { type: Number, required: true },
    taxableAmount: { type: Number, required: true },
    cgst: { type: Number, required: true },
    sgst: { type: Number, required: true },
    igst: { type: Number, required: true, default: 0 },
    totalAmount: { type: Number, required: true },
    costPerBaseUnit: { type: Number, required: true },
    lineCost: { type: Number, required: true },
    lineProfit: { type: Number, required: true },
    returnedQuantity: { type: Number, required: true, default: 0 },
    // An excluded category earns no points, so a return of it takes none back.
    noPoints: { type: Boolean },
    // D104: sold offline beyond the stock the system had — no stock moved for this part; the owner was told.
    stockShort: { type: Boolean },
  },
  { _id: false },
);

// D106: per cart line (`item`), not per batch line.
const doseSchema = new Schema(
  { item: { type: Number, required: true }, freq: { type: String, enum: DOSE_FREQS }, pattern: { type: String }, meal: { type: String, enum: DOSE_MEALS }, days: { type: Number } },
  { _id: false },
);

const paymentSchema = new Schema({ mode: { type: String, enum: STORED_MODES, required: true }, amount: { type: Number, required: true }, reference: { type: String, default: '' } }, { _id: false });

const saleSchema = new Schema(
  {
    shopId: { type: Schema.Types.ObjectId, ref: 'Shop', required: true },
    fy: { type: String, required: true },
    clientRequestId: { type: String, required: true },
    billNumber: { type: String, required: true },
    billDate: { type: Date, required: true },
    customerId: { type: Schema.Types.ObjectId, ref: 'Customer' },
    customerName: { type: String, required: true, default: 'Walk-in' },
    customerPhone: { type: String, default: '' },
    // PLAN §35.10: a B2B buyer's GSTIN and business name, copied onto the bill (GSTR-1 lists them apart).
    buyerGstin: { type: String },
    buyerName: { type: String },
    // A shop or clinic buyer's drug licence, when the shop turned it on.
    buyerDl: { type: String },
    doctorId: { type: Schema.Types.ObjectId, ref: 'Doctor' },
    doctorName: { type: String, default: '' },
    patientName: { type: String, default: '' },
    rxNumber: { type: String, default: '' },
    rxDate: { type: Date },
    // D105: a photo of the prescription sits in Attachment (ownerType Sale).
    hasRxPhoto: { type: Boolean, default: false },
    doses: { type: [doseSchema], default: undefined },
    doseLang: { type: String, enum: DOSE_LANGS },
    orderId: { type: Schema.Types.ObjectId, ref: 'CustomerOrder' },
    orderNumber: { type: String },
    lines: { type: [lineSchema], required: true },
    subtotal: { type: Number, required: true },
    /** Off MRP by the shop's own sell prices — not a discount, so outside the limit and the register. */
    shopDiscountAmount: { type: Number },
    lineDiscountAmount: { type: Number, required: true },
    billDiscountAmount: { type: Number, required: true },
    totalDiscount: { type: Number, required: true },
    discountPercent: { type: Number, required: true },
    // D43: limit is a snapshot of the setting at billing time, for the discount register.
    discountAboveLimit: { type: Boolean, required: true },
    discountLimitPercent: { type: Number, required: true },
    aboveMrpAmount: { type: Number, required: true, default: 0 },
    belowMinPrice: { type: Boolean, required: true, default: false },
    taxableAmount: { type: Number, required: true },
    cgst: { type: Number, required: true },
    sgst: { type: Number, required: true },
    igst: { type: Number, required: true, default: 0 },
    totalTax: { type: Number, required: true },
    roundOff: { type: Number, required: true },
    grandTotal: { type: Number, required: true },
    // grandTotal less points redeemed; an order's advance is a payment inside it.
    toPay: { type: Number, required: true },
    loyaltyPointsRedeemed: { type: Number },
    loyaltyDiscountAmount: { type: Number },
    loyaltyPointsEarned: { type: Number },
    loyaltyBalanceAfter: { type: Number },
    // No default: bills from before B5b have none. Running totals so the next return and the cancel move only the rest.
    loyaltyPointsReversed: { type: Number },
    loyaltyPointsRestored: { type: Number },
    payments: { type: [paymentSchema], default: [] },
    paymentMode: { type: String, enum: [...STORED_MODES, 'SPLIT', 'NONE'], required: true },
    cashReceived: { type: Number },
    // Exchange: the credit note spent here, and what was left on it given back (cash counts in the drawer).
    creditNoteId: { type: Schema.Types.ObjectId, ref: 'SaleReturn' },
    noteBack: { type: new Schema({ amount: { type: Number, required: true }, mode: { type: String, enum: ['CASH', 'UPI'], required: true } }, { _id: false }) },
    paidAmount: { type: Number, required: true },
    dueAmount: { type: Number, required: true, default: 0 },
    paymentStatus: { type: String, enum: ['paid', 'partial', 'credit'], required: true },
    totalCost: { type: Number, required: true },
    grossProfit: { type: Number, required: true },
    status: { type: String, enum: ['completed', 'partially_returned', 'returned', 'cancelled'], required: true, default: 'completed' },
    cancelReason: { type: String },
    cancelledBy: { type: String },
    cancelledAt: { type: Date },
    // Udhaar still open when the bill was cancelled — the customer's statement credits it back.
    cancelledDue: { type: Number },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    createdByName: { type: String, required: true },
    // D104: billed with no internet on a counter's own series; billDate is when it was sold, syncedAt when it arrived.
    offline: {
      type: new Schema(
        {
          deviceId: { type: Schema.Types.ObjectId, ref: 'PosDevice', required: true },
          device: { type: String, required: true },
          seq: { type: Number, required: true },
          syncedAt: { type: Date, required: true },
          shortLines: { type: Number, required: true, default: 0 },
          afterClose: { type: Boolean, required: true, default: false },
          paidDiff: { type: Number, required: true, default: 0 },
        },
        { _id: false },
      ),
    },
  },
  { timestamps: true, versionKey: false },
);

/** Counting bills by day reads this alone, never the bills. */
export const BILLS_BY_DAY = { shopId: 1, billDate: -1, status: 1 } as const;
saleSchema.index({ shopId: 1, billNumber: 1 }, { unique: true });
saleSchema.index({ shopId: 1, clientRequestId: 1 }, { unique: true });
saleSchema.index({ shopId: 1, billDate: -1, _id: -1 });
saleSchema.index(BILLS_BY_DAY);
saleSchema.index({ shopId: 1, createdBy: 1, billDate: -1, _id: -1 });
saleSchema.index({ shopId: 1, discountAboveLimit: 1, billDate: -1 }, { partialFilterExpression: { discountAboveLimit: true } });
saleSchema.index({ shopId: 1, 'lines.batchId': 1 });
saleSchema.index({ shopId: 1, fy: 1 });
saleSchema.index({ shopId: 1, customerId: 1, billDate: -1 });
saleSchema.index({ shopId: 1, customerId: 1, dueAmount: 1 }, { partialFilterExpression: { dueAmount: { $gt: 0 } } });
saleSchema.index({ shopId: 1, cancelledAt: 1 }, { partialFilterExpression: { cancelledAt: { $exists: true } } });
saleSchema.plugin(tenantScoped);

export const SaleModel = model('Sale', saleSchema);
export type Sale = InferSchemaType<typeof saleSchema>;
