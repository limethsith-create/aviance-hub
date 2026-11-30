// The money gaps, closed (build round, 07-money-audit.md + BUILD.md decisions 1-3).
//
// The rules themselves are SQL (supabase/migrations/20261128_money_gaps.sql) and
// were proven on a local Postgres holding the LIVE function bodies (see
// /home/claude/r8/build/money.md). These tests pin what the browser does with
// them, and read the migration the way tests/server-fixes.test.mjs does:
//   * typed money is read one way: "1.500" is $1,500, "1,499.50" never settles $1,500
//   * Mark paid and Part paid ask once, with the figure, before money or email moves
//   * a Mark paid by mistake is undone through the database, which may refuse in words
//   * a short month is asked about before it locks; "Lock it anyway" names the cost
//   * ending a client respects the engine's holds
//   * the free month: the server's deadline from the kickoff, once, and where it went
//   * month 4 of a 3-month term bills month to month; no Settings option is pointed at
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => readFileSync(join(root, f), 'utf8');
const SQL = read('supabase/migrations/20261128_money_gaps.sql');
const strip = (h) => String(h).replace(/<[^>]+>/g, ' ').replace(/&#39;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ');

/* one shell per test: a fake database that records every rpc, and the browser bits */
function shell(opts) {
  const o = opts || {};
  const rpcs = [], toasts = [], asked = [], prompts = [];
  const answers = o.answers || {};
  const tables = o.tables || {};
  const builder = (name) => {
    const filters = [];
    const settle = async () => {
      let rows = tables[name];
      if (rows === undefined) return { data: null, error: { message: 'no such table: ' + name } };
      filters.forEach(([k, v]) => { rows = rows.filter((r) => String(r[k]) === String(v)); });
      return { data: rows, error: null };
    };
    const api = {
      select: () => api, order: () => api, range: () => api, limit: () => api,
      eq: (k, v) => { filters.push([k, v]); return api; },
      update: () => api, insert: () => api,
      single: async () => { const r = await settle(); return { data: r.data && r.data[0], error: r.error }; },
      maybeSingle: async () => { const r = await settle(); return { data: r.data ? r.data[0] || null : null, error: r.error }; },
      then: (res, rej) => settle().then(res, rej),
    };
    return api;
  };
  const ctx = {
    console, esc: (s) => String(s == null ? '' : s),
    document: { getElementById: () => null, activeElement: null },
    toast: (m) => toasts.push(m),
    confirm: (q) => { asked.push(q); return o.confirm === undefined ? true : o.confirm; },
    prompt: (q) => { prompts.push(q); return o.typed === undefined ? null : o.typed; },
    sb: {
      from: builder,
      async rpc(name, args) {
        rpcs.push({ name, args });
        const a = answers[name];
        if (typeof a === 'function') return a(args);
        if (a) return a;
        return { data: null, error: { message: 'Could not find the function public.' + name } };
      },
    },
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(read('core.js'), ctx, { filename: 'core.js' });
  for (const f of o.files || ['finance.js']) vm.runInContext(read(f), ctx, { filename: f });
  return { ctx, rpcs, toasts, asked, prompts, F: (n) => vm.runInContext(n, ctx) };
}

/* ═══════════ 1. typed money (audit H8, owner rehearsal F-09) ═══════════ */

test('typed money is read one way, and cents never round up into a settlement', () => {
  const { F } = shell();
  const p = F('fnParseDollars');
  for (const t of ['1500', '1,500', '$1,500.00', '1.500', '1 500', 'USD 1,500', '$ 1,500', '1500.00']) {
    assert.deepEqual({ ...p(t) }, { ok: true, amount: 1500, error: '' }, t);
  }
  for (const t of ['1,499.50', '1.499,50', '1499.5', '1499,50']) {
    const r = p(t);
    assert.equal(r.ok, false, t + ' must not be accepted');
    assert.match(r.error, /That has cents \(\$1,499\.50\)\. Invoices are in whole dollars/);
  }
  assert.match(p('abc').error, /Type the dollars that arrived/);
  assert.match(p('').error, /Type the dollars that arrived/);
  assert.match(p('0').error, /more than zero/);
});

test('record_payment is sent the exact whole dollars, never a rounded figure', async () => {
  const s = shell({ answers: { record_payment: (a) => ({ data: { still_due: 1500 - a.p_amount, paid_so_far: a.p_amount }, error: null }) } });
  const r1 = await s.F('fnRecordPayment')('i1', '1.500', 'wise');
  assert.equal(r1.ok, true);
  assert.equal(s.rpcs[0].args.p_amount, 1500, '"1.500" is $1,500, not $2');
  const r2 = await s.F('fnRecordPayment')('i1', 1499.5, 'wise');
  assert.equal(r2.ok, false);
  assert.match(r2.error, /cents/);
  const r3 = await s.F('fnRecordPayment')('i1', '1,499.50', 'wise');
  assert.equal(r3.ok, false);
  assert.equal(s.rpcs.length, 1, 'nothing reached the database for either');
});

test('the SQL rule refuses cents too, and its amount is numeric so nothing rounds on the way in', () => {
  assert.match(SQL, /create or replace function public\.record_payment\(p_invoice uuid, p_amount numeric, p_via text default null\)/);
  assert.match(SQL, /if p_amount <> trunc\(p_amount\) then/);
  assert.match(SQL, /Invoices are in whole dollars\. \$% has cents/);
});

/* ═══════════ 2. Mark paid and Part paid ask once (F-08, brief 3) ═══════════ */

const owedRows = () => ({
  invoices: [
    { id: 'i1', client_id: 'c1', number: 'AV-7', amount: 1500, amount_paid: 0, status: 'sent', sent_at: '2026-11-01', due_on: '2026-11-08', is_first: true },
    { id: 'i2', client_id: 'c1', number: 'AV-8', amount: 1500, amount_paid: 1000, status: 'sent', sent_at: '2026-11-01', due_on: '2026-11-08', is_first: false },
    { id: 'i3', client_id: 'c1', number: 'AV-9', amount: 1500, amount_paid: 1500, status: 'paid', paid_at: new Date(Date.now() - 3600e3).toISOString(), paid_via: 'wise' },
    { id: 'i4', client_id: 'c1', number: 'AV-10', amount: 0, status: 'paid', paid_at: new Date().toISOString(), paid_via: 'free month credit' },
  ],
  v_invoice_work: [{ id: 'i1', company: 'Acme' }, { id: 'i2', company: 'Acme' }],
  clients: [{ id: 'c1', company: 'Acme' }],
  refunds: [], v_month_standing: [],
});

test('Mark paid asks once, says a first invoice sends the welcome email, and Cancel moves nothing', async () => {
  const s = shell({ files: ['finance.js', 'money.js'], tables: owedRows(), confirm: false,
    answers: { mark_paid: { data: { welcome_sent: true }, error: null } } });
  await s.F('moLoad')();
  await s.F('moPaidGo')('i1');
  assert.equal(s.asked.length, 1);
  assert.match(s.asked[0], /^Mark AV-7 \(\$1,500, Acme\) paid\? This sends Acme their welcome email and their way in to the portal\./);
  assert.equal(s.rpcs.filter((r) => r.name === 'mark_paid').length, 0, 'Cancel means nothing happened');
  assert.deepEqual(s.toasts, ['Left alone.']);
});

test('Part paid reads "1.500" as $1,500, says what will still be due, and refuses cents in words', async () => {
  const s = shell({ files: ['finance.js', 'money.js'], tables: owedRows(), typed: '400',
    answers: { record_payment: (a) => ({ data: { paid_so_far: 1000 + a.p_amount, still_due: 500 - a.p_amount }, error: null }) } });
  await s.F('moLoad')();
  await s.F('moPartGo')('i2');
  assert.match(s.prompts[0], /\$500 is still due/);
  assert.match(s.asked[0], /^Record \$400 received against AV-8\? \$100 will still be due\./);
  assert.equal(s.rpcs.find((r) => r.name === 'record_payment').args.p_amount, 400);

  const c = shell({ files: ['finance.js', 'money.js'], tables: owedRows(), typed: '1,499.50' });
  await c.F('moLoad')();
  await c.F('moPartGo')('i1');
  assert.equal(c.rpcs.filter((r) => r.name === 'record_payment').length, 0);
  assert.match(c.toasts[0], /cents/);

  const settle = shell({ files: ['finance.js', 'money.js'], tables: owedRows(), typed: '1.500', confirm: false });
  await settle.F('moLoad')();
  await settle.F('moPartGo')('i1');
  assert.match(settle.asked[0], /^Record \$1,500 received against AV-7\? That settles it, and sends Acme their welcome email\./);
  assert.equal(settle.rpcs.filter((r) => r.name === 'record_payment').length, 0, 'Cancel records nothing');

  const over = shell({ files: ['finance.js', 'money.js'], tables: owedRows(), typed: '600' });
  await over.F('moLoad')();
  await over.F('moPartGo')('i2');
  assert.match(over.toasts[0], /more than is still due \(\$500\)/);
});

test('the Money totals count what is still owed, not the face of a part-paid invoice (H7)', () => {
  const { F } = shell();
  const aged = F('fnAgeInvoices')(owedRows().invoices, '2026-11-30');
  assert.equal(aged.total, 2000, '$1,500 unpaid + $500 left on the part-paid one');
});

test('just-paid invoices offer Undo, the free-month credit does not, and the database answers', async () => {
  const s = shell({ files: ['finance.js', 'money.js'], tables: owedRows(), typed: 'Wrong client — it was Bob.',
    answers: { unmark_paid: { data: { status: 'sent', welcome_stopped: true }, error: null } } });
  await s.F('moLoad')();
  const recent = s.F('mo').owed.recent;
  assert.deepEqual([...recent.map((r) => r.number)], ['AV-9'], 'a $0 free-month invoice settled itself: nothing to undo');
  assert.equal(recent[0].company, 'Acme', 'named from the clients table');
  assert.match(strip(s.F('moOwedHtml')()), /Just marked paid .* Undo paid…/);
  await s.F('moUndoGo')('i3');
  assert.deepEqual({ ...s.rpcs.find((r) => r.name === 'unmark_paid').args }, { p_invoice: 'i3', p_why: 'Wrong client — it was Bob.' });
  assert.match(s.toasts[0], /No longer marked paid\. Their welcome email was stopped before it went\./);

  const refused = shell({ files: ['finance.js', 'money.js'], tables: owedRows(), typed: 'oops',
    answers: { unmark_paid: { data: null, error: { message: 'Their welcome email already went to a@b.co at 07:23 on 30 Nov (UTC), with their way in to the portal. It cannot be undone now.' } } } });
  await refused.F('moLoad')();
  await refused.F('moUndoGo')('i3');
  assert.match(refused.toasts[0], /already went .* It cannot be undone now\./, 'the refusal is shown in its own words');
});

test('unmark_paid refuses whenever something downstream already fired, and the welcome waits 10 minutes for it', () => {
  const body = SQL.slice(SQL.indexOf('create or replace function public.unmark_paid'), SQL.indexOf('-- ── 10.'));
  for (const why of [/Their welcome email already went to/, /already signed in to their portal/, /already live \(day one/,
                     /journey to launch has started/, /was closed on % counting this invoice as paid/, /taking a refund off it/]) {
    assert.match(body, why);
  }
  assert.match(SQL, /now\(\) \+ interval '10 minutes'\);/, 'mark_paid queues the welcome 10 minutes out');
});

/* ═══════════ 3. locking a month asks once (B6) ═══════════ */

test('a short month is asked about before it locks, with the refund; "Lock it anyway" says it overrides; a hit is not asked', async () => {
  const s = shell({ files: ['finance.js', 'digest.js'], confirm: false });
  const q = s.F('dgLockQuestion');
  assert.equal(q(false, 0), '', 'a hit raises nothing, so nothing is asked');
  assert.match(q(false, 3000), /^Lock this month\? It came up short, so a \$3,000 refund is raised now — taken first off anything they still owe us — and it can never be raised a second time/);
  assert.match(q(true, 1500), /^Lock this month anyway, past what it is waiting on\? It came up short, so a \$1,500 refund/);
  assert.match(q(true, null), /If it came up short, its refund is raised now/);
  let closed = 0;
  s.ctx.fnCloseMonth = async () => { closed++; return { ok: true, data: { says: 'x' }, error: '' }; };
  await s.F('dgLockMonth')('m1', true, 3000);
  assert.equal(closed, 0, 'Cancel locks nothing');
  assert.deepEqual(s.toasts, ['Left alone.']);
});

test('Month end lists locked months whose calls changed, with a correction that asks why', async () => {
  const s = shell({ files: ['finance.js', 'digest.js'], typed: 'Client confirmed Ben showed.',
    tables: {
      tasks: [{ id: 't1', department: 'finance', status: 'todo', client_id: 'c1', title: 'Locked month 1 no longer matches its calls',
                detail: 'Its refund of $3,000 was already PAID (wise).' }],
      client_months: [{ id: 'm1', client_id: 'c1', month_no: 1, locked_at: '2026-11-01' }],
      clients: [{ id: 'c1', company: 'Rev & Co' }],
    },
    answers: { relock_month: { data: { month_no: 1, calls_delivered: 2, calls_promised: 2, verdict: 'hit', refund_due: 0 }, error: null } } });
  const rows = await s.F('dgCorrections')();
  assert.equal(rows.length, 1);
  const html = s.F('dgRenderMonthEnd')({ months: [], held: [], corrections: rows });
  assert.match(strip(html), /Locked, but its calls have changed since .*Rev & Co — month 1 .*already PAID/);
  assert.ok(html.includes('dgRelock(&#39;m1&#39;, 1)'));
  await s.F('dgRelock')('m1', 1);
  assert.deepEqual({ ...s.rpcs.find((r) => r.name === 'relock_month').args }, { p_month: 'm1', p_why: 'Client confirmed Ben showed.' });
  assert.match(s.toasts[0], /Month 1 corrected: 2 of 2, a hit\./);
});

/* ═══════════ 4. ending a client respects the holds (B5) ═══════════ */

function endingShell(check) {
  return shell({ files: ['finance.js', 'wrapup.js'],
    tables: {
      clients: [{ id: 'c1', company: 'Harbor', stage: 'at_risk', ended_on: null, monthly_fee: 1500 }],
      client_months: [{ id: 'm1', client_id: 'c1', month_no: 1, starts_on: '2026-10-01', ends_on: '2026-10-31', locked_at: null }],
      refunds: [], invoices: [], client_events: [], outreach_campaigns: [], outreach_accounts: [],
    },
    answers: { month_lock_check: check, recount_month: { data: 0, error: null }, lock_month: { data: { id: 'm1' }, error: null } } });
}

test('ending refuses on a month the engine holds, in its words, and locks nothing', async () => {
  const s = endingShell({ data: { ready: false, why_not: 'Month 1 has 2 calls nobody has marked as held or missed. Locking now would count them as not delivered and refund for them.' }, error: null });
  const r = await s.F('wuEndClient')('c1', { reason: 'Moving in-house', lastDay: '2026-11-30' });
  assert.equal(r.ok, false);
  assert.match(r.error, /^Not ended\. Month 1 has 2 calls nobody has marked as held or missed\..* Sort that out first, then end them\.$/);
  assert.deepEqual(s.rpcs.map((x) => x.name), ['month_lock_check'], 'nothing was recounted or locked');
});

test('ending refuses when the check cannot be made (this is money), and goes ahead when nothing is held', async () => {
  const broken = endingShell({ data: null, error: { message: 'Could not find the function public.month_lock_check' } });
  const r = await broken.F('wuEndClient')('c1', { reason: 'Moving in-house', lastDay: '2026-11-30' });
  assert.equal(r.ok, false);
  assert.match(r.error, /^Not ended\. Month 1 could not be checked before locking it/);
  assert.equal(broken.rpcs.some((x) => x.name === 'lock_month'), false);

  const fine = endingShell({ data: { ready: true, why_not: '' }, error: null });
  await fine.F('wuEndClient')('c1', { reason: 'Moving in-house', lastDay: '2026-11-30' });
  assert.deepEqual(fine.rpcs.map((x) => x.name).slice(0, 3), ['month_lock_check', 'recount_month', 'lock_month']);
});

/* ═══════════ 5. the free month (B1, B2, H6, decision 1) ═══════════ */

test('Done on Live asks once before month one starts (F-15)', async () => {
  const s = shell({ files: ['journey.js'], confirm: false });
  s.F('jy').one.c1 = { client_id: 'c1', company: 'Acme', steps: [] };
  const r = await s.F('jyMark')('c1', 'launch', 'done');
  assert.equal(r.ok, false);
  assert.match(s.asked[0], /^Mark Acme live today\? Month one starts now: the guarantee clock runs from today and cannot be stopped\./);
  assert.equal(s.rpcs.length, 0);
});

test('the free month is the database\'s: kickoff + 14, once, and shown where it went', () => {
  assert.match(SQL, /unique \(client_id, reason\)/, 'one grant per client per reason, whatever the clicks');
  assert.match(SQL, /This client was already given their free month on %\. It has not been given twice\./);
  assert.match(SQL, /coalesce\(mt\.title,''\) ilike 'kickoff%'/, 'the deadline counts from the held kickoff call');
  assert.match(SQL, /\) \+ 14;/);
  assert.match(SQL, /v_credit := least\(greatest\(coalesce\(c\.credit_owed, 0\), 0\), gross\);/, 'the credit comes off the next invoice');
  assert.match(SQL, /'free month credit'/, 'a $0 invoice settles itself');
  assert.match(SQL, /Free month — late launch \(clause 5\.3\)/, 'and the client\'s invoice names the line');
  assert.match(SQL, /It was their free month and they paid \$0 for it/, 'decision 1: a missed free month refunds $0, said plainly');
});

/* ═══════════ 6. the clock keeps running (B3, B4, decision 2) ═══════════ */

test('a 3-month term bills month to month from month 4, and nothing points at a Settings option', () => {
  const { F } = shell();
  assert.deepEqual([1, 2, 3, 4, 5, 6].map((n) => F('fnBillsOnMonth')({ term: '3month' }, n)), [true, false, false, true, true, true]);
  assert.equal(F('fnRenewalDecision')({ term: '3month', company: 'P' }, 4).decide, false);
  for (const f of ['finance.js', 'money.js', 'digest.js', 'settings.js']) {
    assert.ok(!/Decide it once in Settings/.test(read(f)), f);
  }
  assert.match(SQL, /select monthly_fee into v_normal from public\.plan_prices where plan = c\.plan;/, 'month 4 is at the normal monthly price');
  assert.match(SQL, /case when m\.term = '3month' and m\.month_no <= 3 then 1 else m\.month_no end as month_no/, 'month_is_paid agrees');
});

test('the next month opens by itself, a week ahead, for a client with no notice given', () => {
  const fn = SQL.slice(SQL.indexOf('create or replace function public.months_keep_running'), SQL.indexOf('-- ── 16.'));
  assert.match(fn, /where c\.ended_on is null/);
  assert.match(fn, /coalesce\(c\.stage, ''\) not in \('ended', 'paused', 'lost'\)/);
  assert.match(fn, /last\.ends_on <= v_today \+ 7/);
  assert.match(fn, /public\.raise_invoice\(nm\.id, greatest\(nm\.starts_on - v_today, 0\)\)/, 'due the day the month starts: in advance (3.1)');
  assert.match(fn, /pg_try_advisory_xact_lock/);
  assert.match(SQL, /select cron\.schedule\('aviance-months-keep-running', '45 \* \* \* \*'/);
});

/* ═══════════ 7. refunds (decision 3, H4, B8) and the chase (H5) ═══════════ */

test('a netted refund reads as taken off what they owed, with what is left to send', () => {
  const { F } = shell();
  const line = F('fnRefundLine')({ company: 'Net', month_no: 1, amount: 3000, status: 'paid', paid_amount: 1500,
    paid_via: 'netted against unpaid invoices', paid_reference: 'AV-2026-5' });
  assert.equal(line, 'Net — month 1: $1,500 of $3,000 taken off what they owed us (AV-2026-5). $1,500 is still to send them.');
  assert.equal(F('fnRefundStillOwed')({ amount: 3000, status: 'paid', paid_amount: 1500 }), 1500, 'and every reader sees the rest as owed');
  assert.match(SQL, /status in \('sent','overdue'\) and amount_paid < amount/, 'netted against money they were asked for, not drafts');
  assert.match(SQL, /create trigger refunds_settled_close_task/);
  assert.match(SQL, /Its refund of \$%s was already PAID/, 'a reversed verdict says where the money is');
});

test('the overdue chase raises one task per invoice per 3 days, and only for the owner', () => {
  const fn = SQL.slice(SQL.indexOf('create or replace function public.invoices_overdue_sweep'), SQL.indexOf('-- ── 17.'));
  assert.match(fn, /t\.status not in \('done','cancelled'\) or t\.created_at > now\(\) - interval '3 days'/);
  assert.match(fn, /auth\.uid\(\) is not null and not public\.is_admin\(\)/);
});

/* ═══════════ 8. the migration itself (audit H9) ═══════════ */

test('20261128 is one file that can run twice: no string-patching of live functions, guarded DDL', () => {
  assert.ok(!/replace\(src,/.test(SQL), 'no function is rewritten by patching its text');
  assert.ok(!/execute src/.test(SQL), 'nothing depends on what a live body happens to say');
  assert.match(SQL, /add column if not exists amount_paid/);
  assert.match(SQL, /create table if not exists public\.client_credits/);
  assert.match(SQL, /exception when duplicate_object then null; end \$\$;/);
  /* a view column cannot be inserted in the middle (that is what broke the round-1 file on live) */
  const standing = SQL.slice(SQL.indexOf('create or replace view public.v_month_standing'), SQL.indexOf('-- v_months_to_close'));
  assert.match(standing, /as warn_now,\s+m\.refund_due\s+from public\.client_months m/);
  for (const name of ['record_payment', 'unmark_paid', 'grant_free_month', 'month_lock_check', 'relock_month', 'refund_net', 'months_keep_running', 'invoices_overdue_sweep']) {
    assert.match(SQL, new RegExp('create or replace function public\\.' + name + '\\('), name);
  }
});

/* ═══════════ 9. mail that did not go (owner rehearsal F-11) ═══════════ */

test('Settings shows mail that failed, escaped, and says nothing is stuck when nothing is', () => {
  const s = shell({ files: ['settings.js'] });
  s.ctx.esc = (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const html = s.F('stRenderMail')({ failed: 1, problems: [{ kind: 'portal_invite', to_email: 'pat@acme.co<x>', subject: 'Welcome', status: 'failed', error: 'Address not found' }] });
  assert.match(html, /1 failed for good/);
  assert.match(html, /Welcome email/);
  assert.match(html, /pat@acme\.co&lt;x&gt;/);
  assert.match(html, /Address not found/);
  assert.match(s.F('stRenderMail')({ failed: 0, problems: [] }), /Nothing is stuck/);
});
