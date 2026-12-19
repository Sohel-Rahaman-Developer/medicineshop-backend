// The owner's sales summary: one designed PDF for any range, from the same bills as the report centre.
import type { Types } from 'mongoose';
import PDFDocument from 'pdfkit';
import { BOLD, FONT, day, dayTime, rupees } from '../../core/export';
import type { TenantContext } from '../../core/middleware/tenant';
import { istIsoDay } from '../../utils/date';
import { OldSaleModel } from '../oldsales/old-sale.model';
import { SaleReturnModel } from '../sales/sale-return.model';
import { SaleModel } from '../sales/sale.model';
import { ShopModel } from '../shops/shop.model';
import { logoBytes } from '../shops/shop-logo';

const DAY = 86_400_000;
const IST = 5.5 * 60 * 60 * 1000;
const TZ = 'Asia/Kolkata';
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const dayKey = (f: string) => ({ $dateToString: { format: '%Y-%m-%d', date: f, timezone: TZ } });

interface Totals { bills: number; sales: number; returns: number; returnCount: number; net: number; revenue: number; gross: number; gst: number; discount: number; due: number }
const empty = (): Totals => ({ bills: 0, sales: 0, returns: 0, returnCount: 0, net: 0, revenue: 0, gross: 0, gst: 0, discount: 0, due: 0 });

/** Every number on the paper; `prev` is the same number of days just before. */
export async function salesSummary(t: TenantContext, from: Date, to: Date) {
  const end = new Date(to.getTime() + DAY);
  const days = Math.round((end.getTime() - from.getTime()) / DAY);
  const prevFrom = new Date(from.getTime() - days * DAY);
  const live = { shopId: t.shopId, status: { $ne: 'cancelled' as const } };
  const now = { ...live, billDate: { $gte: from, $lt: end } };
  const [sales, rets, pay, cats, top, staff, hours, old] = await Promise.all([
    SaleModel.aggregate<{ _id: string; bills: number; total: number; taxable: number; tax: number; cost: number; discount: number; due: number }>([
      { $match: { ...live, billDate: { $gte: prevFrom, $lt: end } } },
      { $group: { _id: dayKey('$billDate'), bills: { $sum: 1 }, total: { $sum: '$grandTotal' }, taxable: { $sum: '$taxableAmount' }, tax: { $sum: '$totalTax' }, cost: { $sum: '$totalCost' }, discount: { $sum: '$totalDiscount' }, due: { $sum: '$dueAmount' } } },
    ]),
    SaleReturnModel.aggregate<{ _id: string; n: number; total: number; taxable: number; tax: number; cost: number }>([
      { $match: { shopId: t.shopId, returnDate: { $gte: prevFrom, $lt: end } } },
      { $group: { _id: dayKey('$returnDate'), n: { $sum: 1 }, total: { $sum: '$total' }, taxable: { $sum: '$taxableAmount' }, tax: { $sum: '$totalTax' }, cost: { $sum: '$totalCost' } } },
    ]),
    SaleModel.aggregate<{ _id: string; value: number }>([{ $match: now }, { $unwind: '$payments' }, { $group: { _id: '$payments.mode', value: { $sum: '$payments.amount' } } }, { $sort: { value: -1 } }]),
    SaleModel.aggregate<{ _id: string; value: number }>([{ $match: now }, { $unwind: '$lines' }, { $group: { _id: { $cond: [{ $eq: ['$lines.category', ''] }, 'Other', '$lines.category'] }, value: { $sum: '$lines.totalAmount' } } }, { $sort: { value: -1 } }]),
    SaleModel.aggregate<{ _id: Types.ObjectId; name: string; unit: string; qty: number; value: number }>([
      { $match: now },
      { $unwind: '$lines' },
      { $group: { _id: '$lines.productId', name: { $first: '$lines.productName' }, unit: { $first: '$lines.baseUnit' }, qty: { $sum: '$lines.quantityInBase' }, value: { $sum: '$lines.totalAmount' } } },
      { $sort: { value: -1 } },
      { $limit: 10 },
    ]),
    SaleModel.aggregate<{ _id: Types.ObjectId; name: string; bills: number; value: number }>([{ $match: now }, { $group: { _id: '$createdBy', name: { $first: '$createdByName' }, bills: { $sum: 1 }, value: { $sum: '$grandTotal' } } }, { $sort: { value: -1 } }]),
    days === 1
      ? SaleModel.aggregate<{ _id: number; value: number }>([{ $match: now }, { $group: { _id: { $hour: { date: '$billDate', timezone: TZ } }, value: { $sum: '$grandTotal' } } }])
      : Promise.resolve([]),
    OldSaleModel.aggregate<{ n: number; total: number }>([{ $match: { shopId: t.shopId, billDate: { $gte: from, $lt: end } } }, { $group: { _id: null, n: { $sum: 1 }, total: { $sum: '$total' } } }]),
  ]);

  const first = istIsoDay(from);
  const cur = empty();
  const prev = empty();
  const byDay = new Map<string, number>();
  const costs = { cur: 0, prev: 0 };
  for (const s of sales) {
    const o = s._id >= first ? cur : prev;
    o.bills += s.bills;
    o.sales += s.total;
    o.revenue += s.taxable;
    o.gst += s.tax;
    o.discount += s.discount;
    o.due += s.due;
    costs[s._id >= first ? 'cur' : 'prev'] += s.cost;
    if (s._id >= first) byDay.set(s._id, (byDay.get(s._id) ?? 0) + s.total);
  }
  for (const r of rets) {
    const o = r._id >= first ? cur : prev;
    o.returns += r.total;
    o.returnCount += r.n;
    o.revenue -= r.taxable;
    o.gst -= r.tax;
    costs[r._id >= first ? 'cur' : 'prev'] -= r.cost;
    if (r._id >= first) byDay.set(r._id, (byDay.get(r._id) ?? 0) - r.total);
  }
  for (const [o, c] of [[cur, costs.cur], [prev, costs.prev]] as const) {
    o.net = o.sales - o.returns;
    o.gross = o.revenue - c;
  }

  // One day reads by the hour; up to two months by the day; longer by the month.
  let chart: { label: string; full: string; value: number }[];
  let chartTitle: string;
  if (days === 1) {
    const seen = hours.map((h) => h._id);
    chart = [];
    for (let h = Math.min(8, ...seen); h <= Math.max(21, ...seen); h++) chart.push({ label: `${String(h % 12 || 12)}${h < 12 ? 'a' : 'p'}`, full: `${String(h % 12 || 12)} ${h < 12 ? 'am' : 'pm'}`, value: hours.find((x) => x._id === h)?.value ?? 0 });
    chartTitle = 'Sales by hour';
  } else if (days <= 62) {
    chart = [];
    for (let d = from; d < end; d = new Date(d.getTime() + DAY)) {
      const k = istIsoDay(d);
      chart.push({ label: String(Number(k.slice(8))), full: day(d).slice(0, 6), value: byDay.get(k) ?? 0 });
    }
    chartTitle = 'Sales by day';
  } else {
    const months = new Map<string, number>();
    for (let d = from; d < end; d = new Date(d.getTime() + DAY)) {
      const k = istIsoDay(d);
      months.set(k.slice(0, 7), (months.get(k.slice(0, 7)) ?? 0) + (byDay.get(k) ?? 0));
    }
    chart = [...months].map(([m, value]) => ({ label: `${MON[Number(m.slice(5)) - 1] ?? ''} ${m.slice(2, 4)}`, full: `${MON[Number(m.slice(5)) - 1] ?? ''} ${m.slice(0, 4)}`, value }));
    chartTitle = 'Sales by month';
  }

  return {
    from,
    to,
    days,
    cur,
    prev,
    chart,
    chartTitle,
    payment: pay.map((p) => ({ key: p._id, value: p.value })),
    category: cats.map((c) => ({ key: c._id, value: c.value })),
    top: top.map((p) => ({ name: p.name, qty: p.qty, unit: p.unit, value: p.value })),
    staff: staff.map((s) => ({ name: s.name, bills: s.bills, value: s.value })),
    old: { bills: old[0]?.n ?? 0, total: old[0]?.total ?? 0 },
  };
}

/** "Today, 19 Dec 2026" · "Fri, 12 Dec 2026" · "01 Dec 2026 – 19 Dec 2026". */
export function rangeTitle(from: Date, to: Date, now: Date) {
  const a = istIsoDay(from);
  if (a !== istIsoDay(to)) return `${day(from)} – ${day(to)}`;
  const name = a === istIsoDay(now) ? 'Today' : a === istIsoDay(new Date(now.getTime() - DAY)) ? 'Yesterday' : (DOW[new Date(from.getTime() + IST).getUTCDay()] ?? '');
  return `${name}, ${day(from)}`;
}

/** ₹1.2L / ₹45k for chart axes. */
const short = (paise: number) => {
  const v = paise / 100;
  if (Math.abs(v) >= 1e7) return `₹${(v / 1e7).toFixed(1).replace(/\.0$/, '')}Cr`;
  if (Math.abs(v) >= 1e5) return `₹${(v / 1e5).toFixed(1).replace(/\.0$/, '')}L`;
  if (Math.abs(v) >= 1e3) return `₹${(v / 1e3).toFixed(1).replace(/\.0$/, '')}k`;
  return `₹${String(Math.round(v))}`;
};

const C = { ink: '#0f172a', muted: '#64748b', brand: '#0fb5a8', dark: '#0b3b43', soft: '#e8f7f5', line: '#dbe4e8', zebra: '#f6f9fa', up: '#067647', down: '#b42318', bar: '#12b7a7', barSoft: '#b9ece6' };
const PAY: Record<string, string> = { CASH: 'Cash', UPI: 'UPI', CARD: 'Card', CREDIT: 'Udhaar (credit)' };

export type Summary = Awaited<ReturnType<typeof salesSummary>>;
interface ShopHead { name: string; address?: { line1?: string; city?: string } | null; phone?: string; gstin?: string | null }

export async function summaryPdf(t: TenantContext, from: Date, to: Date, now = new Date()): Promise<Buffer> {
  const [s, shop, logo] = await Promise.all([salesSummary(t, from, to), ShopModel.findById(t.shopId).select('name address phone gstin').lean(), logoBytes(t.shopId)]);
  return renderSummary(s, shop, logo, now);
}

/** Draws the paper from its numbers alone. */
export function renderSummary(s: Summary, shop: ShopHead | null, logo: Buffer | null, now: Date): Promise<Buffer> {
  const title = rangeTitle(s.from, s.to, now);
  const doc = new PDFDocument({ size: 'A4', margin: 36, bufferPages: true, info: { Title: `Sales summary · ${title}`, Producer: 'MedBox24' } });
  doc.registerFont('r', FONT);
  doc.registerFont('b', BOLD);
  const chunks: Buffer[] = [];
  doc.on('data', (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((resolve) => doc.on('end', () => { resolve(Buffer.concat(chunks)); }));
  const M = 36;
  const W = doc.page.width - 2 * M;
  const bottom = () => doc.page.height - M - 26;
  const name = shop?.name ?? 'MedBox24';

  /** Cuts a cell's text to its width with an ellipsis. */
  const fit = (text: string, width: number) => {
    if (doc.widthOfString(text) <= width) return text;
    let x = text;
    while (x.length > 1 && doc.widthOfString(`${x}…`) > width) x = x.slice(0, -1);
    return `${x}…`;
  };
  const ensure = (h: number) => {
    if (doc.y + h <= bottom()) return;
    doc.addPage();
    doc.font('b').fontSize(10).fillColor(C.dark).text(name, M, M, { width: W / 2, lineBreak: false });
    doc.font('r').fontSize(9).fillColor(C.muted).text(`Sales summary · ${title}`, M + W / 2, M, { width: W / 2, align: 'right', lineBreak: false });
    doc.moveTo(M, M + 16).lineTo(M + W, M + 16).lineWidth(0.5).stroke(C.line);
    doc.y = M + 28;
  };
  const heading = (text: string, x = M, width = W) => {
    const y = doc.y;
    doc.font('b').fontSize(11).fillColor(C.dark).text(text, x, y, { width, lineBreak: false });
    doc.y = y + 20;
  };

  // Header band.
  doc.rect(0, 0, doc.page.width, 100).fill(C.dark);
  doc.rect(0, 100, doc.page.width, 4).fill(C.brand);
  let nx = M;
  if (logo) {
    doc.roundedRect(M, 22, 56, 56, 10).fill('#ffffff');
    doc.image(logo, M + 4, 26, { fit: [48, 48] });
    nx = M + 68;
  }
  doc.font('b').fontSize(17).fillColor('#ffffff').text(fit(name, 300), nx, 28, { width: 300, lineBreak: false });
  const addr = shop ? [shop.address?.line1, shop.address?.city, shop.phone, shop.gstin ? `GSTIN ${shop.gstin}` : ''].filter(Boolean).join(' · ') : '';
  doc.font('r').fontSize(8.5).fillColor('#cfe9e6').text(addr, nx, 52, { width: 300, height: 24, ellipsis: true });
  doc.font('b').fontSize(8).fillColor('#5fe0d3').text('SALES SUMMARY', M + W - 220, 28, { width: 220, align: 'right', characterSpacing: 1.5, lineBreak: false });
  doc.font('b').fontSize(13).fillColor('#ffffff').text(title, M + W - 220, 42, { width: 220, align: 'right', lineBreak: false });
  doc.font('r').fontSize(8.5).fillColor('#cfe9e6').text(s.days === 1 ? 'One day' : `${String(s.days)} days`, M + W - 220, 62, { width: 220, align: 'right', lineBreak: false });

  // Tiles: this range, and the same length just before it.
  const before = s.days === 1 ? 'the day before' : `the ${String(s.days)} days before`;
  const avg = (o: Totals) => (o.bills ? Math.round(o.sales / o.bills) : 0);
  const margin = (o: Totals) => (o.revenue ? `${((o.gross * 100) / o.revenue).toFixed(1)}% margin on sales before GST` : 'no sales');
  const tiles: { label: string; value: string; sub: string; now: number; was: number; good: 'up' | 'down' | 'none' }[] = [
    { label: 'Net sales', value: rupees(s.cur.net), sub: `Billed ${rupees(s.cur.sales)} − returns`, now: s.cur.net, was: s.prev.net, good: 'up' },
    { label: 'Bills', value: s.cur.bills.toLocaleString('en-IN'), sub: 'cancelled bills left out', now: s.cur.bills, was: s.prev.bills, good: 'up' },
    { label: 'Average bill', value: rupees(avg(s.cur)), sub: 'billed ÷ bills', now: avg(s.cur), was: avg(s.prev), good: 'up' },
    { label: 'Gross profit', value: rupees(s.cur.gross), sub: margin(s.cur), now: s.cur.gross, was: s.prev.gross, good: 'up' },
    { label: 'GST collected', value: rupees(s.cur.gst), sub: `on ${rupees(s.cur.revenue)} before GST`, now: s.cur.gst, was: s.prev.gst, good: 'none' },
    { label: 'Returns', value: rupees(s.cur.returns), sub: `${String(s.cur.returnCount)} return${s.cur.returnCount === 1 ? '' : 's'}`, now: s.cur.returns, was: s.prev.returns, good: 'down' },
  ];
  const gap = 10;
  const tw = (W - 2 * gap) / 3;
  const th = 86;
  const money = (l: string) => l !== 'Bills';
  tiles.forEach((x, i) => {
    const tx = M + (i % 3) * (tw + gap);
    const ty = 118 + Math.floor(i / 3) * (th + gap);
    doc.roundedRect(tx, ty, tw, th, 8).fillAndStroke(i === 0 ? C.soft : C.zebra, C.line);
    doc.font('b').fontSize(7.5).fillColor(C.muted).text(x.label.toUpperCase(), tx + 10, ty + 9, { width: tw - 20, characterSpacing: 0.8, lineBreak: false });
    doc.font('b').fontSize(16).fillColor(C.ink).text(fit(x.value, tw - 20), tx + 10, ty + 21, { width: tw - 20, lineBreak: false });
    doc.font('r').fontSize(7).fillColor(C.muted).text(fit(x.sub, tw - 20), tx + 10, ty + 42, { width: tw - 20, lineBreak: false });
    let d: string;
    let tone = C.muted;
    if (x.was === 0 && x.now === 0) d = `Same as ${before}`;
    else if (x.was === 0) d = `Nothing ${before}`;
    else {
      const p = Math.round(((x.now - x.was) * 100) / Math.abs(x.was));
      const up = x.now > x.was;
      d = `${p === 0 ? '=' : up ? '▲' : '▼'} ${String(Math.abs(p))}% vs ${before}`;
      if (p !== 0 && x.good !== 'none') tone = (up ? x.good === 'up' : x.good === 'down') ? C.up : C.down;
    }
    doc.font('b').fontSize(7).fillColor(tone).text(fit(d, tw - 20), tx + 10, ty + 56, { width: tw - 20, lineBreak: false });
    if (x.was) doc.font('r').fontSize(7).fillColor(C.muted).text(fit(`Was ${money(x.label) ? rupees(x.was) : x.was.toLocaleString('en-IN')}`, tw - 20), tx + 10, ty + 68, { width: tw - 20, lineBreak: false });
  });
  doc.y = 118 + 2 * (th + gap) + 2;
  const extra = [`Discount given ${rupees(s.cur.discount)}`, `Still due on these bills ${rupees(s.cur.due)}`];
  doc.font('r').fontSize(8.5).fillColor(C.muted).text(extra.join('   ·   '), M, doc.y, { width: W });
  doc.y += 8;
  if (s.old.bills) {
    doc.font('r').fontSize(8.5).fillColor(C.muted).text(`From your old software in this range: ${String(s.old.bills)} bill${s.old.bills === 1 ? '' : 's'}, ${rupees(s.old.total)} — shown here only, not added above.`, M, doc.y, { width: W });
    doc.y += 4;
  }
  doc.y += 10;

  if (!s.cur.bills && !s.cur.returnCount) {
    doc.roundedRect(M, doc.y, W, 70, 8).fillAndStroke(C.zebra, C.line);
    doc.font('b').fontSize(12).fillColor(C.ink).text('No bills in this range', M, doc.y + 20, { width: W, align: 'center' });
    doc.font('r').fontSize(9).fillColor(C.muted).text('Choose another range in MedBox24 and download again.', M, doc.y + 4, { width: W, align: 'center' });
  } else {
    // Bar chart.
    ensure(190);
    heading(s.chartTitle);
    const ch = 130;
    const cy = doc.y;
    const axis = 46;
    const cw = W - axis;
    // Round steps (₹10k, ₹20k…) so the axis reads at a glance.
    const raw = Math.max(100, ...s.chart.map((c) => c.value)) / 5;
    const mag = 10 ** Math.floor(Math.log10(raw));
    const step = ([1, 2, 2.5, 5, 10].find((k) => k * mag >= raw) ?? 10) * mag;
    const ticks = Math.ceil(Math.max(100, ...s.chart.map((c) => c.value)) / step);
    const max = step * ticks;
    for (let g = 0; g <= ticks; g++) {
      const y = cy + ch - (ch * g) / ticks;
      doc.moveTo(M + axis, y).lineTo(M + W, y).lineWidth(0.4).stroke(C.line);
      doc.font('r').fontSize(7).fillColor(C.muted).text(short(step * g), M, y - 4, { width: axis - 6, align: 'right', lineBreak: false });
    }
    const slot = cw / s.chart.length;
    const bw = Math.max(2, Math.min(28, slot * 0.66));
    const every = Math.ceil(s.chart.length / 16);
    const peak = s.chart.reduce((b, c, i) => (c.value > (s.chart[b]?.value ?? 0) ? i : b), 0);
    s.chart.forEach((c, i) => {
      const x = M + axis + i * slot + (slot - bw) / 2;
      const h = c.value > 0 ? Math.max(1.5, (ch * c.value) / max) : 0;
      if (h) doc.roundedRect(x, cy + ch - h, bw, h, Math.min(3, bw / 3)).fill(i === peak ? C.dark : C.bar);
      if (i % every === 0) doc.font('r').fontSize(6.5).fillColor(C.muted).text(c.label, x - 8, cy + ch + 4, { width: bw + 16, align: 'center', lineBreak: false });
    });
    const p = s.chart[peak];
    if (p && p.value > 0) {
      const px = M + axis + peak * slot + slot / 2;
      doc.font('b').fontSize(7).fillColor(C.dark).text(short(p.value), px - 40, cy + ch - (ch * p.value) / max - 11, { width: 80, align: 'center', lineBreak: false });
    }
    const busy = s.days === 1 ? 'Busiest hour' : s.days <= 62 ? 'Best day' : 'Best month';
    const per = s.days === 1 ? '' : s.days <= 62 ? `   ·   Daily average ${rupees(Math.round(s.cur.net / s.days))}` : `   ·   Monthly average ${rupees(Math.round(s.cur.net / s.chart.length))}`;
    doc.font('r').fontSize(8.5).fillColor(C.muted).text(p && p.value > 0 ? `${busy}: ${p.full} · ${rupees(p.value)}${per}` : '', M + axis, cy + ch + 16, { width: W - axis, lineBreak: false });
    doc.y = cy + ch + 40;

    // Payment and category side by side.
    const half = (W - 20) / 2;
    const rows = 6;
    const rh = 25;
    ensure(30 + rows * rh);
    const sy = doc.y;
    const split = (x: number, label: string, list: { key: string; value: number }[]) => {
      doc.y = sy;
      heading(label, x, half);
      const sum = list.reduce((a, r) => a + Math.max(0, r.value), 0) || 1;
      const shown = list.length > rows ? [...list.slice(0, rows - 1), { key: 'Everything else', value: list.slice(rows - 1).reduce((a, r) => a + r.value, 0) }] : list;
      if (!shown.length) doc.font('r').fontSize(8.5).fillColor(C.muted).text('Nothing yet', x, doc.y, { width: half });
      shown.forEach((r, i) => {
        const y = sy + 20 + i * rh;
        const pct = Math.round((Math.max(0, r.value) * 100) / sum);
        doc.font('r').fontSize(8.5).fillColor(C.ink).text(fit(r.key, half - 120), x, y, { width: half - 120, lineBreak: false });
        doc.font('b').fontSize(8.5).fillColor(C.ink).text(rupees(r.value), x + half - 116, y, { width: 84, align: 'right', lineBreak: false });
        doc.font('r').fontSize(8).fillColor(C.muted).text(`${String(pct)}%`, x + half - 30, y, { width: 30, align: 'right', lineBreak: false });
        doc.roundedRect(x, y + 13, half, 5, 2.5).fill(C.zebra);
        if (pct) doc.roundedRect(x, y + 13, Math.max(5, (half * pct) / 100), 5, 2.5).fill(i === 0 ? C.dark : C.bar);
      });
    };
    split(M, 'How customers paid', s.payment.map((p) => ({ key: PAY[p.key] ?? p.key, value: p.value })));
    split(M + half + 20, 'By category', s.category);
    doc.y = sy + 20 + Math.max(s.payment.length, Math.min(rows, s.category.length), 1) * rh + 14;

    // Tables.
    const table = (label: string, cols: { label: string; w: number; num?: boolean }[], body: string[][]) => {
      ensure(20 + 18 + (body.length <= 12 ? body.length : 3) * 18);
      heading(label);
      const total = cols.reduce((a, c) => a + c.w, 0);
      const widths = cols.map((c) => (W * c.w) / total);
      const line = (cells: string[], bold: boolean, fill: string | null) => {
        ensure(18);
        const y = doc.y;
        if (fill) doc.rect(M, y, W, 18).fill(fill);
        let x = M;
        cells.forEach((c, i) => {
          const w = widths[i] ?? 40;
          doc.font(bold ? 'b' : 'r').fontSize(8.5).fillColor(bold ? C.dark : C.ink);
          doc.text(fit(c, w - 10), x + 5, y + 5, { width: w - 10, align: cols[i]?.num ? 'right' : 'left', lineBreak: false });
          x += w;
        });
        doc.y = y + 18;
      };
      line(cols.map((c) => c.label), true, C.soft);
      body.forEach((r, i) => { line(r, false, i % 2 ? C.zebra : null); });
      doc.y += 14;
    };
    const sold = s.cur.sales || 1;
    if (s.top.length) {
      table(
        `Top ${String(s.top.length)} products`,
        [{ label: '#', w: 0.4 }, { label: 'Product', w: 4.2 }, { label: 'Sold', w: 1.5, num: true }, { label: 'Amount', w: 1.6, num: true }, { label: 'Share', w: 0.9, num: true }],
        s.top.map((p, i) => [String(i + 1), p.name, `${p.qty.toLocaleString('en-IN')} ${p.unit.toLowerCase()}`, rupees(p.value), `${String(Math.round((p.value * 100) / sold))}%`]),
      );
    }
    if (s.staff.length) {
      table(
        'Who billed',
        [{ label: 'Name', w: 4 }, { label: 'Bills', w: 1.2, num: true }, { label: 'Amount', w: 1.8, num: true }, { label: 'Average bill', w: 1.6, num: true }],
        s.staff.map((x) => [x.name, x.bills.toLocaleString('en-IN'), rupees(x.value), rupees(x.bills ? Math.round(x.value / x.bills) : 0)]),
      );
    }
  }

  const made = `Made with MedBox24 · ${dayTime(now)}`;
  const range = doc.bufferedPageRange();
  for (let i = 0; i < range.count; i++) {
    doc.switchToPage(range.start + i);
    const y = doc.page.height - M - 12;
    doc.moveTo(M, y - 6).lineTo(M + W, y - 6).lineWidth(0.4).stroke(C.line);
    doc.font('r').fontSize(7).fillColor(C.muted).text('Amounts include GST · cancelled bills left out · a return counts on the day it came back', M, y, { width: W * 0.62, lineBreak: false });
    doc.text(`${made} · page ${String(i + 1)} of ${String(range.count)}`, M + W * 0.62, y, { width: W * 0.38, align: 'right', lineBreak: false });
  }
  doc.end();
  return done;
}
