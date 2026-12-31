import { Router, type Request, type Response } from 'express';
import { asyncHandler } from '../../core/async-handler';
import { sendFile } from '../../core/export';
import { langOf, sayNotes } from '../../core/lang';
import { requirePermission, shopAuth, tenantOf } from '../../core/middleware/tenant';
import { validate } from '../../core/middleware/validate';
import { fetched, sent } from '../../core/response';
import { idParams } from '../../core/zod';
import { actorOf } from '../user/actor';
import { noteImport, watchImport } from '../admin/import-log';
import { importOldSales, listImports, oldSalesImportSchema, oldSalesTemplate, removeImport, type OldSalesImportInput } from './old-sales.service';

// Sales from the old software, for reports only; whoever may change bills brings them in or takes them out.
export const oldSalesRouter = Router();
oldSalesRouter.use(shopAuth);
const may = requirePermission('sales', 'edit');

oldSalesRouter.get('/template', may, asyncHandler(async (_req: Request, res: Response) => { sendFile(res, await oldSalesTemplate(), 'MedBox24-old-sales-template', 'xlsx'); }));

oldSalesRouter.get('/imports', requirePermission('reports', 'view'), asyncHandler(async (req: Request, res: Response) => { fetched(res, await listImports(tenantOf(req))); }));

oldSalesRouter.post(
  '/import',
  may,
  watchImport('old-sales', (b) => ((b as { dryRun?: boolean }).dryRun ? 'check' : 'save')),
  validate({ body: oldSalesImportSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const out = await importOldSales(tenantOf(req), await actorOf(req), req.body as OldSalesImportInput, req.ip);
    noteImport(res, out);
    if (out.saved) sent(res, out, `${String(out.summary.bills)} old bills imported`);
    else fetched(res, sayNotes(langOf(req), out));
  }),
);

oldSalesRouter.delete(
  '/imports/:id',
  may,
  validate({ params: idParams }),
  asyncHandler(async (req: Request, res: Response) => {
    const out = await removeImport(tenantOf(req), await actorOf(req), (req.params as { id: string }).id, req.ip);
    sent(res, out, `Imported old sales removed: ${String(out.rows)} rows`);
  }),
);
