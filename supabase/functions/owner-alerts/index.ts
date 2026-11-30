/* owner-alerts — the ONE way anything in Aviance OS reaches the owner's phone.
 *
 * Everything that matters calls public.notify_owner(kind, text, link, dedupe), which only
 * writes a row to public.owner_alerts. This function is what turns those rows into messages.
 * pg_cron calls it every minute (job 'aviance-owner-alerts'); site-beacon also pokes it the
 * moment it queues a visitor, so a visitor is not kept waiting for the next minute.
 *
 * Each run sends AT MOST ONE message:
 *   - this morning's digest, if it is due (everything batched, and everything held overnight), or
 *   - the alerts due now, bundled into one message when there are several.
 * The rules (quiet hours, caps, freshness, what is digest-only) are in ./rules.mjs, unit-tested in
 * tests/owner-alerts.test.mjs. The per-kind switches are rows in public.owner_alert_kinds and the
 * clock is the one row of public.owner_alert_settings, so the owner tunes it with SQL, not a deploy.
 *
 * Provider: the same tell() as site-beacon, chosen by the same secrets:
 *   ALERT_PROVIDER = callmebot  (WHATSAPP_PHONE, CALLMEBOT_KEY)
 *                  | meta       (WHATSAPP_TOKEN, WHATSAPP_PHONE_ID, WHATSAPP_TO)
 *                  | telegram   (TELEGRAM_TOKEN, TELEGRAM_CHAT_ID)
 * With none set, nothing is claimed and every alert stays queued until a provider exists.
 *
 * Who may call it: deploy with verify_jwt = false (like bot-draft); it does nothing for a caller
 * without the header x-aviance-secret = public.aviance_webhook_secret().
 *
 * Never throws out of the handler. A failed send puts the rows back for the next minute; after
 * five failed attempts an alert is marked failed and stays in the table for a person to read.
 */
import { createClient } from 'jsr:@supabase/supabase-js@2';
import {
  oaSettings, oaLocal, oaDigestDue, oaPlan, oaMessage, oaDigest, oaSentOk, oaProviderReady,
} from './rules.mjs';

const env = (k: string) => Deno.env.get(k) || '';
const sb = createClient(env('SUPABASE_URL'), env('SUPABASE_SERVICE_ROLE_KEY'), {
  auth: { persistSession: false },
});

const json = (status: number, b: unknown) =>
  new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });

// deno-lint-ignore no-explicit-any
type Row = Record<string, any>;

/* ---- copied from site-beacon, unchanged: one provider abstraction for the whole system ---- */

/* Send the owner a line. Never throws: a beacon must not fail because a
   messaging provider is having a day. */
async function tell(text: string): Promise<string> {
  const how = env('ALERT_PROVIDER').toLowerCase();
  try {
    if (how === 'callmebot') {
      const phone = env('WHATSAPP_PHONE'), key = env('CALLMEBOT_KEY');
      if (!phone || !key) return 'callmebot: not configured';
      const u = `https://api.callmebot.com/whatsapp.php?phone=${encodeURIComponent(phone)}`
              + `&text=${encodeURIComponent(text)}&apikey=${encodeURIComponent(key)}`;
      const r = await fetch(u);
      return 'callmebot: ' + r.status;
    }
    if (how === 'meta') {
      const token = env('WHATSAPP_TOKEN'), id = env('WHATSAPP_PHONE_ID'), to = env('WHATSAPP_TO');
      if (!token || !id || !to) return 'meta: not configured';
      const r = await fetch(`https://graph.facebook.com/v21.0/${id}/messages`, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify({ messaging_product: 'whatsapp', to, type: 'text', text: { body: text } }),
      });
      return 'meta: ' + r.status;
    }
    if (how === 'telegram') {
      const token = env('TELEGRAM_TOKEN'), chat = env('TELEGRAM_CHAT_ID');
      if (!token || !chat) return 'telegram: not configured';
      const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: chat, text, disable_web_page_preview: true }),
      });
      return 'telegram: ' + r.status;
    }
    return 'no provider set';
  } catch (e) {
    return 'send failed: ' + (e instanceof Error ? e.message : String(e));
  }
}

/* ---- plumbing ---- */

let secretCache: string | null = null;
async function secretOk(given: string | null): Promise<boolean> {
  if (!given) return false;
  if (secretCache == null) {
    const { data, error } = await sb.rpc('aviance_webhook_secret');
    if (error || !data) return false;
    secretCache = String(data);
  }
  return given === secretCache;
}

async function rows(q: PromiseLike<{ data: unknown; error: unknown }>): Promise<Row[]> {
  try { const r = await q; return r.error ? [] : ((r.data as Row[]) ?? []); } catch { return []; }
}
async function one(q: PromiseLike<{ data: unknown; error: unknown }>): Promise<Row | null> {
  try { const r = await q; return r.error ? null : ((r.data as Row) ?? null); } catch { return null; }
}
const reason = (e: unknown) =>
  String((e as { message?: string })?.message ?? e ?? 'something went wrong').slice(0, 300);

/* Claim rows: queued -> sending. Only what this run actually flipped is sent, so two runs that
   overlap (the cron tick and a site-beacon poke) can never send the same alert twice. */
async function claim(ids: number[], batch: number | null): Promise<Row[]> {
  if (!ids.length) return [];
  const patch: Row = { status: 'sending' };
  if (batch != null) patch.sent_in = batch;
  return await rows(sb.from('owner_alerts').update(patch)
    .in('id', ids).eq('status', 'queued').select('*'));
}

async function settle(ids: number[], ok: boolean, channel: string, batch: number | null, maxAttempts: number) {
  if (!ids.length) return;
  const now = new Date().toISOString();
  if (ok) {
    await sb.from('owner_alerts').update({ status: 'sent', sent_at: now, channel, sent_in: batch })
      .in('id', ids);
    return;
  }
  /* back in the queue, one attempt used; the last attempt marks it failed */
  const back = await rows(sb.from('owner_alerts').select('id, attempts').in('id', ids));
  for (const r of back) {
    const n = Number(r.attempts || 0) + 1;
    await sb.from('owner_alerts').update({
      status: n >= maxAttempts ? 'failed' : 'queued', attempts: n, channel, error: channel,
      sent_in: null,
    }).eq('id', r.id);
  }
}

async function loadKinds(): Promise<Row> {
  const out: Row = {};
  for (const k of await rows(sb.from('owner_alert_kinds').select('*'))) out[k.kind] = k;
  return out;
}

/* ---- the digest ---- */

async function runDigest(nowMs: number, s: Row, kinds: Row, day: string): Promise<Row | null> {
  const key = 'digest:' + day;
  let d = await one(sb.from('owner_alerts').select('*').eq('dedupe_key', key).maybeSingle());
  if (!oaDigestDue(nowMs, s, d)) return null;
  if (!d) {
    await sb.from('owner_alerts').upsert(
      { kind: 'digest', text: 'Morning digest', dedupe_key: key, mode: 'digest' },
      { onConflict: 'dedupe_key', ignoreDuplicates: true });
    d = await one(sb.from('owner_alerts').select('*').eq('dedupe_key', key).maybeSingle());
    if (!d) return { digest: 'could not be written' };
  }
  /* take the digest row itself first; a second run that loses this race does nothing */
  const mine = await rows(sb.from('owner_alerts').update({ status: 'sending' })
    .eq('id', d.id).in('status', ['queued', 'failed']).select('id'));
  if (!mine.length) return null;

  const waiting = await rows(sb.from('owner_alerts').select('id')
    .eq('status', 'queued').neq('kind', 'digest').order('created_at').limit(500));
  const got = await claim(waiting.map((r) => Number(r.id)), Number(d.id));
  const text = oaDigest(got, kinds, { day });
  const said = await tell(text);
  const ok = oaSentOk(said);
  const now = new Date().toISOString();
  if (ok) {
    await sb.from('owner_alerts').update({ status: 'sent', sent_at: now, channel: said, text, hits: got.length || 1 })
      .eq('id', d.id);
    if (got.length) {
      await sb.from('owner_alerts').update({ status: 'digested', sent_at: now, channel: said })
        .in('id', got.map((r) => Number(r.id)));
    }
  } else {
    const n = Number(d.attempts || 0) + 1;
    await sb.from('owner_alerts').update({ status: 'failed', attempts: n, channel: said, error: said })
      .eq('id', d.id);
    if (got.length) {
      await sb.from('owner_alerts').update({ status: 'queued', sent_in: null })
        .in('id', got.map((r) => Number(r.id)));
    }
  }
  return { digest: ok ? 'sent' : 'failed', items: got.length, channel: said };
}

/* ---- one minute ---- */

async function tick(): Promise<Row> {
  if (!oaProviderReady(env)) return { ok: true, sent: 0, note: 'no provider configured; alerts stay queued' };

  const nowMs = Date.now();
  const s = oaSettings(await one(sb.from('owner_alert_settings').select('*').eq('id', 1).maybeSingle()));
  const kinds = await loadKinds();
  const { day } = oaLocal(nowMs, s.offset);

  const dg = await runDigest(nowMs, s, kinds, day);
  if (dg) return { ok: true, ...dg };          // one message per minute: the digest was it

  const queued = await rows(sb.from('owner_alerts').select('*')
    .eq('status', 'queued').neq('kind', 'digest').order('created_at').limit(200));
  if (!queued.length) return { ok: true, sent: 0 };

  const hourAgo = new Date(nowMs - 3600_000).toISOString();
  const recent = await rows(sb.from('owner_alerts').select('id, kind, sent_in')
    .eq('status', 'sent').neq('kind', 'digest').gt('sent_at', hourAgo));
  const sentLastHour = recent.map((r) => ({ ...r, wake: !!(kinds[r.kind] && kinds[r.kind].wake) }));

  const plan = oaPlan({ nowMs, queued, sentLastHour, kinds, settings: s });
  if (plan.off.length) {
    await sb.from('owner_alerts').update({ status: 'off' }).in('id', plan.off).eq('status', 'queued');
  }
  if (plan.demote.length) {
    await sb.from('owner_alerts').update({ mode: 'digest' }).in('id', plan.demote).eq('status', 'queued');
  }
  if (!plan.send.length) return { ok: true, sent: 0, held: plan.hold.length, demoted: plan.demote.length };

  const ids = plan.send.map((r: Row) => Number(r.id));
  const got = await claim(ids, ids[0]);
  if (!got.length) return { ok: true, sent: 0, note: 'another run took them' };
  /* keep the plan's order; drop anything another run claimed first */
  const mine = plan.send.filter((r: Row) => got.some((g) => Number(g.id) === Number(r.id)));
  const said = await tell(oaMessage(mine));
  const ok = oaSentOk(said);
  await settle(mine.map((r: Row) => Number(r.id)), ok, said, Number(mine[0].id), s.maxAttempts);
  return { ok: true, sent: ok ? mine.length : 0, channel: said, held: plan.hold.length, demoted: plan.demote.length };
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json(405, { ok: false, error: 'POST only.' });
  if (!(await secretOk(req.headers.get('x-aviance-secret')))) return json(401, { ok: false, error: 'Not allowed.' });
  try {
    return json(200, await tick());
  } catch (e) {
    console.error('owner-alerts tick failed: ' + reason(e));
    return json(200, { ok: false, error: 'The alert run stopped part way; the next minute picks it up.' });
  }
});
