import { env } from '../../config/env';

// D126: the day's news for the daily post — Google News search feeds (RSS), India edition, nothing stored but the pick.

export interface NewsItem {
  title: string;
  url: string;
  source: string;
  sourceSite: string;
  at: Date;
  topic: string;
}

/** What a pharmacy owner's day turns on: prices, alerts, payments, tax, illness in season. */
export const DEFAULT_TOPICS = [
  'NPPA medicine price',
  'CDSCO drug alert',
  'not of standard quality drugs',
  'pharmacy chemist India',
  'UPI down',
  'WhatsApp down',
  'GST medicines',
  'banned fixed dose combination',
  'dengue cases India',
  'flu cases India',
];

const MAX_AGE_MS = 36 * 3_600_000;
const PER_TOPIC = 5;
const MAX_ITEMS = 40;

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
function decode(raw: string) {
  const s = raw.replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/, '$1');
  return s
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n: string) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&([a-z]+);/gi, (m, n: string) => ENTITIES[n.toLowerCase()] ?? m)
    .replace(/<[^>]*>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const TAGS = { title: /<title[^>]*>([\s\S]*?)<\/title>/, link: /<link[^>]*>([\s\S]*?)<\/link>/, pubDate: /<pubDate[^>]*>([\s\S]*?)<\/pubDate>/, source: /<source[^>]*>([\s\S]*?)<\/source>/ };
const tag = (item: string, name: keyof typeof TAGS) => {
  const m = TAGS[name].exec(item);
  return m?.[1] ? decode(m[1]) : '';
};

/** Items of one RSS feed; a headline's trailing " - Publisher" is dropped. */
export function parseFeed(xml: string, topic: string): NewsItem[] {
  const out: NewsItem[] = [];
  for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const item = m[1] ?? '';
    const source = tag(item, 'source');
    const site = /<source\s+url="([^"]+)"/.exec(item)?.[1] ?? '';
    let title = tag(item, 'title');
    if (source && title.endsWith(` - ${source}`)) title = title.slice(0, -(source.length + 3)).trim();
    const url = tag(item, 'link');
    const at = new Date(tag(item, 'pubDate'));
    if (!title || !/^https:\/\//.test(url) || Number.isNaN(at.getTime())) continue;
    out.push({ title: title.slice(0, 200), url: url.slice(0, 500), source: (source || new URL(url).hostname).slice(0, 80), sourceSite: decode(site).slice(0, 200), at, topic });
  }
  return out;
}

const feedUrl = (topic: string) => `${env.NEWS_BASE_URL ?? 'https://news.google.com'}/rss/search?q=${encodeURIComponent(`${topic} when:1d`)}&hl=en-IN&gl=IN&ceid=IN:en`;

/** The last 36 hours' news across the topics, newest first, each headline once; a feed that fails is left out. */
export async function todaysNews(topics: string[], now = new Date()): Promise<NewsItem[]> {
  const feeds = await Promise.allSettled(
    topics.map(async (t) => {
      const res = await fetch(feedUrl(t), { headers: { 'user-agent': 'Mozilla/5.0 (compatible; MedBox24-blog/1.0)' }, signal: AbortSignal.timeout(15_000) });
      if (!res.ok) throw new Error(`news ${String(res.status)}`);
      return parseFeed((await res.text()).slice(0, 2_000_000), t)
        .filter((i) => now.getTime() - i.at.getTime() <= MAX_AGE_MS && i.at.getTime() <= now.getTime() + 3_600_000)
        .sort((a, b) => b.at.getTime() - a.at.getTime())
        .slice(0, PER_TOPIC);
    }),
  );
  const seen = new Set<string>();
  const all = feeds.flatMap((f) => (f.status === 'fulfilled' ? f.value : []));
  return all
    .sort((a, b) => b.at.getTime() - a.at.getTime())
    .filter((i) => {
      const k = i.title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
      if (seen.has(k) || seen.has(i.url)) return false;
      seen.add(k);
      seen.add(i.url);
      return true;
    })
    .slice(0, MAX_ITEMS);
}
