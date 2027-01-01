// Festival wishes: one email per owner in their language, slowly, never twice; stop, the turn-off link, and who may send.
import { check, crash, finish, section, startHarness, type Res } from './lib/harness';

// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- test helper: the caller names the shape
const data = <T>(r: Res) => r.json.data as T;
const code = (r: Res) => `${String(r.status)} ${r.json.error?.code ?? ''} ${r.json.error?.message ?? ''}`;
const shopBody = (name: string, owner: string) => ({
  owner: { name: owner, phone: '98300 41122' },
  shop: { name, address: { line1: '14B Park Street', city: 'Kolkata', state: 'West Bengal', pincode: '700016' }, phone: '033 2229 4410', drugLicenseNumber: 'WB/KOL/RLF20B/2021/0418', drugLicenseExpiry: '2031-03', pricingMode: 'MRP_INCLUSIVE' },
  termsVersion: '2026-11',
  agree: true,
});
const text = (l: string) => ({ subject: `${l} Happy New Year, {shop}`, message: `${l} Dear {owner},\n\nA happy year to {shop} <b>.` });
const wish = (festival = 'New Year') => ({ festival, emoji: '🎉', texts: { en: text('EN'), hi: text('HI'), bn: text('BN'), ta: text('TA'), te: text('TE') } });
interface Overview { people: number; off: number; sent: { id: string; festival: string; total: number; sent: number; waiting: number; failed: number; stoppedAt: string | null }[] }

async function main() {
  const h = await startHarness();
  const { AdminUserModel, AdminAuditModel } = await import('../src/modules/admin/admin.model.js');
  const { GreetingModel, PER_DAY, PER_MINUTE, offToken, sendGreeting } = await import('../src/modules/admin/greetings.js');
  const { EmailJobModel, drainMail } = await import('../src/services/mail-queue.js');
  const { ShopModel } = await import('../src/modules/shops/shop.model.js');
  const { UserModel } = await import('../src/modules/user/user.model.js');
  const { totpAt } = await import('../src/utils/totp.js');
  await Promise.all([GreetingModel.init(), EmailJobModel.init()]);
  const login = async (email: string) => {
    const c = h.client({ origin: 'http://localhost:3001' });
    await h.seedOtp(email, '135790', 'admin');
    const v = await c.post('/admin/auth/verify', { email, otp: '135790' });
    await c.post('/admin/auth/totp', { code: totpAt(data<{ secret: string }>(v).secret, Math.floor(Date.now() / 30_000)) });
    return c;
  };
  const shop = async (email: string, name: string, owner: string) => {
    const c = await h.signIn(email);
    return data<{ id: string }>(await c.post('/shops', shopBody(name, owner))).id;
  };
  await AdminUserModel.create([{ email: 'root@wish.test', name: 'Root', role: 'super' }, { email: 'help@wish.test', name: 'Help', role: 'support' }]);
  const root = await login('root@wish.test');
  const help = await login('help@wish.test');

  await shop('asha@wish.test', 'Asha Medical', 'Asha Sen');
  const asha = await UserModel.findOne({ email: 'asha@wish.test' }).lean();
  await shop('asha@wish.test', 'Asha Second Shop', 'Asha Sen');
  await shop('hari@wish.test', 'Hari Medical', 'Hari Om');
  await UserModel.updateOne({ email: 'hari@wish.test' }, { $set: { lang: 'hi' } });
  await ShopModel.updateOne({ _id: await shop('sus@wish.test', 'Suspended Medical', 'Sus') }, { $set: { status: 'suspended' } });
  await ShopModel.updateOne({ _id: await shop('demoish@wish.test', 'Demo Medical', 'Demo') }, { $set: { demo: true } });
  await ShopModel.updateOne({ _id: await shop('quiet@wish.test', 'Quiet Medical', 'Quiet') }, { $set: { 'settings.notifications.emailEnabled': false } });
  const jobs = () => EmailJobModel.find({ kind: 'greeting' }).sort({ to: 1 }).lean();
  const overview = async () => data<Overview>(await root.get('/admin/greetings'));

  section('1. Who gets it, and who may send');
  const o = await overview();
  check('two owners: one with two shops counts once; suspended and demo shops are left out', o.people === 2, JSON.stringify(o));
  check('the owner who turned emails off is counted as off', o.off === 1, String(o.off));
  check('a support admin may look but not send → 403', (await help.get('/admin/greetings')).status === 200 && (await help.post('/admin/greetings', wish())).status === 403 && (await help.post('/admin/greetings/test', { ...wish(), lang: 'en' })).status === 403);
  check('no admin session → 401', (await h.client().get('/admin/greetings')).status === 401);
  check('a language with no message → 422 or 400, nothing queued', [400, 422].includes((await root.post('/admin/greetings', { ...wish(), texts: { en: text('EN') } })).status) && (await jobs()).length === 0);
  const test = await root.post('/admin/greetings/test', { ...wish(), lang: 'bn' });
  check('a test goes to the admin alone', test.status === 200 && data<{ to: string }>(test).to === 'root@wish.test' && (await jobs()).length === 0, code(test));

  section('2. Send: once each, in their language');
  const both = await Promise.all([root.post('/admin/greetings', wish()), root.post('/admin/greetings', wish())]);
  check('pressed twice at once: one works, one is refused', both.map((r) => r.status).sort().join() === '200,409', both.map(code).join(' | '));
  const q = await jobs();
  check('two emails, one per owner', q.map((j) => j.to).join() === 'asha@wish.test,hari@wish.test', q.map((j) => j.to).join());
  check('English for no choice, with the first shop’s name', q[0]?.subject === 'EN Happy New Year, Asha Medical' && q[0].text.includes('Dear Asha Sen'), q[0]?.subject);
  check('Hindi for the owner who chose Hindi, the turn-off line too', q[1]?.subject === 'HI Happy New Year, Hari Medical' && q[1].html.includes('बंद कीजिए'), q[1]?.subject);
  check('what the admin typed is text, never HTML', Boolean(q[0]?.html.includes('&#60;b&#62;')) && !q[0]?.html.includes('<b>.'));
  const again = await root.post('/admin/greetings', wish('new  year'));
  check('the same festival again → 409, everyone has it', again.status === 409 && /already/.test(again.json.error?.message ?? ''), code(again));
  check('a refused send leaves no row behind', (await GreetingModel.countDocuments()) === 1);
  check('drained: both sent', (await drainMail(new Date(Date.now() + 60_000))).sent >= 2 && (await overview()).sent[0]?.sent === 2, JSON.stringify((await overview()).sent));

  section('3. Stop, then the rest later');
  check('another festival goes to both', (await root.post('/admin/greetings', wish('Diwali'))).status === 200);
  await drainMail(new Date(Date.now() + 60_000), 1);
  const diwali = (await overview()).sent[0];
  const stop = await root.post(`/admin/greetings/${diwali?.id ?? ''}/stop`);
  check('stop holds back the one not sent', stop.status === 200 && data<{ stopped: number }>(stop).stopped === 1, code(stop));
  const after = (await overview()).sent[0];
  check('the list says 1 sent, stopped', after?.total === 1 && after.sent === 1 && after.waiting === 0 && after.stoppedAt !== null, JSON.stringify(after));
  check('stopping again → 409', (await root.post(`/admin/greetings/${diwali?.id ?? ''}/stop`)).status === 409);
  const rest = await root.post('/admin/greetings', wish('Diwali'));
  check('sending again reaches only the one who missed it', data<{ total: number }>(rest).total === 1, code(rest));
  await drainMail(new Date(Date.now() + 60_000));
  const got = await EmailJobModel.aggregate<{ _id: string; n: number }>([{ $match: { kind: 'greeting', status: 'sent', greetingId: { $in: await GreetingModel.find({ slug: 'diwali' }).distinct('_id') } } }, { $group: { _id: '$to', n: { $sum: 1 } } }]);
  check('nobody got Diwali twice', got.length === 2 && got.every((g) => g.n === 1), JSON.stringify(got));

  section('3b. Who got it, by name');
  const ny = (await overview()).sent.find((s) => s.festival === 'New Year')?.id ?? '';
  interface Who { email: string; owner: string; shop: string; state: string; at: string | null; error: string }
  const who = await help.get(`/admin/greetings/${ny}/people`);
  check('both by name, shop and time sent', who.status === 200 && data<Who[]>(who).map((w) => `${w.owner}/${w.shop}/${w.state}`).sort().join() === 'Asha Sen/Asha Medical/sent,Hari Om/Hari Medical/sent' && data<Who[]>(who).every((w) => w.at), JSON.stringify(who.json));
  const p1 = await root.get(`/admin/greetings/${ny}/people?limit=1`);
  const next = (p1.json as { meta?: { nextCursor?: string } }).meta?.nextCursor ?? '';
  const p2 = await root.get(`/admin/greetings/${ny}/people?limit=1&cursor=${next}`);
  check('a page at a time, nobody twice', data<Who[]>(p1).length === 1 && data<Who[]>(p2).length === 1 && data<Who[]>(p1)[0]?.email !== data<Who[]>(p2)[0]?.email, code(p2));
  await EmailJobModel.updateOne({ greetingId: ny, to: 'hari@wish.test' }, { $set: { status: 'failed', lastError: '550 no such mailbox' } });
  const bad1 = data<Who[]>(await root.get(`/admin/greetings/${ny}/people?state=failed`));
  check('failed only: that owner, with the reason', bad1.length === 1 && bad1[0]?.email === 'hari@wish.test' && bad1[0].error === '550 no such mailbox', JSON.stringify(bad1));
  check('no admin session → 401', (await h.client().get(`/admin/greetings/${ny}/people`)).status === 401);
  await EmailJobModel.updateOne({ greetingId: ny, to: 'hari@wish.test' }, { $set: { status: 'sent', lastError: '' } });

  section('4. The turn-off link');
  const token = offToken(String(asha?._id));
  check('the email carries that owner’s link', Boolean(q[0]?.text.includes(`/wishes/${token}`)) && q[0]?.unsubscribe?.endsWith(token) === true);
  const web = h.client();
  check('opening it changes nothing', data<{ on: boolean }>(await web.get(`/public/wishes/${token}`)).on && (await overview()).people === 2);
  await root.post('/admin/greetings', wish('Holi'));
  const offRes = await web.post(`/public/wishes/${token}`, { on: false });
  check('the button turns wishes off', offRes.status === 200 && (await overview()).people === 1 && (await overview()).off === 2, code(offRes));
  check('…and takes back one still waiting', (await EmailJobModel.countDocuments({ to: 'asha@wish.test', kind: 'greeting', status: 'pending' })) === 0 && (await EmailJobModel.countDocuments({ to: 'hari@wish.test', kind: 'greeting', status: 'pending' })) === 1);
  await root.post('/admin/greetings', wish('Christmas'));
  check('the next festival skips them', (await EmailJobModel.countDocuments({ to: 'asha@wish.test', subject: /Christmas|New Year/, status: 'pending' })) === 0 && (await overview()).sent[0]?.total === 1);
  const bad = `${token.slice(0, -1)}${token.endsWith('A') ? 'B' : 'A'}`;
  check('a changed link → 404, and changes nothing', (await web.post(`/public/wishes/${bad}`, { on: true })).status === 404 && (await overview()).people === 1);
  check('on again from the same page', data<{ on: boolean }>(await web.post(`/public/wishes/${token}`, { on: true })).on && (await overview()).people === 2);

  section('5. Many shops: slow enough to leave room for sign-in codes');
  await EmailJobModel.deleteMany({});
  const base = await ShopModel.findOne({ name: 'Hari Medical' }).lean();
  const n = PER_DAY + 25;
  const users = await UserModel.insertMany(Array.from({ length: n - 2 }, (_, i) => ({ email: `many${String(i)}@wish.test`, name: `Owner ${String(i)}`, emailVerifiedAt: new Date() })));
  const copy = Object.fromEntries(Object.entries(base ?? {}).filter(([k]) => !['_id', 'referralCode', 'publicCode'].includes(k)));
  await ShopModel.insertMany(users.map((u, i) => ({ ...copy, name: `Shop ${String(i)}`, ownerUserId: u._id })));
  const actor = { id: String((await AdminUserModel.findOne({ email: 'root@wish.test' }).lean())?._id), name: 'Root', email: 'root@wish.test', role: 'super' as const };
  const t0 = new Date();
  await sendGreeting(actor, wish('Durga Puja'), undefined, t0);
  const when = (await EmailJobModel.find({ kind: 'greeting' }).sort({ scheduledFor: 1 }).select('scheduledFor').lean()).map((j) => j.scheduledFor.getTime() - t0.getTime());
  const perMin = new Map<number, number>();
  for (const w of when) perMin.set(Math.floor(w / 60_000), (perMin.get(Math.floor(w / 60_000)) ?? 0) + 1);
  check(`${String(n)} owners: at most ${String(PER_MINUTE)} in any minute`, when.length === n && Math.max(...perMin.values()) === PER_MINUTE, String(Math.max(...perMin.values())));
  check(`${String(PER_DAY)} on the first day, the rest the next day`, when.filter((w) => w < 86_400_000).length === PER_DAY && when.filter((w) => w >= 86_400_000).length === 25);
  await sendGreeting(actor, wish('Kali Puja'), undefined, t0);
  const all = (await EmailJobModel.find({ kind: 'greeting' }).select('scheduledFor').lean()).map((j) => Math.floor((j.scheduledFor.getTime() - t0.getTime()) / 86_400_000));
  check('a second festival the same day still keeps each day under the limit', [0, 1, 2].every((d) => all.filter((x) => x === d).length <= PER_DAY), JSON.stringify([0, 1, 2].map((d) => all.filter((x) => x === d).length)));
  check('sends and stops are in the admin audit', (await AdminAuditModel.countDocuments({ action: 'greeting_send' })) >= 6 && (await AdminAuditModel.countDocuments({ action: 'greeting_stop' })) === 1);

  await h.close();
  finish();
}

main().catch(crash);
