import { z } from 'zod';
import { LIMIT, clientRequestId, monthEnd, objectId, paise } from '../../core/zod';
import { ALL_UNITS, UNIT_TYPES, unitsProblem } from '../../utils/units';
import { STORAGE_TYPES } from '../racks/rack.model';
import { SCHEDULE_TYPES } from './product.model';
import { taxRate } from '../tax/tax.validation';

const MAX_QTY = 10_000_000;
const optional = (max: number) => z.string().trim().max(max).default('');

/** Longest text a product keeps; the Excel import checks the same, so an imported product always saves again. */
export const TEXT_MAX = { name: 120, company: 80, salt: 500, strength: 40 } as const;

export const rackCode = z
  .string()
  .trim()
  .toUpperCase()
  .max(12, 'Rack code is at most 12 characters')
  .refine((v) => v === '' || /^[A-Z0-9][A-Z0-9-]*$/.test(v), 'Use letters, numbers and dashes, like A-2-1');

export const unitsSchema = z
  .object({
    type: z.enum(UNIT_TYPES),
    base: z.enum(ALL_UNITS),
    sale: z.enum(ALL_UNITS),
    salePack: z.number().int().min(1).max(10_000),
    purchase: z.enum(ALL_UNITS),
    purchasePack: z.number().int().min(1).max(10_000),
    allowLooseSale: z.boolean(),
  })
  .strict()
  .superRefine((u, ctx) => {
    const problem = unitsProblem(u);
    if (problem) ctx.addIssue({ code: 'custom', message: problem });
  });

const fields = {
  // "Pan  40" is "Pan 40": extra spaces never make a second product.
  name: z.string().trim().min(2, 'Give the product a name').max(TEXT_MAX.name).transform((v) => v.replace(/\s+/g, ' ')),
  company: optional(TEXT_MAX.company),
  salt: optional(TEXT_MAX.salt),
  strength: optional(TEXT_MAX.strength),
  categoryId: objectId,
  scheduleType: z.enum(SCHEDULE_TYPES),
  storageType: z.enum(STORAGE_TYPES),
  hsnCode: z.string().trim().refine((v) => v === '' || /^\d{4,8}$/.test(v), 'HSN has 4 to 8 digits').default(''),
  gstRate: taxRate,
  barcode: z.string().trim().refine((v) => v === '' || /^[A-Za-z0-9-]{4,32}$/.test(v), 'Barcode has 4 to 32 letters or digits').default(''),
  units: unitsSchema,
  packSize: optional(40),
  noExpiry: z.boolean().default(false),
  defaultRack: rackCode.default(''),
  reorderLevel: z.number().int().min(0).max(MAX_QTY),
  reorderQuantity: z.number().int().min(0).max(MAX_QTY),
  /** Paise per sale unit; null = sell at MRP, missing = keep. */
  sellPrice: paise('Sell price').min(1, 'Sell price must be more than ₹0').nullable().optional(),
  /** Data URL to set, null to remove, missing to keep. */
  photo: z.string().max(90_000).nullable().optional(),
};

const batchNumber = z.string().trim().min(1, 'Batch number is required').max(20, 'Batch number is at most 20 characters').regex(/^[A-Za-z0-9/-]+$/, 'Use letters, numbers, / and -');

/** The batch typed with a new product. Blank batch only for a non-medicine, blank expiry only without expiry (D59). */
export const firstStockSchema = z
  .object({
    clientRequestId,
    batchNumber: z.union([batchNumber, z.literal('')]).default(''),
    expiry: monthEnd.optional(),
    /** Base units. */
    quantity: z.number('Quantity must be a number').int('Quantity must be a whole number').min(1, 'Quantity must be at least 1').max(MAX_QTY, 'Quantity is too large'),
    /** Paise per sale unit. */
    mrp: paise('MRP').min(1, 'MRP is required'),
    /** Paise per sale unit, before GST; 0 when the shop doesn't know it yet. */
    purchaseRate: paise('Purchase rate').default(0),
    rack: rackCode.default(''),
    /** D111: the lowest price per sale unit, asked with the first stock; null or left out = none. */
    minPrice: paise('Lowest price').nullable().optional(),
  })
  .strict();

/** More batches of the new product (another expiry, MRP or rate), saved with the first. */
export const moreStockSchema = z.array(firstStockSchema.omit({ clientRequestId: true })).max(19, 'At most 20 batches at a time');

export const productBodySchema = z.object({ ...fields, stock: firstStockSchema.optional(), moreStock: moreStockSchema.optional() }).strict();
export const createProductSchema = productBodySchema.refine((b) => !b.moreStock?.length || b.stock, { error: 'More batches come with the first batch', path: ['moreStock'] });
export const updateProductSchema = z.object({ ...fields, version: z.number().int().nonnegative() }).strict();
/** D111: the product's sell price (null = MRP) and, when sent, the lowest price on every batch in stock (null = none). */
export const pricesSchema = z.object({ sellPrice: paise('Sell price').min(1, 'Sell price must be more than ₹0').nullable(), minPrice: paise('Lowest price').nullable().optional() }).strict();
export const activeSchema = z.object({ isActive: z.boolean(), version: z.number().int().nonnegative() }).strict();

const flag = z.enum(['true', 'false']).transform((v) => v === 'true');

export const listQuerySchema = z
  .object({
    q: z.string().trim().max(60).default(''),
    categoryId: objectId.optional(),
    schedule: z.enum(SCHEDULE_TYPES).optional(),
    storage: z.enum(STORAGE_TYPES).optional(),
    rack: rackCode.optional(),
    company: z.string().trim().max(80).optional(),
    status: z.enum(['ok', 'low', 'out', 'inactive', 'h1']).optional(),
    expiring: flag.optional(),
    sort: z.enum(['name', 'expiry', 'value']).default('name'),
    cursor: z.string().max(400).optional(),
    limit: LIMIT,
  })
  .strict();

export type UnitsBody = z.infer<typeof unitsSchema>;
export type CreateProductInput = z.infer<typeof createProductSchema>;
export type FirstStockInput = z.infer<typeof firstStockSchema>;
export type MoreStockInput = z.infer<typeof moreStockSchema>;
export type PricesInput = z.infer<typeof pricesSchema>;
export type UpdateProductInput = z.infer<typeof updateProductSchema>;
export type ListQuery = z.infer<typeof listQuerySchema>;
