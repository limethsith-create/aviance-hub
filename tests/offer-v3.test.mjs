/* Offer v3: Launch Month, Core, Growth, Enterprise.
   The plan KEYS stay pilot / starter / growth / scale (the database CHECKs allow only those);
   everything a person reads uses the new names and the new money rules.
   The database half (20261215_offer_v3.sql) is checked as text, as pilot.test.mjs does: it
   runs in Supabase. The browser half is run. No network, and nothing here reads the clock
   except through a date it is handed. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const SQL = read('supabase/migrations/20261215_offer_v3.sql');
const ONCE = read('supabase/run-this-once-v3.sql');
/* comments dropped, so nothing is "proved" by a comment */
const code = (s) => s.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n');
const C = code(SQL);
const fnBody = (name) => {
  const at = C.indexOf('create or replace function public.' + name + '(');
  assert.ok(at >= 0, name + ' is not defined here');
  return C.slice(at, C.indexOf('end $fn$', at));
};
/* every patch_fn call: [function, old, new] */
const PATCHES = [...SQL.matchAll(/select pg_temp\.patch_fn\('public\.([^']+)',\s*\$o\$([\s\S]*?)\$o\$,\s*\$n\$([\s\S]*?)\$n\$\);/g)]
  .map((m) => ({ fn: m[1], old: m[2], neu: m[3] }));
const patched = (fn, needle) => PATCHES.filter((p) => p.fn === fn && p.neu.includes(needle));

/* ───────────── the prices ───────────── */

test('the prices: Launch Month $1,000 once with no call target, Core, Growth and Enterprise with 10% off on 3 months', () => {
  const rows = {};
  for (const m of C.matchAll(/\('(pilot|starter|growth|scale)',\s*'([^']+)',\s*(\d+),\s*(\d+),\s*(\d+),\s*(true|false),\s*(\d+),\s*now\(\)\)/g)) {
    rows[m[1]] = { label: m[2], calls: +m[3], monthly: +m[4], three: +m[5], recurring: m[6] === 'true', extra: +m[7] };
  }
  assert.deepEqual(rows, {
    pilot:   { label: 'Launch Month', calls: 0,  monthly: 1000,  three: 0,    recurring: false, extra: 0 },
    starter: { label: 'Core',         calls: 10, monthly: 3500,  three: 3150, recurring: true,  extra: 400 },
    growth:  { label: 'Growth',       calls: 20, monthly: 6000,  three: 5400, recurring: true,  extra: 350 },
    scale:   { label: 'Enterprise',   calls: 40, monthly: 11000, three: 9900, recurring: true,  extra: 325 },
  });
  for (const k of ['starter', 'growth', 'scale']) {
    assert.equal(rows[k].three, Math.round(rows[k].monthly * 0.9), k + ': the 3-month price is 10% off');
  }
  assert.match(C, /on conflict \(plan\) do update/);
  assert.match(C, /extra_call_fee = excluded\.extra_call_fee/, 'the extra-call price is set per plan');
  assert.doesNotMatch(C, /portal_seats\s*=/, 'the seat numbers are left as they are');
  /* the keys and the constraints are never touched */
  assert.doesNotMatch(C, /alter table public\.plan_prices|drop constraint|rename/i);
});

test('the extra-call price per plan reaches the agreement, and a Launch Month is never billed for calls', () => {
  /* clause 3.3 reads extra_call_fee_for(client) — the plan's own price, set above */
  const t = patched('trg_extra_calls_invoice()', 'month_is_launch(new.id)');
  assert.equal(t.length, 1, 'the extra-calls invoice skips a Launch Month');
  assert.match(t[0].neu, /if public\.month_is_launch\(new\.id\) then return new; end if;/);
  const ag = patched('agreement_terms(uuid)', '3.3 There is no charge for calls we book in the Launch Month');
  assert.equal(ag.length, 1);
});

/* ───────────── the guarantee ───────────── */

test('a Launch Month has no call target: it closes as hit, nothing is refunded for calls', () => {
  assert.match(C, /create or replace function public\.month_is_launch\(p_month uuid\)/);
  assert.match(C, /c\.plan = 'pilot' or cm\.month_no < coalesce\(c\.first_paid_month, 1\)/);
  assert.equal(patched('lock_month(uuid)', 'or public.month_is_launch(p_month)').length, 1);
  assert.equal(patched('relock_month(uuid,text)', 'or public.month_is_launch(m.id)').length, 1);
  assert.equal(patched('month_lock_check(uuid)', 'or public.month_is_launch(m.id) then 0').length, 1);
});

test('the double refund is on the FIRST PAID month (month 2 after a Launch Month), everything after is 1x', () => {
  assert.match(C, /alter table public\.clients add column if not exists first_paid_month integer not null default 1;/);
  const lock = patched('lock_month(uuid)', 'first_paid_month');
  assert.equal(lock.length, 1);
  assert.match(lock[0].neu, /if m\.month_no = public\.first_paid_month\(m\.client_id\) then mult := 2\.0; why := 'missed_month_one';/);
  assert.equal(patched('relock_month(uuid,text)', "when m.month_no = public.first_paid_month(m.client_id) then 2.0 else 1.0").length, 1);
  assert.equal(patched('relock_month(uuid,text)', "when m.month_no = public.first_paid_month(m.client_id) then 'missed_month_one'").length, 1);
  assert.equal(patched('month_end_close()', "because it is their first paid month").length, 1);
  /* pilot_upgrade marks month 2 as the first paid one */
  assert.match(fnBody('pilot_upgrade'), /first_paid_month = 2,/);
  /* the screens add up the same way */
  assert.match(C, /patch_view\('public\.v_month_standing'[\s\S]*?WHEN \(m\.month_no = first_paid_month\(m\.client_id\)\) THEN \(month_fee\(m\.id\) \* 2\)/);
  assert.match(C, /patch_view\('public\.v_months_to_close'[\s\S]*?THEN 2\.0[\s\S]*?THEN \(month_fee\(m\.id\) \* 2\)/);
});

test('the refund basis is the full PLAN PRICE: the Launch Month credit lowers the invoice, never the guarantee', () => {
  const fee = patched('month_fee(uuid)', 'pilot_credit');
  assert.equal(fee.length, 1);
  assert.match(fee[0].neu, /select i\.amount \+ coalesce\(i\.pilot_credit, 0\) as amount,/);
  /* the free-month credit (late launch on a plan) is a different column and still counts as $0 paid */
  assert.doesNotMatch(fee[0].neu, /credit_applied/);
  /* and the client is told the same */
  const ag = patched('agreement_terms(uuid)', '5.1 Your first paid month');
  assert.equal(ag.length, 1);
  assert.match(ag[0].neu, /twice that month''s plan price: ' \|\| v_double \|\| ' back\. It is the full plan price, even if a Launch Month credit lowered that invoice\./);
  assert.equal(patched('mail_pack(uuid,text,text)', 'color:#0A0A0C">Miss your number in your first paid month and we refund <b>twice</b> that month&rsquo;s plan price').length, 1);
});

/* ───────────── the $1,000 credit, on ANY plan ───────────── */

test('pilot_upgrade: monthly or 3-month, the credit inside 30 days of the Launch Month ending, the 3-month invoice up front', () => {
  const b = fnBody('pilot_upgrade');
  assert.match(b, /if v_term not in \('monthly', '3month'\) then/);
  assert.doesNotMatch(b, /v_term <> 'monthly'/, 'a 3-month term is no longer refused');
  assert.match(b, /v_fee := case when v_term = '3month' then pp\.three_month_fee else pp\.monthly_fee end;/);
  assert.match(b, /set plan = pp\.plan, term = v_term, calls_promised = pp\.calls_promised, monthly_fee = v_fee,/);
  assert.match(b, /v_until := m1\.ends_on \+ 30;/, 'the window: 30 days after the Launch Month ends');
  assert.match(b, /pilot_credit = case when v_today <= v_until then v_paid else 0 end/);
  assert.match(b, /v_credit := least\(c\.pilot_credit, inv\.amount\);/, 'never more than the invoice');
  assert.match(b, /pilot_credit = v_credit/, 'the credit is recorded on the invoice, so month_fee can add it back');
  /* the credit is applied whatever the term: no term test anywhere near it */
  const credit = b.slice(b.indexOf('if c.pilot_credit > 0 then'), b.indexOf('insert into public.client_agreements'));
  assert.doesNotMatch(credit, /3month|monthly/);
  /* a 3-month term starting in month 2 covers months 2-4 */
  const ri = patched('raise_invoice(uuid,integer)', 'first_paid_month');
  assert.equal(ri.length, 1);
  assert.match(ri[0].neu, /if m\.month_no <= coalesce\(c\.first_paid_month, 1\) \+ 2 then\s+if m\.month_no <> coalesce\(c\.first_paid_month, 1\) then return null;/);
  assert.equal(patched('month_fee(uuid)', 'between m.f and m.f + 2 then m.f').length, 1);
  assert.equal(patched('month_is_paid(uuid)', 'between m.f and m.f + 2 then m.f').length, 1);
  assert.equal(patched('unmark_paid(uuid,text)', 'first_paid_month').length, 1);
  assert.match(b, /revoke execute on function public\.pilot_upgrade|is_admin\(\)/);
});

test('live by day 14 of the Launch Month or double back: launch_late_refund', () => {
  const b = fnBody('launch_late_refund');
  assert.match(b, /if not public\.is_admin\(\)/);
  assert.match(b, /v_deadline := public\.free_month_deadline\(c\.id\);/, 'day 14 is the kickoff call + 14 days');
  assert.match(b, /if c\.day1_on is not null and c\.day1_on <= v_deadline then/, 'on time owes nothing');
  assert.match(b, /if c\.day1_on is null and v_today <= v_deadline then/, 'not late yet owes nothing');
  assert.match(b, /v_fee \* 2, 2\.0, 'pilot_not_delivered', 'owed'/, 'twice what they paid, with the reason the CHECK already allows');
  assert.match(b, /reason = 'pilot_not_delivered' and status <> 'waived'/, 'once per client');
  assert.doesNotMatch(b, /delete from/i);
  /* a Launch Month has no free month instead */
  assert.equal(patched('grant_free_month(uuid,text)', 'A Launch Month has no free month').length, 1);
});

/* ───────────── what a person reads ───────────── */

test('every text the database sends names the new offer, and none of the old one is left in a replacement', () => {
  const OLD = /\bPilot\b|\bStarter\b|\bScale\b|\$500\b|5, 10 or 15|in month one|month one and/;
  for (const p of PATCHES) assert.doesNotMatch(p.neu, OLD, p.fn + ' still says the old offer: ' + p.neu.slice(0, 80));
  assert.equal(patched('close_won(uuid,text,text)', 'Launch Month, Core, Growth or Enterprise').length, 2);
  assert.equal(patched('change_plan(uuid,text,text)', 'Launch Month, Core, Growth or Enterprise').length, 1);
  assert.equal(patched('agreement_terms(uuid)', 'from public.plan_prices pp where pp.plan = c.plan').length, 1, 'the agreement names the plan by its label');
  assert.equal(patched('mail_pack(uuid,text,text)', 'from public.plan_prices pp where pp.plan = c.plan').length, 1, 'and so does the email');
  assert.equal(patched('documents_preview()', 'from public.plan_prices pp where pp.plan = v_base').length, 1);
  assert.equal(patched('doc_get_core(text)', 'Launch Month credit').length, 1, 'the credit is named on the invoice');
  assert.equal(patched('agreement_terms(uuid)', 'commits both of us for 3 months').length, 1, '3-month plans commit for 3 months');
  assert.equal(patched('mail_pack(uuid,text,text)', "14 days'' notice to end").length, 1, 'monthly plans end on 14 days notice');
  assert.equal(patched('testing_day(uuid,integer,integer,text,text)', 'reply rate').length, 1);
  assert.doesNotMatch(patched('testing_day(uuid,integer,integer,text,text)', 'reply rate')[0].neu, /' sent, '/, 'the chat update leaves the send volume out');
});

test('every live edit is exact, found once, and stops the whole run otherwise; safe to run twice', () => {
  assert.match(SQL, /if position\(p_new in src\) > 0 then return; end if;\s+-- already done/);
  assert.match(SQL, /if n <> 1 then\s+raise exception 'Stopped, nothing changed/);
  assert.ok(PATCHES.length >= 50, 'the patches were found: ' + PATCHES.length);
  for (const p of PATCHES) assert.notEqual(p.old, p.neu, p.fn);
  /* nothing in it touches the mail machinery */
  assert.doesNotMatch(C, /mail[-_]tick|email-distributor|net\.http_post|cron\./);
  assert.doesNotMatch(C, /delete from|drop table|truncate/i);
});

test('run-this-once-v3.sql is the migration, in one transaction, ending with the proof rows', () => {
  assert.match(ONCE, /^[\s\S]*?\nbegin;\n/);
  const body = ONCE.slice(ONCE.indexOf('\nbegin;\n') + 8, ONCE.lastIndexOf('\ncommit;'));
  assert.ok(body.includes(SQL.slice(SQL.indexOf('create or replace function pg_temp.patch_fn'), SQL.indexOf('-- ── proof')).trim()), 'the same SQL as the migration');
  const tail = ONCE.slice(ONCE.lastIndexOf('\ncommit;'));
  assert.match(tail, /select[\s\S]*from public\.plan_prices/);
  assert.match(tail, /first_paid_month/);
});

/* ───────────── the browser ───────────── */

function load(files, extra) {
  const ctx = vm.createContext(Object.assign({ console, window: {}, document: { getElementById: () => null } }, extra || {}));
  for (const f of files) vm.runInContext(read(f), ctx, { filename: f });
  return (n) => vm.runInContext(n, ctx);
}

test('the plan names: Launch Month, Core, Growth, Enterprise, everywhere a plan becomes a word', () => {
  const F = load(['core.js', 'finance.js']);
  assert.deepEqual(['pilot', 'starter', 'growth', 'scale'].map(F('fnPlanWord')), ['Launch Month', 'Core', 'Growth', 'Enterprise']);
  assert.equal(F('fnPlanOnce')('pilot'), true);
  assert.equal(F('fnPlanRetired')('pilot'), false);
  const M = load(['core.js', 'finance.js', 'meetings.js']);
  assert.deepEqual(['pilot', 'starter', 'growth', 'scale'].map(M('mtPlanWord')), ['Launch Month', 'Core', 'Growth', 'Enterprise']);
  /* no screen the client or the owner reads still says the old names */
  for (const f of ['p.js', 'portal-client.js', 'portal-tracker.js', 'portal-steps.js', 'finance.js', 'clientbook.js', 'pipeline.js', 'meetings.js', 'live.js', 'documents.js']) {
    const src = read(f).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    const strings = [...src.matchAll(/'(?:[^'\\\n]|\\.)*'|`[^`]*`/g)].map((m) => m[0]).join('\n');
    const allowed = f === 'documents.js' ? /Emails — (Pilot|Starter|Scale)/g : /$^/g;   /* the old group names, still sorted */
    assert.doesNotMatch(strings.replace(allowed, ''), /\b(Pilot|Starter|Scale)\b|\$500\b|5, 10 or 15 (a month|calls|qualified)|in month one/, f + ' still shows the old offer');
  }
});

test('the prospect page prices the new offer, Enterprise "from", and the Launch Month as the way in', () => {
  const src = read('p.js');
  assert.match(src, /\['Core', 10, 3500, 3150, ''\], \['Growth', 20, 6000, 5400, ''\], \['Enterprise', 40, 11000, 9900, 'from '\]/);
  assert.match(src, /const PP_LAUNCH = \{ fee: 1000, back: 2000 \};/);
  assert.match(src, /10, 20 or 40 a month/);
  assert.match(src, /first paid month and we pay you back <strong>double<\/strong> that month's plan price/);
});

test('the portal: a Launch Month client sees calls as a bonus and the day-14 promise, not a target they are behind on', () => {
  const ctxExtra = { PC: { mounts: [], actions: {}, cards: {} } };
  const P = load(['core.js', 'portal-tracker.js'], ctxExtra);
  const now = P('new Date(2026, 11, 20, 12)');   /* a Date of the file's own realm */
  const m = { client_id: 'c1', month_no: 1, starts_on: '2026-12-10', ends_on: '2027-01-08', calls_promised: 0, calls_delivered: 3,
    plan: 'pilot', plan_label: 'Launch Month', locked_at: null, refund_due: 0 };
  const n = P('pctMonthNorm')(m, null, now);
  assert.equal(n.launchMonth, true);
  const h = P('pctStandingHtml')(n, { now });
  const t = h.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
  assert.match(t, /Launch Month/);
  assert.match(t, /3 calls booked, all a bonus/);
  assert.match(t, /19 days left/);
  assert.match(t, /live by day 14, or we pay you back twice what you paid/);
  assert.doesNotMatch(t, /behind|Refund due|of 0/i);
  /* a plan's month is unchanged, and its words are the new guarantee */
  const plan = P('pctMonthNorm')(Object.assign({}, m, { plan: 'growth', calls_promised: 20 }), null, now);
  assert.equal(plan.launchMonth, false);
  assert.match(P('PCT_GUARANTEE'), /first paid month and we refund twice that month’s plan price/);
});

test('the daily testing card shows replies, rate and the leading angle, never how many were sent', () => {
  const PC = { mounts: [], actions: {}, cards: {} };
  const P = load(['core.js', 'portal-client.js', 'portal-steps.js'], { PC, window: { PC } });
  const html = P('pstUpdateHtml')({ meta: { sent: 2400, replies: 31, leading: 'after-hours', day: 4 } });
  assert.doesNotMatch(html, /2,400|2400|Sent/);
  assert.match(html, /<strong>31<\/strong>/);
  assert.match(html, /1\.3%/);
  assert.match(html, /after-hours/);
});
