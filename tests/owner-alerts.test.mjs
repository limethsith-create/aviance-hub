/* The owner's phone: one path, and rules that keep it from being muted.
   The pure rules (supabase/functions/owner-alerts/rules.mjs) are run here with node. The SQL
   (20261210_care.sql) and the edge function are pinned by their text, because neither
   a database nor Deno is reachable from a test. (The SQL was also run, twice, on a local
   Postgres with stand-in tables, and every trigger was fired once; see 10-notify.md.) */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const R = await import(path.join(root, 'supabase/functions/owner-alerts/rules.mjs'));
const SQL = read('supabase/migrations/20261210_care.sql');
const CODE = SQL.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n');
const FN = read('supabase/functions/owner-alerts/index.ts');
const BEACON_OLD_TELL = /async function tell\(text: string\): Promise<string> \{[\s\S]*?\n\}\n/;

/* 2026-11-30 at a given Sri Lanka wall-clock time, as a UTC instant */
const lk = (hh, mm = 0, day = 30) => Date.UTC(2026, 10, day, hh, mm) - 330 * 60000;
const S = R.oaSettings({});                         // 23:00 -> 07:00, digest 07:00, cap 8
const KINDS = {
  site_visit:      { kind: 'site_visit', mode: 'instant', wake: false, hour_cap: 4, fresh_minutes: 10, label: 'Website visitors' },
  booking_started: { kind: 'booking_started', mode: 'instant', wake: false, hour_cap: null, fresh_minutes: 20 },
  booking_done:    { kind: 'booking_done', mode: 'instant', wake: false, label: 'Discovery calls booked' },
  booking_soon:    { kind: 'booking_soon', mode: 'instant', wake: true },
  client_unhappy:  { kind: 'client_unhappy', mode: 'instant', wake: true, label: 'Client may be unhappy' },
  needs_answer:    { kind: 'needs_answer', mode: 'digest', label: 'Waiting on you' },
  client_request:  { kind: 'client_request', mode: 'off' },
};
let seq = 0;
const row = (kind, nowMs, minsAgo = 0, extra = {}) => ({
  id: ++seq, kind, text: kind + ' happened', link: '#live', status: 'queued', hits: 1,
  mode: (KINDS[kind] && KINDS[kind].mode === 'digest') ? 'digest' : 'instant',
  created_at: new Date(nowMs - minsAgo * 60000).toISOString(), ...extra,
});

/* ═══════════════ the clock ═══════════════ */

test('Sri Lanka time is UTC+05:30, and the day turns at local midnight', () => {
  assert.deepEqual(R.oaLocal(Date.UTC(2026, 10, 30, 18, 29), 330), { minutes: 23 * 60 + 59, day: '2026-11-30' });
  assert.deepEqual(R.oaLocal(Date.UTC(2026, 10, 30, 18, 30), 330), { minutes: 0, day: '2026-12-01' });
});

test('quiet hours run past midnight, and from == to means none', () => {
  const q = (h, m = 0) => R.oaQuiet(h * 60 + m, 23 * 60, 7 * 60);
  assert.equal(q(22, 59), false);
  assert.equal(q(23, 0), true);
  assert.equal(q(3), true);
  assert.equal(q(6, 59), true);
  assert.equal(q(7, 0), false);
  assert.equal(R.oaQuiet(600, 9 * 60, 17 * 60), true, 'a daytime window works too');
  assert.equal(R.oaQuiet(600, 420, 420), false);
});

test('settings: times read as the database sends them, nonsense falls back to the default', () => {
  const s = R.oaSettings({ quiet_from: '22:30:00', quiet_to: '06:45', digest_at: '25:00', hour_cap: 0, utc_offset_minutes: null });
  assert.equal(s.quietFrom, 22 * 60 + 30);
  assert.equal(s.quietTo, 6 * 60 + 45);
  assert.equal(s.digestAt, R.OA_DEFAULTS.digestAt, 'an impossible time is not trusted');
  assert.equal(s.hourCap, 1, 'a cap below one is clamped, never zero (zero would mute everything)');
  assert.equal(s.offset, 330);
});

/* ═══════════════ the morning digest ═══════════════ */

test('the digest goes once, at 07:00 Sri Lanka time, and not during quiet hours', () => {
  assert.equal(R.oaDigestDue(lk(6, 59), S, null), false);
  assert.equal(R.oaDigestDue(lk(7, 0), S, null), true);
  assert.equal(R.oaDigestDue(lk(15, 0), S, null), true, 'a missed morning still gets its digest later that day');
  assert.equal(R.oaDigestDue(lk(7, 5), S, { status: 'sent' }), false, 'once a day');
  assert.equal(R.oaDigestDue(lk(7, 5), S, { status: 'sending' }), false, 'not while another run is sending it');
  assert.equal(R.oaDigestDue(lk(7, 5), S, { status: 'failed', attempts: 2 }), true, 'a failed digest is tried again');
  assert.equal(R.oaDigestDue(lk(7, 5), S, { status: 'failed', attempts: 5 }), false, 'but not for ever');
  assert.equal(R.oaDigestDue(lk(23, 30), S, null), false, 'never inside quiet hours');
});

test('the digest groups by kind, worst news first, and counts visitors instead of listing them', () => {
  const now = lk(7);
  const rows = [
    ...Array.from({ length: 9 }, () => row('site_visit', now, 300)),
    row('booking_done', now, 200, { text: 'Discovery call booked: Tom, CEO at Bolt.' }),
    row('client_unhappy', now, 100, { text: 'Acme asked to cancel.' }),
    row('needs_answer', now, 50, { text: '2 client calls still need an answer.', hits: 3 }),
  ];
  const d = R.oaDigest(rows, KINDS, { day: '2026-11-30' });
  assert.match(d, /^Good morning\. Aviance, 2026-11-30:/);
  assert.ok(d.indexOf('Client may be unhappy') < d.indexOf('Waiting on you'));
  assert.ok(d.indexOf('Waiting on you') < d.indexOf('Discovery calls booked'));
  assert.ok(d.indexOf('Discovery calls booked') < d.indexOf('Website visitors'));
  assert.match(d, /Website visitors: 9/);
  assert.equal((d.match(/site_visit happened/g) || []).length, 0, 'visitors are a number, not nine lines');
  assert.match(d, /Waiting on you: 3\n- 2 client calls still need an answer\. \(x3\)/);
  assert.match(d, /https:\/\/aviance\.store\/$/);
});

test('an empty night still sends a short digest, so a silent phone means a broken pipe', () => {
  assert.match(R.oaDigest([], KINDS, { day: 'x' }), /Nothing new since the last digest/);
});

test('the digest never grows past what a phone shows', () => {
  const now = lk(7);
  const rows = [];
  for (let k = 0; k < 40; k++) for (let i = 0; i < 6; i++) rows.push(row('kind_' + k, now, 10, { text: 'x'.repeat(90) }));
  const d = R.oaDigest(rows, {}, { day: 'x', maxChars: 1400 });
  assert.ok(d.length <= 1400, 'length ' + d.length);
  assert.match(d, /more kinds of news in the hub/);
});

/* ═══════════════ what goes now, what waits ═══════════════ */

test('daytime: one alert goes at once, with its link', () => {
  const now = lk(14);
  const q = [row('booking_done', now, 0, { text: 'Discovery call booked: Tom.', link: '#inquiry/abc' })];
  const p = R.oaPlan({ nowMs: now, queued: q, sentLastHour: [], kinds: KINDS, settings: S });
  assert.equal(p.send.length, 1);
  assert.equal(R.oaMessage(p.send), 'Discovery call booked: Tom.\nhttps://aviance.store/#inquiry/abc');
});

test('several due in the same minute are ONE message, not several buzzes', () => {
  const now = lk(14);
  const q = [row('booking_done', now), row('site_visit', now), row('booking_started', now)];
  const p = R.oaPlan({ nowMs: now, queued: q, sentLastHour: [], kinds: KINDS, settings: S });
  assert.equal(p.send.length, 3);
  const m = R.oaMessage(p.send);
  assert.match(m, /^3 things just now:\n- booking_done happened\n- site_visit happened\n- booking_started happened\n/);
});

test('a bundle holds at most bundle_max; the rest go next minute', () => {
  const now = lk(14);
  const q = Array.from({ length: 9 }, () => row('booking_done', now));
  const p = R.oaPlan({ nowMs: now, queued: q, sentLastHour: [], kinds: KINDS, settings: S });
  assert.equal(p.send.length, 6);
  assert.equal(p.hold.length, 3);
});

test('quiet hours: nothing buzzes but a wake-up kind; the rest wait for the digest', () => {
  const now = lk(2, 15);
  const q = [row('booking_done', now), row('client_unhappy', now), row('booking_soon', now), row('site_visit', now)];
  const p = R.oaPlan({ nowMs: now, queued: q, sentLastHour: [], kinds: KINDS, settings: S });
  assert.deepEqual(p.send.map((r) => r.kind).sort(), ['booking_soon', 'client_unhappy']);
  assert.deepEqual(p.hold.length, 2);
});

test('a visitor from 40 minutes ago is not news: it becomes a digest line', () => {
  const now = lk(14);
  const q = [row('site_visit', now, 40), row('site_visit', now, 2)];
  const p = R.oaPlan({ nowMs: now, queued: q, sentLastHour: [], kinds: KINDS, settings: S });
  assert.equal(p.demote.length, 1);
  assert.equal(p.send.length, 1);
});

test('visitors: at most four pings an hour; the fifth is counted in the digest', () => {
  const now = lk(14);
  const sent = [1, 2, 3, 4].map((i) => ({ id: 100 + i, kind: 'site_visit', sent_in: 100 + i }));
  const p = R.oaPlan({ nowMs: now, queued: [row('site_visit', now)], sentLastHour: sent, kinds: KINDS, settings: S });
  assert.equal(p.send.length, 0);
  assert.equal(p.demote.length, 1);
  // and inside one bundle too
  const p2 = R.oaPlan({ nowMs: now, queued: Array.from({ length: 6 }, () => row('site_visit', now)), sentLastHour: [], kinds: KINDS, settings: S });
  assert.equal(p2.send.length, 4);
  assert.equal(p2.demote.length, 2);
});

test('the hourly cap counts messages, not alerts, and never holds back a wake-up kind', () => {
  const now = lk(14);
  const bundle = Array.from({ length: 6 }, (_, i) => ({ id: 200 + i, kind: 'booking_done', sent_in: 200 }));
  let p = R.oaPlan({ nowMs: now, queued: [row('booking_done', now)], sentLastHour: bundle, kinds: KINDS, settings: S });
  assert.equal(p.send.length, 1, 'one bundle of six is one buzz, far under eight');
  const eight = Array.from({ length: 8 }, (_, i) => ({ id: 300 + i, kind: 'booking_done', sent_in: 300 + i }));
  p = R.oaPlan({ nowMs: now, queued: [row('booking_done', now), row('client_unhappy', now)], sentLastHour: eight, kinds: KINDS, settings: S });
  assert.deepEqual(p.send.map((r) => r.kind), ['client_unhappy']);
  assert.equal(p.hold.length, 1);
});

test('digest-only kinds and switched-off kinds never buzz', () => {
  const now = lk(14);
  const q = [row('needs_answer', now), row('client_request', now)];
  const p = R.oaPlan({ nowMs: now, queued: q, sentLastHour: [], kinds: KINDS, settings: S });
  assert.equal(p.send.length, 0);
  assert.equal(p.hold.length, 1);
  assert.equal(p.off.length, 1);
});

test('an unknown kind still arrives (nothing is dropped silently) but cannot wake him', () => {
  const day = R.oaPlan({ nowMs: lk(14), queued: [row('brand_new_kind', lk(14))], sentLastHour: [], kinds: KINDS, settings: S });
  assert.equal(day.send.length, 1);
  const night = R.oaPlan({ nowMs: lk(3), queued: [row('brand_new_kind', lk(3))], sentLastHour: [], kinds: KINDS, settings: S });
  assert.equal(night.send.length, 0);
});

test('paused: only wake-up kinds get through', () => {
  const now = lk(14);
  const s = R.oaSettings({ paused_until: new Date(now + 3600_000).toISOString() });
  const p = R.oaPlan({ nowMs: now, queued: [row('booking_done', now), row('client_unhappy', now)], sentLastHour: [], kinds: KINDS, settings: s });
  assert.deepEqual(p.send.map((r) => r.kind), ['client_unhappy']);
});

test('a repeated moment says how many times', () => {
  assert.equal(R.oaMessage([{ text: 'Mia (Acme) wrote in their channel.', hits: 3, link: '#channels/x' }]),
    'Mia (Acme) wrote in their channel. (x3)\nhttps://aviance.store/#channels/x');
});

test('links: a hub hash, a bare route and a whole URL all become one tappable link', () => {
  assert.equal(R.oaLink('#live'), 'https://aviance.store/#live');
  assert.equal(R.oaLink('money'), 'https://aviance.store/#money');
  assert.equal(R.oaLink('https://aviance.store/'), 'https://aviance.store/');
  assert.equal(R.oaLink(''), '');
});

/* ═══════════════ the provider ═══════════════ */

test('only a 2xx from the provider counts as sent', () => {
  assert.equal(R.oaSentOk('telegram: 200'), true);
  assert.equal(R.oaSentOk('callmebot: 203'), true);
  assert.equal(R.oaSentOk('callmebot: 429'), false);
  assert.equal(R.oaSentOk('meta: not configured'), false);
  assert.equal(R.oaSentOk('no provider set'), false);
  assert.equal(R.oaSentOk('send failed: timeout'), false);
});

test('a provider counts as ready only with every one of its secrets', () => {
  const e = (o) => (k) => o[k] || '';
  assert.equal(R.oaProviderReady(e({})), false);
  assert.equal(R.oaProviderReady(e({ ALERT_PROVIDER: 'telegram', TELEGRAM_TOKEN: 't' })), false);
  assert.equal(R.oaProviderReady(e({ ALERT_PROVIDER: 'Telegram', TELEGRAM_TOKEN: 't', TELEGRAM_CHAT_ID: '1' })), true);
  assert.equal(R.oaProviderReady(e({ ALERT_PROVIDER: 'callmebot', WHATSAPP_PHONE: '+94', CALLMEBOT_KEY: 'k' })), true);
  assert.equal(R.oaProviderReady(e({ ALERT_PROVIDER: 'meta', WHATSAPP_TOKEN: 't', WHATSAPP_PHONE_ID: 'i' })), false);
});

test('owner-alerts holds the one tell(), reads only secrets that already exist, and checks the same names', () => {
  const original = fs.readFileSync(path.join(root, 'supabase/functions/owner-alerts/index.ts'), 'utf8').match(BEACON_OLD_TELL);
  assert.ok(original, 'tell(text) is in owner-alerts');
  const names = new Set([...FN.matchAll(/env\('([A-Z_]+)'\)/g)].map((m) => m[1]));
  const allowed = ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'ALERT_PROVIDER', 'WHATSAPP_PHONE', 'CALLMEBOT_KEY',
    'WHATSAPP_TOKEN', 'WHATSAPP_PHONE_ID', 'WHATSAPP_TO', 'TELEGRAM_TOKEN', 'TELEGRAM_CHAT_ID'];
  for (const n of names) assert.ok(allowed.includes(n), 'a secret nobody has set up: ' + n);
  const rules = read('supabase/functions/owner-alerts/rules.mjs');
  for (const n of ['ALERT_PROVIDER', 'WHATSAPP_PHONE', 'CALLMEBOT_KEY', 'WHATSAPP_TOKEN', 'WHATSAPP_PHONE_ID', 'WHATSAPP_TO', 'TELEGRAM_TOKEN', 'TELEGRAM_CHAT_ID']) {
    assert.ok(rules.includes("'" + n + "'"), 'oaProviderReady checks ' + n + ', the same name tell() reads');
  }
});

test('the function refuses a caller without the webhook secret, and claims before it sends', () => {
  assert.match(FN, /if \(!\(await secretOk\(req\.headers\.get\('x-aviance-secret'\)\)\)\) return json\(401/);
  assert.match(FN, /\.in\('id', ids\)\.eq\('status', 'queued'\)/, 'only rows this run flipped are sent');
  assert.ok(FN.indexOf('oaProviderReady(env)') < FN.indexOf('await runDigest('), 'nothing is claimed without a provider');
});

/* ═══════════════ the migration ═══════════════ */

test('the migration can be pasted twice', () => {
  assert.equal(/create table\s+(?!if not exists)/.test(CODE), false);
  assert.equal(/\bcreate (function|view)\b/.test(CODE), false);
  assert.equal(/create (unique )?index\s+(?!if not exists)/.test(CODE), false);
  for (const m of CODE.matchAll(/create trigger\s+(\w+)[\s\S]*?on\s+(public\.\w+)/g)) {
    const at = CODE.indexOf('drop trigger if exists ' + m[1] + ' on ' + m[2]);
    assert.ok(at >= 0 && at < m.index, 'trigger ' + m[1] + ' is not dropped first');
  }
  for (const m of CODE.matchAll(/create policy\s+(\w+)\s+on\s+(public\.\w+)/g)) {
    const at = CODE.indexOf('drop policy if exists ' + m[1] + ' on ' + m[2]);
    assert.ok(at >= 0 && at < m.index, 'policy ' + m[1] + ' is not dropped first');
  }
  assert.match(CODE, /on conflict \(kind\) do nothing/, 'a second run never undoes the owner\'s switches');
});

test('notify_owner never raises, and nobody outside the server can call it', () => {
  const fn = CODE.slice(CODE.indexOf('create or replace function public.notify_owner'), CODE.indexOf('comment on function public.notify_owner'));
  assert.match(fn, /exception when others then\s+raise warning/);
  assert.match(fn, /on conflict \(dedupe_key\) do update/);
  assert.match(CODE, /revoke execute on function public\.notify_owner\(text, text, text, text, boolean\) from public, anon, authenticated/);
  assert.match(CODE, /grant\s+execute on function public\.notify_owner\(text, text, text, text, boolean\) to service_role/);
});

test('every moment the database can see has a trigger that queues it', () => {
  const want = {
    discovery_bookings: ['booking_done', 'booking_soon', 'discovery_no_show'],
    qualified_calls: ['client_no_show', 'client_unhappy'],
    channel_messages: ['client_message', 'client_unhappy'],
    client_requests: ['client_unhappy', 'client_request'],
    invoices: ['invoice_paid'],
    client_events: ['agreement_signed', 'client_booked_call'],
  };
  for (const [table, kinds] of Object.entries(want)) {
    assert.match(CODE, new RegExp('create trigger \\w+\\s+after [^;]*on public\\.' + table + '\\b'), 'no trigger on ' + table);
    for (const k of kinds) assert.match(CODE, new RegExp("notify_owner\\('" + k + "'|'" + k + "'"), k + ' is never queued');
  }
  assert.match(CODE, /notify_owner\('month_at_risk'/);
  assert.match(CODE, /from public\.v_month_standing s\s+where s\.warn_now/, 'month risk uses the hub\'s own rule');
});

test('a client\'s words never leave the database', () => {
  const fn = CODE.slice(CODE.indexOf('function public.trg_owner_alert_message'), CODE.indexOf('drop trigger if exists channel_messages_owner_alert'));
  assert.equal(/\|\|\s*new\.body|new\.body\s*\|\|/.test(fn), false, 'the message body is not put in the alert');
  const req = CODE.slice(CODE.indexOf('function public.trg_owner_alert_request'), CODE.indexOf('drop trigger if exists client_requests_owner_alert'));
  assert.equal(/new\.(subject|body)/.test(req), false, 'nor a request\'s subject or body');
});

test('every trigger function is out of reach of the API', () => {
  for (const f of ['booking', 'call', 'message', 'request', 'invoice', 'event']) {
    assert.match(CODE, new RegExp('revoke execute on function public\\.trg_owner_alert_' + f + '\\(\\)\\s+from public, anon, authenticated'));
  }
});

test('the schedule: every minute, the webhook secret only, nothing when the secret is missing', () => {
  assert.match(CODE, /cron\.schedule\('aviance-owner-alerts', '\* \* \* \* \*'/);
  assert.match(CODE, /functions\/v1\/owner-alerts/);
  assert.match(CODE, /'x-aviance-secret', public\.aviance_webhook_secret\(\)/);
  assert.match(CODE, /where public\.aviance_webhook_secret\(\) is not null/);
  assert.equal(/Bearer/.test(CODE), false, 'no gateway key is written into, or read by, this file');
  assert.match(CODE, /cron\.schedule\('aviance-owner-scan', '45 \* \* \* \*'/);
});

test('site-beacon queues through the one path, one alert per session per kind', () => {
  const b = read('supabase/functions/site-beacon/index.ts');
  assert.match(b, /tell\('site_visit',[\s\S]*?'visit:' \+ key\)/);
  assert.match(b, /tell\('booking_started',[\s\S]*?'booking:' \+ key\)/);
  assert.match(b, /tell\('site_message',[\s\S]*?'site_' \+ event \+ ':' \+ key\)/);
  assert.match(b, /\['message', 'optin'\]\.includes\(String\(body\.event\)\)/, 'only two fixed events, no free text from the internet');
  assert.match(b, /'x-aviance-secret': secret/, 'the poke carries the secret owner-alerts asks for');
});

test('the hourly scan never inflates a count: one month short is one alert, not "(x7)"', () => {
  const scan = CODE.slice(CODE.indexOf('function public.owner_alerts_scan'), CODE.indexOf('revoke execute on function public.owner_alerts_scan'));
  const calls = [...scan.matchAll(/perform public\.notify_owner\(([\s\S]*?)\);/g)];
  assert.equal(calls.length, 3);
  for (const c of calls) assert.match(c[1], /,\s*false$/, 'scan call without p_count = false');
});

test('no alert trigger can block the write that fired it, even with a wrong column', () => {
  for (const f of ['booking', 'call', 'message', 'request', 'invoice', 'event']) {
    const a = CODE.indexOf('create or replace function public.trg_owner_alert_' + f + '()');
    const body = CODE.slice(a, CODE.indexOf('end $fn$;', a));
    assert.match(body, /exception when others then\s+raise warning[^;]*;\s+return null;\s*$/, f + ' has no catch-all');
  }
});
