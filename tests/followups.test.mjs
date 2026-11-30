// Follow-ups after a cold call: three emails, one personal page, one honest status.
//
// The browser halves (followups.js in the hub, p.js on the personal page) are run for
// real in a vm. The database half (20261211_followups.sql) was run on a local Postgres 16
// twice and through a scenario (see build/followups.md); here its load-bearing rules are
// pinned by reading its text, the way tests/server-fixes.test.mjs pins SQL.
//
// The rules worth not breaking:
//   * one status, strongest wins: Replied > Booked > Read the page > Sent (n of 3) > Queued
//   * the word "opened" never reaches the owner
//   * warm = read in the last 7 days and not booked
//   * a read needs real engagement: 8 visible seconds, or a trusted scroll or click; once a visit
//   * a preview, or the owner signed in on this browser, records nothing
//   * everything a prospect or the owner typed is escaped on both pages
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => readFileSync(join(root, f), 'utf8');
const NOW = Date.parse('2026-12-10T12:00:00Z');
const H = 3600000, D = 24 * H;
const iso = (ms) => new Date(ms).toISOString();

/* ═════════════ the hub side ═════════════ */

function hub(answers) {
  const rpcs = [], toasts = [];
  const ctx = {
    console, Intl, Date, setTimeout, clearTimeout,
    document: { getElementById: () => null },
    toast: (m) => toasts.push(m),
    confirm: () => true,
    sb: {
      async rpc(name, args) {
        rpcs.push({ name, args });
        const a = (answers || {})[name];
        if (a instanceof Error) return { data: null, error: { message: a.message } };
        return { data: typeof a === 'function' ? a(args) : (a === undefined ? null : a), error: null };
      },
    },
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(read('core.js'), ctx);
  vm.runInContext(read('followups.js'), ctx);
  vm.runInContext('globalThis.fuSRef = fuS', ctx);
  return { ctx, rpcs, toasts, run: (s) => vm.runInContext(s, ctx) };
}

const TOKEN = 'c'.repeat(48);
function row(o) {
  return Object.assign({ id: 'f1', name: 'Jane Doe', email: 'jane@acme.test', company: 'Acme', template: 'interested',
    token: TOKEN, reads: 0, sent: 0, queued: 3, failed: 0, created_at: iso(NOW - D) }, o || {});
}

test('followups.js uses core.js by identity', () => {
  const { run } = hub();
  for (const [ours, theirs] of [['fuOk', 'coreOk'], ['fuErr', 'coreErr'], ['fuX', 'coreEsc'], ['fuA', 'coreAttr']])
    assert.equal(run(ours + ' === ' + theirs), true, ours);
});

test('one status, strongest wins: Replied > Booked > Read the page > Sent (n of 3) > Queued', () => {
  const { ctx } = hub();
  const st = (o) => ctx.fuStatus(row(o), NOW);
  assert.equal(st({}).label, 'Queued');
  assert.equal(st({ sent: 1, queued: 2, next_at: iso(NOW + 2 * D), timezone: 'America/Chicago' }).label, 'Sent 1 of 3');
  assert.match(st({ sent: 1, queued: 2, next_at: iso(NOW + 2 * D), timezone: 'America/Chicago' }).detail, /their time/);
  assert.equal(st({ sent: 3, queued: 0 }).label, 'Sent 3 of 3');
  const read = st({ sent: 2, reads: 3, last_read_at: iso(NOW - 2 * H) });
  assert.equal(read.label, 'Read the page');
  assert.equal(read.detail, '3 times, last 2 hours ago', 'how many times and when');
  assert.equal(st({ sent: 1, reads: 1, last_read_at: iso(NOW - 5 * 60000) }).detail, 'once, last 5 min ago');
  assert.equal(st({ sent: 2, reads: 3, last_read_at: iso(NOW), booked_at: iso(NOW) }).label, 'Booked');
  assert.equal(st({ sent: 2, reads: 3, booked_at: iso(NOW), replied_at: iso(NOW) }).label, 'Replied');
  assert.equal(st({ replied_at: iso(NOW) }).key, 'replied');
});

test('"opened" is never shown to the owner, whatever the row holds', () => {
  const { ctx, run } = hub();
  const rows = [row(), row({ id: 'f2', sent: 1, reads: 2, last_read_at: iso(NOW - H) }), row({ id: 'f3', booked_at: iso(NOW) }),
    row({ id: 'f4', replied_at: iso(NOW) }), row({ id: 'f5', stopped_at: iso(NOW), stop_reason: 'unsubscribed', unsubscribed_at: iso(NOW) })];
  ctx.fuSRef.rows = rows;
  const html = run('fuRender(' + NOW + ')') + run('fuOpenForm(); fuRender(' + NOW + ')');
  assert.doesNotMatch(html, /\bopen(ed|s)\b/i);
});

test('warm: read the page in the last 7 days and not booked, most recent first', () => {
  const { ctx } = hub();
  const rows = [
    row({ id: 'old', reads: 2, last_read_at: iso(NOW - 8 * D) }),
    row({ id: 'booked', reads: 1, last_read_at: iso(NOW - H), booked_at: iso(NOW) }),
    row({ id: 'never', reads: 0 }),
    row({ id: 'stop', reads: 1, last_read_at: iso(NOW - H), unsubscribed_at: iso(NOW) }),
    row({ id: 'a', reads: 1, last_read_at: iso(NOW - 3 * D) }),
    row({ id: 'b', reads: 4, last_read_at: iso(NOW - H) }),
  ];
  assert.deepEqual(Array.from(ctx.fuWarm(rows, NOW).map((r) => r.id)), ['b', 'a']);
  ctx.fuSRef.rows = rows;
  assert.equal(ctx.fuWarmCount(NOW), '2');
  const html = ctx.fuRender(NOW);
  assert.ok(html.indexOf('fu-warm') < html.indexOf('fu-table'), 'the warm list is at the top');
  assert.match(html, /4 times<\/b>, last 1 hour ago/);
  ctx.fuSRef.rows = [];
  assert.equal(ctx.fuWarmCount(NOW), '');
  assert.match(ctx.fuRender(NOW), /Nobody has read their page in the last 7 days/);
});

test('the form refuses what the database would refuse, in a sentence, without asking it', async () => {
  const { ctx, rpcs } = hub();
  assert.equal(ctx.fuValidate({ name: '', email: 'a@b.co', template: 'interested' }), 'Type their name.');
  assert.equal(ctx.fuValidate({ name: 'A', email: 'nope', template: 'interested' }), 'That email address does not look right.');
  assert.equal(ctx.fuValidate({ name: 'A', email: 'a@b.co', template: 'x' }), 'Pick one of the three follow-ups.');
  assert.equal(ctx.fuValidate({ name: 'A', email: 'a@b.co', template: 'later', note: 'x'.repeat(201) }).startsWith('Keep what they said'), true);
  const r = await ctx.fuStartOne({ name: '', email: '', template: 'interested' });
  assert.equal(r.ok, false);
  assert.equal(rpcs.length, 0, 'nothing reached the database');
});

test('Start a follow-up sends the six fields to followup_start and says when the first one goes, in their time', async () => {
  const { ctx, run, rpcs, toasts } = hub({
    followup_start: { id: 'f9', send_after: ['2026-12-10T15:30:00Z', '2026-12-14T16:05:00Z', '2026-12-17T15:50:00Z'], zone: 'America/Chicago' },
    followup_list: [],
  });
  run(`fuOpenForm(); fuSet('name','  Jane Doe '); fuSet('email','jane@acme.test'); fuSet('company','Acme');
       fuSet('note',"you're hiring two SDRs"); fuSet('template','doubtful'); fuSet('zone','America/Chicago')`);
  const r = await ctx.fuDoStart(null);
  assert.equal(r.ok, true);
  const call = rpcs.find((x) => x.name === 'followup_start');
  assert.deepEqual(JSON.parse(JSON.stringify(call.args)), { p_name: 'Jane Doe', p_email: 'jane@acme.test', p_company: 'Acme',
    p_note: "you're hiring two SDRs", p_template: 'doubtful', p_zone: 'America/Chicago' });
  assert.match(toasts[0], /Follow-up started for Jane Doe\. The first email goes Thu 10 Dec, 09:30 their time\./);
  assert.equal(ctx.fuSRef.open, false);
  assert.equal(ctx.fuSRef.draft.name, '', 'the form is cleared');
});

test('a refusal from the database is shown on the form, and nothing is lost', async () => {
  const { ctx, run } = hub({ followup_start: new Error('They asked us to stop emailing on 30 Nov 2026. Nothing was sent.') });
  run(`fuOpenForm(); fuSet('name','Bob'); fuSet('email','bob@b.test')`);
  const r = await ctx.fuDoStart(null);
  assert.equal(r.ok, false);
  assert.match(ctx.fuSRef.formErr, /asked us to stop/);
  ctx.fuSRef.rows = [];
  assert.equal(ctx.fuSRef.draft.name, 'Bob');
  assert.match(ctx.fuRender(NOW), /asked us to stop/);
});

test('the preview asks followup_preview, needs no address, and shows each email at its time there', async () => {
  const { ctx, run, rpcs } = hub({ followup_preview: { zone: 'Europe/London', mails: [
    { step: 1, subject: 'The page I mentioned, <Jane>', body_text: 'Hi <Jane>,', send_after: '2026-12-10T09:30:00Z' }] } });
  run(`fuOpenForm(); fuSet('name','Jane')`);
  await ctx.fuDoPreview(null);
  const call = rpcs.find((x) => x.name === 'followup_preview');
  assert.equal('p_email' in call.args, false);
  ctx.fuSRef.rows = [];
  const html = ctx.fuRender(NOW);
  assert.match(html, /Thu 10 Dec, 09:30 their time/);
  assert.match(html, /The page I mentioned, &lt;Jane&gt;/);
  assert.doesNotMatch(html, /<Jane>/);
});

test('They replied, They said no thanks and Stop each go to followup_stop with their reason', async () => {
  const { ctx, rpcs } = hub({ followup_stop: { stopped: true }, followup_list: [] });
  for (const reason of ['replied', 'unsubscribed', 'owner']) await ctx.fuDoStop('f1', reason, null);
  assert.deepEqual(rpcs.filter((x) => x.name === 'followup_stop').map((x) => x.args.p_reason), ['replied', 'unsubscribed', 'owner']);
  ctx.fuSRef.rows = [row({ sent: 1, queued: 2 })];
  const running = ctx.fuRender(NOW);
  assert.match(running, /They replied/); assert.match(running, /They said no thanks/); assert.match(running, />Stop</);
  ctx.fuSRef.rows = [row({ sent: 3, queued: 0 })];
  const done = ctx.fuRender(NOW);
  assert.match(done, /They replied/, 'a reply can come after the last email');
  assert.doesNotMatch(done, />Stop</);
  assert.match(done, /All three sent/);
});

test('every name, company and call line the owner typed is escaped; buttons carry ids safely', () => {
  const { ctx } = hub();
  ctx.fuSRef.rows = [row({ id: "x');alert(1);//", name: '<img src=x onerror=alert(1)>', company: '"Acme" & <Sons>',
    call_note: '</td><script>bad()</script>', reads: 1, last_read_at: iso(NOW - H), sent: 1, queued: 2 })];
  const html = ctx.fuRender(NOW);
  assert.doesNotMatch(html, /<img src=x/);
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /&quot;Acme&quot; &amp; &lt;Sons&gt;/);
  assert.doesNotMatch(html, /fuDoStop\('x'\);alert/);
});

test('the owner opens a page as a preview, so his own look is never a read', () => {
  const { ctx } = hub();
  assert.equal(ctx.fuPageUrl(TOKEN, true), 'https://aviance.store/p#' + TOKEN + '?preview');
  assert.equal(ctx.fuPageUrl('not-a-token', true), '');
  ctx.fuSRef.rows = [row()];
  assert.match(ctx.fuRender(NOW), new RegExp('href="https://aviance.store/p#' + TOKEN + '\\?preview"'));
});

test('a database that is down is a sentence and a retry, never a blank screen', async () => {
  const { ctx } = hub({ followup_list: new Error('Failed to fetch') });
  await ctx.fuLoad();
  const html = ctx.fuRender(NOW);
  assert.match(html, /role="alert"/);
  assert.match(html, /Try again/);
  assert.doesNotMatch(html, /undefined|null|NaN|\[object/);
  ctx.fuForget();
  assert.equal(ctx.fuSRef.rows, null);
});

/* ═════════════ the personal page ═════════════ */

function page(storage) {
  const rpcs = [];
  const ctx = { console, Date, localStorage: storage || undefined };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(read('core.js'), ctx);
  vm.runInContext(read('p.js'), ctx);
  ctx.fakeDb = { async rpc(name, args) { rpcs.push({ name, args }); return { data: { counted: true }, error: null }; } };
  return { ctx, rpcs, run: (s) => vm.runInContext(s, ctx) };
}

test('the address: a 48-hex token in the fragment, with ?stop or ?preview, and nothing else', () => {
  const { ctx } = page();
  const p = (h) => JSON.parse(JSON.stringify(ctx.ppParseHash(h)));
  assert.deepEqual(p('#' + TOKEN), { token: TOKEN, stop: false, preview: false });
  assert.deepEqual(p('#' + TOKEN + '?stop'), { token: TOKEN, stop: true, preview: false });
  assert.deepEqual(p('#' + TOKEN + '&stop'), { token: TOKEN, stop: true, preview: false }, 'a mail client that rewrote ? to &');
  assert.deepEqual(p('#' + TOKEN.toUpperCase() + '?preview'), { token: TOKEN, stop: false, preview: true });
  for (const bad of ['', '#', '#abc', '#' + TOKEN + 'x', '#' + 'g'.repeat(48), '#' + TOKEN + '?drop'])
    assert.equal(ctx.ppParseHash(bad).token, '', bad);
});

test('a read needs 8 visible seconds; hidden time, and a sleeping laptop, do not count', () => {
  const { ctx } = page();
  let s = ctx.ppTrackStart(0), sent = [];
  const feed = (ev) => { const o = ctx.ppTrack(s, ev); s = o.state; if (o.send) sent.push(o.send); };
  for (let t = 1000; t <= 5000; t += 1000) feed({ type: 'tick', at: t, visible: true });
  for (let t = 8000; t <= 30000; t += 1000) feed({ type: 'tick', at: t, visible: false });
  assert.deepEqual(sent, [], '5 visible seconds and a hidden tab: not yet');
  feed({ type: 'tick', at: 600000, visible: true });          // the laptop woke up ten minutes later
  assert.deepEqual(sent, [], 'a jump in the clock is at most 2 seconds of reading');
  feed({ type: 'tick', at: 601000, visible: true });
  assert.deepEqual(sent, ['dwell'], 'the eighth visible second');
});

test('a real scroll or a real click counts at once; a scripted one never does; one report a visit', () => {
  const { ctx } = page();
  let s = ctx.ppTrackStart(0);
  let o = ctx.ppTrack(s, { type: 'scroll', trusted: false, y: 900 }); assert.equal(o.send, '');
  o = ctx.ppTrack(s, { type: 'click', trusted: false }); assert.equal(o.send, '');
  o = ctx.ppTrack(s, { type: 'scroll', trusted: true, y: 10 }); assert.equal(o.send, '', 'a layout nudge is not a scroll');
  o = ctx.ppTrack(s, { type: 'scroll', trusted: true, y: 120 }); assert.equal(o.send, 'scroll'); s = o.state;
  o = ctx.ppTrack(s, { type: 'click', trusted: true }); assert.equal(o.send, '', 'nothing while the first report is out');
  s = ctx.ppAnswer(s, { counted: true });
  o = ctx.ppTrack(s, { type: 'click', trusted: true }); assert.equal(o.send, '', 'counted: nothing more this visit');
  s = ctx.ppAnswer(ctx.ppTrack(ctx.ppTrackStart(0), { type: 'click', trusted: true }).state, { counted: false, why: 'already' });
  assert.equal(s.done, true, 'the server said already: stop');
});

test('"not yet" from the server is asked again 15 seconds later, at most four times', () => {
  const { ctx } = page();
  let s = ctx.ppTrackStart(0), sends = 0;
  for (let t = 1000; t <= 120000; t += 1000) {
    const o = ctx.ppTrack(s, { type: 'tick', at: t, visible: true }); s = o.state;
    if (o.send) { sends++; s = ctx.ppAnswer(s, { counted: false, why: 'too_soon' }); }
  }
  assert.equal(sends, 4);
  assert.equal(s.done, true);
});

test('the owner signed in to Aviance OS on this browser is recognised by the key, not the session', () => {
  const store = (keys) => ({ length: keys.length, key: (i) => keys[i] });
  const { ctx } = page();
  assert.equal(ctx.ppOwnerHere(store(['sb-zjbxnkpktbghhudjbxhk-auth-token'])), true);
  assert.equal(ctx.ppOwnerHere(store(['avianceTheme'])), false);
  assert.equal(ctx.ppOwnerHere({ get length() { throw new Error('denied') } }), false);
});

test('the page: their name, the call line, the offer, the guarantee, Book a time; everything escaped', () => {
  const { ctx } = page();
  const html = ctx.ppPageHtml({ first: '<b>Jane</b>', company: 'Acme & <Sons>', note: 'you said "hi" <script>x()</script>.',
    template: 'interested', stopped: false, booked: false }, TOKEN);
  assert.doesNotMatch(html, /<script>|<b>Jane/);
  assert.match(html, /Acme &amp; &lt;Sons&gt;/);
  assert.match(html, /You mentioned you said &quot;hi&quot; &lt;script&gt;/);
  assert.match(html, /double/);
  assert.match(html, /\$6,000/);
  assert.equal((html.match(/href="https:\/\/www\.aviance\.online\/book"/g) || []).length, 2, 'two Book a time buttons');
  assert.match(html, new RegExp('href="#' + TOKEN + '\\?stop"'), 'the stop link on the page too');
  const links = html.match(/href="[^"]+"/g);
  for (const l of links) assert.match(l, /^href="(https:\/\/www\.aviance\.online\/book|#[0-9a-f]{48}\?stop)"$/, l);
  assert.doesNotMatch(html, /<img/);
  for (const t of ['later', 'doubtful']) assert.match(ctx.ppPageHtml({ first: 'Jane', template: t }, TOKEN), /your team|Jane/);
  assert.doesNotMatch(ctx.ppPageHtml({ first: 'Jane' }, TOKEN), /From our call/, 'no call line, no empty quote');
});

test('the stopped page says it plainly, and a dead link says what to do', () => {
  const { ctx } = page();
  assert.match(ctx.ppStoppedHtml(true, TOKEN), /No more emails from me/);
  assert.match(ctx.ppStoppedHtml(false, TOKEN), /Nothing was changed/);
  assert.match(ctx.ppDeadHtml(false), /This link is not working/);
  assert.match(ctx.ppDeadHtml(true), /could not reach/);
});

test('the page talks to the database through three functions only, with the token and nothing else', async () => {
  const { ctx, rpcs } = page();
  await ctx.ppRpc('followup_seen', { p_token: TOKEN, p_how: 'dwell' }, ctx.fakeDb);
  assert.deepEqual(JSON.parse(JSON.stringify(rpcs[0])), { name: 'followup_seen', args: { p_token: TOKEN, p_how: 'dwell' } });
  const src = read('p.js');
  const names = [...src.matchAll(/ppRpc\('([a-z_]+)'/g)].map((m) => m[1]).sort();
  assert.deepEqual([...new Set(names)], ['followup_page', 'followup_seen', 'followup_unsubscribe']);
  assert.doesNotMatch(src, /localStorage\.setItem|document\.cookie|navigator\.userAgent|sessionStorage/);
  assert.match(src, /persistSession:false/);
  assert.match(src, /pp\.quiet = a\.preview \|\| ppOwnerHere\(\)/);
});

test('p.html loads the database client, core.js and p.js, and keeps out of search and Referer', () => {
  const html = read('p.html');
  const scripts = [...html.matchAll(/<script src="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(scripts.map((s) => s.replace(/^https:\/\/cdn\.jsdelivr\.net.*/, 'supabase')), ['supabase', 'core.js', 'p.js']);
  assert.match(html, /integrity="sha384-/);
  assert.match(html, /name="robots" content="noindex,nofollow"/);
  assert.match(html, /name="referrer" content="no-referrer"/);
});

/* ═════════════ the database, by its text ═════════════ */

const sql = read('supabase/migrations/20261211_followups.sql');
const fn = (name) => { const at = sql.indexOf('function public.' + name + '('); return sql.slice(at, sql.indexOf('$fn$;', at)); };

test('SQL: no pixel and no redirect; one page link and one stop link, on our own domain', () => {
  assert.match(sql, /'https:\/\/aviance\.store\/p#'/);
  assert.doesNotMatch(fn('fu_html'), /<img/);
  assert.match(sql, /Reply "no thanks" and I''ll stop/);
  assert.match(fn('fu_html'), /fu_esc\(p_text\)/, 'the HTML is escaped before anything is linked');
});

test('SQL: a read is checked by the server: sent, 20 seconds, dwell, once per 30 minutes, never the owner', () => {
  const s = fn('followup_seen');
  assert.match(s, /'not_sent'/);
  assert.match(s, /v_sent \+ interval '20 seconds'/);
  assert.match(s, /interval '7 seconds'/);
  assert.match(s, /interval '30 minutes'/);
  assert.match(s, /if public\.is_admin\(\) then return/);
  assert.match(s, /'followup_read'/);
  assert.match(s, /'followup_read:' \|\| f\.id/, 'deduped per person');
  assert.match(fn('fu_match_bookings'), /'followup_booked'/);
});

test('SQL: anon may call exactly the page, the read and the stop; the owner functions check is_admin', () => {
  assert.match(sql, /grant execute on function public\.followup_page\(text\), public\.followup_seen\(text,text\),\s+public\.followup_unsubscribe\(text\) to anon, authenticated;/);
  for (const f of ['followup_start', 'followup_stop', 'followup_list', 'followup_preview'])
    assert.match(fn(f), /if not public\.is_admin\(\) then raise exception/, f);
  assert.match(sql, /revoke all on public\.followups, public\.followup_mails, public\.followup_reads from anon;/);
  assert.match(sql, /'other', at\[i\]/, 'mail_outbox.kind stays inside the live check');
});

test('SQL: stopping cancels every email not yet picked up, and a booking stops it without ever blocking the booking', () => {
  assert.match(fn('fu_end'), /set status = 'cancelled'/);
  assert.match(fn('fu_end'), /o\.status in \('pending','failed'\)/);
  const t = fn('trg_followup_booked');
  assert.match(t, /exception when others then null;/);
  assert.match(sql, /create trigger followup_booked after insert or update of email on public\.discovery_bookings/);
  assert.match(fn('followup_start'), /They asked us to stop emailing on/);
});

/* ═════════════ the shell ═════════════ */

test('index.html loads followups.js after prospects.js and its stylesheet; nothing else in the shell changed for it', () => {
  const html = read('index.html');
  assert.ok(html.indexOf('<script src="prospects.js"></script>') < html.indexOf('<script src="followups.js"></script>'));
  assert.match(html, /<link rel="stylesheet" href="followups\.css">/);
  assert.doesNotMatch(html, /src="p\.js"/, 'the hub never loads the prospect page script');
});

test('Prospects: the owner gets two tabs with his follow-ups first; anybody else gets the list exactly as before', () => {
  const ctx = { console, Date, setTimeout, clearTimeout, Intl, document: { getElementById: () => null },
    authUser: { role: 'admin' }, sb: { rpc: async () => ({ data: [], error: null }), from: () => ({ select() { return this }, order() { return this }, eq() { return this },
      range() { return Promise.resolve({ data: [], error: null, count: 0 }) }, then(r) { return Promise.resolve({ data: [], error: null }).then(r) } }) } };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(read('core.js'), ctx);
  vm.runInContext(read('prospects.js'), ctx);
  vm.runInContext(read('followups.js'), ctx);
  const owner = vm.runInContext('viewProspects()', ctx);
  assert.match(owner, /role="tablist"/);
  assert.ok(owner.indexOf('Your follow-ups') < owner.indexOf('Client campaigns'));
  assert.match(owner, /id="fuHost"/);
  assert.match(owner, /id="prListHost"/);
  assert.match(owner, /id="prPane-campaigns" role="tabpanel" aria-labelledby="prTab-campaigns" hidden/);
  ctx.authUser = { role: 'prospect' };
  const seat = vm.runInContext('viewProspects()', ctx);
  assert.doesNotMatch(seat, /tablist|fuHost/);
  vm.runInContext("fuS.rows = []; prForget()", ctx);
  assert.equal(vm.runInContext('fuS.rows', ctx), null, 'sign-out forgets the follow-ups too');
});
