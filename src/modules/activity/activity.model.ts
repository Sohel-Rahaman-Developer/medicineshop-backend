import { Schema, model, type InferSchemaType } from 'mongoose';
import { tenantScoped } from '../../core/tenant-scope';

const YEAR_S = 365 * 86_400;

// One email-code sign-in, for the admin's shop page; kept a year (User.signIns keeps the all-time count).
const signInSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    at: { type: Date, required: true },
    ip: { type: String },
    userAgent: { type: String },
  },
  { versionKey: false },
);
signInSchema.index({ userId: 1, at: -1 });
signInSchema.index({ at: 1 }, { expireAfterSeconds: YEAR_S });

export const SignInModel = model('SignIn', signInSchema);
export type SignIn = InferSchemaType<typeof signInSchema>;

// The areas a shop opened on one IST day — names only, never what was in them (SECURITY §3).
const usageDaySchema = new Schema(
  {
    shopId: { type: Schema.Types.ObjectId, ref: 'Shop', required: true },
    day: { type: String, required: true },
    areas: { type: [String], default: [] },
    at: { type: Date, required: true },
  },
  { versionKey: false },
);
usageDaySchema.index({ shopId: 1, day: 1 }, { unique: true });
usageDaySchema.index({ at: 1 }, { expireAfterSeconds: 120 * 86_400 });
usageDaySchema.plugin(tenantScoped);

export const UsageDayModel = model('UsageDay', usageDaySchema);
