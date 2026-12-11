# Sender — Aviance's own outreach engine (spec)

The owner connects any number of his own Gmail inboxes (app passwords), uploads leads, writes
message versions, and a "brain" sends cold email for Aviance itself with no person and no LLM in
the loop. Free Gmail is fragile: the whole design is about not burning inboxes.

Three parts:
1. **Database** (LIVE already, project `zjbxnkpktbghhudjbxhk`; migrations `sender_tables`,
   `sender_functions`). Do not change the schema without telling the lead.
2. **Engine**: `supabase/functions/sender-tick/` (Deno edge function) + `sender-brain.js` (pure,
   shared, unit-tested with `node --test`).
3. **Hub screen**: a new sidebar place **Sender** (`sender.js`, `sender.css`), owner only.

## Research the rules come from
- Free Gmail: 500 recipients / rolling 24h officially; the cold-email safe zone is 10–20 a day.
  Hard ceiling in this system: 20 (DB check), default ceiling 15.
- Bans come from spam complaints, bounces (>2–3%), sudden behaviour change, identical copy,
  bursts. So: slow ramp, random spacing, verified lists, copy variation, plain text, no links
  or images or tracking pixels added by us, stop on reply, honour opt-outs at once.
- Gmail SMTP errors that matter: `535` (bad app password → needs_attention, never retry),
  `550 5.4.5` / "Daily user sending limit exceeded" / `421 4.7.0` / `454 4.7.0` (limit or
  throttle → rest the inbox, halve its cap).
- Supabase edge functions cannot open ports 25 or 587. Use `smtp.gmail.com:465` (implicit TLS)
  and `imap.gmail.com:993`.
- Engagement is the strongest good signal: replies, mail moved out of spam, mail marked
  important. The warm-up circle produces these between the owner's own inboxes.

## Database contract (already live)

`sender_settings` (one row, id=1): enabled (master switch, default false), rehearsal (plan and
claim but never open SMTP), timezone ('America/New_York'), window_start ('09:00'), window_end
('17:00'), active_target (6), reserve_target (3), aged_start (10), dormant_start (3),
new_start (1), ceiling (15, max 20), grow_every_days (7), work_days (6), rest_days (2),
warm_days_new (14), warm_days_dormant (7), min_gap_minutes (12), max_per_domain_day (2),
optout_line, postal_address, updated_at. Owner may SELECT and UPDATE directly.

`sender_inboxes`: id, email (lowercase, unique), display_name, secret_id (Vault), age_class
('aged'|'dormant'|'new'), account_created_on, state
('warming'|'ready'|'active'|'resting'|'paused'|'needs_attention'), state_since, rest_until
(date), daily_cap (0–20), cap_raised_on (date), active_days, warm_days_done, sent_total,
bounce_total, reply_total, warm_sent_total, consecutive_errors, last_error, last_send_at,
last_checked_at, imap_uid_seen, created_at. Owner SELECT only; writes via RPC / engine.

`sender_messages`: id, name, subject, body, active, sent_total, reply_total, created_at,
updated_at. Owner full CRUD directly.

`sender_leads`: id, email (lowercase, unique), first_name, last_name, company, title, website,
custom (jsonb of extra columns), batch, status
('new'|'sending'|'sent'|'replied'|'bounced'|'unsubscribed'|'skipped'), skip_reason, added_at,
sent_at, inbox_id, message_id, smtp_message_id, replied_at, bounced_at. Owner SELECT only.

`sender_slots`: id, inbox_id, day (date in settings.timezone), due_at, kind ('cold'|'warm'),
status ('due'|'claimed'|'sent'|'skipped'|'failed'), lead_id, to_email, subject, error,
claimed_at, done_at. Owner SELECT only.

`sender_suppressions`: email (an address, or '@domain.com'), reason, added_at. Owner
SELECT/INSERT/DELETE.

`sender_events`: id, at, inbox_id, kind, detail — the brain's diary, plain English. Owner SELECT.

Owner RPCs (authenticated + is_admin()):
- `sender_add_inbox(p_email, p_app_password, p_display_name, p_age_class, p_created_on)` → uuid.
  Stores the password in Vault. Re-adding an existing email replaces its password and clears
  needs_attention. Raises plain-English errors (16 letters, etc.). aged → state 'ready' with
  cap aged_start; dormant/new → 'warming' with cap dormant_start/new_start.
- `sender_remove_inbox(p_id)`, `sender_pause_inbox(p_id, p_paused boolean)`.
- `sender_import_leads(p_rows jsonb, p_batch text)` → `{rows, added, duplicates, invalid, suppressed}` (max 5,000 rows a call).
- `sender_clear_unsent_leads(p_batch text default null)` → int.

Engine RPCs (service role only):
- `sender_inbox_secret(p_id)` → the app password.
- `sender_claim_due(p_limit)` → rows `(slot_id, inbox_id, kind, lead_id)`. Atomic: at most one
  slot per inbox, marks slot 'claimed' and (cold) the lead 'sending' with inbox_id and sent_at.
  It also fails claims older than 15 min (never re-sent), drops slots >45 min late, and skips a
  cold slot when no lead is left. Cold slots are only handed out for inboxes in state 'active'.

## The brain (`sender-brain.js`, pure functions, no I/O, no Date.now(): time is passed in)

One file that works both as a classic browser/Node script (functions declared at top level,
no `export` keyword — the hub's test rig loads files as scripts; see how tests load other
files) and in Deno. For Deno the edge function reads it with a tiny wrapper: keep a copy step
or `// deno` shim in `supabase/functions/sender-tick/brain.ts` that is GENERATED from
sender-brain.js by a test-enforced rule (a test asserts the two bodies are identical apart
from the export line). All globals prefixed `sb` are taken by supabase client in the hub —
use prefix `snb` for the brain.

Functions (names are the contract with the edge function and tests):

- `snbLocalDay(nowMs, tz)` → 'YYYY-MM-DD' in tz. `snbWindowUtc(day, tz, startHHMM, endHHMM)` →
  `{startMs, endMs}` (DST-correct; use Intl.DateTimeFormat, test across the March and November
  US changes).
- `snbNextCap(inbox, settings, yesterday)` → `{cap, raised, reason}` where yesterday =
  `{coldPlanned, coldSent, hardBounces, limitHit}`. Rules:
  - limitHit or bounce trouble → handled by health, not here.
  - cap < 10 (the ramp): +1 a day, only if yesterday the inbox sent at least 80% of what was
    planned (or nothing was planned because it was not active → no change).
  - cap ≥ 10: +1 only when `today - cap_raised_on >= grow_every_days`, up to `settings.ceiling`.
  - never above settings.ceiling, never above 20, never below 1.
- `snbHealth(inbox, recent)` → `{action: 'ok'|'rest'|'needs_attention', cap, restDays, reason}`.
  recent = `{sent40, bounced40, limitHit, authFailed, consecutiveErrors}`.
  - authFailed → needs_attention (no retry).
  - limitHit → rest for 2×rest_days, cap = max(class start, floor(cap/2)).
  - bounced40/sent40 > 0.05 with sent40 ≥ 10 → same as limitHit ("too many bounces").
  - consecutiveErrors ≥ 3 (non-auth) → rest for rest_days.
- `snbRotate(inboxes, settings, today)` → list of `{id, state, rest_until, active_days, reason}`
  changes. Rules, in order:
  1. warming inbox whose warm_days_done ≥ warm_days for its class → 'ready'.
  2. resting inbox whose rest_until ≤ today → 'ready'.
  3. active inbox with active_days ≥ work_days → 'resting' for rest_days, BUT only if a ready
     inbox exists to take its place (never shrink the active set just to rest). Longest-working
     first.
  4. fill the active set up to active_target from 'ready', longest-rested (oldest state_since)
     first; aged before dormant before new when tied.
  5. paused and needs_attention are never touched.
  Reserves are simply the ready + warming inboxes; if ready+warming < reserve_target emit an
  advisory (returned separately as `advice: string[]`, e.g. "Add 2 more inboxes to keep 3 in
  reserve.").
- `snbPlanDay(inbox, settings, day, nowMs, rand)` → array of `{due_at, kind}` for that inbox.
  - cold slots only when state 'active': n = daily_cap. If planning mid-window, scale n by the
    share of the window that is left (floor), so a late start never causes a burst.
  - times: split the remaining window into n equal buckets and pick a random instant in each
    (this spreads the day and still looks random); enforce min_gap_minutes between neighbours;
    add second-level jitter so nothing lands on :00.
  - warm slots: warming → min(2 + warm_days_done, 8) a day; ready/resting → 3; active → 2.
    Warm window is 08:00–20:00 in tz. Needs at least 2 inboxes in the pool, else none.
  - `rand` is an injected () => [0,1) so tests are deterministic.
- `snbRender(template, lead, rand)` → `{subject, body}`: spintax `{a|b|c}` (nested allowed),
  variables `{{first_name}}`, `{{last_name}}`, `{{company}}`, `{{title}}`, `{{website}}`,
  `{{anything in lead.custom}}`, with fallbacks `{{first_name|there}}`. A variable that is empty
  with no fallback makes the render return `{skip: 'missing first_name'}` so a broken
  "Hi ," never goes out. Collapse the blank line a removed variable leaves. Trim.
- `snbFooter(settings)` → the opt-out line, plus the postal address when set.
- `snbClassifyReply({from, subject, text})` → 'bounce' | 'optout' | 'auto' | 'reply'.
  bounce: from mailer-daemon/postmaster or subject "Delivery Status Notification"/"Undeliverable"
  etc. auto: Auto-Submitted / out-of-office subjects. optout: first 300 chars of the reply (above
  the quoted text) match unsubscribe / remove me / stop emailing / not interested / "no" alone.
- `snbSmtpVerdict(err)` → 'auth' | 'limit' | 'recipient' | 'temporary' from an SMTP error
  (code + response text). recipient = 550 5.1.1 / 553 etc. (the lead bounces, the inbox is fine).
- `snbWarmText(rand)` → `{subject, body}` from a list of at least 25 short, ordinary,
  human-sounding work notes (no marketing words, no links). And `snbWarmReply(rand)`.

## The engine (`supabase/functions/sender-tick/index.ts`)

- `verify_jwt` false; requires header `x-aviance-secret` equal to rpc `aviance_webhook_secret()`
  (copy the pattern in supabase/functions/attendance-tick). Otherwise 401, nothing else.
- Called every 2 minutes by pg_cron (the lead adds the cron job). Budget 50 s. Body may carry
  `{dry: true}` to report what it would do without sending (also when settings.rehearsal).
- Each tick, in this order:
  1. Read settings. If not enabled → return `{ok:true, off:true}` (do nothing at all).
  2. **New day?** For `today = snbLocalDay(now, tz)`: if no `sender_events` row of kind
     'day_planned' with detail starting `today`, run the daily brain once (guard with an insert
     that can only succeed once — add a unique partial index if needed and tell the lead, or use
     an advisory lock): for each inbox compute yesterday's numbers from sender_slots, apply
     snbHealth, snbNextCap, increment warm_days_done for warming inboxes and active_days for
     active ones, then snbRotate, write the changes + one plain-English sender_events row per
     change ("aviance.sales moved to rest for 2 days; aviance.hq took its place."), then
     snbPlanDay for every inbox and insert the slots. Also plan when an inbox has no slots for
     today (added or resumed mid-day).
  3. **Send**: `sender_claim_due(4)`. For each claim, in parallel (max 4): fetch the secret,
     build the message, send over SMTP 465 with nodemailer (`npm:nodemailer`), 25 s timeout.
     - cold: pick a random active message, snbRender; if skip → mark slot 'skipped' with the
       reason and put the lead back to 'new' ONLY if another active message could render it,
       else lead 'skipped' with skip_reason. Plain text only. From: `"Display Name" <email>`.
       Headers: `List-Unsubscribe: <mailto:INBOX?subject=unsubscribe>`. Body = rendered body +
       blank line + snbFooter. On success: slot 'sent', lead 'sent' + message_id +
       smtp_message_id, inbox sent_total+1, last_send_at, consecutive_errors 0, message
       sent_total+1.
     - warm: pick another pool inbox (state warming/ready/active/resting) at random, send
       snbWarmText with header `X-Aviance-Warm: 1`. slot 'sent', warm_sent_total+1.
     - failure: use snbSmtpVerdict. auth → inbox needs_attention + event + skip its due slots.
       limit → apply snbHealth rest + event + skip its due slots; the lead goes back to 'new'.
       recipient → lead 'bounced', inbox bounce_total+1, slot 'failed'. temporary → slot
       'failed', lead back to 'new', consecutive_errors+1.
     - In rehearsal/dry mode: do everything except open SMTP; mark slots 'skipped' with error
       'Rehearsal: would have sent to X' and put leads back to 'new'.
  4. **Read** (time permitting, at most 3 inboxes a tick, least recently checked first, each
     inbox at most every 20 minutes): IMAP 993 with imapflow (`npm:imapflow`), 15 s timeout
     each, failures isolated and recorded in last_error but never changing state except auth.
     - INBOX messages with UID > imap_uid_seen (cap 50): classify with snbClassifyReply.
       bounce → find the failed address in the body, mark that lead 'bounced', bounce_total+1.
       reply/optout from an address in sender_leads → lead 'replied' (+ replied_at,
       reply_total+1 on inbox and message); optout also inserts into sender_suppressions and
       sets lead 'unsubscribed'. Leave lead mail unread so the owner sees it.
     - Warm mail (header X-Aviance-Warm) in INBOX: mark read, flag \Flagged, and for roughly
       1 in 2 send a snbWarmReply back (In-Reply-To set). Warm mail in `[Gmail]/Spam`: move to
       INBOX first ("not spam") — this is the single most valuable warm-up action.
     - Update imap_uid_seen, last_checked_at.
  5. Return a small JSON report (counts only; never an address or a secret unless the caller
     is trusted — it always is here, since untrusted callers got 401).
- Never log the app password. Never put it in an error string.
- Idempotent everywhere: a slot is claimed before sending, a claimed slot is never re-sent.

## The hub screen (`sender.js`, `sender.css`; prefix `sn`; owner only)

Follow the house style exactly: read live.js, settings.js, drafts.js and index.html first
(views map, navItems, CMDK_SCREENS, RENDER_HOOKS/FORGET_HOOKS, script tags, package.json
"check"), and tests/app.test.mjs (sidebar order, counts, icons unique, labels match
/^[A-Z][a-z]+$/). Supabase client global is `sb`. Use coreOk/coreErr/coreEsc/coreAttr.
Plain English, no jargon, no emojis, no invented numbers (an unknown figure is a dash).

**The owner sees this screen as "Outreach"** (sidebar label, title, ⌘K, every on-screen
sentence). The route id `sender`, the file names, `viewSender`, the `sn` prefix and every
`sender_*` database name are unchanged.

Sidebar: `{view:'sender', label:'Outreach'}` after Prospects, owner only, its own icon, badge =
number of inboxes in needs_attention (tone red, title "inbox needs you"/"inboxes need you").
Route `#sender`. In ⌘K as 'Outreach'.

The screen is a status strip that is always there, then ONE tab at a time:

- **Status strip**: On / Off switch (a confirm when turning on says how many emails a day it
  will send, and that they are real), the Rehearsal checkbox, today's numbers (sent, replies,
  bounces), and one line of state ("Sending 9am–5pm New York time, every day" / "Off — nothing
  is being sent"). Red warning lines only when something is missing: no inboxes, no active
  message, no leads waiting, postal address empty (CAN-SPAM).
- **Tabs** (`SN_TABS`, chosen tab in `sn.tab`, reset by `snBlank()`): Emails (default) ·
  Inboxes · Leads · Message · Settings. Every host is always in the page (`SN_HOSTS`,
  `SN_PANES`); a tab only hides the panes that are not its own (`hidden`), so the 30-second
  repaint works on every tab and never moves the owner or redraws a form being typed in.
  1. **Emails**: *Replies* from `sender_replies` (who, subject, when, which inbox, an
     "Asked to stop" badge for opt-outs, the body; unread ones marked, and opening one writes
     `seen_at`) and *Sent* from `sender_slots` (status sent, kind cold; `body` may be null on
     older rows). Newest first, 200 each. These two reads run apart from the rest and a failure
     is an empty list (Sent is retried once without `body`), because the table and the column
     come from a later migration.
  2. **Inboxes**: table (email, state chip, cap today, sent today, sent total, replies,
     bounces, last error), grouped "Active (n of target)", "In reserve", "Resting", "Needs
     you", "Paused". Row actions: Pause / Resume, Replace password, Remove (confirm).
     "Add an inbox" form: email, From name, app password (type=password, never echoed, cleared
     after submit) and the 3-step app-password note. The account's age is no longer asked: the
     engine works it out from the mailbox, and a new inbox is added with
     `p_age_class: 'dormant'`, `p_created_on: null` (replacing a password keeps the inbox's own).
  3. **Leads**: counts by status; "Add leads" = paste CSV or pick a .csv file (parsed in the
     browser), list name, preview of the first 5 rows and the column mapping, import in chunks
     of 1,000 via sender_import_leads with totals. The latest 50 leads, and "Remove unsent
     leads" (confirm).
  4. **Message**: list with active toggle, sent and reply counts; add / edit form; a live
     preview rendered with snbRender against a sample lead; warnings (links, more than 120
     words, ALL CAPS subject, spam words), never blocks.
  5. **Settings**: *Rules* (the settings form, validated against the DB ranges), the
     *Do-not-email list* (add an address or @domain, list, remove), and *Activity* (the latest
     40 sender_events, newest first).

Re-read every 30 s while open (stop when the screen is left; see live.js for the pattern).
Tests: `tests/sender.test.mjs` (screen: rendering each section from fixture data, CSV parser
incl. quoted commas and header mapping, add-inbox form never keeps the password in state or
DOM after submit, warnings) and `tests/sender-brain.test.mjs` (every brain rule above, DST
days, determinism with injected rand, 10,000-run property checks: never more than cap slots,
never outside the window, gaps ≥ min_gap, never above ceiling). Update tests/app.test.mjs for
the new sidebar place. `npm run check` and `npm test` must pass with 0 failures.

## Out of scope for v1 (say so in the screen's help text where relevant)
Follow-up emails (one email per lead), open/click tracking (deliberately none), non-Gmail
providers, lead verification (the owner must upload verified lists; the screen says so).
