/* Tests for what happens to a person who books a discovery call, from the hub's side
   (pipeline.js) and as far as the SQL can be checked by reading it
   (supabase/migrations/20261211_discovery_journey.sql, 20261129_calendar_feed.sql).
   The SQL itself was run twice and exercised on a local Postgres 16; see build/discovery.md.
   Run with:  npm test   (= node --test tests/*.test.mjs)

   Same set-up as the other tests: the shell's inline script in a tiny fake DOM, then
   pipeline.js exactly as the browser would load it. No network at all — `sb` is a small
   in-memory Supabase stand-in, so every query pipeline.js writes really runs. */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

/* ───────────── fake DOM (as in stages.test.mjs) ───────────── */
const elements = {};
function fakeEl(id) {
  const el = { id, tagName: 'DIV', value: '', defaultValue: '', checked: false, innerHTML: '', outerHTML: '', textContent: '', style: {}, type: '', disabled: false, open: false, _classes: new Set(),
    querySelectorAll() { return []; }, querySelector() { return null; }, appendChild() {}, remove() {}, insertAdjacentHTML() {}, contains() { return false; }, focus() {}, select() {}, submit() {}, addEventListener() {}, scrollIntoView() {}, closest() { return null; }, getAttribute() { return null; }, setAttribute() {} };
  el.classList = { add: (c) => el._classes.add(c), remove: (c) => el._classes.delete(c), contains: (c) => el._classes.has(c), toggle(c, f) { const on = f === undefined ? !el._classes.has(c) : !!f; on ? el._classes.add(c) : el._classes.delete(c); return on; } };
  return el;
}
const el = (id) => (elements[id] ||= fakeEl(id));
globalThis.window = globalThis;
globalThis.document = { hidden: false, activeElement: null, body: fakeEl('body'), getElementById: el, createElement: () => fakeEl(''), querySelectorAll: () => [], addEventListener() {} };
globalThis.localStorage = { _s: {}, getItem(k) { return Object.prototype.hasOwnProperty.call(this._s, k) ? this._s[k] : null; }, setItem(k, v) { this._s[k] = String(v); }, removeItem(k) { delete this._s[k]; } };
Object.defineProperty(globalThis, 'navigator', { value: { clipboard: { writeText: async () => {} } }, configurable: true });
globalThis.location = { hash: '', origin: 'https://aviance.store', pathname: '/', search: '' };
globalThis.history = { replaceState() {} };
globalThis.fetch = async () => { throw new TypeError('Failed to fetch'); };
globalThis.confirm = () => true; globalThis.prompt = () => 'a reason';
globalThis.addEventListener = () => {};

/* ───────────── the database: small, real enough, in memory ─────────────
   Every chain pipeline.js builds (select/insert/update + eq/in/gte/lte/order/limit and
   maybeSingle/single/await) runs against these tables. `queries` records them so a test
   can prove where a number came from. */
const db = { discovery_bookings: [], research_briefs: [], research_log: [], plan_prices: [], clients: [] };
const queries = [];
let failTable = null;          // make one table answer with an error
let nextId = 1;

function matches(row, filters) {
  return filters.every((f) => {
    const v = row[f.col];
    if (f.kind === 'eq') return String(v) === String(f.val);
    if (f.kind === 'in') return (f.val || []).map(String).includes(String(v));
    if (f.kind === 'gte') return String(v) >= String(f.val);
    if (f.kind === 'lte') return String(v) <= String(f.val);
    if (f.kind === 'lt') return String(v) < String(f.val);
    return true;
  });
}
function run(q) {
  queries.push({ table: q.table, op: q.op, filters: q.filters.slice(), patch: q.patch, row: q.row, order: q.order });
  if (failTable && q.table === failTable) return { data: null, error: { message: 'The database said no.' } };
  const table = (db[q.table] ||= []);
  if (q.op === 'insert') {
    const row = Object.assign({ id: 'row-' + nextId++, created_at: new Date().toISOString() }, q.row);
    table.push(row);
    return { data: [row], error: null };
  }
  let hit = table.filter((r) => matches(r, q.filters));
  if (q.op === 'update') {
    hit.forEach((r) => Object.assign(r, q.patch));
    return { data: hit.slice(), error: null };
  }
  if (q.order) {
    const { col, ascending } = q.order;
    hit = hit.slice().sort((a, b) => (String(a[col] ?? '') < String(b[col] ?? '') ? -1 : String(a[col] ?? '') > String(b[col] ?? '') ? 1 : 0));
    if (ascending === false) hit.reverse();
  }
  if (q.limit != null) hit = hit.slice(0, q.limit);
  if (q.range) hit = hit.slice(q.range[0], q.range[1] + 1);
  return { data: hit, error: null };
}
function builder(table) {
  const q = { table, op: 'select', filters: [], order: null, limit: null, patch: null, row: null };
  const api = {
    select() { return api; },
    insert(row) { q.op = 'insert'; q.row = row; return api; },
    update(patch) { q.op = 'update'; q.patch = patch; return api; },
    eq(col, val) { q.filters.push({ kind: 'eq', col, val }); return api; },
    in(col, val) { q.filters.push({ kind: 'in', col, val }); return api; },
    gte(col, val) { q.filters.push({ kind: 'gte', col, val }); return api; },
    lte(col, val) { q.filters.push({ kind: 'lte', col, val }); return api; },
    lt(col, val) { q.filters.push({ kind: 'lt', col, val }); return api; },
    order(col, opts) { q.order = { col, ascending: !opts || opts.ascending !== false }; return api; },
    limit(n) { q.limit = n; return api; },
    /* a real range, so plPages really pages: a page is [from..to] inclusive */
    range(from, to) { q.range = [Number(from), Number(to)]; return api; },
    async maybeSingle() { const r = run(q); return r.error ? r : { data: (r.data || [])[0] || null, error: null }; },
    async single() { const r = run(q); if (r.error) return r; const one = (r.data || [])[0]; return one ? { data: one, error: null } : { data: null, error: { message: 'Nothing came back.' } }; },
    then(res, rej) { return Promise.resolve(run(q)).then(res, rej); },
  };
  return api;
}
/* The database's close_won rule, small and in memory: one client per booking, the plan's
   own numbers, the booking marked won. Its refusal is the real one's words. */
const rpcs = [];
let rpcFail = null;
function closeWon(a) {
  const b = (dbRows('discovery_bookings')).find((r) => String(r.id) === String(a.p_booking));
  if (!b) return { data: null, error: { message: 'That call is not here any more.' } };
  if (dbRows('clients').some((c) => String(c.booking_id) === String(b.id))) return { data: null, error: { message: 'That call is already a client.' } };
  const p = dbRows('plan_prices').find((x) => x.plan === a.p_plan);
  if (!p) return { data: null, error: { message: 'That plan is not in the price list.' } };
  const term = a.p_term === '3month' ? '3month' : 'monthly';
  const c = { id: 'cl-' + (dbRows('clients').length + 1), booking_id: b.id, company: b.company, contact_name: b.name, contact_email: b.email, plan: p.plan, term, calls_promised: p.calls_promised, monthly_fee: term === '3month' && p.three_month_fee ? p.three_month_fee : p.monthly_fee, stage: 'won' };
  dbRows('clients').push(c); b.status = 'won';
  return { data: { client_id: c.id, invoice_id: 'inv-1', agreement_id: 'agr-1', invoice_number: 'AV-2026-0001' }, error: null };
}
/* The owner's database functions, small and in memory, with the real ones' refusals. */
const rpcAnswers = {};
async function fakeRpc(name, args) {
  rpcs.push({ name, args });
  if (rpcFail) return { data: null, error: rpcFail };
  if (name === 'close_won') return closeWon(args || {});
  if (typeof rpcAnswers[name] === 'function') return rpcAnswers[name](args || {});
  return { data: null, error: null };
}
const dbRows = (t) => (db[t] ||= []);
const supa = { session: null, user: null, profile: null };
const fakeSb = {
  auth: { getSession: async () => ({ data: { session: supa.session } }), getUser: async () => ({ data: { user: supa.user } }), signInWithPassword: async () => ({ error: null }), signOut: async () => { supa.session = null; }, resetPasswordForEmail: async () => ({ error: null }), updateUser: async () => ({ error: null }) },
  from: (table) => builder(table),
  rpc: fakeRpc,
};
globalThis.supabase = { createClient: () => fakeSb };

/* ───────────── load the shell, then pipeline.js ───────────── */
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const shell = html.slice(html.indexOf('<script>\n') + 9, html.indexOf('</script>\n<script src="finance.js">'));
vm.runInThisContext(fs.readFileSync(path.join(root, 'core.js'), 'utf8'), { filename: 'core.js' });
vm.runInThisContext(shell, { filename: 'index.html (inline script)' });
/* finance.js loads first in the browser too: it owns the plans on offer and the one legacy guard */
vm.runInThisContext(fs.readFileSync(path.join(root, 'finance.js'), 'utf8'), { filename: 'finance.js' });
const SRC = fs.readFileSync(path.join(root, 'pipeline.js'), 'utf8');
vm.runInThisContext(SRC, { filename: 'pipeline.js' });
supa.session = { access_token: 'test-token' };
after(() => { clearTimeout(window._tt); });

const tick = () => new Promise((r) => setTimeout(r, 5));
const text = (h) => String(h || '').replace(/<[^>]*>/g, ' ').replace(/&[a-z#0-9]+;/gi, ' ').replace(/\s+/g, ' ').trim();
const BROKEN = /\bundefined\b|\bNaN\b|\[object Object\]|Invalid Date/;
const PRICES = [
  { plan: 'starter', label: 'Starter', calls_promised: 5, monthly_fee: 1500, three_month_fee: 1200, is_recurring: true },
  { plan: 'growth', label: 'Growth', calls_promised: 10, monthly_fee: 3000, three_month_fee: 2400, is_recurring: true },
  { plan: 'scale', label: 'Scale', calls_promised: 15, monthly_fee: 4500, three_month_fee: 3600, is_recurring: true },
];
const booking = (o) => Object.assign({ id: 'b-' + nextId++, name: 'Dana Smith', email: 'dana@acme.test', company: 'Acme Roofing', website: 'acme.test', role: 'Founder', city: 'Austin', country: 'US', industry: 'Roofing', budget: '$5k', decision_maker: true, goal: 'More booked calls', timeline: 'This month', current_lead_gen: 'Referrals', call_at: '2026-11-25T10:00:00Z', minutes: 30, timezone: 'America/Chicago', source: 'website', status: 'new', score: 72, created_at: '2026-11-20T09:00:00Z' }, o);
let fresh = function (seedPrices = true) {
  Object.keys(db).forEach((k) => { db[k] = []; });
  queries.length = 0; failTable = null; plForget(); rpcs.length = 0; rpcFail = null;
  if (seedPrices) db.plan_prices = PRICES.map((p) => Object.assign({}, p));
  authUser = { uid: 'u1', name: 'Owner', role: 'admin', email: 'owner@example.com' };
}

/* what the owner is told, and a clean set of database answers for every test */
const toasts = [];
globalThis.toast = (m) => { toasts.push(m); };
const freshPipeline = fresh;
fresh = (seed) => { freshPipeline(seed); Object.keys(rpcAnswers).forEach((k) => delete rpcAnswers[k]); toasts.length = 0; db.discovery_touches = []; };
const NOW = new Date('2026-11-30T15:00:00.000Z');
const H = 3600000, D = 86400000;
const iso = (ms) => new Date(ms).toISOString();
const MIG = path.join(root, 'supabase/migrations/20261211_discovery_journey.sql');
const FEED = path.join(root, 'supabase/migrations/20261129_calendar_feed.sql');
async function panel(id, now = NOW) {
  const r = await plLoadEnquiry(id);
  assert.equal(r.ok, true, r.error);
  return renderPlEnquiry(pl.one, { now });
}

/* ───────────── 1. no booking is left "open" for ever (item 8) ───────────── */
test('Call done is asked about again after two days; a no-show once its follow-ups stop', () => {
  const at = (h) => ({ call_at: iso(NOW.getTime() - h * H) });
  assert.equal(plNeedsOutcome({ ...at(47), status: 'held' }, NOW), false, 'a day and a bit: leave it');
  assert.equal(plNeedsOutcome({ ...at(49), status: 'held' }, NOW), true, 'two days on: did they buy?');
  assert.equal(plNeedsOutcome({ ...at(30), status: 'no_show', nurture: 'running' }, NOW), false, 'the follow-ups are doing the asking');
  for (const n of ['done', 'replied', 'second_noshow', 'stopped'])
    assert.equal(plNeedsOutcome({ ...at(30), status: 'no_show', nurture: n }, NOW), true, n + ': the owner decides now');
  /* the bell reads six columns and no nurture: then it waits out the follow-ups */
  assert.equal(plNeedsOutcome({ ...at(7 * 24), status: 'no_show' }, NOW), false);
  assert.equal(plNeedsOutcome({ ...at(9 * 24), status: 'no_show' }, NOW), true);
  /* one another booking took over from is history, not a loose end */
  assert.equal(plNeedsOutcome({ ...at(9 * 24), status: 'no_show', nurture: 'rebooked', replaced_by: 'b2' }, NOW), false);
  assert.equal(plIsOpen({ status: 'no_show', replaced_by: 'b2' }), false);
  assert.equal(plIsOpen({ status: 'booked' }), true);
  /* and the 20-minute rule for a booked call is untouched */
  assert.equal(plNeedsOutcome({ ...at(0.5), status: 'booked' }, NOW), true);
  assert.equal(plNeedsOutcome({ ...at(0.2), status: 'booked' }, NOW), false);
  assert.match(plOutcomeAsk({ status: 'held' }), /Did they buy/);
  assert.match(plOutcomeAsk({ status: 'no_show' }), /follow-ups have stopped/);
});

/* ───────────── 2. Lost, with a check-back day, and undo (item 7) ───────────── */
test('Lost takes an optional check-back day, checked; without one the write is what it always was', async () => {
  fresh();
  db.discovery_bookings.push(booking({ id: 'b1', status: 'held' }));
  let r = await plLost('b1', 'timing', '2026-13-01', NOW);
  assert.equal(r.ok, false); assert.match(r.error, /Pick the check-back day/);
  r = await plLost('b1', 'timing', '2026-11-30', NOW);
  assert.equal(r.ok, false); assert.match(r.error, /after today/);
  r = await plLost('b1', 'timing', '2029-01-01', NOW);
  assert.equal(r.ok, false); assert.match(r.error, /two years/);
  assert.equal(db.discovery_bookings[0].status, 'held', 'nothing was written');
  r = await plLost('b1', 'timing', '2027-01-04', NOW);
  assert.equal(r.ok, true, r.error);
  const w = queries.filter((q) => q.op === 'update').at(-1).patch;
  assert.deepEqual([w.status, w.lost_reason, w.revisit_on], ['lost', 'timing', '2027-01-04']);
  assert.ok(w.lost_at, 'lost_at is written');
  db.discovery_bookings[0].status = 'held';
  await plLost('b1', 'price');
  assert.equal('revisit_on' in queries.filter((q) => q.op === 'update').at(-1).patch, false,
    'no day, no column: Lost still works on a database without revisit_on');
});
test('"Next quarter" is the first Monday of the next quarter', () => {
  assert.equal(plNextQuarter(new Date('2026-11-30T12:00:00Z')), '2027-01-04');
  assert.equal(plNextQuarter(new Date('2026-02-10T12:00:00Z')), '2026-04-06');
  assert.equal(plNextQuarter(new Date('2026-07-01T12:00:00Z')), '2026-10-05');
  el('plRevisit').value = '';
  assert.equal(plRevisitNextQuarter(new Date('2026-11-30T12:00:00Z')), '2027-01-04');
  assert.equal(el('plRevisit').value, '2027-01-04');
});
test('the Lost card says why, when, the check-back, and offers Undo lost', async () => {
  fresh();
  db.discovery_bookings.push(booking({ id: 'b1', status: 'lost', lost_reason: 'timing', lost_at: '2026-11-25T10:00:00Z', revisit_on: '2027-01-04' }));
  let t = text(await panel('b1'));
  for (const w of ['Lost', 'Wrong time', 'Marked lost', 'Check back on 2027-01-04', 'draft email in Replies', 'Undo lost']) assert.ok(t.includes(w), w);
  db.discovery_bookings[0].checkback_at = '2027-01-04T02:00:00Z';
  t = text(await panel('b1'));
  assert.match(t, /check-back for 2027-01-04 is done/);
  rpcAnswers.booking_reopen = (a) => { const b = db.discovery_bookings.find((x) => x.id === a.p_booking); b.status = 'held'; b.lost_reason = null; return { data: { booking_id: b.id, status: 'held' }, error: null }; };
  const r = await plMarkReopen('b1');
  assert.equal(r.ok, true);
  assert.deepEqual(rpcs.at(-1), { name: 'booking_reopen', args: { p_booking: 'b1' } });
  assert.equal(pl.one.booking.status, 'held', 'the panel reads it again');
  rpcFail = { message: 'That time has been booked by someone else since. Undo is not possible; ask them to book again.', code: 'P0001' };
  const no = await plReopen('b1');
  assert.equal(no.ok, false); assert.match(no.error, /booked by someone else since/);
});
test('the outcome card offers a check-back day beside Lost', async () => {
  fresh();
  db.discovery_bookings.push(booking({ id: 'b1', status: 'booked', call_at: iso(NOW.getTime() - 2 * H) }));
  const h = await panel('b1');
  assert.match(h, /id="plRevisit"/); assert.match(h, /type="date"/); assert.match(h, /Next quarter/);
  const min = (h.match(/id="plRevisit"[^>]*min="(\d{4}-\d{2}-\d{2})"/) || [])[1];
  assert.ok(min && min >= '2026-12-01', 'the first day it offers is tomorrow, never the past: ' + min);
  const later = new Date(Date.now() + 60 * 86400000).toISOString().slice(0, 10);   /* always in the future */
  el('plLossReason').value = 'timing'; el('plRevisit').value = later;
  const r = await plMarkLost('b1');
  assert.equal(r.ok, true, r.error);
  assert.equal(db.discovery_bookings[0].revisit_on, later);
  el('plRevisit').value = '';
});

/* ───────────── 3. Move and Cancel (item 2) ───────────── */
test('Move: the database function, the free times on their clock, then the panel follows the new booking', async () => {
  fresh();
  db.discovery_bookings.push(booking({ id: 'b1', status: 'booked', call_at: iso(NOW.getTime() + 3 * D), calendar_event_id: 'abc123@google.com' }));
  rpcAnswers.free_slots = () => ({ data: [{ starts_at: '2026-12-08T16:00:00Z', minutes: 30 }, { starts_at: '2026-12-07T15:00:00Z', minutes: 30 }, { starts_at: 'nonsense' }], error: null });
  const f = await plFreeTimes(21);
  assert.deepEqual(f.data.map((x) => x.starts_at), ['2026-12-07T15:00:00Z', '2026-12-08T16:00:00Z'], 'soonest first, junk dropped');
  assert.deepEqual(rpcs.at(-1), { name: 'free_slots', args: { p_days: 21 } });

  let h = await panel('b1');
  assert.match(h, /Move the call/); assert.match(h, /Cancel the call/);
  await plOpenMove('b1');
  assert.match(el('plMoveAt').innerHTML, /value="2026-12-07T15:00:00.000Z"/);
  assert.match(el('plMoveAt').innerHTML, /Mon, Dec 7, 9:00 AM Chicago time/, 'their clock first');

  el('plMoveAt').value = '';
  let r = await plMarkMove('b1');
  assert.equal(r.ok, false); assert.match(r.error, /Pick the new time/);
  rpcAnswers.booking_move = (a) => {
    const o = db.discovery_bookings.find((x) => x.id === a.p_booking);
    const n = Object.assign({}, o, { id: 'b2', call_at: a.p_start, status: 'booked', replaces: o.id, calendar_event_id: null });
    o.status = 'cancelled'; o.replaced_by = 'b2'; db.discovery_bookings.push(n);
    return { data: { booking_id: 'b2', old_booking_id: o.id, when: 'Mon, Dec 7 · 9:00 AM CT', old_invite: true, event_url: 'x' }, error: null };
  };
  el('plMoveAt').value = '2026-12-07T15:00:00.000Z';
  r = await plMarkMove('b1');
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(rpcs.at(-1), { name: 'booking_move', args: { p_booking: 'b1', p_start: '2026-12-07T15:00:00.000Z' } });
  assert.equal(pl.one.booking.id, 'b2', 'the panel now shows the new booking');
  assert.ok(toasts.some((m) => /Moved to Mon, Dec 7 · 9:00 AM CT\. They get one email .* Now delete the old event in Google Calendar\./.test(m)), toasts.join(' | '));

  /* the new booking says where it came from and which Google event to delete */
  h = renderPlEnquiry(pl.one, { now: NOW });
  assert.match(text(h), /Moved from .*your call has moved/);
  const eid = /eid=([A-Za-z0-9_-]+)/.exec(h)[1];
  assert.equal(Buffer.from(eid.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString(), 'abc123 aviancelk@gmail.com');
  /* the old one says Moved and points at the new */
  h = await panel('b1');
  assert.match(text(h), /Moved This call was moved/); assert.match(h, /plOpenBooking\(&quot;b2&quot;\)/);
  assert.ok(!/plOpenMove|plMarkHeld/.test(h), 'nothing more to press on the old one');
});
test('Move refusals are the database\'s own words', async () => {
  fresh();
  rpcFail = { message: 'That time is not free. Pick one of the times offered.', code: 'P0001' };
  const r = await plMove('b1', '2026-12-07T15:00:00Z');
  assert.equal(r.ok, false); assert.equal(r.error, 'That time is not free. Pick one of the times offered.');
  rpcFail = null;
  assert.match((await plMove('b1', 'not a time')).error, /Pick the new time/);
  assert.match((await plMove('', '2026-12-07T15:00:00Z')).error, /No booking/);
  rpcAnswers.booking_move = () => ({ data: null, error: null });
  assert.match((await plMove('b1', '2026-12-07T15:00:00Z')).error, /did not come back/);
});
test('Cancel: their email can be skipped; the reason stays with us; the Google event is named', async () => {
  fresh();
  db.discovery_bookings.push(booking({ id: 'b1', status: 'booked', call_at: iso(NOW.getTime() + 3 * D), calendar_event_id: 'evt9' }));
  rpcAnswers.booking_cancel = (a) => { const b = db.discovery_bookings.find((x) => x.id === a.p_booking); b.status = 'cancelled'; b.cancel_reason = a.p_reason; return { data: { booking_id: b.id, told: a.p_tell, calendar_event_id: 'evt9' }, error: null }; };
  await panel('b1');
  el('plCancelWhy').value = '<b>double booked</b>'; el('plCancelTell').checked = false;
  const r = await plMarkCancel('b1');
  assert.equal(r.ok, true);
  assert.deepEqual(rpcs.at(-1), { name: 'booking_cancel', args: { p_booking: 'b1', p_reason: '<b>double booked</b>', p_tell: false } });
  assert.ok(toasts.at(-1).includes('Nothing was sent to them.') && toasts.at(-1).includes('delete the event in Google Calendar'), toasts.at(-1));
  const h = await panel('b1');
  assert.match(text(h), /Cancelled This call was cancelled/);
  assert.ok(!h.includes('<b>double booked</b>') && h.includes('&lt;b&gt;double booked'), 'our note is escaped');
  assert.match(h, /calendar\.google\.com\/calendar\/event\?eid=/);
  el('plCancelTell').checked = true;
});
test('only a call still to come can be cancelled; a no-show is rebooked with Move, not cancelled', () => {
  const b = (o) => booking(Object.assign({ call_at: iso(NOW.getTime() + D) }, o));
  assert.equal(plCanCancel(b({ status: 'booked' }), NOW), true);
  assert.equal(plCanCancel(b({ status: 'booked', call_at: iso(NOW.getTime() - 2 * H) }), NOW), false);
  assert.equal(plCanCancel(b({ status: 'no_show' }), NOW), false);
  assert.equal(plCanMove(b({ status: 'no_show' })), true);
  assert.equal(plCanMove(b({ status: 'held' })), false);
  assert.equal(plCanMove(b({ status: 'booked', replaced_by: 'x' })), false);
});

/* ───────────── 4. running late (item 6) ───────────── */
test('Running 5 / 10 / 15 min late: only around the call, one tap, nobody else told', async () => {
  fresh();
  db.discovery_bookings.push(booking({ id: 'b1', status: 'brief_sent', call_at: iso(NOW.getTime() + 4 * 60000) }));
  let h = await panel('b1');
  for (const n of [5, 10, 15]) assert.ok(text(h).includes('Running ' + n + ' min late'), n);
  assert.ok(text(h).includes('Nobody else is told'));
  assert.equal(text(await panel('b1', new Date(NOW.getTime() - 2 * H))).includes('Running 5 min late'), false, 'two hours before: not yet');
  assert.match((await plLate('b1', 7)).error, /Pick 5, 10 or 15/);
  assert.equal(rpcs.some((x) => x.name === 'booking_running_late'), false);
  rpcAnswers.booking_running_late = () => ({ data: { mail_id: 'm1' }, error: null });
  const r = await plMarkLate('b1', 10);
  assert.equal(r.ok, true);
  assert.deepEqual(rpcs.at(-1), { name: 'booking_running_late', args: { p_booking: 'b1', p_minutes: 10 } });
  assert.equal(toasts.at(-1), 'Sent: running 10 minutes late, still on.');
  rpcFail = { message: 'They have already been told you are running 10 minutes late.', code: 'P0001' };
  assert.match((await plLate('b1', 10)).error, /already been told/);
});

/* ───────────── 5. no-show follow-ups (item 5) ───────────── */
test('a no-show shows the follow-up emails, and "They replied" stops them', async () => {
  fresh();
  db.discovery_bookings.push(booking({ id: 'b1', status: 'no_show', nurture: 'running', call_at: iso(NOW.getTime() - 3 * H) }));
  db.discovery_touches = [
    { id: 1, booking_id: 'b1', step: 'missed', status: 'mailed', due_at: iso(NOW.getTime() - 2 * H), done_at: iso(NOW.getTime() - 2 * H) },
    { id: 2, booking_id: 'b1', step: 'day1', status: 'queued', due_at: iso(NOW.getTime() + 21 * H) },
    { id: 3, booking_id: 'b1', step: 'day7', status: 'queued', due_at: iso(NOW.getTime() + 165 * H) },
  ];
  let h = await panel('b1'), t = text(h);
  for (const w of ['Emails to them', 'Follow-up emails are going out', 'Sorry we missed each other', 'sent ', 'Day 1', 'goes ', 'Day 7', 'They replied', 'Gmail inbox', 'Book them again', 'Pick a new time'])
    assert.ok(t.includes(w), w);
  assert.ok(!t.includes('Cancel the call'), 'a no-show is not cancelled');
  rpcAnswers.booking_replied = (a) => { db.discovery_bookings[0].nurture = 'replied'; db.discovery_touches.forEach((x) => { if (x.status === 'queued') x.status = 'stopped'; }); return { data: { stopped: 2 }, error: null }; };
  const r = await plMarkReplied('b1');
  assert.equal(r.ok, true);
  assert.deepEqual(rpcs.at(-1), { name: 'booking_replied', args: { p_booking: 'b1' } });
  t = text(renderPlEnquiry(pl.one, { now: NOW }));
  assert.ok(t.includes('They replied, so the follow-ups stopped') && t.includes('stopped'));
  assert.ok(!t.includes('They replied Replies go'), 'and the button has gone');
  assert.ok(t.includes('The follow-ups have stopped. Move the call'), 'now it asks for an outcome');
});
test('a second no-show says no email went, and a database without follow-ups still draws', async () => {
  fresh();
  db.discovery_bookings.push(booking({ id: 'b1', status: 'no_show', nurture: 'second_noshow', call_at: iso(NOW.getTime() - 3 * H) }));
  let t = text(await panel('b1'));
  assert.ok(t.includes('Second no-show: no automatic email went to them'));
  fresh();
  db.discovery_bookings.push(booking({ id: 'b2', status: 'no_show', call_at: iso(NOW.getTime() - 3 * H) }));
  failTable = 'discovery_touches';
  const r = await plLoadEnquiry('b2');
  assert.equal(r.ok, true, 'a missing touches table is "no emails", not a broken panel');
  assert.deepEqual(r.data.touches, []);
  t = text(renderPlEnquiry(pl.one, { now: NOW }));
  assert.ok(t.includes('No follow-up emails are queued for this call'));
  assert.ok(!BROKEN.test(t));
  failTable = null;
});

/* ───────────── 6. the funnel does not count a move twice ───────────── */
test('a moved call is one enquiry, not two', async () => {
  fresh();
  db.discovery_bookings.push(
    booking({ id: 'old', status: 'cancelled', replaced_by: 'new', created_at: '2026-11-20T09:00:00Z' }),
    booking({ id: 'new', status: 'held', replaces: 'old', created_at: '2026-11-21T09:00:00Z' }),
    booking({ id: 'gone', status: 'cancelled', created_at: '2026-11-21T09:00:00Z' }));
  const f = await plFunnel({});
  assert.equal(f.ok, true);
  assert.equal(f.data.enquiries, 2, 'the move is not a new enquiry; a real cancellation still is');
  assert.equal(f.data.held, 1);
});

/* ───────────── 7. what the database does, read from the SQL ───────────── */
const sqlOr = (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null);
test('the slot refusal answers 23505, so the website says "someone just booked that time"', (t) => {
  const sql = sqlOr(MIG); if (!sql) return t.skip('migration not in this copy');
  assert.match(sql, /raise exception 'That time is not open\. Please pick one of the times offered\.' using errcode = '23505'/);
});
test('the owner can write an outcome at all (there was no UPDATE policy)', (t) => {
  const sql = sqlOr(MIG); if (!sql) return t.skip('migration not in this copy');
  assert.match(sql, /create policy "owner updates bookings" on public\.discovery_bookings\s+for update to authenticated using \(public\.is_admin\(\)\) with check \(public\.is_admin\(\)\)/);
});
test('the follow-up emails carry no booking_id, so the once-per-booking index cannot drop them', (t) => {
  const sql = sqlOr(MIG); if (!sql) return t.skip('migration not in this copy');
  const inserts = sql.match(/insert into public\.mail_outbox\([^)]*\)\s*values \([^;]*?'other'[^;]*?\)/g) || [];
  assert.equal(inserts.length, 2, 'the touch email and the sent check-back draft are the only two');
  inserts.forEach((s) => assert.match(s, /'other', null/, s.slice(0, 120)));
});
test('every reminder and the confirmation get the UTC line; the client meeting mail is left alone', (t) => {
  const sql = sqlOr(MIG); if (!sql) return t.skip('migration not in this copy');
  const body = sql.slice(sql.indexOf('create or replace function public.disc_mail('), sql.indexOf('create or replace function public.disc_dress_mail'));
  for (const k of ['booking_confirmation', 'moved', 'reminder_24h', 'reminder_1h', 'reminder_5min', 'still_on']) {
    const at = body.indexOf("p_step = '" + k + "'");
    assert.ok(at > 0, k);
    const next = body.indexOf('elsif p_step', at + 10);
    assert.match(body.slice(at, next), /utc_t/, k + ' says the time in UTC');
  }
  assert.match(sql, /if new\.booking_id is null or new\.kind not in \('booking_confirmation','reminder_24h','reminder_1h','reminder_5min'\) then\s+return new;/);
  assert.match(body, /You&rsquo;ll be speaking with <b>' \|\| host_h/, 'the host is named');
  assert.match(body, /what&rsquo;s the one thing you&rsquo;d want from this call\?/, 'the one reply question');
});
test('discovery calls are in the phone calendar feed, with the 10-minute alarm, never cancelled ones', (t) => {
  const sql = sqlOr(FEED); if (!sql) return t.skip('feed migration not in this copy');
  /* the edited feed file travels with build/discovery/, not in the patch (the patch carries no SQL) */
  if (!sql.includes('from public.discovery_bookings d')) return t.skip('put build/discovery/20261129_calendar_feed.sql in supabase/migrations first');
  assert.match(sql, /select 'discovery-' \|\| d\.id::text, 'call',/, 'kind call: the feed gives every call its alarm');
  assert.match(sql, /from public\.discovery_bookings d\s+where d\.status not in \('cancelled', 'canceled'\)/);
  assert.match(sql, /nullif\(btrim\(d\.meet_link\), ''\)/, 'the Meet link is the event link');
  const fn = fs.readFileSync(path.join(root, 'supabase/functions/calendar-feed/index.ts'), 'utf8');
  assert.match(fn, /if \(r\.kind === 'call'\) \{[\s\S]{0,80}TRIGGER:-PT10M/);
});
test('everything a person reads in the panel is plain words', async () => {
  fresh();
  db.discovery_bookings.push(booking({ id: 'b1', status: 'booked', company: '<img src=x onerror=alert(1)>', call_at: iso(NOW.getTime() + 2 * D) }));
  const h = await panel('b1');
  assert.ok(!h.includes('<img src=x'), 'their company is escaped');
  assert.ok(!BROKEN.test(text(h)));
});
