/* Did they turn up? The badge, the database half, the job and the Google script. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const read = (p) => fs.readFileSync(new URL('../' + p, import.meta.url), 'utf8');
const ctx = {}; vm.createContext(ctx); vm.runInContext(read('attendance.js') + ';this.atChip=atChip;this.atRead=atRead;', ctx);
const text = (h) => h.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

test('joined, with minutes and who was there; the host is not listed as the guest', () => {
  const h = ctx.atChip({status: 'joined', guest_minutes: 34.4, participants: [{name: 'Limethsith', host: true}, {name: 'Dana Ray'}]});
  assert.match(h, /at-ok/);
  assert.equal(text(h), 'Joined the call · 34 min In the Meet: Dana Ray from Google Meet');
});

test('no-show, nobody, still checking, and Google unavailable each say so plainly', () => {
  assert.match(ctx.atChip({status: 'no_show'}), /Didn’t join.*at-bad|at-bad.*Didn’t join/s);
  assert.match(text(ctx.atChip({status: 'nobody'})), /Nobody joined the Meet/);
  assert.match(ctx.atChip({status: 'checking'}), /at-wait/);
  assert.match(text(ctx.atChip({status: 'unavailable', note: 'Google Meet said 403: no access'})), /403/);
});

test('before the call, the invite answer shows; nothing at all draws nothing', () => {
  assert.match(text(ctx.atChip({rsvp: 'yes'})), /Accepted the invite/);
  assert.match(ctx.atChip({rsvp: 'no'}), /at-bad/);
  for (const nothing of [null, undefined, {}, 'x', {status: 'weird'}]) assert.equal(ctx.atChip(nothing), '');
  assert.ok(!/<script/.test(ctx.atChip({status: 'joined', participants: [{name: '<script>x</script>'}]})));
});

test('the badge sits on both calendar panels and on the outcome card', () => {
  assert.match(read('meetings.js'), /atChip\(b\.attendance\)/);
  assert.match(read('meetings.js'), /atChip\(m\.attendance\)/);
  assert.match(read('pipeline.js'), /atChip\(b\.attendance\)/);
  assert.ok(read('index.html').includes('<script src="attendance.js"></script>'));
});

test('the database only advises: attendance is stored and the owner told, no call is marked for them', () => {
  const sql = read('supabase/migrations/20261214_extra_calls_and_attendance.sql');
  const save = sql.slice(sql.indexOf('function public.attendance_save'), sql.indexOf('end $fn$', sql.indexOf('function public.attendance_save')));
  assert.doesNotMatch(save, /set status\s*=/i, 'never changes a booking or meeting status');
  assert.match(save, /notify_owner\('call_joined'/);
  assert.match(save, /notify_owner\('call_no_show'/);
  assert.match(save, /notify_owner\('call_declined'/);
  assert.match(save, /v_tries < 12/, 'keeps asking while Google writes it up, then settles');
  assert.match(sql, /calendar_event_id is not null/, 'only Meets the hub made, so Google will answer');
  assert.match(sql, /revoke execute on function public\.attendance_save\(text, uuid, jsonb\) from public, anon, authenticated/);
  assert.match(sql, /cron\.schedule\('aviance-attendance', '\*\/5 \* \* \* \*'/);
});

test('the job and the Google script: secret checked, read only, host names decide who the guest is', () => {
  const fn = read('supabase/functions/attendance-tick/index.ts');
  assert.match(fn, /x-aviance-secret/);
  assert.match(fn, /ATTENDANCE_SCRIPT_URL/);
  assert.doesNotMatch(fn, /from\("(discovery_bookings|meetings)"\)\.update/, 'writes only through attendance_save');
  const gs = read('google-scripts/attendance/Code.gs');
  assert.match(gs, /p\.secret !== secret/);
  assert.match(gs, /HOST_NAMES/);
  assert.doesNotMatch(gs, /GmailApp|MailApp|\.setTitle|\.deleteEvent|addGuest/, 'it never sends or changes anything');
  const man = JSON.parse(read('google-scripts/attendance/appsscript.json'));
  assert.ok(man.oauthScopes.includes('https://www.googleapis.com/auth/meetings.space.readonly'));
  assert.ok(man.oauthScopes.every((s) => /readonly|external_request/.test(s)), 'read-only scopes');
});

test('extra calls: $350 each, no cap, a draft invoice that never touches the month\'s own invoice', () => {
  const sql = read('supabase/migrations/20261214_extra_calls_and_attendance.sql');
  const b = sql.slice(sql.indexOf('function public.trg_extra_calls_invoice'), sql.indexOf('end $fn$', sql.indexOf('function public.trg_extra_calls_invoice')));
  assert.match(sql, /extra_call_fee integer not null default 350/);
  assert.match(b, /values \(c\.id, null,/, 'month_id is null, so month_fee() and refunds are untouched');
  assert.match(b, /'draft'/);
  assert.match(b, /v_n <= 0 then return new/);
  assert.match(b, /if exists \(select 1 from public\.invoices/, 'once per month');
  assert.match(sql, /There is no cap\./);
  assert.match(read('supabase/migrations/20261213_pilot.sql'), /3\.3 Extra calls: .* each extra booked call is \$350/);
});
