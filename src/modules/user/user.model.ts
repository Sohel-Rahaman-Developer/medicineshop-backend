// User — one person's identity, global and not owned by any shop (PLAN §21.2).
import { Schema, model, type InferSchemaType } from 'mongoose';
import { LANGS } from '../../core/lang';

const userSchema = new Schema(
  {
    email: {
      type: String,
      required: true,
      lowercase: true,
      trim: true,
      unique: true,
      index: true,
    },
    /** Set on the first successful OTP login. A user created by an invite stays null until then. */
    emailVerifiedAt: { type: Date },
    name: { type: String, trim: true, default: '' },
    phone: { type: String, trim: true },
    avatar: { type: String },
    /** Platform-level only (fraud, legal). A shop suspending staff is a Membership state. */
    status: { type: String, enum: ['active', 'disabled'], default: 'active', required: true },
    lastLoginAt: { type: Date },
    /** Email-code sign-ins ever; the dated log is SignIn (one year). */
    signIns: { type: Number, default: 0 },
    /** D60 quick unlock: bcrypt hash of a 4–6 digit PIN; lock after this many idle minutes. */
    pinHash: { type: String },
    pinSetAt: { type: Date },
    lockMinutes: { type: Number, default: 30 },
    pinFails: { type: Number, default: 0 },
    /** The language chosen in the app (My account / Settings); emails follow it. Absent until chosen. */
    lang: { type: String, enum: [...LANGS] },
    /** Turned festival wishes off from the link in one. */
    noGreetings: { type: Boolean },
  },
  { timestamps: true, versionKey: false },
);

export const UserModel = model('User', userSchema);

export type User = InferSchemaType<typeof userSchema>;
export type UserDoc = InstanceType<typeof UserModel>;
