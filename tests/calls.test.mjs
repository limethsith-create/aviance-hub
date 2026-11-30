/* Tests for a client's booked calls in the hub (meetings.js, section 15, and the
   changes around it): the call the guarantee is counted from.

   What is promised, and tested here:
   1. A booked call goes through ONE database rule (qualified_call_book) that
      writes the meeting and the money row together. The browser never writes a
      bare `qualified` meetings row (it had no money row behind it, took the
      owner's slot and was sent Aviance's own discovery emails).
   2. A client's prospect call is not the owner's busy time.
   3. Three answers, not before the call has started; an answer can be changed,
      and a change asks first. "Showed — not a decision-maker" is its own answer.
   4. Running late: 5 / 10 / 15, only around the call.
   5. Moving a prospect call goes through qualified_call_move.
   6. The client's page gets a "Booked sales calls" card it can add from.
   7. Every typed value is escaped.

   The SQL itself (build/calls.sql) is proven on a local Postgres with the live
   function bodies; see build/calls.md. These tests are the browser's half.
   Run with:  node --test tests/calls.test.mjs */
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

let calls, tables, rpcs, asked;
function builder(table) {
  const call = { table, op: 'select', filters: [], payload: null };
  calls.push(call);
  const b = {
    select(c) { call.cols = c; return b }, insert(p) { call.op = 'insert'; call.payload = p; return b },
    update(p) { call.op = 'update'; call.payload = p; return b }, delete() { call.op = 'delete'; return b },
    eq(k, v) { call.filters.push(['eq', k, v]); return b }, in(k, v) { call.filters.push(['in', k, v]); return b },
    gte(k, v) { call.filters.push(['gte', k, v]); return b }, lt(k, v) { call.filters.push(['lt', k, v]); return b },
    lte(k, v) { call.filters.push(['lte', k, v]); return b }, gt(k, v) { call.filters.push(['gt', k, v]); return b },
    is(k, v) { call.filters.push(['is', k, v]); return b }, order() { return b }, limit() { return b },
    single() { call.single = true; return b }, maybeSingle() { call.maybe = true; return b },
    then(res, rej) {
      const h = tables[table + '.' + call.op];
      let out = typeof h === 'function' ? h(call) : (h || { data: [], error: null });
      if ((call.single || call.maybe) && out && Array.isArray(out.data))
        out = out.data.length ? { data: out.data[0], error: null } : { data: null, error: call.maybe ? null : { message: 'no rows' } };
      return Promise.resolve(out).then(res, rej);
    },
  };
  return b;
}
const slots = {};
globalThis.window = globalThis;
globalThis.document = { getElementById: (id) => slots[id] || null, body: null };
globalThis.sb = {
  from: builder,
  rpc: async (name, args) => {
    rpcs.push({ name, args });
    const h = tables['rpc.' + name];
    return typeof h === 'function' ? h(args) : (h || { data: null, error: null });
  },
};
const toasts = [];
globalThis.esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
globalThis.val = () => '';
globalThis.errEl = () => false;
globalThis.toast = (m) => { toasts.push(m) };
globalThis.openModal = () => {}; globalThis.closeModal = () => {};
globalThis.confirm = (q) => { asked.push(q); return globalThis.confirmSays };
vm.runInThisContext(fs.readFileSync(path.join(root, 'core.js'), 'utf8'), { filename: 'core.js' });
vm.runInThisContext(fs.readFileSync(path.join(root, 'finance.js'), 'utf8'), { filename: 'finance.js' });
vm.runInThisContext(fs.readFileSync(path.join(root, 'pipeline.js'), 'utf8'), { filename: 'pipeline.js' });
vm.runInThisContext(fs.readFileSync(path.join(root, 'meetings.js'), 'utf8'), { filename: 'meetings.js' });

const text = (h) => String(h).replace(/<[^>]*>/g, ' ').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
const NOW = '2026-11-30T15:00:00.000Z';
const st = () => mtSettingsNow();
const qMeeting = (o = {}) => ({ id: 'm1', kind: 'qualified', client_id: 'c1', starts_at: '2026-11-30T14:00:00.000Z', minutes: 30,
  status: 'booked', time_zone: 'America/Chicago', title: 'Sales call — Cara Diaz (Diaz Co) for Ruiz Dental', guest_name: 'Cara Diaz', ...o });
const qCall = (o = {}) => ({ id: 'q1', client_id: 'c1', meeting_id: 'm1', booked_for: '2026-11-30T14:00:00.000Z', happened: false,
  matched_icp: true, counts: false, verdict_at: null, dispute_status: 'none', prospect_name: 'Cara Diaz', prospect_company: 'Diaz Co', ...o });
const panel = (m, call, extra = {}) => mtRenderMeeting({ meeting: m, st: st(), client: { id: 'c1', company: 'Ruiz Dental', plan: 'starter' },
  call, mails: [], ...extra });

beforeEach(() => {
  calls = []; tables = {}; rpcs = []; asked = []; toasts.length = 0; globalThis.confirmSays = true;
  mt.due = null; mt.busy = false; mt.now = NOW; mt.cards = {};
  Object.keys(slots).forEach((k) => delete slots[k]);
});

/* ───────────── 1. booking: one rule, both rows ───────────── */

test('a booked call is added through qualified_call_book, with the prospect\'s zone and the client\'s link', async () => {
  tables['rpc.qualified_call_book'] = () => ({ data: { ok: true, meeting_id: 'm9', call_id: 'q9', said: 'Booked for Ruiz Dental: Cara, Tue.', warning: null }, error: null });
  const r = await mtBookCall({ clientId: 'c1', startsAt: '2026-12-02T16:00:00.000Z', name: ' Cara Diaz ', email: 'Cara@Diaz.TEST',
    company: 'Diaz Co', minutes: 30, zone: 'America/Los_Angeles', link: 'https://zoom.us/j/1', note: '' });
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(rpcs, [{ name: 'qualified_call_book', args: { p_client: 'c1', p_starts: '2026-12-02T16:00:00.000Z',
    p_name: 'Cara Diaz', p_email: 'cara@diaz.test', p_company: 'Diaz Co', p_minutes: 30, p_zone: 'America/Los_Angeles',
    p_link: 'https://zoom.us/j/1', p_note: null } }]);
  /* the browser writes neither table: the rule writes both, in one transaction */
  assert.equal(calls.filter((c) => c.op !== 'select').length, 0);
  assert.equal(r.data.said, 'Booked for Ruiz Dental: Cara, Tue.');
});

test('a booked call is checked before it is sent, in sentences a person can act on', async () => {
  const say = async (o) => (await mtBookCall({ clientId: 'c1', startsAt: '2026-12-02T16:00:00Z', name: 'Cara', ...o })).error;
  assert.equal(await say({ clientId: '' }), 'Pick the client this call is for.');
  assert.match(await say({ name: '  ' }), /Add the prospect’s name/);
  assert.equal(await say({ startsAt: 'soon' }), 'Pick the day and the time of the call.');
  assert.match(await say({ email: 'cara@' }), /email address does not look right/);
  assert.match(await say({ zone: 'Mars/Base' }), /time zone is not one I know/);
  assert.match(await say({ minutes: 5 }), /between 15 and 240 minutes/);
  assert.match(await say({ link: 'javascript:alert(1)' }), /must start with https:\/\//);
  assert.match(await say({ link: 'https://x.test/"onmouseover=1' }), /must start with https:\/\//);
  assert.equal(rpcs.length, 0, 'nothing was sent');
});

test('the database\'s own refusal is passed on in its words; a missing rule says what to apply', async () => {
  tables['rpc.qualified_call_book'] = () => ({ data: null, error: { message: 'Ruiz Dental already has a call with a prospect at that time.', code: 'P0001' } });
  assert.equal((await mtBookCall({ clientId: 'c1', startsAt: '2026-12-02T16:00:00Z', name: 'Cara' })).error,
    'Ruiz Dental already has a call with a prospect at that time.');
  tables['rpc.qualified_call_book'] = () => ({ data: null, error: { message: 'Could not find the function public.qualified_call_book in the schema cache', code: 'PGRST202' } });
  const missing = await mtBookCall({ clientId: 'c1', startsAt: '2026-12-02T16:00:00Z', name: 'Cara' });
  assert.equal(missing.ok, false);
  assert.match(missing.error, /not in the database yet, so nothing was saved/);
  assert.ok(!/schema cache/.test(missing.error));
});

test('mtBook never writes a bare qualified meeting', async () => {
  const r = await mtBook({ kind: 'qualified', clientId: 'c1', startsAt: '2026-12-02T16:00:00Z' });
  assert.equal(r.ok, false);
  assert.match(r.error, /Add a booked call/);
  assert.equal(calls.filter((c) => c.table === 'meetings' && c.op === 'insert').length, 0);
});

/* ───────────── 2. the owner's diary ───────────── */

test('a client\'s prospect call does not take the owner\'s time; his own meeting still does', async () => {
  tables['meetings.select'] = () => ({ data: [
    { id: 'q', kind: 'qualified', client_id: 'c1', starts_at: '2026-12-02T15:00:00Z', minutes: 30, status: 'booked' },
    { id: 'o', kind: 'other', starts_at: '2026-12-02T16:00:00Z', minutes: 30, status: 'booked' },
  ], error: null });
  const b = await mtBusy('2026-12-02T14:00:00Z', '2026-12-02T18:00:00Z');
  assert.equal(b.ok, true);
  assert.deepEqual(b.data.taken.map((t) => t.row.id), ['o']);
  assert.equal(b.data.meetings.length, 2, 'it is still read, and still drawn on the calendar');
});

/* ───────────── 3. the answers ───────────── */

test('before the call has started there is nothing to answer yet', () => {
  mt.now = '2026-11-30T13:00:00.000Z';
  const h = panel(qMeeting(), qCall());
  assert.match(text(h), /Did they show up\? Not yet You can answer once the call has started\./);
  assert.ok(!/mtVerdictClick|mtChangeAnswer/.test(h), 'no answer can be given early');
});

test('once it has started: three answers, and "not a decision-maker" is its own one', () => {
  const h = panel(qMeeting(), qCall());
  assert.match(h, /mtVerdictClick\('m1','',true\)">They showed/);
  assert.match(h, /mtVerdictClick\('m1','',true,false\)">Showed — not a decision-maker/);
  assert.match(h, /mtVerdictClick\('m1','',false\)">No-show/);
  assert.match(text(h), /Nobody has answered yet/);
});

test('an answer that is in can be changed, to either of the other two, and each change asks first', () => {
  const noShow = panel(qMeeting({ status: 'no_show' }), qCall({ verdict_at: '2026-11-30T14:40:00Z' }));
  assert.match(text(noShow), /Did they show up\? No-show/);
  assert.match(text(noShow), /Not counted for the month\. A no-show — we owe the client another\./);
  assert.match(noShow, /Change the answer:/);
  assert.match(noShow, /mtChangeAnswer\('m1','','showed'\)/);
  assert.match(noShow, /mtChangeAnswer\('m1','','not_dm'\)/);
  assert.ok(!/mtChangeAnswer\('m1','','no_show'\)/.test(noShow), 'not to the answer it already has');

  const notDm = panel(qMeeting({ status: 'held' }), qCall({ verdict_at: '2026-11-30T14:40:00Z', happened: true, matched_icp: false }));
  assert.match(text(notDm), /Turned up — not a decision-maker/);
  assert.match(text(notDm), /they were not a decision-maker\. It is not a no-show/);
  assert.match(notDm, /mtChangeAnswer\('m1','','showed'\)/);
  assert.match(notDm, /mtChangeAnswer\('m1','','no_show'\)/);
});

test('a locked month is said on the call before anybody changes it', () => {
  const h = panel(qMeeting({ status: 'no_show' }), qCall({ verdict_at: '2026-11-30T14:40:00Z' }),
    { month: { id: 'mo1', month_no: 1, locked_at: '2026-11-30T00:00:00Z' } });
  assert.match(text(h), /Month 1 is locked\. A change of answer is recorded and raises a task for you; the month’s number and any refund do not move\./);
});

test('changing an answer asks, and "They showed" after "not a decision-maker" says so to the database', async () => {
  tables['rpc.call_verdict_by_meeting'] = (a) => ({ data: { ok: true, counts: a.p_showed, said: 'Answer changed. Counted as a delivered call for the month.' }, error: null });
  globalThis.confirmSays = false;
  const no = await mtChangeAnswer('m1', '', 'showed');
  assert.equal(no.ok, false);
  assert.equal(rpcs.length, 0, 'said no: nothing was sent');
  assert.match(asked[0], /Change this call to “They turned up”\?.*locked.*the refund does not move/);

  globalThis.confirmSays = true;
  await mtChangeAnswer('m1', '', 'showed');
  assert.deepEqual(rpcs[0], { name: 'call_verdict_by_meeting', args: { p_meeting: 'm1', p_showed: true, p_note: null, p_decision_maker: true } });
  await mtChangeAnswer('m1', '', 'not_dm');
  assert.deepEqual(rpcs[1].args, { p_meeting: 'm1', p_showed: true, p_note: null, p_decision_maker: false });
  await mtChangeAnswer('m1', '', 'no_show');
  assert.deepEqual(rpcs[2].args, { p_meeting: 'm1', p_showed: false, p_note: null }, 'a no-show sends no decision-maker answer');
  assert.match(asked[3], /the prospect is offered two new times/);
});

test('"They showed" from nobody-has-answered leaves the profile match alone', () => {
  assert.deepEqual(mtVerdictArgs({ p_call: 'q' }, true, undefined), { p_call: 'q' });
  assert.deepEqual(mtVerdictArgs({ p_call: 'q' }, true, false), { p_call: 'q', p_decision_maker: false });
  assert.deepEqual(mtVerdictArgs({ p_call: 'q' }, false, true), { p_call: 'q' }, 'a no-show never carries one');
});

test('the band above the calendar has the third answer on every row', () => {
  const h = mtRenderAwaiting({ rows: [{ call_id: 'q1', meeting_id: 'm1', company: 'Ruiz', prospect_name: 'Cara', booked_for: NOW, hours_overdue: 3 }] });
  assert.match(h, /mtVerdictClick\('m1','q1',true,false\)">Showed — not a decision-maker/);
});

test('a dispute the client raised is answered on the call: uphold or reject, each asking first', async () => {
  const h = panel(qMeeting({ status: 'held' }), qCall({ verdict_at: '2026-11-30T14:40:00Z', happened: true, counts: true, dispute_status: 'raised' }));
  assert.match(text(h), /Under dispute: the client says it should not count\. The month will not close until you answer\./);
  assert.match(h, /mtSettleClick\('q1','m1','upheld'\)/);
  assert.match(h, /mtSettleClick\('q1','m1','rejected'\)/);
  tables['rpc.call_dispute_settle'] = () => ({ data: { ok: true, said: 'Upheld: it no longer counts.' }, error: null });
  globalThis.confirmSays = false;
  await mtSettleClick('q1', '', 'upheld');
  assert.equal(rpcs.length, 0);
  globalThis.confirmSays = true;
  await mtSettleClick('q1', '', 'upheld');
  assert.deepEqual(rpcs[0], { name: 'call_dispute_settle', args: { p_call: 'q1', p_outcome: 'upheld', p_note: null } });
  assert.match(toasts.join(' | '), /Upheld: it no longer counts\./);
});

test('a cancelled call and an upheld dispute have nothing left to answer', () => {
  const off = panel(qMeeting({ status: 'cancelled' }), qCall());
  assert.ok(!/mtVerdictClick|mtChangeAnswer/.test(off));
  const up = panel(qMeeting({ status: 'held' }), qCall({ verdict_at: '2026-11-30T14:40:00Z', happened: true, dispute_status: 'upheld' }));
  assert.ok(!/mtVerdictClick|mtChangeAnswer/.test(up));
  assert.match(text(up), /Not counted: a dispute on it was upheld\./);
});

/* ───────────── 4. running late ───────────── */

test('running late: three taps, only for a kickoff, a launch call or a client\'s call, only around its start', () => {
  const soon = { starts_at: '2026-11-30T15:30:00.000Z', status: 'booked' };
  const kick = panel({ ...qMeeting(), ...soon, kind: 'onboarding', title: 'Kickoff — Ruiz' }, null);
  for (const n of [5, 10, 15]) assert.match(kick, new RegExp("mtLateClick\\('m1'," + n + "\\)\">Running " + n + ' min late'));
  assert.match(panel({ ...qMeeting(), ...soon }, qCall({ booked_for: soon.starts_at })), /mtLateClick/);
  assert.ok(!/mtLateClick/.test(panel({ ...qMeeting(), ...soon, kind: 'other' }, null)), 'not his own meetings');
  assert.ok(!/mtLateClick/.test(panel({ ...qMeeting(), kind: 'onboarding', starts_at: '2026-11-30T17:30:00.000Z' }, null)), 'not two and a half hours early');
  assert.ok(!/mtLateClick/.test(panel({ ...qMeeting(), kind: 'onboarding', starts_at: '2026-11-30T14:00:00.000Z' }, null)), 'not an hour after it started');
});

test('running late goes through the one rule, with 5, 10 or 15 only', async () => {
  assert.equal((await mtRunningLate('m1', 7)).error, 'Pick 5, 10 or 15 minutes.');
  tables['rpc.meeting_running_late'] = () => ({ data: { ok: true, said: 'Sent: Ana Ruiz knows you are about 10 minutes late.' }, error: null });
  const r = await mtLateClick('m1', 10);
  assert.equal(r.ok, true);
  assert.deepEqual(rpcs, [{ name: 'meeting_running_late', args: { p_meeting: 'm1', p_minutes: 10 } }]);
  assert.match(toasts.join(' | '), /knows you are about 10 minutes late/);
});

test('a missed kickoff says how to book it again', () => {
  const h = panel({ ...qMeeting(), kind: 'onboarding', status: 'no_show', title: 'Kickoff — Ruiz' }, null);
  assert.match(text(h), /a missed call no longer blocks a new booking/);
});

/* ───────────── 5. moving ───────────── */

test('moving a client\'s call goes through qualified_call_move, not the owner\'s hours', async () => {
  tables['meetings.select'] = () => ({ data: [qMeeting({ starts_at: '2026-12-02T15:00:00Z' })], error: null });
  tables['rpc.qualified_call_move'] = () => ({ data: { ok: true, said: 'Moved.' }, error: null });
  const r = await mtReschedule('m1', '2026-12-05T02:00:00.000Z');    /* a Saturday night ET: his hours do not apply */
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(rpcs.map((x) => x.name), ['qualified_call_move']);
  assert.deepEqual(rpcs[0].args, { p_meeting: 'm1', p_starts: '2026-12-05T02:00:00.000Z' });
  assert.equal(calls.filter((c) => c.op === 'update').length, 0, 'the rule moved it, not the browser');
});

test('a refusal from the move rule is said, and nothing else is tried', async () => {
  tables['meetings.select'] = () => ({ data: [qMeeting({ starts_at: '2026-12-02T15:00:00Z' })], error: null });
  tables['rpc.qualified_call_move'] = () => ({ data: null, error: { message: 'They already have a call with a prospect at that time.', code: 'P0001' } });
  const r = await mtReschedule('m1', '2026-12-05T15:00:00.000Z');
  assert.equal(r.ok, false);
  assert.equal(r.error, 'They already have a call with a prospect at that time.');
  assert.equal(calls.filter((c) => c.op === 'update').length, 0);
});

/* ───────────── 6. the client's page ───────────── */

const row = (o = {}, m = {}) => ({ call: qCall(o), meeting: { id: 'm1', status: 'booked', time_zone: 'America/Chicago', ...m } });

test('the client\'s card lists their calls with what each one did for the month', () => {
  const h = mtRenderClientCalls({ clientId: 'c1', rows: [
    row({ id: 'a', booked_for: '2026-12-03T15:00:00Z', prospect_name: 'Soon Sam' }),
    row({ id: 'b', prospect_name: 'Wait Will' }),
    row({ id: 'c', prospect_name: 'Counted Cat', verdict_at: NOW, happened: true, counts: true }),
    row({ id: 'd', prospect_name: 'Gate Gus', verdict_at: NOW, happened: true, matched_icp: false }),
    row({ id: 'e', prospect_name: 'Gone Gil', verdict_at: NOW }),
    row({ id: 'f', prospect_name: 'Dispute Dee', verdict_at: NOW, happened: true, counts: true, dispute_status: 'raised' }),
  ] });
  const t = text(h);
  assert.match(h, /mtOpenCallForm\('c1'\)">Add a booked call/);
  assert.match(t, /One call is waiting for you to say whether they turned up\./);
  assert.match(t, /Coming up Soon Sam, Diaz Co .* Coming up Been and gone/);
  assert.match(t, /Wait Will, Diaz Co .* Waiting for an answer/);
  assert.match(t, /Counted Cat, Diaz Co .* Counted/);
  assert.match(t, /Gate Gus, Diaz Co .* Not a decision-maker — we owe another/);
  assert.match(t, /Gone Gil, Diaz Co .* No-show — we owe another/);
  assert.match(t, /Dispute Dee, Diaz Co .* Under dispute/);
  assert.match(t, /their time/, 'their own clock beside the owner\'s');
});

test('no calls yet says what to do, and a failed read says so instead of a confident zero', () => {
  assert.match(text(mtRenderClientCalls({ clientId: 'c1', rows: [] })), /No booked calls yet\. Add each one the moment a prospect books/);
  const bad = mtRenderClientCalls({ clientId: 'c1', rows: [], error: 'Can\'t reach Aviance.' });
  assert.match(bad, /role="alert"/);
  assert.ok(!/No booked calls yet/.test(bad));
});

test('the card fills the client page\'s own empty slot, only for that client', async () => {
  tables['qualified_calls.select'] = () => ({ data: [qCall({ prospect_name: 'Cara Diaz' })], error: null });
  tables['meetings.select'] = () => ({ data: [{ id: 'm1', status: 'booked', starts_at: NOW, time_zone: 'America/Chicago', minutes: 30 }], error: null });
  slots.cbMeetings = { innerHTML: '', firstChild: null, getAttribute: (k) => (k === 'data-cb-client' ? 'c1' : null) };
  const r = await mtMountClient('c1');
  assert.equal(r.ok, true, r.error);
  assert.match(slots.cbMeetings.innerHTML, /Booked sales calls/);
  assert.match(slots.cbMeetings.innerHTML, /Cara Diaz/);
  /* another client's page is never written into */
  slots.cbMeetings = { innerHTML: '', getAttribute: () => 'c2' };
  await mtMountClient('c1');
  assert.equal(slots.cbMeetings.innerHTML, '');
});

test('a cancelled call is left off the card: it was never going to count', async () => {
  tables['qualified_calls.select'] = () => ({ data: [qCall({ id: 'x', meeting_id: 'mx' }), qCall({ id: 'y', meeting_id: 'my' })], error: null });
  tables['meetings.select'] = () => ({ data: [{ id: 'mx', status: 'cancelled' }, { id: 'my', status: 'booked' }], error: null });
  const r = await mtClientCalls('c1');
  assert.deepEqual(r.data.map((x) => x.call.id), ['y']);
});

/* ───────────── 7. the form, the reminders, escaping ───────────── */

test('the form takes the time in the PROSPECT\'s zone and shows the owner\'s beside it', () => {
  const h = mtRenderCallForm({ clients: [{ id: 'c1', company: 'Ruiz Dental' }, { id: 'c2', company: 'Lin Ortho' }],
    preset: { startsAt: '2026-12-02T16:00:00Z', zone: 'America/Los_Angeles' } });
  assert.match(h, /id="mtCallDate" type="date" value="2026-12-02"/);
  assert.match(h, /id="mtCallTime" type="time" step="300" value="08:00"/, '16:00 UTC is 8am Pacific');
  assert.match(h, /<option value="America\/Los_Angeles" selected>US Pacific<\/option>/);
  assert.match(text(h), /That is Wed 2 Dec · 9:30 pm Sri Lanka for you\./);
  assert.match(h, /<option value="c2">Lin Ortho<\/option>/);
  /* from a client's page the client is fixed */
  const fixed = mtRenderCallForm({ clients: [{ id: 'c1', company: 'Ruiz Dental' }], clientId: 'c1', link: 'https://zoom.us/j/1' });
  assert.match(fixed, /id="mtCallClient" type="hidden" value="c1"/);
  assert.match(fixed, /value="https:\/\/zoom\.us\/j\/1"/, 'the room their last call used');
});

test('nothing typed by a person can write HTML into the card, the form or the panel', () => {
  const bad = '<img src=x onerror=alert(1)>';
  const card = mtRenderClientCalls({ clientId: 'c1"); alert(1);//', rows: [row({ prospect_name: bad, prospect_company: bad })] });
  const form = mtRenderCallForm({ clients: [{ id: '"><b>', company: bad }], link: '"><script>' });
  const pane = panel(qMeeting({ title: bad, guest_name: bad }), qCall({ prospect_name: bad }));
  for (const h of [card, form, pane]) {
    assert.ok(!/<img src=x|<script>|value=""><b>/.test(h), h.slice(0, 200));
  }
  /* the id stays inside its JavaScript string: its quote is encoded, never raw */
  assert.ok(card.includes("mtOpenCallForm('c1\\u0022); alert(1);//')"), 'a client id cannot break out of the onclick');
});

test('the prospect\'s reminders are read from the outbox and said in words', () => {
  const items = text(mtCallReminderItems([
    { kind: 'reminder_24h', status: 'sent', sent_at: '2026-12-01T16:00:00Z' },
    { kind: 'reminder_1h', status: 'pending', send_after: '2026-12-02T15:00:00Z' },
    { kind: 'other', status: 'cancelled', last_error: 'Not sent: the no-show was corrected.' },
  ], st()));
  assert.match(items, /A day before \(asks them to reply YES\): sent Tue 1 Dec/);
  assert.match(items, /An hour before: goes Wed 2 Dec/);
  assert.match(items, /"We missed you" with two new times: not sent — Not sent: the no-show was corrected\./);
  assert.match(text(mtCallReminderItems([], st())), /None queued/);
  assert.match(text(mtCallReminderItems(null, st())), /could not be read/);
  assert.match(panel(qMeeting(), qCall()), /Reminders to the prospect/);
});

test('the calendar has "Add a booked call" beside "Add meeting"', () => {
  /* the toolbar is drawn by mtRenderCal; its markup is read from the function itself */
  assert.match(String(mtRenderCal), /onclick="mtOpenCallForm\(\)">Add a booked call/);
  assert.match(String(mtRenderCal), /mtOpenCallForm\(\)">Add a booked call<\/button>'\s*\+ '<button type="button" class="btn" onclick="mtOpenAdd\(\)">Add meeting/);
});
