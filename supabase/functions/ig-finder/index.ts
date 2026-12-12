// ig-finder: fills the Instagram pool by itself, once a day.
//
// The database's timer wakes this every fifteen minutes. Each time it does ONE
// of two small things and returns:
//
//   1. If a search is running, ask the search service whether it has finished.
//      When it has, read the profiles, keep the ones brain.ts says are the owner
//      of a US staffing agency on their own account, and add them to the pool.
//   2. Otherwise, if no search was started today and the pool is running low,
//      start one: four phrases, a capped number of results.
//
// It never signs in to Instagram and never sends anything. It reads public
// profiles through Apify, with the owner's own Apify key (the APIFY_TOKEN
// secret), and writes rows to ig_prospects. The key is read from the
// environment, sent only to api.apify.com, and never logged or stored.
//
// Only the database's timer may call it: the request must carry the same
// secret the other timers use.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { igfTermsFor, igfPick, igfSelfTest } from "./brain.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const sb = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });

const ACTOR = "apify~instagram-search-scraper";
const API = "https://api.apify.com/v2";
const TERMS_PER_RUN = 4;
const KEEP_MAX = 80;            // the most people one search may add
const GIVE_UP_MIN = 45;         // a search still running after this is dropped
const TZ = "America/New_York";

type Row = Record<string, any>;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function scrub(e: unknown, secret: string): string {
  let t = String((e as any)?.message ?? e ?? "").replace(/\s+/g, " ").trim();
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

function nyDay(ms: number): string {
  const p = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
  return p.slice(0, 10);
}

async function tell(kind: string, text: string, day: string) {
  try { await sb.rpc("notify_owner", { p_kind: kind, p_text: text, p_link: "#instagram", p_dedupe: kind + ":" + day, p_count: false }); }
  catch (_) { /* an alert that did not queue must not stop the finder */ }
}

async function apify(path: string, token: string, init?: RequestInit): Promise<{ status: number; body: any }> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 25_000);
  try {
    const res = await fetch(API + path, {
      ...init, signal: ctl.signal,
      headers: { ...(init?.headers ?? {}), Authorization: "Bearer " + token, "Content-Type": "application/json" },
    });
    let body: any = null;
    try { body = await res.json(); } catch (_) { body = null; }
    return { status: res.status, body };
  } finally { clearTimeout(timer); }
}

/** What an Apify refusal means, in a sentence the owner can act on. */
function refusal(status: number, body: any): string {
  const said = String(body?.error?.message ?? "").slice(0, 160);
  if (status === 401 || status === 403) return "Apify did not accept the key. Check the APIFY_TOKEN secret in Supabase.";
  if (status === 402) return "The Apify account is out of credit. Add credit, or wait for next month's free credit.";
  if (status === 404) return "Apify could not find the Instagram search tool.";
  if (status === 429) return "Apify says too many requests. It will try again tomorrow.";
  return "Apify answered " + status + (said ? ": " + said : ".");
}

async function finish(run: Row, patch: Row) {
  await sb.from("ig_finder_runs").update({ ...patch, finished_at: new Date().toISOString() }).eq("id", run.id);
}

/** A search is out: has it come back? */
async function collect(run: Row, token: string, day: string) {
  const ageMin = (Date.now() - Date.parse(run.started_at)) / 60000;
  if (!token) { await finish(run, { status: "failed", note: "The Apify key was removed before the search finished." }); return { ok: true, failed: true }; }
  const st = await apify("/actor-runs/" + encodeURIComponent(run.apify_run_id), token);
  if (st.status !== 200) {
    if (ageMin > GIVE_UP_MIN) { await finish(run, { status: "failed", note: refusal(st.status, st.body) }); return { ok: true, failed: true }; }
    return { ok: true, waiting: true };
  }
  const state = String(st.body?.data?.status ?? "");
  if (state === "READY" || state === "RUNNING") {
    if (ageMin > GIVE_UP_MIN) {
      try { await apify("/actor-runs/" + encodeURIComponent(run.apify_run_id) + "/abort", token, { method: "POST" }); } catch (_) { /* best effort */ }
      await finish(run, { status: "failed", note: "The search took too long and was stopped." });
      return { ok: true, failed: true };
    }
    return { ok: true, waiting: true };
  }
  if (state !== "SUCCEEDED") {
    await finish(run, { status: "failed", note: "The search ended as " + state.toLowerCase().replace(/[^a-z-]/g, "") + "." });
    await tell("ig_finder_fail", "The Instagram finder's search did not finish today. It will try again tomorrow.", day);
    return { ok: true, failed: true };
  }
  const dataset = String(st.body?.data?.defaultDatasetId ?? run.dataset_id ?? "");
  const items = await apify("/datasets/" + encodeURIComponent(dataset) + "/items?clean=true&format=json&limit=300", token);
  if (items.status !== 200 || !Array.isArray(items.body)) {
    await finish(run, { status: "failed", note: refusal(items.status, items.body) });
    return { ok: true, failed: true };
  }
  const rows: Row[] = items.body;
  const picks: Row[] = igfPick(rows, KEEP_MAX);
  let added = 0;
  if (picks.length) {
    const { data, error } = await sb.from("ig_prospects").upsert(picks, { onConflict: "handle", ignoreDuplicates: true }).select("id");
    if (error) { await finish(run, { status: "failed", found: rows.length, kept: picks.length, note: "Could not save the people: " + scrub(error, token) }); return { ok: false }; }
    added = (data ?? []).length;
  }
  await finish(run, { status: "done", found: rows.length, kept: picks.length, added,
    note: added ? "" : (picks.length ? "Everybody found was already on the list." : "Nobody in this search read as an owner.") });
  return { ok: true, done: true, found: rows.length, kept: picks.length, added };
}

/** No search is out. Start today's, if one is due. */
async function start(settings: Row, token: string, day: string) {
  const { data: today } = await sb.from("ig_finder_runs").select("id").eq("day", day).limit(1);
  if ((today ?? []).length) return { ok: true, done_today: true };
  const pool = await sb.from("ig_prospects").select("id", { count: "exact", head: true }).eq("status", "new");
  if ((pool.count ?? 0) >= Number(settings.finder_min_pool ?? 60)) return { ok: true, pool_full: true };
  if (!token) {
    await tell("ig_finder_key", "The Instagram finder needs your Apify key before it can find people. Add it in Supabase as the secret APIFY_TOKEN.", day);
    return { ok: true, needs_key: true };
  }
  const { count: runsSoFar } = await sb.from("ig_finder_runs").select("id", { count: "exact", head: true });
  const terms: string[] = igfTermsFor(runsSoFar ?? 0, TERMS_PER_RUN);
  const perDay = Math.max(20, Math.min(Number(settings.finder_results_per_day ?? 100), 250));
  const perTerm = Math.max(5, Math.min(Math.floor(perDay / TERMS_PER_RUN), 60));
  // maxItems is the bill's ceiling: Apify charges per result and stops at this number
  const res = await apify("/acts/" + ACTOR + "/runs?maxItems=" + perDay, token, {
    method: "POST",
    body: JSON.stringify({ search: terms.join(", "), searchType: "user", searchLimit: perTerm }),
  });
  if (res.status !== 201 && res.status !== 200) {
    const why = refusal(res.status, res.body);
    await sb.from("ig_finder_runs").insert({ day, terms: terms.join(", "), status: "failed", note: why, finished_at: new Date().toISOString() });
    await tell("ig_finder_fail", "The Instagram finder could not search today. " + why, day);
    return { ok: true, failed: true };
  }
  const runId = String(res.body?.data?.id ?? "");
  if (!runId) {
    await sb.from("ig_finder_runs").insert({ day, terms: terms.join(", "), status: "failed", note: "Apify started nothing.", finished_at: new Date().toISOString() });
    return { ok: true, failed: true };
  }
  await sb.from("ig_finder_runs").insert({ day, terms: terms.join(", "), apify_run_id: runId, dataset_id: String(res.body?.data?.defaultDatasetId ?? "") || null, status: "running" });
  return { ok: true, started: true, terms };
}

Deno.serve(async (req) => {
  if (!(await trusted(req))) return json({ ok: false }, 401);
  const token = (Deno.env.get("APIFY_TOKEN") ?? "").trim();
  const asked = await req.json().catch(() => ({}));
  if (asked?.selftest === true) {
    // proves the judge that is running is the tested one, and says whether a key is set (never what it is)
    const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(igfSelfTest()));
    return json({ ok: true, selftest: [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, "0")).join(""), has_key: !!token });
  }
  try {
    const { data: settings, error } = await sb.from("ig_settings").select("*").eq("id", 1).maybeSingle();
    if (error || !settings) return json({ ok: false, error: "No settings." }, 500);
    if (!settings.enabled || !settings.finder_enabled) return json({ ok: true, off: true });
    const day = nyDay(Date.now());
    const { data: out } = await sb.from("ig_finder_runs").select("*").eq("status", "running").order("id", { ascending: false }).limit(1);
    const run = (out ?? [])[0];
    return json(run ? await collect(run, token, day) : await start(settings, token, day));
  } catch (e) {
    return json({ ok: false, error: scrub(e, token) }, 500);
  }
});
