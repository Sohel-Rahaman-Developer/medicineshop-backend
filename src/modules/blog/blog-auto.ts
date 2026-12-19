import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { AppError } from '../../core/errors';
import { inTransaction } from '../../core/transaction';
import { blogAutoEmail } from '../../services/email-templates';
import { GeminiError, generate, schemaFor, textOf, usageOf } from '../../services/gemini';
import { queueMail } from '../../services/mail-queue';
import { signal } from '../../services/monitor';
import { istIsoDay, istMonth } from '../../utils/date';
import type { AdminActor } from '../admin/admin-auth';
import { adminEmails } from '../admin/admin-inbox';
import { log } from '../admin/admin.service';
import { costOf, type Usage } from '../ask/ask-ai';
import { aiSettings, apiKey, onFreeTier, priceOf, providerOf, readyFor } from '../ai/ai-settings';
import { AI_MODELS, type AiModelId } from '../ai/ai.model';
import { outOfCredit } from '../ai/credits';
import { paise } from '../ai/guard';
import { cleanDoc, plainText, wordCount, type DocNode } from './blog.doc';
import { drawCover } from './cover';
import { BLOG_LANGS, BlogAutoRunModel, BlogCategoryModel, BlogImageModel, BlogPostModel, BlogSettingModel, type BlogAutoRun, type BlogLang } from './blog.model';
import { DEFAULT_TOPICS, todaysNews, type NewsItem } from './news';

// D126: the daily news post — today's news that matters at a medical store's counter, written by the platform's AI in
// English, Hindi and Bengali, live at the set time with no one in between. Code, not the AI, checks it and links the source.

const WRITE_IN = 8000;
const WRITE_OUT = 16_000;
const RECENT = 30;
const STUCK_MS = 15 * 60_000;
export const AUTO_AUTHOR = 'MedBox24 news desk';

const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Like 07:30');
export const autoSchema = z
  .object({
    autoOn: z.boolean(),
    autoAt: time,
    autoPublishAt: time,
    autoBudgetUsd: z.number().min(0.5).max(200),
    autoTopics: z.array(z.string().trim().min(3).max(60)).min(1, 'Keep at least one topic').max(20),
    reason: z.string().trim().min(5, 'Say why (5 letters at least)').max(300),
  })
  .strict()
  .refine((a) => a.autoPublishAt >= a.autoAt, { error: 'Publish at or after the writing time', path: ['autoPublishAt'] });
export type AutoInput = z.infer<typeof autoSchema>;

const section = z.object({ heading: z.string(), paragraphs: z.array(z.string()), points: z.array(z.string()) });
const written = z.object({ title: z.string(), description: z.string(), intro: z.string(), sections: z.array(section), takeaway: z.string() });
const aiSchema = z.object({ skip: z.boolean(), why: z.string(), pick: z.number(), slug: z.string(), tags: z.array(z.string()), en: written, hi: written, bn: written });
type Written = z.infer<typeof written>;
type Answer = z.infer<typeof aiSchema>;

const SYSTEM = `You write the daily news post for the blog of MedBox24, billing and stock software for medical stores (pharmacies) in India. The readers are pharmacy owners and their staff.

You get today's headlines (numbered) and the titles of recent posts.
1. Pick ONE headline that matters to a medical store owner today: medicine prices (NPPA), drug alerts or not-of-standard-quality lists (CDSCO), bans, GST or rules for chemists, a payment or WhatsApp outage that hits billing, an illness rising that changes what sells. Never pick a subject a recent post already covered. When none fits, set skip true and say why in "why" (then the posts may be empty).
2. Write about it for the shop owner: what happened, why it matters at the counter, and what the shop can do today (check stock and batches, tell customers, keep bills, take cash or another payment mode, and so on).

Rules:
- Only facts the headline gives. Never invent numbers, names, dates, quotes or batch lists; when the headline is short, write less. Say "according to <source>" for the news itself.
- Never give medical advice: no doses, no which medicine for what, no cure claims. Health questions go to a doctor.
- No hype, no clickbait, no emojis. Name MedBox24 at most once, only where it plainly helps, never as an advert.
- en: plain Indian English. hi: simple Hindi in Devanagari. bn: simple Bengali in Bengali script. The same facts in all three; brand and medicine names, GST, UPI, NPPA, CDSCO stay in English letters.

Voice — it must read like a person wrote it, not a machine:
- Write like an experienced chemist talking to another shop owner over tea: "you", "your counter", "your distributor". Mix short sentences with longer ones. Start with the news itself, not with a general line about the world or the industry.
- Show the counter: what a customer may ask, what the staff should say, what to check in the rack or the purchase file. These are examples of what may happen, never claims about the news.
- Headings are what an owner would ask ("What changes at the counter?"), not labels ("Impact Analysis").
- Never use these: delve, fast-paced, ever-evolving, landscape, navigate, in conclusion, it is important to note, game-changer, unlock, tapestry, realm, crucial, seamless, robust, leverage. No "In today's world". No closing line that repeats the post.
- hi: the Hindi people speak at a shop (दवा, ग्राहक, बिल, स्टॉक, रेट), never bookish words (औषधि विक्रेता, उपभोक्ता). bn: everyday spoken Bengali (চলিত ভাষা), never formal সাধু ভাষা. Write each language for its reader; never a word-for-word translation.
- title: 40 to 90 characters, the news said plainly. description: 110 to 160 characters.
- intro: 2 or 3 sentences. 2 to 4 sections, each a heading, 1 to 3 short paragraphs and up to 5 points (points may be empty). takeaway: one sentence.
- English: 350 to 600 words in all.
- slug: English, small letters and dashes, 3 to 8 words, no date.
- tags: 2 to 5 short English words in small letters.
- pick: the headline's number.`;

/** Fixed words at the end of every post: the source and what the post is not. */
const FOOT: Record<BlogLang, { source: string; from: (s: string) => string; not: string }> = {
  en: { source: 'Source', from: (s) => `This post is based on news from ${s}: `, not: 'This is news for medical store owners, not medical advice. Check the source and official notices before you act.' },
  hi: { source: 'स्रोत', from: (s) => `यह पोस्ट ${s} की ख़बर पर आधारित है: `, not: 'यह मेडिकल स्टोर मालिकों के लिए ख़बर है, डॉक्टरी सलाह नहीं। कोई कदम उठाने से पहले स्रोत और सरकारी सूचना ज़रूर देखें।' },
  bn: { source: 'সূত্র', from: (s) => `এই লেখাটি ${s}-এর খবরের ভিত্তিতে: `, not: 'এটি মেডিক্যাল দোকানের মালিকদের জন্য খবর, চিকিৎসার পরামর্শ নয়। কিছু করার আগে সূত্র ও সরকারি নোটিস দেখে নিন।' },
};
const SCRIPT: Record<BlogLang, RegExp> = { en: /[a-z]/i, hi: /[ऀ-ॿ]/u, bn: /[ঀ-৿]/u };
const MIN_WORDS: Record<BlogLang, number> = { en: 250, hi: 180, bn: 150 };
const ADVICE = /\b(take|have|give|consume)\s+(\d+|one|two|half)\s+(tablets?|capsules?|spoons?|ml|mg|doses?)\b/i;
// Words that mark a post as machine-written; one is enough to hold it back.
const MACHINE = /\b(delve|delving|fast-paced|ever-evolving|in conclusion|it is important to note|game-changer|tapestry|realm|seamless(ly)?|leverag(e|ing))\b|in today's (world|era)/i;
const NEWS_CATEGORY = { slug: 'news', names: { en: 'Market news', hi: 'बाज़ार की ख़बर', bn: 'বাজারের খবর' }, order: 0 };

const txt = (text: string): DocNode => ({ type: 'text', text });
const para = (...content: DocNode[]): DocNode => ({ type: 'paragraph', content });
const h2 = (text: string): DocNode => ({ type: 'heading', attrs: { level: 2 }, content: [txt(text)] });

/** The AI's sections as the editor's document, then the source and the not-advice line. */
export function docOf(w: Written, lang: BlogLang, news: Pick<NewsItem, 'title' | 'url' | 'source'>): DocNode {
  const f = FOOT[lang];
  const content: DocNode[] = [para(txt(w.intro.trim()))];
  for (const s of w.sections) {
    content.push(h2(s.heading.trim()));
    for (const p of s.paragraphs) if (p.trim()) content.push(para(txt(p.trim())));
    const points = s.points.map((x) => x.trim()).filter(Boolean).slice(0, 6);
    if (points.length) content.push({ type: 'bulletList', content: points.map((x) => ({ type: 'listItem', content: [para(txt(x))] })) });
  }
  if (w.takeaway.trim()) content.push(para({ type: 'text', text: w.takeaway.trim(), marks: [{ type: 'bold' }] }));
  content.push(h2(f.source));
  content.push(para(txt(f.from(news.source)), { type: 'text', text: news.title, marks: [{ type: 'link', attrs: { href: news.url } }] }));
  content.push(para({ type: 'text', text: f.not, marks: [{ type: 'italic' }] }));
  return cleanDoc({ type: 'doc', content });
}

const clip = (s: string, max: number) => {
  const t = s.replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max - 1);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(' '), max - 20)).trimEnd()}…`;
};

/** What makes a written post unusable, or null when it may go live. */
export function problemOf(w: Written, lang: BlogLang): string | null {
  const title = w.title.trim();
  const all = [w.intro, ...w.sections.flatMap((s) => [s.heading, ...s.paragraphs, ...s.points]), w.takeaway].join(' ');
  if (title.length < 10 || title.length > 110) return `${lang}: the title is ${String(title.length)} letters`;
  if (w.description.trim().length < 50) return `${lang}: the summary is too short`;
  if (!w.sections.length || w.sections.length > 6) return `${lang}: ${String(w.sections.length)} sections`;
  if (!SCRIPT[lang].test(title) || !SCRIPT[lang].test(w.intro)) return `${lang}: not written in ${lang === 'hi' ? 'Hindi' : lang === 'bn' ? 'Bengali' : 'English'}`;
  if (wordCount(all) < MIN_WORDS[lang]) return `${lang}: only ${String(wordCount(all))} words`;
  if (ADVICE.test(all)) return `${lang}: reads like dose advice`;
  const machine = MACHINE.exec(`${title} ${w.description} ${all}`.replace(/[’‘]/g, "'"));
  if (machine) return `${lang}: reads machine-written (“${machine[0]}”)`;
  return null;
}

export const slugOf = (raw: string, day: string) => {
  const base = raw.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').split('-').slice(0, 8).join('-').slice(0, 60).replace(/-+$/, '');
  return `${base.length >= 3 ? base : 'medical-store-news'}-${day}`;
};

/** Today at hh:mm IST. */
const atIst = (day: string, hhmm: string) => new Date(`${day}T${hhmm}:00+05:30`);

export async function autoSettings() {
  const s = await BlogSettingModel.findById('blog').lean();
  // A row saved for ads before D126 has none of the auto fields: lean() fills no defaults.
  const topics: string[] | undefined = s?.autoTopics;
  return { autoOn: s?.autoOn ?? false, autoAt: s?.autoAt ?? '07:30', autoPublishAt: s?.autoPublishAt ?? '09:00', autoBudgetUsd: s?.autoBudgetUsd ?? 5, autoTopics: topics?.length ? topics : DEFAULT_TOPICS, autoBy: s?.autoBy ?? null, autoUpdatedAt: s?.autoUpdatedAt ?? null };
}

/** This IST month's cost of the daily post, in paise. */
async function spentPaise(now: Date) {
  const month = istMonth(now);
  const [r] = await BlogAutoRunModel.aggregate<{ paise: number }>([{ $match: { day: { $regex: `^${month}` } } }, { $group: { _id: null, paise: { $sum: '$costPaise' } } }]);
  return r?.paise ?? 0;
}

const runOut = (r: BlogAutoRun) => ({ id: String(r._id), day: dayOfKey(r.day), status: r.status, by: r.by, model: r.model in AI_MODELS ? AI_MODELS[r.model as AiModelId].name : r.model, news: r.news, headline: r.headline, source: r.source, slug: r.slug, title: r.title, publishAt: r.publishAt, why: r.why, costPaise: r.costPaise, at: r.createdAt });

/** The console's card: settings, AI ready or not, this month's cost and the last 30 days. */
export async function autoOverview(now = new Date()) {
  const [set, s, runs, spent] = await Promise.all([autoSettings(), aiSettings(now), BlogAutoRunModel.find({}).sort({ createdAt: -1 }).limit(30).lean<BlogAutoRun[]>(), spentPaise(now)]);
  return { ...set, today: istIsoDay(now), defaults: DEFAULT_TOPICS, model: AI_MODELS[s.chat.model].name, ready: readyFor(s, s.chat.model), spentUsd: Math.round((spent / 100 / s.usdInr) * 1000) / 1000, runs: runs.map(runOut) };
}

export async function saveAuto(a: AdminActor, input: AutoInput, ip?: string, now = new Date()) {
  const { reason, ...set } = input;
  const topics = [...new Set(set.autoTopics)];
  await BlogSettingModel.updateOne({ _id: 'blog' }, { $set: { ...set, autoTopics: topics, autoBy: a.name, autoUpdatedAt: now } }, { upsert: true });
  await log(a, 'blog_auto', reason, `${set.autoOn ? 'turned on' : 'turned off'} the daily news post (write ${set.autoAt}, live ${set.autoPublishAt}, $${String(set.autoBudgetUsd)} a month, ${String(topics.length)} topics)`, undefined, undefined, ip);
  return autoOverview(now);
}

async function askClaude(user: string, model: AiModelId, key: string) {
  const client = new Anthropic({ apiKey: key, baseURL: env.AI_BASE_URL, maxRetries: 1, timeout: 180_000 });
  const msg = await client.messages.create({
    model,
    max_tokens: WRITE_OUT,
    system: SYSTEM,
    output_config: { ...(AI_MODELS[model].effort ? { effort: 'low' as const } : {}), format: { type: 'json_schema', schema: z.toJSONSchema(aiSchema) } },
    messages: [{ role: 'user', content: user }],
  });
  const usage: Usage = { input: msg.usage.input_tokens, output: msg.usage.output_tokens, cacheRead: msg.usage.cache_read_input_tokens ?? 0, cacheWrite: msg.usage.cache_creation_input_tokens ?? 0 };
  if (msg.stop_reason === 'refusal' || msg.stop_reason === 'max_tokens') return { usage, error: `The AI stopped (${msg.stop_reason})` };
  return { usage, raw: msg.content.map((b) => (b.type === 'text' ? b.text : '')).join('') };
}

async function askGemini(user: string, model: AiModelId, key: string) {
  const r = await generate(key, model, {
    systemInstruction: { parts: [{ text: SYSTEM }] },
    contents: [{ role: 'user', parts: [{ text: user }] }],
    generationConfig: { maxOutputTokens: WRITE_OUT, responseMimeType: 'application/json', responseJsonSchema: schemaFor(z.toJSONSchema(aiSchema)), thinkingConfig: { thinkingLevel: 'low' } },
  }, { timeoutMs: 180_000, retries: 1 });
  const u = usageOf(r);
  const usage: Usage = { input: u.input, output: u.output, cacheRead: u.cacheRead, cacheWrite: 0 };
  const c = r.candidates?.[0];
  if (r.promptFeedback?.blockReason || !c || (c.finishReason && c.finishReason !== 'STOP')) return { usage, error: 'The AI stopped' };
  return { usage, raw: textOf(c.content) };
}

function parseAnswer(raw: string): Answer | null {
  try {
    const p = aiSchema.safeParse(JSON.parse(raw));
    return p.success ? p.data : null;
  } catch {
    return null;
  }
}

const hoursAgo = (at: Date, now: Date) => Math.max(0, Math.round((now.getTime() - at.getTime()) / 3_600_000));

/** The scheduler writes one a day; a super admin may add more by hand, up to this many a day in all. */
export const MOST_A_DAY = 3;
const slotKey = (day: string, n: number) => (n === 1 ? day : `${day}~${String(n)}`);
export const dayOfKey = (key: string) => key.slice(0, 10);

/** The first slot of the day not yet written; throws while one is being written or when all are written. */
async function freeSlot(day: string, now: Date) {
  const rows = await BlogAutoRunModel.find({ day: { $regex: `^${day}` } }).lean<BlogAutoRun[]>();
  if (rows.some((r) => r.status === 'running' && now.getTime() - r.createdAt.getTime() < STUCK_MS)) throw AppError.conflict('Today’s post is being written — wait a minute', { reason: 'RUNNING' });
  for (let n = 1; n <= MOST_A_DAY; n++) {
    const key = slotKey(day, n);
    const old = rows.find((r) => r.day === key);
    if (old?.status !== 'done') return { key, old };
  }
  throw AppError.conflict(`${String(MOST_A_DAY)} posts are already written today — that is the most a day`, { reason: 'DONE_TODAY' });
}

/** Takes a run row — the lock. A by-hand try takes the day's next slot, or replaces a failed, skipped or stuck one; never a written one. */
async function claimDay(day: string, by: string, now: Date) {
  if (by === 'auto') {
    try {
      return await BlogAutoRunModel.create({ day, status: 'running', by });
    } catch (err) {
      if ((err as { code?: number }).code !== 11000) throw err;
      return null;
    }
  }
  const { key, old } = await freeSlot(day, now);
  if (!old) {
    try {
      return await BlogAutoRunModel.create({ day: key, status: 'running', by });
    } catch (err) {
      if ((err as { code?: number }).code !== 11000) throw err;
      throw AppError.conflict('Today’s post is being written — wait a minute', { reason: 'RUNNING' });
    }
  }
  // The old row's cost stays counted: its tokens move into the new row.
  const row = await BlogAutoRunModel.findOneAndUpdate(
    { day: key, status: { $ne: 'done' }, updatedAt: old.updatedAt },
    { $set: { status: 'running', by, why: '', headline: '', title: '', slug: '', postId: null, publishAt: null, source: null } },
    { returnDocument: 'after' },
  ).lean<BlogAutoRun>();
  if (!row) throw AppError.conflict('Today’s post is being written — wait a minute', { reason: 'RUNNING' });
  return row;
}

type Finish = Partial<Pick<BlogAutoRun, 'status' | 'why' | 'model' | 'freeTier' | 'news' | 'headline' | 'source' | 'slug' | 'title' | 'postId' | 'publishAt'>> & { usage?: Usage; cost?: number; started: number };

async function finish(id: BlogAutoRun['_id'], f: Finish) {
  const { usage, cost, started, ...set } = f;
  await BlogAutoRunModel.updateOne(
    { _id: id },
    { $set: { ...set, ms: Date.now() - started }, $inc: { inputTokens: usage?.input ?? 0, outputTokens: usage?.output ?? 0, costPaise: cost ?? 0 } },
  );
  return BlogAutoRunModel.findById(id).lean<BlogAutoRun>();
}

async function tellAdmins(r: BlogAutoRun | null, usdInr: number, now: Date) {
  if (!r || (r.status !== 'done' && r.status !== 'failed')) return;
  const mail = blogAutoEmail({ status: r.status, title: r.title, why: r.why, source: r.source?.name ?? '', publishAt: r.publishAt ?? null, liveUrl: `${env.SHOP_APP_URL}/blog/${r.slug}`, costUsd: r.costPaise / 100 / usdInr });
  for (const to of await adminEmails(['super'])) await queueMail({ kind: 'blog_auto', to, ...mail }, now);
}

/** Writes today's post: once a day by the scheduler (by "auto"), or when a super admin asks. */
export async function writeToday(by: string, now = new Date()) {
  const set = await autoSettings();
  if (by === 'auto' && !set.autoOn) return null;
  const day = istIsoDay(now);
  const row = await claimDay(day, by, now);
  if (!row) return null;
  const started = Date.now();
  const s = await aiSettings(now);
  const model = s.chat.model;
  const done = async (f: Omit<Finish, 'started'>) => {
    const r = await finish(row._id, { model, freeTier: onFreeTier(s, model), ...f, started });
    await tellAdmins(r, s.usdInr, now);
    return r;
  };
  try {
    // A post written by hand (or brought in a pack) today is the day's post; the scheduler is the stand-in.
    if (by === 'auto' && (await BlogPostModel.exists({ lang: 'en', status: 'published', publishedAt: { $gte: atIst(day, '00:00'), $lte: now } }))) return await done({ status: 'skipped', why: 'A post already went live today' });
    const key = readyFor(s, model) ? await apiKey(providerOf(model)) : null;
    if (!key) return await done({ status: 'failed', why: `No ${providerOf(model) === 'google' ? 'Gemini' : 'Claude'} key — add it under AI` });
    const worst = paise(WRITE_IN, WRITE_OUT, priceOf(s, model), s.usdInr);
    const budget = set.autoBudgetUsd * s.usdInr * 100;
    if ((await spentPaise(now)) + worst > budget) return await done({ status: 'skipped', why: `This month’s AI limit for the daily post ($${String(set.autoBudgetUsd)}) is used up` });

    const used = new Set((await BlogPostModel.find({ 'source.url': { $ne: null } }).select('source').sort({ createdAt: -1 }).limit(500).lean()).map((p) => p.source?.url ?? ''));
    const news = (await todaysNews(set.autoTopics, now)).filter((n) => !used.has(n.url));
    if (!news.length) return await done({ status: 'skipped', why: 'No new news in the last 36 hours', news: 0 });
    const recent = await BlogPostModel.find({ lang: 'en' }).select('title').sort({ createdAt: -1 }).limit(RECENT).lean();
    const user = [
      `Today (IST): ${day}`,
      'Headlines:',
      ...news.map((n, i) => `${String(i + 1)}. [${n.topic}] ${n.title} — ${n.source} (${String(hoursAgo(n.at, now))} h ago)`),
      '',
      'Recent posts (never the same subject again):',
      ...(recent.length ? recent.map((p) => `- ${p.title}`) : ['- none yet']),
    ].join('\n');

    let reply: Awaited<ReturnType<typeof askClaude>>;
    try {
      reply = await (providerOf(model) === 'google' ? askGemini : askClaude)(user, model, key);
    } catch (err) {
      logger.warn({ err: err instanceof Anthropic.APIError ? { status: typeof err.status === 'number' ? err.status : null, type: err.name } : err instanceof GeminiError ? { status: err.status, type: err.kind } : String(err) }, 'Daily blog post: AI failed');
      await signal(outOfCredit(err) ? 'ai_credit_low' : 'ai_fail', now);
      return await done({ status: 'failed', why: 'The AI could not be reached', news: news.length });
    }
    const cost = costOf(reply.usage, priceOf(s, model), s.usdInr);
    const paid = { usage: reply.usage, cost, news: news.length };
    if ('error' in reply && reply.error) return await done({ ...paid, status: 'failed', why: reply.error });
    const a = parseAnswer('raw' in reply ? (reply.raw ?? '') : '');
    if (!a) return await done({ ...paid, status: 'failed', why: 'The AI answer could not be read' });
    if (a.skip) return await done({ ...paid, status: 'skipped', why: clip(`Nothing for shops today: ${a.why}`, 300) });
    const item = Number.isInteger(a.pick) ? news[a.pick - 1] : undefined;
    if (!item) return await done({ ...paid, status: 'failed', why: `The AI picked headline ${String(a.pick)}, which is not on the list` });
    const source = { name: item.source, url: item.url };
    const facts = { ...paid, headline: item.title, source };
    for (const lang of BLOG_LANGS) {
      const bad = problemOf(a[lang], lang);
      if (bad) return await done({ ...facts, status: 'failed', why: `Not posted — ${bad}` });
    }

    const cat = await BlogCategoryModel.findOneAndUpdate({ slug: NEWS_CATEGORY.slug }, { $setOnInsert: NEWS_CATEGORY }, { upsert: true, returnDocument: 'after' }).lean();
    const base = slugOf(a.slug, day);
    let slug = base;
    for (let n = 2; await BlogPostModel.exists({ slug }); n++) slug = `${base.slice(0, 76)}-${String(n)}`;
    const at = atIst(day, set.autoPublishAt);
    const publishAt = at > now ? at : now;
    const tags = [...new Set(a.tags.map((t) => t.toLowerCase().replace(/[^a-z0-9 -]/g, '').trim().slice(0, 30)).filter((t) => t.length >= 2))].slice(0, 5);
    const pic = await drawCover(clip(a.en.title, 110), item.topic, day);
    const cover = await BlogImageModel.create({ ...pic, createdBy: AUTO_AUTHOR });
    const posts = BLOG_LANGS.map((lang) => {
      const w = a[lang];
      const content = docOf(w, lang, item);
      const text = plainText(content).replace(/\s+/g, ' ').trim();
      return { slug, lang, title: clip(w.title, 110), description: clip(w.description, 170), content, text: text.slice(0, 20_000), words: wordCount(text), categoryId: cat._id, coverId: cover._id, coverAlt: clip(w.title, 140), tags: ['news', ...tags.filter((t) => t !== 'news')].slice(0, 6), author: AUTO_AUTHOR, status: 'published' as const, publishedAt: publishAt, source, auto: true, createdBy: AUTO_AUTHOR, updatedBy: AUTO_AUTHOR };
    });
    const made = await inTransaction((session) => BlogPostModel.create(posts, { session, ordered: true }));
    const en = made.find((p) => p.lang === 'en');
    return await done({ ...facts, status: 'done', why: '', slug, title: en?.title ?? '', postId: en?._id ?? null, publishAt });
  } catch (err) {
    logger.error({ err }, 'Daily blog post failed');
    await signal('job_fail', now, 'Daily blog post');
    return await done({ status: 'failed', why: 'Something broke while writing — see the server log' });
  }
}

/** The scheduler's minute: today's post once the writing time has come. Runs beside the tick. */
export async function autoTick(clock: string, now: Date) {
  const set = await autoSettings();
  if (!set.autoOn || clock < set.autoAt) return false;
  if (await BlogAutoRunModel.exists({ day: istIsoDay(now) })) return false;
  void writeToday('auto', now).catch((err: unknown) => {
    logger.error({ err }, 'Daily blog post failed');
  });
  return true;
}

/** A super admin's "Write today's post now": starts it and answers at once; the card shows it when done. */
export async function writeNow(a: AdminActor, ip?: string, now = new Date()) {
  const day = istIsoDay(now);
  const { key } = await freeSlot(day, now);
  await log(a, 'blog_auto_run', 'write today’s news post now', key === day ? 'asked for today’s news post' : 'asked for one more news post today', undefined, undefined, ip);
  void writeToday(a.name, now).catch((err: unknown) => {
    logger.error({ err }, 'Daily blog post failed');
  });
  return { day };
}

/** Takes a daily post off the blog in every language (kept as drafts), and marks the day taken down. */
export async function takeDown(a: AdminActor, runId: string, reason: string, ip?: string) {
  const r = await BlogAutoRunModel.findById(runId).lean<BlogAutoRun>();
  if (!r) throw AppError.notFound('Not found');
  if (r.status !== 'done' || !r.slug) throw AppError.conflict('Nothing of that day is on the blog', { reason: 'NOT_LIVE' });
  const res = await BlogPostModel.updateMany({ slug: r.slug, auto: true }, { $set: { status: 'draft', updatedBy: a.name } });
  await BlogAutoRunModel.updateOne({ _id: r._id }, { $set: { status: 'failed', why: `Taken down by ${a.name}: ${reason}` } });
  await log(a, 'blog_auto_takedown', reason, `took down the daily post “${r.title}” (${String(res.modifiedCount)} languages)`, undefined, undefined, ip);
  return { slug: r.slug, posts: res.modifiedCount };
}
