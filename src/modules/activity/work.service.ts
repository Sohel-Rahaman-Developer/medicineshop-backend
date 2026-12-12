import { Types } from 'mongoose';
import { istDayStart, istIsoDay } from '../../utils/date';
import { CustomerModel } from '../customers/customer.model';
import { ProductModel } from '../products/product.model';
import { PurchaseModel } from '../purchases/purchase.model';
import { SaleModel } from '../sales/sale.model';
import { ShopModel } from '../shops/shop.model';

const DAY = 86_400_000;
/** How far back the longest run of billing days is looked for. */
const STREAK_DAYS = 120;

export const STAGES = ['billing', 'slowed', 'setting_up', 'not_using'] as const;
export type Stage = (typeof STAGES)[number];

/** Billing: a bill in 7 days. Slowed: in 30, not 7. Setting up: no bill in 30, a product added in 30. Else not using. */
export function stageOf(lastBillAt: Date | null | undefined, lastProductAt: Date | null | undefined, now = new Date()): Stage {
  const t = now.getTime();
  if (lastBillAt && t - lastBillAt.getTime() <= 7 * DAY) return 'billing';
  if (lastBillAt && t - lastBillAt.getTime() <= 30 * DAY) return 'slowed';
  if (lastProductAt && t - lastProductAt.getTime() <= 30 * DAY) return 'setting_up';
  return 'not_using';
}

/** The same four stages as a shops-list filter, on the stored dates. */
export function stageFilter(stage: Stage, now = new Date()): Record<string, unknown> {
  const d7 = new Date(now.getTime() - 7 * DAY);
  const d30 = new Date(now.getTime() - 30 * DAY);
  const noBill30 = { $not: { $gte: d30 } };
  if (stage === 'billing') return { lastBillAt: { $gte: d7 } };
  if (stage === 'slowed') return { lastBillAt: { $gte: d30, $lt: d7 } };
  if (stage === 'setting_up') return { lastBillAt: noBill30, lastProductAt: { $gte: d30 } };
  return { lastBillAt: noBill30, lastProductAt: { $not: { $gte: d30 } } };
}

const dayNo = (iso: string) => Math.round(Date.parse(`${iso}T00:00:00Z`) / DAY);

/** Days in a row with a bill: now counts back from today, or from yesterday while today has none yet; longest in the days given. */
export function streakOf(billDays: Iterable<string>, today: string): { now: number; longest: number; longestEnd: string | null } {
  const set = new Set([...billDays].map(dayNo));
  const t = dayNo(today);
  let now = 0;
  for (let d = set.has(t) ? t : t - 1; set.has(d); d--) now++;
  let longest = 0;
  let longestEnd: number | null = null;
  for (const d of [...set].sort((a, b) => a - b)) {
    if (set.has(d - 1)) continue;
    let n = 1;
    while (set.has(d + n)) n++;
    if (n >= longest) {
      longest = n;
      longestEnd = d + n - 1;
    }
  }
  return { now, longest, longestEnd: longestEnd === null ? null : new Date(longestEnd * DAY).toISOString().slice(0, 10) };
}

/** Bills and products only change while someone uses the shop: refresh those used lately, and any never done. */
export async function refreshUsage(now = new Date()): Promise<number> {
  const since = new Date(now.getTime() - 20 * 60_000);
  const shops = await ShopModel.find({ $or: [{ usageAt: { $exists: false } }, { lastActiveAt: { $gte: since } }] }).select('_id').limit(500).lean();
  for (const s of shops) {
    const [bill, product] = await Promise.all([
      SaleModel.findOne({ shopId: s._id, status: { $ne: 'cancelled' } }).sort({ billDate: -1, _id: -1 }).select('billDate').lean(),
      ProductModel.findOne({ shopId: s._id }).sort({ createdAt: -1 }).select('createdAt').lean<{ createdAt?: Date }>(),
    ]);
    await ShopModel.updateOne({ _id: s._id }, { $set: { lastBillAt: bill?.billDate ?? null, lastProductAt: product?.createdAt ?? null, usageAt: now } }, { timestamps: false });
  }
  return shops.length;
}

/** Counts and dates only — never a bill's money, a product's name or a customer (SECURITY §3, Terms §9). */
export async function shopWork(shopId: Types.ObjectId, now = new Date()) {
  const d30 = new Date(now.getTime() - 30 * DAY);
  const first = istDayStart(new Date(now.getTime() - (STREAK_DAYS - 1) * DAY));
  const live = { status: { $ne: 'cancelled' as const } };
  const [products, added30, lastProduct, perDay, lastBill, purchases30, lastPurchase, customers, customers30] = await Promise.all([
    ProductModel.countDocuments({ shopId, isActive: true }),
    ProductModel.countDocuments({ shopId, createdAt: { $gte: d30 } }),
    ProductModel.findOne({ shopId }).sort({ createdAt: -1 }).select('createdAt').lean<{ createdAt?: Date }>(),
    SaleModel.aggregate<{ _id: string; n: number }>([
      { $match: { shopId, billDate: { $gte: first }, ...live } },
      { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$billDate', timezone: 'Asia/Kolkata' } }, n: { $sum: 1 } } },
    ]),
    SaleModel.findOne({ shopId, ...live }).sort({ billDate: -1, _id: -1 }).select('billDate').lean(),
    PurchaseModel.countDocuments({ shopId, status: 'active', createdAt: { $gte: d30 } }),
    PurchaseModel.findOne({ shopId, status: 'active' }).sort({ createdAt: -1 }).select('createdAt').lean<{ createdAt?: Date }>(),
    CustomerModel.countDocuments({ shopId }),
    CustomerModel.countDocuments({ shopId, createdAt: { $gte: d30 } }),
  ]);
  const counts = new Map(perDay.map((d) => [d._id, d.n]));
  const byDay = Array.from({ length: 30 }, (_, i) => {
    const day = istIsoDay(new Date(now.getTime() - (29 - i) * DAY));
    return { day, n: counts.get(day) ?? 0 };
  });
  const lastBillAt = lastBill?.billDate ?? null;
  const lastProductAt = lastProduct?.createdAt ?? null;
  const used = byDay.filter((d) => d.n > 0);
  const best = used.reduce<{ day: string; n: number } | null>((b, d) => (!b || d.n > b.n ? d : b), null);
  return {
    stage: stageOf(lastBillAt, lastProductAt, now),
    products: { total: products, added30, lastAt: lastProductAt },
    bills: { today: byDay.at(-1)?.n ?? 0, d7: byDay.slice(-7).reduce((n, d) => n + d.n, 0), d30: byDay.reduce((n, d) => n + d.n, 0), lastAt: lastBillAt, byDay, days30: used.length, best30: best, streak: { ...streakOf(counts.keys(), istIsoDay(now)), over: STREAK_DAYS } },
    purchases: { d30: purchases30, lastAt: lastPurchase?.createdAt ?? null },
    customers: { total: customers, added30: customers30 },
  };
}

/** Products and bills in the last 7 days for one page of the shops list. */
export async function listCounts(ids: Types.ObjectId[], now = new Date()) {
  if (!ids.length) return new Map<string, { products: number; bills7: number; inRow: number }>();
  const d7 = new Date(now.getTime() - 7 * DAY);
  const [p, b, days] = await Promise.all([
    ProductModel.aggregate<{ _id: Types.ObjectId; n: number }>([{ $match: { shopId: { $in: ids }, isActive: true } }, { $group: { _id: '$shopId', n: { $sum: 1 } } }]),
    SaleModel.aggregate<{ _id: Types.ObjectId; n: number }>([{ $match: { shopId: { $in: ids }, billDate: { $gte: d7 }, status: { $ne: 'cancelled' } } }, { $group: { _id: '$shopId', n: { $sum: 1 } } }]),
    SaleModel.aggregate<{ _id: Types.ObjectId; days: string[] }>([
      { $match: { shopId: { $in: ids }, billDate: { $gte: istDayStart(new Date(now.getTime() - (STREAK_DAYS - 1) * DAY)) }, status: { $ne: 'cancelled' } } },
      { $group: { _id: '$shopId', days: { $addToSet: { $dateToString: { format: '%Y-%m-%d', date: '$billDate', timezone: 'Asia/Kolkata' } } } } },
    ]),
  ]);
  const today = istIsoDay(now);
  return new Map(ids.map((id) => [String(id), { products: p.find((x) => x._id.equals(id))?.n ?? 0, bills7: b.find((x) => x._id.equals(id))?.n ?? 0, inRow: streakOf(days.find((x) => x._id.equals(id))?.days ?? [], today).now }]));
}
