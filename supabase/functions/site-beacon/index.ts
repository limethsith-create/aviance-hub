/* site-beacon — who is on aviance.online, and a nudge to the owner's phone.
 *
 * The website calls this every few seconds while a tab is open. It keeps one
 * row per browser session and, twice per session at most, sends the owner a
 * message: once when somebody arrives, once when they start booking.
 *
 * Nothing identifying is stored. No IP address, no fingerprint — a session key
 * is a random string the browser invents and forgets when the tab closes.
 * Country and city come from the edge network's own headers, which are coarse
 * by design.
 *
 * The message is queued with public.notify_owner() and sent by the owner-alerts
 * function, which holds the provider secrets (ALERT_PROVIDER and friends) and the
 * rules: quiet hours, hourly caps, the morning digest. This function no longer
 * needs those secrets. Until 20261210_care.sql is run, notify_owner does
 * not exist, the rpc fails quietly and the visit is still recorded.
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

/* Hand the owner a line. Since 20261210_care.sql nothing here talks to WhatsApp or
   Telegram any more: the line goes into public.owner_alerts through notify_owner(), and the
   owner-alerts function sends it under the one set of rules (quiet hours, caps, the morning
   digest). The dedupe key is what keeps it to one message per session per kind. Never throws:
   a beacon must not fail because the alert queue is having a day. */
async function tell(kind: string, text: string, link: string, dedupe: string): Promise<string> {
  try {
    const r = await sb.rpc('notify_owner', { p_kind: kind, p_text: text, p_link: link, p_dedupe: dedupe });
    if (r.error) return 'not queued: ' + r.error.message;
    kick();
    return r.data == null ? 'not queued' : 'queued';
  } catch (e) {
    return 'not queued: ' + (e instanceof Error ? e.message : String(e));
  }
}

/* Poke owner-alerts so a visitor is told about now, not at the next minute's tick. Fire and
   forget: if the poke fails the every-minute job sends it anyway. */
let secret: string | null = null;
function kick() {
  const job = (async () => {
    if (secret == null) {
      const { data } = await sb.rpc('aviance_webhook_secret');
      secret = data ? String(data) : '';
    }
    if (!secret) return;
    await fetch(env('SUPABASE_URL') + '/functions/v1/owner-alerts', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-aviance-secret': secret },
      body: '{}',
      signal: AbortSignal.timeout(8000),
    });
  })().catch(() => { /* the cron tick is the safety net */ });
  /* keep the poke alive after the beacon has answered (same as bot-draft) */
  // deno-lint-ignore no-explicit-any
  const rt = (globalThis as any).EdgeRuntime;
  if (rt && typeof rt.waitUntil === 'function') rt.waitUntil(job);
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

  /* Two messages per session, at most. Somebody reading three pages is one
     arrival, not three, and a phone that buzzes on every page view is a phone
     that gets silenced. */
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
     session per kind, and the site_message kind has its own hourly cap, so a stranger posting
     to this endpoint cannot flood the owner's phone. */
  const event = ['message', 'optin'].includes(String(body.event)) ? String(body.event) : '';
  if (event) {
    sent = await tell('site_message',
      (event === 'optin' ? 'Someone opted in on aviance.online' : 'Someone sent a message on aviance.online')
      + (where ? ' — ' + where : '') + (path ? ' (page ' + path + ')' : '') + '.',
      '#live', 'site_' + event + ':' + key);
  }

  return ok({ ok: true, sent });
});
