-- No phone alerts (round 16). Paste all of this into the SQL editor and press Run once.
--   Stops the every-minute call to the owner-alerts edge function, drops the phone-only
--   settings (quiet hours, digest, caps), and marks alerts 'raised' (shown in the hub) instead
--   of 'queued' for a phone that no longer exists. Alerts keep showing on the Live screen and
--   as laptop notifications, exactly as before.
-- It is supabase/migrations/20261216_no_phone_alerts.sql, in one transaction.
-- If anything does not match what is live, the whole run stops and nothing changes.
-- Safe to run twice. The last result is the proof: one row, every column true.
begin;
-- =====================================================================================
-- 20261216  No phone alerts. Alerts live in the hub only.
--
--   The owner does not want alerts on his phone. What stays:
--     * public.owner_alerts      — every alert, one row each (the Live screen's "Alerts today"
--                                   list, and notify.js's laptop notifications over realtime)
--     * public.notify_owner()    — the one way an alert is raised (every trigger calls it)
--     * public.owner_alert_kinds — kind, label, mode (instant|digest|off), skip_own, source:
--                                   notify_owner still reads mode = 'off' and skip_own
--     * public.owner_alerts_scan() and its hourly job 'aviance-owner-scan' (raises
--       month_at_risk / needs_answer, and sweeps rows older than 30 days)
--
--   What goes (the phone sender and the rules only it read):
--     1. the pg_cron job 'aviance-owner-alerts' (it called the owner-alerts edge function every
--        minute; that function is deleted from the repo and is to be deleted in Supabase)
--     2. public.owner_alert_settings (quiet hours, digest time, caps, pause): read by nothing
--        but the owner-alerts function
--     3. owner_alert_kinds.wake, .hour_cap, .fresh_minutes: read by nothing but that function
--     4. "queued" for ever: no sender is left, so a new alert is 'raised' (shown in the hub)
--        and the 71 rows that waited for a phone become 'raised' too
--     5. notify_owner: a repeat of the same alert (same dedupe key) now always takes the latest
--        words; before, only a row still waiting for the phone did, which was every row
--     6. owner_alerts_scan: the step that put stuck 'sending' rows back in the phone queue
--
--   Proven read-only on the live database before this was written: no function, view, policy
--   or trigger reads owner_alert_settings, and only notify_owner reads owner_alert_kinds (mode,
--   skip_own). The texts patched below were each found exactly once in the live functions.
--
--   Kept on purpose (old browser tabs still select them until they reload): the columns
--   owner_alerts.mode, sent_at, sent_in, channel, attempts, error.
--
--   Safe to run twice. If a patched function does not look as expected, it stops and nothing
--   changes.
-- =====================================================================================

create or replace function pg_temp.patch_fn(p_fn regprocedure, p_old text, p_new text)
returns void language plpgsql as $p$
declare src text; n int;
begin
  src := pg_get_functiondef(p_fn);
  if position(p_new in src) > 0 then return; end if;          -- already done
  n := (length(src) - length(replace(src, p_old, ''))) / greatest(length(p_old), 1);
  if n <> 1 then
    raise exception 'Stopped, nothing changed: % did not look as expected (found the text % times): %', p_fn, n, left(p_old, 90);
  end if;
  execute replace(src, p_old, p_new);
end $p$;

-- 1. the every-minute call to the phone sender
select cron.unschedule(jobid) from cron.job where jobname = 'aviance-owner-alerts';

-- 2. the phone's clock: quiet hours, digest, caps
drop table if exists public.owner_alert_settings;

-- 3. the per-kind phone rules
alter table public.owner_alert_kinds drop column if exists wake;
alter table public.owner_alert_kinds drop column if exists hour_cap;
alter table public.owner_alert_kinds drop column if exists fresh_minutes;

-- 4. an alert is raised, not queued for a phone
alter table public.owner_alerts drop constraint if exists owner_alerts_status_check;
alter table public.owner_alerts add constraint owner_alerts_status_check
  check (status in ('raised', 'queued', 'sending', 'sent', 'digested', 'failed', 'off'));
alter table public.owner_alerts alter column status set default 'raised';
update public.owner_alerts set status = 'raised' where status in ('queued', 'sending');

comment on table public.owner_alerts is
  'Every alert for the owner, raised by notify_owner(). Shown in the hub only: the Live screen lists today''s, notify.js pops each new one up on the laptop. Kept 30 days.';

-- 5. a repeat takes the latest words (also re-creates the function after step 3)
select pg_temp.patch_fn('public.notify_owner(text,text,text,text,boolean)',
$o$         text    = case when a.status = 'queued' then excluded.text else a.text end$o$,
$n$         text    = excluded.text$n$);

comment on function public.notify_owner(text, text, text, text, boolean) is
  'Raise one alert for the owner (a row in owner_alerts, shown in the hub). Never raises. Kinds: owner_alert_kinds (mode off switches one off; skip_own skips the owner''s own actions).';

-- 6. nothing is ever 'sending' any more
select pg_temp.patch_fn('public.owner_alerts_scan()',
$o$  update public.owner_alerts set status = case when kind = 'digest' then 'failed' else 'queued' end,
         sent_in = null
   where status = 'sending' and last_at < now() - interval '10 minutes';
  get diagnostics n_back = row_count;

$o$,
$n$  -- (step removed 2026-12-16: alerts are never sent anywhere, so nothing is stuck 'sending')

$n$);

commit;

-- ── proof ───────────────────────────────────────────────────────────────────
select
  not exists (select 1 from cron.job where jobname = 'aviance-owner-alerts')            as phone_job_gone,
  exists (select 1 from cron.job where jobname = 'aviance-owner-scan')                  as scan_job_kept,
  to_regclass('public.owner_alert_settings') is null                                    as settings_gone,
  (select count(*) from information_schema.columns where table_schema = 'public'
      and table_name = 'owner_alert_kinds' and column_name in ('wake', 'hour_cap', 'fresh_minutes')) = 0
                                                                                        as phone_rules_gone,
  to_regclass('public.owner_alerts') is not null
    and to_regprocedure('public.notify_owner(text,text,text,text,boolean)') is not null as alerts_kept,
  not exists (select 1 from public.owner_alerts where status in ('queued', 'sending'))  as nothing_queued,
  (select column_default from information_schema.columns where table_schema = 'public'
      and table_name = 'owner_alerts' and column_name = 'status') = '''raised''::text'  as new_rows_raised,
  position('text    = excluded.text' in pg_get_functiondef('public.notify_owner(text,text,text,text,boolean)'::regprocedure)) > 0
                                                                                        as notify_owner_patched,
  position('sent_in' in pg_get_functiondef('public.owner_alerts_scan()'::regprocedure)) = 0
                                                                                        as scan_patched;
