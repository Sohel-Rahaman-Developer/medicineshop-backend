// D126 checks: the daily news post — today's news (stand-in feed), the platform AI writes it in three languages,
// code checks it, draws the cover, links the source and puts it live at the set time; skips, failures, the monthly
// AI limit, one post a day, the admins' email, take down, and that only the super admin changes it.
import { createServer } from 'node:http';
import { startFakeClaude } from './lib/fake-claude';
import { check, crash, finish, section, startHarness, type Res } from './lib/harness';

// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- test helper: the caller names the shape
const data = <T>(r: Res) => r.json.data as T;
const code = (r: Res) => `${String(r.status)} ${r.json.error?.code ?? ''} ${r.json.error?.message ?? ''}`;
const H = 3_600_000;

interface Item { title: string; source: string; url: string; at: Date }
const rss = (items: Item[]) => `<?xml version="1.0"?><rss><channel>${items.map((i) => `<item><title>${i.title} - ${i.source}</title><link>${i.url}</link><pubDate>${i.at.toUTCString()}</pubDate><source url="https://${i.source.toLowerCase().replace(/\s+/g, '')}.example">${i.source}</source></item>`).join('')}</channel></rss>`;

const say = (n: number, s: string) => Array.from({ length: n }, () => s);
const written = (lang: 'en' | 'hi' | 'bn', over: Record<string, unknown> = {}) => {
  const w = {
    en: { title: 'NPPA cuts prices of 35 medicines: what chemists change today', description: 'According to the news, NPPA has fixed new prices for 35 formulations. Here is what a medical store should check on its shelves and bills today.', s: 'Check the new price list against the stock on your shelves and the bills you print today.' },
    hi: { title: 'NPPA ने 35 दवाओं के दाम घटाए: केमिस्ट आज क्या बदलें', description: 'ख़बर के अनुसार NPPA ने 35 दवाओं के नए दाम तय किए हैं। मेडिकल स्टोर आज अपनी शेल्फ़ और बिल में क्या देखें, यहाँ पढ़ें।', s: 'आज नई क़ीमत की सूची को अपनी शेल्फ़ के स्टॉक और बिल से मिला लीजिए।' },
    bn: { title: 'NPPA ৩৫টি ওষুধের দাম কমাল: দোকান আজ কী বদলাবে', description: 'খবর অনুযায়ী NPPA ৩৫টি ওষুধের নতুন দাম ঠিক করেছে। মেডিক্যাল দোকান আজ তাক আর বিলে কী দেখবে, এখানে পড়ুন।', s: 'আজ নতুন দামের তালিকা দোকানের স্টক আর বিলের সঙ্গে মিলিয়ে নিন।' },
  }[lang];
  return {
    title: w.title,
    description: w.description,
    intro: `${w.s} ${w.s}`,
    sections: [
      { heading: lang === 'en' ? 'What happened' : lang === 'hi' ? 'क्या हुआ' : 'কী হয়েছে', paragraphs: say(4, say(4, w.s).join(' ')), points: [] },
      { heading: lang === 'en' ? 'What to do today' : lang === 'hi' ? 'आज क्या करें' : 'আজ কী করবেন', paragraphs: say(2, say(3, w.s).join(' ')), points: say(3, w.s) },
    ],
    takeaway: w.s,
    ...over,
  };
};
const answer = (over: Record<string, unknown> = {}) => ({ skip: false, why: '', pick: 1, slug: 'NPPA cuts prices of 35 medicines!', tags: ['nppa', 'Prices', 'news'], en: written('en'), hi: written('hi'), bn: written('bn'), ...over });

async function main() {
  const feed: { items: Item[]; fail: boolean; asked: string[] } = { items: [], fail: false, asked: [] };
  const news = createServer((req, res) => {
    feed.asked.push(new URL(req.url ?? '/', 'http://x').searchParams.get('q') ?? '');
    if (feed.fail) {
      res.writeHead(503).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/rss+xml' }).end(rss(feed.items));
  });
  await new Promise<void>((ok) => news.listen(0, '127.0.0.1', ok));
  const port = (news.address() as { port: number }).port;
  process.env.NEWS_BASE_URL = `http://127.0.0.1:${String(port)}`;
  const fake = await startFakeClaude();
  process.env.AI_BASE_URL = fake.url;
  const h = await startHarness();
  const sharp = (await import('sharp')).default;
  const { AdminUserModel, AdminAuditModel } = await import('../src/modules/admin/admin.model.js');
  const { BlogPostModel, BlogImageModel, BlogAutoRunModel, BlogCategoryModel, BlogSettingModel } = await import('../src/modules/blog/blog.model.js');
  const { EmailJobModel } = await import('../src/services/mail-queue.js');
  const { SignalModel } = await import('../src/services/monitor.js');
  const auto = await import('../src/modules/blog/blog-auto.js');
  const { parseFeed } = await import('../src/modules/blog/news.js');
  const { totpAt } = await import('../src/utils/totp.js');
  const login = async (email: string) => {
    const c = h.client({ origin: 'http://localhost:3001' });
    await h.seedOtp(email, '135790', 'admin');
    const s = data<{ secret?: string }>(await c.post('/admin/auth/verify', { email, otp: '135790' })).secret ?? '';
    await c.post('/admin/auth/totp', { code: totpAt(s, Math.floor(Date.now() / 30_000)) });
    return c;
  };
  await AdminUserModel.create([{ email: 'root@auto.test', name: 'Root', role: 'super' }, { email: 'viewer@auto.test', name: 'Vik', role: 'viewer' }]);
  const root = await login('root@auto.test');
  const viewer = await login('viewer@auto.test');
  const pub = h.client({ origin: 'http://localhost:3000' });
  // 07:30 IST on a given day.
  const morning = (day: string) => new Date(`${day}T07:30:00+05:30`);
  const runOf = (day: string) => BlogAutoRunModel.findOne({ day }).lean();
  const write = (day: string, by = 'Root') => auto.writeToday(by, morning(day));

  section('1. The news feed is read safely');
  const t0 = morning('2026-12-14');
  const parsed = parseFeed(rss([{ title: 'Price cut &amp; &quot;new&quot; list &#8377;10', source: 'The Hindu', url: 'https://news.example/a', at: t0 }, { title: 'No link', source: 'X', url: 'javascript:alert(1)', at: t0 }]), 'NPPA');
  check('a headline loses its " - Publisher" tail; entities decode; a link that is not https is dropped', parsed.length === 1 && parsed[0]?.title === 'Price cut & "new" list ₹10' && parsed[0].source === 'The Hindu', JSON.stringify(parsed));
  check('the slug: small letters and dashes, 8 words at most, the day at its end', auto.slugOf('NPPA cuts prices of 35 medicines!', '2026-12-14') === 'nppa-cuts-prices-of-35-medicines-2026-12-14' && auto.slugOf('!!', '2026-12-14') === 'medical-store-news-2026-12-14');

  section('1b. A settings row saved before the daily post existed (ads only)');
  await BlogSettingModel.collection.insertOne({ _id: 'blog' as never, adsOn: true, adClient: 'ca-pub-1234567890123456', slotList: '', slotArticle: '' });
  check('the card opens: off, with the usual times and topics', (await viewer.get('/admin/blog/auto')).status === 200);
  check('the scheduler’s minute passes quietly', (await auto.autoTick('12:00', morning('2027-01-01')).catch(() => 'broke')) === false);

  section('2. Settings: every admin reads, the super admin changes, with a reason');
  const first = data<{ autoOn: boolean; autoAt: string; autoPublishAt: string; autoBudgetUsd: number; autoTopics: string[]; ready: boolean; model: string }>(await viewer.get('/admin/blog/auto'));
  check('out of the box: off, written 07:30, live 09:00, $5 a month, 10 topics, no AI key yet', !first.autoOn && first.autoAt === '07:30' && first.autoPublishAt === '09:00' && first.autoBudgetUsd === 5 && first.autoTopics.length === 10 && !first.ready, JSON.stringify(first));
  const body = { autoOn: true, autoAt: '07:30', autoPublishAt: '09:00', autoBudgetUsd: 3, autoTopics: ['NPPA medicine price', 'UPI down'], reason: 'start the daily news post' };
  check('a viewer cannot change it → 403', (await viewer.put('/admin/blog/auto', body)).status === 403);
  check('going live before the writing time → 422', (await root.put('/admin/blog/auto', { ...body, autoPublishAt: '07:00' })).status === 422);
  check('a time that is not hh:mm → 422', (await root.put('/admin/blog/auto', { ...body, autoAt: '7.30' })).status === 422);
  check('no reason → 422', (await root.put('/admin/blog/auto', { ...body, reason: '' })).status === 422);
  const saved = await root.put('/admin/blog/auto', body);
  check('the super admin turns it on — audited with the reason', saved.status === 200 && data<{ autoOn: boolean }>(saved).autoOn && Boolean(await AdminAuditModel.exists({ action: 'blog_auto', reason: 'start the daily news post' })), code(saved));

  section('3. No AI key → no post, the admins are told');
  feed.items = [{ title: 'NPPA cuts retail prices of 35 formulations', source: 'The Hindu', url: 'https://news.example/nppa-35', at: new Date(t0.getTime() - 3 * H) }];
  const nokey = await write('2026-12-13');
  check('failed: “No Claude key — add it under AI”; nothing on the blog', nokey?.status === 'failed' && nokey.why.includes('No Claude key') && (await BlogPostModel.countDocuments({})) === 0, JSON.stringify(nokey));
  check('…the super admins get “No post today”', Boolean(await EmailJobModel.exists({ kind: 'blog_auto', to: 'root@auto.test', subject: { $regex: 'no post today' } })));
  await root.put('/admin/ai/key', { apiKey: fake.key, reason: 'new key from Anthropic console' });

  section('4. A day’s post: news → AI → checked → live at 09:00 in three languages');
  feed.items = [
    { title: 'NPPA cuts retail prices of 35 formulations', source: 'The Hindu', url: 'https://news.example/nppa-35', at: new Date(t0.getTime() - 3 * H) },
    { title: 'UPI services down for two hours across banks', source: 'Mint', url: 'https://news.example/upi', at: new Date(t0.getTime() - 5 * H) },
    { title: 'Old story from last week', source: 'Old Times', url: 'https://news.example/old', at: new Date(t0.getTime() - 72 * H) },
  ];
  fake.queue.push({ say: JSON.stringify(answer()), input: 2500, output: 9000 });
  const seen = fake.seen.length;
  const r1 = await write('2026-12-14');
  const ask = fake.seen[seen];
  const prompt = JSON.stringify(ask?.messages ?? []);
  check('both topics were searched, for the last day only', feed.asked.includes('NPPA medicine price when:1d') && feed.asked.includes('UPI down when:1d'), JSON.stringify(feed.asked.slice(-2)));
  check('the AI gets each headline once (both topics returned them), numbered, and never the 3-day-old one', prompt.includes('1. [') && prompt.includes('NPPA cuts retail prices of 35 formulations') && (prompt.match(/NPPA cuts retail prices/g) ?? []).length === 1 && !prompt.includes('Old story'), prompt.slice(0, 300));
  check('…on the admin’s model (Haiku 5.5), with a JSON schema and 16,000 output tokens at most', ask?.model === 'claude-haiku-5-5' && ask.schema && ask.maxTokens === 16_000 && ask.system.includes('Never give medical advice'));
  check('the day is done: slug from the AI, cleaned, with the day', r1?.status === 'done' && r1.slug === 'nppa-cuts-prices-of-35-medicines-2026-12-14' && r1.headline === 'NPPA cuts retail prices of 35 formulations', JSON.stringify(r1));
  const posts = await BlogPostModel.find({ slug: r1?.slug }).lean();
  const en = posts.find((p) => p.lang === 'en');
  check('three posts — English, Hindi, Bengali — published, all at 09:00 IST, by the news desk', posts.length === 3 && posts.every((p) => p.status === 'published' && p.auto && p.author === auto.AUTO_AUTHOR && p.publishedAt?.toISOString() === new Date('2026-12-14T09:00:00+05:30').toISOString()), JSON.stringify(posts.map((p) => [p.lang, p.publishedAt])));
  const enText = JSON.stringify(en?.content);
  check('the end of each post links the source and says it is not medical advice (code adds it, not the AI)', posts.every((p) => JSON.stringify(p.content).includes('"href":"https://news.example/nppa-35"')) && enText.includes('This post is based on news from The Hindu') && enText.includes('not medical advice') && JSON.stringify(posts.find((p) => p.lang === 'hi')?.content).includes('डॉक्टरी सलाह नहीं'));
  check('the source is kept on the post; tags: news first, cleaned, once each', en?.source?.url === 'https://news.example/nppa-35' && JSON.stringify(en.tags) === '["news","nppa","prices"]', JSON.stringify(en?.tags));
  const cat = await BlogCategoryModel.findOne({ slug: 'news' }).lean();
  check('the “Market news” category is made once, named in Hindi and Bengali too', cat?.names.hi === 'बाज़ार की ख़बर' && posts.every((p) => String(p.categoryId) === String(cat._id)));
  const pic = await BlogImageModel.findById(en?.coverId).lean();
  const meta = pic ? await sharp(Buffer.from(pic.data.buffer)).metadata() : null;
  check('a cover is drawn by code: one 1200 × 630 WebP for the three, each with its own alt text', meta?.format === 'webp' && meta.width === 1200 && meta.height === 630 && posts.every((p) => String(p.coverId) === String(en?.coverId) && p.coverAlt === p.title), JSON.stringify(meta && { f: meta.format, w: meta.width }));
  const costPaise = Math.ceil(((2500 * 0.1 + 9000 * 0.5) / 1_000_000) * 88 * 100);
  check(`the cost is kept: (2,500 × $0.10 + 9,000 × $0.50) / 1M × ₹88 = ${String(costPaise)} paise`, r1?.costPaise === costPaise && r1.inputTokens === 2500 && r1.outputTokens === 9000, String(r1?.costPaise));
  const mail = await EmailJobModel.findOne({ kind: 'blog_auto', subject: { $regex: 'today: NPPA' } }).lean();
  check('the super admins get the title, the link and how to take it down', Boolean(mail?.text.includes('/blog/nppa-cuts-prices-of-35-medicines-2026-12-14') && mail.text.includes('Take down')), mail?.subject ?? '');

  section('5. Live only at its time, then on the public blog');
  check('before 09:00 the public does not see it', (await pub.get(`/blog/posts/en/${r1?.slug ?? ''}`)).status === (Date.now() < new Date('2026-12-14T09:00:00+05:30').getTime() ? 404 : 200));
  await BlogPostModel.updateMany({ slug: r1?.slug }, { $set: { publishedAt: new Date(Date.now() - 60_000) } });
  const live = await pub.get(`/blog/posts/hi/${r1?.slug ?? ''}`);
  check('once its time comes, the Hindi post is live with English and Bengali beside it', live.status === 200 && data<{ translations: { lang: string }[] }>(live).translations.length === 2, code(live));

  section('6. Days with nothing to post');
  feed.items = [{ title: 'NPPA cuts retail prices of 35 formulations', source: 'The Hindu', url: 'https://news.example/nppa-35', at: new Date(morning('2026-12-15').getTime() - 3 * H) }];
  const r2 = await write('2026-12-15');
  check('only news already posted → skipped, the AI never asked (no cost)', r2?.status === 'skipped' && r2.why.includes('No new news') && r2.costPaise === 0, JSON.stringify(r2));
  feed.items = [{ title: 'Cricket team wins the series', source: 'Sports Daily', url: 'https://news.example/cricket', at: new Date(morning('2026-12-16').getTime() - 2 * H) }];
  fake.queue.push({ say: JSON.stringify(answer({ skip: true, why: 'only sports news today' })), input: 900, output: 80 });
  const r3 = await write('2026-12-16');
  check('the AI finds nothing for shops → skipped with its reason; the call is still paid', r3?.status === 'skipped' && r3.why.includes('only sports news') && r3.costPaise > 0, JSON.stringify(r3));
  feed.fail = true;
  const r4 = await write('2026-12-17');
  check('the news cannot be reached → skipped, nothing posted', r4?.status === 'skipped' && (await BlogPostModel.countDocuments({})) === 3, JSON.stringify(r4));
  feed.fail = false;

  section('7. The checks: what the AI writes wrong never goes live');
  const fresh = (day: string, n: number) => [{ title: `CDSCO flags ${String(n)} drug samples as not of standard quality`, source: 'PTI', url: `https://news.example/cdsco-${String(n)}`, at: new Date(morning(day).getTime() - 2 * H) }];
  const bad = async (day: string, n: number, over: Record<string, unknown>, why: string, label: string) => {
    feed.items = fresh(day, n);
    fake.queue.push({ say: JSON.stringify(answer(over)), input: 2000, output: 8000 });
    const r = await write(day);
    check(label, r?.status === 'failed' && r.why.includes(why) && (await BlogPostModel.countDocuments({})) === 3, JSON.stringify(r?.why));
  };
  await bad('2026-12-18', 1, { hi: written('en') }, 'not written in Hindi', 'the Hindi post in English letters → failed, nothing posted');
  await bad('2026-12-19', 2, { en: written('en', { takeaway: 'Take 2 tablets after food.' }) }, 'dose advice', 'a dose (“take 2 tablets”) → failed');
  await bad('2026-12-20', 3, { pick: 7 }, 'not on the list', 'a headline number not on the list → failed');
  await bad('2026-12-21', 4, { bn: written('bn', { sections: [{ heading: 'ছোট', paragraphs: ['খুব ছোট লেখা।'], points: [] }], intro: 'খুব ছোট।', takeaway: '' }) }, 'words', 'too few words → failed');
  await bad('2026-12-22', 5, { en: written('en', { title: 'Short' }) }, 'title', 'a 5-letter title → failed');
  await bad('2026-12-11', 12, { en: written('en', { intro: 'In today’s fast-paced world, every chemist must delve into what this price list means for the shop.' }) }, 'machine-written', 'machine words (“In today’s world”, “delve”) → failed, never live');
  feed.items = fresh('2026-12-23', 6);
  fake.queue.push({ text: 'not json at all' });
  const r5 = await write('2026-12-23');
  check('an answer that is not JSON → failed', r5?.status === 'failed', JSON.stringify(r5?.why));
  fake.queue.push({ status: 500, type: 'api_error' }, { status: 500, type: 'api_error' });
  feed.items = fresh('2026-12-24', 7);
  const r6 = await write('2026-12-24');
  check('the AI down → failed, “could not be reached”, the monitor told', r6?.status === 'failed' && r6.why.includes('could not be reached') && Boolean(await SignalModel.exists({ kind: 'ai_fail' })), JSON.stringify(r6?.why));
  const tries = await EmailJobModel.countDocuments({ kind: 'blog_auto', subject: { $regex: 'no post today' } });
  check('each failed day emails the admins; skipped days do not', tries === 9, String(tries));

  section('8. A failed day can be tried again by hand');
  feed.items = fresh('2026-12-24', 8);
  fake.queue.push({ say: JSON.stringify(answer()), input: 2000, output: 8000 });
  const again = await write('2026-12-24');
  check('the same day, tried again → written; both tries’ cost kept on the day', again?.status === 'done' && again.costPaise > costPaise / 2 && again.inputTokens === 2000, JSON.stringify(again));
  check('its address carries its own day', again?.slug === 'nppa-cuts-prices-of-35-medicines-2026-12-24');
  check('the scheduler never retries a failed day', (await auto.writeToday('auto', morning('2026-12-23'))) === null);

  section('9. The monthly AI limit');
  await BlogAutoRunModel.create({ day: '2026-12-25', status: 'done', by: 'Root', costPaise: 3 * 88 * 100 });
  feed.items = fresh('2026-12-26', 9);
  const asked = fake.seen.length;
  const r7 = await write('2026-12-26');
  check('$3 used this month → skipped “limit … used up”, the AI not asked', r7?.status === 'skipped' && r7.why.includes('used up') && fake.seen.length === asked, JSON.stringify(r7?.why));
  feed.items = fresh('2027-01-01', 10);
  fake.queue.push({ say: JSON.stringify(answer()), input: 2000, output: 8000 });
  check('a new month starts afresh', (await write('2027-01-01'))?.status === 'done');

  section('10. The scheduler: on, after the writing time, once');
  check('before 07:30 → nothing', !(await auto.autoTick('07:29', morning('2027-01-02'))));
  check('a day already tried → nothing', !(await auto.autoTick('08:00', morning('2027-01-01'))));
  await root.put('/admin/blog/auto', { ...body, autoOn: false, reason: 'pause it for now' });
  check('off → nothing, and writeToday by “auto” does nothing', !(await auto.autoTick('08:00', morning('2027-01-02'))) && (await auto.writeToday('auto', morning('2027-01-02'))) === null);
  await root.put('/admin/blog/auto', { ...body, reason: 'back on' });
  feed.items = fresh('2027-01-02', 11);
  fake.queue.push({ say: JSON.stringify(answer()), input: 2000, output: 8000 });
  check('on, at 07:30 → it starts', await auto.autoTick('07:30', morning('2027-01-02')));
  for (let i = 0; i < 100 && (await runOf('2027-01-02'))?.status !== 'done'; i++) await new Promise((ok) => setTimeout(ok, 100));
  check('…and the day is written by “auto”', (await runOf('2027-01-02'))?.by === 'auto' && (await runOf('2027-01-02'))?.status === 'done');

  section('11. Take down: all three languages off the blog at once');
  const view = data<{ runs: { id: string; day: string; status: string }[]; spentUsd: number }>(await viewer.get('/admin/blog/auto'));
  const run = view.runs.find((r) => r.day === '2026-12-14');
  check('the card lists the days, newest first, and this month’s AI cost', view.runs[0]?.day === '2027-01-02' && Boolean(run) && view.spentUsd >= 0, JSON.stringify(view.runs.slice(0, 2)));
  check('a viewer cannot take it down → 403', (await viewer.post(`/admin/blog/auto/runs/${run?.id ?? ''}/takedown`, { reason: 'wrong facts in it' })).status === 403);
  const down = await root.post(`/admin/blog/auto/runs/${run?.id ?? ''}/takedown`, { reason: 'wrong facts in it' });
  check('taken down: the three posts are drafts, the day says who and why, audited', down.status === 200 && data<{ posts: number }>(down).posts === 3 && (await BlogPostModel.countDocuments({ slug: r1?.slug, status: 'draft' })) === 3 && (await runOf('2026-12-14'))?.why.includes('Taken down by Root') === true && Boolean(await AdminAuditModel.exists({ action: 'blog_auto_takedown' })), code(down));
  check('…off the public blog', (await pub.get(`/blog/posts/hi/${r1?.slug ?? ''}`)).status === 404);
  check('a day with nothing live → 409', (await root.post(`/admin/blog/auto/runs/${run?.id ?? ''}/takedown`, { reason: 'wrong facts in it' })).status === 409);

  section('12. More posts on a day, by hand: three at most');
  const more = async (n: number) => {
    feed.items = fresh('2027-01-05', 20 + n);
    fake.queue.push({ say: JSON.stringify(answer()), input: 2000, output: 8000 });
    return write('2027-01-05');
  };
  const m1 = await more(1);
  const m2 = await more(2);
  const m3 = await more(3);
  check('three by hand the same day → three written, each its own address and news', [m1, m2, m3].every((r) => r?.status === 'done') && m1?.slug === 'nppa-cuts-prices-of-35-medicines-2027-01-05' && m2?.slug === `${m1.slug}-2` && m3?.slug === `${m1.slug}-3` && new Set([m1.source?.url, m2.source?.url, m3.source?.url]).size === 3, JSON.stringify([m1?.slug, m2?.slug, m3?.slug]));
  check('…kept as 2027-01-05, 2027-01-05~2, 2027-01-05~3', m1?.day === '2027-01-05' && m2?.day === '2027-01-05~2' && m3?.day === '2027-01-05~3');
  check('a fourth → 409 “3 posts are already written today”', await write('2027-01-05').then(() => false, (e: unknown) => (e as { status?: number; message?: string }).status === 409 && String((e as { message?: string }).message).includes('3 posts')));
  check('the scheduler adds none: the day is taken', !(await auto.autoTick('08:00', morning('2027-01-05'))));
  const cardDay = data<{ runs: { day: string }[] }>(await viewer.get('/admin/blog/auto')).runs.filter((r) => r.day === '2027-01-05').length;
  check('the card shows all three under the plain day', cardDay === 3, String(cardDay));
  await BlogAutoRunModel.collection.insertOne({ day: '2027-01-06', status: 'running', by: 'Root', costPaise: 0, createdAt: morning('2027-01-06'), updatedAt: morning('2027-01-06') });
  feed.items = fresh('2027-01-06', 30);
  check('while one is being written, another by hand → 409', await write('2027-01-06').then(() => false, (e: unknown) => (e as { status?: number }).status === 409));
  check('…one stuck over 15 minutes is taken over', (await auto.writeToday('Root', new Date(morning('2027-01-06').getTime() + 16 * 60_000)).catch(() => null))?.day === '2027-01-06');

  section('13. A post already live today: the scheduler stands aside');
  await BlogPostModel.updateMany({ slug: m1?.slug }, { $set: { publishedAt: new Date(morning('2027-01-07').getTime() - H) } });
  const before = fake.seen.length;
  const r8 = await auto.writeToday('auto', morning('2027-01-07'));
  check('skipped “A post already went live today”; the AI not asked, nothing spent', r8?.status === 'skipped' && r8.why.includes('already went live') && r8.costPaise === 0 && fake.seen.length === before, JSON.stringify(r8?.why));
  feed.items = fresh('2027-01-07', 40);
  fake.queue.push({ say: JSON.stringify(answer()), input: 2000, output: 8000 });
  check('…but a super admin may still write one by hand', (await write('2027-01-07'))?.status === 'done');

  await fake.close();
  await new Promise<void>((ok) => news.close(() => { ok(); }));
  finish();
}

main().catch(crash);
