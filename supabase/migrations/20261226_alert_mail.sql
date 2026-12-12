-- 20261226_alert_mail.sql — outreach alerts, emailed to an address the owner chooses.
--
-- Why: the owner wants his phone to buzz when outreach needs him (somebody replied to a
-- cold email, a Facebook lead came in, today's Instagram list is ready). Phone messages were
-- removed on purpose (20261216_no_phone_alerts.sql); email is the way back in, because the
-- Gmail app can buzz for one label. Every alert email's subject starts with "Aviance Alert",
-- so one Gmail filter catches them all.
--
-- How it fits together
--   anything that matters    ->  public.notify_owner(...)          (unchanged: one row in owner_alerts)
--   pg_cron, every minute    ->  edge function alert-mail          (supabase/functions/alert-mail)
--   alert-mail               ->  owner_alert_mail_claim()          (takes the rows not mailed yet)
--                            ->  one of the owner's own Gmail inboxes (the Sender's, read from Vault)
--                            ->  owner_alert_mail_done() / owner_alert_mail_unclaim()
--
-- Nothing here changes notify_owner, the hub's alert list or the laptop notifications.
-- Nothing here touches sender-tick. No password, key or address is written in this file.
--
-- Safe to run twice: tables and columns are `if not exists`, functions `or replace`, the
-- trigger and policies are dropped first, seed rows never overwrite a value that was changed.
--
-- ORDER FOR WHOEVER APPLIES THIS
--   1. Run parts 1 to 6 (everything above the line "PART 7").
--   2. Deploy the edge function with verify_jwt OFF (it checks x-aviance-secret itself):
--          supabase functions deploy alert-mail --no-verify-jwt
--   3. Only then run PART 7 (the every-minute timer). Before step 2 it would call a function
--      that is not there.

-- ═════════════════════════════════════════════════════════════════════════════
-- PART 1. The owner's choice: on or off, which address, how much
-- ═════════════════════════════════════════════════════════════════════════════
-- One row. Off until the owner turns it on in the hub, so applying this file mails nobody.
-- scope 'outreach' = email replies, Instagram and Facebook only; 'all' = every alert the hub
-- raises. last_sent_at / last_error are written by the edge function so the hub can say
-- "last sent 3 minutes ago" or what went wrong, in a sentence.
create table if not exists public.owner_alert_mail (
  id            integer primary key default 1 check (id = 1),
  enabled       boolean not null default false,
  email         text not null default ''
                check (email = '' or (char_length(email) <= 254 and email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$')),
  scope         text not null default 'outreach' check (scope in ('outreach', 'all')),
  last_sent_at  timestamptz,
  last_error    text not null default '' check (char_length(last_error) <= 300),
  last_error_at timestamptz,          -- when it last went wrong: the claim waits a few minutes after this
  updated_at    timestamptz not null default now(),
  -- it cannot be on with nowhere to send to
  constraint owner_alert_mail_needs_address check (not enabled or email <> '')
);
insert into public.owner_alert_mail (id) values (1) on conflict (id) do nothing;

alter table public.owner_alert_mail enable row level security;

-- Only the owner (public.is_admin(), the same test sender_replies and ig_settings use) may
-- read or change it. The edge function reads it as the service role, which needs no policy.
-- No insert or delete policy: the one row is seeded above and stays.
drop policy if exists "owner reads alert mail" on public.owner_alert_mail;
create policy "owner reads alert mail" on public.owner_alert_mail
  for select to authenticated using (public.is_admin());
drop policy if exists "owner changes alert mail" on public.owner_alert_mail;
create policy "owner changes alert mail" on public.owner_alert_mail
  for update to authenticated using (public.is_admin()) with check (public.is_admin());

revoke all on public.owner_alert_mail from anon;
-- Said out loud rather than left to the project's defaults: a signed-in person may ask (the
-- policies above then let only the owner through), and the edge function may read.
grant select, update on public.owner_alert_mail to authenticated;
grant select on public.owner_alert_mail to service_role;

-- ═════════════════════════════════════════════════════════════════════════════
-- PART 2. Which alerts have been emailed
-- ═════════════════════════════════════════════════════════════════════════════
-- mailed_at is null until the alert has been handed to an email. It is separate from the old
-- sent_at (which meant "reached the phone" and is kept only for old browser tabs).
alter table public.owner_alerts add column if not exists mailed_at timestamptz;

-- The claim looks only at rows not mailed yet; this keeps that look small however long the
-- history grows. (An index cannot say "the last two hours", so it is "not mailed", by time.)
create index if not exists owner_alerts_unmailed on public.owner_alerts (created_at) where mailed_at is null;
-- The hourly ceiling counts rows mailed in the last hour.
create index if not exists owner_alerts_mailed on public.owner_alerts (mailed_at) where mailed_at is not null;

-- ═════════════════════════════════════════════════════════════════════════════
-- PART 3. A new alert: somebody replied to a cold email
-- ═════════════════════════════════════════════════════════════════════════════
-- sender-tick stores what a lead wrote in public.sender_replies
-- (20261222_sender_replies_and_sent_bodies.sql: id, lead_id, inbox_id, from_email, subject,
-- body, kind 'reply' | 'optout', received_at). Until now nothing told the owner. This trigger
-- raises one alert per stored reply, without changing sender-tick.
--
-- What it leaves out:
--   * kind 'optout' ("take me off your list"): the lead is already suppressed by the engine and
--     nothing is waiting on the owner, so it is not worth a buzz. It still shows in the hub.
--   * automatic mail. sender-tick does not store bounce notices here and the table has no
--     column that marks an out-of-office, so the subject is read for the usual tell-tale words.
--
-- It can never stop the insert: it is AFTER, returns null, and catches every error.
insert into public.owner_alert_kinds (kind, label, mode, skip_own, source) values
  ('sender_reply', 'Outreach: someone replied to a cold email', 'instant', false,
   'trigger: insert on sender_replies (kind = reply, not automatic mail)')
on conflict (kind) do nothing;

create or replace function public.trg_owner_alert_sender_reply()
returns trigger language plpgsql security definer set search_path to 'public' as $fn$
declare
  v_who  text;
  v_said text;
begin
  if coalesce(new.kind, 'reply') <> 'reply' then return null; end if;
  if coalesce(new.subject, '') ~* '(out of (the )?office|automatic reply|auto[- ]?reply|autoreply|auto[- ]?response|away from (the|my) (office|desk)|on (annual |parental |maternity )?leave|delivery status notification|undeliverable|undelivered mail|returned mail|failure notice|mail delivery (failed|failure|subsystem))'
     or coalesce(new.from_email, '') ~* '^(mailer-daemon|postmaster)@' then
    return null;
  end if;

  -- the person's name when the lead has one, otherwise the address they wrote from
  if new.lead_id is not null then
    select nullif(btrim(coalesce(l.first_name, '') || ' ' || coalesce(l.last_name, '')), '')
      into v_who from public.sender_leads l where l.id = new.lead_id;
  end if;
  v_who := coalesce(v_who, nullif(btrim(new.from_email), ''), 'Someone');

  -- one line: the subject, then the start of what they wrote
  v_said := btrim(regexp_replace(
    coalesce(nullif(btrim(new.subject), '') || ': ', '') || coalesce(new.body, ''),
    '[[:space:]]+', ' ', 'g'));
  v_said := left(v_said, 200);

  perform public.notify_owner('sender_reply',
    v_who || ' replied' || case when v_said <> '' then E'\n' || v_said else '' end,
    '#sender', 'sender_reply:' || new.id, false);
  return null;
exception when others then
  -- a wrong column or a bad row must never stop the reply being stored
  return null;
end $fn$;

revoke all on function public.trg_owner_alert_sender_reply() from public, anon, authenticated;

drop trigger if exists sender_replies_owner_alert on public.sender_replies;
create trigger sender_replies_owner_alert
  after insert on public.sender_replies
  for each row execute function public.trg_owner_alert_sender_reply();

-- ═════════════════════════════════════════════════════════════════════════════
-- PART 4. Claim, done, unclaim: what the edge function calls
-- ═════════════════════════════════════════════════════════════════════════════

-- Hand over the alerts that should be emailed now, and mark them as handed over in the same
-- breath, so two calls can never email the same alert twice.
--
-- Returns nothing when:
--   * alert email is off, or no address is set
--   * the last try failed less than 5 minutes ago (a mailbox that refuses is not knocked on
--     every minute)
--   * 30 alerts were already emailed in the last hour. That is the ceiling: a trigger that
--     goes wrong must not flood the owner's phone or wear out the mailbox. Alerts over the
--     ceiling stay un-mailed; if room opens within two hours they go then, otherwise they age
--     out and are simply never emailed. They are all still in the hub.
--
-- Only alerts raised in the last 2 hours are taken: older than that is no longer news, and
-- turning the switch on must not email last week's history.
create or replace function public.owner_alert_mail_claim(p_max integer default 10)
returns table (id bigint, kind text, "text" text, link text, created_at timestamptz)
language plpgsql security definer set search_path to 'public' as $fn$
-- the returned columns share their names with owner_alerts' own; a bare name means the column
#variable_conflict use_column
declare
  s      public.owner_alert_mail;
  v_used integer;
  v_take integer;
begin
  -- the row lock makes two calls at the same moment wait their turn, so the ceiling holds
  select * into s from public.owner_alert_mail m where m.id = 1 for update;
  if not found or not s.enabled or btrim(coalesce(s.email, '')) = '' then return; end if;
  if s.last_error <> '' and s.last_error_at is not null and s.last_error_at > now() - interval '5 minutes' then return; end if;

  select count(*) into v_used from public.owner_alerts a where a.mailed_at > now() - interval '1 hour';
  v_take := least(greatest(coalesce(p_max, 10), 1), 25, 30 - v_used);
  if v_take <= 0 then return; end if;

  return query
  with picked as (
    select a.id
      from public.owner_alerts a
     where a.mailed_at is null
       and a.created_at > now() - interval '2 hours'
       and a.status <> 'off'
       and case when s.scope = 'all'
             -- everything the hub alerts about, except kinds the owner switched off
             then not exists (select 1 from public.owner_alert_kinds k where k.kind = a.kind and k.mode = 'off')
             -- outreach only: cold email, Instagram, Facebook
             else (a.kind in ('sender_reply', 'fb_lead', 'ig_queue', 'ig_pool_low', 'ig_finder_key')
                   or a.kind like 'sender\_%' or a.kind like 'ig\_%' or a.kind like 'fb\_%')
           end
     order by a.created_at, a.id
     limit v_take
     for update of a skip locked
  )
  update public.owner_alerts a
     set mailed_at = now()
    from picked
   where a.id = picked.id
  returning a.id, a.kind, a.text, a.link, a.created_at;
end $fn$;

comment on function public.owner_alert_mail_claim(integer) is
  'Service role only. Takes the owner alerts that should be emailed now (stamps mailed_at) and returns them. At most 30 an hour. Called by the alert-mail edge function.';

-- What happened to the email. The text is already scrubbed by the edge function (the app
-- password is cut out before it gets here) and is clipped to 300 characters all the same.
create or replace function public.owner_alert_mail_done(p_ok boolean, p_error text default '')
returns void language plpgsql security definer set search_path to 'public' as $fn$
begin
  if coalesce(p_ok, false) then
    update public.owner_alert_mail set last_sent_at = now(), last_error = '', last_error_at = null where id = 1;
  else
    update public.owner_alert_mail
       set last_error = left(coalesce(nullif(btrim(regexp_replace(coalesce(p_error, ''), '[[:space:]]+', ' ', 'g')), ''),
                                      'The alert email could not be sent.'), 300),
           last_error_at = now()
     where id = 1;
  end if;
end $fn$;

-- The email did not go: put the alerts back so the next try takes them again. Only alerts
-- younger than 30 minutes go back. Older ones keep their stamp and are never tried again, so
-- a mailbox that stays broken cannot go round for ever on the same alerts.
create or replace function public.owner_alert_mail_unclaim(p_ids bigint[])
returns integer language plpgsql security definer set search_path to 'public' as $fn$
declare n integer;
begin
  update public.owner_alerts
     set mailed_at = null
   where id = any (coalesce(p_ids, '{}'::bigint[]))
     and mailed_at is not null
     and created_at > now() - interval '30 minutes';
  get diagnostics n = row_count;
  return n;
end $fn$;

-- ═════════════════════════════════════════════════════════════════════════════
-- PART 5. Which mailbox sends the alert
-- ═════════════════════════════════════════════════════════════════════════════
-- One of the Sender's connected Gmail inboxes (sender_inboxes; states per docs/SENDER-SPEC.md
-- and sender-brain.js: warming | ready | active | resting | paused | needs_attention).
--   * never 'needs_attention' (Google refused its app password) and never 'paused' (the owner
--     switched it off)
--   * a working inbox first: active, then ready, then warming. A resting inbox is the last
--     choice, used only when there is nothing else: it is resting to protect its name.
--   * one with no errors in a row before one that has some; then the oldest
--   * never an address that starts with 'limethsith': the owner asked for those never to be
--     used as senders
-- Returns no row when there is none; the edge function then says so in last_error.
create or replace function public.owner_alert_mail_inbox()
returns table (id uuid, email text)
language sql stable security definer set search_path to 'public' as $fn$
  select i.id, i.email
    from public.sender_inboxes i
   where i.state in ('active', 'ready', 'warming', 'resting')
     and lower(btrim(i.email)) not like 'limethsith%'
   order by case i.state when 'active' then 0 when 'ready' then 1 when 'warming' then 2 else 3 end,
            case when coalesce(i.consecutive_errors, 0) = 0 then 0 else 1 end,
            i.created_at, i.id
   limit 1
$fn$;

-- ═════════════════════════════════════════════════════════════════════════════
-- PART 6. Who may call these
-- ═════════════════════════════════════════════════════════════════════════════
-- Only the edge function (service role), the same way the functions sender-tick calls are
-- locked (20261218_sender_engine_extras.sql). A signed-in person, the owner included, cannot
-- claim, unclaim or pick a mailbox from the browser.
revoke all on function public.owner_alert_mail_claim(integer), public.owner_alert_mail_done(boolean, text),
  public.owner_alert_mail_unclaim(bigint[]), public.owner_alert_mail_inbox() from public, anon, authenticated;
grant execute on function public.owner_alert_mail_claim(integer), public.owner_alert_mail_done(boolean, text),
  public.owner_alert_mail_unclaim(bigint[]), public.owner_alert_mail_inbox() to service_role;

-- ═════════════════════════════════════════════════════════════════════════════
-- PART 7. THE TIMER — RUN THIS LAST, ONLY AFTER THE alert-mail FUNCTION IS DEPLOYED
-- ═════════════════════════════════════════════════════════════════════════════
-- Every minute, wake the edge function. Written the way 'aviance-instagram-finder' is
-- (20261224_instagram_finder.sql): the same net.http_post, the same address, the same secret
-- header. It does not even make the call while alert email is off. Running this block again
-- replaces the job rather than adding a second one.
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron')
     and exists (select 1 from pg_extension where extname = 'pg_net') then
    perform cron.unschedule(jobid) from cron.job where jobname = 'aviance-alert-mail';
    perform cron.schedule('aviance-alert-mail', '* * * * *', $job$
  select net.http_post(
    url     := 'https://zjbxnkpktbghhudjbxhk.supabase.co/functions/v1/alert-mail',
    headers := jsonb_build_object('Content-Type', 'application/json',
                                  'x-aviance-secret', public.aviance_webhook_secret()),
    body    := '{}'::jsonb,
    timeout_milliseconds := 55000)
  where public.aviance_webhook_secret() is not null
    and exists (select 1 from public.owner_alert_mail where id = 1 and enabled and email <> '');
$job$);
  end if;
end $$;
