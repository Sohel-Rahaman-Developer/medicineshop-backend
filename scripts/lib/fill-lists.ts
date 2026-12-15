// v1.76.0 browser suite: the named shop after a few years — copies of its first product, batch, bill and so on.
import type { Types } from 'mongoose';

type Doc = Record<string, unknown>;
const DAY = 86_400_000;
const pad = (i: number) => String(i).padStart(4, '0');

export async function fillLists(shopName: string) {
  const mongoose = (await import('mongoose')).default;
  const { ShopModel } = await import('../../src/modules/shops/shop.model.js');
  const { ProductModel } = await import('../../src/modules/products/product.model.js');
  const { BatchModel } = await import('../../src/modules/stock/batch.model.js');
  const { SaleModel } = await import('../../src/modules/sales/sale.model.js');
  const { SupplierModel } = await import('../../src/modules/suppliers/supplier.model.js');
  const { PurchaseModel } = await import('../../src/modules/purchases/purchase.model.js');
  const { CustomerModel, DoctorModel, OldUdhaarModel } = await import('../../src/modules/customers/customer.model.js');
  const shop = await ShopModel.findOne({ name: shopName }).lean();
  if (!shop) throw new Error('shop not found');
  const shopId = shop._id;
  const ago = (i: number) => new Date(Date.now() - (i + 1) * 3_600_000);
  const copy = async (model: { collection: { name: string } }, n: number, change: (i: number, first: Doc) => Doc, from?: Doc) => {
    const coll = mongoose.connection.collection(model.collection.name);
    const first = from ?? (await coll.findOne<Doc>({ shopId }));
    if (!first) throw new Error(`nothing to copy in ${model.collection.name}`);
    const docs = Array.from({ length: n }, (_, i) => ({ ...first, ...change(i, first), shopId, _id: new mongoose.Types.ObjectId() }));
    await coll.insertMany(docs);
    return docs.map((d) => d._id);
  };
  const far = new Date(Date.now() + 4000 * DAY);
  const ids = await copy(ProductModel, 1200, (i, p) => ({
    name: `Medicine ${pad(i)}`, nameLower: `medicine ${pad(i)}`, searchKey: `medicine ${pad(i)}`, barcode: null, salt: '', saltKey: '', createdAt: ago(i), reorderLevel: 100, reorderQuantity: 150,
    stock: { ...(p.stock as Doc), status: i % 4 ? 'ok' : 'low', sellable: i % 4 ? 5000 : 10, onHand: 5000, expirySort: far, nextExpiry: far, validUntil: far },
  }));
  await copy(BatchModel, 300, (i) => ({ productId: ids[i], batchNumber: `NEAR${pad(i)}`, batchNumberUpper: `NEAR${pad(i)}`, quantity: 15, expiryDate: new Date(Date.now() + (5 + (i % 20)) * DAY) }));
  const sups = await copy(SupplierModel, 120, (i) => ({ name: `Supplier ${pad(i)}`, nameLower: `supplier ${pad(i)}`, code: `F${String(i)}`, phone: `97000${String(10_000 + i)}`, payableBalance: 0 }));
  const first = (await PurchaseModel.findOne({ shopId }).lean()) as unknown as { supplierId: Types.ObjectId; lines: Doc[] };
  // Half of the low ones came from the first supplier, the rest from nobody yet.
  await copy(PurchaseModel, 600, (i) => ({ purchaseNumber: `OLD-${pad(i)}`, invoiceNumber: `OLD/${pad(i)}`, invoiceNumberLower: `old/${pad(i)}`, clientRequestId: `fill-${String(i)}`, invoiceDate: ago(i + 24), createdAt: ago(i + 24), supplierId: i % 2 ? sups[i % sups.length] : first.supplierId, supplierName: i % 2 ? `Supplier ${pad(i % sups.length)}` : 'M.A. Pharma', lines: [{ ...first.lines[0], productId: ids[i] }] }));
  await copy(SaleModel, 900, (i) => ({ billNumber: `OLD-${pad(i)}`, clientRequestId: `fill-${String(i)}`, billDate: ago(i / 2 + 24), createdAt: ago(i / 2 + 24), ...(i % 3 ? { customerId: null, customerName: '' } : {}), paymentMode: 'CASH', dueAmount: 0 }));
  // Outside the 30 days the Bills screen opens with.
  await copy(SaleModel, 5, (i) => ({ billNumber: `AGED-${pad(i)}`, clientRequestId: `aged-${String(i)}`, billDate: ago(60 * 24 + i), createdAt: ago(60 * 24 + i), customerId: null, customerName: '', paymentMode: 'CASH', dueAmount: 0 }));
  const customer = await CustomerModel.findOne({ shopId }).lean();
  await copy(CustomerModel, 400, (i) => ({ name: `Customer ${pad(i)}`, nameLower: `customer ${pad(i)}`, phone: `+9190000${String(10_000 + i)}`, creditBalance: 0, pointsToken: null, createdAt: ago(i) }));
  await copy(OldUdhaarModel, 80, (i) => ({ customerId: customer?._id, customerName: customer?.name ?? '', amount: 100, since: ago(2000 + i), note: '', createdBy: shop.ownerUserId, createdByName: 'Rohit', createdAt: ago(1000 + i), updatedAt: ago(1000 + i) }), {});
  await copy(DoctorModel, 60, (i) => ({ name: `Dr. Roy ${pad(i)}`, nameLower: `dr. roy ${pad(i)}` }));
}

/** Console suite: 70 old live posts, so the blog is longer than one page. */
export async function fillBlog() {
  const { BlogPostModel } = await import('../../src/modules/blog/blog.model.js');
  if (await BlogPostModel.exists({ slug: 'old-post-0' })) return;
  const at = (i: number) => new Date(Date.now() - (400 + i) * DAY);
  await BlogPostModel.insertMany(
    Array.from({ length: 70 }, (_, i) => ({ slug: `old-post-${String(i)}`, lang: 'en', title: `Old post ${pad(i)} for medical stores`, description: 'An old post for the list.', content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Old words.' }] }] }, author: 'MedBox24 team', createdBy: 'E2E', updatedBy: 'E2E', status: 'published', publishedAt: at(i), createdAt: at(i), updatedAt: at(i) })),
    { timestamps: false },
  );
}
