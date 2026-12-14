// Aviance OS — the Sender. Runs every two minutes on a timer (pg_cron), with no person and no
// LLM involved. It mails Aviance's own cold leads from the owner's Gmail inboxes.
//
// Every decision (how many, when, which inbox works and which rests, the words) is made by
// brain.ts, which is a generated copy of sender-brain.js and is unit-tested. This file only
// does the input and output: read the database, open SMTP / IMAP, write back what happened.
//
// One tick, in order:
//   1. settings; if the Sender is off, do nothing at all
//   2. once a day (the first tick of the day in the sending time zone): health, caps,
//      rotation, and the day's send times for every inbox
//   3. send what is due now (claimed first, so nothing is ever sent twice)
//   4. read a few inboxes for replies, opt-outs, bounces, and warm-up mail
//
// Who may call it: only a caller with the header x-aviance-secret (the cron job). Anyone else
// gets 401. App passwords come from Vault through sender_inbox_secret() and are never logged
// or put in an error message.
//
// Supabase edge functions cannot open ports 25 or 587, so SMTP is 465 (TLS from the start).

// deno-lint-ignore-file no-explicit-any
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import nodemailer from "npm:nodemailer@6.9.16";
import { ImapFlow } from "npm:imapflow@1.0.171";
import {
  snbLocalDay, snbAddDays, snbNextCap, snbHealth, snbRotate, snbPlanDay, snbRender, snbFooter,
  snbClassifyReply, snbSmtpVerdict, snbWarmText, snbWarmReply, snbName, snbSelfTest, snbJudgeAge, snbClassStart
} from "./brain.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const sb = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });

const BUDGET_MS = 50_000;        // stop starting new work after this; the next tick carries on
const SEND_PARALLEL = 4;
const SMTP_TIMEOUT_MS = 25_000;
const IMAP_TIMEOUT_MS = 20_000;
const READ_PER_TICK = 3;         // inboxes read per tick
const READ_EVERY_MIN = 5;        // an inbox is read at most this often
const READ_ROOM_MS = IMAP_TIMEOUT_MS + 8_000;   // a read (or a second try at connecting) only starts with this much time left
const READ_FAILS_SHOWN = 3;      // the owner is only told an inbox cannot be read after this many failed reads in a row
const READ_ERROR = "Could not read the inbox";
const REPLIES_KEPT = 5;          // replies whose words are stored, per read
const REPLY_MAX_BYTES = 64 * 1024;
const POOL = ["warming", "ready", "active", "resting"];

type Row = Record<string, any>;
const rand = () => Math.random();
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** An error as text, with the password (and anything that looks like one) taken out. */
function scrub(e: unknown, secret?: string): string {
  let t = String((e as any)?.response ?? (e as any)?.message ?? e ?? "").replace(/\s+/g, " ").trim();
  if (secret) t = t.split(secret).join("[hidden]");
  return t.slice(0, 400);
}

async function note(kind: string, detail: string, inboxId: string | null = null) {
  await sb.from("sender_events").insert({ kind, detail: detail.slice(0, 590), inbox_id: inboxId });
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

// ───────────────────────── 2. the daily brain ─────────────────────────

/** Health, caps, day counters. Runs once per day, before rotation. */
async function dailyReview(inboxes: Row[], settings: Row, today: string) {
  const yesterday = snbAddDays(today, -1);
  const { data: slots } = await sb.from("sender_slots").select("inbox_id,kind,status").eq("day", yesterday).eq("kind", "cold");
  const since = new Date(Date.now() - 36 * 3600_000).toISOString();
  const { data: bounced } = await sb.from("sender_leads").select("inbox_id").eq("status", "bounced").gte("bounced_at", since);

  // warm-up notes from each inbox that our other inboxes found in their Spam folder, last 3 days
  const since3 = new Date(Date.now() - 72 * 3600_000).toISOString();
  const { data: spam } = await sb.from("sender_events").select("inbox_id,at").eq("kind", "warm_spam").gte("at", since3);

  for (const b of inboxes) {
    if (b.state === "paused" || b.state === "needs_attention") continue;
    const mine = (slots ?? []).filter((s) => s.inbox_id === b.id);
    const spamMine = (spam ?? []).filter((e) => e.inbox_id === b.id);
    const y = {
      coldPlanned: mine.length,
      coldSent: mine.filter((s) => s.status === "sent").length,
      hardBounces: (bounced ?? []).filter((l) => l.inbox_id === b.id).length,
      limitHit: false,   // a limit is acted on the moment it happens (see sendFailed)
      spamHits: spamMine.filter((e) => Date.parse(e.at) >= Date.parse(since)).length,
    };
    const patch: Row = {};

    // the last 40 cold sends from this inbox: how many bounced
    const { data: last } = await sb.from("sender_leads").select("status").eq("inbox_id", b.id)
      .in("status", ["sent", "replied", "unsubscribed", "bounced"]).order("sent_at", { ascending: false }).limit(40);
    const health = snbHealth(b, {
      sent40: (last ?? []).length, bounced40: (last ?? []).filter((l) => l.status === "bounced").length,
      limitHit: false, authFailed: false, consecutiveErrors: b.consecutive_errors,
      spamRecent: spamMine.length,
    }, settings);

    if (health.action === "rest" && b.state === "warming") {
      // a warming inbox does not "rest" (that would end its warm-up early): it warms for longer
      patch.warm_days_done = Math.max(0, (b.warm_days_done ?? 0) - 3);
      await note("rested", snbName(b) + ": its warm-up mail is landing in Spam, so it warms up for three more days.", b.id);
    } else if (health.action === "rest" && b.state !== "resting") {
      patch.state = "resting"; patch.state_since = new Date().toISOString();
      patch.rest_until = snbAddDays(today, health.restDays); patch.daily_cap = health.cap;
      patch.active_days = 0; patch.consecutive_errors = 0;
      await note("rested", snbName(b) + ": " + health.reason, b.id);
    } else {
      const next = snbNextCap(b, settings, y, today);
      if (next.cap !== b.daily_cap) patch.daily_cap = next.cap;
      if (next.raised) { patch.cap_raised_on = today; await note("cap_raised", snbName(b) + ": " + next.reason, b.id); }
      else if (!b.cap_raised_on && b.state === "active") patch.cap_raised_on = today;   // start the clock
      if (b.state === "active") patch.active_days = (b.active_days ?? 0) + 1;
      if (b.state === "warming") patch.warm_days_done = (b.warm_days_done ?? 0) + 1;
    }
    if (Object.keys(patch).length) {
      await sb.from("sender_inboxes").update(patch).eq("id", b.id);
      Object.assign(b, patch);
    }
  }
}

/** Who works and who rests. Safe to run more than once a day: it only moves what the rules say. */
async function rotate(inboxes: Row[], settings: Row, today: string, withAdvice: boolean) {
  const { changes, advice } = snbRotate(inboxes, settings, today);
  for (const c of changes ?? []) {
    const b = inboxes.find((x) => x.id === c.id);
    if (!b) continue;
    const patch: Row = { state: c.state, state_since: new Date().toISOString(), rest_until: c.rest_until ?? null, active_days: c.active_days ?? 0 };
    // an inbox that starts working starts its grow-clock
    if (c.state === "active" && !b.cap_raised_on) patch.cap_raised_on = today;
    await sb.from("sender_inboxes").update(patch).eq("id", b.id);
    Object.assign(b, patch);
    if (c.reason) await note("rotated", c.reason, b.id);
  }
  if (withAdvice) for (const a of advice ?? []) await note("advice", a);
}

/** Give every pool inbox with no slots today its send times. Returns how many slots were made. */
async function planMissing(inboxes: Row[], settings: Row, today: string): Promise<number> {
  const pool = inboxes.filter((b) => POOL.includes(b.state));
  if (!pool.length) return 0;
  const { data: have } = await sb.from("sender_slots").select("inbox_id").eq("day", today);
  const planned = new Set((have ?? []).map((s) => s.inbox_id));
  const rows: Row[] = [];
  for (const b of pool) {
    if (planned.has(b.id)) continue;
    for (const s of snbPlanDay(b, settings, today, Date.now(), rand, pool.length)) {
      rows.push({ inbox_id: b.id, day: today, due_at: s.due_at, kind: s.kind });
    }
  }
  if (rows.length) await sb.from("sender_slots").insert(rows);
  return rows.length;
}

// ───────────────────────── 3. sending ─────────────────────────

function transport(email: string, pass: string) {
  return nodemailer.createTransport({
    host: "smtp.gmail.com", port: 465, secure: true, auth: { user: email, pass },
    name: "aviance.online", // the name we greet Gmail with; the default was "[127.0.0.1]", which no real mail program sends
    connectionTimeout: 15_000, greetingTimeout: 10_000, socketTimeout: 20_000,
  });
}

/** The same words as a web page, the way an ordinary mail program sends them beside the plain text. */
function htmlOf(text: string): string {
  const esc = String(text ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const linked = esc.replace(/https?:\/\/[^\s<]+[^\s<.,;:!?)]/g, (u) => '<a href="' + u + '">' + u + "</a>");
  return '<div dir="ltr">' + linked.replace(/\r?\n/g, "<br>") + "</div>";
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return Promise.race([p, new Promise<T>((_, no) => setTimeout(() => no(new Error(what + " took too long.")), ms))]);
}

/** The inbox has a problem of its own. Stop it now; do not wait for tomorrow. */
async function inboxTrouble(b: Row, verdict: string, settings: Row, today: string) {
  const health = snbHealth(b, { authFailed: verdict === "auth", limitHit: verdict === "limit", sent40: 0, bounced40: 0, consecutiveErrors: verdict === "consecutive" ? 3 : 0 }, settings);
  const patch: Row = { state_since: new Date().toISOString() };
  if (health.action === "needs_attention") patch.state = "needs_attention";
  else { patch.state = "resting"; patch.rest_until = snbAddDays(today, health.restDays); patch.daily_cap = health.cap; patch.active_days = 0; }
  await sb.from("sender_inboxes").update(patch).eq("id", b.id);
  await sb.from("sender_slots").update({ status: "skipped", error: "Inbox stopped: " + health.reason.slice(0, 200), done_at: new Date().toISOString() })
    .eq("inbox_id", b.id).eq("status", "due");
  await note(health.action === "needs_attention" ? "needs_you" : "rested", snbName(b) + ": " + health.reason, b.id);
  Object.assign(b, patch);
}

/** Keep the words of a cold email that went out, so the owner can read it later. Never fails a send. */
async function keepSent(slotId: unknown, text: string) {
  try { await sb.from("sender_slots").update({ body: text.replace(/\u0000/g, "").slice(0, 8000) }).eq("id", slotId); }
  catch (_) { /* the email is sent either way */ }
}

async function sendOne(claim: Row, ctx: { inboxes: Row[]; settings: Row; messages: Row[]; today: string; dry: boolean }, out: Row) {
  const b = ctx.inboxes.find((x) => x.id === claim.inbox_id);
  const unsent = (verdict: string, error: string) => sb.rpc("sender_mark_unsent", { p_slot: claim.slot_id, p_verdict: verdict, p_error: error });
  if (!b) { await unsent("lead_back", "The inbox is gone."); return; }

  // what to say, and to whom
  let to = "", subject = "", text = "", messageId: string | null = null;
  const headers: Record<string, string> = {};
  if (claim.kind === "cold") {
    const { data: lead } = await sb.from("sender_leads").select("*").eq("id", claim.lead_id).maybeSingle();
    if (!lead) { await unsent("lead_back", "The lead is gone."); return; }
    // try the messages in a random order; the first that can be written for this lead goes
    const order = ctx.messages.slice().sort(() => rand() - 0.5);
    let why = "There is no active message.";
    let done: Row | null = null;
    for (const m of order) {
      const r = snbRender(m, lead, rand);
      if (r.skip) { why = r.skip; continue; }
      done = r; messageId = m.id; break;
    }
    if (!done) { await unsent(order.length ? "lead_skip" : "lead_back", "Not sent: " + why); out.skipped++; return; }
    to = lead.email; subject = done.subject; text = done.body + "\n\n" + snbFooter(ctx.settings);
    headers["List-Unsubscribe"] = "<mailto:" + b.email + "?subject=unsubscribe>";
  } else {
    const others = ctx.inboxes.filter((x) => x.id !== b.id && POOL.includes(x.state));
    if (!others.length) { await unsent("lead_back", "No other inbox to write to."); return; }
    const w = snbWarmText(rand);
    to = others[Math.floor(rand() * others.length)].email; subject = w.subject; text = w.body;
    headers["X-Aviance-Warm"] = "1";
  }

  if (ctx.dry) { await unsent("lead_back", "Rehearsal: would have sent to " + to); out.rehearsed++; return; }

  let pass = "";
  try {
    const sec = await sb.rpc("sender_inbox_secret", { p_id: b.id });
    pass = String(sec.data ?? "");
    if (sec.error || !pass) throw Object.assign(new Error("No app password is stored for this inbox."), { responseCode: 535 });
    const from = b.display_name ? { name: b.display_name, address: b.email } : b.email;
    const info: any = await withTimeout(transport(b.email, pass).sendMail({ from, to, subject, text, html: htmlOf(text), headers }), SMTP_TIMEOUT_MS, "Gmail");
    await sb.rpc("sender_mark_sent", { p_slot: claim.slot_id, p_to: to, p_subject: subject, p_smtp_id: String(info?.messageId ?? ""), p_message: messageId });
    if (claim.kind === "cold") { out.sent++; await keepSent(claim.slot_id, text); } else out.warm++;
  } catch (e) {
    const verdict = snbSmtpVerdict(e);
    const msg = scrub(e, pass);
    await unsent(verdict, msg);
    out.failed++;
    if (verdict === "auth" || verdict === "limit") await inboxTrouble(b, verdict, ctx.settings, ctx.today);
    else if (verdict === "temporary") {
      // sender_mark_unsent already incremented consecutive_errors in the database;
      // re-read it and stop the inbox same-day if 3 sends in a row have failed
      const { data: fresh } = await sb.from("sender_inboxes").select("consecutive_errors").eq("id", b.id).maybeSingle();
      if (fresh && (fresh.consecutive_errors ?? 0) >= 3) {
        await inboxTrouble(b, "consecutive", ctx.settings, ctx.today);
      }
    }
  }
}

// ───────────────────────── 4. reading ─────────────────────────

const addrOf = (s: string) => (String(s || "").match(/[A-Z0-9._%+'-]+@[A-Z0-9-]+(?:\.[A-Z0-9-]+)+/i) ?? [""])[0].toLowerCase();

/** The plain text of a raw message, roughly: everything after the headers, quoted-printable soft breaks undone. */
function bodyOf(raw: string): string {
  const cut = raw.search(/\r?\n\r?\n/);
  return (cut < 0 ? raw : raw.slice(cut)).replace(/=\r?\n/g, "").replace(/<[^>]+>/g, " ").slice(0, 20_000);
}
const headerOf = (raw: string, name: string) => {
  const cut = raw.search(/\r?\n\r?\n/);
  const m = (cut < 0 ? raw : raw.slice(0, cut)).match(new RegExp("^" + name + ":\\s*(.*)$", "im"));
  return m ? m[1].trim() : "";
};

const refusedPassword = (msg: string) => /AUTHENTICATIONFAILED|Invalid credentials|Application-specific password/i.test(msg);

/** Open the mailbox. A slow or dropped connection is tried once more, if the tick still has time for it. */
async function openImap(email: string, pass: string, left: () => number): Promise<any> {
  for (let attempt = 1; ; attempt++) {
    const client: any = new ImapFlow({ host: "imap.gmail.com", port: 993, secure: true, auth: { user: email, pass }, logger: false,
      socketTimeout: IMAP_TIMEOUT_MS, greetingTimeout: 10_000 });
    client.on("error", () => { /* a dropped connection shows up as a failed command; it must not crash the tick */ });
    try {
      await withTimeout(client.connect(), IMAP_TIMEOUT_MS, "Gmail (reading)");
      return client;
    } catch (e) {
      try { client.close(); } catch (_) { /* already closed */ }
      // a refused password is not retried: asking twice only locks the account sooner
      if (attempt >= 2 || refusedPassword(scrub(e, pass)) || left() < READ_ROOM_MS) throw e;
    }
  }
}

/** The first part of a message with this type ("text/plain"), attachments left out. */
function partOf(node: any, type: string): any {
  if (!node) return null;
  if (!node.childNodes) return String(node.type ?? "").toLowerCase() === type && node.disposition !== "attachment" ? node : null;
  for (const c of node.childNodes) { const hit = partOf(c, type); if (hit) return hit; }
  return null;
}

/** HTML as plain text, roughly: no styles, no tags, the common entities put back. */
function plainOf(html: string): string {
  return html.replace(/<(style|script|head)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, "\n").replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ").replace(/&lt;/gi, "<").replace(/&gt;/gi, ">").replace(/&quot;/gi, '"').replace(/&#0?39;/g, "'").replace(/&amp;/gi, "&")
    .replace(/[ \t]+/g, " ").replace(/\s*\n\s*\n\s*/g, "\n\n").trim();
}

/** One part of one message as text. imapflow undoes base64 / quoted-printable and turns the text into UTF-8. */
async function partText(client: any, uid: number, part: string): Promise<string> {
  const d = await client.download(String(uid), part, { uid: true, maxBytes: REPLY_MAX_BYTES });
  if (!d?.content) return "";
  const dec = new TextDecoder();
  let text = "", size = 0;
  for await (const chunk of d.content) {
    if (typeof chunk === "string") { text += chunk; size += chunk.length; }
    else { text += dec.decode(chunk, { stream: true }); size += chunk.length; }
    if (size >= REPLY_MAX_BYTES) break;
  }
  return text + dec.decode();
}

/** The words of a reply: its plain-text part, or its HTML part without the tags, or (failing both) the rough text. */
async function replyText(client: any, uid: number, rough: string): Promise<string> {
  try {
    const m = await client.fetchOne(String(uid), { bodyStructure: true }, { uid: true });
    const plain = partOf(m?.bodyStructure, "text/plain");
    const html = plain ? null : partOf(m?.bodyStructure, "text/html");
    const hit = plain ?? html;
    if (hit) {
      // a message that is one single part has no part id; imapflow reads it when asked for part "1"
      const t = await partText(client, uid, hit.part || "1");
      const clean = (html ? plainOf(t) : t).trim();
      if (clean) return clean;
    }
  } catch (_) { /* fall back to the rough text */ }
  return rough;
}

/** Store what a lead wrote, so the owner can read it in the hub. A side task: it never fails a read. */
async function keepReply(client: any, b: Row, r: { uid: number; from: string; subject: string; kind: string; rough: string }, left: () => number) {
  const clean = (t: string) => t.replace(/\u0000/g, "");
  try {
    let text = r.rough;
    // only fetch the real text while there is time; replyText itself never throws, the timeout can
    if (left() > 6_000) { try { text = await withTimeout(replyText(client, r.uid, r.rough), 8_000, "Reading the reply"); } catch (_) { /* rough text */ } }
    const { data: lead } = await sb.from("sender_leads").select("id").eq("email", r.from).maybeSingle();
    await sb.from("sender_replies").insert({
      lead_id: lead?.id ?? null, inbox_id: b.id, from_email: clean(r.from).slice(0, 200),
      subject: clean(r.subject).slice(0, 300), body: clean(text).trim().slice(0, 8000), kind: r.kind,
    });   // an insert error comes back as { error } and is ignored
  } catch (_) { /* the reply is still counted and the lead still marked */ }
}

const ymd = (d: unknown) => { const t = new Date(d as any); return isNaN(t.getTime()) ? "" : t.toISOString().slice(0, 10); };

/** Count what the mailbox has sent and how far back it goes, then let the brain say what it is. */
async function judgeAge(client: any, b: Row, ctx: { settings: Row; today: string }, patch: Row) {
  const boxes: any[] = await client.list();
  const sentBox = boxes.find((x) => x.specialUse === "\\Sent")?.path;
  const allBox = boxes.find((x) => x.specialUse === "\\All")?.path;
  if (!sentBox) return;
  const facts: Row = { sentEver: NaN, firstMailOn: "", lastSentOn: "" };
  let lock = await client.getMailboxLock(sentBox);
  try {
    facts.sentEver = Number(client.mailbox?.exists ?? NaN);
    if (facts.sentEver > 0) {
      const m = await client.fetchOne("*", { internalDate: true });
      facts.lastSentOn = ymd(m?.internalDate);
    }
  } finally { lock.release(); }
  if (allBox) {
    lock = await client.getMailboxLock(allBox);
    try {
      if (Number(client.mailbox?.exists ?? 0) > 0) {
        const m = await client.fetchOne("1", { internalDate: true });
        facts.firstMailOn = ymd(m?.internalDate);
      }
    } finally { lock.release(); }
  }
  const j = snbJudgeAge(facts, ctx.today);
  if (!j) return;
  if (isFinite(facts.sentEver)) patch.sent_ever = facts.sentEver;
  if (facts.firstMailOn) patch.first_mail_on = facts.firstMailOn;
  if (facts.lastSentOn) patch.last_sent_on = facts.lastSentOn;
  // Only an inbox that has not sent anything through the Sender yet is re-classed.
  if (j.age_class !== b.age_class && !(b.sent_total > 0)) {
    patch.age_class = j.age_class;
    patch.daily_cap = snbClassStart(j.age_class, ctx.settings);
    if (j.age_class !== "aged" && ["active", "ready"].includes(b.state)) {
      patch.state = "warming"; patch.state_since = new Date().toISOString(); patch.warm_days_done = 0; patch.active_days = 0;
      await sb.from("sender_slots").update({ status: "skipped", error: "Inbox moved to warm-up.", done_at: new Date().toISOString() })
        .eq("inbox_id", b.id).eq("status", "due").eq("kind", "cold");
    }
    await note("age_checked", snbName(b) + ": " + j.reason + " Now treated as " +
      (j.age_class === "aged" ? "used for years" : j.age_class === "dormant" ? "old but quiet" : "new") + ".", b.id);
  } else {
    await note("age_checked", snbName(b) + ": " + j.reason, b.id);
  }
}

/** New mail in INBOX: warm notes, bounces, replies, opt-outs. Returning normally means the read worked. */
async function readInbox(client: any, b: Row, ctx: { inboxes: Row[]; dry: boolean; left: () => number }, out: Row, patch: Row, pass: string) {
  const mine = new Set(ctx.inboxes.map((x) => x.email));
  const lock = await client.getMailboxLock("INBOX");
  try {
    const uidNext = Number(client.mailbox?.uidNext ?? 1);
    const seen = Number(b.imap_uid_seen ?? 0);
    // First read of an inbox: start from now, never work through years of old mail.
    if (!seen) { patch.imap_uid_seen = Math.max(0, uidNext - 1); return; }
    if (uidNext - 1 <= seen) return;

    // Gmail answers one command at a time, and a fetch is not over until its loop is: asking for anything
    // else inside the loop (or leaving it early) hangs the connection. So: first only the numbers of the
    // new messages, then the oldest 50 of them in full, and every other command after the loop.
    const fresh: number[] = [];
    for await (const m of client.fetch(`${seen + 1}:*`, { uid: true }, { uid: true })) {
      const u = Number(m.uid);
      if (u > seen) fresh.push(u);   // "n:*" always answers with the newest message, even an old one
    }
    const batch = fresh.sort((x, y) => x - y).slice(0, 50);
    if (!batch.length) return;

    let top = seen;
    const warm: number[] = [];
    const replies: { to: string; subject: string; ref: string }[] = [];
    const kept: { uid: number; from: string; subject: string; kind: string; rough: string }[] = [];
    for await (const m of client.fetch(batch, { uid: true, envelope: true, source: { maxLength: 24_000 } }, { uid: true })) {
      top = Math.max(top, Number(m.uid));
      const raw = m.source ? new TextDecoder().decode(m.source) : "";
      const from = (m.envelope?.from?.[0]?.address ?? "").toLowerCase();
      const subject = String(m.envelope?.subject ?? "");
      // warm mail from one of our own inboxes: read it, star it (after the loop), answer about half
      if (headerOf(raw, "X-Aviance-Warm") || mine.has(from)) {
        warm.push(Number(m.uid));
        if (mine.has(from) && !/^re:/i.test(subject) && rand() < 0.5) replies.push({ to: from, subject, ref: String(m.envelope?.messageId ?? "") });
        continue;
      }
      const kind = snbClassifyReply({ from, subject, text: bodyOf(raw), headers: raw.slice(0, 4000) });
      if (kind === "bounce") {
        // the address that failed is in the notice; try each address in it that is not ours
        const found = new Set((bodyOf(raw).match(/[A-Z0-9._%+'-]+@[A-Z0-9-]+(?:\.[A-Z0-9-]+)+/gi) ?? []).map((a) => a.toLowerCase()));
        for (const a of found) {
          if (mine.has(a) || /mailer-daemon|postmaster|googlemail\.com$/.test(a)) continue;
          const r = await sb.rpc("sender_mark_inbound", { p_inbox: b.id, p_email: a, p_kind: "bounce" });
          if (r.data === true) { out.bounces++; break; }
        }
      } else if (kind === "reply" || kind === "optout") {
        const r = await sb.rpc("sender_mark_inbound", { p_inbox: b.id, p_email: addrOf(from), p_kind: kind });
        if (r.data === true) {
          if (kind === "optout") out.optouts++; else out.replies++;
          // one of our leads wrote: remember which message, its words are fetched after the loop
          if (kept.length < REPLIES_KEPT) kept.push({ uid: Number(m.uid), from: addrOf(from), subject, kind, rough: bodyOf(raw) });
        }
      }
    }
    patch.imap_uid_seen = top;

    // the loop is over: now the mailbox may be asked for more
    if (warm.length) {
      try { await client.messageFlagsAdd(warm, ["\\Seen", "\\Flagged"], { uid: true }); } catch (_) { /* an unstarred warm note is not worth an error */ }
    }
    for (const r of kept) await keepReply(client, b, r, ctx.left);

    // answer the warm notes (SMTP, from this inbox)
    if (!ctx.dry) for (const r of replies.slice(0, 2)) {
      try {
        await withTimeout(transport(b.email, pass).sendMail({
          from: b.display_name ? { name: b.display_name, address: b.email } : b.email, to: r.to,
          subject: "Re: " + r.subject, ...((t) => ({ text: t, html: htmlOf(t) }))(snbWarmReply(rand).body),
          headers: { "X-Aviance-Warm": "1", ...(r.ref ? { "In-Reply-To": r.ref, References: r.ref } : {}) },
        }), SMTP_TIMEOUT_MS, "Gmail");
        out.warm_replies++;
      } catch (_) { /* a missed warm reply is not worth an error */ }
    }
  } finally { lock.release(); }
}

async function readOne(b: Row, ctx: { inboxes: Row[]; dry: boolean; settings: Row; today: string; left: () => number }, out: Row) {
  let pass = "";
  const patch: Row = { last_checked_at: new Date().toISOString() };
  let client: any = null;
  try {
    const sec = await sb.rpc("sender_inbox_secret", { p_id: b.id });
    pass = String(sec.data ?? "");
    if (!pass) return;
    client = await openImap(b.email, pass, ctx.left);

    // Once per inbox: look at what the mailbox really is, and correct the owner's guess.
    if (!b.age_checked_at) {
      patch.age_checked_at = new Date().toISOString();
      try { await judgeAge(client, b, ctx, patch); } catch (_) { /* could not look: the owner's choice stands */ }
    }

    // Warm mail that landed in Spam goes back to the inbox: the strongest "this sender is fine" signal.
    try {
      const lock = await client.getMailboxLock("[Gmail]/Spam");
      try {
        const uids: number[] = ((await client.search({ header: { "x-aviance-warm": "1" } }, { uid: true })) || []).slice(0, 20);
        if (uids.length) {
          // whose mail was it? Landing in Spam here counts against the inbox that sent it.
          const senders: string[] = [];
          for await (const m of client.fetch(uids, { uid: true, envelope: true }, { uid: true })) {
            senders.push(String(m.envelope?.from?.[0]?.address ?? "").toLowerCase());
          }
          await client.messageMove(uids, "INBOX", { uid: true }); out.rescued += uids.length;
          for (const from of senders) {
            const who = ctx.inboxes.find((x) => x.email === from && x.id !== b.id);
            if (!who) continue;
            await note("warm_spam", snbName(who) + ": a warm-up note landed in Spam at " + snbName(b) + " and was moved back.", who.id);
            out.spam_hits = (out.spam_hits ?? 0) + 1;
          }
        }
      } finally { lock.release(); }
    } catch (_) { /* no Spam folder under that name: nothing to rescue */ }

    await readInbox(client, b, ctx, out, patch, pass);

    // the read worked: forget earlier failures, and take down a notice that is no longer true
    if ((b.read_fails ?? 0) !== 0) patch.read_fails = 0;
    if (String(b.last_error ?? "").startsWith(READ_ERROR)) patch.last_error = null;
  } catch (e) {
    const msg = scrub(e, pass);
    // a refused password stops the inbox at once; any other failure is counted, and only shown
    // to the owner when reading has failed several times in a row
    if (refusedPassword(msg)) {
      await sb.from("sender_inboxes").update({ state: "needs_attention", state_since: new Date().toISOString(), last_error: "Google refused the app password." }).eq("id", b.id);
      await note("needs_you", snbName(b) + ": Google refused the app password when reading the inbox. Replace the password to bring it back.", b.id);
    } else {
      patch.read_fails = (b.read_fails ?? 0) + 1;
      if (patch.read_fails >= READ_FAILS_SHOWN) patch.last_error = (READ_ERROR + ": " + msg).slice(0, 480);
    }
    out.read_errors++;
  } finally {
    if (client) {
      try { await withTimeout(client.logout(), 5_000, "Closing"); }
      catch (_) { try { client.close(); } catch (_) { /* already closed */ } }
    }
    try {
      const r = await sb.from("sender_inboxes").update(patch).eq("id", b.id);
      // a database that does not have the failure counter yet must still record that the read happened
      if (r.error && "read_fails" in patch) { delete patch.read_fails; await sb.from("sender_inboxes").update(patch).eq("id", b.id); }
    } catch (_) { /* the next read writes it */ }
  }
}

// ───────────────────────── the tick ─────────────────────────

Deno.serve(async (req) => {
  const started = Date.now();
  if (!(await trusted(req))) return json({ ok: false }, 401);
  const body = await req.json().catch(() => ({}));
  // Proof that the rules running here are the tested ones: the hash must match the test suite's.
  if (body?.selftest === true) {
    const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(snbSelfTest()));
    return json({ ok: true, selftest: [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, "0")).join("") });
  }
  const left = () => BUDGET_MS - (Date.now() - started);
  const out: Row = { ok: true, planned: 0, sent: 0, warm: 0, failed: 0, skipped: 0, rehearsed: 0,
    replies: 0, optouts: 0, bounces: 0, rescued: 0, warm_replies: 0, read_errors: 0 };

  try {
    const { data: settings, error: se } = await sb.from("sender_settings").select("*").eq("id", 1).maybeSingle();
    if (se || !settings) return json({ ok: false, error: "No settings." }, 500);
    if (!settings.enabled) return json({ ok: true, off: true });
    const dry = !!settings.rehearsal || body?.dry === true;
    out.mode = dry ? "rehearsal" : "live";

    const { data: inboxRows } = await sb.from("sender_inboxes").select("*").order("created_at");
    const inboxes: Row[] = inboxRows ?? [];
    const today = snbLocalDay(Date.now(), settings.timezone);

    // 2. once a day. The insert can only succeed once per day (unique index), so two
    //    overlapping ticks cannot both run the review.
    const first = await sb.from("sender_events").insert({ kind: "day_planned", detail: today });
    if (!first.error) {
      await dailyReview(inboxes, settings, today);
      await rotate(inboxes, settings, today, true);
    } else if (inboxes.some((b) => b.state === "ready")) {
      // an inbox was added or handed back during the day: let it take an empty place
      await rotate(inboxes, settings, today, false);
    }
    out.planned = await planMissing(inboxes, settings, today);

    // 3. send
    const { data: messages } = await sb.from("sender_messages").select("id,subject,body").eq("active", true);
    const { data: claims, error: ce } = await sb.rpc("sender_claim_due", { p_limit: SEND_PARALLEL });
    if (ce) throw new Error("Could not take the due sends: " + ce.message);
    const ctx = { inboxes, settings, messages: messages ?? [], today, dry };
    await Promise.all((claims ?? []).map((c: Row) => sendOne(c, ctx, out).catch(async (e) => {
      out.failed++;
      await sb.rpc("sender_mark_unsent", { p_slot: c.slot_id, p_verdict: "temporary", p_error: scrub(e) });
    })));

    // 4. read, while there is time
    const stale = new Date(Date.now() - READ_EVERY_MIN * 60_000).toISOString();
    const toRead = inboxes.filter((b) => POOL.includes(b.state) && (!b.last_checked_at || b.last_checked_at < stale))
      .sort((a, b) => String(a.last_checked_at ?? "").localeCompare(String(b.last_checked_at ?? ""))).slice(0, READ_PER_TICK);
    for (const b of toRead) {
      if (left() < READ_ROOM_MS) break;
      await readOne(b, { inboxes, dry, settings, today, left }, out);
    }
    return json(out);
  } catch (e) {
    return json({ ...out, ok: false, error: scrub(e) }, 500);
  }
});
