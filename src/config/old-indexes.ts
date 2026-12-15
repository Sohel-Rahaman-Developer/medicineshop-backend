import { AuditLogModel } from '../modules/audit/audit.model';
import { LoyaltyModel } from '../modules/loyalty/loyalty.model';
import { ProductModel } from '../modules/products/product.model';
import { BatchModel } from '../modules/stock/batch.model';
import { StockTransferModel } from '../modules/transfers/transfer.model';

const MODELS = [AuditLogModel, LoyaltyModel, ProductModel, BatchModel, StockTransferModel];
/** Indexes a longer one took the place of (v1.76.0); left there, every write would keep both. */
const OLD = [
  [AuditLogModel, 'shopId_1_createdAt_-1'],
  [AuditLogModel, 'shopId_1_userId_1_createdAt_-1'],
  [AuditLogModel, 'shopId_1_module_1_createdAt_-1'],
  [LoyaltyModel, 'shopId_1_createdAt_-1'],
  [ProductModel, 'shopId_1_createdAt_-1'],
  [ProductModel, 'shopId_1_isActive_1_stock.expirySort_1'],
  [BatchModel, 'shopId_1_expiryDate_1_status_1'],
  [StockTransferModel, 'fromShopId_1_sentAt_-1'],
  [StockTransferModel, 'toShopId_1_status_1_sentAt_-1'],
] as const;

/** Dropped only once the new ones are built; two workers may both try, so one already gone is fine. Returns how many went. */
export async function dropOldIndexes() {
  await Promise.all(MODELS.map((m) => m.init()));
  const gone = await Promise.all(
    OLD.map(([m, name]) =>
      m.collection.dropIndex(name).then(
        () => 1,
        (err: unknown) => {
          if ([26, 27].includes((err as { code?: number }).code ?? 0)) return 0;
          throw err;
        },
      ),
    ),
  );
  return gone.reduce<number>((a, n) => a + n, 0);
}
