// owner-alerts/rules.mjs — the pure part of the owner's phone alerts (no network, no Deno, no DOM).
// index.ts loads the rows and calls these; tests/owner-alerts.test.mjs tests them with node.
//
// One idea runs through all of it: a phone that buzzes too often gets muted, and a muted phone
// tells the owner nothing. So every rule here trades a ping for a line in the morning digest.
//
//   oaSettings(row)                        -> settings with defaults filled in (minutes since local midnight)
//   oaLocal(nowMs, offsetMin)              -> { minutes, day } in the owner's own clock (Sri Lanka: +330, no DST)
//   oaQuiet(minutes, from, to)             -> true inside quiet hours (a window may run past midnight)
//   oaDigestDue(nowMs, settings, digestRow)-> true when this morning's digest should go now
//   oaPlan({ nowMs, queued, sentLastHour, kinds, settings })
//                                          -> { send:[row], demote:[id], off:[id], hold:[id] }
//   oaMessage(rows)                        -> the text of one phone message for one or more alerts
//   oaDigest(rows, kinds, { day, maxChars })-> the morning digest text
//   oaSentOk(result)                       -> did tell() get a 2xx back

export const OA_SITE = 'https://aviance.store/';

/* Defaults. The live values are in public.owner_alert_settings (one row); these only fill gaps. */
export const OA_DEFAULTS = Object.freeze({
  offset: 330,          // Asia/Colombo is UTC+05:30 all year
  quietFrom: 23 * 60,   // 23:00
  quietTo: 7 * 60,      // 07:00
  digestAt: 7 * 60,     // 07:00: the digest is also where the night's held alerts land
  hourCap: 8,           // phone messages in any rolling hour, wake-up alerts not counted
  bundleMax: 6,         // alerts folded into one message when several are due in the same minute
  maxAttempts: 5,
});

/* A kind nobody configured is treated as a plain instant alert: something unknown is never
   silently dropped, and never allowed to wake him. */
export const OA_KIND_DEFAULT = Object.freeze({
  mode: 'instant', wake: false, hour_cap: null, fresh_minutes: null, label: '',
});

/* '23:00', '23:00:00', 1380 -> minutes since midnight. Anything unreadable -> fallback. */
export function oaMinutes(v, fallback) {
  if (typeof v === 'number' && Number.isFinite(v)) return ((Math.round(v) % 1440) + 1440) % 1440;
  const m = /^(\d{1,2}):(\d{2})/.exec(String(v ?? ''));
  if (!m) return fallback;
  const h = Number(m[1]), mi = Number(m[2]);
  if (h > 23 || mi > 59) return fallback;
  return h * 60 + mi;
}

function oaInt(v, fallback, lo, hi) {
  const n = Number(v);
  if (v === null || v === undefined || v === '' || !Number.isFinite(n)) return fallback;
  return Math.min(hi, Math.max(lo, Math.round(n)));
}

export function oaSettings(row) {
  const r = row || {};
  return {
    offset: oaInt(r.utc_offset_minutes, OA_DEFAULTS.offset, -720, 840),
    quietFrom: oaMinutes(r.quiet_from, OA_DEFAULTS.quietFrom),
    quietTo: oaMinutes(r.quiet_to, OA_DEFAULTS.quietTo),
    digestAt: oaMinutes(r.digest_at, OA_DEFAULTS.digestAt),
    hourCap: oaInt(r.hour_cap, OA_DEFAULTS.hourCap, 1, 60),
    bundleMax: oaInt(r.bundle_max, OA_DEFAULTS.bundleMax, 1, 20),
    maxAttempts: OA_DEFAULTS.maxAttempts,
    pausedUntil: r.paused_until ? Date.parse(r.paused_until) || 0 : 0,
  };
}

/* The owner's wall clock. A fixed offset on purpose: Sri Lanka has no daylight saving, and a
   fixed number is something a test can pin and a person can read in the settings row. */
export function oaLocal(nowMs, offsetMin) {
  const t = new Date(Number(nowMs) + Number(offsetMin) * 60000);
  return {
    minutes: t.getUTCHours() * 60 + t.getUTCMinutes(),
    day: t.toISOString().slice(0, 10),
  };
}

/* Inside [from, to). from == to means no quiet hours at all. */
export function oaQuiet(minutes, from, to) {
  if (from === to) return false;
  if (from < to) return minutes >= from && minutes < to;
  return minutes >= from || minutes < to;          // runs past midnight: 23:00 -> 07:00
}

/* Due once a day: at or after digestAt, outside quiet hours, and only if today's digest has not
   gone (or has failed too often to keep trying). digestRow is today's 'digest' row, or null. */
export function oaDigestDue(nowMs, s, digestRow) {
  const here = oaLocal(nowMs, s.offset);
  if (here.minutes < s.digestAt) return false;
  if (oaQuiet(here.minutes, s.quietFrom, s.quietTo)) return false;
  if (!digestRow) return true;
  if (digestRow.status === 'sent' || digestRow.status === 'sending') return false;
  return Number(digestRow.attempts || 0) < s.maxAttempts;
}

const kindOf = (kinds, k) => ({ ...OA_KIND_DEFAULT, ...((kinds && kinds[k]) || {}) });
const ageMin = (nowMs, row) => (nowMs - Date.parse(row.created_at || 0)) / 60000;

/* Decide, for every queued alert, what happens this minute.
     off     the kind is switched off: closed without a message
     demote  turned into a digest line (stale, or its kind is over its own hourly cap)
     send    goes out now, in ONE message (bundled when there are several)
     hold    stays queued; looked at again next minute (quiet hours, the hourly cap, bundle full)
   queued:        rows with status 'queued', oldest first
   sentLastHour:  rows sent in the last 60 minutes ({ kind, sent_in, wake })
   Rules, in order:
     1. mode 'off' closes it; mode 'digest' waits for the digest (hold).
     2. paused (settings.paused_until in the future): everything but wake-up kinds holds.
     3. stale (older than the kind's fresh_minutes): a visitor from 40 minutes ago is not news.
     4. quiet hours: only wake-up kinds go; the rest wait for the morning digest.
     5. a kind's own hourly cap (site_visit: 4): over it -> digest line.
     6. the hourly cap on messages: over it -> hold (and rule 3 may demote it later).
     7. at most bundleMax alerts in this minute's message. */
export function oaPlan({ nowMs, queued, sentLastHour, kinds, settings }) {
  const s = settings || oaSettings(null);
  const out = { send: [], demote: [], off: [], hold: [] };
  const here = oaLocal(nowMs, s.offset);
  const quiet = oaQuiet(here.minutes, s.quietFrom, s.quietTo);
  const paused = s.pausedUntil && s.pausedUntil > nowMs;
  const recent = Array.isArray(sentLastHour) ? sentLastHour : [];
  const perKind = {};
  for (const r of recent) perKind[r.kind] = (perKind[r.kind] || 0) + 1;
  /* messages, not alerts: a bundle of five is one buzz */
  const messages = new Set(recent.filter((r) => !r.wake).map((r) => r.sent_in || r.id)).size;
  const capFull = messages >= s.hourCap;

  for (const row of (Array.isArray(queued) ? queued : [])) {
    const k = kindOf(kinds, row.kind);
    const mode = row.mode || k.mode;
    if (k.mode === 'off') { out.off.push(row.id); continue; }
    if (mode === 'digest') { out.hold.push(row.id); continue; }
    if (paused && !k.wake) { out.hold.push(row.id); continue; }
    if (k.fresh_minutes != null && ageMin(nowMs, row) > Number(k.fresh_minutes)) { out.demote.push(row.id); continue; }
    if (quiet && !k.wake) { out.hold.push(row.id); continue; }
    if (k.hour_cap != null && (perKind[row.kind] || 0) >= Number(k.hour_cap)) { out.demote.push(row.id); continue; }
    if (capFull && !k.wake) { out.hold.push(row.id); continue; }
    if (out.send.length >= s.bundleMax) { out.hold.push(row.id); continue; }
    out.send.push(row);
    perKind[row.kind] = (perKind[row.kind] || 0) + 1;
  }
  return out;
}

const oneLine = (t) => String(t || '').split('\n')[0].trim();
const times = (r) => (Number(r.hits || 1) > 1 ? ' (x' + Number(r.hits) + ')' : '');

/* One alert: its own text and its link. Several: one line each, and one link to the hub. */
export function oaMessage(rows) {
  const list = (Array.isArray(rows) ? rows : []).filter(Boolean);
  if (!list.length) return '';
  if (list.length === 1) {
    const r = list[0];
    const text = String(r.text || '').trim() + times(r);
    return r.link ? text + '\n' + oaLink(r.link) : text;
  }
  return list.length + ' things just now:\n'
    + list.map((r) => '- ' + oneLine(r.text) + times(r)).join('\n')
    + '\n' + OA_SITE;
}

/* A stored link may be a hub hash (#live) or a whole URL. */
export function oaLink(link) {
  const l = String(link || '').trim();
  if (!l) return '';
  if (/^https?:\/\//i.test(l)) return l;
  if (l.startsWith('#')) return OA_SITE + l;
  return OA_SITE + '#' + l.replace(/^\/+/, '');
}

/* The morning digest: grouped by kind, biggest news first, never longer than a phone shows. */
export const OA_DIGEST_ORDER = [
  'client_unhappy', 'month_at_risk', 'client_no_show', 'discovery_no_show', 'needs_answer',
  'booking_done', 'booking_soon', 'agreement_signed', 'invoice_paid', 'client_request',
  'client_message', 'client_booked_call', 'site_message', 'booking_started', 'email_engaged',
  'site_visit',
];

export function oaDigest(rows, kinds, opts) {
  const o = opts || {};
  const max = o.maxChars || 1400;
  const list = (Array.isArray(rows) ? rows : []).filter((r) => r && r.kind !== 'digest');
  const head = 'Good morning. Aviance, ' + (o.day || 'today') + ':';
  if (!list.length) return head + '\nNothing new since the last digest.\n' + OA_SITE;
  const groups = new Map();
  for (const r of list) {
    if (!groups.has(r.kind)) groups.set(r.kind, []);
    groups.get(r.kind).push(r);
  }
  const rank = (k) => { const i = OA_DIGEST_ORDER.indexOf(k); return i < 0 ? OA_DIGEST_ORDER.length : i; };
  const keys = [...groups.keys()].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  const lines = [head];
  let cut = 0;
  for (const k of keys) {
    const g = groups.get(k);
    const n = g.reduce((s, r) => s + Math.max(1, Number(r.hits || 1)), 0);
    const label = kindOf(kinds, k).label || k.replace(/_/g, ' ');
    const block = ['', label + ': ' + n];
    /* site visits are a number, not a list; everything else names its first few */
    const show = k === 'site_visit' ? [] : g.slice(0, 4);
    for (const r of show) block.push('- ' + oneLine(r.text) + times(r));
    if (show.length && g.length > show.length) block.push('- and ' + (g.length - show.length) + ' more');
    const next = lines.concat(block).join('\n');
    if (next.length > max - 60) { cut += 1; continue; }
    lines.push(...block);
  }
  if (cut) lines.push('', '(' + cut + ' more kind' + (cut === 1 ? '' : 's') + ' of news in the hub)');
  lines.push('', OA_SITE);
  return lines.join('\n');
}

/* tell() answers with words like "telegram: 200" or "callmebot: not configured". */
export function oaSentOk(result) {
  return /^(callmebot|meta|telegram): 2\d\d$/.test(String(result || '').trim());
}

/* Is a provider named and its secrets present? Checked BEFORE anything is claimed, so a
   missing key leaves every alert queued instead of burning its attempts. env: (name) => string */
export function oaProviderReady(env) {
  const how = String(env('ALERT_PROVIDER') || '').toLowerCase();
  if (how === 'callmebot') return !!(env('WHATSAPP_PHONE') && env('CALLMEBOT_KEY'));
  if (how === 'meta') return !!(env('WHATSAPP_TOKEN') && env('WHATSAPP_PHONE_ID') && env('WHATSAPP_TO'));
  if (how === 'telegram') return !!(env('TELEGRAM_TOKEN') && env('TELEGRAM_CHAT_ID'));
  return false;
}
