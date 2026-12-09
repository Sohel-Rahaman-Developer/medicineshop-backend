import { Schema, model, type InferSchemaType } from 'mongoose';
import { LANGS } from '../ask/lang';

export const CALLBACK_STATUSES = ['open', 'done', 'cancelled'] as const;
export type CallbackStatus = (typeof CALLBACK_STATUSES)[number];

/** A shop asks MedBox24 to call back at one of two times. The console reads across shops, so not tenant-scoped. */
const callbackSchema = new Schema(
  {
    shopId: { type: Schema.Types.ObjectId, ref: 'Shop', required: true },
    shopName: { type: String, required: true },
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    userName: { type: String, required: true },
    phone: { type: String, required: true },
    note: { type: String, default: '' },
    language: { type: String, enum: LANGS, required: true, default: 'en' },
    slots: { type: [{ type: Date, required: true }], required: true },
    status: { type: String, enum: CALLBACK_STATUSES, required: true, default: 'open' },
    doneBy: { type: String },
    doneAt: { type: Date },
    outcome: { type: String, default: '' },
  },
  { timestamps: true, versionKey: false },
);
callbackSchema.index({ shopId: 1, status: 1 });
callbackSchema.index({ status: 1, createdAt: -1 });

export type Callback = InferSchemaType<typeof callbackSchema>;
export const CallbackModel = model('Callback', callbackSchema);
