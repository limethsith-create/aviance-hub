/* portal-care.js: "Something's not right?", the notice line, and "Forgot your password?".
   The words are what this file is for, so they are pinned: what the client is promised, what
   counts as notice, and that the password answer is the same for every address. The SQL
   behind them (20261210_care.sql, parts B, C and E) is pinned by its text here and was run,
   twice, on a local Postgres with every scenario checked (see build/care.md). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const root = path.join(import.meta.dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
vm.runInThisContext(read('core.js'), { filename: 'core.js' });
vm.runInThisContext(read('portal-client.js'), { filename: 'portal-client.js' });
vm.runInThisContext(read('portal-care.js'), { filename: 'portal-care.js' });
const P = (n) => vm.runInThisContext(n);
const SQL = read('supabase/migrations/20261210_care.sql');
const fn = (name) => {
  const at = SQL.indexOf('create or replace function public.' + name + '(');
  assert.ok(at >= 0, name + ' is defined');
  return SQL.slice(at, SQL.indexOf('$fn$;', at));
};

const EVIL = '<img src=x onerror=alert(1)>';
const INFO = { owner_name: 'Limethsith', notice_by_email: true, notice_days: 14, notice_email: 'aviancelk@gmail.com' };

function ctxWith(answer) {
  const calls = [];
  return {
    calls,
    async rpc(name, args) { calls.push({ name, args }); return typeof answer === 'function' ? answer(name, args) : answer; },
    refresh() { calls.push({ name: 'refresh' }); },
  };
}

test('it hangs off the portal, not off portal.html', () => {
  const PC = P('PC');
  for (const a of ['pccOpen', 'pccClose', 'pccSend']) assert.equal(typeof PC.actions[a], 'function', a);
  assert.ok(PC.mounts.includes(P('pccMount')), 'mounted with the other journey files');
  const html = read('portal.html');
  assert.match(html, /<script src="portal-steps\.js"><\/script>\n<script src="portal-care\.js"><\/script>/, 'loaded last, after the files it adds to');
  assert.match(read('package.json'), /node --check portal-care\.js/);
});

test('the entry is quiet until it is opened', () => {
  const closed = P('pccBoxHtml')({}, INFO);
  assert.match(closed, /Something’s not right\?/);
  assert.match(closed, /data-pc-act="pccOpen"/);
  assert.doesNotMatch(closed, /<input/, 'no form until they ask for it');
});

test('the open panel asks for one sentence and makes an honest promise', () => {
  const html = P('pccBoxHtml')({ open: true }, INFO);
  assert.match(html, /Tell us in one sentence/);
  assert.match(html, /maxlength="300"/);
  assert.match(html, /This goes straight to Limethsith, not to a bot\. He replies here, in your channel, within one working day\./);
  assert.match(html, /Clause 7\.1 asks for 14 days’ notice by email, sent to aviancelk@gmail\.com\. A message here does not count as notice\./);
  assert.match(html, /<label class="pc-sr" for="pccText">/);
  assert.match(html, /role="alert"/);
  assert.match(P('pccBoxHtml')({ open: true, busy: true }, INFO), /disabled>Sending/);
  assert.match(P('pccBoxHtml')({ sent: { owner: 'Limethsith' } }, INFO), /Thank you\. Limethsith has it\.[\s\S]*within one working day/);
});

test('names from the database are escaped', () => {
  const html = P('pccBoxHtml')({ open: true, err: EVIL }, { ...INFO, owner_name: EVIL, notice_email: EVIL });
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /&lt;img/);
});

test('notice: said from what the agreement says, never invented', () => {
  const w = P('pccNoticeWords');
  assert.match(w(INFO), /notice by email, sent to aviancelk@gmail\.com/);
  assert.equal(w({ ...INFO, notice_by_email: false }), '', 'if the agreement allows chat, nothing is said');
  assert.match(w({ notice_by_email: null }), /Clause 7 of your agreement says how to give notice/, 'unknown: point at the clause');
  assert.match(w(null), /Clause 7 of your agreement/);
  assert.doesNotMatch(w(null), /@/, 'no address is made up');
  assert.match(w({ ...INFO, owner_name: '' }), /notice by email/);
});

test('notice words show up only when they are trying to give notice', () => {
  const leaving = P('pccLeaving');
  for (const yes of ['We want to cancel the contract', 'please take this as our notice', 'I want to terminate', 'We are ending our agreement',
    'we want out', 'Stop the campaign please', 'cancelling our subscription']) assert.equal(leaving(yes), true, yes);
  for (const no of ['Can we cancel Tuesday’s call?', 'cancel the meeting', 'I am unhappy with the copy', 'Noticed a typo', 'end of the month']) {
    assert.equal(leaving(no), false, no);
  }
  const hint = P('pccNoticeHintHtml')(INFO);
  assert.match(hint, /^<p class="pc-small pcc-hint">Ending the agreement\? Clause 7\.1 asks for 14 days’ notice by email/);
  assert.match(hint, /data-pc-act="pccOpen"/, 'and offers to talk first');
  assert.equal(P('pccNoticeHintHtml')({ notice_by_email: false }), '');
});

test('a sentence is checked before the database is asked', async () => {
  const c = ctxWith({ ok: true, data: { id: 'r1', owner_name: 'Limethsith' } });
  const short = await P('pccRaise')(c, ' no ');
  assert.equal(short.ok, false); assert.match(short.error, /Say in a sentence/);
  const long = await P('pccRaise')(c, 'x'.repeat(301));
  assert.equal(long.ok, false); assert.match(long.error, /300 characters/);
  assert.equal(c.calls.length, 0, 'neither reached the database');
  const r = await P('pccRaise')(c, '  We have had   no calls\nthis week ');
  assert.equal(r.ok, true);
  assert.deepEqual(c.calls, [{ name: 'portal_care_raise', args: { p_text: 'We have had no calls this week' } }]);
});

test('if the database is not ready, they are sent to Chat, not left stuck', async () => {
  const c = ctxWith({ ok: false, data: null, error: 'x', missing: true });
  const r = await P('pccRaise')(c, 'Nothing is happening');
  assert.equal(r.ok, false);
  assert.match(r.error, /write it in Chat instead/);
  assert.equal((await P('pccRaise')(null, 'Nothing is happening')).ok, false, 'no portal, no throw');
});

test('forgot password: one link, the same answer for every address', async () => {
  const asked = [];
  P('pcUseClient')('anon', { rpc: async (name, args) => { asked.push({ name, args }); return { data: { ok: true, hours: 24 }, error: null }; } });
  const bad = await P('pccForgotAsk')('not an email');
  assert.equal(bad.ok, false); assert.match(bad.error, /email address you sign in with/);
  assert.equal(asked.length, 0);
  const a = await P('pccForgotAsk')(' Mia@Acme.test ');
  assert.equal(a.ok, true);
  assert.deepEqual(asked[0], { name: 'portal_password_reset', args: { p_email: 'mia@acme.test' } });
  assert.match(a.data, /^If mia@acme\.test has a portal login, a link to set a new password is on its way\. It lasts 24 hours\./);
  assert.match(a.data, /spam folder, or reply to any email from us/);
  P('pcUseClient')('anon', { rpc: async () => ({ data: null, error: { code: 'PGRST202', message: 'Could not find the function public.portal_password_reset' } }) });
  const gone = await P('pccForgotAsk')('mia@acme.test');
  assert.equal(gone.ok, false);
  assert.match(gone.error, /Reply to any email from us/);
  assert.doesNotMatch(gone.error, /function|PGRST/);
});

test('the sign-in link opens a small form and escapes what it says', () => {
  const closed = P('pccForgotHtml')({});
  assert.match(closed, /<button type="button" class="pcc-link" id="pccForgot" aria-expanded="false"[^>]*>Forgot your password\?<\/button>/);
  const open = P('pccForgotHtml')({ open: true });
  assert.match(open, /aria-expanded="true"/);
  assert.match(open, /id="pccForgotGo"/);
  assert.match(open, /type="button"/, 'it never submits the sign-in form');
  const said = P('pccForgotHtml')({ open: true, said: EVIL, err: EVIL });
  assert.doesNotMatch(said, /<img/);
  assert.doesNotMatch(said, /pccForgotGo/, 'once sent, the button goes');
});

/* ─────────── the SQL behind it ─────────── */

test('a complaint is a client_requests row of the existing kind, raised only by the client', () => {
  const raise = fn('portal_care_raise');
  assert.match(raise, /insert into public\.client_requests \(client_id, person_id, kind, subject, status\)\s+values \(per\.client_id, per\.id, 'complaint', v_text, 'open'\)/);
  assert.match(raise, /where user_id = auth\.uid\(\)/);
  assert.match(raise, /interval '2 minutes'/, 'a double tap is one complaint');
  assert.match(raise, /v_hour >= 3/, 'a stuck button cannot wake him all night');
  assert.match(raise, /within one working day/);
  assert.match(SQL, /grant\s+execute on function public\.portal_care_raise\(text\) to authenticated;/);
  assert.match(SQL, /revoke execute on function public\.portal_care_raise\(text\) from public, anon;/);
  // the alert that wakes him is the request trigger's, under kind client_unhappy
  assert.match(fn('trg_owner_alert_request'), /says something is not right \(from the portal\)/);
  assert.match(SQL, /\('client_unhappy',\s+'Client may be unhappy',\s+'instant', true,/, 'client_unhappy is a wake kind');
});

test('notice words come from the agreement text, not from a guess', () => {
  const info = fn('portal_care_info');
  assert.match(info, /v_terms ~\* 'notice by email'/);
  assert.match(info, /when v_terms is null then null/);
  assert.match(info, /public\.biz\('email'\)/);
});

test('a leaving client gets two tasks and no email', () => {
  const t = fn('trg_client_leaving');
  assert.match(t, /'Exit conversation with ' \|\| new\.company \|\| ' — what would have made it work\?'/);
  assert.match(t, /v_today \+ 14/);
  assert.match(t, /'Win-back check-in with ' \|\| new\.company \|\| ' \(left: '/);
  assert.match(t, /new\.ended_on \+ interval '6 months'/);
  assert.doesNotMatch(t, /mail_outbox/, 'nothing is emailed to them');
  assert.match(SQL, /after insert or update of ended_on, end_reason on public\.clients/);
});

test('forgot password: anyone may ask, nobody can use it to find our clients', () => {
  const r = fn('portal_password_reset');
  assert.match(SQL, /grant\s+execute on function public\.portal_password_reset\(text\) to anon, authenticated;/);
  assert.match(r, /return v_same;\s*end/, 'one answer at the end, found or not');
  assert.match(r, /join auth\.users u on u\.id = cp\.user_id/, 'matched on the email they sign in with');
  assert.match(r, /interval '10 minutes'/);
  assert.match(r, />= 30 then/);
  assert.match(r, /now\(\) \+ interval '24 hours'/);
  assert.match(fn('portal_reset_mail'), /'portal_invite', p_client/, 'kind portal_invite, so the link is scrubbed once sent');
  assert.match(fn('portal_reset_mail'), /esc_company := replace\(replace\(replace\(v_company, '&', '&amp;'\), '<', '&lt;'\), '>', '&gt;'\)/);
});
