import { Schema, model, type InferSchemaType } from 'mongoose';

// PLAN §24 defaults; each phase adds its own section when it ships.
const settingsSchema = new Schema(
  {
    general: {
      businessDayStartHour: { type: Number, default: 0, min: 0, max: 23 },
      lowStockCheckEnabled: { type: Boolean, default: true },
    },
    tax: {
      pricingMode: { type: String, enum: ['MRP_INCLUSIVE', 'EXCLUSIVE'], default: 'MRP_INCLUSIVE' },
      defaultGstRate: { type: Number, default: 5 },
      enableIgst: { type: Boolean, default: false },
      showHsnOnBill: { type: Boolean, default: true },
      /** D62: the shop's own list; empty = the default list. */
      rates: { type: [{ _id: false, name: { type: String, required: true }, rate: { type: Number, required: true } }], default: undefined },
    },
    billing: {
      billPrefix: { type: String, default: 'INV' },
      roundOffEnabled: { type: Boolean, default: true },
      allowNegativeStock: { type: Boolean, default: false },
      maxDiscountPercent: { type: Number, default: 20 },
      enforceH1Prescription: { type: Boolean, default: true },
      // D105: a button at the counter to photograph the prescription with the bill. Off until the owner turns it on.
      rxPhoto: { type: Boolean, default: false },
      // D107: how long whoever bills may add or fix the doctor afterwards; the owner and managers always may.
      rxEditHours: { type: Number, default: 24, min: 1, max: 168 },
      // Wholesale: a shop or clinic customer's drug licence, needed on the customer and printed on its bill. Off by default.
      buyerDl: { type: Boolean, default: false },
      saleReturnWindowDays: { type: Number, default: 7 },
      // Cash in the drawer before the first day close (PLAN §35.3); later the last close's leftover.
      openingFloat: { type: Number, default: 0 },
    },
    inventory: {
      defaultReorderLevel: { type: Number, default: 10 },
      expiryAlertDays: { type: [Number], default: [90, 60, 30] },
      autoFefo: { type: Boolean, default: true },
      allowBatchOverride: { type: Boolean, default: true },
    },
    // PLAN §16. A new shop starts with points off until the owner says what a point is worth (sandbox).
    loyalty: {
      enabled: { type: Boolean, default: false },
      configured: { type: Boolean, default: false },
      earnRate: { type: Number, default: 1 },
      earnPerAmount: { type: Number, default: 10_000 },
      minBillForEarning: { type: Number, default: 0 },
      excludedCategories: { type: [String], default: [] },
      earnOnDiscountedAmount: { type: Boolean, default: true },
      pointValue: { type: Number, default: 100 },
      minPointsToRedeem: { type: Number, default: 100 },
      maxRedeemPercent: { type: Number, default: 20 },
      redeemMultipleOf: { type: Number, default: 10 },
      pointExpiryMonths: { type: Number, default: 12 },
      expiryWarningDays: { type: Number, default: 30 },
      tiers: {
        type: [new Schema({ name: { type: String, required: true }, minLifetimePoints: { type: Number, required: true }, earnMultiplier: { type: Number, required: true } }, { _id: false })],
        default: () => [
          { name: 'Silver', minLifetimePoints: 0, earnMultiplier: 1 },
          { name: 'Gold', minLifetimePoints: 1000, earnMultiplier: 1.25 },
          { name: 'Platinum', minLifetimePoints: 5000, earnMultiplier: 1.5 },
        ],
      },
      birthdayBonusPoints: { type: Number, default: 100 },
    },
    notifications: {
      dailySummaryTime: { type: String, default: '22:00' },
      alertDigestTime: { type: String, default: '08:00' },
      emailEnabled: { type: Boolean, default: true },
      extraEmails: { type: [String], default: [] },
    },
  },
  { _id: false },
);

const shopSchema = new Schema(
  {
    name: { type: String, required: true, trim: true },
    legalName: { type: String, required: true, trim: true },
    ownerUserId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    address: {
      line1: { type: String, required: true, trim: true },
      line2: { type: String, trim: true, default: '' },
      city: { type: String, required: true, trim: true },
      state: { type: String, required: true, trim: true },
      stateCode: { type: String, required: true },
      pincode: { type: String, required: true },
    },
    phone: { type: String, required: true },
    email: { type: String, trim: true, lowercase: true },
    gstin: { type: String, uppercase: true, trim: true },
    pan: { type: String, uppercase: true, trim: true },
    drugLicenseNumber: { type: String, required: true, trim: true },
    /** Optional: without it, or with reminders off, no licence alert is shown. */
    drugLicenseExpiry: { type: Date },
    drugLicenseReminder: { type: Boolean, default: true },
    fssai: { type: String, trim: true },
    timezone: { type: String, default: 'Asia/Kolkata' },
    currency: { type: String, default: 'INR' },
    financialYearStartMonth: { type: Number, default: 4 },
    status: { type: String, enum: ['active', 'suspended', 'closed'], default: 'active', required: true },
    suspendReason: { type: String },
    settings: { type: settingsSchema, default: () => ({}) },
    /** D80: the code this shop gives to others; made the first time the owner opens Refer a shop. */
    referralCode: { type: String },
    /** D92: the shop's loyalty QR page (/l/<code>) and its logo URL; made the first time either is needed. */
    publicCode: { type: String },
    /** The marketing team's demo shop: free for life, left out of every platform number. */
    demo: { type: Boolean },
    /** v1.25: a branch — its own stock, bills and plan; this is the main shop it was opened from. */
    mainShopId: { type: Schema.Types.ObjectId, ref: 'Shop' },
    /** Anyone's last request in this shop, so the admin list can sort and filter by it. */
    lastActiveAt: { type: Date, default: Date.now },
    /** D117: the newest bill and product, refreshed every 10 minutes for the admin's "is it used" filter. */
    lastBillAt: { type: Date },
    lastProductAt: { type: Date },
    usageAt: { type: Date },
  },
  { timestamps: true, versionKey: 'version', optimisticConcurrency: true },
);

shopSchema.index({ gstin: 1 }, { sparse: true });
shopSchema.index({ lastActiveAt: -1, _id: -1 });
shopSchema.index({ createdAt: -1, _id: -1 });
shopSchema.index({ mainShopId: 1 }, { partialFilterExpression: { mainShopId: { $type: 'objectId' } } });
shopSchema.index({ referralCode: 1 }, { unique: true, partialFilterExpression: { referralCode: { $type: 'string' } } });
shopSchema.index({ publicCode: 1 }, { unique: true, partialFilterExpression: { publicCode: { $type: 'string' } } });

export const ShopModel = model('Shop', shopSchema);
export type Shop = InferSchemaType<typeof shopSchema>;
export type ShopDoc = InstanceType<typeof ShopModel>;
