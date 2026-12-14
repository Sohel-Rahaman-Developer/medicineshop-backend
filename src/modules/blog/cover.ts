import { createRequire } from 'node:module';
import sharp from 'sharp';

// D126: the daily post's cover, drawn by code (no AI picture): the headline in white on the topic's colour, 1200 × 630.
// Letters become SVG paths from a font we ship, so the server's own fonts never matter.

interface Glyph { path: { toSVG: () => string } }
interface Font { unitsPerEm: number; layout: (text: string) => { glyphs: Glyph[]; positions: { xAdvance: number; xOffset: number; yOffset: number }[] } }

const req = createRequire(__filename);
const fontDir = req.resolve('dejavu-fonts-ttf/package.json').replace(/package\.json$/, 'ttf/');
let fonts: { bold: Font; plain: Font } | null = null;
const load = () => {
  const fontkit = req('fontkit') as { openSync: (path: string) => Font };
  fonts ??= { bold: fontkit.openSync(`${fontDir}DejaVuSans-Bold.ttf`), plain: fontkit.openSync(`${fontDir}DejaVuSans.ttf`) };
  return fonts;
};

const W = 1200;
const H = 630;
const PAD = 80;

/** Colours by what the news is about. */
const KINDS = [
  { test: /price|nppa|mrp|cost/i, from: '#b45309', to: '#f59e0b', label: 'Prices' },
  { test: /alert|cdsco|quality|nsq|spurious|fake|ban|recall/i, from: '#991b1b', to: '#ef4444', label: 'Drug alert' },
  { test: /upi|whatsapp|payment|down|outage|bank/i, from: '#3730a3', to: '#6366f1', label: 'Payments' },
  { test: /gst|tax|rule|law|licen/i, from: '#6b21a8', to: '#a855f7', label: 'GST and rules' },
  { test: /dengue|flu|fever|virus|cases|season|outbreak/i, from: '#166534', to: '#22c55e', label: 'Health season' },
];
export const kindOf = (text: string) => KINDS.find((k) => k.test.test(text)) ?? { from: '#0b3b43', to: '#0fb5a8', label: 'Market news' };

const widthOf = (f: Font, text: string, size: number) => (f.layout(text).positions.reduce((s, p) => s + p.xAdvance, 0) * size) / f.unitsPerEm;

/** One line of text as paths, its left end at x and its baseline at y. */
function line(f: Font, text: string, x: number, y: number, size: number, fill: string) {
  const run = f.layout(text);
  const k = size / f.unitsPerEm;
  let at = 0;
  const parts = run.glyphs.map((g, i) => {
    const p = run.positions[i] ?? { xAdvance: 0, xOffset: 0, yOffset: 0 };
    const d = g.path.toSVG();
    const out = d ? `<path transform="translate(${(x + (at + p.xOffset) * k).toFixed(1)} ${(y - p.yOffset * k).toFixed(1)}) scale(${k.toFixed(5)} ${(-k).toFixed(5)})" d="${d}"/>` : '';
    at += p.xAdvance;
    return out;
  });
  return `<g fill="${fill}">${parts.join('')}</g>`;
}

/** Words into at most `max` lines that fit `width`; the last one ends in "…" when the rest does not fit. */
export function wrap(f: Font, text: string, size: number, width: number, max: number) {
  const words = text.replace(/\s+/g, ' ').trim().split(' ');
  const lines: string[] = [];
  let cur = '';
  for (const w of words) {
    const next = cur ? `${cur} ${w}` : w;
    if (widthOf(f, next, size) <= width || !cur) cur = next;
    else {
      lines.push(cur);
      cur = w;
    }
  }
  if (cur) lines.push(cur);
  if (lines.length <= max) return lines;
  const kept = lines.slice(0, max);
  let last = `${kept[max - 1] ?? ''}…`;
  while (widthOf(f, last, size) > width && last.includes(' ')) last = `${last.slice(0, last.lastIndexOf(' '))}…`;
  kept[max - 1] = last;
  return kept;
}

/** The cover as WebP, with its size. */
export async function drawCover(title: string, topic: string, day: string) {
  const { bold, plain } = load();
  const kind = kindOf(`${topic} ${title}`);
  let size = 64;
  let lines = wrap(bold, title, size, W - PAD * 2, 4);
  while (lines.length > 3 && size > 48) {
    size -= 4;
    lines = wrap(bold, title, size, W - PAD * 2, 4);
  }
  const lead = size * 1.22;
  const top = H / 2 - ((lines.length - 1) * lead) / 2 + size * 0.35;
  const date = new Date(`${day}T12:00:00+05:30`).toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Kolkata' });
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${String(W)}" height="${String(H)}" viewBox="0 0 ${String(W)} ${String(H)}">
<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${kind.from}"/><stop offset="1" stop-color="${kind.to}"/></linearGradient></defs>
<rect width="${String(W)}" height="${String(H)}" fill="url(#g)"/>
<circle cx="1110" cy="70" r="210" fill="#ffffff" fill-opacity="0.08"/><circle cx="1180" cy="600" r="150" fill="#ffffff" fill-opacity="0.06"/><circle cx="40" cy="640" r="120" fill="#000000" fill-opacity="0.08"/>
<rect x="${String(PAD)}" y="62" width="${(widthOf(bold, kind.label.toUpperCase(), 22) + 36).toFixed(0)}" height="42" rx="21" fill="#ffffff" fill-opacity="0.18"/>
${line(bold, kind.label.toUpperCase(), PAD + 18, 91, 22, '#ffffff')}
${line(plain, date, W - PAD - widthOf(plain, date, 22), 91, 22, '#ffffff')}
${lines.map((l, i) => line(bold, l, PAD, top + i * lead, size, '#ffffff')).join('\n')}
<rect x="${String(PAD)}" y="${String(H - 104)}" width="64" height="5" rx="2.5" fill="#ffffff" fill-opacity="0.7"/>
${line(bold, 'MedBox24', PAD, H - 58, 30, '#ffffff')}
${line(plain, 'News for medical stores · medbox24.in/blog', PAD + widthOf(bold, 'MedBox24', 30) + 18, H - 58, 22, '#ffffff')}
</svg>`;
  const { data, info } = await sharp(Buffer.from(svg)).webp({ quality: 82 }).toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}
