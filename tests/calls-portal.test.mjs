/* Tests for the client's side of their booked calls (portal-tracker.js):
   what a call did for their month, in the words they are owed, and the
   "That one shouldn't count" button.

   1. A call nobody has answered yet is "Awaiting", never "No show".
   2. A no-show reads "Didn't count — we owe you another"; so does a call where
      they turned up but were not a decision-maker.
   3. The standing line and the Calls tab say the same number (portal_month's).
   4. "Refund due" only once the month is LOCKED; before that, "Final count".
   5. Only a call that counted can be disputed; the dispute goes to
      portal_call_dispute once, and is never retried.
   Run with:  node --test tests/calls-portal.test.mjs */
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
globalThis.window = globalThis;
const nodes = {};
const mk = (id) => ({ id, innerHTML: '', value: '', get firstChild() { return this.innerHTML ? {} : null }, querySelector() { return null }, focus() {} });
const boxes = { pcTracker: mk('pcTracker'), pcStanding: mk('pcStanding'), pcCampaign: mk('pcCampaign'), pcCalls: mk('pcCalls'), pctDisputeWhy: mk('pctDisputeWhy') };
globalThis.document = { head: { appendChild(n) { nodes[n.id] = n } }, getElementById(id) { return boxes[id] || nodes[id] || null }, createElement() { return {} } };
vm.runInThisContext(fs.readFileSync(path.join(root, 'core.js'), 'utf8'), { filename: 'core.js' });
vm.runInThisContext(fs.readFileSync(path.join(root, 'portal-client.js'), 'utf8'), { filename: 'portal-client.js' });
vm.runInThisContext(fs.readFileSync(path.join(root, 'portal-tracker.js'), 'utf8'), { filename: 'portal-tracker.js' });

const text = (h) => String(h).replace(/<[^>]*>/g, ' ').replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&#?[a-z0-9]+;/gi, ' ').replace(/\s+/g, ' ').trim();
const NOWD = (y, m, d) => new Date(y, m - 1, d, 12, 0, 0);
const NOW = NOWD(2026, 12, 20);
/* the shape portal_calls() returns (build/calls.sql) */
const call = (o = {}) => ({ client_id: 'c1', id: 'q', who: 'Cara Diaz', company: 'Diaz Co', booked_for: '2026-12-15T16:00:00Z',
  happened: false, answered: false, verdict_at: null, matched_icp: true, counts: false, dispute: 'none', ...o });
const month = (o = {}) => ({ client_id: 'c1', month_id: 'mo1', month_no: 1, starts_on: '2026-12-10', ends_on: '2027-01-08',
  calls_promised: 10, calls_delivered: 3, awaiting: 0, locked_at: null, verdict: 'open', refund_due: 0, plan: 'growth', plan_label: 'Growth', ...o });

beforeEach(() => {
  pct.dispute = { open: '', busy: false, err: '', said: {} };
  pct.calls = null; pct.callsAt = 0; pct.callsDrawn = ''; pct.callsFailed = false; pct.tab = 'chat';
  Object.keys(boxes).forEach((k) => { boxes[k].innerHTML = ''; boxes[k].value = '' });
});

test('a past call nobody has answered is "Awaiting", never "No show" — in both shapes', () => {
  const fromRpc = pctCallsNorm({ calls: [call()] }, 'c1', NOW).been[0];
  assert.equal(fromRpc.state, 'unknown');
  /* the table fallback has no `answered`, only verdict_at (now selected) */
  const fromTable = pctCallsNorm({ calls: [{ client_id: 'c1', id: 'q', prospect_name: 'Cara', booked_for: '2026-12-15T16:00:00Z', happened: false, verdict_at: null }] }, 'c1', NOW).been[0];
  assert.equal(fromTable.state, 'unknown');
  const t = text(pctCallsHtml(pctCallsNorm({ calls: [call()] }, 'c1', NOW), null));
  assert.match(t, /Awaiting/);
  assert.match(t, /We are confirming whether they turned up\. Until we say, it does not count\./);
  assert.ok(!/No-show|No show/.test(t));
});

test('a no-show and a non-decision-maker each say "didn\'t count — we owe you another"', () => {
  const c = pctCallsNorm({ calls: [
    call({ id: 'a', answered: true, verdict_at: '2026-12-15T17:00:00Z' }),
    call({ id: 'b', answered: true, verdict_at: '2026-12-15T17:00:00Z', happened: true, matched_icp: false, who: 'Gus Gate' }),
  ] }, 'c1', NOW);
  assert.deepEqual(c.been.map((r) => r.state).sort(), ['noshow', 'notdm']);
  const t = text(pctCallsHtml(c, null));
  assert.match(t, /No-show Didn’t count — we owe you another\./);
  assert.match(t, /Gus Gate .* Didn’t count They turned up, but weren’t a decision-maker, so it didn’t count — we owe you another\./);
  assert.match(t, /We owe you 2 more for the calls below that didn’t count\./);
});

test('the Calls tab says the standing line\'s number, from the same month', () => {
  const m = pctMonthNorm(month({ calls_delivered: 3 }), null, NOW);
  const standing = text(pctStandingHtml(m));
  assert.match(standing, /3 of 10 calls that counted/);
  /* the list holds four calls that turned up, one of them in last month — the tab
     still says the MONTH's 3, not a count of its own rows */
  const c = pctCallsNorm({ calls: [
    call({ id: '1', answered: true, happened: true, counts: true }), call({ id: '2', answered: true, happened: true, counts: true }),
    call({ id: '3', answered: true, happened: true, counts: true }), call({ id: '4', answered: true, happened: true, counts: true, booked_for: '2026-11-20T16:00:00Z' }),
  ] }, 'c1', NOW);
  assert.match(text(pctCallsHtml(c, m)), /3 of 10 counted towards month 1\./);
  assert.match(text(pctCallsHtml(c, m)), /A call counts when someone on your agreed list turns up\. A no-show doesn’t count, so we book you another in its place\./);
});

test('"Refund due" waits for the month to be locked; until then it is the final count', () => {
  const ended = NOWD(2027, 1, 10);
  const closing = pctMonthNorm(month({ calls_delivered: 6, awaiting: 1 }), null, ended);
  assert.equal(closing.state, 'closing');
  const t = text(pctStandingHtml(closing));
  assert.match(t, /Final count/);
  assert.match(t, /We are confirming the last call now; your final count is settled within a few days/);
  assert.ok(!/Refund due/.test(t));

  const locked = pctMonthNorm(month({ calls_delivered: 6, locked_at: '2027-01-10T01:40:00Z', verdict: 'missed', refund_due: 6000 }), null, ended);
  assert.equal(locked.state, 'short');
  assert.match(text(pctStandingHtml(locked)), /Refund due .* so we owe you a refund of \$6,000\./);

  const met = pctMonthNorm(month({ calls_delivered: 10 }), null, ended);
  assert.equal(met.state, 'met', 'a month on the number is met, locked or not');
  /* an older answer with no locked_at field keeps the old reading */
  const old = month({ calls_delivered: 6 }); delete old.locked_at;
  assert.equal(pctMonthNorm(old, null, ended).state, 'short');
});

test('only a call that counted can be disputed, and the button says so plainly', () => {
  const c = pctCallsNorm({ calls: [
    call({ id: 'ok', answered: true, happened: true, counts: true }),
    call({ id: 'ns', answered: true }),
    call({ id: 'rv', answered: true, happened: true, counts: true, dispute: 'raised' }),
    call({ id: 'up', answered: true, happened: true, counts: false, dispute: 'upheld' }),
  ] }, 'c1', NOW);
  const h = pctCallsHtml(c, null);
  assert.equal((h.match(/data-pc-act="callDispute"/g) || []).length, 1);
  assert.match(h, /data-pc-act="callDispute" data-call="ok">That one shouldn’t count/);
  const t = text(h);
  assert.match(t, /Under review You told us this one should not count\. We are looking at it, and your month will not close until we answer\./);
  assert.match(t, /You were right: it doesn’t count, and we owe you another\./);
});

test('the dispute form opens under the call, and sends once to portal_call_dispute', async () => {
  pct.tab = 'calls'; pct.callsAt = Date.now();
  pct.calls = pctCallsNorm({ calls: [call({ id: 'ok', answered: true, happened: true, counts: true })] }, 'c1', NOW);
  PC.actions.callDispute({ getAttribute: () => 'ok' });
  assert.match(boxes.pcCalls.innerHTML, /id="pctDisputeWhy"/);
  assert.match(boxes.pcCalls.innerHTML, /data-pc-act="callDisputeSend" data-call="ok"/);

  /* too short: said, nothing sent */
  const sent = [];
  const ctx = { rpc: async (n, a) => { sent.push({ n, a }); return { ok: false, error: 'That did not reach us.' } } };
  boxes.pctDisputeWhy.value = 'x';
  await PC.actions.callDisputeSend({ getAttribute: () => 'ok' }, ctx);
  assert.equal(sent.length, 0);
  assert.match(boxes.pcCalls.innerHTML, /Tell us in a few words why it should not count\./);

  /* a failure is said, and is NOT tried again by itself */
  boxes.pctDisputeWhy.value = 'He was an intern, not the owner.';
  await PC.actions.callDisputeSend({ getAttribute: () => 'ok' }, ctx);
  assert.equal(sent.length, 1, 'a write is never retried');
  assert.deepEqual(sent[0], { n: 'portal_call_dispute', a: { p_call: 'ok', p_reason: 'He was an intern, not the owner.' } });
  assert.match(boxes.pcCalls.innerHTML, /That did not reach us\./);

  /* success: the form closes and the row says what came back (the list is then read again) */
  const list = pct.calls;
  const ok = { rpc: async (n, a) => { sent.push({ n, a }); return n === 'portal_call_dispute'
    ? { ok: true, data: { ok: true, said: 'Thanks — we have it. This call is under review and we will answer you here in Chat.' } }
    : { ok: true, data: null } } };
  await PC.actions.callDisputeSend({ getAttribute: () => 'ok' }, ok);
  assert.equal(pct.dispute.open, '');
  assert.equal(pct.dispute.said.ok, 'Thanks — we have it. This call is under review and we will answer you here in Chat.');
  assert.match(text(pctCallsHtml(list, null, { dispute: pct.dispute })), /Thanks — we have it\./);
  assert.ok(!/data-pc-act="callDispute"/.test(pctCallsHtml(list, null, { dispute: pct.dispute })), 'and it cannot be sent twice');
  assert.ok(sent.some((x) => x.n === 'portal_calls'), 'and the list is read again, to say "Under review"');
});

test('a prospect\'s name cannot write HTML into the Calls tab, nor the dispute form', () => {
  const bad = '<img src=x onerror=alert(1)>';
  const c = pctCallsNorm({ calls: [call({ id: '"><b>', who: bad, company: bad, answered: true, happened: true, counts: true })] }, 'c1', NOW);
  const h = pctCallsHtml(c, null, { dispute: { open: '"><b>', said: {} } });
  assert.ok(!/<img src=x|data-call=""><b>/.test(h));
});

test('another client\'s call is dropped, whatever the answer says', () => {
  const c = pctCallsNorm({ calls: [call({ id: 'mine' }), call({ id: 'theirs', client_id: 'c2' })] }, 'c1', NOW);
  assert.deepEqual(c.all.map((r) => r.id), ['mine']);
});
