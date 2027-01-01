import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { LANGS, type Lang } from '../../core/lang';
import { asyncHandler } from '../../core/async-handler';
import { validate } from '../../core/middleware/validate';
import { fetched, sent } from '../../core/response';
import { LIMIT, idParams, objectId } from '../../core/zod';
import { ADMIN_ROLES } from './admin.model';
import { shopActivity } from '../activity/activity.service';
import { STAGES } from '../activity/work.service';
import { adminOf, clearPin, lockNow, meOf, requestCode, requireAdmin, requireAdminRole, setPin, signOut, unlock, verifyCode, verifyTotp } from './admin-auth';
import { adminCodeLimiters, otpVerifyLimiter } from '../../core/middleware/rate-limit';
import { AdminAuditModel } from './admin.model';
import { Types } from 'mongoose';
import * as svc from './admin.service';
import { platform } from './platform';
import * as support from './support';
import { importLogs, removeImportLogs } from './import-log';
import * as wishes from './greetings';
import { sendFilesZip } from '../attachments/files-zip';
import { shopAuth, tenantOf } from '../../core/middleware/tenant';
import { actorOf } from '../user/actor';
import { istDay } from '../../core/zod';
import { CHANGELOG } from '../release/changelog';
import { release } from '../release/release';
import * as ai from '../ai/ai-admin';
import * as gw from './gateway-admin';
import { perfOverview } from '../perf/perf';
import { aiBill, aiMoney } from '../ai/ledger';
import * as credit from '../ai/credits';
import { AI_MODEL_IDS, AI_PROVIDERS, type AiProvider } from '../ai/ai.model';
import { GATEWAY_ACTIVE, GATEWAY_SETS, MAX_CHARGE_BPS, gateway, type BillingInput, type GatewayActive, type GatewaySet, type KeysInput } from '../subscription/gateway';
import { STATES } from '../../utils/india';
import { aiSettingsSchema, chatSettingsSchema, pricesSchema, type AiSettingsInput, type ChatSettingsInput, type PricesInput } from '../ai/ai-settings';
import * as chat from '../ask/ask-admin';
import * as callbacks from '../callbacks/callbacks.service';
import * as categories from '../categories/categories.service';
import * as field from '../field/field.service';
import { ASK_ROUTES } from '../ask/ask.model';
import { referralSettingsSchema, type ReferralSettings } from '../referral/referral.service';
import * as brand from '../branding/branding.service';
import { blogAdminRouter } from '../blog/blog.routes';
import * as demo from '../demo/demo.service';
import { FEATURES, TIERS } from '../subscription/features';
import { allPlans, packageList } from '../subscription/subscription.service';
import * as dom from '../owndomain/own-domain.service';
import * as web from '../webaddress/web-address.service';
import * as webPay from '../webaddress/web-address-pay';
import { ADDRESS_PERIODS, type AddressPeriod } from '../webaddress/web-address.model';
import { FREE_FOR_LIFE, freeForLifeLeft } from '../webaddress/free-for-life';
import { prices as webPrices } from '../webaddress/web-address.service';

const email = z.email('Enter a valid email').max(160);
/** SECURITY §6 (B9): an admin action without a reason is refused. */
const reason = z.string().trim().min(5, 'Say why (5 letters at least)').max(300);
const listQuery = z.object({ q: z.string().trim().max(80).optional(), status: z.enum(['trial', 'active', 'grace', 'expired', 'cancelled', 'suspended']).optional(), sort: z.enum(['new', 'active']).optional(), seen: z.enum(['today', 'idle7', 'idle30']).optional(), use: z.enum(STAGES).optional(), cursor: z.string().max(400).optional(), limit: LIMIT }).strict();
/** An admin tab opened before 1.76.0 sends no `limit` and gets as many rows as it did. */
const pageQuery = (most: number) => z.object({ cursor: z.string().max(400).optional(), limit: z.coerce.number().int().min(1).max(most).default(most) }).strict();
const payQuery = z.object({ status: z.enum(['paid', 'failed']).optional(), cursor: z.string().max(400).optional(), limit: LIMIT }).strict();
// D113: the package carries what it opens and its users; each plan its price before GST (whole rupees) and its days.
const packageSchema = z.object({ tier: z.enum(TIERS), name: z.string().trim().min(2).max(20), maxUsers: z.number().int().min(1).max(200), features: z.array(z.enum(FEATURES)).max(FEATURES.length).refine((f) => new Set(f).size === f.length, 'Each feature once') }).strict();
const planSchema = z.object({ code: z.string().regex(/^[a-z][a-z0-9-]{1,19}$/), name: z.string().trim().min(2).max(40), tier: z.enum(TIERS), basePrice: z.number().int().min(100).max(8_400_000).refine((n) => n % 100 === 0, 'Whole rupees before GST'), durationDays: z.number().int().min(1).max(1100), isActive: z.boolean() }).strict();
const packagesBody = z.object({ packages: z.array(packageSchema).length(TIERS.length).refine((l) => new Set(l.map((p) => p.tier)).size === l.length, 'Basic and Pro once each'), plans: z.array(planSchema).min(1).max(8).refine((l) => new Set(l.map((p) => p.code)).size === l.length, 'Each plan code once'), reason }).strict();
// v1.73.0: the admin's own thank-you, in the owner's language; plain text only.
const thankBody = z.object({ lang: z.enum(LANGS), subject: z.string().trim().min(3, 'Write a subject').max(120), message: z.string().trim().min(10, 'Write the message').max(2000) }).strict();
const settingsSchema = z
  .object({
    trialDays: z.number().int().min(1).max(90),
    trialMaxUsers: z.number().int().min(1).max(50),
    staffTrialDays: z.number().int().min(1).max(180).default(90),
    graceDays: z.number().int().min(0).max(30),
    supportEmail: z.union([z.literal(''), z.email()]),
    supportPhone: z.string().trim().max(20),
    // 10 digits are an Indian number; otherwise the country code comes first. Stored as digits for wa.me.
    whatsapp: z
      .string()
      .trim()
      .max(24)
      .default('')
      .transform((v, ctx) => {
        const d = v.replace(/\D/g, '');
        const n = d.length === 10 ? `91${d}` : d;
        if (n && (n.length < 11 || n.length > 15)) ctx.addIssue({ code: 'custom', message: 'Use a WhatsApp number with its country code, like +91 98300 12345' });
        return n;
      }),
    mailCopy: z.union([z.literal(''), z.email()]).default('').transform((v) => v.toLowerCase()),
    legalName: z.string().trim().max(120).default(''),
    address: z.string().trim().max(300).default(''),
    grievanceOfficer: z.string().trim().max(80).default(''),
    maintenance: z.object({ on: z.boolean(), message: z.string().trim().max(200) }).strict(),
  })
  .strict();

// PLAN §21.1 / SECURITY §3: the platform console. Roles — super: everything; support: shops; accounts: money; viewer: read.
export const adminRouter = Router();

adminRouter.post('/auth/code', adminCodeLimiters.byIp, adminCodeLimiters.byEmail, validate({ body: z.object({ email }).strict() }), asyncHandler(async (req: Request, res: Response) => {
  const r = await requestCode((req.body as { email: string }).email, req.ip);
  res.locals.mailDown = r.mailDown;
  sent(res, r, 'If this address is on the platform team, a code is on its way');
}));
adminRouter.post('/auth/verify', adminCodeLimiters.check, validate({ body: z.object({ email, otp: z.string().regex(/^\d{4,8}$/) }).strict() }), asyncHandler(async (req: Request, res: Response) => { const b = req.body as { email: string; otp: string }; fetched(res, await verifyCode(req, res, b.email, b.otp)); }));
adminRouter.post('/auth/totp', validate({ body: z.object({ code: z.string().regex(/^\d{6}$/, 'Six digits from your authenticator') }).strict() }), asyncHandler(async (req: Request, res: Response) => { sent(res, await verifyTotp(req, res, (req.body as { code: string }).code), 'Signed in'); }));
adminRouter.post('/auth/logout', asyncHandler(async (req: Request, res: Response) => { await signOut(req, res); sent(res, { ok: true }, 'Signed out'); }));

adminRouter.post('/auth/lock', asyncHandler(async (req: Request, res: Response) => { await lockNow(req); sent(res, { locked: true }, 'Locked'); }));
adminRouter.post('/auth/unlock', otpVerifyLimiter, validate({ body: z.object({ pin: z.string().regex(/^\d{4,6}$/).optional(), code: z.string().regex(/^\d{6}$/).optional() }).strict().refine((b) => Boolean(b.pin) !== Boolean(b.code), 'Send a PIN or an authenticator code') }), asyncHandler(async (req: Request, res: Response) => { sent(res, await unlock(req, res, req.body as { pin?: string; code?: string }), 'Unlocked'); }));

adminRouter.use(requireAdmin);
const shopsRole = requireAdminRole('super', 'support');
const moneyRole = requireAdminRole('super', 'accounts');
const superOnly = requireAdminRole('super');
adminRouter.use('/blog', blogAdminRouter);

adminRouter.get('/me', asyncHandler(async (req: Request, res: Response) => { fetched(res, await meOf(adminOf(req).id)); }));
adminRouter.put('/me/pin', otpVerifyLimiter, validate({ body: z.object({ pin: z.string().regex(/^\d{4,6}$/, 'PIN is 4 to 6 digits'), code: z.string().regex(/^\d{6}$/, 'Six digits from your authenticator') }).strict() }), asyncHandler(async (req: Request, res: Response) => {
  const a = adminOf(req);
  const b = req.body as { pin: string; code: string };
  await setPin(a.id, b.pin, b.code);
  await AdminAuditModel.create({ adminUserId: new Types.ObjectId(a.id), adminName: a.name, action: 'pin_set', reason: 'own quick-unlock PIN', text: 'set a quick-unlock PIN', ip: req.ip });
  sent(res, await meOf(a.id), 'PIN saved');
}));
adminRouter.delete('/me/pin', asyncHandler(async (req: Request, res: Response) => {
  const a = adminOf(req);
  await clearPin(a.id);
  await AdminAuditModel.create({ adminUserId: new Types.ObjectId(a.id), adminName: a.name, action: 'pin_cleared', reason: 'own quick-unlock PIN', text: 'removed the quick-unlock PIN', ip: req.ip });
  sent(res, await meOf(a.id), 'PIN removed');
}));
adminRouter.get('/overview', asyncHandler(async (_req: Request, res: Response) => { fetched(res, await svc.overview()); }));
adminRouter.get('/shops', validate({ query: listQuery }), asyncHandler(async (req: Request, res: Response) => { const r = await svc.shops(req.query as unknown as Parameters<typeof svc.shops>[0]); fetched(res, r.items, r.meta); }));
adminRouter.get('/shops/:id', validate({ params: idParams }), asyncHandler(async (req: Request, res: Response) => { fetched(res, await svc.shop((req.params as { id: string }).id)); }));
// IP only for the roles that act on shops; everyone else sees times, devices and areas.
adminRouter.get('/shops/:id/activity', validate({ params: idParams }), asyncHandler(async (req: Request, res: Response) => { const role = adminOf(req).role; fetched(res, await shopActivity((req.params as { id: string }).id, role === 'super' || role === 'support')); }));
adminRouter.post('/shops/:id/status', shopsRole, validate({ params: idParams, body: z.object({ status: z.enum(['active', 'suspended']), reason }).strict() }), asyncHandler(async (req: Request, res: Response) => { const b = req.body as { status: 'active' | 'suspended'; reason: string }; await svc.setStatus(adminOf(req), (req.params as { id: string }).id, b.status, b.reason, req.ip); sent(res, await svc.shop((req.params as { id: string }).id), b.status === 'suspended' ? 'Shop suspended' : 'Shop turned back on'); }));
adminRouter.post('/shops/:id/reward', shopsRole, validate({ params: idParams, body: z.object({ reason }).strict() }), asyncHandler(async (req: Request, res: Response) => { await svc.reward(adminOf(req), (req.params as { id: string }).id, (req.body as { reason: string }).reason, req.ip); sent(res, await svc.shop((req.params as { id: string }).id), `${String(svc.REWARD_MONTHS)} months added — the owner is thanked in the app`); }));
adminRouter.post('/shops/:id/extend', shopsRole, validate({ params: idParams, body: z.object({ days: z.number().int().min(1).max(60), reason, thank: thankBody.optional() }).strict() }), asyncHandler(async (req: Request, res: Response) => { const b = req.body as { days: number; reason: string; thank?: svc.ThankYou }; await svc.extend(adminOf(req), (req.params as { id: string }).id, b.days, b.reason, req.ip, new Date(), b.thank); sent(res, await svc.shop((req.params as { id: string }).id), `${String(b.days)} days added`); }));

adminRouter.get('/payments', moneyRole, validate({ query: payQuery }), asyncHandler(async (req: Request, res: Response) => { const r = await svc.payments(req.query as unknown as { status?: string; cursor?: string; limit: number }); fetched(res, r.items, r.meta); }));
adminRouter.post('/payments/:id/refund', moneyRole, validate({ params: idParams, body: z.object({ amount: z.number().int().min(100).max(10_000_000), removeDays: z.boolean(), reason }).strict() }), asyncHandler(async (req: Request, res: Response) => { sent(res, await svc.refundPayment(adminOf(req), (req.params as { id: string }).id, req.body as { amount: number; removeDays: boolean; reason: string }, req.ip), 'Refund sent'); }));
adminRouter.post('/shops/:id/autopay/stop', moneyRole, validate({ params: idParams, body: z.object({ reason }).strict() }), asyncHandler(async (req: Request, res: Response) => { await svc.stopShopAutopay(adminOf(req), (req.params as { id: string }).id, (req.body as { reason: string }).reason, req.ip); sent(res, await svc.shop((req.params as { id: string }).id), 'Autopay stopped'); }));
adminRouter.post('/payments/manual', moneyRole, validate({ body: z.object({ shopId: objectId, planCode: z.string().min(2).max(20), reference: z.string().trim().min(3).max(80), reason }).strict() }), asyncHandler(async (req: Request, res: Response) => { sent(res, await svc.manualPayment(adminOf(req), req.body as { shopId: string; planCode: string; reference: string; reason: string }, req.ip), 'Payment recorded'); }));

adminRouter.get('/plans', asyncHandler(async (_req: Request, res: Response) => { fetched(res, await allPlans()); }));
adminRouter.get('/packages', asyncHandler(async (_req: Request, res: Response) => { fetched(res, await packageList()); }));
adminRouter.put('/packages', superOnly, validate({ body: packagesBody }), asyncHandler(async (req: Request, res: Response) => { const b = req.body as z.infer<typeof packagesBody>; sent(res, await svc.setPackages(adminOf(req), b.packages, b.plans, b.reason, req.ip), 'Packages and prices saved'); }));
adminRouter.get('/settings', asyncHandler(async (_req: Request, res: Response) => { fetched(res, await svc.settings()); }));
adminRouter.put('/settings', superOnly, validate({ body: z.object({ settings: settingsSchema, reason }).strict() }), asyncHandler(async (req: Request, res: Response) => { const b = req.body as { settings: z.infer<typeof settingsSchema>; reason: string }; sent(res, await svc.saveSettings(adminOf(req), b.settings, b.reason, req.ip), 'Platform settings saved'); }));

// D78: AI bill reading — settings and the key are super's; coins by hand are accounts'; usage is for every role.
const readsQuery = z.object({ shopId: objectId.optional(), status: z.enum(['running', 'done', 'failed']).optional(), cursor: z.string().max(400).optional(), limit: LIMIT }).strict();
adminRouter.get('/ai', asyncHandler(async (_req: Request, res: Response) => { fetched(res, await ai.aiOverview()); }));
adminRouter.get('/ai/reads', validate({ query: readsQuery }), asyncHandler(async (req: Request, res: Response) => { const r = await ai.aiReads(req.query as unknown as { shopId?: string; status?: string; cursor?: string; limit: number }); fetched(res, r.items, r.meta); }));
adminRouter.get('/ai/orders', moneyRole, validate({ query: z.object({ cursor: z.string().max(400).optional(), limit: LIMIT }).strict() }), asyncHandler(async (req: Request, res: Response) => { const r = await ai.coinOrders(req.query as unknown as { cursor?: string; limit: number }); fetched(res, r.items, r.meta); }));
adminRouter.put('/ai/settings', superOnly, validate({ body: z.object({ settings: aiSettingsSchema, reason }).strict() }), asyncHandler(async (req: Request, res: Response) => { const b = req.body as { settings: AiSettingsInput; reason: string }; sent(res, await ai.updateAiSettings(adminOf(req), b.settings, b.reason, req.ip), 'AI settings saved'); }));
// The status card: one tap on or off; a model or coins only when that is the fix it offers.
const switchBody = z.object({ feature: z.enum(['read', 'chat']), on: z.boolean(), model: z.enum(AI_MODEL_IDS).optional(), coins: z.number().int().min(1).max(100).optional(), reason }).strict().refine((b) => b.feature === 'read' || (b.coins ?? 1) <= 20, { error: 'A chat question costs 20 tokens at most', path: ['coins'] });
adminRouter.post('/ai/switch', superOnly, validate({ body: switchBody }), asyncHandler(async (req: Request, res: Response) => { const b = req.body as z.infer<typeof switchBody>; sent(res, await ai.switchAi(adminOf(req), b, b.reason, req.ip), b.on ? 'Turned on' : 'Turned off'); }));
adminRouter.post('/ai/power', superOnly, validate({ body: z.object({ on: z.boolean(), reason }).strict() }), asyncHandler(async (req: Request, res: Response) => { const b = req.body as { on: boolean; reason: string }; sent(res, await ai.powerAi(adminOf(req), b.on, b.reason, req.ip), b.on ? 'Turned on' : 'Turned off'); }));
adminRouter.put('/ai/key', superOnly, validate({ body: z.object({ apiKey: z.string().trim().regex(/^sk-ant-[A-Za-z0-9_-]{20,200}$/, 'An Anthropic API key starts with sk-ant-'), reason }).strict() }), asyncHandler(async (req: Request, res: Response) => { const b = req.body as { apiKey: string; reason: string }; sent(res, await ai.updateApiKey(adminOf(req), b.apiKey, b.reason, req.ip), 'API key saved'); }));
adminRouter.delete('/ai/key', superOnly, validate({ body: z.object({ reason }).strict() }), asyncHandler(async (req: Request, res: Response) => { sent(res, await ai.updateApiKey(adminOf(req), null, (req.body as { reason: string }).reason, req.ip), 'API key removed — AI reading is off'); }));
adminRouter.post('/ai/key/test', superOnly, asyncHandler(async (_req: Request, res: Response) => { const r = await ai.testApiKey(); sent(res, r, r.message); }));
// D96: the Gemini key — Google's older keys start with AIza, its auth keys (from 2026) with AQ.
adminRouter.put('/ai/gemini-key', superOnly, validate({ body: z.object({ apiKey: z.string().trim().regex(/^(AIza[A-Za-z0-9_-]{30,80}|AQ\.[A-Za-z0-9_-]{20,200})$/, 'A Gemini API key starts with AIza or AQ.'), paid: z.boolean(), reason }).strict() }), asyncHandler(async (req: Request, res: Response) => { const b = req.body as { apiKey: string; paid: boolean; reason: string }; sent(res, await ai.updateApiKey(adminOf(req), b.apiKey, b.reason, req.ip, 'google', b.paid), 'Gemini key saved'); }));
adminRouter.delete('/ai/gemini-key', superOnly, validate({ body: z.object({ reason }).strict() }), asyncHandler(async (req: Request, res: Response) => { sent(res, await ai.updateApiKey(adminOf(req), null, (req.body as { reason: string }).reason, req.ip, 'google'), 'Gemini key removed'); }));
adminRouter.put('/ai/gemini-key/billing', superOnly, validate({ body: z.object({ paid: z.boolean(), reason }).strict() }), asyncHandler(async (req: Request, res: Response) => { const b = req.body as { paid: boolean; reason: string }; sent(res, await ai.updateGeminiBilling(adminOf(req), b.paid, b.reason, req.ip), b.paid ? 'Billing on' : 'Billing off'); }));
adminRouter.post('/ai/gemini-key/test', superOnly, asyncHandler(async (_req: Request, res: Response) => { const r = await ai.testApiKey('google'); sent(res, r, r.message); }));
// D81: the shop chat — its caps, prices and use.
const questionsQuery = z.object({ shopId: objectId.optional(), route: z.enum(ASK_ROUTES).optional(), cursor: z.string().max(400).optional(), limit: LIMIT }).strict();
// D97: is every AI price safe, the real margin, and what each shop (and who in it) spends against what it paid.
adminRouter.get('/ai/money', asyncHandler(async (_req: Request, res: Response) => { fetched(res, await aiMoney()); }));
adminRouter.get('/ai/bill', asyncHandler(async (_req: Request, res: Response) => { fetched(res, await aiBill()); }));
// D97: the admin writes down each top-up at Anthropic / Google; the estimate and the low-credit email follow from it.
const providerParam = z.object({ provider: z.enum(AI_PROVIDERS) }).strict();
adminRouter.get('/ai/credits', asyncHandler(async (_req: Request, res: Response) => { fetched(res, await credit.credits()); }));
adminRouter.post('/ai/credits/:provider', moneyRole, validate({ params: providerParam, body: z.object({ usd: z.number().min(1).max(100_000), at: istDay.optional(), note: z.string().trim().max(120).default(''), reason }).strict() }), asyncHandler(async (req: Request, res: Response) => { const b = req.body as { usd: number; at?: Date; note: string; reason: string }; sent(res, await credit.addTopup(adminOf(req), (req.params as { provider: AiProvider }).provider, b, b.reason, req.ip), 'Top-up added'); }));
adminRouter.put('/ai/credits/:provider/alert', moneyRole, validate({ params: providerParam, body: z.object({ alertUsd: z.number().min(0).max(10_000), reason }).strict() }), asyncHandler(async (req: Request, res: Response) => { const b = req.body as { alertUsd: number; reason: string }; sent(res, await credit.setAlert(adminOf(req), (req.params as { provider: AiProvider }).provider, b.alertUsd, b.reason, req.ip), 'Alert saved'); }));
adminRouter.get('/ai/chat', asyncHandler(async (_req: Request, res: Response) => { fetched(res, await chat.chatOverview()); }));
adminRouter.get('/ai/chat/questions', validate({ query: questionsQuery }), asyncHandler(async (req: Request, res: Response) => { const r = await chat.chatQuestions(req.query as unknown as { shopId?: string; route?: string; cursor?: string; limit: number }); fetched(res, r.items, r.meta); }));
adminRouter.put('/ai/chat', superOnly, validate({ body: z.object({ chat: chatSettingsSchema, reason }).strict() }), asyncHandler(async (req: Request, res: Response) => { const b = req.body as { chat: ChatSettingsInput; reason: string }; sent(res, await chat.updateChat(adminOf(req), b.chat, b.reason, req.ip), 'Chat settings saved'); }));
adminRouter.put('/ai/prices', superOnly, validate({ body: z.object({ prices: pricesSchema, reason }).strict() }), asyncHandler(async (req: Request, res: Response) => { const b = req.body as { prices: PricesInput; reason: string }; sent(res, await chat.updatePrices(adminOf(req), b.prices, b.reason, req.ip), 'Prices saved'); }));
adminRouter.get('/shops/:id/coins', validate({ params: idParams }), asyncHandler(async (req: Request, res: Response) => { fetched(res, await ai.shopCoins((req.params as { id: string }).id)); }));
adminRouter.post('/shops/:id/coins', moneyRole, validate({ params: idParams, body: z.object({ coins: z.number().int().min(-10_000_000).max(10_000_000).refine((n) => n !== 0, 'Give or take at least 1 token'), reason }).strict() }), asyncHandler(async (req: Request, res: Response) => { const b = req.body as { coins: number; reason: string }; sent(res, await ai.grantCoins(adminOf(req), (req.params as { id: string }).id, b.coins, b.reason, req.ip), b.coins > 0 ? `${String(b.coins)} tokens added` : `${String(-b.coins)} tokens taken back`); }));

// D95: Razorpay keys and the invoice details — the admin sets them here, never the server's env; accounts may look.
const setParams = z.object({ set: z.enum(GATEWAY_SETS) }).strict();
const secret = (what: string) => z.string().trim().regex(/^[!-~]{8,200}$/, `${what}: 8 or more characters, no spaces`);
const keysBody = z.object({ keyId: z.string().trim().regex(/^rzp_(test|live)_[A-Za-z0-9]{8,32}$/, 'A Razorpay key ID looks like rzp_live_…'), keySecret: secret('Key secret').optional(), webhookSecret: secret('Webhook secret').optional(), reason }).strict();
const billingBody = z.object({ gstin: z.string().trim().toUpperCase().refine((v) => v === '' || /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(v), 'A GSTIN has 15 characters, like 19AABCM1234A1Z5'), state: z.enum(STATES.map((x) => x.name) as [string, ...string[]]), sac: z.string().trim().regex(/^\d{6}$/, 'SAC: 6 digits'), reason }).strict();
adminRouter.get('/gateway', moneyRole, asyncHandler(async (_req: Request, res: Response) => { fetched(res, await gw.gatewayOverview()); }));
adminRouter.put('/gateway/keys/:set', superOnly, validate({ params: setParams, body: keysBody }), asyncHandler(async (req: Request, res: Response) => { const b = req.body as KeysInput & { reason: string }; sent(res, await gw.updateKeys(adminOf(req), (req.params as { set: GatewaySet }).set, { keyId: b.keyId, keySecret: b.keySecret, webhookSecret: b.webhookSecret }, b.reason, req.ip), 'Keys saved'); }));
adminRouter.delete('/gateway/keys/:set', superOnly, validate({ params: setParams, body: z.object({ reason }).strict() }), asyncHandler(async (req: Request, res: Response) => { sent(res, await gw.removeKeys(adminOf(req), (req.params as { set: GatewaySet }).set, (req.body as { reason: string }).reason, req.ip), 'Keys removed'); }));
adminRouter.post('/gateway/keys/:set/test', superOnly, validate({ params: setParams }), asyncHandler(async (req: Request, res: Response) => { const r = await gw.testGatewayKeys((req.params as { set: GatewaySet }).set); sent(res, r, r.message); }));
adminRouter.put('/gateway/active', superOnly, validate({ body: z.object({ active: z.enum(GATEWAY_ACTIVE), reason }).strict() }), asyncHandler(async (req: Request, res: Response) => { const b = req.body as { active: GatewayActive; reason: string }; sent(res, await gw.switchActive(adminOf(req), b.active, b.reason, req.ip), 'Online payments switched'); }));
adminRouter.put('/gateway/charge', superOnly, validate({ body: z.object({ bps: z.number().int().min(0).max(MAX_CHARGE_BPS), reason }).strict() }), asyncHandler(async (req: Request, res: Response) => { const b = req.body as { bps: number; reason: string }; sent(res, await gw.updateCharge(adminOf(req), b.bps, b.reason, req.ip), 'Online payment charge saved'); }));
adminRouter.put('/gateway/billing', superOnly, validate({ body: billingBody }), asyncHandler(async (req: Request, res: Response) => { const b = req.body as BillingInput & { reason: string }; sent(res, await gw.updateBilling(adminOf(req), { gstin: b.gstin, state: b.state, sac: b.sac }, b.reason, req.ip), 'Invoice details saved'); }));

// D80: referral program — the terms are super's; who referred a shop is support's (shops role).
adminRouter.get('/referrals', validate({ query: pageQuery(200) }), asyncHandler(async (req: Request, res: Response) => { const r = await svc.referrals(req.query as unknown as { cursor?: string; limit: number }); fetched(res, r.data, r.meta); }));
adminRouter.put('/referrals/settings', superOnly, validate({ body: z.object({ settings: referralSettingsSchema, reason }).strict() }), asyncHandler(async (req: Request, res: Response) => { const b = req.body as { settings: ReferralSettings; reason: string }; sent(res, await svc.saveReferral(adminOf(req), b.settings, b.reason, req.ip), 'Referral settings saved'); }));
adminRouter.put('/shops/:id/referrer', shopsRole, validate({ params: idParams, body: z.object({ referrerShopId: objectId.nullable(), reason }).strict() }), asyncHandler(async (req: Request, res: Response) => { const b = req.body as { referrerShopId: string | null; reason: string }; await svc.setReferrer(adminOf(req), (req.params as { id: string }).id, b.referrerShopId, b.reason, req.ip); sent(res, await svc.shop((req.params as { id: string }).id), b.referrerShopId ? 'Referrer saved' : 'Referrer removed'); }));

adminRouter.get('/field-staff', asyncHandler(async (_req: Request, res: Response) => { fetched(res, await field.adminList()); }));
// A code's own free trial: 0 (none) to 365 days; null → Platform settings.
const trialDays = z.number().int('Whole days').min(0, 'From 0 days').max(365, 'At most 365 days').nullable();
adminRouter.post('/field-staff', superOnly, validate({ body: z.object({ email, code: z.string().trim().min(4, 'A code is 4 to 12 letters or digits').max(20), trialDays: trialDays.optional(), reason }).strict() }), asyncHandler(async (req: Request, res: Response) => { const b = req.body as { email: string; code: string; trialDays?: number | null; reason: string }; sent(res, await field.adminCreate(adminOf(req), b, b.reason, req.ip), `Added — ${b.email} gets an email with the sign-in link`, 201); }));
adminRouter.post('/field-staff/:id/codes', superOnly, validate({ params: idParams, body: z.object({ code: z.string().trim().min(1, 'Type the code').max(20).optional(), trialDays: trialDays.optional(), remove: z.string().trim().max(20).optional(), reason }).strict() }), asyncHandler(async (req: Request, res: Response) => { const b = req.body as { code?: string; trialDays?: number | null; remove?: string; reason: string }; sent(res, await field.adminCodes(adminOf(req), (req.params as { id: string }).id, b, b.reason, req.ip), 'Saved'); }));
adminRouter.post('/field-staff/:id/remove', superOnly, validate({ params: idParams, body: z.object({ confirm: z.string().trim().max(20), reason }).strict() }), asyncHandler(async (req: Request, res: Response) => { const b = req.body as { confirm: string; reason: string }; sent(res, await field.adminRemove(adminOf(req), (req.params as { id: string }).id, b.confirm, b.reason, req.ip), 'Partner removed for good'); }));
adminRouter.post('/field-staff/:id', superOnly, validate({ params: idParams, body: z.object({ action: z.enum(['disable', 'enable', 'reset-password']), reason }).strict() }), asyncHandler(async (req: Request, res: Response) => { const b = req.body as { action: 'disable' | 'enable' | 'reset-password'; reason: string }; sent(res, await field.adminUpdate(adminOf(req), (req.params as { id: string }).id, b, b.reason, req.ip), 'Saved'); }));
adminRouter.get('/shops/:id/staff-code', validate({ params: idParams }), asyncHandler(async (req: Request, res: Response) => { fetched(res, await field.linkOf(new Types.ObjectId((req.params as { id: string }).id))); }));
adminRouter.post('/shops/:id/staff-code', shopsRole, validate({ params: idParams, body: z.object({ code: z.string().trim().min(1, 'Type the code').max(20), reason }).strict() }), asyncHandler(async (req: Request, res: Response) => {
  const b = req.body as { code: string; reason: string };
  const out = await field.adminApply(adminOf(req), new Types.ObjectId((req.params as { id: string }).id), b.code, b.reason, req.ip);
  sent(res, out, out.trialGiven ? `Code ${out.code} added — the trial now ends later` : `Code ${out.code} added — ${out.why}`);
}));

adminRouter.get('/category-requests', asyncHandler(async (_req: Request, res: Response) => { fetched(res, await categories.adminList()); }));
adminRouter.post('/category-requests/:id', superOnly, validate({ params: idParams, body: z.object({ decision: z.enum(['approve', 'reject']), reason: z.string().trim().max(200).default('') }).strict() }), asyncHandler(async (req: Request, res: Response) => { const b = req.body as { decision: 'approve' | 'reject'; reason: string }; const a = adminOf(req); const out = await categories.decide(new Types.ObjectId((req.params as { id: string }).id), { id: a.id, name: a.name }, b.decision, b.reason, 'console', req.ip); sent(res, out, b.decision === 'approve' ? `“${out.name}” added for every shop` : `“${out.name}” turned down`); }));

// Help line: shops ask for a call at two times; support calls and marks it done.
adminRouter.get('/callbacks', asyncHandler(async (_req: Request, res: Response) => { fetched(res, await callbacks.adminList()); }));
adminRouter.post('/callbacks/:id/done', shopsRole, validate({ params: idParams, body: z.object({ outcome: z.string().trim().min(3, 'What came of the call? (3 letters at least)').max(300) }).strict() }), asyncHandler(async (req: Request, res: Response) => { sent(res, await callbacks.markDone(adminOf(req), (req.params as { id: string }).id, (req.body as { outcome: string }).outcome, req.ip), 'Marked as called'); }));

// D94: shops' own web addresses — call the owner, approve or turn down, give free time, set the add-on price.
const addressId = idParams;
adminRouter.get('/web-addresses', asyncHandler(async (_req: Request, res: Response) => { fetched(res, { ...(await web.adminList()), domains: await dom.adminDomains() }); }));
adminRouter.post('/web-addresses/:id/decide', shopsRole, validate({ params: addressId, body: z.object({ action: z.enum(['approve', 'reject', 'stop', 'restart']), reason }).strict() }), asyncHandler(async (req: Request, res: Response) => {
  const b = req.body as { action: 'approve' | 'reject' | 'stop' | 'restart'; reason: string };
  sent(res, await web.decide(adminOf(req), (req.params as { id: string }).id, b.action, b.reason, req.ip), b.action === 'approve' ? 'Approved — the address works now' : b.action === 'reject' ? 'Turned down' : b.action === 'stop' ? 'Stopped' : 'Started again');
}));
adminRouter.post('/web-addresses/:id/free', moneyRole, validate({ params: addressId, body: z.object({ until: istDay.nullable(), reason }).strict() }), asyncHandler(async (req: Request, res: Response) => {
  const b = req.body as { until: Date | null; reason: string };
  const until = b.until ? new Date(b.until.getTime() + 86_400_000 - 1) : null;
  sent(res, await web.setFree(adminOf(req), (req.params as { id: string }).id, until, b.reason, req.ip), until ? 'Free time given' : 'Free time taken back');
}));
adminRouter.post('/web-addresses/:id/note', shopsRole, validate({ params: addressId, body: z.object({ text: z.string().trim().min(2, 'Write the note').max(300) }).strict() }), asyncHandler(async (req: Request, res: Response) => {
  sent(res, await web.addNote(adminOf(req), (req.params as { id: string }).id, (req.body as { text: string }).text), 'Note saved');
}));
const addressPrice = z.number().int().min(100).max(10_000_000).nullable();
adminRouter.put('/web-addresses/price', moneyRole, validate({ body: z.object({ price: addressPrice, yearPrice: addressPrice.default(null), reason }).strict() }), asyncHandler(async (req: Request, res: Response) => {
  const b = req.body as { price: number | null; yearPrice: number | null; reason: string };
  const p = await web.setPrice(adminOf(req), b.price, b.yearPrice, b.reason, req.ip);
  sent(res, { price: p.month, yearPrice: p.year }, 'Price saved');
}));
adminRouter.post('/web-addresses/:id/payment', moneyRole, validate({ params: addressId, body: z.object({ period: z.enum(ADDRESS_PERIODS), reference: z.string().trim().min(3, 'Type the UTR or receipt number').max(80), reason }).strict() }), asyncHandler(async (req: Request, res: Response) => {
  const b = req.body as { period: AddressPeriod; reference: string; reason: string };
  const id = (req.params as { id: string }).id;
  const p = await webPay.recordAddressManual(adminOf(req), id, b.period, b.reference, b.reason, req.ip);
  sent(res, (await web.adminList()).rows.find((x) => x.id === id), `Payment recorded — invoice ${p.invoiceNumber ?? ''}`);
}));

// v1.26: shops' own domains — DNS, the server set-up, switch on; a bought name's yearly price; payments by hand.
adminRouter.post('/own-domains/:id/decide', shopsRole, validate({ params: addressId, body: z.object({ action: z.enum(['approve', 'reject', 'stop', 'restart']), reason }).strict() }), asyncHandler(async (req: Request, res: Response) => {
  const b = req.body as { action: 'approve' | 'reject' | 'stop' | 'restart'; reason: string };
  sent(res, await dom.decideDomain(adminOf(req), (req.params as { id: string }).id, b.action, b.reason, req.ip), b.action === 'approve' ? 'Switched on — the domain works now' : b.action === 'reject' ? 'Turned down' : b.action === 'stop' ? 'Stopped' : 'Started again');
}));
adminRouter.post('/own-domains/:id/dns', shopsRole, validate({ params: addressId }), asyncHandler(async (req: Request, res: Response) => {
  const row = await dom.adminCheckDns((req.params as { id: string }).id);
  sent(res, row, row?.dnsOk ? 'The DNS points here' : 'The DNS does not point here yet');
}));
adminRouter.post('/own-domains/:id/free', moneyRole, validate({ params: addressId, body: z.object({ until: istDay.nullable(), reason }).strict() }), asyncHandler(async (req: Request, res: Response) => {
  const b = req.body as { until: Date | null; reason: string };
  const until = b.until ? new Date(b.until.getTime() + 86_400_000 - 1) : null;
  sent(res, await dom.setDomainFree(adminOf(req), (req.params as { id: string }).id, until, b.reason, req.ip), until ? 'Free time given' : 'Free time taken back');
}));
adminRouter.post('/own-domains/:id/note', shopsRole, validate({ params: addressId, body: z.object({ text: z.string().trim().min(2, 'Write the note').max(300) }).strict() }), asyncHandler(async (req: Request, res: Response) => {
  sent(res, await dom.addDomainNote(adminOf(req), (req.params as { id: string }).id, (req.body as { text: string }).text), 'Note saved');
}));
adminRouter.put('/own-domains/:id/price', moneyRole, validate({ params: addressId, body: z.object({ price: z.number().int().min(100).max(10_000_000), reason }).strict() }), asyncHandler(async (req: Request, res: Response) => {
  const b = req.body as { price: number; reason: string };
  sent(res, await dom.setBuyPrice(adminOf(req), (req.params as { id: string }).id, b.price, b.reason, req.ip), 'Price saved — the owner is told');
}));
adminRouter.post('/own-domains/:id/payment', moneyRole, validate({ params: addressId, body: z.object({ what: z.enum(['addon', 'domain']), period: z.enum(ADDRESS_PERIODS), reference: z.string().trim().min(3, 'Type the UTR or receipt number').max(80), reason }).strict() }), asyncHandler(async (req: Request, res: Response) => {
  const b = req.body as { what: 'addon' | 'domain'; period: AddressPeriod; reference: string; reason: string };
  const id = (req.params as { id: string }).id;
  const p = await webPay.recordAddressManual(adminOf(req), id, b.period, b.reference, b.reason, req.ip, 'domain', b.what);
  sent(res, (await dom.adminDomains()).find((x) => x.id === id), `Payment recorded — invoice ${p.invoiceNumber ?? ''}`);
}));

adminRouter.get('/team', superOnly, asyncHandler(async (_req: Request, res: Response) => { fetched(res, await svc.team()); }));
adminRouter.post('/team', superOnly, validate({ body: z.object({ email, name: z.string().trim().min(2).max(80), role: z.enum(ADMIN_ROLES), reason }).strict() }), asyncHandler(async (req: Request, res: Response) => { const b = req.body as { email: string; name: string; role: (typeof ADMIN_ROLES)[number]; reason: string }; sent(res, await svc.invite(adminOf(req), b, b.reason, req.ip), `${b.name} added`); }));
adminRouter.patch('/team/:id', superOnly, validate({ params: idParams, body: z.object({ role: z.enum(ADMIN_ROLES).optional(), status: z.enum(['active', 'disabled']).optional(), reason }).strict() }), asyncHandler(async (req: Request, res: Response) => { const b = req.body as { role?: (typeof ADMIN_ROLES)[number]; status?: 'active' | 'disabled'; reason: string }; sent(res, await svc.setMember(adminOf(req), (req.params as { id: string }).id, { ...(b.role ? { role: b.role } : {}), ...(b.status ? { status: b.status } : {}) }, b.reason, req.ip), 'Saved'); }));

adminRouter.put('/shops/:id/prices', moneyRole, validate({ params: idParams, body: z.object({ prices: z.array(z.object({ code: z.string().min(2).max(20), price: z.number().int().min(100).max(10_000_000).nullable() }).strict()).min(1).max(6), reason }).strict() }), asyncHandler(async (req: Request, res: Response) => { const b = req.body as { prices: { code: string; price: number | null }[]; reason: string }; await svc.setShopPrices(adminOf(req), (req.params as { id: string }).id, b.prices, b.reason, req.ip); sent(res, await svc.shop((req.params as { id: string }).id), 'Price saved'); }));
adminRouter.get('/shops/:id/retention', validate({ params: idParams }), asyncHandler(async (req: Request, res: Response) => { fetched(res, await svc.retentionOf((req.params as { id: string }).id)); }));
adminRouter.put('/shops/:id/retention', moneyRole, validate({ params: idParams, body: z.object({ tier: z.enum(['legal', 'y10']), legalHold: z.boolean(), legalHoldReason: z.string().trim().max(200), reason }).strict().refine((v) => !v.legalHold || v.legalHoldReason.length >= 3, { error: 'Name the case for a legal hold', path: ['legalHoldReason'] }) }), asyncHandler(async (req: Request, res: Response) => { const b = req.body as { tier: 'legal' | 'y10'; legalHold: boolean; legalHoldReason: string; reason: string }; sent(res, await svc.setRetention(adminOf(req), (req.params as { id: string }).id, b, req.ip), 'Data settings saved'); }));
adminRouter.get('/health', asyncHandler(async (_req: Request, res: Response) => { fetched(res, await svc.health()); }));
adminRouter.get('/perf', asyncHandler(async (_req: Request, res: Response) => { fetched(res, await perfOverview()); }));
adminRouter.get('/release', (_req: Request, res: Response) => { fetched(res, { ...release(), notes: CHANGELOG }); });

// D132: every shop's imports as counts and our own messages; whoever acts on shops deletes them once fixed.
const importsQuery = z.object({ cursor: z.string().max(400).optional(), limit: z.coerce.number().int().min(1).max(100).default(30), problems: z.enum(['1']).optional(), shopId: objectId.optional() }).strict();
adminRouter.get('/imports', validate({ query: importsQuery }), asyncHandler(async (req: Request, res: Response) => { const q = req.query as unknown as { cursor?: string; limit: number; problems?: '1'; shopId?: string }; const r = await importLogs({ ...q, problems: q.problems === '1' }); fetched(res, r.items, r.meta); }));
adminRouter.delete('/imports/:id', shopsRole, validate({ params: idParams }), asyncHandler(async (req: Request, res: Response) => { sent(res, await removeImportLogs(adminOf(req), { id: (req.params as { id: string }).id }, req.ip), 'Import record deleted'); }));
adminRouter.delete('/shops/:id/imports', shopsRole, validate({ params: idParams }), asyncHandler(async (req: Request, res: Response) => { const r = await removeImportLogs(adminOf(req), { shopId: (req.params as { id: string }).id }, req.ip); sent(res, r, `${String(r.deleted)} import records deleted`); }));

// Festival wishes to every shop owner: a test to yourself first, then all; a few a minute, and Stop holds back the rest.
const wishText = z.object({ subject: z.string().trim().min(3, 'Write a subject').max(120), message: z.string().trim().min(10, 'Write the message').max(2000) }).strict();
const wishBody = z.object({ festival: z.string().trim().min(2, 'Name the festival').max(60), emoji: z.string().trim().max(16).default(''), texts: z.object({ en: wishText, hi: wishText, bn: wishText, ta: wishText, te: wishText }).strict() }).strict();
adminRouter.get('/greetings', asyncHandler(async (_req: Request, res: Response) => { fetched(res, await wishes.greetings()); }));
adminRouter.post('/greetings/test', superOnly, validate({ body: wishBody.extend({ lang: z.enum(LANGS) }) }), asyncHandler(async (req: Request, res: Response) => { const { lang, ...b } = req.body as wishes.GreetingInput & { lang: Lang }; const r = await wishes.testGreeting(adminOf(req), b, lang); sent(res, r, `Test sent to ${r.to}`); }));
adminRouter.post('/greetings', superOnly, validate({ body: wishBody }), asyncHandler(async (req: Request, res: Response) => { const r = await wishes.sendGreeting(adminOf(req), req.body as wishes.GreetingInput, req.ip); sent(res, r, `On its way to ${String(r.total)} shop owner${r.total === 1 ? '' : 's'}`); }));
const wishPeople = z.object({ state: z.enum(wishes.WISH_STATES).optional(), cursor: z.string().max(400).optional(), limit: LIMIT }).strict();
adminRouter.get('/greetings/:id/people', validate({ params: idParams, query: wishPeople }), asyncHandler(async (req: Request, res: Response) => { const r = await wishes.greetingPeople((req.params as { id: string }).id, req.query as unknown as Parameters<typeof wishes.greetingPeople>[1]); fetched(res, r.items, r.meta); }));
adminRouter.post('/greetings/:id/stop', superOnly, validate({ params: idParams }), asyncHandler(async (req: Request, res: Response) => { const r = await wishes.stopGreeting(adminOf(req), (req.params as { id: string }).id, req.ip); sent(res, r, `Stopped — ${String(r.stopped)} not sent`); }));

// SANDBOX A16: support asks, the owner decides in the shop app, then read-only reports for the hours given.
adminRouter.post('/shops/:id/support', shopsRole, validate({ params: idParams, body: z.object({ hours: z.union([z.literal(1), z.literal(4), z.literal(24)]), reason }).strict() }), asyncHandler(async (req: Request, res: Response) => { const b = req.body as { hours: number; reason: string }; sent(res, await support.request(adminOf(req), (req.params as { id: string }).id, b.hours, b.reason, req.ip), 'Request sent to the owner'); }));
adminRouter.get('/support', validate({ query: pageQuery(100) }), asyncHandler(async (req: Request, res: Response) => { const r = await support.forAdmin(req.query as unknown as { cursor?: string; limit: number }); fetched(res, r.items, r.meta); }));
adminRouter.get(
  '/support/:id/r/:key',
  shopsRole,
  validate({ params: z.object({ id: objectId, key: z.string().regex(/^[a-z0-9-]{1,40}$/) }).strict(), query: z.object({ from: istDay.optional(), to: istDay.optional(), month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional() }).strict() }),
  asyncHandler(async (req: Request, res: Response) => {
    const q = req.query as unknown as { from?: Date; to?: Date; month?: string };
    const p = req.params as { id: string; key: string };
    const now = new Date();
    fetched(res, await support.runReport(adminOf(req), p.id, p.key, { from: q.from ?? new Date(now.getTime() - 29 * 86_400_000), to: q.to ?? now, month: q.month ?? new Date(now.getTime() + 19_800_000).toISOString().slice(0, 7) }, req.ip));
  }),
);

adminRouter.get('/support/:id/files.zip', shopsRole, validate({ params: idParams }), asyncHandler(async (req: Request, res: Response) => { const r = await support.filesZip(adminOf(req), (req.params as { id: string }).id, req.ip); await sendFilesZip(res, r.shopId, r); }));

adminRouter.get('/brand', asyncHandler(async (_req: Request, res: Response) => { fetched(res, await brand.brandInfo()); }));
adminRouter.put('/brand', superOnly, validate({ body: z.object({ image: z.string().max(900_000), reason }).strict() }), asyncHandler(async (req: Request, res: Response) => { const b = req.body as { image: string; reason: string }; sent(res, await brand.saveLogo(adminOf(req), b.image, b.reason, req.ip), 'Logo saved — it shows everywhere within 5 minutes'); }));
adminRouter.delete('/brand', superOnly, validate({ body: z.object({ reason }).strict() }), asyncHandler(async (req: Request, res: Response) => { sent(res, await brand.resetLogo(adminOf(req), (req.body as { reason: string }).reason, req.ip), 'Back to the MedBox24 logo'); }));

// The marketing team's demo shop: made, refilled and signed in with a code only the super admin sets.
adminRouter.get('/demo', asyncHandler(async (_req: Request, res: Response) => { fetched(res, await demo.demoInfo()); }));
adminRouter.post('/demo', superOnly, validate({ body: z.object({ reason }).strict() }), asyncHandler(async (req: Request, res: Response) => { sent(res, await demo.createDemo(adminOf(req), (req.body as { reason: string }).reason, req.ip), 'Demo shop made — its data is being filled now'); }));
adminRouter.post('/demo/reset', shopsRole, validate({ body: z.object({ reason }).strict() }), asyncHandler(async (req: Request, res: Response) => { sent(res, await demo.resetDemo(adminOf(req), (req.body as { reason: string }).reason, req.ip), 'Demo data is being made again'); }));
adminRouter.put('/demo/code', superOnly, validate({ body: z.object({ code: z.string().regex(/^\d{6}$/, 'Six digits'), reason }).strict() }), asyncHandler(async (req: Request, res: Response) => { const b = req.body as { code: string; reason: string }; sent(res, await demo.setDemoCode(adminOf(req), b.code, b.reason, req.ip), 'Demo code saved — demo devices are signed out'); }));

adminRouter.get('/audit', validate({ query: z.object({ cursor: z.string().max(400).optional(), limit: LIMIT }).strict() }), asyncHandler(async (req: Request, res: Response) => { const r = await svc.auditLog(req.query as unknown as { cursor?: string; limit: number }); fetched(res, r.items, r.meta); }));

/** Public: the maintenance banner, support contacts and the trial, for the shop app and the public site. */
export const platformRouter = Router();
platformRouter.get('/', asyncHandler(async (_req: Request, res: Response) => { const [p, web, left, g] = await Promise.all([platform(), webPrices(), freeForLifeLeft(), gateway()]); fetched(res, { maintenance: p.maintenance, supportEmail: p.supportEmail, supportPhone: p.supportPhone, whatsapp: p.whatsapp, trialDays: p.trialDays, trialMaxUsers: p.trialMaxUsers, graceDays: p.graceDays, legalName: p.legalName, address: p.address, grievanceOfficer: p.grievanceOfficer, webAddress: { price: web.month, freeForLife: FREE_FOR_LIFE, freeLeft: left }, onlineChargePct: g.chargeBps / 100 }); }));

/** Shop side (owner): see MedBox24's requests, approve / deny / stop. */
export const supportAccessRouter = Router();
supportAccessRouter.use(shopAuth);
supportAccessRouter.get('/', asyncHandler(async (req: Request, res: Response) => { fetched(res, await support.forShop(tenantOf(req))); }));
supportAccessRouter.post('/:id/:decision', validate({ params: z.object({ id: objectId, decision: z.enum(['approve', 'deny', 'revoke']) }).strict() }), asyncHandler(async (req: Request, res: Response) => { const p = req.params as { id: string; decision: 'approve' | 'deny' | 'revoke' }; sent(res, await support.decide(tenantOf(req), await actorOf(req), p.id, p.decision, req.ip), p.decision === 'approve' ? 'Access given' : p.decision === 'deny' ? 'Request denied' : 'Access stopped'); }));
