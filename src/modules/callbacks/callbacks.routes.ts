import { Router, type Request, type Response } from 'express';
import { asyncHandler } from '../../core/async-handler';
import { shopAuth, tenantOf } from '../../core/middleware/tenant';
import { validate } from '../../core/middleware/validate';
import { created, fetched, sent } from '../../core/response';
import { idParams } from '../../core/zod';
import { actorOf } from '../user/actor';
import * as svc from './callbacks.service';

/** Help line: every member of a shop can ask MedBox24 to call back. */
export const callbacksRouter = Router();
callbacksRouter.use(shopAuth);

callbacksRouter.get('/', asyncHandler(async (req: Request, res: Response) => { fetched(res, await svc.forShop(tenantOf(req), req.auth?.userId ?? '')); }));
callbacksRouter.post('/', validate({ body: svc.askSchema }), asyncHandler(async (req: Request, res: Response) => { created(res, await svc.ask(tenantOf(req), await actorOf(req), req.body as svc.AskInput), 'Asked — MedBox24 will call you at one of the two times'); }));
callbacksRouter.post('/:id/cancel', validate({ params: idParams }), asyncHandler(async (req: Request, res: Response) => { await svc.cancel(tenantOf(req), (req.params as { id: string }).id); sent(res, null, 'Call request cancelled'); }));
