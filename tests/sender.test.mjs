// The Sender screen (sender.js): Aviance's own cold email.
//
// The engine and its brain are tested in tests/sender-brain.test.mjs. Here: the
// screen. The rules worth not breaking:
//   * the app password is read once, handed to the database, and is nowhere
//     afterwards: not in the screen's state, not in its HTML, not in a message
//   * a CSV is read correctly (quotes, commas inside quotes, header spellings)
//     and a list with no email column is refused in plain words
//   * nothing a lead or the database wrote reaches the page unescaped
//   * the screen says, in red, what is missing before it is turned on
//   * the timer stops when the screen is left
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => readFileSync(join(root, f), 'utf8');

const SECRET = 'abcdefghijklmnop';

function shell(opts = {}) {
  const timers = [];
  const els = {};
  const el = (id) => els[id] || (els[id] = { id, value: '', innerHTML: '', disabled: false, checked: false, contains: () => false });
  const calls = [];
  const tables = opts.tables || {};
  const ctx = {
    console, Intl, Date, Math, JSON, Promise, Set, Map, Object, Array, String, Number, RegExp, Error, isFinite, parseInt, parseFloat, isNaN,
    document: { visibilityState: 'visible', getElementById: (id) => el(id), activeElement: null },
    setInterval: (fn, ms) => { timers.push({ fn, ms, live: true }); return timers.length; },
    clearInterval: (id) => { if (timers[id - 1]) timers[id - 1].live = false; },
    setTimeout, clearTimeout,
    confirm: () => true,
    authUser: { role: 'admin' },
    renderNav: () => {},
    sb: {
      rpc(name, args) {
        calls.push({ name, args: { ...args } });
        const a = opts.rpc ? opts.rpc(name, args) : { data: 'id-1', error: null };
        return Promise.resolve(a);
      },
      from(table) {
        const answer = { data: tables[table] ?? [], error: null, count: (tables[table] ?? []).length };
        const api = new Proxy({}, {
          get(_, k) {
            if (k === 'then') return (ok) => Promise.resolve(answer).then(ok);
            if (k === 'maybeSingle' || k === 'single') return () => Promise.resolve({ data: (tables[table] ?? [])[0] ?? null, error: null });
            return () => api;
          },
        });
        return api;
      },
    },
  };
  ctx.window = ctx; ctx.globalThis = ctx;
  vm.createContext(ctx);
  for (const f of ['core.js', 'sender-brain.js', 'sender.js']) vm.runInContext(read(f), ctx, { filename: f });
  const run = (code) => vm.runInContext(code, ctx);
  return { ctx, run, el, calls, timers };
}
const settle = () => new Promise((r) => setTimeout(r, 20));

/* ───────────── the app password ───────────── */

test('the app password is handed to the database once and is nowhere afterwards (success)', async () => {
  const { run, el, calls } = shell();
  el('snInEmail').value = 'Sales@Gmail.com'; el('snInName').value = 'Aviance'; el('snInAge').value = 'aged';
  el('snInPass').value = SECRET;
  run('snAddInbox({preventDefault(){}})');
  await settle();
  const add = calls.find((c) => c.name === 'sender_add_inbox');
  assert.ok(add, 'the database was asked');
  assert.equal(add.args.p_app_password, SECRET, 'the database got the password');
  assert.equal(add.args.p_email, 'sales@gmail.com', 'the address is lowercased');
  assert.equal(el('snInPass').value, '', 'the field is empty');
  assert.ok(!run('JSON.stringify(sn)').includes(SECRET), 'the state holds no trace of it');
  assert.ok(!run('viewSender()').includes(SECRET), 'the screen holds no trace of it');
});

test('a failure that repeats the password is scrubbed before it is shown, and the state stays clean', async () => {
  const { run, el } = shell({ rpc: () => ({ data: null, error: { message: 'bad value ' + SECRET + ' given' } }) });
  el('snInEmail').value = 'a@gmail.com'; el('snInPass').value = SECRET;
  run('snAddInbox({preventDefault(){}})');
  await settle();
  assert.equal(el('snInPass').value, '');
  const state = run('JSON.stringify(sn)'), html = run('viewSender()');
  assert.ok(!state.includes(SECRET) && !html.includes(SECRET), 'nowhere after a failure either');
  assert.ok(run('sn.note.inboxForm && sn.note.inboxForm.bad'), 'the failure is said');
});

test('the password field is a password field that browsers are told not to fill or keep', () => {
  const { run } = shell();
  const form = run('snInboxFormHtml()');
  assert.match(form, /id="snInPass"[^>]*type="password"/);
  assert.match(form, /id="snInPass"[^>]*autocomplete="new-password"/);
  assert.doesNotMatch(form, /id="snInPass"[^>]*value=/, 'never drawn with a value');
  assert.doesNotMatch(read('sender.js'), /console\.(log|info|debug)\(/, 'the screen logs nothing');
});

test('no address and no password are caught before the database is asked', async () => {
  const a = shell(); a.el('snInPass').value = SECRET;
  a.run('snAddInbox({preventDefault(){}})'); await settle();
  assert.equal(a.calls.length, 0); assert.equal(a.el('snInPass').value, '');
  const b = shell(); b.el('snInEmail').value = 'a@gmail.com';
  b.run('snAddInbox({preventDefault(){}})'); await settle();
  assert.equal(b.calls.length, 0);
});

/* ───────────── the CSV ───────────── */

test('a CSV is read: quotes, commas and new lines inside quotes, doubled quotes, CRLF, a BOM, blank lines', () => {
  const { run, ctx } = shell();
  ctx.T = '﻿Email Address,First Name,Company Name,Notes\r\n' +
    'Dana@Acme.com,Dana,"Acme, Inc.","said ""call me""\nnext week"\r\n\r\n' +
    'lee@beta.io,Lee,Beta,\r\n';
  const r = JSON.parse(run('JSON.stringify(snCsvRead(T))'));
  assert.equal(r.ok, true);
  assert.equal(r.rows.length, 2);
  assert.deepEqual(r.rows[0], { email: 'dana@acme.com', first_name: 'Dana', company: 'Acme, Inc.', notes: 'said "call me"\nnext week' });
  assert.deepEqual(r.rows[1], { email: 'lee@beta.io', first_name: 'Lee', company: 'Beta' });
});

test('header spellings are understood, and an unknown column goes through under a snake_case name', () => {
  const { run, ctx } = shell();
  ctx.T = 'E-mail,firstname,Last Name,Organization,Job Title,URL,Team Size\nA@b.co,Al,Bo,Org,CEO,b.co,12\n';
  const r = JSON.parse(run('JSON.stringify(snCsvRead(T))'));
  assert.deepEqual(r.rows[0], { email: 'a@b.co', first_name: 'Al', last_name: 'Bo', company: 'Org', title: 'CEO', website: 'b.co', team_size: '12' });
});

test('a list with no email column, no rows, or a lead where the names should be is refused in plain words', () => {
  const { run, ctx } = shell();
  const read1 = (t) => { ctx.T = t; return JSON.parse(run('JSON.stringify(snCsvRead(T))')); };
  assert.match(read1('name,company\nAl,Org\n').error, /no email column/i);
  assert.match(read1('email,name\n').error, /no leads/i);
  assert.match(read1('al@org.co,Al\nbo@org.co,Bo\n').error, /looks like a lead/i);
  assert.equal(read1('').ok, false);
});

test('the same address twice in one list is counted once, and a row with no address is left out', () => {
  const { run, ctx } = shell();
  ctx.T = 'email,first name\na@b.co,Al\nA@B.co,Al again\n,Nobody\nc@d.co,Cy\n';
  const r = JSON.parse(run('JSON.stringify(snCsvRead(T))'));
  assert.equal(r.rows.length, 2); assert.equal(r.repeats, 1); assert.equal(r.noEmail, 1);
});

/* ───────────── what reaches the page ───────────── */

test('nothing an inbox, a lead, a message or the diary holds reaches the page unescaped', () => {
  const { run, ctx } = shell();
  const evil = '<img src=x onerror=alert(1)>';
  ctx.EVIL = evil;
  run(`sn.loaded = true;
    sn.settings = {enabled:false, rehearsal:false, timezone:'America/New_York', window_start:'09:00', window_end:'17:00', optout_line:EVIL, postal_address:EVIL};
    sn.inboxes = [{id:'i1', email:'a@gmail.com'+EVIL, display_name:EVIL, state:'active', daily_cap:10, last_error:EVIL}];
    sn.leads = [{id:'l1', email:'x@y.co', first_name:EVIL, company:EVIL, status:'new', batch:EVIL}];
    sn.counts = {new:1}; sn.messages = [{id:'m1', name:EVIL, subject:EVIL, body:EVIL, active:true}];
    sn.supp = [{email:EVIL, reason:EVIL}]; sn.events = [{at:'2026-12-10T15:00:00Z', kind:'x', detail:EVIL}];
    sn.today = {planned:1, sent:0, left:1, replies:0, bounces:0, byInbox:{}};`);
  const html = run('viewSender()');
  assert.ok(!html.includes(evil), 'the raw text is nowhere in the page');
  assert.ok(html.includes('&lt;img'), 'it is there escaped');
});

/* ───────────── the warnings, and the switch ───────────── */

test('before it can be turned on the screen says, in words, what is missing', () => {
  const { run } = shell();
  run(`sn.loaded = true; sn.settings = {enabled:false, timezone:'America/New_York', window_start:'09:00', window_end:'17:00', postal_address:''};
    sn.inboxes = []; sn.messages = []; sn.counts = {new:0};`);
  const w = JSON.parse(run('JSON.stringify(snWarnings())')).join(' | ');
  assert.match(w, /inbox/i); assert.match(w, /message/i); assert.match(w, /lead/i);
  assert.match(w, /postal address/i); assert.match(w, /CAN-SPAM/);
  const status = run('snStatusHtml()');
  assert.match(status, /Turn the Sender on/);
  assert.match(status, /sends real email/);
});

test('a figure nobody has is a dash, never a zero', () => {
  const { run } = shell();
  assert.equal(run('snNum(null)'), '—'); assert.equal(run('snNum(undefined)'), '—'); assert.equal(run('snNum(0)'), '0');
});

test('the sidebar badge counts the inboxes that need the owner, and nothing else', () => {
  const { run } = shell();
  run(`sn.loaded = true; sn.inboxes = [{state:'needs_attention'},{state:'active'},{state:'needs_attention'},{state:'paused'}];`);
  assert.equal(String(run('snNavCount()')), '2');
  run('sn.inboxes = [{state:"active"}]');
  assert.ok(!run('snNavCount()'), 'no badge when nothing needs him');
});

/* ───────────── the timer ───────────── */

test('the screen re-reads every thirty seconds while open and stops the moment it is left', () => {
  const { run, timers } = shell();
  run("snOnRender('sender')");
  assert.equal(timers.length, 1); assert.equal(timers[0].ms, 30000); assert.equal(timers[0].live, true);
  run("snOnRender('home')");
  assert.equal(timers[0].live, false, 'stopped when the owner goes elsewhere');
  run("snOnRender('sender')"); run('snForget()');
  assert.equal(timers[1].live, false, 'and at sign-out');
  assert.equal(run('sn.inboxes'), null, 'sign-out forgets the rows');
});

/* ───────────── the engine, pinned by reading its source (node cannot run Deno) ───────────── */

test('the engine never opens the blocked mail ports, refuses a caller without the secret, and does nothing while off', () => {
  const src = read('supabase/functions/sender-tick/index.ts');
  assert.match(src, /port:\s*465/); assert.match(src, /secure:\s*true/);
  assert.doesNotMatch(src, /port:\s*(25|587)\b/);
  assert.match(src, /if \(!\(await trusted\(req\)\)\) return json\(\{ ok: false \}, 401\)/);
  assert.match(src, /if \(!settings\.enabled\) return json\(\{ ok: true, off: true \}\)/);
  assert.ok(src.indexOf('sender_claim_due') < src.indexOf('await Promise.all((claims'), 'a send is claimed before it is made');
  assert.doesNotMatch(src, /console\.(log|info|debug|error)\(/, 'the engine logs nothing, so a password can never be logged');
});

test('the timer in the database only calls the engine while the Sender is on', () => {
  const sql = read('supabase/migrations/20261218_sender_engine_extras.sql');
  assert.match(sql, /cron\.schedule\('aviance-sender-tick', '\*\/2 \* \* \* \*'/);
  assert.match(sql, /exists \(select 1 from public\.sender_settings where id = 1 and enabled\)/);
  assert.match(sql, /sender_day_planned_once/);
});
