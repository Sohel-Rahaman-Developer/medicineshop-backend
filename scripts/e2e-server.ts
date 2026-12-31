// API for the frontend Playwright suite: real app on :5000 + in-memory DB; a localhost-only helper on :5099 seeds OTPs.
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startFakeClaude } from './lib/fake-claude';
import { crash, startHarness } from './lib/harness';
import { MA_AI } from './lib/ma-bill';
import { fillFreeForLife, offBasic, seedBasic } from './lib/basic-plans';
import { fillBlog, fillLists } from './lib/fill-lists';
import type { PostInput } from '../src/modules/blog/blog.validation';

const API_PORT = Number(process.env.E2E_API_PORT ?? 5000);
const HELPER_PORT = Number(process.env.E2E_HELPER_PORT ?? 5099);

async function main() {
  process.env.PORT = String(API_PORT);
  // Every Playwright project signs in from the same IP; the per-email limits stay real.
  process.env.RATE_OTP_REQUEST_PER_IP ??= '1000';
  process.env.RATE_API_PER_USER_PER_MIN ??= '100000';
  process.env.RATE_FILES_PER_USER_PER_MIN ??= '100000';
  // D78: AI reading goes to a local stand-in for Anthropic that copies the M.A. Pharma bill.
  const claude = await startFakeClaude();
  // D110: a salt lookup always reads as Paracetamol 650mg.
  claude.bySystem = (system) => (system.includes('what it is made of') ? { say: JSON.stringify({ known: true, salt: 'Paracetamol', strength: '650mg' }), input: 180, output: 30 } : undefined);
  claude.answer = { bill: MA_AI };
  claude.chat = { say: 'Dolo 650 has paracetamol — for fever and pain. For a dose, ask a doctor.' };
  process.env.AI_BASE_URL = claude.url;
  const h = await startHarness({ port: API_PORT, dbPath: join(tmpdir(), `medshop-e2e-db-${String(API_PORT)}`) });

  const { AdminUserModel } = await import('../src/modules/admin/admin.model.js');
  /** Admin suite (B9): make the address a super admin, seed its email code, and give it a shop to look at. */
  const seedAdmin = async (b: { email: string; code: string; shopName?: string }) => {
    await AdminUserModel.updateOne({ email: b.email }, { $setOnInsert: { email: b.email, name: 'E2E Root', role: 'super' } }, { upsert: true });
    await h.seedOtp(b.email, b.code, 'admin');
    if (b.shopName) {
      const owner = await h.signIn(`owner.${b.email}`);
      const r = await owner.post('/shops', { owner: { name: 'Shop Owner', phone: '98300 41122' }, shop: { name: b.shopName, address: { line1: '14B Park Street', city: 'Kolkata', state: 'West Bengal', pincode: '700016' }, phone: '033 2229 4410', drugLicenseNumber: 'WB/KOL/RLF20B/2021/0418', drugLicenseExpiry: '2031-03', pricingMode: 'MRP_INCLUSIVE' }, termsVersion: '2026-11', agree: true });
      if (r.status !== 201) throw new Error(`shop: ${String(r.status)} ${r.text}`);
      // D116: a month of use, so the admin's activity card has bars to draw.
      const { UsageDayModel } = await import('../src/modules/activity/activity.model.js');
      const { MembershipModel } = await import('../src/modules/memberships/membership.model.js');
      const shopId = new Types.ObjectId((r.json.data as { id: string }).id);
      const DAY = 86_400_000;
      const areas = (d: number) => ['Billing', ...(d % 3 === 0 ? ['Purchases'] : []), ...(d % 7 === 0 ? ['Stock'] : [])];
      await UsageDayModel.insertMany(Array.from({ length: 12 }, (_, i) => ({ shopId, day: new Date(Date.now() - (i + 1) * DAY + 5.5 * 3_600_000).toISOString().slice(0, 10), areas: areas(i + 1), at: new Date(Date.now() - (i + 1) * DAY) })));
      await MembershipModel.updateOne({ shopId, designation: 'Owner' }, { $set: { lastArea: 'Billing', lastAreaAt: new Date(Date.now() - 12 * 60_000) } });
      // D117: 4 products (1 older than 30 days) and bills on most days — 11 in the last 7, none today.
      const { ProductModel } = await import('../src/modules/products/product.model.js');
      const { SaleModel } = await import('../src/modules/sales/sale.model.js');
      const { refreshUsage } = await import('../src/modules/activity/work.service.js');
      const by = new Types.ObjectId();
      await ProductModel.collection.insertMany(['Dolo 650 Tablet', 'Zincovit Tablet', 'Pan 40 Tablet', 'Old Syrup'].map((name, i) => ({ shopId, name, nameLower: name.toLowerCase(), isActive: true, createdBy: by, createdByName: 'Shop Owner', createdAt: new Date(Date.now() - (i === 3 ? 40 : i) * DAY), updatedAt: new Date() })));
      const bills = Array.from({ length: 30 }, (_, d) => (d % 3 === 0 ? 0 : (d % 5) + 1)).flatMap((n, d) => Array.from({ length: n }, (_, k) => new Date(Date.now() - d * DAY - k * 60_000)));
      await SaleModel.collection.insertMany(bills.map((at, i) => ({ shopId, billNumber: `E2E-${String(i + 1)}`, clientRequestId: `e2e-${String(i + 1)}`, billDate: at, status: 'completed', customerName: '', lines: [], totalDiscount: 0, totalTax: 0, grandTotal: 10_000, paymentMode: 'CASH', createdByName: 'Shop Owner', createdAt: at, updatedAt: at })));
      await refreshUsage();
    }
  };

  const { ShopModel } = await import('../src/modules/shops/shop.model.js');
  const { SupportAccessModel } = await import('../src/modules/admin/support.js');
  const { emit } = await import('../src/modules/notifications/notifications.service.js');
  /** Shop suite: MedBox24 support asks to look at the named shop; console suite: its own admin, already allowed. */
  const seedSupport = async (b: { shopName?: string; adminEmail?: string; approve?: boolean }) => {
    const shop = await ShopModel.findOne({ name: b.shopName }).lean();
    if (!shop) throw new Error('shop not found');
    const admin = b.adminEmail ? await AdminUserModel.findOne({ email: b.adminEmail.toLowerCase() }) : await AdminUserModel.findOneAndUpdate({ email: 'support@medshop.test' }, { $setOnInsert: { email: 'support@medshop.test', name: 'Sara (support)', role: 'support' } }, { upsert: true, returnDocument: 'after' });
    if (!admin) throw new Error('admin not found');
    const now = new Date();
    const d = await SupportAccessModel.create({ shopId: shop._id, adminUserId: admin._id, agentName: admin.name, reason: 'Owner asked about a bill total', hours: 4, ...(b.approve ? { status: 'approved', decidedBy: 'Shop Owner', decidedAt: now, startedAt: now, endsAt: new Date(now.getTime() + 4 * 3_600_000) } : {}) });
    if (b.approve) return;
    await emit(shop._id, { key: `SUPPORT_ACCESS:${String(d._id)}`, type: 'SUPPORT_ACCESS', priority: 'high', title: 'MedBox24 support asks to look at your shop for 4 h', body: 'Approve or deny in Settings → Support access.', route: '/settings/support', roles: ['owner'] });
  };

  const { ImportLogModel } = await import('../src/modules/admin/import-log.js');
  /** Console suite (D132): one stuck product check and one clean save for the named shop. */
  const seedImportLog = async (b: { shopName?: string }) => {
    const shop = await ShopModel.findOne({ name: b.shopName }).lean();
    if (!shop) throw new Error('shop not found');
    await ImportLogModel.create([
      { shopId: shop._id, kind: 'products', step: 'save', ok: true, status: 200, rows: 2, saved: true, kb: 1 },
      { shopId: shop._id, kind: 'products', step: 'check', ok: false, status: 200, rows: 3, errorRows: 1, warningRows: 1, kb: 2, problems: [{ text: 'Salt / composition is at most 500 characters', level: 'error', count: 1 }, { text: 'Already expired — it will not sell', level: 'warning', count: 1 }] },
    ]);
  };

  const { SessionModel } = await import('../src/modules/auth/models/session.model.js');
  const { UserModel } = await import('../src/modules/user/user.model.js');
  /** PIN suite (D60): pretend this person's devices have been idle for so many minutes. */
  const seedIdle = async (b: { email?: string; minutes?: number }) => {
    const u = await UserModel.findOne({ email: (b.email ?? '').toLowerCase() }).lean();
    if (!u) throw new Error('user not found');
    await SessionModel.updateMany({ userId: u._id, revokedAt: null }, { $set: { lastUsedAt: new Date(Date.now() - (b.minutes ?? 0) * 60_000) } });
  };

  // D103: a shop's bills so far move back whole days (the brief reads yesterday and the same weekday before).
  const { SaleModel } = await import('../src/modules/sales/sale.model.js');
  const seedBackdate = async (b: { shopName?: string; days?: number }) => {
    const shop = await ShopModel.findOne({ name: b.shopName }).lean();
    if (!shop) throw new Error('shop not found');
    const by = (b.days ?? 1) * 86_400_000;
    for (const s of await SaleModel.find({ shopId: shop._id }).select('billDate').lean()) await SaleModel.updateOne({ shopId: shop._id, _id: s._id }, { $set: { billDate: new Date(s.billDate.getTime() - by) } });
  };

  const { CHAT_DEFAULTS, saveChatSettings, setApiKey, saveAiSettings } = await import('../src/modules/ai/ai-settings.js');
  const { moveCoins } = await import('../src/modules/ai/coins.js');
  const { inTransaction } = await import('../src/core/transaction.js');
  /** AI suite (D78): AI reading on with the stand-in's key, and coins for the named shop. */
  const seedAi = async (b: { shopName?: string; coins?: number; chatOff?: boolean }) => {
    await setApiKey(claude.key, 'E2E');
    if (b.chatOff) await saveChatSettings(CHAT_DEFAULTS, 'E2E');
    // D109: old-size tokens (₹4,499 ÷ 1.18 ÷ 500 = ₹7.62), so a page or a question holds and takes 1; no free AI, so the
    // tokens given are what the screens show.
    await saveAiSettings({ enabled: true, model: 'claude-haiku-4-5-20251001', effort: 'low', coinsPerPage: 1, maxPages: 10, welcomeCoins: 0, freeMonthPaise: 0, targetMargin: 1.5, usdInr: 88, packs: [{ code: 'c25', name: 'Starter', coins: 25, price: 29_900 }, { code: 'c100', name: 'Shop', coins: 100, price: 99_900 }, { code: 'c500', name: 'Busy shop', coins: 500, price: 449_900 }] }, 'E2E');
    if (!b.shopName || !b.coins) return;
    const shop = await ShopModel.findOne({ name: b.shopName }).lean();
    if (!shop) throw new Error('shop not found');
    await inTransaction((session) => moveCoins(shop._id, 'grant', b.coins ?? 0, 'E2E coins', 'MedBox24 · E2E', 'e2e', session));
  };

  /** Chat suite (D81): AI questions on with the stand-in's key (every project, any order). */
  const seedChat = async () => {
    await setApiKey(claude.key, 'E2E');
    await saveChatSettings({ ...CHAT_DEFAULTS, enabled: true }, 'E2E');
  };

  const { DemoModel } = await import('../src/modules/demo/demo.model.js');
  const demo = await import('../src/modules/demo/demo.service.js');
  const { Types } = await import('mongoose');
  /** Demo suite: the demo shop filled once, with this sign-in code; later calls find it ready. */
  let demoReady: Promise<void> | null = null;
  const seedDemo = (b: { code: string }) =>
    (demoReady ??= (async () => {
      const root = { id: new Types.ObjectId().toHexString(), name: 'E2E Root', email: 'root@medshop.test', role: 'super' as const };
      await demo.createDemo(root, 'For the e2e suite');
      for (let i = 0; i < 600; i++) {
        const d = await DemoModel.findById('demo').select('job').lean();
        if (d?.job?.state === 'done') break;
        if (d?.job?.state === 'failed') throw new Error(d.job.error ?? 'demo failed');
        await new Promise((r) => setTimeout(r, 1000));
      }
      await demo.setDemoCode(root, b.code, 'For the e2e suite');
    })());

  const { SubscriptionModel } = await import('../src/modules/subscription/subscription.model.js');
  const { forgetPlanFeatures } = await import('../src/modules/subscription/plan-access.js');
  /** Plans suite (D87): the named shop moves to a paid plan, e.g. Basic Monthly (made here: it left the list prices); { basic: 'off' } takes Basic off sale again. */
  const seedPlan = async (b: { shopName?: string; planCode?: string; basic?: 'off' }) => {
    if (b.basic === 'off') return offBasic();
    const shop = await ShopModel.findOne({ name: b.shopName }).lean();
    if (!shop || !b.planCode) throw new Error('shop or plan missing');
    if (b.planCode.startsWith('basic')) await seedBasic();
    await SubscriptionModel.updateOne({ shopId: shop._id }, { $set: { planCode: b.planCode, status: 'active', endDate: new Date(Date.now() + 30 * 86_400_000) } });
    forgetPlanFeatures();
  };

  const { EmailJobModel } = await import('../src/services/mail-queue.js');
  /** Console suite: the newest email queued to an address, as the admin would read it. */
  const categories = await import('../src/modules/categories/categories.service.js');
  /** Console suite: the named shop asks for a category, as its owner would in Settings → Inventory. */
  const seedCategory = async (b: { shopName?: string; name?: string }) => {
    const shop = await ShopModel.findOne({ name: b.shopName }).lean();
    if (!shop || !b.name) throw new Error('shop or name missing');
    const t = { shopId: shop._id } as Parameters<typeof categories.create>[0];
    await categories.create(t, { id: String(shop.ownerUserId), name: 'Shop Owner', email: 'owner@e2e.test' }, b.name);
  };
  const { FieldStaffModel } = await import('../src/modules/field/field.model.js');
  const field = await import('../src/modules/field/field.service.js');
  /** Partner suites (D100): a partner with a code (its own trial if given); optionally a shop they filled for an owner's email. */
  const seedField = async (b: { email?: string; code?: string; name?: string; draftFor?: string; shopName?: string; trialDays?: number }) => {
    if (!b.email || !b.code) throw new Error('email and code');
    const s = await FieldStaffModel.findOneAndUpdate({ email: b.email }, { $setOnInsert: { email: b.email, code: b.code, name: b.name ?? '', createdBy: 'e2e', ...(b.trialDays != null ? { trialDays: b.trialDays } : {}) } }, { upsert: true, returnDocument: 'after' });
    if (b.draftFor) {
      const actor = { id: String(s._id), name: s.name || 'Partner', email: s.email, code: s.code, sessionId: '', method: 'otp' as const };
      await field.createDraft(actor, { email: b.draftFor, owner: { name: 'Mita Das', phone: '+919830066666' }, shop: { name: b.shopName ?? 'Das Medical', address: { line1: '14B Park Street', city: 'Kolkata', state: 'West Bengal', pincode: '700016' }, phone: '033 2229 4410', drugLicenseNumber: 'WB/KOL/RLF20B/2021/0418', drugLicenseExpiry: '2031-03', pricingMode: 'MRP_INCLUSIVE' } });
    }
  };
  const { WebAddressModel } = await import('../src/modules/webaddress/web-address.model.js');
  const { PlatformSettingsModel } = await import('../src/modules/admin/admin.model.js');
  // The web address suites test the paid add-on, so the 50 free-for-life places start taken.
  await fillFreeForLife();
  /** Web address suite (D94): the named shop asks for a name; approve: MedBox24 already said yes; price / yearPrice: the add-on's. */
  const seedWeb = async (b: { shopName?: string; name?: string; approve?: boolean; price?: number; yearPrice?: number }) => {
    const shop = await ShopModel.findOne({ name: b.shopName }).lean();
    if (!shop || !b.name) throw new Error('shop or name missing');
    await WebAddressModel.updateOne({ shopId: shop._id, status: { $in: ['requested', 'active', 'stopped'] } }, { $set: { slug: b.name, status: b.approve ? 'active' : 'requested', requestedAt: new Date(), requestedByName: 'Shop Owner' } }, { upsert: true });
    if (b.price) await PlatformSettingsModel.updateOne({ _id: 'platform' }, { $set: { webAddressPrice: b.price, ...(b.yearPrice ? { webAddressYearPrice: b.yearPrice } : {}) } }, { upsert: true });
  };
  const { forgetPlatform } = await import('../src/modules/admin/platform.js');
  /** v1.71.0: the complaints WhatsApp number; empty hides it again for the suites after. */
  const seedWhatsapp = async (b: { number?: string }) => {
    await PlatformSettingsModel.updateOne({ _id: 'platform' }, { $set: { whatsapp: b.number ?? '' } }, { upsert: true });
    forgetPlatform();
  };
  // v1.26: own domains are *.test here; their DNS "points" at this machine.
  const { OwnDomainModel } = await import('../src/modules/owndomain/own-domain.model.js');
  const own = await import('../src/modules/owndomain/own-domain.service.js');
  own.setDnsLookup((host) => Promise.resolve(host === 'localhost' || host.endsWith('.test') ? ['127.0.0.1'] : []));
  const seedDomain = async (b: { shopName?: string; name?: string; approve?: boolean; kind?: string }) => {
    const shop = await ShopModel.findOne({ name: b.shopName }).lean();
    if (!shop || !b.name) throw new Error('shop or domain missing');
    await OwnDomainModel.updateOne({ shopId: shop._id, status: { $in: ['requested', 'active', 'stopped'] } }, { $set: { domain: b.name, kind: b.kind === 'buy' ? 'buy' : 'own', status: b.approve ? 'active' : 'requested', dnsOk: true, requestedAt: new Date(), requestedByName: 'Shop Owner' } }, { upsert: true });
    own.forgetLiveDomains();
  };
  /** Blog suites (D115): two categories, a cover, live posts in English and Hindi, a draft, a scheduled post; ads on if asked. */
  const blog = await import('../src/modules/blog/blog.service.js');
  const { BlogPostModel } = await import('../src/modules/blog/blog.model.js');
  const seedBlog = async (b: { ads?: boolean }) => {
    if (await BlogPostModel.exists({})) return;
    const sharp = (await import('sharp')).default;
    const root = { id: '000000000000000000000001', name: 'E2E Root', email: 'root@e2e.test', role: 'super' as const };
    const gst = await blog.saveCategory(root, null, { slug: 'gst', names: { en: 'GST and tax', hi: 'GST और टैक्स', bn: 'GST আর ট্যাক্স' }, order: 1 });
    const stock = await blog.saveCategory(root, null, { slug: 'stock', names: { en: 'Stock and expiry', hi: '', bn: '' }, order: 2 });
    const pic = await blog.uploadImage(root, `data:image/png;base64,${(await sharp({ create: { width: 1200, height: 630, channels: 3, background: { r: 6, g: 95, b: 120 } } }).png().toBuffer()).toString('base64')}`);
    const p = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text }] });
    const h2 = (text: string) => ({ type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text }] });
    const long = 'Every medicine carries an HSN code and a GST rate. Most medicines are taxed at 12 per cent, some life-saving drugs at 5 per cent, and a few items at 18 per cent. ';
    const post = (o: Pick<PostInput, 'slug' | 'title' | 'content'> & Partial<PostInput>): PostInput => ({ lang: 'en', description: 'Which GST rate applies to which medicine, the HSN codes, and how a medical store splits CGST and SGST on every bill.', categoryId: gst.id, coverId: null, coverAlt: '', tags: ['gst'], author: 'MedBox24 team', featured: false, status: 'published', publishedAt: new Date(Date.now() - 86_400_000), ...o });
    const content = { type: 'doc' as const, content: [h2('The rates'), p(long.repeat(4)), { type: 'bulletList', content: [{ type: 'listItem', content: [p('5% — life-saving drugs')] }, { type: 'listItem', content: [p('12% — most medicines')] }] }, h2('HSN codes'), { type: 'table', content: [{ type: 'tableRow', content: [{ type: 'tableHeader', content: [p('Item')] }, { type: 'tableHeader', content: [p('HSN')] }] }, { type: 'tableRow', content: [{ type: 'tableCell', content: [p('Tablets')] }, { type: 'tableCell', content: [p('3004')] }] }] }, { type: 'paragraph', content: [{ type: 'text', text: 'Try the free GST calculator', marks: [{ type: 'link', attrs: { href: '/tools/medicine-gst-calculator' } }] }] }, { type: 'image', attrs: { src: `media:${pic.id}`, alt: 'A GST bill on the counter' } }, h2('Splitting the tax'), p(long.repeat(3))] };
    await blog.createPost(root, post({ slug: 'gst-on-medicines', title: 'GST on medicines: rates and HSN codes', content, coverId: pic.id, coverAlt: 'A GST bill on the counter', tags: ['gst', 'hsn'], featured: true }));
    await blog.createPost(root, post({ slug: 'gst-on-medicines', lang: 'hi', title: 'दवाओं पर GST: रेट और HSN कोड', description: 'किस दवा पर कितना GST लगता है, HSN कोड क्या हैं, और मेडिकल स्टोर हर बिल पर CGST और SGST कैसे बाँटता है।', content: { type: 'doc' as const, content: [h2('रेट'), p('दवा पर GST '.repeat(60))] } }));
    await blog.createPost(root, post({ slug: 'expiry-returns', title: 'Returning near-expiry medicines to the supplier', categoryId: stock.id, tags: ['expiry'], content: { type: 'doc' as const, content: [h2('Before it expires'), p(long.repeat(3))] }, publishedAt: new Date(Date.now() - 2 * 86_400_000) }));
    await blog.createPost(root, post({ slug: 'stock-audit-checklist', title: 'A stock audit checklist for a medical store', categoryId: stock.id, tags: ['stock'], content: { type: 'doc' as const, content: [h2('Count by rack'), p(long.repeat(3))] }, publishedAt: new Date(Date.now() - 3 * 86_400_000) }));
    await blog.createPost(root, post({ slug: 'draft-post', title: 'A draft nobody should see yet', status: 'draft', publishedAt: null, content: { type: 'doc' as const, content: [p(long.repeat(2))] } }));
    await blog.createPost(root, post({ slug: 'coming-soon', title: 'A post scheduled for next week', publishedAt: new Date(Date.now() + 7 * 86_400_000), content: { type: 'doc' as const, content: [p(long.repeat(2))] } }));
    if (b.ads) await blog.saveAds(root, { adsOn: true, adClient: 'ca-pub-1234567890123456', slotList: '1234567890', slotArticle: '', reason: 'Ads for the e2e suite' });
  };
  const lastMail = async (b: { email: string }) => (await EmailJobModel.findOne({ to: b.email }).sort({ _id: -1 }).lean())?.text ?? '';

  const helper = http.createServer((req, res) => {
    if (req.method !== 'POST' || !['/otp', '/admin', '/support', '/idle', '/ai', '/chat', '/demo', '/plan', '/mail', '/category', '/field', '/field-otp', '/web', '/whatsapp', '/domain', '/backdate', '/ai-next', '/blog', '/fill-lists', '/fill-blog', '/import-log'].includes(req.url ?? '')) {
      res.writeHead(404).end();
      return;
    }
    let raw = '';
    req.on('data', (c: Buffer) => (raw += c.toString()));
    req.on('end', () => {
      const body = JSON.parse(raw) as { ads?: boolean; email: string; code: string; kind?: string; shopName?: string; minutes?: number; coins?: number; planCode?: string; chatOff?: boolean; name?: string; draftFor?: string; trialDays?: number; approve?: boolean; price?: number; yearPrice?: number; days?: number; number?: string };
      // D105: the next AI answer (a prescription read), then the usual bill answer again.
      if (req.url === '/ai-next') {
        claude.queue.push({ bill: (JSON.parse(raw) as { answer: unknown }).answer, input: 2600, output: 700 });
        res.writeHead(204).end();
        return;
      }
      if (req.url === '/mail') {
        lastMail(body).then(
          (text) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ text })),
          (err: unknown) => res.writeHead(500).end(String(err)),
        );
        return;
      }
      (req.url === '/import-log' ? seedImportLog(body) : req.url === '/fill-lists' ? fillLists(body.shopName ?? '') : req.url === '/fill-blog' ? fillBlog() : req.url === '/blog' ? seedBlog(body) : req.url === '/backdate' ? seedBackdate({ shopName: body.shopName, days: body.days }) : req.url === '/domain' ? seedDomain(body) : req.url === '/web' ? seedWeb(body) : req.url === '/whatsapp' ? seedWhatsapp(body) : req.url === '/field' ? seedField(body) : req.url === '/field-otp' ? h.seedOtp(body.email, body.code, 'field') : req.url === '/category' ? seedCategory({ shopName: body.shopName, name: body.name }) : req.url === '/plan' ? seedPlan(body) : req.url === '/demo' ? seedDemo(body) : req.url === '/chat' ? seedChat() : req.url === '/ai' ? seedAi(body) : req.url === '/admin' ? seedAdmin(body) : req.url === '/support' ? seedSupport(body) : req.url === '/idle' ? seedIdle(body) : h.seedOtp(body.email, body.code)).then(
        () => res.writeHead(204).end(),
        (err: unknown) => res.writeHead(500).end(String(err)),
      );
    });
  });
  helper.listen(HELPER_PORT, '127.0.0.1');
  process.stdout.write(`e2e API on :${API_PORT}, OTP helper on 127.0.0.1:${HELPER_PORT}\n`);

  const stop = () => {
    helper.close();
    void claude.close();
    void h.close().finally(() => process.exit(0));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

main().catch(crash);
