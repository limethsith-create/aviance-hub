// alert-mail: emails the owner's outreach alerts to the address he chose, so his phone buzzes.
//
// The database's timer wakes this every minute. Each time it does one small thing:
//
//   1. take the alerts that have not been emailed yet (owner_alert_mail_claim: it stamps them
//      in the same breath, so nothing is ever emailed twice, and it holds the hourly ceiling)
//   2. none: stop
//   3. pick one of the owner's own connected Gmail inboxes (owner_alert_mail_inbox)
//   4. send ONE email with every alert in it. The subject always starts with "Aviance Alert",
//      which is what the owner's Gmail filter looks for.
//   5. write down what happened (owner_alert_mail_done). If it did not go, the alerts are put
//      back (owner_alert_mail_unclaim) and tried again on a later minute.
//
// The words of the email are made by shape.ts, which is unit-tested.
//
// Who may call it: only a caller with the header x-aviance-secret (the cron job), checked the
// same way ig-finder and sender-tick check it. Anyone else gets 401.
//
// The inbox's app password comes from Vault through sender_inbox_secret(), exactly as
// sender-tick reads it. It lives in one local variable, goes only to smtp.gmail.com, and is
// cut out of every error text before that text is returned or stored. Nothing here logs.
//
// Supabase edge functions cannot open ports 25 or 587, so SMTP is 465 (TLS from the start).

// deno-lint-ignore-file no-explicit-any
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import nodemailer from "npm:nodemailer@6.9.16";
import { amShape } from "./shape.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const sb = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });

const CLAIM_MAX = 10;            // alerts in one email
const SMTP_TIMEOUT_MS = 25_000;
const ADDRESS = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

type Row = Record<string, any>;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** An error as text, with the app password taken out, on one line, clipped. */
function scrub(e: unknown, secret?: string): string {
  let t = String((e as any)?.response ?? (e as any)?.message ?? e ?? "").replace(/\s+/g, " ").trim();
  if (secret) t = t.split(secret).join("[hidden]");
  return t.slice(0, 300);
}

let secretCache: string | null = null;
async function trusted(req: Request): Promise<boolean> {
  const given = req.headers.get("x-aviance-secret") ?? "";
  if (!given) return false;
  if (secretCache == null) {
    const { data, error } = await sb.rpc("aviance_webhook_secret");
    if (error || !data) return false;
    secretCache = String(data);
  }
  return given === secretCache;
}

function transport(email: string, pass: string) {
  return nodemailer.createTransport({
    host: "smtp.gmail.com", port: 465, secure: true, auth: { user: email, pass },
    name: "aviance.online", // the name we greet Gmail with, the same one sender-tick uses
    connectionTimeout: 15_000, greetingTimeout: 10_000, socketTimeout: 20_000,
  });
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return Promise.race([p, new Promise<T>((_, no) => setTimeout(() => no(new Error(what + " took too long.")), ms))]);
}

/** Google's answer, as a sentence the owner can act on. The text given is already scrubbed. */
function plain(e: unknown, scrubbed: string): string {
  const code = Number((e as any)?.responseCode ?? 0);
  if (code === 535 || /\b535\b|Username and Password not accepted|BadCredentials/i.test(scrubbed)) {
    return "Google refused the sending inbox's app password. Reconnect that inbox on the Outreach screen.";
  }
  if (/sending limit|\b5\.4\.5\b|\b4\.7\.0\b/i.test(scrubbed)) return "Gmail says the sending inbox has reached its limit for now. It will try again.";
  if (/took too long|timed? ?out|ETIMEDOUT|ECONNRESET|ECONNREFUSED/i.test(scrubbed)) return "Gmail did not answer in time. It will try again.";
  return scrubbed ? "The alert email could not be sent: " + scrubbed : "The alert email could not be sent.";
}

/** The first row of an rpc that returns a table (or the object itself, if that is what came back). */
const firstRow = (data: unknown): Row | null => (Array.isArray(data) ? (data[0] ?? null) : ((data as Row) ?? null));

async function done(ok: boolean, error: string) {
  try { await sb.rpc("owner_alert_mail_done", { p_ok: ok, p_error: error.slice(0, 300) }); }
  catch (_) { /* the note is a courtesy; the alerts themselves are already settled */ }
}

async function putBack(ids: number[]) {
  try { await sb.rpc("owner_alert_mail_unclaim", { p_ids: ids }); }
  catch (_) { /* they keep their stamp and are simply not emailed; they are still in the hub */ }
}

Deno.serve(async (req) => {
  if (!(await trusted(req))) return json({ ok: false }, 401);

  // "Is it wired up?" Sends nothing, and never says the address or which inbox.
  if (req.method === "GET" && new URL(req.url).searchParams.get("selftest") === "1") {
    const [set, box] = await Promise.all([
      sb.from("owner_alert_mail").select("enabled").eq("id", 1).maybeSingle(),
      sb.rpc("owner_alert_mail_inbox"),
    ]);
    return json({ ok: true, has_inbox: !box.error && !!firstRow(box.data)?.id, enabled: !set.error && !!set.data?.enabled });
  }
  if (req.method !== "POST") return json({ ok: false }, 405);

  let ids: number[] = [];
  let pass = "";
  try {
    // 1. claim
    const { data: claimed, error: ce } = await sb.rpc("owner_alert_mail_claim", { p_max: CLAIM_MAX });
    if (ce) return json({ ok: false, error: scrub(ce) }, 500);
    const alerts: Row[] = Array.isArray(claimed) ? claimed : [];
    if (!alerts.length) return json({ ok: true, mailed: 0 });
    ids = alerts.map((a) => Number(a.id)).filter((n) => Number.isFinite(n));

    // where to: read again here, in case it was switched off since the claim
    const { data: settings } = await sb.from("owner_alert_mail").select("enabled,email").eq("id", 1).maybeSingle();
    const to = String(settings?.email ?? "").trim();
    if (!settings?.enabled || !ADDRESS.test(to) || to.length > 254) {
      await putBack(ids);
      return json({ ok: true, mailed: 0, off: true });
    }

    // 3. which inbox sends it
    const box = await sb.rpc("owner_alert_mail_inbox");
    const inbox = box.error ? null : firstRow(box.data);
    if (!inbox?.id || !inbox?.email) {
      await putBack(ids);
      await done(false, "No connected inbox to send alerts from.");
      return json({ ok: false, mailed: 0, error: "No connected inbox to send alerts from." });
    }

    // its app password, from Vault, the way sender-tick reads it
    const sec = await sb.rpc("sender_inbox_secret", { p_id: inbox.id });
    pass = String(sec.data ?? "");
    if (sec.error || !pass) {
      await putBack(ids);
      await done(false, "No app password is stored for the sending inbox.");
      return json({ ok: false, mailed: 0, error: "No app password is stored for the sending inbox." });
    }

    // 4. one email
    const mail = amShape(alerts);   // the subject starts with "Aviance Alert"
    await withTimeout(transport(String(inbox.email), pass).sendMail({
      from: { name: "Aviance OS", address: String(inbox.email) },
      to, subject: mail.subject, text: mail.text, html: mail.html,
    }), SMTP_TIMEOUT_MS, "Gmail");

    // 5. it went
    await done(true, "");
    return json({ ok: true, mailed: alerts.length });
  } catch (e) {
    const said = plain(e, scrub(e, pass));
    if (ids.length) await putBack(ids);
    await done(false, said);
    // the sentence is kept for the owner in owner_alert_mail.last_error; the timer's caller
    // only needs to know it did not go (Google's answer can name an address)
    return json({ ok: false, mailed: 0, failed: true }, 500);
  }
});
