/* The $500 Pilot: the database half, checked as text (it runs in Supabase). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const sql = fs.readFileSync(new URL('../supabase/migrations/20261213_pilot.sql', import.meta.url), 'utf8');
const body = (name) => sql.slice(sql.indexOf('function public.' + name), sql.indexOf('end $fn$', sql.indexOf('function public.' + name)));

test('the price: $500 once, 2 calls, never recurring, no 3-month price', () => {
  assert.match(sql, /values \('pilot', 'The \$500 Pilot', 2, 500, 0, false, 1, now\(\)\)/);
});

test('every live edit is exact, found once, and stops the whole run otherwise', () => {
  assert.match(sql, /if n <> 1 then\s+raise exception 'Stopped, nothing changed/);
  for (const fn of ['close_won(uuid,text,text)', 'agreement_terms(uuid)', 'mail_pack(uuid,text,text)', 'documents_preview()'])
    assert.ok(sql.includes("pg_temp.patch_fn('public." + fn + "'"), fn);
});

test('the agreement and email promise 2 calls in 30 days or twice the fee back, and the $500 off on upgrade', () => {
  assert.match(sql, /booked calls within 30 days of your launch day, we pay you ' \|\| v_double \|\| ' back: twice what you paid/);
  assert.match(sql, /within 30 days of the pilot ending, the ' \|\| v_fee \|\| ' you paid comes off your first invoice/);
  assert.match(sql, /Nothing renews/);
  assert.match(sql, /c\.monthly_fee \* 2/);
});

test('pilot_upgrade: owner only, paid and launched first, monthly only, credit only inside 30 days', () => {
  const b = body('pilot_upgrade');
  assert.match(b, /is_admin\(\)/);
  assert.match(b, /They have not paid for the pilot yet/);
  assert.match(b, /Their pilot has not launched yet/);
  assert.match(b, /v_term <> 'monthly'/);
  assert.match(b, /v_until := m1\.ends_on \+ 30/);
  assert.match(b, /case when v_today <= v_until then v_paid else 0 end/);
  assert.match(b, /open_next_month\(c\.id\)/);
  assert.match(b, /raise_invoice\(nm\.id/);
  assert.match(b, /pilot_credit = v_credit/);
  assert.doesNotMatch(b, /delete from/i);
});

test('when the 30 days lock: a task and an alert to offer a plan; a sale pings too', () => {
  const b = body('trg_pilot_month_locked');
  assert.match(b, /month_task\(/);
  assert.match(b, /notify_owner\('pilot_ended'/);
  assert.match(sql, /after update of locked_at on public\.client_months/);
  assert.match(sql, /notify_owner\('pilot_won'/);
});
