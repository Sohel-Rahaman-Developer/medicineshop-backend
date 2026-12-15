import { Router, type Request, type Response } from 'express';
import { asyncHandler } from '../../core/async-handler';
import { needFeature, requireAnyPermission, requirePermission, shopAuth, tenantOf } from '../../core/middleware/tenant';
import { validate } from '../../core/middleware/validate';
import { created, fetched, sent } from '../../core/response';
import { idParams } from '../../core/zod';
import { actorOf } from '../user/actor';
import * as svc from './customers.service';
import { pointsLink, renewPointsLink } from '../loyalty/points-link';
import { addUdhaarSchema, collectSchema, correctOldSchema, customerListSchema, customerSchema, doctorListSchema, doctorSchema, statementSchema, updateCustomerSchema, type AddUdhaarInput, type CollectInput, type CorrectOldInput, type CustomerInput, type CustomerListQuery, type DoctorInput, type DoctorListQuery, type UpdateCustomerInput } from './customers.validation';

const idOf = (req: Request) => (req.params as { id: string }).id;

// PLAN §7: customers V C E D X; collecting udhaar and the limit need edit (sandbox people.js).
export const customersRouter = Router();
customersRouter.use(shopAuth);
const view = requirePermission('customers', 'view');
const edit = requirePermission('customers', 'edit');

customersRouter.get(
  '/',
  view,
  validate({ query: customerListSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const { items, meta } = await svc.list(tenantOf(req), req.query as unknown as CustomerListQuery);
    fetched(res, items, meta);
  }),
);

customersRouter.get('/summary', view, asyncHandler(async (req: Request, res: Response) => { fetched(res, await svc.summary(tenantOf(req))); }));

customersRouter.post(
  '/',
  requirePermission('customers', 'create'),
  validate({ body: customerSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const c = await svc.create(tenantOf(req), await actorOf(req), req.body as CustomerInput, req.ip);
    created(res, c, `${c.name} added`);
  }),
);

// Udhaar page: an existing or new customer, old khata udhaar and the limit, in one save.
customersRouter.post(
  '/udhaar',
  edit,
  validate({ body: addUdhaarSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const c = await svc.addUdhaar(tenantOf(req), await actorOf(req), req.body as AddUdhaarInput, req.ip);
    sent(res, c, `${c.name}: udhaar saved`);
  }),
);

customersRouter.post(
  '/:id/old-udhaar/correct',
  edit,
  validate({ params: idParams, body: correctOldSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const c = await svc.correctOld(tenantOf(req), await actorOf(req), idOf(req), req.body as CorrectOldInput, req.ip);
    sent(res, c, 'Old udhaar corrected');
  }),
);

customersRouter.get('/:id', view, validate({ params: idParams }), asyncHandler(async (req: Request, res: Response) => { fetched(res, await svc.get(tenantOf(req), idOf(req))); }));

customersRouter.put(
  '/:id',
  edit,
  validate({ params: idParams, body: updateCustomerSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const c = await svc.update(tenantOf(req), await actorOf(req), idOf(req), req.body as UpdateCustomerInput, req.ip);
    sent(res, c, `${c.name} saved`);
  }),
);

// D92: the customer's own points link for the bill's WhatsApp message; a new one kills the old.
customersRouter.get('/:id/points-link', view, validate({ params: idParams }), asyncHandler(async (req: Request, res: Response) => { fetched(res, await pointsLink(tenantOf(req), idOf(req))); }));
customersRouter.post('/:id/points-link', edit, validate({ params: idParams }), asyncHandler(async (req: Request, res: Response) => { sent(res, await renewPointsLink(tenantOf(req), await actorOf(req), idOf(req), req.ip), 'New points link made — the old one no longer opens'); }));

customersRouter.get('/:id/ledger', view, validate({ params: idParams, query: statementSchema }), asyncHandler(async (req: Request, res: Response) => { fetched(res, await svc.ledger(tenantOf(req), idOf(req), req.query)); }));

customersRouter.post(
  '/:id/payments',
  edit,
  validate({ params: idParams, body: collectSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const { result, replayed } = await svc.collect(tenantOf(req), await actorOf(req), idOf(req), req.body as CollectInput, req.ip);
    const msg = `${result.receiptNumber} · ${result.amount / 100} collected`;
    if (replayed) sent(res, result, msg);
    else created(res, result, msg);
  }),
);

export const doctorsRouter = Router();
doctorsRouter.use(shopAuth);

// The counter picks a doctor on an H1 bill, so POS users read the list too.
doctorsRouter.get(
  '/',
  requireAnyPermission(['pos', 'view'], ['customers', 'view']),
  validate({ query: doctorListSchema }),
  asyncHandler(async (req: Request, res: Response) => { const r = await svc.doctors(tenantOf(req), req.query as unknown as DoctorListQuery); fetched(res, r.items, r.meta); }),
);

// D113: keeping a doctors list is a plan module; picking or typing a doctor on a bill never locks.
doctorsRouter.post(
  '/',
  requirePermission('customers', 'create'),
  needFeature('doctors'),
  validate({ body: doctorSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const d = await svc.addDoctor(tenantOf(req), await actorOf(req), req.body as DoctorInput, req.ip);
    created(res, d, `${d.name} added`);
  }),
);

doctorsRouter.put(
  '/:id',
  requirePermission('customers', 'edit'),
  needFeature('doctors'),
  validate({ params: idParams, body: doctorSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const d = await svc.updateDoctor(tenantOf(req), await actorOf(req), (req.params as { id: string }).id, req.body as DoctorInput, req.ip);
    sent(res, d, `${d.name} saved`);
  }),
);
