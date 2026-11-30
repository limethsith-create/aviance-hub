/* calendar-feed — the Aviance calendar, as a feed a phone or a laptop can
 * subscribe to.
 *
 *   https://<project>.functions.supabase.co/calendar-feed?t=<token>
 *
 * The token is made by the database, not by anybody here, and it is the whole
 * secret: anyone holding it can read the feed, so it is treated like a
 * password and never logged. Replacing it from the Calendar screen revokes
 * the old one at once.
 *
 * Read-only. Nothing a calendar app does can change anything.
 *
 * It serves plain iCalendar, which is the one format every calendar on every
 * device already understands, so there is nothing to install and nothing to
 * keep signed in. Both devices subscribe to the same address, which is why
 * they agree with each other without talking to each other.
 */
import { createClient } from 'jsr:@supabase/supabase-js@2';

const env = (k: string) => Deno.env.get(k) || '';
const sb = createClient(env('SUPABASE_URL'), env('SUPABASE_SERVICE_ROLE_KEY'), {
  auth: { persistSession: false },
});

/* A calendar line may not exceed 75 octets; longer ones continue on the next
 * line beginning with a single space. Folding by characters would break a
 * multi-byte one in half, so this counts bytes. */
function fold(line: string): string {
  const bytes = new TextEncoder().encode(line);
  if (bytes.length <= 73) return line;
  const out: string[] = [];
  let cur = '';
  let used = 0;
  for (const ch of line) {                    /* by code point, not by UTF-16 unit */
    const n = new TextEncoder().encode(ch).length;
    if (used + n > 73) { out.push(cur); cur = ' '; used = 1; }
    cur += ch; used += n;
  }
  out.push(cur);
  return out.join('\r\n');
}

/* Commas, semicolons, backslashes and newlines all mean something in a
 * calendar value, so they are escaped rather than passed through. */
function esc(s: unknown): string {
  return String(s ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r?\n/g, '\\n');
}

const utc = (iso: string) =>
  new Date(iso).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');

const day = (iso: string) => new Date(iso).toISOString().slice(0, 10).replace(/-/g, '');

/* What each kind of entry looks like in a calendar app. Calls get a ten
 * minute alarm because they are the only ones you have to be somewhere for;
 * a month ending or an invoice falling due is something to have read by
 * breakfast, not something to be interrupted about. */
const MARK: Record<string, string> = {
  call: '', block: '', month: '[Month ends] ', invoice: '[Invoice] ', task: '[To do] ',
  client_call: '[Client] ',
};

Deno.serve(async (req) => {
  const url = new URL(req.url);
  const token = (url.searchParams.get('t') || '').trim();

  if (!/^[a-f0-9]{32,96}$/.test(token)) {
    return new Response('Not found.', { status: 404 });
  }

  const { data: feed } = await sb.from('calendar_feeds')
    .select('id, revoked_at').eq('token', token).maybeSingle();

  if (!feed || feed.revoked_at) {
    /* The same answer either way: a wrong token and a revoked one should not
       be distinguishable from outside. */
    return new Response('Not found.', { status: 404 });
  }

  const { data: rows, error } = await sb.from('v_calendar_feed')
    .select('*').order('starts_at', { ascending: true }).limit(2000);

  if (error) {
    return new Response('The calendar could not be read just now.', { status: 503 });
  }

  /* Note that it was read, so the Calendar screen can say when a device last
     collected it. Never the token, and never who. A failure here must not
     stop the calendar being served. */
  sb.from('calendar_feeds')
    .update({ last_read_at: new Date().toISOString() })
    .eq('id', feed.id)
    .then(() => {}, () => {});

  const now = utc(new Date().toISOString());
  const lines: string[] = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Aviance//Aviance OS//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'X-WR-CALNAME:Aviance',
    'NAME:Aviance',
    'X-WR-CALDESC:Calls\\, month deadlines\\, invoices and to-dos from Aviance OS.',
    /* Ask the subscriber to come back every fifteen minutes. Apple honours
       this; Google treats it as a hint and usually comes less often. */
    'REFRESH-INTERVAL;VALUE=DURATION:PT15M',
    'X-PUBLISHED-TTL:PT15M',
  ];

  for (const r of rows || []) {
    const allDay = r.all_day === true;
    lines.push('BEGIN:VEVENT');
    lines.push('UID:' + esc(r.uid) + '@aviance.store');
    lines.push('DTSTAMP:' + now);
    if (allDay) {
      lines.push('DTSTART;VALUE=DATE:' + day(r.starts_at));
      lines.push('DTEND;VALUE=DATE:' + day(r.ends_at));
    } else {
      lines.push('DTSTART:' + utc(r.starts_at));
      lines.push('DTEND:' + utc(r.ends_at));
    }
    lines.push('SUMMARY:' + esc((MARK[r.kind] || '') + (r.summary || 'Aviance')));
    if (r.detail) lines.push('DESCRIPTION:' + esc(r.detail));
    if (r.link) {
      lines.push('URL:' + esc(r.link));
      lines.push('LOCATION:' + esc(r.link));
    }
    if (r.kind === 'block') lines.push('TRANSP:OPAQUE');
    /* All-day reminders and clients' own calls are things to know about, not
       time he is busy: a calendar that blocks his day for a call the client is
       running would turn away his own bookings. */
    if (allDay || r.kind === 'client_call') lines.push('TRANSP:TRANSPARENT');
    if (r.changed_at) lines.push('LAST-MODIFIED:' + utc(r.changed_at));
    lines.push('CATEGORIES:' + esc(r.kind));
    if (r.kind === 'call') {
      lines.push('BEGIN:VALARM');
      lines.push('TRIGGER:-PT10M');
      lines.push('ACTION:DISPLAY');
      lines.push('DESCRIPTION:' + esc(r.summary || 'Call'));
      lines.push('END:VALARM');
    }
    lines.push('END:VEVENT');
  }

  lines.push('END:VCALENDAR');

  const body = lines.map(fold).join('\r\n') + '\r\n';
  return new Response(body, {
    headers: {
      'content-type': 'text/calendar; charset=utf-8',
      'content-disposition': 'inline; filename="aviance.ics"',
      /* Short, so a device that does poll often sees new calls quickly. */
      'cache-control': 'public, max-age=300',
      'x-robots-tag': 'noindex, nofollow',
    },
  });
});
