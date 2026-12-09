import type { RequestHandler } from 'express';
import { Types } from 'mongoose';
import { AppError } from '../errors';
import { originShop, otherShopAddress } from '../origins';
import { checkSession, claimsOf } from './require-auth';
import { MembershipModel, type Membership } from '../../modules/memberships/membership.model';
import { effective, type Action, type Module, type Permissions, type Scopes, can } from '../../modules/rbac/permissions';
import { RoleModel, type Role } from '../../modules/roles/role.model';
import { ShopModel } from '../../modules/shops/shop.model';
import { SubscriptionModel, graceEndOf, isReadOnly, planAt, statusAt, type SubscriptionStatus } from '../../modules/subscription/subscription.model';
import { env } from '../../config/env';
import { platform } from '../../modules/admin/platform';
import { MODULE_NAMES, type Feature, type PlanModule } from '../../modules/subscription/features';
import { featuresOf, packageOfPlan } from '../../modules/subscription/plan-access';
import { touch } from '../../modules/activity/activity.service';
import { areaOf } from '../../modules/activity/areas';

export interface TenantContext {
  shopId: Types.ObjectId;
  shopName: string;
  membershipId: Types.ObjectId;
  roleId: Types.ObjectId;
  roleKey?: string;
  isOwner: boolean;
  permissions: Permissions;
  scopes: Scopes;
  subscription: { status: SubscriptionStatus; endDate: Date; maxUsers: number; planCode: string };
  /** D87: the modules the shop's plan opens. */
  features: Feature[];
  /** The marketing demo shop: no payments, no invitations. */
  demo: boolean;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      tenant?: TenantContext;
    }
  }
}

const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);
const READ_ONLY_WRITES = new Set(['/subscription', '/callbacks']);

/** One person's view of one shop: active membership, role, grants and the plan. Background jobs use it too (B6). */
export async function contextFor(shopId: Types.ObjectId, userId: Types.ObjectId) {
  // All four reads go out together; the membership brings its role along in the same query.
  const [[found], shop, sub] = await Promise.all([
    MembershipModel.aggregate<Membership & { _id: Types.ObjectId; role: (Role & { _id: Types.ObjectId })[] }>([
      { $match: { shopId, userId, status: 'active' } },
      { $limit: 1 },
      { $lookup: { from: RoleModel.collection.name, localField: 'roleId', foreignField: '_id', as: 'role', pipeline: [{ $match: { shopId } }] } },
    ]),
    ShopModel.findById(shopId).select('name status ownerUserId demo').lean(),
    SubscriptionModel.findOne({ shopId }).lean(),
    platform(),
  ]);
  // Same answer for "no such shop" and "not your shop": nothing about other tenants leaks.
  if (!found) throw AppError.forbidden('You do not have access to this shop');
  const { role: [role], ...membership } = found;
  if (!shop || !role || !sub) throw AppError.forbidden('You do not have access to this shop');
  if (shop.status !== 'active') throw AppError.forbidden('This shop is not active. Please contact MedBox24 support.');
  // The date moves the plan along (trial → grace → expired); the nightly job does the same for shops nobody opens.
  const now = new Date();
  const status = statusAt(sub, now);
  const plan = planAt(sub, now);
  const [features, pack] = await Promise.all([featuresOf(sub, now), packageOfPlan(plan.planCode, now.getTime())]);
  if (status !== sub.status) await SubscriptionModel.updateOne({ shopId, _id: sub._id, status: sub.status }, { $set: { status, graceEndDate: graceEndOf(sub.endDate) } });
  // D113: the plan paid for next (Pro → Basic) takes over on its day; the nightly job opens every shop, so none waits.
  if (plan.rolled && sub.next) await SubscriptionModel.updateOne({ shopId, _id: sub._id, 'next.from': sub.next.from }, { $set: { planCode: plan.planCode, maxUsers: plan.maxUsers, kept: plan.kept }, $unset: { next: 1 } });
  const ctx: TenantContext = {
    shopId,
    shopName: shop.name,
    membershipId: membership._id,
    roleId: role._id,
    roleKey: role.systemKey ?? undefined,
    isOwner: role.systemKey === 'owner' && shop.ownerUserId.equals(userId),
    permissions: effective(role.permissions, membership.grants as Permissions, membership.denies as Permissions),
    scopes: role.scopes,
    subscription: { status, endDate: sub.endDate, maxUsers: pack ? Math.max(plan.maxUsers, pack.maxUsers) : plan.maxUsers, planCode: plan.planCode },
    features,
    demo: shop.demo === true,
  };
  return { ctx, membership };
}

// requireAuth and the shop in one step: the session and the shop are read together. The shop comes from X-Shop-Id
// and is trusted only with an active membership (PLAN §5); a dead session answers 401 whatever the shop says.
export const shopAuth: RequestHandler = (req, _res, next) => {
  void (async () => {
    const claims = claimsOf(req);
    const header = req.get('x-shop-id') ?? '';
    const shopId = Types.ObjectId.isValid(header) ? new Types.ObjectId(header) : null;
    const userId = new Types.ObjectId(claims.sub);
    const bound = await originShop(req.get('origin'));
    if (bound && bound !== header) throw otherShopAddress();
    const [session, shop] = await Promise.allSettled([checkSession(claims), shopId ? contextFor(shopId, userId) : Promise.reject(AppError.badRequest('Choose a shop first'))]);
    if (session.status === 'rejected') throw session.reason;
    if (shop.status === 'rejected') throw shop.reason;
    req.auth = { userId: claims.sub, sessionId: claims.sid };
    const { ctx, membership } = shop.value;
    // Paying for a plan and asking for a call are the writes a read-only shop must still make.
    if (isReadOnly(ctx.subscription.status) && !SAFE.has(req.method) && !READ_ONLY_WRITES.has(req.baseUrl.slice(env.API_PREFIX.length))) {
      throw AppError.subscriptionRequired('Your plan has ended, so the shop is read-only. Choose a plan to continue.');
    }
    req.tenant = ctx;

    touch(ctx.shopId, membership, areaOf(`${req.baseUrl}${req.path}`.slice(env.API_PREFIX.length)));
  })().then(() => {
    next();
  }, next);
};

export const requirePermission =
  (module: Module, action: Action): RequestHandler =>
  (req, _res, next) => {
    if (!req.tenant) return next(AppError.internal());
    if (!can(req.tenant.permissions, module, action)) return next(AppError.forbidden());
    next();
  };

export const requireAnyPermission =
  (...needs: [Module, Action][]): RequestHandler =>
  (req, _res, next) => {
    if (!req.tenant) return next(AppError.internal());
    const t = req.tenant;
    next(needs.some(([m, a]) => can(t.permissions, m, a)) ? undefined : AppError.forbidden());
  };

/** D87: a module the shop's plan does not open answers PLAN_UPGRADE (a report checks its own, D113). */
export const needFeature =
  (feature: PlanModule): RequestHandler =>
  (req, _res, next) => {
    if (!req.tenant) return next(AppError.internal());
    if (!req.tenant.features.includes(feature)) return next(AppError.upgrade(feature, MODULE_NAMES[feature]));
    next();
  };

/** Paying, buying coins and inviting people are off in the demo shop. */
export const notInDemo: RequestHandler = (req, _res, next) => {
  if (req.tenant?.demo) return next(AppError.forbidden('This is the MedBox24 demo shop — payments and invitations are off here.'));
  next();
};

export function tenantOf(req: Express.Request): TenantContext {
  if (!req.tenant) throw AppError.internal('Tenant middleware did not run');
  return req.tenant;
}
