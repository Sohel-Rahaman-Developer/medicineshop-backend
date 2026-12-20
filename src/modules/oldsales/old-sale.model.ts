import { Schema, model, type InferSchemaType } from 'mongoose';
import { tenantScoped } from '../../core/tenant-scope';

// Sales from the shop's old software, for reports only: no stock, drawer, bill series, customer or loyalty is touched.
const oldSaleSchema = new Schema(
  {
    shopId: { type: Schema.Types.ObjectId, ref: 'Shop', required: true },
    importId: { type: Schema.Types.ObjectId, ref: 'OldSaleImport', required: true },
    billNumber: { type: String, required: true },
    billDate: { type: Date, required: true },
    customerName: { type: String, default: '' },
    buyerGstin: { type: String, default: '' },
    item: { type: String, required: true },
    hsnCode: { type: String, default: '' },
    paymentMode: { type: String, default: '' },
    quantity: { type: Number, default: null },
    gstRate: { type: Number, required: true },
    taxable: { type: Number, required: true },
    cgst: { type: Number, required: true },
    sgst: { type: Number, required: true },
    igst: { type: Number, required: true },
    total: { type: Number, required: true },
  },
  { timestamps: false, versionKey: false },
);
oldSaleSchema.index({ shopId: 1, billDate: 1 });
oldSaleSchema.index({ shopId: 1, billNumber: 1 });
oldSaleSchema.index({ shopId: 1, importId: 1 });
oldSaleSchema.plugin(tenantScoped);
export const OldSaleModel = model('OldSale', oldSaleSchema);
export type OldSale = InferSchemaType<typeof oldSaleSchema>;

const oldSaleImportSchema = new Schema(
  {
    shopId: { type: Schema.Types.ObjectId, ref: 'Shop', required: true },
    fileName: { type: String, default: '' },
    rows: { type: Number, default: 0 },
    from: { type: Date, default: null },
    to: { type: Date, default: null },
    total: { type: Number, default: 0 },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    createdByName: { type: String, required: true },
  },
  { timestamps: true, versionKey: false },
);
oldSaleImportSchema.index({ shopId: 1, createdAt: -1 });
oldSaleImportSchema.plugin(tenantScoped);
export const OldSaleImportModel = model('OldSaleImport', oldSaleImportSchema);
