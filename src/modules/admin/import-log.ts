import type { NextFunction, Request, Response } from 'express';
import { Schema, Types, model } from 'mongoose';
import { logger } from '../../config/logger';
import { afterCursor, page, sortOf } from '../../core/cursor';
import { AppError } from '../../core/errors';
import { shapeOf } from '../../core/lang';
import { tenantScoped } from '../../core/tenant-scope';
import { COLUMN_LABELS } from '../products/products.import';
import { ShopModel } from '../shops/shop.model';
import { AdminAuditModel } from './admin.model';
import type { AdminActor } from './admin-auth';

// D132: every import a shop runs, as counts and our own messages only — never a product, a file name or a row's value.
export const IMPORT_KINDS = ['products', 'bill', 'old-sales'] as const;
export const IMPORT_STEPS = ['check', 'save', 'read', 'read-ai'] as const;
type Kind = (typeof IMPORT_KINDS)[number];
type Step = (typeof IMPORT_STEPS)[number];
const DAY = 86_400_000;
const KEEP_DAYS = 90;
const MOST_PROBLEMS = 15;

const importLogSchema = new Schema(
  {
    shopId: { type: Schema.Types.ObjectId, ref: 'Shop', required: true },
    kind: { type: String, enum: IMPORT_KINDS, required: true },
    step: { type: String, enum: IMPORT_STEPS, required: true },
    ok: { type: Boolean, required: true },
    status: { type: Number, required: true },
    rows: { type: Number, default: 0 },
    errorRows: { type: Number, default: 0 },
    warningRows: { type: Number, default: 0 },
    saved: { type: Boolean, default: false },
    kb: { type: Number, default: 0 },
    message: { type: String, default: '' },
    fields: { type: [String], default: [] },
    problems: { type: [{ _id: false, text: String, level: { type: String, enum: ['error', 'warning'] }, count: Number }], default: [] },
  },
  { timestamps: { createdAt: true, updatedAt: false }, versionKey: false },
);
importLogSchema.index({ createdAt: -1, _id: -1 });
importLogSchema.index({ ok: 1, createdAt: -1, _id: -1 });
importLogSchema.index({ shopId: 1, createdAt: -1, _id: -1 });
importLogSchema.index({ shopId: 1, ok: 1, createdAt: -1, _id: -1 });
importLogSchema.index({ createdAt: 1 }, { expireAfterSeconds: KEEP_DAYS * DAY / 1000 });
importLogSchema.plugin(tenantScoped);
export const ImportLogModel = model('ImportLog', importLogSchema);

const ALL = { crossTenant: true } as const;
const OURS: ReadonlySet<string> = new Set(COLUMN_LABELS);

type Failed = { status: number; message: string; details?: unknown };
type Tally = { errorRows: number; warningRows: number; problems: Map<string, { level: 'error' | 'warning'; count: number }> };

const strings = (v: unknown): string[] => (Array.isArray(v) && v.every((x) => typeof x === 'string') ? v : []);
const NOTE_KEYS = new Set(['errors', 'warnings', 'skipped']);
const plain = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype;

function add(t: Tally, level: 'error' | 'warning', text: string) {
  const key = `${level}\u0000${shapeOf(text, OURS)}`;
  const was = t.problems.get(key);
  t.problems.set(key, { level, count: (was?.count ?? 0) + 1 });
}

/** Rows with errors / warnings and their messages, from any import's answer (preview rows, old-sales errors, bill lines it skipped). */
function tally(out: unknown): Tally {
  const t: Tally = { errorRows: 0, warningRows: 0, problems: new Map() };
  const walk = (v: unknown, depth: number) => {
    if (depth > 4) return;
    if (Array.isArray(v)) {
      for (const x of v) walk(x, depth + 1);
      return;
    }
    if (!plain(v)) return;
    const errors = strings(v.errors);
    const warnings = strings(v.warnings);
    if (errors.length) t.errorRows += 1;
    if (warnings.length) t.warningRows += 1;
    for (const e of errors) add(t, 'error', e);
    for (const w of warnings) add(t, 'warning', w);
    for (const s of strings(v.skipped)) {
      t.errorRows += 1;
      add(t, 'error', s);
    }
    for (const [k, x] of Object.entries(v)) if (!(NOTE_KEYS.has(k) && Array.isArray(x) && strings(x).length === x.length)) walk(x, depth + 1);
  };
  walk(out, 0);
  return t;
}

/** "body.rows.27.salt" → "rows.*.salt": which column, never which row's value. */
function fieldsOf(details: unknown): string[] {
  if (!Array.isArray(details)) return [];
  const out = new Set<string>();
  for (const d of details) if (plain(d) && typeof d.field === 'string') out.add(d.field.replace(/^body\./, '').replace(/\.\d+(?=\.|$)/g, '.*'));
  return [...out].slice(0, 10);
}

function rowsSent(body: unknown): number {
  if (!plain(body)) return 0;
  if (Array.isArray(body.rows)) return body.rows.length;
  if (Array.isArray(body.lines)) return body.lines.length;
  return 0;
}

/** What a route hands over before its answer is put into the person's language. */
export function noteImport(res: Response, out: unknown) {
  res.locals.importOut = out;
}

/** Writes one log row when the answer has gone; a failure to log never touches the shop's import. */
export const watchImport = (kind: Kind, step: Step | ((body: unknown) => Step)) => (req: Request, res: Response, next: NextFunction) => {
  const shopId = req.tenant?.shopId;
  if (!shopId) {
    next();
    return;
  }
  const kb = Math.round(Number(req.get('content-length') ?? 0) / 1024);
  res.on('finish', () => {
    const failed = res.locals.failed as Failed | undefined;
    const out: unknown = res.locals.importOut;
    const t = tally(out);
    const s = typeof step === 'function' ? step(req.body) : step;
    const status = res.statusCode;
    const savedFlag = plain(out) && typeof out.saved === 'boolean' ? out.saved : status < 300;
    const sent = rowsSent(req.body);
    const read = plain(out) && Array.isArray(out.lines) ? out.lines.length + strings(out.skipped).length : 0;
    const problems = [...t.problems].sort((a, b) => b[1].count - a[1].count).slice(0, MOST_PROBLEMS).map(([key, p]) => ({ text: key.slice(key.indexOf('\u0000') + 1), level: p.level, count: p.count }));
    const doc = {
      shopId,
      kind,
      step: s,
      ok: status < 400 && t.errorRows === 0,
      status,
      rows: sent || read,
      errorRows: t.errorRows,
      warningRows: t.warningRows,
      saved: s === 'save' && status < 300 && savedFlag,
      kb,
      message: failed ? shapeOf(failed.message, OURS) : '',
      fields: failed ? fieldsOf(failed.details) : [],
      problems: failed ? [...problems, ...detailProblems(failed.details)].slice(0, MOST_PROBLEMS) : problems,
    };
    ImportLogModel.create(doc).catch((err: unknown) => {
      logger.warn({ err, kind }, 'Import log not written');
    });
  });
  next();
};

/** A whole-file 422: its per-field messages, counted like row errors. */
function detailProblems(details: unknown) {
  const t: Tally = { errorRows: 0, warningRows: 0, problems: new Map() };
  if (Array.isArray(details)) for (const d of details) if (plain(d) && typeof d.message === 'string') add(t, 'error', d.message);
  return [...t.problems].sort((a, b) => b[1].count - a[1].count).map(([key, p]) => ({ text: key.slice(key.indexOf('\u0000') + 1), level: p.level, count: p.count }));
}

type LogDoc = { _id: Types.ObjectId; shopId: Types.ObjectId; kind: Kind; step: Step; ok: boolean; status: number; rows: number; errorRows: number; warningRows: number; saved: boolean; kb: number; message: string; fields: string[]; problems: { text: string; level: 'error' | 'warning'; count: number }[]; createdAt: Date };

export async function importLogs(q: { cursor?: string; limit: number; problems?: boolean; shopId?: string }) {
  const sort = { field: 'createdAt', dir: -1 as const };
  const filter: Record<string, unknown> = { ...(q.shopId ? { shopId: new Types.ObjectId(q.shopId) } : {}), ...(q.problems ? { ok: false } : {}), ...afterCursor(q.cursor, sort) };
  const found = await ImportLogModel.find(filter).setOptions(ALL).sort(sortOf(sort)).limit(q.limit + 1).lean<LogDoc[]>();
  const { items, meta } = page(found, q.limit, (r) => r.createdAt);
  const names = new Map((await ShopModel.find({ _id: { $in: [...new Set(items.map((r) => String(r.shopId)))].map((id) => new Types.ObjectId(id)) } }).select('name').lean()).map((s) => [String(s._id), s.name]));
  return {
    items: items.map((r) => ({ id: String(r._id), shopId: String(r.shopId), shopName: names.get(String(r.shopId)) ?? '', kind: r.kind, step: r.step, ok: r.ok, status: r.status, rows: r.rows, errorRows: r.errorRows, warningRows: r.warningRows, saved: r.saved, kb: r.kb, message: r.message, fields: r.fields, problems: r.problems, at: r.createdAt })),
    meta,
  };
}

/** Problems in the last 24 hours, for the overview: how many runs and how many shops. */
export async function importProblems24h(now = new Date()) {
  const since = new Date(now.getTime() - DAY);
  const [runs, shops] = await Promise.all([
    ImportLogModel.countDocuments({ ok: false, createdAt: { $gte: since } }).setOptions(ALL),
    ImportLogModel.distinct('shopId', { ok: false, createdAt: { $gte: since } }).setOptions(ALL),
  ]);
  return { runs, shops: shops.length };
}

/** One row, or every row of one shop: gone for good, and the admin audit says who and how many. */
export async function removeImportLogs(a: AdminActor, by: { id: string } | { shopId: string }, ip?: string) {
  const one = 'id' in by ? await ImportLogModel.findOne({ _id: new Types.ObjectId(by.id) }).setOptions(ALL).select('shopId').lean() : null;
  if ('id' in by && !one) throw AppError.notFound('Import record not found');
  const shopId = one ? one.shopId : new Types.ObjectId('shopId' in by ? by.shopId : '');
  const shop = await ShopModel.findById(shopId).select('name').lean();
  const r = 'id' in by ? await ImportLogModel.deleteOne({ shopId, _id: new Types.ObjectId(by.id) }) : await ImportLogModel.deleteMany({ shopId });
  await AdminAuditModel.create({ adminUserId: new Types.ObjectId(a.id), adminName: a.name, shopId, shopName: shop?.name ?? '', action: 'import_log_delete', reason: 'fixed', text: `deleted ${String(r.deletedCount)} import record${r.deletedCount === 1 ? '' : 's'}`, ip });
  return { deleted: r.deletedCount };
}
