// Alerts to the owner's email.
//
// The rules worth not breaking:
//   * every alert email's subject starts with "Aviance Alert" (his Gmail filter looks for it)
//   * a link in the email only ever goes to a place inside the hub
//   * whatever an alert says, it reaches the email as text, never as HTML
//   * alert email cannot be turned on without an address that looks like one
//   * only the owner reads or changes the setting; only the edge function claims alerts
//   * no more than 30 alerts are emailed an hour, and one address is never a sender
//   * the app password never reaches a log, a response or the database
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => readFileSync(join(root, f), 'utf8');
const sql = read('supabase/migrations/20261226_alert_mail.sql');
const fn = read('supabase/functions/alert-mail/index.ts');
const shapeSrc = read('supabase/functions/alert-mail/shape.ts');
const code = read('alertmail.js');

const plain = (v) => JSON.parse(JSON.stringify(v));

/* ---- shape.ts, run as it is (minus its one export line) ---------------- */

function shape() {
  const lines = shapeSrc.trimEnd().split('\n');
  assert.match(lines[lines.length - 1], /^export \{[^}]+\};$/, 'shape.ts ends with its one export line');
  const body = lines.slice(0, -1).join('\n');
  assert.doesNotMatch(body, /^\s*(import|export)\b/m, 'shape.ts has no other import or export');
  assert.doesNotMatch(body, /\bDeno\b|npm:|https?:\/\/esm\.sh/, 'shape.ts uses nothing from Deno or npm');
  const ctx = {};
  vm.createContext(ctx);
  vm.runInContext(body, ctx, { filename: 'shape.ts' });
  return ctx;
}
const S = shape();

test('one alert: the subject is "Aviance Alert: <label> — <first line>"', () => {
  const s = S.amSubject([{ kind: 'sender_reply', text: 'Jane Doe replied\nRe: quick one: yes, send it over', link: '#sender' }]);
  assert.equal(s, 'Aviance Alert: Email reply - Jane Doe replied');
  assert.equal(S.amSubject([{ kind: 'fb_lead', text: 'New Facebook lead: Sam at Acme' }]), 'Aviance Alert: Facebook lead - New Facebook lead: Sam at Acme');
});

test('several alerts: the subject counts them and names each kind once', () => {
  const s = S.amSubject([
    { kind: 'sender_reply', text: 'A replied' }, { kind: 'fb_lead', text: 'B' }, { kind: 'sender_reply', text: 'C replied' },
  ]);
  assert.equal(s, 'Aviance Alert: 3 new (Email reply, Facebook lead)');
});

test('every subject starts with "Aviance Alert", whatever the alert says', () => {
  for (const alerts of [[], [{}], [{ kind: null, text: null }], [{ kind: 'x', text: '' }], [{ kind: 'a' }, { kind: 'b' }],
    [{ kind: 'Subject: hi', text: 'Re: Aviance' }]]) {
    assert.ok(S.amSubject(alerts).startsWith('Aviance Alert'), JSON.stringify(alerts));
  }
});

test('the first line is clipped to 70 characters and a subject never carries a line break', () => {
  const long = 'x'.repeat(200);
  const s = S.amSubject([{ kind: 'ig_queue', text: long }]);
  const first = s.split(' - ')[1];
  assert.equal(first.length, 70);
  assert.ok(first.endsWith('...'));
  const sly = S.amSubject([{ kind: 'sender_reply', text: 'Jane replied\r\nBcc: someone@else.example' }]);
  assert.doesNotMatch(sly, /[\r\n]/);
  assert.doesNotMatch(sly, /Bcc/, 'only the first line is in the subject');
  const sly2 = S.amSubject([{ kind: 'fb\r\nBcc: x@y.z', text: 'hello' }, { kind: 'b', text: 'c' }]);
  assert.doesNotMatch(sly2, /[\r\n]/);
  assert.ok(S.amSubject(Array.from({ length: 40 }, (_, i) => ({ kind: 'kind_number_' + i, text: 't' }))).length <= 200);
});

test('labels: the known kinds have their names, any other kind reads as words', () => {
  assert.equal(S.amLabel('fb_lead'), 'Facebook lead');
  assert.equal(S.amLabel('sender_reply'), 'Email reply');
  assert.equal(S.amLabel('ig_queue'), 'Instagram list ready');
  assert.equal(S.amLabel('ig_pool_low'), 'Instagram pool low');
  assert.equal(S.amLabel('ig_finder_key'), 'Instagram finder needs its key');
  assert.equal(S.amLabel('booking_done'), 'booking done');
  assert.equal(S.amLabel(''), 'Alert');
  assert.equal(S.amLabel('constructor'), 'constructor', 'a kind is never looked up on the object itself');
});

test('a link only ever goes to a place inside the hub', () => {
  assert.equal(S.amLink('#sender'), 'https://aviance.store/#sender');
  assert.equal(S.amLink('#inquiry/9f1c-22'), 'https://aviance.store/#inquiry/9f1c-22');
  assert.equal(S.amLink('#facebook'), 'https://aviance.store/#facebook');
  for (const bad of ['javascript:alert(1)', '//x', '//evil.example/#a', 'https://evil.example', '#' + 'a'.repeat(161), '#',
    '#a b', '#a"onclick="x', '#a<b', '#a\nb', '#a?x=1', ' #sender', '', null, undefined, 42, {}]) {
    assert.equal(S.amLink(bad), 'https://aviance.store/', String(bad).slice(0, 30));
  }
  assert.equal(S.amLink('#' + 'a'.repeat(160)), 'https://aviance.store/#' + 'a'.repeat(160));
});

test('hostile alert text reaches the email as text, never as HTML', () => {
  const nasty = '<script>alert(1)</script>\n<img src=x onerror="steal()">\n\'"&';
  const html = S.amHtml([{ kind: '<b>kind</b>', text: nasty, link: '"><script>x</script>' }]);
  assert.doesNotMatch(html, /<script/i);
  assert.doesNotMatch(html, /<img/i);
  assert.doesNotMatch(html, /onerror="/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /&#39;&quot;&amp;/);
  assert.match(html, /href="https:\/\/aviance\.store\/"/, 'a bad link falls back to the front page');
  // the only tags in the email are the ones shape.ts writes itself
  const tags = [...html.matchAll(/<\/?([a-z0-9]+)/gi)].map((m) => m[1].toLowerCase());
  assert.deepEqual([...new Set(tags)].sort(), ['a', 'br', 'div']);
  assert.equal(S.amEsc('<>&"\''), '&lt;&gt;&amp;&quot;&#39;');
});

test('the body lists each alert: its label, its lines and its link, in text and in HTML', () => {
  const alerts = [
    { kind: 'sender_reply', text: 'Jane replied\nRe: hello: sounds good', link: '#sender' },
    { kind: 'ig_queue', text: 'Today\'s Instagram list is ready: 20 people.', link: 'javascript:alert(1)' },
  ];
  const m = S.amShape(alerts);
  assert.equal(m.subject, 'Aviance Alert: 2 new (Email reply, Instagram list ready)');
  assert.match(m.text, /^Email reply\nJane replied\nRe: hello: sounds good\nOpen: https:\/\/aviance\.store\/#sender\n\nInstagram list ready\n/);
  assert.match(m.text, /Open: https:\/\/aviance\.store\/\n/);
  assert.doesNotMatch(m.text, /javascript:/);
  assert.match(m.html, /href="https:\/\/aviance\.store\/#sender"/);
  assert.doesNotMatch(m.html, /javascript:/);
  assert.match(m.html, /Jane replied<br>Re: hello: sounds good/);
});

/* ---- alertmail.js, with a pretend database ----------------------------- */

function shell(answer, user) {
  const calls = [];
  const els = {};
  const builder = (table, rpc) => {
    const q = { table, rpc: rpc || '', op: 'select', filters: [], patch: null, cols: null };
    const api = {
      select: (c) => { if (q.op === 'select') q.cols = c; return api; },
      eq: (c, v) => { q.filters.push(['eq', c, v]); return api; },
      order: () => api, limit: () => api, maybeSingle: () => api,
      update: (p) => { q.op = 'update'; q.patch = p; return api; },
      insert: () => { q.op = 'insert'; return api; },
      delete: () => { q.op = 'delete'; return api; },
      then: (res, rej) => { calls.push(q); return Promise.resolve(answer ? answer(q) : { data: null, error: null }).then(res, rej); },
    };
    return api;
  };
  const ctx = {
    console, Intl, Date, Math, Promise, JSON,
    document: { getElementById: (id) => els[id] || null },
    sb: { from: (t) => builder(t), rpc: (name) => builder('', name) },
    authUser: user === undefined ? { role: 'admin' } : user,
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(read('core.js'), ctx);
  vm.runInContext(code, ctx);
  const run = (src) => vm.runInContext(src, ctx);
  const el = (id, props) => { els[id] = Object.assign({ innerHTML: '' }, props || {}); return els[id]; };
  return { ctx, run, calls, el, els };
}

const ROW = { enabled: false, email: '', scope: 'outreach', last_sent_at: null, last_error: '', updated_at: '2026-12-26T00:00:00Z' };
const serving = (row) => (q) => (q.op === 'select' ? { data: row, error: null } : { data: null, error: null });

test('the address must look like one, and it cannot be on without one', () => {
  const { run } = shell();
  const check = (v) => plain(run(`amCheck(${JSON.stringify(v)})`));
  assert.equal(check({ enabled: true, email: '', scope: 'outreach' }).ok, false, 'on with no address');
  assert.equal(check({ enabled: true, email: '   ', scope: 'outreach' }).ok, false, 'on with spaces');
  assert.equal(check({ enabled: false, email: '', scope: 'outreach' }).ok, true, 'off with no address is fine');
  for (const bad of ['jane', 'jane@', '@x.co', 'jane@x', 'jane doe@x.co', 'jane@x .co', 'a@b@c.co', 'x'.repeat(250) + '@x.co']) {
    assert.equal(check({ enabled: false, email: bad, scope: 'all' }).ok, false, bad.slice(0, 20));
    assert.equal(check({ enabled: true, email: bad, scope: 'all' }).ok, false, bad.slice(0, 20));
  }
  assert.deepEqual(check({ enabled: true, email: '  owner@example.com ', scope: 'all' }).data,
    { enabled: true, email: 'owner@example.com', scope: 'all' });
  assert.equal(check({ enabled: true, email: 'owner@example.com', scope: 'everything' }).ok, false, 'an unknown choice');
  assert.equal(check({ enabled: 'yes please', email: 'owner@example.com', scope: 'all' }).data.enabled, false, 'only a real yes turns it on');
});

test('saving writes the one row, and a refused save writes nothing', async () => {
  const { run, calls } = shell(serving(ROW));
  const bad = plain(await run(`amSave({enabled: true, email: 'not-an-address', scope: 'outreach'})`));
  assert.equal(bad.ok, false);
  assert.match(bad.error, /does not look like an email address/);
  assert.equal(calls.filter((q) => q.op !== 'select').length, 0, 'nothing was written');

  const blank = plain(await run(`amSave({enabled: true, email: '', scope: 'outreach'})`));
  assert.equal(blank.ok, false);
  assert.equal(calls.filter((q) => q.op !== 'select').length, 0);

  const ok = plain(await run(`amSave({enabled: true, email: 'owner@example.com', scope: 'all'})`));
  assert.equal(ok.ok, true);
  const writes = calls.filter((q) => q.op === 'update');
  assert.equal(writes.length, 1);
  assert.equal(writes[0].table, 'owner_alert_mail');
  assert.deepEqual(plain(writes[0].filters), [['eq', 'id', 1]]);
  assert.deepEqual(Object.keys(writes[0].patch).sort(), ['email', 'enabled', 'scope', 'updated_at']);
  assert.equal(writes[0].patch.email, 'owner@example.com');
  assert.equal(writes[0].patch.enabled, true);
  assert.equal(writes[0].patch.scope, 'all');
  assert.ok(!calls.some((q) => q.op === 'insert' || q.op === 'delete' || q.rpc), 'it only ever reads and updates the row');
});

test('reading: the row comes back in the house shape, and only the owner may', async () => {
  const a = shell(serving({ ...ROW, enabled: true, email: 'owner@example.com' }));
  const r = plain(await a.run('amLoad()'));
  assert.equal(r.ok, true);
  assert.equal(r.data.email, 'owner@example.com');
  assert.equal(a.calls[0].table, 'owner_alert_mail');
  assert.deepEqual(plain(a.calls[0].filters), [['eq', 'id', 1]]);

  for (const user of [{ role: 'employee' }, { role: 'client' }, null]) {
    const b = shell(serving(ROW), user);
    assert.equal(plain(await b.run('amLoad()')).ok, false);
    assert.equal(plain(await b.run(`amSave({enabled: true, email: 'x@example.com', scope: 'all'})`)).ok, false);
    assert.equal(b.calls.length, 0, 'nobody else even asks the database');
    assert.equal(b.run('amPanelHtml()'), '', 'and nobody else is shown the card');
  }
});

test('a database without the table gets one calm sentence, not an error dump', async () => {
  const { run } = shell(() => ({ data: null, error: { message: 'relation "public.owner_alert_mail" does not exist', code: '42P01' } }));
  const r = plain(await run('amLoad()'));
  assert.equal(r.ok, false);
  assert.match(r.error, /not set up yet/);
  const html = run('amPanelHtml()');
  assert.match(html, /Alerts to your email/);
  assert.match(html, /Alerts by email are not set up yet\. Run 20261226_alert_mail\.sql/);
  assert.doesNotMatch(html, /relation|42P01|<form/);
  assert.doesNotMatch(html, /role="alert"/, 'calm: it is not announced as an error');
});

test('the card: title, switch, address, the two choices, Save, and the Gmail sentence', async () => {
  const { run } = shell(serving({ ...ROW, enabled: true, email: 'owner@example.com', scope: 'all', last_sent_at: new Date().toISOString() }));
  await run('amLoad()');
  const html = run('amPanelHtml()');
  assert.match(html, /<h4[^>]*>Alerts to your email<\/h4>/);
  assert.match(html, /<input type="checkbox" id="amOn" role="switch" checked>/);
  assert.match(html, /<label for="amEmail">/);
  assert.match(html, /id="amEmail" type="email"[^>]*value="owner@example\.com"/);
  assert.match(html, /Outreach only \(email replies, Instagram, Facebook\)/);
  assert.match(html, /Everything the hub alerts about/);
  assert.match(html, /id="amScope_all" value="all" checked/);
  assert.doesNotMatch(html, /id="amScope_outreach" value="outreach" checked/);
  assert.match(html, /<button type="submit" class="btn">Save<\/button>/);
  assert.match(html, /Last sent just now\./);
  assert.ok(html.includes('Every alert email starts with &quot;Aviance Alert&quot;. In the Gmail app on your phone, make a label for those and turn on its notifications so your phone buzzes.'));
  // every handler in the card is one of this file's own
  for (const m of html.matchAll(/\son[a-z]+="([^"]*)"/g)) assert.match(m[1], /^am[A-Z]\w*\(/, m[1]);
});

test('whatever the database holds is escaped before it is shown', async () => {
  const nasty = '"><img src=x onerror=alert(1)>';
  const { run } = shell(serving({ ...ROW, email: nasty, scope: '"><script>', last_error: '<script>alert(2)</script>' }));
  await run('amLoad()');
  const html = run('amPanelHtml()');
  assert.doesNotMatch(html, /<img|<script/i);
  assert.match(html, /&quot;&gt;&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(html, /Last try did not go: &lt;script&gt;alert\(2\)&lt;\/script&gt;/);
  assert.match(html, /id="amScope_outreach" value="outreach" checked/, 'an unknown choice falls back to outreach only');

  // and so is a database complaint, and the note after a save
  const b = shell((q) => (q.op === 'select' ? { data: ROW, error: null } : { data: null, error: { message: '<b onmouseover=x>boom</b>' } }));
  await b.run('amLoad()');
  await b.run(`amSave({enabled: false, email: '', scope: 'outreach'})`);
  const said = b.run('amPanelHtml()');
  assert.doesNotMatch(said, /<b onmouseover/);
  assert.match(said, /role="alert"/);
});

test('mounting paints into the element it is given, and reads the fields from there', async () => {
  const { run, el, calls } = shell(serving({ ...ROW, email: 'old@example.com' }));
  const host = el('anyHostAtAll');
  const r = plain(await run(`amMount('anyHostAtAll')`));
  assert.equal(r.ok, true);
  assert.match(host.innerHTML, /Alerts to your email/);
  assert.match(host.innerHTML, /old@example\.com/);

  el('amOn', { checked: true });
  el('amEmail', { value: ' new@example.com ' });
  el('amScope_outreach', { checked: false });
  el('amScope_all', { checked: true });
  let stopped = false;
  const saved = plain(await run('amSubmit')({ preventDefault() { stopped = true; } }));
  assert.equal(stopped, true);
  assert.equal(saved.ok, true);
  const w = calls.filter((q) => q.op === 'update')[0];
  assert.equal(w.patch.email, 'new@example.com');
  assert.equal(w.patch.enabled, true);
  assert.equal(w.patch.scope, 'all');
  assert.match(host.innerHTML, /Saved\./);

  // a host that is not on this screen is not an error
  assert.equal(plain(await run(`amMount('notHere')`)).ok, true);
});

test('forgetting wipes everything the last person left', async () => {
  const { run, el } = shell(serving({ ...ROW, email: 'owner@example.com' }));
  el('h');
  await run(`amMount('h')`);
  await run(`amSave({enabled: true, email: 'bad', scope: 'all'})`);
  run('amForget()');
  assert.deepEqual(plain(run('am')), { row: null, err: '', loaded: false, note: null, host: '', busy: false });
  assert.doesNotMatch(run('amPanelHtml()'), /owner@example\.com/);
});

test('the file keeps to its own names and never builds HTML from unescaped values', () => {
  const stripped = code.replace(/\/\*[\s\S]*?\*\//g, '');
  for (const m of stripped.matchAll(/^(?:async\s+)?function\s+(\w+)|^(?:const|let|var)\s+(\w+)/gm)) {
    assert.match(m[1] || m[2], /^(am|AM_)/, (m[1] || m[2]) + ' is not prefixed am');
  }
  assert.doesNotMatch(stripped, /addEventListener|window\.on|document\.write|localStorage|\beval\(/);
  assert.doesNotMatch(stripped, /location\.hash|\bgo\(/, 'it does not assume which screen it is on');
});

/* ---- the migration ------------------------------------------------------ */

const sqlCode = sql.replace(/^\s*--.*$/gm, '');
const fnBody = (name) => {
  const m = new RegExp('create or replace function public\\.' + name + '\\([\\s\\S]*?\\$fn\\$([\\s\\S]*?)\\$fn\\$').exec(sqlCode);
  assert.ok(m, 'function ' + name + ' is in the migration');
  return m[1];
};

test('the settings row: one row, off to begin with, owner only', () => {
  assert.match(sqlCode, /create table if not exists public\.owner_alert_mail \(\s*id\s+integer primary key default 1 check \(id = 1\)/);
  assert.match(sqlCode, /enabled\s+boolean not null default false/);
  assert.match(sqlCode, /scope\s+text not null default 'outreach' check \(scope in \('outreach', 'all'\)\)/);
  assert.match(sqlCode, /char_length\(email\) <= 254/);
  assert.match(sqlCode, /check \(not enabled or email <> ''\)/);
  assert.match(sqlCode, /insert into public\.owner_alert_mail \(id\) values \(1\) on conflict \(id\) do nothing/);
  assert.match(sqlCode, /alter table public\.owner_alert_mail enable row level security/);
  const policies = [...sqlCode.matchAll(/create policy "[^"]+" on public\.owner_alert_mail\s+for (\w+) to authenticated ([^;]+);/g)];
  assert.deepEqual(policies.map((p) => p[1]).sort(), ['select', 'update']);
  for (const p of policies) assert.match(p[2], /public\.is_admin\(\)/);
  assert.doesNotMatch(sqlCode, /using \(true\)|\bto anon\b|\bto public\b(?!\.)/);
  assert.match(sqlCode, /revoke all on public\.owner_alert_mail from anon/);
});

test('owner_alerts learns which rows were emailed', () => {
  assert.match(sqlCode, /alter table public\.owner_alerts add column if not exists mailed_at timestamptz/);
  assert.match(sqlCode, /create index if not exists owner_alerts_unmailed on public\.owner_alerts \(created_at\) where mailed_at is null/);
});

test('claim, done, unclaim and the inbox picker are for the service role only', () => {
  const revoke = /revoke all on function ([^;]+?) from public, anon, authenticated;/g;
  const revoked = [...sqlCode.matchAll(revoke)].map((m) => m[1]).join(' ');
  const grant = /grant execute on function ([^;]+?) to service_role;/.exec(sqlCode)[1];
  for (const sig of ['public.owner_alert_mail_claim(integer)', 'public.owner_alert_mail_done(boolean, text)',
    'public.owner_alert_mail_unclaim(bigint[])', 'public.owner_alert_mail_inbox()']) {
    assert.ok(revoked.includes(sig), sig + ' is revoked from public, anon and authenticated');
    assert.ok(grant.includes(sig), sig + ' is granted to the service role');
  }
  assert.doesNotMatch(sqlCode, /grant execute[^;]*owner_alert_mail[^;]*to[^;]*(authenticated|anon|public)/);
  for (const name of ['owner_alert_mail_claim', 'owner_alert_mail_done', 'owner_alert_mail_unclaim', 'owner_alert_mail_inbox']) {
    assert.match(sqlCode, new RegExp('function public\\.' + name + "\\([^$]*security definer set search_path to 'public'"));
  }
});

test('the claim: off means nothing, two hours, in scope, oldest first, stamped, and 30 an hour at most', () => {
  const b = fnBody('owner_alert_mail_claim');
  assert.match(b, /if not found or not s\.enabled or btrim\(coalesce\(s\.email, ''\)\) = '' then return; end if;/);
  assert.match(b, /a\.mailed_at is null/);
  assert.match(b, /a\.created_at > now\(\) - interval '2 hours'/);
  assert.match(b, /a\.kind in \('sender_reply', 'fb_lead', 'ig_queue', 'ig_pool_low', 'ig_finder_key'\)/);
  assert.match(b, /a\.kind like 'sender\\_%' or a\.kind like 'ig\\_%' or a\.kind like 'fb\\_%'/);
  assert.match(b, /s\.scope = 'all'[\s\S]*k\.mode = 'off'/);
  assert.match(b, /order by a\.created_at, a\.id/);
  assert.match(b, /for update of a skip locked/);
  assert.match(b, /set mailed_at = now\(\)/);
  // the hourly ceiling
  assert.match(b, /count\(\*\) into v_used from public\.owner_alerts a where a\.mailed_at > now\(\) - interval '1 hour'/);
  assert.match(b, /30 - v_used/);
  assert.match(b, /if v_take <= 0 then return; end if;/);
  assert.match(sql, /they age\s*\n?-*\s*out and are simply never emailed/, 'the comment says what happens over the ceiling');
});

test('a failed email is put back, but only while the alert is young', () => {
  const b = fnBody('owner_alert_mail_unclaim');
  assert.match(b, /set mailed_at = null/);
  assert.match(b, /created_at > now\(\) - interval '30 minutes'/);
  const d = fnBody('owner_alert_mail_done');
  assert.match(d, /last_sent_at = now\(\)/);
  assert.match(d, /left\([\s\S]*, 300\)/);
});

test('the sending inbox: never limethsith, never paused or needing attention', () => {
  const b = fnBody('owner_alert_mail_inbox');
  assert.match(b, /lower\(btrim\(i\.email\)\) not like 'limethsith%'/);
  assert.match(b, /i\.state in \('active', 'ready', 'warming', 'resting'\)/);
  assert.doesNotMatch(b, /'paused'|'needs_attention'/);
  assert.match(b, /when 'active' then 0/);
  assert.match(b, /limit 1/);
  assert.doesNotMatch(b, /secret|vault/i, 'it hands back an id and an address, never a password');
});

test('a reply to a cold email raises an alert, and the trigger can never stop the reply being stored', () => {
  const b = fnBody('trg_owner_alert_sender_reply');
  assert.match(b, /perform public\.notify_owner\('sender_reply',/);
  assert.match(b, /'#sender', 'sender_reply:' \|\| new\.id, false\)/);
  assert.match(b, /\|\| ' replied'/);
  assert.match(b, /left\(v_said, 200\)/);
  assert.match(b, /<> 'reply' then return null/, 'an opt-out is not a reply worth a buzz');
  assert.match(b, /out of \(the \)\?office/, 'automatic mail is left out');
  assert.match(b, /exception when others then\s+return null;\s+end\s*$/, 'the guard is the last thing in the function');
  assert.doesNotMatch(b, /\braise\b/);
  assert.match(sqlCode, /drop trigger if exists sender_replies_owner_alert on public\.sender_replies;\s*create trigger sender_replies_owner_alert\s+after insert on public\.sender_replies\s+for each row execute function public\.trg_owner_alert_sender_reply\(\)/);
  assert.match(sqlCode, /insert into public\.owner_alert_kinds \(kind, label, mode, skip_own, source\) values\s+\('sender_reply', 'Outreach: someone replied to a cold email', 'instant'[\s\S]*?on conflict \(kind\) do nothing/);
});

test('the timer: its name, every minute, the secret header, and it comes last', () => {
  const at = sqlCode.indexOf("cron.schedule('aviance-alert-mail', '* * * * *'");
  assert.ok(at > 0);
  const cron = sqlCode.slice(at);
  assert.match(cron, /url\s+:= 'https:\/\/[a-z0-9]+\.supabase\.co\/functions\/v1\/alert-mail'/);
  assert.match(cron, /'x-aviance-secret', public\.aviance_webhook_secret\(\)/);
  assert.match(cron, /where public\.aviance_webhook_secret\(\) is not null/);
  assert.match(sqlCode, /perform cron\.unschedule\(jobid\) from cron\.job where jobname = 'aviance-alert-mail';/);
  // the same call the Instagram finder's timer makes
  const finder = read('supabase/migrations/20261224_instagram_finder.sql');
  const host = /url\s+:= '(https:\/\/[a-z0-9]+\.supabase\.co\/functions\/v1\/)ig-finder'/.exec(finder)[1];
  assert.ok(cron.includes(host + 'alert-mail'), 'the same project address as the finder');
  for (const f of ['create or replace function', 'create table', 'create policy', 'create trigger', 'alter table']) {
    assert.ok(sqlCode.lastIndexOf(f) < at, f + ' comes before the timer');
  }
  assert.match(sql, /PART 7\. THE TIMER — RUN THIS LAST, ONLY AFTER THE alert-mail FUNCTION IS DEPLOYED/);
});

test('the migration holds no secret and touches nothing it should not', () => {
  assert.doesNotMatch(sql, /eyJ[A-Za-z0-9_-]{10,}|Bearer\s|apikey|service_role_key|app_password\s*:=/i);
  assert.doesNotMatch(sql, /[A-Za-z0-9._%+-]+@(gmail|googlemail)\.com/i, 'no real address is written down');
  assert.doesNotMatch(sqlCode, /email-distributor|mail-tick|mail_outbox/);
  assert.doesNotMatch(sqlCode, /create or replace function public\.(notify_owner|sender_)/, 'notify_owner and the Sender are left alone');
  assert.doesNotMatch(sqlCode, /drop table|truncate|delete from/i);
});

/* ---- the edge function -------------------------------------------------- */

const fnCode = fn.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s\/\/ .*$/gm, '');

test('the function answers only the timer: the secret header, checked first', () => {
  assert.match(fnCode, /req\.headers\.get\("x-aviance-secret"\)/);
  assert.match(fnCode, /sb\.rpc\("aviance_webhook_secret"\)/);
  assert.match(fnCode, /if \(!given\) return false;/);
  assert.match(fnCode, /return given === secretCache;/);
  const serve = fnCode.slice(fnCode.indexOf('Deno.serve('));
  const firstLine = serve.split('\n')[1].trim();
  assert.equal(firstLine, 'if (!(await trusted(req))) return json({ ok: false }, 401);', 'nothing happens before the check');
});

test('the app password never reaches a log, a response or the database', () => {
  assert.doesNotMatch(fnCode, /console\.\w+/, 'the function logs nothing at all');
  assert.match(fnCode, /sb\.rpc\("sender_inbox_secret", \{ p_id: inbox\.id \}\)/, 'read from Vault the way sender-tick reads it');
  // every use of `pass` outside its own assignment: the emptiness test, the transport, the scrub
  const uses = [...fnCode.matchAll(/^.*\bpass\b.*$/gm)].map((m) => m[0].trim())
    .filter((l) => !/^let pass = "";$/.test(l) && !/^pass = String\(sec\.data \?\? ""\);$/.test(l)
      && !/^function transport\(email: string, pass: string\)/.test(l));
  for (const l of uses) {
    assert.ok(/auth: \{ user: email, pass \}/.test(l) || /if \(sec\.error \|\| !pass\)/.test(l)
      || /transport\(String\(inbox\.email\), pass\)\.sendMail/.test(l) || /scrub\(e, pass\)/.test(l), 'unexpected use of the password: ' + l);
  }
  assert.doesNotMatch(fnCode, /json\([^)]*\bpass\b/);
  assert.doesNotMatch(fnCode, /p_error:[^}]*\bpass\b/);
  assert.match(fnCode, /if \(secret\) t = t\.split\(secret\)\.join\("\[hidden\]"\);/);
  assert.match(fnCode, /const said = plain\(e, scrub\(e, pass\)\);/, 'an error is scrubbed before anything else reads it');
  assert.doesNotMatch(fn, /["'`][a-z]{4} ?[a-z]{4} ?[a-z]{4} ?[a-z]{4}["'`]|eyJ[A-Za-z0-9_-]{10,}/, 'nothing that looks like an app password or a key');
  assert.match(fnCode, /Deno\.env\.get\("SUPABASE_SERVICE_ROLE_KEY"\)/);
});

test('the scrub really removes the password from an error', () => {
  const src = /function scrub\(e: unknown, secret\?: string\): string \{([\s\S]*?)\n\}/.exec(fn)[1]
    .replace(/\(e as any\)/g, 'e');
  const scrub = new Function('e', 'secret', src);
  const out = scrub({ response: '535-5.7.8 bad login abcd efgh ijkl mnop\n again abcd efgh ijkl mnop' }, 'abcd efgh ijkl mnop');
  assert.doesNotMatch(out, /abcd efgh/);
  assert.match(out, /\[hidden\].*\[hidden\]/);
  assert.ok(scrub(new Error('x'.repeat(900)), 'pw').length <= 300);
});

test('it sends through Gmail the way sender-tick does', () => {
  const tick = read('supabase/functions/sender-tick/index.ts');
  const mailer = /import nodemailer from "(npm:nodemailer@[^"]+)";/.exec(tick)[1];
  assert.ok(fn.includes('import nodemailer from "' + mailer + '";'), 'the same nodemailer as sender-tick');
  assert.match(fnCode, /host: "smtp\.gmail\.com", port: 465, secure: true, auth: \{ user: email, pass \}/);
  assert.match(fnCode, /name: "aviance\.online"/);
  assert.match(fnCode, /connectionTimeout: \d|withTimeout\(/);
  assert.match(fnCode, /from: \{ name: "Aviance OS", address: String\(inbox\.email\) \}/);
  assert.match(fnCode, /subject: mail\.subject, text: mail\.text, html: mail\.html/, 'both a text and an HTML part');
  assert.match(fnCode, /import \{ amShape \} from "\.\/shape\.ts";/);
  assert.doesNotMatch(fnCode, /sender-tick|sender_slots|sender_leads|from\("sender_/, 'it changes nothing of the Sender');
  assert.doesNotMatch(fnCode, /\.(insert|upsert|delete)\(/);
});

test('the subject of what it sends starts with "Aviance Alert"', () => {
  assert.match(shapeSrc, /var AM_SUBJECT_START = "Aviance Alert";/);
  const subjectFn = /function amSubject\(alerts\) \{([\s\S]*?)\n\}/.exec(shapeSrc)[1];
  const returns = [...subjectFn.matchAll(/return ([^;]+);/g)].map((m) => m[1]);
  assert.equal(returns.length, 2);
  for (const r of returns) assert.match(r, /^(amClip\()?AM_SUBJECT_START \+/, 'every way out of amSubject starts with it');
  assert.doesNotMatch(fnCode, /subject:(?! mail\.subject)/, 'the function never writes a subject of its own');
});

test('the flow: claim, nothing to do, no inbox, failure and success each end the right way', () => {
  const order = ['"owner_alert_mail_claim"', 'mailed: 0 }', '"owner_alert_mail_inbox"', '"sender_inbox_secret"', '.sendMail(', 'done(true, "")'];
  const main = fnCode.slice(fnCode.indexOf('if (req.method !== "POST")'));
  let at = -1;
  for (const step of order) { const i = main.indexOf(step, at + 1); assert.ok(i > at, step + ' comes in order'); at = i; }
  assert.match(main, /if \(!alerts\.length\) return json\(\{ ok: true, mailed: 0 \}\);/);
  assert.match(main, /await putBack\(ids\);\s+await done\(false, "No connected inbox to send alerts from\."\);/);
  assert.match(main, /catch \(e\) \{[\s\S]*?if \(ids\.length\) await putBack\(ids\);\s+await done\(false, said\);/);
  assert.match(fnCode, /sb\.rpc\("owner_alert_mail_unclaim", \{ p_ids: ids \}\)/);
  assert.match(fnCode, /sb\.rpc\("owner_alert_mail_done", \{ p_ok: ok, p_error: error\.slice\(0, 300\) \}\)/);
});

test('the self-test says whether it is wired up, and nothing else', () => {
  const st = /if \(req\.method === "GET" && new URL\(req\.url\)\.searchParams\.get\("selftest"\) === "1"\) \{([\s\S]*?)\n  \}/.exec(fnCode);
  assert.ok(st, 'GET ?selftest=1 is handled');
  assert.ok(fnCode.indexOf('trusted(req)') < fnCode.indexOf('searchParams.get("selftest")') && fnCode.indexOf('401') < fnCode.indexOf('searchParams.get("selftest")'), 'it still needs the secret');
  assert.match(st[1], /return json\(\{ ok: true, has_inbox: [^,]+, enabled: [^}]+\}\);/);
  assert.match(st[1], /\.select\("enabled"\)/, 'the address is not even read');
  assert.doesNotMatch(st[1], /sendMail|sender_inbox_secret|owner_alert_mail_claim|email/);
});
