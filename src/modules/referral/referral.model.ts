import { Schema, model, type InferSchemaType } from 'mongoose';

// D80: one shop brings another. Cross-shop on purpose (referrer and referee are two tenants), so not tenant-scoped;
// every shop-facing query names its own shop id.

const settingsSchema = new Schema(
  {
    _id: { type: String, default: 'referral' },
    enabled: { type: Boolean, required: true, default: true },
    /** The new shop's discount on its first payment, made within `newShopDays` of joining. */
    newShopPct: { type: Number, required: true, default: 10 },
    newShopDays: { type: Number, required: true, default: 30 },
    /** D129: months free for the referrer, once the new shop has bills on `needDays` of 30 days in a row and `needProducts` products. */
    rewardMonths: { type: Number, required: true, default: 2 },
    needDays: { type: Number, required: true, default: 20 },
    needProducts: { type: Number, required: true, default: 50 },
    updatedBy: { type: String },
  },
  { timestamps: true, versionKey: false },
);
export const ReferralSettingsModel = model('ReferralSettings', settingsSchema);

/** One per referred shop. The terms are frozen when it is made, so a later settings change never moves a promise. */
const referralSchema = new Schema(
  {
    referrerShopId: { type: Schema.Types.ObjectId, ref: 'Shop', required: true },
    refereeShopId: { type: Schema.Types.ObjectId, ref: 'Shop', required: true, unique: true },
    source: { type: String, enum: ['signup', 'admin'], required: true },
    code: { type: String, required: true },
    newShopPct: { type: Number, required: true },
    newShopUntil: { type: Date, required: true },
    /** D129: `use` = free months for real use; a referral made before it stays `paid` (a % off after paid months). */
    rule: { type: String, enum: ['paid', 'use'], required: true, default: 'paid' },
    rewardMonths: { type: Number },
    needDays: { type: Number },
    needProducts: { type: Number },
    rewardPct: { type: Number, required: true, default: 0 },
    qualifyDays: { type: Number, required: true, default: 0 },
    status: { type: String, enum: ['pending', 'qualified'], required: true, default: 'pending' },
    /** Paid days in a row so far (yearly counts as 365). */
    streakDays: { type: Number, required: true, default: 0 },
    qualifiedAt: { type: Date },
    welcomePaymentId: { type: Schema.Types.ObjectId },
    reward: { type: String, enum: ['none', 'ready', 'used', 'given'], required: true, default: 'none' },
    rewardPaymentId: { type: Schema.Types.ObjectId },
    rewardUsedAt: { type: Date },
    setBy: { type: String, required: true },
  },
  { timestamps: true, versionKey: false },
);
referralSchema.index({ createdAt: -1, _id: -1 });
referralSchema.index({ referrerShopId: 1, createdAt: -1 });
referralSchema.index({ referrerShopId: 1, reward: 1, qualifiedAt: 1 });
// The hourly look at who has earned it.
referralSchema.index({ rule: 1, status: 1 });
export const ReferralModel = model('Referral', referralSchema);
export type Referral = InferSchemaType<typeof referralSchema>;
