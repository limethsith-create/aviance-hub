// Aviance OS — attendance-tick. Runs every 5 minutes (cron job aviance-attendance).
//
// For every call the hub made a Google Meet for:
//   before it (within 26 hours): did the guest accept the invite?
//   after it (10 minutes to 2 days on): who joined the Meet, and for how long?
// It asks the Attendance script inside aviancelk@gmail.com (google-scripts/attendance),
// and hands the answer to attendance_save(), which keeps it on the booking or meeting and
// tells the owner. Nothing is marked held or no-show here: the owner does that.
//
// Secrets (Supabase > Edge Functions > Secrets), never in this file:
//   ATTENDANCE_SCRIPT_URL  the Attendance script's web app address
//   APPS_SCRIPT_SECRET     the shared phrase (the same one the mail script uses)
// Without the address it does nothing and says so.
//
// Who may call it: only a caller with the x-aviance-secret header (the cron job).
import { createClient } from "jsr:@supabase/supabase-js@2";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});
const SCRIPT_URL = (Deno.env.get("ATTENDANCE_SCRIPT_URL") ?? "").trim();
const SCRIPT_SECRET = (Deno.env.get("APPS_SCRIPT_SECRET") ?? "").trim();
const TIMEOUT_MS = 30_000;
const BUDGET_MS = 45_000;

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

// deno-lint-ignore no-explicit-any
type Due = Record<string, any>;

async function ask(c: Due): Promise<Record<string, unknown>> {
  try {
    const r = await fetch(SCRIPT_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({
        secret: SCRIPT_SECRET, phase: c.phase, meetLink: c.meet_link, eventId: c.event_id,
        guestEmail: c.guest_email, startsAt: c.starts_at, minutes: c.minutes,
      }),
      redirect: "follow",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = await r.text();
    try { return JSON.parse(text); }
    catch { return { ok: false, error: "The attendance script did not answer properly (" + r.status + ")." }; }
  } catch (e) {
    return { ok: false, error: "The attendance script could not be reached: " + String((e as Error)?.message ?? e).slice(0, 160) };
  }
}

Deno.serve(async (req) => {
  if (!(await trusted(req))) return Response.json({ ok: true });
  if (!SCRIPT_URL || !SCRIPT_SECRET) {
    return Response.json({ ok: true, skipped: "ATTENDANCE_SCRIPT_URL or APPS_SCRIPT_SECRET is not set yet" });
  }
  const started = Date.now();
  const { data, error } = await sb.rpc("attendance_due", { p_limit: 25 });
  if (error) return Response.json({ ok: false, error: error.message }, { status: 500 });
  const done: unknown[] = [];
  for (const c of (data ?? []) as Due[]) {
    if (Date.now() - started > BUDGET_MS) break;
    const a = await ask(c);
    if (!a.ok) {
      // the script itself failed: keep the call open, try again next tick
      await sb.rpc("attendance_save", { p_kind: c.kind, p_id: c.id,
        p_result: { phase: c.phase, status: c.phase === "after" ? "checking" : null, note: String(a.error ?? "") } });
      done.push({ id: c.id, error: a.error });
      continue;
    }
    const saved = await sb.rpc("attendance_save", { p_kind: c.kind, p_id: c.id, p_result: { ...a, phase: c.phase } });
    done.push({ id: c.id, phase: c.phase, status: a.status, rsvp: a.rsvp, saved: saved.error ? saved.error.message : "ok" });
  }
  return Response.json({ ok: true, checked: done });
});
