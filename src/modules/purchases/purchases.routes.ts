import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../core/async-handler';
import { needFeature, requirePermission, shopAuth, tenantOf } from '../../core/middleware/tenant';
import { validate } from '../../core/middleware/validate';
import { created, fetched, sent } from '../../core/response';
import { langOf, sayNotes } from '../../core/lang';
import { idParams } from '../../core/zod';
import { sendFile } from '../../core/export';
import { attach, photoOf } from '../attachments/attachments.service';
import { purchasePdf } from '../exports/exports.service';
import { actorOf } from '../user/actor';
import { aiReadSchema, readWithAi, type AiReadInput } from '../ai/bill-ai';
import { billImportSchema, billPreviewSchema, billReadSchema, importBill, previewBill, readAndPreview, type BillImportInput, type BillPreviewInput, type BillReadInput } from './bill-import';
import * as svc from './purchases.service';
import { noteImport, watchImport } from '../admin/import-log';
import {
  cancelSchema,
  candidatesSchema,
  lineInfoSchema,
  lineInfosSchema,
  purchaseListSchema,
  purchaseSchema,
  rangeSchema,
  returnListSchema,
  returnSchema,
  settleSchema,
  type CandidatesQuery,
  type PurchaseInput,
  type PurchaseListQuery,
  type ReturnInput,
  type ReturnListQuery,
} from './purchases.validation';
import * as rsvc from './returns.service';
import { can } from '../rbac/permissions';
import { chatOffer, stockChat, stockChatSchema, type StockChatInput } from '../ai/stock-chat';
import { setSwitch, switchOf } from '../ai/stock-switch';

export const photoSchema = z.object({ photo: z.string().max(820_000, 'That photo is too large') }).strict();

const idOf = (req: Request) => (req.params as { id: string }).id;

export const purchasesRouter = Router();
purchasesRouter.use(shopAuth);
const view = requirePermission('purchases', 'view');
const create = requirePermission('purchases', 'create');

purchasesRouter.get(
  '/',
  view,
  validate({ query: purchaseListSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const { items, meta } = await svc.list(tenantOf(req), req.query as unknown as PurchaseListQuery);
    fetched(res, items, meta);
  }),
);

purchasesRouter.get(
  '/summary',
  view,
  validate({ query: rangeSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const q = req.query as unknown as { from: Date; to: Date };
    fetched(res, await svc.summary(tenantOf(req), q.from, q.to));
  }),
);

purchasesRouter.get(
  '/line-infos',
  create,
  validate({ query: lineInfosSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    fetched(res, await svc.lineInfos(tenantOf(req), (req.query as unknown as { ids: string[] }).ids));
  }),
);

purchasesRouter.get(
  '/line-info',
  create,
  validate({ query: lineInfoSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    fetched(res, await svc.lineInfo(tenantOf(req), (req.query as unknown as { productId: string }).productId));
  }),
);

// D77: Confirm & Save a supplier bill — new products, the purchase and the supplier's names in one go.
// D113: putting stock in from a supplier's bill file is a plan module; typing a purchase never locks.
const billImport = needFeature('bill-import');

purchasesRouter.post(
  '/import',
  create,
  billImport,
  requirePermission('products', 'create'),
  watchImport('bill', 'save'),
  validate({ body: billImportSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const { result, replayed } = await importBill(tenantOf(req), await actorOf(req), req.body as BillImportInput, req.ip);
    const msg = `${result.purchaseNumber} saved`;
    if (replayed) sent(res, result, msg);
    else created(res, result, msg);
  }),
);

// D77: a supplier’s file (PDF or DOCX) read into lines and previewed — nothing is saved.
purchasesRouter.post(
  '/import/read',
  create,
  billImport,
  watchImport('bill', 'read'),
  validate({ body: billReadSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const out = await readAndPreview(tenantOf(req), req.body as BillReadInput);
    noteImport(res, out);
    fetched(res, sayNotes(langOf(req), out));
  }),
);

// D78: any bill — a scan, a photo, a PDF or Word — read by Claude for coins; same preview, nothing is saved.
purchasesRouter.post(
  '/import/ai',
  create,
  billImport,
  needFeature('ai'),
  watchImport('bill', 'read-ai'),
  validate({ body: aiReadSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const out = await readWithAi(tenantOf(req), await actorOf(req), req.body as AiReadInput);
    noteImport(res, out);
    fetched(res, sayNotes(langOf(req), out));
  }),
);

// The person's own lock on adding stock with AI: off unless turned on, off again after 15 minutes without use.
purchasesRouter.get(
  '/import/chat/switch',
  create,
  asyncHandler(async (req: Request, res: Response) => {
    fetched(res, await switchOf(tenantOf(req), await actorOf(req)));
  }),
);
// What a short stock-chat message may take, for the Yes before the first one.
purchasesRouter.get(
  '/import/chat/offer',
  create,
  asyncHandler(async (req: Request, res: Response) => {
    fetched(res, await chatOffer(tenantOf(req)));
  }),
);
purchasesRouter.put(
  '/import/chat/switch',
  create,
  billImport,
  needFeature('ai'),
  validate({ body: z.object({ on: z.boolean() }).strict() }),
  asyncHandler(async (req: Request, res: Response) => {
    const on = (req.body as { on: boolean }).on;
    sent(res, await setSwitch(tenantOf(req), await actorOf(req), on, req.ip), on ? 'Adding stock with AI is on for 15 minutes' : 'Adding stock with AI is off');
  }),
);

// Bought stock told to the AI in words — typed or spoken: it asks for what is missing, nothing is saved.
purchasesRouter.post(
  '/import/chat',
  create,
  billImport,
  needFeature('ai'),
  validate({ body: stockChatSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const lang = langOf(req);
    fetched(res, sayNotes(lang, await stockChat(tenantOf(req), await actorOf(req), req.body as StockChatInput, lang)));
  }),
);

// D77: what a supplier bill would do, line by line — nothing is saved.
purchasesRouter.post(
  '/import/preview',
  create,
  billImport,
  validate({ body: billPreviewSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    fetched(res, sayNotes(langOf(req), await previewBill(tenantOf(req), req.body as BillPreviewInput)));
  }),
);

purchasesRouter.post(
  '/',
  create,
  validate({ body: purchaseSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const { result, replayed } = await svc.create(tenantOf(req), await actorOf(req), req.body as PurchaseInput, req.ip);
    const msg = `${result.purchaseNumber} saved`;
    if (replayed) sent(res, result, msg);
    else created(res, result, msg);
  }),
);

purchasesRouter.get(
  '/:id',
  view,
  validate({ params: idParams }),
  asyncHandler(async (req: Request, res: Response) => {
    fetched(res, await svc.get(tenantOf(req), idOf(req)));
  }),
);

purchasesRouter.get(
  '/:id/pdf',
  view,
  validate({ params: idParams }),
  asyncHandler(async (req: Request, res: Response) => {
    const out = await purchasePdf(tenantOf(req), idOf(req));
    sendFile(res, out.pdf, out.name, 'pdf');
  }),
);

// Undo within 24 hours of saving: the person who added it, or anyone who may cancel purchases.
purchasesRouter.post(
  '/:id/undo',
  create,
  validate({ params: idParams }),
  asyncHandler(async (req: Request, res: Response) => {
    const t = tenantOf(req);
    const out = await svc.undo(t, await actorOf(req), idOf(req), can(t.permissions, 'purchases', 'approve'), req.ip);
    sent(res, out, `${out.purchaseNumber} undone`);
  }),
);

purchasesRouter.post(
  '/:id/cancel',
  requirePermission('purchases', 'approve'),
  validate({ params: idParams, body: cancelSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const out = await svc.cancel(tenantOf(req), await actorOf(req), idOf(req), (req.body as { reason: string }).reason, req.ip);
    sent(res, out, `${out.purchaseNumber} cancelled`);
  }),
);

purchasesRouter.get(
  '/:id/photo',
  view,
  validate({ params: idParams }),
  asyncHandler(async (req: Request, res: Response) => {
    fetched(res, await photoOf(tenantOf(req), 'Purchase', idOf(req)));
  }),
);

purchasesRouter.post(
  '/:id/photo',
  create,
  validate({ params: idParams, body: photoSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    sent(res, await attach(tenantOf(req), await actorOf(req), 'Purchase', idOf(req), (req.body as { photo: string }).photo, req.ip), 'Invoice photo attached');
  }),
);

export const returnsRouter = Router();
returnsRouter.use(shopAuth);

returnsRouter.get(
  '/',
  view,
  validate({ query: returnListSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const { items, meta } = await rsvc.list(tenantOf(req), req.query as unknown as ReturnListQuery);
    fetched(res, items, meta);
  }),
);

returnsRouter.get(
  '/candidates',
  create,
  validate({ query: candidatesSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const { items, meta } = await rsvc.candidates(tenantOf(req), req.query as unknown as CandidatesQuery);
    fetched(res, items, meta);
  }),
);

returnsRouter.post(
  '/',
  create,
  validate({ body: returnSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const { result, replayed } = await rsvc.create(tenantOf(req), await actorOf(req), req.body as ReturnInput, req.ip);
    const msg = `${result.returnNumber} saved`;
    if (replayed) sent(res, result, msg);
    else created(res, result, msg);
  }),
);

returnsRouter.get(
  '/:id',
  view,
  validate({ params: idParams }),
  asyncHandler(async (req: Request, res: Response) => {
    fetched(res, await rsvc.get(tenantOf(req), idOf(req)));
  }),
);

returnsRouter.post(
  '/:id/settle',
  requirePermission('purchases', 'edit'),
  validate({ params: idParams, body: settleSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const out = await rsvc.settle(tenantOf(req), await actorOf(req), idOf(req), (req.body as { creditNoteNumber: string }).creditNoteNumber, req.ip);
    sent(res, out, `${out.returnNumber} settled`);
  }),
);
