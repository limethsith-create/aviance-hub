// The Outreach screen (sender.js): Aviance's own cold email. The owner sees
// "Outreach"; the route, the files and the database still say "sender".
//
// The engine and its brain are tested in tests/sender-brain.test.mjs. Here: the
// screen. The rules worth not breaking:
//   * the app password is read once, handed to the database, and is nowhere
//     afterwards: not in the screen's state, not in its HTML, not in a message
//   * a CSV is read correctly (quotes, commas inside quotes, header spellings)
//     and a list with no email column is refused in plain words
//   * nothing a lead or the database wrote reaches the page unescaped
//   * the screen says, in red, what is missing before it is turned on
//   * one tab shows at a time, and a re-read never moves the owner off it
//   * the Emails tab lists every reply and everything sent, and a database
//     that has no replies table yet costs the rest of the screen nothing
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
  const reads = [];               /* every sb.from(...) chain: {table, steps: [[method, ...args]]} */
  const tables = opts.tables || {};
  /* a table is its rows, or a function of the chain that answers {data, error} (to fail a read) */
  const answerFor = (table, steps) => {
    const t = tables[table];
    if (typeof t === 'function') return { count: null, ...t(steps) };
    return { data: t ?? [], error: null, count: (t ?? []).length };
  };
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
        const steps = [];
        reads.push({ table, steps });
        const api = new Proxy({}, {
          get(_, k) {
            if (k === 'then') return (ok, no) => Promise.resolve(answerFor(table, steps)).then(ok, no);
            if (k === 'maybeSingle' || k === 'single') return () => {
              const a = answerFor(table, steps);
              return Promise.resolve({ data: Array.isArray(a.data) ? (a.data[0] ?? null) : (a.data ?? null), error: a.error });
            };
            return (...args) => { steps.push([k, ...args]); return api; };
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
  return { ctx, run, el, calls, timers, reads };
}
const settle = () => new Promise((r) => setTimeout(r, 20));

/* ───────────── the app password ───────────── */

test('the app password is handed to the database once and is nowhere afterwards (success)', async () => {
  const { run, el, calls } = shell();
  el('snInEmail').value = 'Sales@Gmail.com'; el('snInName').value = 'Aviance';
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

test('the app password is on no tab, in no host and in no note, whichever tab is showing, after a re-read too', async () => {
  const { run, el, calls } = shell({ tables: { sender_settings: [{ id: 1, enabled: false, timezone: 'America/New_York' }],
    sender_inboxes: [{ id: 'i1', email: 'sales@gmail.com', state: 'ready' }] } });
  run('viewSender()');
  el('snInEmail').value = 'sales@gmail.com'; el('snInPass').value = SECRET;
  run('snAddInbox({preventDefault(){}})');
  await settle();
  assert.equal(calls.filter((c) => c.name === 'sender_add_inbox').length, 1);
  for (const tab of ['emails', 'inboxes', 'leads', 'message', 'settings']) {
    run(`snSetTab('${tab}')`);
    await run('snKick()');
    assert.ok(!run('viewSender()').includes(SECRET), tab + ': the page holds no trace of it');
    assert.ok(!run('JSON.stringify(sn)').includes(SECRET), tab + ': the state holds no trace of it');
    for (const [id] of run('SN_HOSTS')) assert.ok(!String(el(id).innerHTML).includes(SECRET), id + ' holds no trace of it');
    assert.equal(el('snInPass').value, '', 'and the field is still empty');
  }
});

test('a new inbox is added without asking its age: the engine works that out, and replacing a password keeps what is known', async () => {
  const a = shell();
  const form = a.run('snInboxFormHtml()');
  assert.doesNotMatch(form, /snInAge|snInMade|How old|When was it made/, 'the age questions are gone');
  assert.match(form, /2-Step Verification/); assert.match(form, /myaccount\.google\.com\/apppasswords/);
  a.el('snInEmail').value = 'new@gmail.com'; a.el('snInPass').value = SECRET;
  a.run('snAddInbox({preventDefault(){}})'); await settle();
  const add = a.calls.find((c) => c.name === 'sender_add_inbox');
  assert.deepEqual(Object.keys(add.args).sort(), ['p_age_class', 'p_app_password', 'p_created_on', 'p_display_name', 'p_email']);
  assert.equal(add.args.p_age_class, 'dormant'); assert.equal(add.args.p_created_on, null);

  const b = shell();
  b.run(`sn.inboxes = [{id:'i1', email:'old@gmail.com', age_class:'aged', account_created_on:'2015-03-01', state:'needs_attention'}]; sn.replaceFor = 'i1';`);
  b.el('snInPass').value = SECRET;
  b.run('snAddInbox({preventDefault(){}})'); await settle();
  const again = b.calls.find((c) => c.name === 'sender_add_inbox');
  assert.equal(again.args.p_email, 'old@gmail.com'); assert.equal(again.args.p_age_class, 'aged');
  assert.equal(again.args.p_created_on, '2015-03-01');
  assert.ok(!b.run('JSON.stringify(sn)').includes(SECRET));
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

test('nothing an inbox, a lead, a message, a reply, a sent email or the activity log holds reaches the page unescaped', () => {
  const { run, ctx } = shell();
  const evil = '<img src=x onerror=alert(1)>';
  ctx.EVIL = evil;
  run(`sn.loaded = true;
    sn.settings = {enabled:false, rehearsal:false, timezone:'America/New_York', window_start:'09:00', window_end:'17:00', optout_line:EVIL, postal_address:EVIL};
    sn.inboxes = [{id:'i1', email:'a@gmail.com'+EVIL, display_name:EVIL, state:'active', daily_cap:10, last_error:EVIL}];
    sn.leads = [{id:'l1', email:'x@y.co', first_name:EVIL, company:EVIL, status:'new', batch:EVIL}];
    sn.counts = {new:1}; sn.messages = [{id:'m1', name:EVIL, subject:EVIL, body:EVIL, active:true}];
    sn.supp = [{email:EVIL, reason:EVIL}]; sn.events = [{at:'2026-12-10T15:00:00Z', kind:'x', detail:EVIL}];
    sn.today = {planned:1, sent:0, left:1, replies:0, bounces:0, byInbox:{}};
    sn.replies = [{id:1, inbox_id:'i1', from_email:EVIL, subject:EVIL, body:EVIL, kind:'optout', received_at:'2026-12-10T15:00:00Z', seen_at:null}];
    sn.sent = [{id:EVIL, inbox_id:'i1', to_email:EVIL, subject:EVIL, body:EVIL, done_at:'2026-12-10T15:00:00Z'}];
    sn.open = {['s:'+EVIL]: true};`);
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
  assert.match(status, /snSetEnabled\(true,this\)">Turn on</);
  assert.match(status, /class="sn-warn" role="alert"/, 'what is missing is said in the strip');
  assert.match(run('snOnQuestion()'), /Turn Outreach on\? It sends real email/, 'and turning it on asks first, saying it is real');
});

test('the status strip is short: the switch, rehearsal, three numbers, one line, and red only when something is wrong', () => {
  const { run } = shell();
  run(`sn.loaded = true; sn.settings = {enabled:true, rehearsal:false, timezone:'America/New_York', window_start:'09:00', window_end:'17:00', postal_address:'1 Main St'};
    sn.inboxes = [{id:'i1', email:'a@gmail.com', state:'active', daily_cap:10}]; sn.messages = [{id:'m1', active:true}]; sn.counts = {new:5};
    sn.today = {planned:9, sent:4, left:5, replies:2, bounces:1, byInbox:{}};`);
  const status = run('snStatusHtml()');
  assert.deepEqual([...status.matchAll(/<dt>([^<]+)<\/dt><dd class="fig">([^<]+)</g)].map((m) => [m[1], m[2]]),
    [['Sent today', '4'], ['Replies', '2'], ['Bounces', '1']]);
  assert.match(status, /id="snRehearsal"/); assert.match(status, /snSetEnabled\(false,this\)">Turn off</);
  assert.match(status, /Sending 9am–5pm New York time/);
  assert.doesNotMatch(status, /sn-warn/, 'no red when nothing is wrong');
  assert.equal((status.match(/<p /g) || []).length, 1, 'one line of words, no paragraphs of explanation');
});

test('what the owner reads says Outreach, never the Sender; the route and the names underneath are untouched', () => {
  const { run } = shell();
  run(`sn.loaded = true; sn.settings = {enabled:false, timezone:'America/New_York', window_start:'09:00', window_end:'17:00'};
    sn.inboxes = []; sn.messages = []; sn.leads = []; sn.counts = {}; sn.supp = []; sn.events = []; sn.replies = []; sn.sent = [];`);
  const seen = run('viewSender()') + run('snOnQuestion()') + run("snWords({message:'relation \"sender_settings\" does not exist'})") +
    run("snWords({message:'permission denied'})");
  assert.doesNotMatch(seen.replace(/<[^>]*>/g, ' '), /\bSender\b/, 'no on-screen wording says Sender');
  assert.doesNotMatch(seen.replace(/<[^>]*>/g, ' '), /\bbrain\b|Diary/i);
  assert.match(seen, /Outreach/);
  // the email screen is drawn under the row of channels now (reach-channels.js), still on the route "sender"
  assert.match(read('index.html'), /sender:\{fn:\(\)=>V\('ocView','sender'\),title:'Outreach'/);
  assert.match(read('reach-channels.js'), /\['sender', 'Email', 'viewSender'/);
  assert.match(read('index.html'), /\{view:'sender',icon:I\.send,label:'Outreach'/);
});

/* ───────────── the tabs ───────────── */

test('one tab shows at a time: Emails first, every host is on the page, and only the chosen pane is not hidden', () => {
  const { run } = shell();
  const html = run('viewSender()');
  assert.deepEqual([...html.matchAll(/role="tab" id="snTab-(\w+)" aria-selected="(\w+)"[^>]*>([A-Za-z]+)/g)].map((m) => [m[1], m[2], m[3]]),
    [['emails', 'true', 'Emails'], ['inboxes', 'false', 'Inboxes'], ['leads', 'false', 'Leads'], ['message', 'false', 'Message'], ['settings', 'false', 'Settings']]);
  assert.match(html, /<div class="sn-tabs" role="tablist"/);
  assert.equal((html.match(/<button type="button" class="sn-tabbtn/g) || []).length, 5, 'real buttons');
  const panes = [...html.matchAll(/<div class="sn-pane" id="snPane-(\w+)" role="tabpanel" aria-labelledby="snTab-\w+"( hidden)?>/g)].map((m) => [m[1], !!m[2]]);
  assert.deepEqual(panes, [['emails', false], ['inboxes', true], ['leads', true], ['message', true], ['settings', true]]);
  for (const [id] of run('SN_HOSTS')) assert.equal(html.split(`<div id="${id}">`).length, 2, id + ' is on the page once');
  // each host sits in the pane of its tab; the status strip and the tabs sit above them all
  const at = (needle) => html.indexOf(needle);
  assert.ok(at('id="snStatusHost"') < at('id="snTabsHost"') && at('id="snTabsHost"') < at('id="snPane-emails"'));
  const inPane = (host) => [...html.matchAll(/id="snPane-(\w+)"/g)].filter((m) => m.index < at(`id="${host}"`)).pop()[1];
  assert.equal(inPane('snRepliesHost'), 'emails'); assert.equal(inPane('snSentHost'), 'emails');
  assert.equal(inPane('snInboxFormHost'), 'inboxes'); assert.equal(inPane('snCsvHost'), 'leads');
  assert.equal(inPane('snMsgPreviewHost'), 'message');
  for (const h of ['snRulesHost', 'snSuppHost', 'snDiaryHost']) assert.equal(inPane(h), 'settings');
  assert.match(html, /<h3>Rules<\/h3>/); assert.match(html, /<h3>Activity<\/h3>/); assert.match(html, /<h3>Do-not-email list<\/h3>/);
  assert.match(read('sender.css'), /\.sn-pane\[hidden\]\{display:none\}/, 'a hidden pane really is hidden');
});

test('the chosen tab survives a re-read and a repaint, and a form on it is not emptied; sign-out goes back to Emails', async () => {
  const { run, el, ctx } = shell({ tables: { sender_settings: [{ id: 1, enabled: false, timezone: 'America/New_York' }] } });
  for (const [id] of run('SN_HOSTS')) el(id);
  run('viewSender()');
  assert.equal(run("snSetTab('leads')"), 'leads');
  assert.equal(el('snPane-leads').hidden, false); assert.equal(el('snPane-emails').hidden, true);
  assert.match(el('snTabsHost').innerHTML, /id="snTab-leads" aria-selected="true"/);
  // somebody is typing in the lead form when the thirty-second re-read lands
  const form = el('snLeadFormHost');
  form.innerHTML = 'what the owner typed'; run("sn.painted.snLeadFormHost = 'stale'");
  const field = { tagName: 'TEXTAREA', id: 'snCsvText' };
  form.contains = (x) => x === field; ctx.document.activeElement = field;
  await run('snKick()'); await run('snKick()');
  assert.equal(run('sn.tab'), 'leads', 'the re-read did not move the owner');
  assert.equal(form.innerHTML, 'what the owner typed', 'and did not redraw the form under the typing');
  assert.equal(el('snPane-leads').hidden, false);
  assert.match(el('snTabsHost').innerHTML, /id="snTab-leads" aria-selected="true"/);
  assert.match(run('viewSender()'), /id="snPane-leads" role="tabpanel" aria-labelledby="snTab-leads">/, 'coming back to the screen opens the same tab');
  assert.equal(run("snSetTab('nonsense')"), 'emails', 'a tab that does not exist is Emails');
  // the arrow keys walk the tabs
  run("snTabKey({key:'ArrowRight', preventDefault(){}})"); assert.equal(run('sn.tab'), 'inboxes');
  run("snTabKey({key:'ArrowLeft', preventDefault(){}})"); run("snTabKey({key:'ArrowLeft', preventDefault(){}})"); assert.equal(run('sn.tab'), 'settings');
  run("snTabKey({key:'Home', preventDefault(){}})"); assert.equal(run('sn.tab'), 'emails');
  run("snSetTab('message')"); run('snForget()');
  assert.equal(run('sn.tab'), 'emails', 'sign-out forgets the tab');
  assert.equal(run('snBlank().tab'), 'emails');
});

/* ───────────── the Emails tab ───────────── */

const INBOXES = [{ id: 'i1', email: 'sales@gmail.com', state: 'active' }];
const REPLIES = [
  { id: 7, lead_id: 'l1', inbox_id: 'i1', from_email: 'dana@acme.com', subject: 'Re: quick question', body: 'Yes, call me Tuesday.', kind: 'reply', received_at: '2026-12-10T15:00:00Z', seen_at: null },
  { id: 6, lead_id: 'l2', inbox_id: 'gone', from_email: 'lee@beta.io', subject: 'Re: hello', body: 'Please stop.', kind: 'optout', received_at: '2026-12-09T15:00:00Z', seen_at: '2026-12-09T16:00:00Z' },
];
const SENT = [
  { id: 's2', inbox_id: 'i1', to_email: 'dana@acme.com', subject: 'quick question', body: 'Hi Dana,\nworth a chat?', done_at: '2026-12-10T14:00:00Z' },
  { id: 's1', inbox_id: 'i1', to_email: 'old@acme.com', subject: 'from before bodies were kept', body: null, done_at: '2026-12-01T14:00:00Z' },
];

test('the Emails tab lists every reply and everything sent: who, subject, when, which inbox, and the words', async () => {
  const { run, reads } = shell({ tables: { sender_inboxes: INBOXES, sender_replies: REPLIES, sender_slots: SENT } });
  await run('snLoad()');
  const rep = reads.find((r) => r.table === 'sender_replies');
  assert.deepEqual(JSON.parse(JSON.stringify(rep.steps)), [['select', 'id,lead_id,inbox_id,from_email,subject,body,kind,received_at,seen_at'], ['order', 'received_at', { ascending: false }], ['limit', 200]]);
  const sent = reads.find((r) => r.table === 'sender_slots' && /to_email/.test(r.steps[0][1]));
  assert.deepEqual(JSON.parse(JSON.stringify(sent.steps)), [['select', 'id,inbox_id,to_email,subject,body,done_at'], ['eq', 'status', 'sent'], ['eq', 'kind', 'cold'], ['order', 'done_at', { ascending: false }], ['limit', 200]]);
  assert.equal(reads.filter((r) => r.table === 'sender_slots' && /to_email/.test(r.steps[0][1])).length, 1, 'no second ask when the first worked');

  const replies = run('snRepliesHtml()');
  assert.ok(replies.indexOf('dana@acme.com') < replies.indexOf('lee@beta.io'), 'newest first, as the database gave them');
  assert.match(replies, /Re: quick question/); assert.match(replies, /Yes, call me Tuesday\./);
  assert.match(replies, /10 Dec 10:00 · to sales@gmail\.com/, 'when, and which inbox got it');
  assert.equal((replies.match(/Asked to stop/g) || []).length, 1, 'the opt-out wears a badge');
  assert.equal((replies.match(/sn-unseen/g) || []).length, 1, 'only the unread one is marked');
  assert.equal((replies.match(/>New</g) || []).length, 1);
  assert.equal((replies.match(/<details/g) || []).length, 2, 'each one opens and shuts');
  assert.match(run('snTabsHtml()'), /Emails <span class="sn-tabcount">1 new<\/span>/);

  const out = run('snSentHtml()');
  assert.match(out, /Hi Dana,\nworth a chat\?/); assert.match(out, /· from sales@gmail\.com/);
  assert.equal((out.match(/<details/g) || []).length, 1, 'a sent email with no body kept is only its subject line');
  assert.match(out, /from before bodies were kept/);
});

test('a database with no replies table and no body column yet breaks nothing: the lists are empty and the rest is read', async () => {
  const gone = { message: 'relation "public.sender_replies" does not exist' };
  const { run, reads } = shell({ tables: {
    sender_settings: [{ id: 1, enabled: true, timezone: 'America/New_York' }], sender_inboxes: INBOXES,
    sender_replies: () => ({ data: null, error: gone }),
    sender_slots: (steps) => /body/.test(steps[0][1]) ? { data: null, error: { message: 'column sender_slots.body does not exist' } }
      : (/to_email/.test(steps[0][1]) ? { data: [{ ...SENT[0], body: undefined }], error: null } : { data: [], error: null }),
  } });
  const r = await run('snLoad()');
  assert.equal(r.ok, true);
  assert.deepEqual(JSON.parse(run('JSON.stringify(sn.replies)')), []);
  assert.equal(run('sn.sent.length'), 1, 'the sent list is asked for again without the body, once');
  assert.deepEqual(reads.filter((x) => x.table === 'sender_slots' && /to_email/.test(x.steps[0][1])).map((x) => x.steps[0][1]),
    ['id,inbox_id,to_email,subject,body,done_at', 'id,inbox_id,to_email,subject,done_at']);
  assert.equal(run('sn.inboxes.length'), 1, 'the inboxes were still read');
  assert.equal(run('sn.settings.enabled'), true, 'and the settings');
  assert.deepEqual(JSON.parse(run('JSON.stringify(sn.errs)')), { settings: '', inboxes: '', messages: '', leads: '', supp: '', events: '' }, 'and nothing is reported as broken');
  assert.match(run('snRepliesHtml()'), /No replies yet\./);
  const out = run('snSentHtml()');
  assert.match(out, /quick question/); assert.doesNotMatch(out, /<details/);
  const html = run('viewSender()');
  assert.doesNotMatch(html, /does not exist|not set up|could not be drawn/);

  // both reads failing outright (or throwing) is two empty lists
  const dead = shell({ tables: { sender_replies: () => { throw new Error('offline'); }, sender_slots: () => ({ data: null, error: { message: 'nope' } }) } });
  assert.equal((await dead.run('snLoad()')).ok, true);
  assert.match(dead.run('snRepliesHtml()'), /No replies yet\./); assert.match(dead.run('snSentHtml()'), /Nothing sent yet\./);
});

test('opening a reply marks it seen, once, in the database and on the screen; it stays open and stays seen through a re-read', async () => {
  const { run, el, reads } = shell({ tables: { sender_inboxes: INBOXES, sender_replies: REPLIES, sender_slots: SENT } });
  for (const [id] of run('SN_HOSTS')) el(id);
  run('viewSender()');
  await run('snKick()');
  assert.match(el('snRepliesHost').innerHTML, /sn-unseen/);
  const before = Date.now();
  const r = await run("snMailToggle('r:7', true)");
  assert.equal(r.ok, true);
  const writes = reads.filter((x) => x.table === 'sender_replies' && x.steps[0][0] === 'update');
  assert.equal(writes.length, 1);
  assert.deepEqual(Object.keys(writes[0].steps[0][1]), ['seen_at'], 'only seen_at is written');
  assert.ok(Date.parse(writes[0].steps[0][1].seen_at) >= before);
  assert.deepEqual(writes[0].steps[1], ['eq', 'id', 7]);
  const shown = el('snRepliesHost').innerHTML;
  assert.doesNotMatch(shown, /sn-unseen|>New</, 'no longer marked unread');
  assert.match(shown, /<details open ontoggle="snMailToggle\(&quot;r:7&quot;,this\.open\)"/, 'and still open after the redraw');
  assert.doesNotMatch(el('snTabsHost').innerHTML, /sn-tabcount/, 'the count on the tab is gone');
  // the browser fires toggle again for the redrawn, open one; and the database still says unread on the next re-read
  await run("snMailToggle('r:7', true)");
  await run('snKick()');
  assert.equal(reads.filter((x) => x.table === 'sender_replies' && x.steps[0][0] === 'update').length, 1, 'asked once, not again');
  assert.doesNotMatch(el('snRepliesHost').innerHTML, /sn-unseen/, 'a re-read that lands first does not un-read it');
  // shutting it, an already-seen reply and a sent email write nothing
  await run("snMailToggle('r:7', false)"); await run("snMailToggle('r:6', true)"); await run("snMailToggle('s:s2', true)"); await run("snMailToggle('r:999', true)");
  assert.equal(reads.filter((x) => x.steps[0] && x.steps[0][0] === 'update').length, 1);
  run('snPaint(false)');
  assert.doesNotMatch(el('snRepliesHost').innerHTML, /<details open ontoggle="snMailToggle\(&quot;r:7&quot;/);
  assert.match(el('snSentHost').innerHTML, /<details open ontoggle="snMailToggle\(&quot;s:s2&quot;/);
});

test('a refused mark-seen is said in the result, never thrown, and the reply stays read for the sitting', async () => {
  const { run } = shell({ tables: { sender_replies: (steps) => steps[0][0] === 'update' ? { data: null, error: { message: 'permission denied' } } : { data: REPLIES, error: null } } });
  await run('snLoad()');
  const r = await run('snMarkSeen(7)');
  assert.equal(r.ok, false); assert.match(r.error, /owner/i);
  assert.ok(run('sn.replies[0].seen_at'));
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
  assert.equal(run('sn.replies'), null); assert.equal(run('sn.sent'), null, 'and the emails');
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
