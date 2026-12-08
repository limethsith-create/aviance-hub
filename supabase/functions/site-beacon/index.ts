/* site-beacon — who is on aviance.online, and an alert in the hub for the owner.
 *
 * The website calls this every few seconds while a tab is open. It keeps one
 * row per browser session and, twice per session at most, raises an alert:
 * once when somebody arrives, once when they start booking.
 *
 * Nothing identifying is stored. No IP address, no fingerprint — a session key
 * is a random string the browser invents and forgets when the tab closes.
 * Country and city come from the edge network's own headers, which are coarse
 * by design.
 *
 * The alert is written with public.notify_owner() into public.owner_alerts, which the
 * hub shows on the Live screen and as a laptop notification (notify.js). Nothing is
 * sent anywhere else. If notify_owner fails, the visit is still recorded.
 */
import { createClient } from 'jsr:@supabase/supabase-js@2';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const ok = (b: unknown) =>
  new Response(JSON.stringify(b), { headers: { ...cors, 'content-type': 'application/json' } });

const env = (k: string) => Deno.env.get(k) || '';
const sb = createClient(env('SUPABASE_URL'), env('SUPABASE_SERVICE_ROLE_KEY'), {
  auth: { persistSession: false },
});

/* Keep the stored strings short and boring: this table is read by a person. */
const trim = (s: unknown, n: number) => String(s ?? '').slice(0, n);

/* Hand the owner a line: one row in public.owner_alerts through notify_owner(). The dedupe
   key is what keeps it to one alert per session per kind. Never throws: a beacon must not
   fail because the alert table is having a day. */
async function tell(kind: string, text: string, link: string, dedupe: string): Promise<string> {
  try {
    const r = await sb.rpc('notify_owner', { p_kind: kind, p_text: text, p_link: link, p_dedupe: dedupe });
    if (r.error) return 'not raised: ' + r.error.message;
    return r.data == null ? 'not raised' : 'raised';
  } catch (e) {
    return 'not raised: ' + (e instanceof Error ? e.message : String(e));
  }
}

/* Where they came from, in words a person reads rather than a URL. */
function source(ref: string): string {
  if (!ref) return 'direct';
  try {
    const h = new URL(ref).hostname.replace(/^www\./, '');
    if (h.includes('aviance.online')) return '';
    if (h.includes('google.')) return 'Google';
    if (h.includes('bing.')) return 'Bing';
    if (h.includes('chatgpt.com') || h.includes('openai.')) return 'ChatGPT';
    if (h.includes('perplexity.')) return 'Perplexity';
    if (h.includes('claude.ai')) return 'Claude';
    if (h.includes('gemini.google') || h.includes('bard.')) return 'Gemini';
    if (h.includes('linkedin.')) return 'LinkedIn';
    if (h.includes('reddit.')) return 'Reddit';
    return h;
  } catch { return 'direct'; }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return ok({ ok: false, error: 'POST only.' });

  let body: Record<string, unknown> = {};
  try { body = await req.json(); } catch { /* an empty beacon is not an error */ }

  const key = trim(body.k, 64);
  if (key.length < 8) return ok({ ok: false, error: 'No session key.' });

  const stage = ['browsing', 'booking', 'booked'].includes(String(body.stage))
    ? String(body.stage) : 'browsing';
  const path = trim(body.path, 120);
  const ref  = trim(body.ref, 300);
  const mine = body.me === true;

  const h = req.headers;
  const country = trim(h.get('x-vercel-ip-country') || h.get('cf-ipcountry') || '', 4);
  const city    = trim(h.get('x-vercel-ip-city') || '', 60);
  const device  = /mobile|android|iphone|ipad/i.test(h.get('user-agent') || '') ? 'phone' : 'desktop';

  const { data: had } = await sb.from('site_visits')
    .select('id, stage, alerted_at, booking_alerted_at, page_views, is_owner, first_path')
    .eq('session_key', key).maybeSingle();

  const now = new Date().toISOString();
  let row = had;

  if (!had) {
    const ins = await sb.from('site_visits').insert({
      session_key: key, first_path: path, path, referrer: ref,
      country, city, device, stage, is_owner: mine,
      started_at: now, last_seen_at: now,
    }).select('id, stage, alerted_at, booking_alerted_at, is_owner').maybeSingle();
    row = ins.data;
  } else {
    const up = await sb.from('site_visits').update({
      path, stage, last_seen_at: now,
      page_views: (had.page_views || 1) + (path && path !== had.first_path ? 1 : 0),
      is_owner: had.is_owner || mine,
    }).eq('session_key', key)
      .select('id, stage, alerted_at, booking_alerted_at, is_owner').maybeSingle();
    row = up.data;
  }

  if (!row || row.is_owner) return ok({ ok: true, owner: true });

  /* Two alerts per session, at most. Somebody reading three pages is one
     arrival, not three. */
  const where = [city, country].filter(Boolean).join(', ');
  const from = source(ref);
  let sent: string | null = null;

  if (!row.alerted_at) {
    sent = await tell('site_visit',
      'Somebody is on aviance.online'
      + (where ? ' from ' + where : '')
      + (from ? ' (via ' + from + ')' : '')
      + (path ? '\nPage: ' + path : ''),
      '#live', 'visit:' + key);
    await sb.from('site_visits').update({ alerted_at: now }).eq('session_key', key);
  }

  if (stage === 'booking' && !row.booking_alerted_at) {
    sent = await tell('booking_started',
      'Someone has started booking a call'
      + (where ? ' — ' + where : '') + '.',
      '#live', 'booking:' + key);
    await sb.from('site_visits').update({ booking_alerted_at: now }).eq('session_key', key);
  }

  /* A message or an opt-in on the website. The site sends { event: 'message' | 'optin' } with
     its beacon; no words of theirs are taken, only that it happened and on which page. One per
     session per kind. */
  const event = ['message', 'optin'].includes(String(body.event)) ? String(body.event) : '';
  if (event) {
    sent = await tell('site_message',
      (event === 'optin' ? 'Someone opted in on aviance.online' : 'Someone sent a message on aviance.online')
      + (where ? ' — ' + where : '') + (path ? ' (page ' + path + ')' : '') + '.',
      '#live', 'site_' + event + ':' + key);
  }

  return ok({ ok: true, sent });
});
