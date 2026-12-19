import { Router, type Request, type Response } from 'express';
import { asyncHandler } from '../../core/async-handler';
import { requireAuth } from '../../core/middleware/require-auth';
import { requirePermission, shopAuth, tenantOf } from '../../core/middleware/tenant';
import { validate } from '../../core/middleware/validate';
import { created, fetched, sent } from '../../core/response';
import { MembershipModel } from '../memberships/membership.model';
import { RoleModel } from '../roles/role.model';
import { actorOf } from '../user/actor';
import * as field from '../field/field.service';
import { UserModel } from '../user/user.model';
import * as svc from './shops.service';
import { ShopModel } from './shop.model';
import { logoPathOf, removeShopLogo, setShopLogo } from './shop-logo';
import { Types } from 'mongoose';
import { z } from 'zod';
import { env } from '../../config/env';
import { AppError } from '../../core/errors';
import { originShop, otherShopAddress } from '../../core/origins';
import { audit } from '../audit/audit.model';
import * as retention from '../retention/retention';
import { filesInfo, filesZipPlan, sendFilesZip } from '../attachments/files-zip';
import { TermsAcceptanceModel } from './terms-acceptance.model';
import { TERMS_POINTS } from './terms.content';
import { createShopSchema, updateShopSchema, type CreateShopInput, type UpdateShopInput } from './shops.validation';
import { mailNewShop } from './new-shop-mail';
import { logger } from '../../config/logger';

export const shopsRouter = Router();
export const shopRouter = Router();

const ctxOf = (req: Request) => ({ ip: req.ip, userAgent: req.get('user-agent') ?? undefined });

shopsRouter.get('/onboarding', requireAuth, asyncHandler(async (_req: Request, res: Response) => { fetched(res, await svc.onboardingMeta()); }));
// D100: details field staff filled for this email, to fill the onboarding form; the owner still checks and agrees.
shopsRouter.get('/draft', requireAuth, asyncHandler(async (req: Request, res: Response) => {
  const user = await UserModel.findById(req.auth?.userId).select('email').lean();
  fetched(res, user ? await field.draftFor(user.email) : null);
}));

shopsRouter.post(
  '/',
  requireAuth,
  validate({ body: createShopSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    if (await originShop(req.get('origin'))) throw otherShopAddress();
    const input = req.body as CreateShopInput;
    const shop = await svc.createShop(req.auth?.userId ?? '', input, ctxOf(req));
    // The shop is made either way: a mail that cannot be queued is logged, never shown to the owner.
    await mailNewShop(shop.id, input.referralCode).catch((err: unknown) => {
      logger.error({ err, shopId: shop.id }, 'New-shop mail to the admins failed');
    });
    created(res, shop, 'Your shop is ready. The free trial has started.');
  }),
);

shopRouter.use(shopAuth);

// D100: the owner forgot the staff code at signup — it can still be added while the shop has not paid.
shopRouter.get('/staff-code', requirePermission('subscription', 'view'), asyncHandler(async (req: Request, res: Response) => { fetched(res, await field.linkOf(tenantOf(req).shopId)); }));
shopRouter.post('/staff-code', requirePermission('subscription', 'edit'), validate({ body: z.object({ code: z.string().trim().min(1, 'Type the code').max(20) }).strict() }), asyncHandler(async (req: Request, res: Response) => {
  const t = tenantOf(req);
  const actor = await actorOf(req);
  const out = await field.applyLater(t.shopId, (req.body as { code: string }).code, actor.name, 'owner');
  await audit({ shopId: t.shopId, userId: actor.id, userName: actor.name, action: 'update', module: 'subscription', entityId: String(t.shopId), entityName: out.code, text: `${actor.name} added the sign-up code ${out.code}${out.trialGiven ? ' — the free trial now runs longer' : ''}`, ip: req.ip });
  sent(res, out, out.trialGiven ? `Code ${out.code} added — your free trial is longer now` : `Code ${out.code} added`);
}));

shopRouter.get(
  '/context',
  asyncHandler(async (req: Request, res: Response) => {
    const t = tenantOf(req);
    const [role, m, inGroup] = await Promise.all([
      RoleModel.findOne({ shopId: t.shopId, _id: t.roleId }).select('name').lean(),
      MembershipModel.findOne({ shopId: t.shopId, _id: t.membershipId }).select('designation').lean(),
      svc.inGroup(t.shopId),
    ]);
    fetched(res, { ...svc.context(t, role?.name ?? '', m?.designation ?? ''), logo: await logoPathOf(t.shopId), inGroup });
  }),
);

const ownerOnly = (req: Request) => {
  const t = tenantOf(req);
  if (!t.isOwner) throw AppError.forbidden('Only the shop owner downloads all the photos');
  return t;
};
shopRouter.get('/files', asyncHandler(async (req: Request, res: Response) => { const { files, bytes, products, papers } = await filesInfo(ownerOnly(req).shopId); fetched(res, { files, bytes, products, papers }); }));
/** Every stored photo of this shop as one ZIP — the owner's own copy (D69). */
shopRouter.get(
  '/files.zip',
  asyncHandler(async (req: Request, res: Response) => {
    const t = ownerOnly(req);
    const plan = await filesZipPlan(t.shopId);
    const actor = await actorOf(req);
    await audit({ shopId: t.shopId, userId: actor.id, userName: actor.name, action: 'share_initiated', module: 'settings', entityId: String(t.shopId), entityName: 'Photos ZIP', text: `${actor.name} downloaded all photos (${String(plan.files)} files)`, ip: req.ip });
    await sendFilesZip(res, t.shopId, plan);
  }),
);

shopRouter.get('/data', requirePermission('subscription', 'view'), asyncHandler(async (req: Request, res: Response) => { fetched(res, await retention.plan(tenantOf(req).shopId)); }));

shopRouter.get(
  '/terms',
  asyncHandler(async (req: Request, res: Response) => {
    const t = tenantOf(req);
    const last = await TermsAcceptanceModel.findOne({ shopId: t.shopId }).sort({ at: -1 }).lean();
    fetched(res, { version: env.TERMS_VERSION, accepted: last?.version === env.TERMS_VERSION, acceptedVersion: last?.version ?? null, acceptedAt: last?.at ?? null, acceptedBy: last?.userName ?? null, points: TERMS_POINTS, canAccept: t.isOwner });
  }),
);

shopRouter.post(
  '/terms/accept',
  validate({ body: z.object({ version: z.string().max(20) }).strict() }),
  asyncHandler(async (req: Request, res: Response) => {
    const t = tenantOf(req);
    if (!t.isOwner) throw AppError.forbidden('Only the shop owner agrees to the Terms');
    if ((req.body as { version: string }).version !== env.TERMS_VERSION) throw AppError.conflict('The Terms changed again — reload and read the latest');
    const actor = await actorOf(req);
    await TermsAcceptanceModel.create({ shopId: t.shopId, version: env.TERMS_VERSION, userId: new Types.ObjectId(actor.id), userName: actor.name, ip: req.ip, userAgent: req.get('user-agent') });
    await audit({ shopId: t.shopId, userId: actor.id, userName: actor.name, action: 'update', module: 'settings', entityId: String(t.shopId), entityName: 'Terms', text: `${actor.name} agreed to the Terms (${env.TERMS_VERSION})`, ip: req.ip });
    sent(res, { version: env.TERMS_VERSION, accepted: true }, 'Thank you — Terms accepted');
  }),
);

shopRouter.get(
  '/',
  requirePermission('settings', 'view'),
  asyncHandler(async (req: Request, res: Response) => {
    fetched(res, await svc.getProfile(tenantOf(req).shopId));
  }),
);

// D93: the shop's own logo on its bills, loyalty pages and (paid plan) app header.
shopRouter.put(
  '/logo',
  requirePermission('settings', 'edit'),
  validate({ body: z.object({ image: z.string().max(900_000) }).strict() }),
  asyncHandler(async (req: Request, res: Response) => {
    sent(res, await setShopLogo(tenantOf(req), await actorOf(req), (req.body as { image: string }).image, req.ip), 'Logo saved');
  }),
);
shopRouter.delete('/logo', requirePermission('settings', 'edit'), asyncHandler(async (req: Request, res: Response) => { sent(res, await removeShopLogo(tenantOf(req), await actorOf(req), req.ip), 'Logo removed'); }));

// D105: the counter's prescription photo button, on or off.
shopRouter.put(
  '/rx-photo',
  requirePermission('settings', 'edit'),
  validate({ body: z.object({ on: z.boolean() }).strict() }),
  asyncHandler(async (req: Request, res: Response) => {
    const t = tenantOf(req);
    const actor = await actorOf(req);
    const on = (req.body as { on: boolean }).on;
    await ShopModel.updateOne({ _id: t.shopId }, { $set: { 'settings.billing.rxPhoto': on } });
    await audit({ shopId: t.shopId, userId: actor.id, userName: actor.name, action: 'update', module: 'settings', entityName: 'Prescription photo', text: on ? `${actor.name} turned on the prescription photo at the counter` : `${actor.name} turned off the prescription photo at the counter`, ip: req.ip });
    sent(res, { on }, on ? 'Prescription photo is on at the counter' : 'Prescription photo is off');
  }),
);

// Wholesale: the buyer's drug licence on shop and clinic customers and their bills.
shopRouter.put(
  '/buyer-dl',
  requirePermission('settings', 'edit'),
  validate({ body: z.object({ on: z.boolean() }).strict() }),
  asyncHandler(async (req: Request, res: Response) => {
    const t = tenantOf(req);
    const actor = await actorOf(req);
    const on = (req.body as { on: boolean }).on;
    await ShopModel.updateOne({ _id: t.shopId }, { $set: { 'settings.billing.buyerDl': on } });
    await audit({ shopId: t.shopId, userId: actor.id, userName: actor.name, action: 'update', module: 'settings', entityName: "Buyer's drug licence", text: on ? `${actor.name} turned on the buyer's drug licence on bills` : `${actor.name} turned off the buyer's drug licence on bills`, ip: req.ip });
    sent(res, { on }, on ? "Buyer's drug licence is on" : "Buyer's drug licence is off");
  }),
);

// D107: up to 7 days for the counter to add the doctor after a bill.
shopRouter.put(
  '/rx-edit-hours',
  requirePermission('settings', 'edit'),
  validate({ body: z.object({ hours: z.number('Choose how long').int('Choose how long').min(1, 'At least 1 hour').max(168, 'At most 7 days') }).strict() }),
  asyncHandler(async (req: Request, res: Response) => {
    const t = tenantOf(req);
    const actor = await actorOf(req);
    const hours = (req.body as { hours: number }).hours;
    await ShopModel.updateOne({ _id: t.shopId }, { $set: { 'settings.billing.rxEditHours': hours } });
    await audit({ shopId: t.shopId, userId: actor.id, userName: actor.name, action: 'update', module: 'settings', entityName: 'Doctor after the bill', text: `${actor.name} gave the counter ${String(hours)} hours to add the doctor after a bill`, ip: req.ip });
    sent(res, { hours }, 'Time to add the doctor saved');
  }),
);

shopRouter.patch(
  '/',
  requirePermission('settings', 'edit'),
  validate({ body: updateShopSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const profile = await svc.updateProfile(tenantOf(req), await actorOf(req), req.body as UpdateShopInput, ctxOf(req));
    sent(res, profile, 'Shop profile saved');
  }),
);
