-- ═════════════════════════════════════════════════════════════════════════════
-- Everything that happens to someone who books a discovery call on aviance.online
-- (area: discovery). NOT APPLIED. Paste the whole file and run it once; safe to run twice.
--
-- Needs, already in the database before it runs:
--   discovery_bookings, mail_outbox, bot_drafts, tasks, free_slots(), pretty_when(), biz(),
--   queue_call_mail() and the discovery_bookings triggers (all live today, read on 2026-11-30).
-- Uses if present (never fails without it): public.notify_owner(...) and owner_alert_kinds from the
--   care builder's migration, which runs FIRST in the combined file. Without them the owner's phone
--   pings are skipped and everything else works.
--
--  1. The website can no longer say "You're booked" for a booking the database refused (errcode 23505).
--  2. The owner can write outcomes at all: there was NO update policy on discovery_bookings, so
--     Call done / Nobody came / Lost from the hub changed nothing (0 rows) and showed an error.
--  3. Move and cancel from the hub: booking_move(), booking_cancel().
--  4. Booking again with the same email moves the call: one "your call has moved" email.
--  5. Better confirmation, a "still on?" check 3 days out, reminders with the host's name and UTC.
--  6. No-show recovery: owner ping at T+2, "we missed you" with two real times, day 1, 3, 7, stop.
--  7. Owner running late: one tap emails the booker. Owner ping 5 minutes before every call.
--  8. "Not now": a check-back date when marking Lost; on the day a task + a DRAFT email in Replies.
--     Lost can be undone: booking_reopen().
--  9. One clock: discovery_tick(), every minute (cron job aviance-discovery-tick).
--
-- Email: every email here is a mail_outbox row; email-distributor / mail-tick send it unchanged.
-- Follow-up emails (kind 'other') are written with booking_id NULL and are tied to their booking
-- through discovery_touches.mail_id instead. WHY: mail_outbox_once_per_booking is unique on
-- (booking_id, kind), so a booking could only ever carry ONE 'other' email, and this needs up to
-- seven (moved, still on, late, missed, day 1, 3, 7). Changing that shared index was the riskier fix.
-- ═════════════════════════════════════════════════════════════════════════════

-- ─────────────────────────────────────────────────────────────────────────────
-- 1. A refused booking is refused in a way the website understands.
--    Live body, unchanged except the errcode. PostgREST answers 23505 with 409; book.html's
--    hubOutcome already turns 409/23505 into "Sorry, someone just booked that time" and reloads
--    the free times. Before this it answered 400/P0001, which the page treated as "the database
--    did not answer", so it sent the backup email and showed "You're booked".
-- ─────────────────────────────────────────────────────────────────────────────
create or replace function public.booking_must_be_free()
returns trigger language plpgsql security definer set search_path to 'public' as $fn$
declare v_min int;
begin
  if public.is_admin() or coalesce(auth.jwt() ->> 'role', '') = 'service_role' then
    return new;
  end if;
  perform pg_advisory_xact_lock(hashtext('aviance-calendar'));
  select f.minutes into v_min from public.free_slots(31) f where f.starts_at = new.call_at;
  if v_min is null then
    raise exception 'That time is not open. Please pick one of the times offered.' using errcode = '23505';
  end if;
  new.minutes            := v_min;
  new.created_at         := now();
  new.meet_link          := null;          -- discovery_bookings_link gives it a room; mail-tick makes the Meet
  new.day_before_sent_at := null;
  new.reminded_24h_at    := null;
  new.reminded_1h_at     := null;
  new.reminded_5min_at   := null;
  new.lost_reason        := null;
  new.lost_at            := null;
  return new;
end $fn$;

-- ─────────────────────────────────────────────────────────────────────────────
-- 2. The owner may change a booking. Checked live in pg_policies on 2026-11-30: discovery_bookings
--    has a SELECT policy for the team and an INSERT policy for the website, and nothing for UPDATE,
--    so pipeline.js's plHeld / plNoShow / plLost updated 0 rows. Only Won (close_won, a definer
--    function) ever worked.
-- ─────────────────────────────────────────────────────────────────────────────
drop policy if exists "owner updates bookings" on public.discovery_bookings;
create policy "owner updates bookings" on public.discovery_bookings
  for update to authenticated using (public.is_admin()) with check (public.is_admin());

-- ─────────────────────────────────────────────────────────────────────────────
-- 3. What a booking now remembers
-- ─────────────────────────────────────────────────────────────────────────────
alter table public.discovery_bookings add column if not exists replaces      uuid;   -- the booking this one took over from
alter table public.discovery_bookings add column if not exists replaced_by   uuid;   -- no FK: it is written before the new row exists
alter table public.discovery_bookings add column if not exists cancelled_at  timestamptz;
alter table public.discovery_bookings add column if not exists cancel_reason text;
alter table public.discovery_bookings add column if not exists nurture       text;   -- the no-show follow-ups: where they stand
alter table public.discovery_bookings add column if not exists nurture_at    timestamptz;
alter table public.discovery_bookings add column if not exists lost_from     text;   -- the status before Lost, so Undo puts it back
alter table public.discovery_bookings add column if not exists revisit_on    date;   -- "not now": the day to check back
alter table public.discovery_bookings add column if not exists checkback_at  timestamptz; -- when the check-back draft was made

do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'discovery_bookings_nurture_check') then
    alter table public.discovery_bookings add constraint discovery_bookings_nurture_check
      check (nurture is null or nurture in ('running','replied','rebooked','done','second_noshow','stopped','lost'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'discovery_bookings_cancel_reason_check') then
    alter table public.discovery_bookings add constraint discovery_bookings_cancel_reason_check
      check (cancel_reason is null or char_length(cancel_reason) <= 300);
  end if;
end $$;

comment on column public.discovery_bookings.replaces    is 'The booking this one took over from: moved in the hub, or the same email booked again.';
comment on column public.discovery_bookings.replaced_by is 'The booking that took over from this one. Set with replaces; no foreign key because it is written in the same statement as the new row.';
comment on column public.discovery_bookings.nurture     is 'No-show follow-ups: running, replied, rebooked, done, second_noshow (none sent), stopped, lost.';
comment on column public.discovery_bookings.revisit_on  is '"Not now": the day to check back. discovery_tick() makes a task and a draft email in Replies that day.';

create index if not exists discovery_bookings_email_idx on public.discovery_bookings (lower(btrim(email)));
create index if not exists discovery_bookings_revisit_idx on public.discovery_bookings (revisit_on) where status = 'lost' and revisit_on is not null and checkback_at is null;

-- Every email this file sends about a booking, and the ones still waiting to go.
create table if not exists public.discovery_touches (
  id          bigserial primary key,
  booking_id  uuid not null references public.discovery_bookings(id) on delete cascade,
  step        text not null check (step in ('missed','day1','day3','day7','still_on','late_5','late_10','late_15','cancelled','checkback')),
  due_at      timestamptz not null default now(),
  status      text not null default 'queued' check (status in ('queued','mailed','stopped','skipped')),
  mail_id     uuid references public.mail_outbox(id) on delete set null,
  note        text,
  created_at  timestamptz not null default now(),
  done_at     timestamptz,
  unique (booking_id, step)
);
create index if not exists discovery_touches_due_idx on public.discovery_touches (due_at) where status = 'queued';
comment on table public.discovery_touches is
  'Emails to a discovery booker beyond the confirmation and the three reminders: still on, running late, cancelled, missed you, day 1/3/7, check-back. One row per booking per step.';

alter table public.discovery_touches enable row level security;
drop policy if exists discovery_touches_team_read on public.discovery_touches;
create policy discovery_touches_team_read on public.discovery_touches for select to authenticated using (public.is_approved());

-- Replies (bot_drafts) can now hold a draft email to a booker, who is not a client yet.
alter table public.bot_drafts alter column client_id drop not null;
alter table public.bot_drafts add column if not exists booking_id uuid references public.discovery_bookings(id) on delete cascade;
alter table public.bot_drafts drop constraint if exists bot_drafts_kind_check;
alter table public.bot_drafts add constraint bot_drafts_kind_check
  check (kind in ('reply','welcome','step','offer','update','reminder','approval','form','checkback'));
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'bot_drafts_client_or_booking') then
    alter table public.bot_drafts add constraint bot_drafts_client_or_booking check (client_id is not null or booking_id is not null);
  end if;
end $$;
create unique index if not exists bot_drafts_one_checkback on public.bot_drafts (booking_id) where kind = 'checkback' and status = 'pending';

-- ─────────────────────────────────────────────────────────────────────────────
-- 4. Small helpers
-- ─────────────────────────────────────────────────────────────────────────────
-- Statuses that mean "this call is finished one way or another" (the reminders use the same list).
create or replace function public.disc_closed(p_status text)
returns boolean language sql immutable as $fn$
  select coalesce(p_status, '') in ('cancelled','held','no_show','won','lost')
$fn$;

-- Anything a prospect typed, safe inside HTML.
create or replace function public.disc_esc(p text)
returns text language sql immutable as $fn$
  select replace(replace(replace(replace(replace(coalesce(p, ''), '&', '&amp;'), '<', '&lt;'), '>', '&gt;'), '"', '&quot;'), '''', '&#39;')
$fn$;

create or replace function public.disc_first(p_name text)
returns text language sql immutable as $fn$
  select coalesce(nullif(split_part(btrim(coalesce(p_name, '')), ' ', 1), ''), 'there')
$fn$;

-- The host's name (decision 9). Settings > business > signer_name, else the founder's name.
create or replace function public.disc_host()
returns text language sql stable security definer set search_path to 'public' as $fn$
  select coalesce(nullif(btrim(public.biz('signer_name')), ''), 'Limethsith')
$fn$;

create or replace function public.disc_book_url()
returns text language sql immutable as $fn$ select 'https://www.aviance.online/book' $fn$;

-- A zone we can use, or the calendar's US zone. A bad zone must never stop an email.
create or replace function public.disc_zone(p_zone text)
returns text language plpgsql stable as $fn$
declare z text := coalesce(nullif(btrim(p_zone), ''), 'America/New_York');
begin
  perform now() at time zone z;
  return z;
exception when others then return 'America/New_York';
end $fn$;

-- "Thu, Dec 10 · 10:00 AM CT" (pretty_when, so every email names the zone one way).
create or replace function public.disc_when(p_at timestamptz, p_zone text)
returns text language sql stable as $fn$ select public.pretty_when(p_at, public.disc_zone(p_zone)) $fn$;

-- "Thu 10 Dec, 15:00 UTC": the line for anyone outside the US. The website only offers US zones,
-- so a prospect in Sydney is shown Eastern; this is the one way they can check the day and hour.
create or replace function public.disc_utc(p_at timestamptz)
returns text language sql immutable as $fn$
  select to_char(p_at at time zone 'UTC', 'Dy FMDD Mon, HH24:MI') || ' UTC'
$fn$;

-- A best-effort link to the Google Calendar event the Apps Script made, so the owner can delete it.
-- eid = base64("<event id> <calendar>"). Apps Script's getId() ends in "@google.com", which the web
-- address does not use. Not verified against a live event: the hub also says it in words.
create or replace function public.disc_event_url(p_event text)
returns text language sql stable security definer set search_path to 'public' as $fn$
  select case when coalesce(btrim(p_event), '') = '' then null else
    'https://calendar.google.com/calendar/event?eid=' ||
    rtrim(translate(encode(convert_to(regexp_replace(btrim(p_event), '@google\.com$', '') || ' ' || public.biz('email'), 'UTF8'), 'base64'), E'+/\n', '-_'), '=')
  end
$fn$;

-- notify_owner if the care builder's migration is in; nothing at all if it is not.
create or replace function public.disc_alert(p_kind text, p_text text, p_link text, p_dedupe text)
returns bigint language plpgsql security definer set search_path to 'public' as $fn$
declare v bigint;
begin
  if to_regprocedure('public.notify_owner(text,text,text,text,boolean)') is null then return null; end if;
  execute 'select public.notify_owner($1, $2, $3, $4, true)' into v using p_kind, p_text, p_link, p_dedupe;
  return v;
exception when others then
  raise warning 'discovery alert (%) skipped: %', p_kind, sqlerrm;
  return null;
end $fn$;

-- Two real free times for a "we missed you" email: inside the next 48 hours, between 9am and
-- 5:30pm on the prospect's clock, on different days when possible. Widened to 5 days if 48 hours
-- has fewer than two. From free_slots(), so they are times the website would sell right now.
create or replace function public.disc_two_slots(p_zone text)
returns timestamptz[] language plpgsql stable security definer set search_path to 'public' as $fn$
declare z text := public.disc_zone(p_zone); a timestamptz; b timestamptz; horizon interval;
begin
  foreach horizon in array array[interval '48 hours', interval '5 days'] loop
    select f.starts_at into a from public.free_slots(6) f
     where f.starts_at <= now() + horizon
       and (f.starts_at at time zone z)::time between time '09:00' and time '17:30'
     order by f.starts_at limit 1;
    if a is null then continue; end if;
    select f.starts_at into b from public.free_slots(6) f
     where f.starts_at <= now() + horizon and f.starts_at >= a + interval '3 hours'
       and (f.starts_at at time zone z)::time between time '09:00' and time '17:30'
     order by ((f.starts_at at time zone z)::date = (a at time zone z)::date), f.starts_at limit 1;
    if b is not null then return array[a, b]; end if;
  end loop;
  return case when a is null then array[]::timestamptz[] else array[a] end;
exception when others then
  return array[]::timestamptz[];
end $fn$;

-- ─────────────────────────────────────────────────────────────────────────────
-- 5. The emails. One renderer for every email a booker gets, in the house style of mail_html()
--    (20261206_email_design.sql, read live): the same shell, ticket, button, palette and fonts.
--    -> {subject, text, html}. {{MEET_LINK}} is left in the four kinds mail-tick fills in
--    (confirmation and reminders); every other email carries the real link, or none.
-- ─────────────────────────────────────────────────────────────────────────────
create or replace function public.disc_shell(p_tag text, p_ink boolean, p_body text, p_foot text)
returns text language plpgsql immutable as $fn$
declare
  mono text := $s$font-family:'JetBrains Mono','Courier New',Courier,monospace;$s$;
  tagstyle text := case when p_ink then 'background:#0A0A0C;color:#FFFFFF' else 'border:2px solid #0A0A0C;color:#0A0A0C' end;
  html text;
begin
  html := $s$<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Aviance</title>
<style>@media (max-width:480px){.h1{font-size:34px!important}.big{font-size:40px!important}.num{font-size:52px!important}.fig{font-size:44px!important}.pad{padding-left:22px!important;padding-right:22px!important}.btn{font-size:18px!important}.datebox{width:112px!important}}</style></head>
<body style="margin:0;padding:0;background:#F6F7F9"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F6F7F9"><tr><td align="center" style="padding:22px 0 26px">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:100%;max-width:600px;background:#FFFFFF;font-family:'Inter Tight',Arial,Helvetica,sans-serif;color:#0A0A0C">
<tr><td class="pad" style="padding:16px 40px;border-bottom:2px solid #0A0A0C"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
<td><img src="https://www.aviance.online/logo-180.png" width="44" height="44" alt="Aviance" style="vertical-align:middle;border:0"><span style="font-size:22px;font-weight:800;letter-spacing:-0.02em;vertical-align:middle;padding-left:10px">Aviance</span></td>
<td align="right"><span style="[[MONO]]font-size:11px;font-weight:700;letter-spacing:0.16em;[[TAGSTYLE]];padding:7px 10px;white-space:nowrap">[[TAG]]</span></td></tr></table></td></tr>
[[BODY]]
<tr><td class="pad" bgcolor="#0A0A0C" style="background:#0A0A0C;padding:22px 40px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
<td style="font-size:14px;line-height:1.5;color:#FFFFFF">[[FOOT]]</td>
<td align="right" valign="middle"><a href="https://www.aviance.online" style="[[MONO]]font-size:11px;letter-spacing:0.16em;color:#DCDCE0;text-decoration:none">AVIANCE.ONLINE</a></td></tr></table></td></tr>
</table></td></tr></table></body></html>$s$;
  html := replace(html, '[[BODY]]', coalesce(p_body, ''));
  html := replace(html, '[[TAG]]', coalesce(p_tag, ''));
  html := replace(html, '[[TAGSTYLE]]', tagstyle);
  html := replace(html, '[[FOOT]]', coalesce(p_foot, ''));
  html := replace(html, '[[MONO]]', mono);
  return html;
end $fn$;

-- The eyebrow, the red rule, "Hi Dana," and the big line. Every argument is already HTML.
create or replace function public.disc_h(p_eyebrow text, p_hi text, p_head text)
returns text language sql immutable as $fn$
  select '<tr><td class="pad" style="padding:38px 40px 24px">'
    || '<div style="[[MONO]]font-size:11px;font-weight:700;letter-spacing:0.16em;color:#63636A">' || p_eyebrow || '</div>'
    || '<table role="presentation" cellpadding="0" cellspacing="0" style="margin-top:11px"><tr><td width="24" height="3" bgcolor="#C42408" style="background:#C42408;font-size:0;line-height:0">&nbsp;</td></tr></table>'
    || case when p_hi is null then '' else '<div style="font-size:17px;line-height:1.55;color:#63636A;padding:20px 0 4px">Hi ' || p_hi || ',</div>' end
    || '<div class="h1" style="font-size:42px;line-height:1.04;font-weight:800;letter-spacing:-0.04em' || case when p_hi is null then ';padding-top:20px' else '' end || '">' || p_head || '</div></td></tr>'
$fn$;

create or replace function public.disc_p(p_html text)
returns text language sql immutable as $fn$
  select '<tr><td class="pad" style="padding:0 40px 18px;font-size:16px;line-height:1.6;color:#0A0A0C">' || coalesce(p_html, '') || '</td></tr>'
$fn$;

-- the small grey line under a time: "Outside the US? That's Thu 10 Dec, 15:00 UTC."
create or replace function public.disc_small(p_html text)
returns text language sql immutable as $fn$
  select '<tr><td class="pad" style="padding:0 40px 22px;[[MONO]]font-size:12px;line-height:1.5;color:#63636A">' || coalesce(p_html, '') || '</td></tr>'
$fn$;

-- The date ticket from the confirmation (live mail_html), for any time and zone.
create or replace function public.disc_ticket(p_at timestamptz, p_zone text, p_minutes int)
returns text language plpgsql stable as $fn$
declare z text := public.disc_zone(p_zone); loc timestamp := p_at at time zone z; zw text;
begin
  zw := regexp_replace(public.pretty_when(p_at, z), '^.*\s(AM|PM)\s', '');
  return '<tr><td class="pad" style="padding:0 40px 22px">'
    || '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-top:2px solid #0A0A0C;border-bottom:2px solid #0A0A0C"><tr>'
    || '<td class="datebox" width="166" align="center" bgcolor="#F4EFE9" style="background:#F4EFE9;padding:20px 10px;border-right:2px dashed #DCDCE0">'
    || '<div style="[[MONO]]font-size:10px;font-weight:700;letter-spacing:0.16em;color:#63636A">' || upper(to_char(loc, 'FMDay')) || '</div>'
    || '<div class="num" style="[[MONO]]font-size:62px;line-height:1.1;font-weight:700;letter-spacing:-0.05em;color:#0A0A0C">' || to_char(loc, 'FMDD') || '</div>'
    || '<div style="[[MONO]]font-size:11px;font-weight:700;letter-spacing:0.14em;color:#0A0A0C">' || to_char(loc, 'Mon YYYY') || '</div></td>'
    || '<td valign="top" style="padding:19px 22px 17px">'
    || '<div style="[[MONO]]font-size:10px;font-weight:700;letter-spacing:0.16em;color:#63636A;padding-bottom:4px">STARTS</div>'
    || '<div style="[[MONO]]font-weight:700;letter-spacing:-0.03em;color:#0A0A0C"><span class="big" style="font-size:38px;line-height:1.15">' || to_char(loc, 'FMHH12:MI') || '</span> <span style="font-size:17px">' || to_char(loc, 'AM') || '</span></div>'
    || '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:12px">'
    || '<tr><td style="border-top:1px solid #DCDCE0;padding:7px 0 0;font-size:13px;line-height:1.5;color:#63636A">' || public.disc_esc(zw) || '</td></tr>'
    || '<tr><td style="border-top:1px solid #DCDCE0;padding:7px 0 0;font-size:13px;line-height:1.5;color:#63636A">' || coalesce(p_minutes, 30) || ' minutes &middot; Google Meet</td></tr>'
    || '</table></td></tr></table></td></tr>';
end $fn$;

-- A full-width button and the address under it. p_href is ours (a Meet link, {{MEET_LINK}} or the booking page).
create or replace function public.disc_btn(p_href text, p_label text, p_dark boolean)
returns text language sql immutable as $fn$
  select '<tr><td class="pad" style="padding:0 40px 12px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" bgcolor="'
    || case when p_dark then '#0A0A0C' else '#C42408' end || '" style="background:' || case when p_dark then '#0A0A0C' else '#C42408' end || '">'
    || '<a class="btn" href="' || public.disc_esc(p_href) || '" style="display:block;padding:19px 18px;font-size:20px;font-weight:800;letter-spacing:-0.01em;color:#FFFFFF;text-decoration:none">' || p_label || ' &rarr;</a></td></tr></table></td></tr>'
    || '<tr><td class="pad" align="center" style="padding:0 40px 26px"><a href="' || public.disc_esc(p_href) || '" style="[[MONO]]font-size:12px;color:#63636A;text-decoration:none;word-break:break-all">' || public.disc_esc(p_href) || '</a></td></tr>'
$fn$;

-- A numbered list under a mono label, as "BEFORE WE SPEAK" in the confirmation. Items are HTML.
create or replace function public.disc_list(p_label text, p_items text[])
returns text language plpgsql immutable as $fn$
declare out text := ''; i int;
begin
  for i in 1 .. coalesce(array_length(p_items, 1), 0) loop
    out := out || '<tr><td valign="top" style="[[MONO]]font-size:15px;font-weight:700;color:#C42408;padding:3px 14px 11px 0">'
      || lpad(i::text, 2, '0') || '</td><td style="padding-bottom:11px">' || p_items[i] || '</td></tr>';
  end loop;
  return '<tr><td class="pad" style="padding:4px 40px 26px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-top:2px solid #0A0A0C"><tr><td style="padding-top:22px">'
    || '<div style="[[MONO]]font-size:11px;font-weight:700;letter-spacing:0.16em;color:#63636A;padding-bottom:14px">' || p_label || '</div>'
    || '<table role="presentation" cellpadding="0" cellspacing="0" style="font-size:16px;line-height:1.55">' || out || '</table></td></tr></table></td></tr>';
end $fn$;

-- The one renderer. p_step: booking_confirmation, moved, reminder_24h, reminder_1h, reminder_5min,
-- still_on, cancelled, late_5/10/15, missed, day1, day3, day7.
-- p_extra: {old_at} for moved, {minutes, link, by} for late, {slots:[...]} is worked out here for missed.
create or replace function public.disc_mail(p_step text, p_booking uuid, p_extra jsonb default '{}'::jsonb)
returns jsonb language plpgsql stable security definer set search_path to 'public' as $fn$
declare
  b public.discovery_bookings;
  z text; first_t text; first_h text; host text; host_h text; co_h text;
  when_t text; utc_t text; day_t text; mins int; book text := public.disc_book_url();
  subj text; txt text; body text; tag text; ink boolean := false; foot text;
  old_at timestamptz; slots timestamptz[]; s_t text := ''; s_h text := ''; i int;
  n int; link text; by_t text;
  hi_line_t text; covers_h text; covers_t text;
begin
  select * into b from public.discovery_bookings where id = p_booking;
  if not found then return null; end if;
  z       := public.disc_zone(b.timezone);
  first_t := public.disc_first(b.name);
  first_h := public.disc_esc(first_t);
  host    := public.disc_host();
  host_h  := public.disc_esc(host);
  co_h    := public.disc_esc(coalesce(nullif(btrim(b.company), ''), 'your company'));
  when_t  := public.disc_when(b.call_at, z);
  utc_t   := public.disc_utc(b.call_at);
  day_t   := to_char(b.call_at at time zone z, 'FMDay');
  mins    := coalesce(b.minutes, 30);
  hi_line_t := 'Hi ' || first_t || E',\n\n';
  covers_h := 'In ' || mins || ' minutes we&rsquo;ll cover what you sell and who buys it, whether cold email can reach those buyers, and the number of qualified calls a month we&rsquo;d guarantee you.';
  covers_t := 'In ' || mins || ' minutes we''ll cover what you sell and who buys it, whether cold email can reach those buyers, and the number of qualified calls a month we''d guarantee you.';
  foot := 'Need another time? Book again with the same email and we&rsquo;ll move it.';

  if p_step = 'booking_confirmation' then
    tag := 'CONFIRMED';
    subj := 'Your Aviance call: ' || when_t;
    body := public.disc_h('YOUR CALL IS CONFIRMED', first_h, 'You&rsquo;re booked in.')
      || public.disc_ticket(b.call_at, z, mins)
      || public.disc_small('Outside the US? That&rsquo;s ' || utc_t || '.')
      || public.disc_btn('{{MEET_LINK}}', 'Join the call', false)
      || public.disc_p('You&rsquo;ll be speaking with <b>' || host_h || '</b>, founder of Aviance. ' || covers_h)
      || public.disc_list('BEFORE WE SPEAK', array[
           'Press <b>Yes</b> on the calendar invite. It saves the link for you.',
           'One question, just hit reply: <b>what&rsquo;s the one thing you&rsquo;d want from this call?</b>',
           'Know what one new customer is worth to you.']);
    txt := hi_line_t || E'You''re booked in.\n\n' || when_t || ', ' || mins || E' minutes, Google Meet.\nOutside the US? That''s ' || utc_t || E'.\n\n'
      || E'Join the call: {{MEET_LINK}}\n\nYou''ll be speaking with ' || host || ', founder of Aviance. ' || covers_t || E'\n\n'
      || E'Before we speak:\n1. Press Yes on the calendar invite. It saves the link for you.\n'
      || E'2. One question, just hit reply: what''s the one thing you''d want from this call?\n'
      || E'3. Know what one new customer is worth to you.\n\n'
      || 'Need another time? Book again at ' || book || E' with the same email and we''ll move it.\n\n' || host || E'\nAviance';

  elsif p_step = 'moved' then
    old_at := nullif(p_extra->>'old_at', '')::timestamptz;
    tag := 'MOVED';
    subj := 'Your Aviance call has moved to ' || when_t;
    body := public.disc_h('YOUR CALL HAS MOVED', first_h, 'New time, same call.')
      || case when old_at is null then '' else public.disc_p('Your call with ' || host_h || ' has moved from <s>' || public.disc_esc(public.disc_when(old_at, z)) || '</s> to:') end
      || public.disc_ticket(b.call_at, z, mins)
      || public.disc_small('Outside the US? That&rsquo;s ' || utc_t || '.')
      || public.disc_btn('{{MEET_LINK}}', 'Join the call', false)
      || public.disc_p('A new calendar invite with this link is on its way. <b>Use the new one.</b>'
           || case when old_at is null then '' else ' The old invite for ' || public.disc_esc(public.disc_when(old_at, z)) || ' no longer counts: if it is still in your calendar, delete it or press No.' end)
      || public.disc_p(covers_h);
    txt := hi_line_t || E'Your call has moved.\n\n'
      || case when old_at is null then '' else 'Was: ' || public.disc_when(old_at, z) || E'\n' end
      || 'Now: ' || when_t || ', ' || mins || E' minutes, Google Meet.\nOutside the US? That''s ' || utc_t || E'.\n\n'
      || E'Join the call: {{MEET_LINK}}\n\nA new calendar invite with this link is on its way. Use the new one.'
      || case when old_at is null then '' else ' The old invite no longer counts: if it is still in your calendar, delete it or press No.' end
      || E'\n\n' || host || E'\nAviance';

  elsif p_step = 'reminder_24h' then
    tag := 'TOMORROW';
    subj := 'Tomorrow: your Aviance call at ' || regexp_replace(when_t, '^.*· ', '');
    body := public.disc_h('REMINDER &middot; 24 HOURS OUT', first_h, 'We speak tomorrow.')
      || public.disc_ticket(b.call_at, z, mins)
      || public.disc_small('Outside the US? That&rsquo;s ' || utc_t || '.')
      || public.disc_btn('{{MEET_LINK}}', 'Join the call', false)
      || public.disc_p('You&rsquo;ll be speaking with <b>' || host_h || '</b>, founder of Aviance. Still good? Reply <b>YES</b>.')
      || public.disc_p('<span style="color:#63636A">Time no longer works? Reply and we&rsquo;ll move it, or book another time at ' || public.disc_esc(book) || ' with the same email.</span>');
    foot := 'See you tomorrow.';
    txt := hi_line_t || E'We speak tomorrow.\n\n' || when_t || ', ' || mins || E' minutes, Google Meet.\nOutside the US? That''s ' || utc_t || E'.\n\n'
      || E'Join the call: {{MEET_LINK}}\n\nYou''ll be speaking with ' || host || E', founder of Aviance. Still good? Reply YES.\n\n'
      || 'Time no longer works? Reply and we''ll move it, or book another time at ' || book || E' with the same email.\n\n' || host || E'\nAviance';

  elsif p_step = 'reminder_1h' then
    tag := 'IN 1 HOUR'; ink := true; foot := 'Speak shortly.';
    subj := 'In about an hour: your Aviance call';
    body := public.disc_h('TODAY &middot; STARTING SOON', first_h, 'In about an hour.')
      || public.disc_ticket(b.call_at, z, mins)
      || public.disc_small('Outside the US? That&rsquo;s ' || utc_t || '.')
      || public.disc_btn('{{MEET_LINK}}', 'Join the call', true)
      || public.disc_p('<span style="color:#63636A">' || host_h || ' will be there. Running late? Reply and we&rsquo;ll sort it.</span>');
    txt := hi_line_t || E'In about an hour.\n\nYour call begins at ' || when_t || E'.\nOutside the US? That''s ' || utc_t || E'.\n\n'
      || E'Join the call: {{MEET_LINK}}\n\n' || host || E' will be there. Running late? Reply and we''ll sort it.\n\nAviance';

  elsif p_step = 'reminder_5min' then
    tag := 'NOW'; ink := true; foot := 'See you in there.';
    subj := 'Aviance: we''re on in five';
    body := public.disc_h('STARTING IN FIVE MINUTES', first_h, 'We&rsquo;re on in five.')
      || public.disc_p(public.disc_esc(regexp_replace(when_t, '^.*· ', '')) || ' &middot; ' || public.disc_esc(utc_t) || '. ' || host_h || ' is opening the room now.')
      || public.disc_btn('{{MEET_LINK}}', 'Join now', false);
    txt := hi_line_t || E'We''re on in five.\n\n' || regexp_replace(when_t, '^.*· ', '') || ' (' || utc_t || '). ' || host || E' is opening the room now.\n\n'
      || E'Join now: {{MEET_LINK}}\n\nAviance';

  elsif p_step = 'still_on' then
    tag := 'IN 3 DAYS';
    subj := 'Still good for ' || day_t || '? Your Aviance call';
    link := coalesce(nullif(btrim(b.meet_link), ''), '');
    body := public.disc_h('A QUICK CHECK', first_h, 'Still good for ' || public.disc_esc(day_t) || '?')
      || public.disc_ticket(b.call_at, z, mins)
      || public.disc_small('Outside the US? That&rsquo;s ' || utc_t || '.')
      || public.disc_p('Just checking this still works. <b>Reply YES</b> and you&rsquo;re set. You&rsquo;ll be speaking with ' || host_h || ', founder of Aviance.')
      || public.disc_p('Need another time? Pick one here with the same email and we&rsquo;ll move it for you. No need to cancel first.')
      || public.disc_btn(book, 'Pick another time', true);
    txt := hi_line_t || 'Still good for ' || day_t || E'?\n\n' || when_t || ', ' || mins || E' minutes, Google Meet.\nOutside the US? That''s ' || utc_t || E'.\n\n'
      || E'Just checking this still works. Reply YES and you''re set. You''ll be speaking with ' || host || E', founder of Aviance.\n\n'
      || 'Need another time? Pick one at ' || book || E' with the same email and we''ll move it for you. No need to cancel first.\n\n'
      || host || E'\nAviance';

  elsif p_step = 'cancelled' then
    tag := 'CANCELLED';
    subj := 'Your Aviance call on ' || regexp_replace(when_t, ' · .*$', '') || ' is cancelled';
    body := public.disc_h('YOUR CALL IS CANCELLED', first_h, 'This one&rsquo;s off.')
      || public.disc_p('Your call with ' || host_h || ' on <b>' || public.disc_esc(when_t) || '</b> (' || public.disc_esc(utc_t) || ') is cancelled. You can delete the invite from your calendar.')
      || public.disc_p('When you&rsquo;re ready, pick a new time here. It takes a minute.')
      || public.disc_btn(book, 'Pick a new time', false);
    foot := 'Questions? Just reply.';
    txt := hi_line_t || 'Your call with ' || host || ' on ' || when_t || ' (' || utc_t || E') is cancelled. You can delete the invite from your calendar.\n\n'
      || 'When you''re ready, pick a new time: ' || book || E'\n\n' || host || E'\nAviance';

  elsif p_step like 'late\_%' then
    n := coalesce(nullif(p_extra->>'minutes', '')::int, nullif(substr(p_step, 6), '')::int, 5);
    link := coalesce(nullif(btrim(p_extra->>'link'), ''), nullif(btrim(b.meet_link), ''));
    by_t := regexp_replace(public.disc_when(coalesce(nullif(p_extra->>'by', '')::timestamptz, b.call_at + make_interval(mins => n)), z), '^.*· ', '');
    tag := 'RUNNING LATE'; ink := true; foot := 'Sorry for the wait.';
    subj := 'Running ' || n || ' minutes late, still on: your Aviance call';
    body := public.disc_h('A QUICK NOTE', first_h, 'Running ' || n || ' minutes late.')
      || public.disc_p('Sorry, ' || host_h || ' is running about ' || n || ' minutes behind. <b>Still on</b>: I&rsquo;ll be there by ' || public.disc_esc(by_t) || '. Same link as before.')
      || case when link ~ '^https?://' then public.disc_btn(link, 'Join the call', true) else public.disc_p('Use the link in your calendar invite.') end;
    txt := hi_line_t || 'Sorry, ' || host || ' is running about ' || n || ' minutes behind. Still on: I''ll be there by ' || by_t || E'. Same link as before.\n\n'
      || case when link ~ '^https?://' then 'Join the call: ' || link else 'Use the link in your calendar invite.' end || E'\n\n' || host || E'\nAviance';

  elsif p_step = 'missed' then
    slots := public.disc_two_slots(z);
    for i in 1 .. coalesce(array_length(slots, 1), 0) loop
      s_t := s_t || chr(64 + i) || ') ' || public.disc_when(slots[i], z) || ' (' || public.disc_utc(slots[i]) || E')\n';
      s_h := s_h || '<b>' || chr(64 + i) || '</b>&nbsp; ' || public.disc_esc(public.disc_when(slots[i], z)) || ' <span style="color:#63636A">(' || public.disc_esc(public.disc_utc(slots[i])) || ')</span><br>';
    end loop;
    tag := 'MISSED YOU';
    subj := 'Sorry we missed each other, ' || first_t;
    body := public.disc_h('ABOUT TODAY', first_h, 'Sorry we missed each other.')
      || public.disc_p('Looks like something came up. No problem, it happens.')
      || case when s_h = '' then public.disc_p('Pick any time that suits you here:')
              else public.disc_p('Would one of these work instead?<br><br>' || s_h || '<br>Reply <b>' || case when array_length(slots, 1) > 1 then 'A or B' else 'A' end || '</b> and I&rsquo;ll lock it in, or pick any time here:') end
      || public.disc_btn(book || '?ref=noshow', 'Pick a time', false);
    foot := 'Or just reply with a time that suits you.';
    txt := hi_line_t || E'Looks like something came up. No problem, it happens.\n\n'
      || case when s_t = '' then 'Pick any time that suits you: ' || book || E'?ref=noshow\n\n'
              else E'Would one of these work instead?\n' || s_t || E'\nReply ' || case when array_length(slots, 1) > 1 then 'A or B' else 'A' end
                   || ' and I''ll lock it in, or pick any time: ' || book || E'?ref=noshow\n\n' end
      || host || E'\nAviance';

  elsif p_step = 'day1' then
    tag := 'FOLLOWING UP';
    subj := 'Still want to find a time, ' || first_t || '?';
    body := public.disc_h('FOLLOWING UP', first_h, 'Still want to find a time?')
      || public.disc_p('I&rsquo;d still like to show you how many qualified calls a month we&rsquo;d guarantee ' || co_h || '. Thirty minutes, at a time that suits you.')
      || public.disc_btn(book || '?ref=noshow', 'Pick a time', false);
    foot := 'Or reply with a time that suits you.';
    txt := hi_line_t || 'I''d still like to show you how many qualified calls a month we''d guarantee ' || coalesce(nullif(btrim(b.company), ''), 'your company')
      || E'. Thirty minutes, at a time that suits you.\n\nPick a time: ' || book || E'?ref=noshow\n\n' || host || E'\nAviance';

  elsif p_step = 'day3' then
    tag := 'ONE THING';
    subj := 'Still worth 30 minutes, ' || first_t || '?';
    body := public.disc_h('ONE THING WORTH KNOWING', first_h, 'Still worth 30 minutes?')
      || public.disc_p('We guarantee the number of booked calls. If we miss it in month one, you get <b>double</b> that month&rsquo;s fee back.')
      || public.disc_p('If that&rsquo;s worth a conversation, pick a time:')
      || public.disc_btn(book || '?ref=noshow', 'Pick a time', false);
    foot := 'Or reply and I&rsquo;ll find one.';
    txt := hi_line_t || E'One thing worth knowing: we guarantee the number of booked calls. If we miss it in month one, you get double that month''s fee back.\n\n'
      || 'If that''s worth a conversation, pick a time: ' || book || E'?ref=noshow\n\n' || host || E'\nAviance';

  elsif p_step = 'day7' then
    tag := 'LAST ONE';
    subj := 'Closing the loop, ' || first_t;
    body := public.disc_h('CLOSING THE LOOP', first_h, 'I&rsquo;ll leave it here.')
      || public.disc_p('I haven&rsquo;t heard back, so I&rsquo;ll stop emailing about the call. If now isn&rsquo;t the time, reply <b>later</b> and I&rsquo;ll check back next quarter.')
      || public.disc_p('And if it is the time after all:')
      || public.disc_btn(book || '?ref=noshow', 'Pick a time', true);
    foot := 'Thanks, and good luck this quarter.';
    txt := hi_line_t || E'I haven''t heard back, so I''ll stop emailing about the call. If now isn''t the time, reply "later" and I''ll check back next quarter.\n\n'
      || 'And if it is the time after all: ' || book || E'?ref=noshow\n\n' || host || E'\nAviance';

  else
    return null;
  end if;

  return jsonb_build_object('subject', left(subj, 300), 'text', txt, 'html', public.disc_shell(tag, ink, body, foot));
end $fn$;

-- ─────────────────────────────────────────────────────────────────────────────
-- 6. The confirmation and the three reminders get the discovery copy.
--    queue_call_mail() writes them for bookings AND for client meetings with one mail_html(). This
--    trigger re-dresses only rows that carry a booking_id, so a client's kickoff email is untouched,
--    and nothing that queues them (queue_booking_confirmation, queue_due_reminders) has to change.
--    The cadence, the windows and the once-per-booking rule stay exactly as they are live.
--    A confirmation for a booking that replaced one whose invite already went becomes "your call
--    has moved". If anything here fails the original copy is kept: an email is never lost to it.
-- ─────────────────────────────────────────────────────────────────────────────
create or replace function public.disc_dress_mail()
returns trigger language plpgsql security definer set search_path to 'public' as $fn$
declare b public.discovery_bookings; o public.discovery_bookings; v_step text := new.kind; v_extra jsonb := '{}'::jsonb; m jsonb;
begin
  if new.booking_id is null or new.kind not in ('booking_confirmation','reminder_24h','reminder_1h','reminder_5min') then
    return new;
  end if;
  select * into b from public.discovery_bookings where id = new.booking_id;
  if not found then return new; end if;
  if new.kind = 'booking_confirmation' and b.replaces is not null then
    select * into o from public.discovery_bookings where id = b.replaces;
    if found and o.status = 'cancelled' and exists (
         select 1 from public.mail_outbox x where x.booking_id = o.id and x.kind = 'booking_confirmation' and x.status in ('sent','sending')) then
      v_step := 'moved'; v_extra := jsonb_build_object('old_at', o.call_at);
    end if;
  end if;
  m := public.disc_mail(v_step, b.id, v_extra);
  if m is not null then
    new.subject   := m->>'subject';
    new.body_text := m->>'text';
    new.body_html := m->>'html';
  end if;
  return new;
exception when others then
  raise warning 'discovery copy skipped for mail % : %', new.kind, sqlerrm;
  return new;
end $fn$;

drop trigger if exists mail_outbox_discovery_copy on public.mail_outbox;
create trigger mail_outbox_discovery_copy before insert on public.mail_outbox
  for each row execute function public.disc_dress_mail();

-- ─────────────────────────────────────────────────────────────────────────────
-- 7. Queue / stop the extra emails
-- ─────────────────────────────────────────────────────────────────────────────
-- Write one email for a touch now. -> the mail_outbox id, or null when it was not sent.
create or replace function public.disc_mail_touch(p_touch bigint)
returns uuid language plpgsql security definer set search_path to 'public' as $fn$
declare t public.discovery_touches; b public.discovery_bookings; m jsonb; v_id uuid; v_n int; v_extra jsonb := '{}'::jsonb;
begin
  select * into t from public.discovery_touches where id = p_touch for update;
  if not found or t.status <> 'queued' then return null; end if;
  select * into b from public.discovery_bookings where id = t.booking_id;
  -- a no-show follow-up goes only while the follow-ups are running
  if t.step in ('missed','day1','day3','day7')
     and (b.status <> 'no_show' or coalesce(b.nurture, '') <> 'running' or b.replaced_by is not null) then
    update public.discovery_touches set status = 'stopped', done_at = now(), note = 'Not sent: the follow-ups had stopped.' where id = t.id;
    return null;
  end if;
  -- "still on?" only for a call that is still coming
  if t.step = 'still_on' and (public.disc_closed(b.status) or b.call_at < now() + interval '1 day' or b.replaced_by is not null) then
    update public.discovery_touches set status = 'skipped', done_at = now(), note = 'Not sent: the call had changed.' where id = t.id;
    return null;
  end if;
  if t.step like 'late\_%' then
    v_n := substr(t.step, 6)::int;
    v_extra := jsonb_build_object('minutes', v_n, 'link', b.meet_link, 'by', greatest(b.call_at, now()) + make_interval(mins => v_n));
  end if;
  m := public.disc_mail(t.step, b.id, v_extra);
  if m is null or coalesce(btrim(b.email), '') = '' then
    update public.discovery_touches set status = 'skipped', done_at = now(), note = 'Not sent: nothing to write or nobody to write to.' where id = t.id;
    return null;
  end if;
  insert into public.mail_outbox(to_email, to_name, subject, body_text, body_html, kind, booking_id, meeting_id, client_id, needs_meet_link)
  values (btrim(b.email), b.name, m->>'subject', m->>'text', m->>'html', 'other', null, null, null, false)
  returning id into v_id;
  update public.discovery_touches set status = 'mailed', mail_id = v_id, done_at = now() where id = t.id;
  if t.step = 'day7' then
    update public.discovery_bookings set nurture = 'done', nurture_at = now() where id = b.id and nurture = 'running';
  end if;
  return v_id;
end $fn$;

-- Send every touch that is due (one booking, or all of them).
create or replace function public.disc_send_due(p_booking uuid default null)
returns integer language plpgsql security definer set search_path to 'public' as $fn$
declare r record; n int := 0;
begin
  for r in select id from public.discovery_touches
            where status = 'queued' and due_at <= now() and (p_booking is null or booking_id = p_booking)
            order by due_at, id limit 200 loop
    begin
      if public.disc_mail_touch(r.id) is not null then n := n + 1; end if;
    exception when others then
      raise warning 'discovery touch % not sent: %', r.id, sqlerrm;
    end;
  end loop;
  return n;
end $fn$;

-- Queue one step for a booking and send it now. -> mail id, or null when that step was already used.
create or replace function public.disc_queue_now(p_booking uuid, p_step text)
returns uuid language plpgsql security definer set search_path to 'public' as $fn$
declare v_touch bigint;
begin
  insert into public.discovery_touches(booking_id, step, due_at) values (p_booking, p_step, now())
  on conflict (booking_id, step) do nothing returning id into v_touch;
  if v_touch is null then return null; end if;
  return public.disc_mail_touch(v_touch);
end $fn$;

-- Stop the no-show follow-ups (or any steps named): queued ones are stopped and their mail, if it
-- is still waiting in the outbox, is cancelled. -> how many were stopped.
create or replace function public.disc_stop(p_booking uuid, p_why text,
  p_steps text[] default array['missed','day1','day3','day7'])
returns integer language plpgsql security definer set search_path to 'public' as $fn$
declare n int;
begin
  update public.mail_outbox o set status = 'cancelled', last_error = 'Not sent: the follow-ups were stopped (' || p_why || ').'
    from public.discovery_touches t
   where t.booking_id = p_booking and t.step = any (p_steps) and t.mail_id = o.id and o.status in ('pending','failed');
  update public.discovery_touches set status = 'stopped', done_at = now(), note = 'Stopped: ' || p_why
   where booking_id = p_booking and step = any (p_steps) and status = 'queued';
  get diagnostics n = row_count;
  if p_why in ('replied','rebooked','lost','stopped') then
    update public.discovery_bookings set nurture = p_why, nurture_at = now()
     where id = p_booking and nurture in ('running','second_noshow');
  end if;
  return n;
end $fn$;

-- Every email still waiting for a booking that is no longer happening at that time.
create or replace function public.disc_cancel_pending_mail(p_booking uuid, p_why text)
returns integer language plpgsql security definer set search_path to 'public' as $fn$
declare n int;
begin
  update public.mail_outbox set status = 'cancelled', last_error = 'Not sent: ' || p_why
   where booking_id = p_booking and status in ('pending','failed');
  get diagnostics n = row_count;
  perform public.disc_stop(p_booking, 'stopped', array['still_on','missed','day1','day3','day7']);
  return n;
end $fn$;

-- ─────────────────────────────────────────────────────────────────────────────
-- 8. No-show: the cadence starts (decision 5). A first no-show gets "we missed you" with two real
--    times now, then day 1, day 3 and the day-7 break-up, then nothing. A second no-show by the same
--    email gets no automatic email: a task tells the owner to rebook only after they reply.
-- ─────────────────────────────────────────────────────────────────────────────
create or replace function public.disc_start_noshow(p_booking uuid)
returns text language plpgsql security definer set search_path to 'public' as $fn$
declare b public.discovery_bookings; v_prior int; v_who text;
begin
  select * into b from public.discovery_bookings where id = p_booking;
  if not found then return 'missing'; end if;
  v_who := coalesce(nullif(btrim(b.name), ''), 'Someone') || coalesce(' (' || nullif(btrim(b.company), '') || ')', '');
  select count(*) into v_prior from public.discovery_bookings x
   where x.id <> b.id and lower(btrim(x.email)) = lower(btrim(b.email))
     and (x.status = 'no_show' or (x.status = 'lost' and x.lost_reason = 'no_show'));
  if v_prior > 0 then
    update public.discovery_bookings set nurture = 'second_noshow', nurture_at = now() where id = b.id;
    insert into public.tasks(title, detail, department, priority, due_on)
    values (left('Second no-show: ' || v_who, 200),
            'They have now missed ' || (v_prior + 1) || ' calls. No automatic email went to them this time. Rebook them only if they reply; Move the call from the booking once they do.',
            'sales', 2, (now() at time zone 'Asia/Colombo')::date);
    return 'second';
  end if;
  update public.discovery_bookings set nurture = 'running', nurture_at = now() where id = b.id;
  -- the same day, then one, three and seven days after the call. A step that would land within six
  -- hours of the one before (the owner marked it days late) is skipped rather than sent in a bunch.
  insert into public.discovery_touches(booking_id, step, due_at)
  select b.id, s.step, s.due from (values
      ('missed', now()),
      ('day1', b.call_at + interval '1 day'),
      ('day3', b.call_at + interval '3 days'),
      ('day7', b.call_at + interval '7 days')) s(step, due)
   where s.step = 'missed' or s.due >= now() + interval '6 hours'
  on conflict (booking_id, step) do update set status = 'queued', due_at = excluded.due_at, note = null, done_at = null
   where discovery_touches.status = 'stopped' and discovery_touches.mail_id is null;
  perform public.disc_send_due(b.id);
  return 'running';
end $fn$;

-- ─────────────────────────────────────────────────────────────────────────────
-- 9. Triggers on discovery_bookings
-- ─────────────────────────────────────────────────────────────────────────────
-- 9a. BEFORE INSERT, first of the BEFORE triggers by name (it must free the old slot before
--     booking_must_be_free looks). The same email booking again:
--       * the same time again (two tabs, a double click): the second insert is dropped silently;
--         the website gets its 201 and the first booking's invite is the only one.
--       * another time, while a call is still coming: the earlier booking is cancelled and this one
--         takes over. Its confirmation becomes "your call has moved" (disc_dress_mail).
--       * after a no-show or a "not now": their follow-ups and check-back stop. This is the rebook.
--     Anything the website sends in the columns only Aviance writes is wiped first.
create or replace function public.disc_same_email()
returns trigger language plpgsql security definer set search_path to 'public' as $fn$
declare r record; v_email text := lower(btrim(coalesce(new.email, ''))); v_inside boolean; v_old uuid; v_old_at timestamptz; v_invited boolean := false;
begin
  v_inside := public.is_admin() or coalesce(auth.jwt() ->> 'role', '') = 'service_role';
  if not v_inside then
    new.replaces := null; new.replaced_by := null; new.cancelled_at := null; new.cancel_reason := null;
    new.nurture := null; new.nurture_at := null; new.lost_from := null; new.revisit_on := null; new.checkback_at := null;
  end if;
  if v_email = '' then return new; end if;

  if new.replaces is null then
    if exists (select 1 from public.discovery_bookings x
                where lower(btrim(x.email)) = v_email and x.call_at = new.call_at and not public.disc_closed(x.status)) then
      return null;
    end if;
    for r in select * from public.discovery_bookings x
              where lower(btrim(x.email)) = v_email and not public.disc_closed(x.status) and x.call_at > now()
              order by x.created_at for update loop
      update public.discovery_bookings
         set status = 'cancelled', cancelled_at = now(), cancel_reason = 'They booked again for another time.', replaced_by = new.id
       where id = r.id;
      v_invited := v_invited or exists (select 1 from public.mail_outbox o where o.booking_id = r.id and o.kind = 'booking_confirmation' and o.status in ('sent','sending'));
      perform public.disc_cancel_pending_mail(r.id, 'they booked again for another time.');
      v_old := r.id; v_old_at := r.call_at;
    end loop;
    new.replaces := v_old;
    if v_old is not null and v_invited then
      perform public.disc_alert('booking_moved',
        coalesce(nullif(btrim(new.name), ''), 'Someone') || coalesce(' (' || nullif(btrim(new.company), '') || ')', '')
          || ' booked again, so their call moved from ' || public.disc_when(v_old_at, 'Asia/Colombo') || ' to ' || public.disc_when(new.call_at, 'Asia/Colombo')
          || '. They are getting one "your call has moved" email. Delete the old event in Google Calendar.',
        '#inquiry/' || new.id, 'moved:' || new.id);
    end if;
  end if;

  -- their earlier no-show follow-ups and "not now" check-back stop: they came back by themselves
  for r in select id from public.discovery_bookings x
            where lower(btrim(x.email)) = v_email and x.id <> new.id
              and ((x.status = 'no_show' and x.replaced_by is null) or (x.status = 'lost' and x.revisit_on is not null and x.checkback_at is null)) loop
    perform public.disc_stop(r.id, 'rebooked');
    update public.discovery_bookings set replaced_by = coalesce(replaced_by, new.id),
           nurture = case when status = 'lost' then 'rebooked' else coalesce(nurture, 'rebooked') end, nurture_at = now()
     where id = r.id;
    update public.discovery_bookings set nurture = 'rebooked' where id = r.id and nurture = 'running';
  end loop;
  return new;
end $fn$;

drop trigger if exists discovery_bookings_a_same_email on public.discovery_bookings;
create trigger discovery_bookings_a_same_email before insert on public.discovery_bookings
  for each row execute function public.disc_same_email();

-- 9b. BEFORE UPDATE: remember what a Lost call was, and never let the research engine reopen a closed
--     call. The engine writes 'researching' / 'brief_sent' / 'research_failed' when it finishes, with
--     the service key; if the owner moved, cancelled or lost the call meanwhile, that write would put
--     it back on the calendar holding its old slot.
create or replace function public.disc_keep_closed()
returns trigger language plpgsql security definer set search_path to 'public' as $fn$
begin
  if public.disc_closed(old.status) and not public.disc_closed(new.status) and not public.is_admin()
     and new.status in ('new','researching','research_failed','brief_sent') then
    new.status := old.status;
  end if;
  if new.status = 'lost' and old.status is distinct from 'lost' then
    new.lost_from := old.status;
    new.lost_at   := coalesce(new.lost_at, now());
    new.checkback_at := null;
  end if;
  return new;
end $fn$;

drop trigger if exists discovery_bookings_keep_closed on public.discovery_bookings;
create trigger discovery_bookings_keep_closed before update of status on public.discovery_bookings
  for each row execute function public.disc_keep_closed();

-- 9c. AFTER UPDATE OF status: the outcomes the hub writes (pipeline.js plNoShow, plLost, plHeld) start
--     and stop the follow-ups here, so it works the same whichever screen or hand made the change.
--     Never raises: an outcome must always be written, even if a follow-up could not be queued.
create or replace function public.disc_status_changed()
returns trigger language plpgsql security definer set search_path to 'public' as $fn$
begin
  if new.status is not distinct from old.status then return null; end if;
  if new.status = 'no_show' and old.status is distinct from 'lost' then
    perform public.disc_start_noshow(new.id);
  elsif old.status = 'no_show' then
    perform public.disc_stop(new.id, case when new.status = 'lost' then 'lost' else 'stopped' end);
  end if;
  if public.disc_closed(new.status) and new.status <> 'no_show' then
    perform public.disc_stop(new.id, 'stopped', array['still_on']);
  end if;
  if old.status = 'lost' and new.status <> 'lost' then
    update public.bot_drafts set status = 'discarded', decided_at = now(), reason = coalesce(reason, '') || ' (call reopened)'
     where booking_id = new.id and kind = 'checkback' and status = 'pending';
  end if;
  return null;
exception when others then
  raise warning 'discovery follow-ups for % skipped: %', new.id, sqlerrm;
  return null;
end $fn$;

drop trigger if exists discovery_bookings_followups on public.discovery_bookings;
create trigger discovery_bookings_followups after update of status on public.discovery_bookings
  for each row execute function public.disc_status_changed();

-- 9d. The research engine is not asked twice for the same person. A booking that took over from
--     another (moved in the hub, or the same email at the same company booking again) gets a copy of
--     the brief already written. The research engine also sends its own intro email when Google is
--     connected (04-booker-rehearsal H6), so a second run would mean a second intro.
--     Live body below the guard, unchanged.
create or replace function public.trg_booking_research()
returns trigger language plpgsql security definer set search_path to '' as $fn$
declare v_copied int := 0;
begin
  if new.replaces is not null then
    insert into public.research_briefs (booking_id, created_at, brief, raw, agents, writer, ms)
    select new.id, now(), r.brief, r.raw, r.agents, r.writer, r.ms
      from public.research_briefs r
      join public.discovery_bookings o on o.id = r.booking_id
     where r.booking_id = new.replaces
       and lower(btrim(coalesce(o.company, ''))) = lower(btrim(coalesce(new.company, '')))
    on conflict (booking_id) do nothing;
    get diagnostics v_copied = row_count;
    if v_copied > 0 then return new; end if;
  end if;
  perform net.http_post(
    url := 'https://zjbxnkpktbghhudjbxhk.supabase.co/functions/v1/discovery-engine',
    headers := jsonb_build_object('Content-Type','application/json','x-aviance-secret', public.aviance_webhook_secret()),
    body := jsonb_build_object('record', to_jsonb(new)),
    timeout_milliseconds := 5000);
  return new;
end $fn$;

-- ─────────────────────────────────────────────────────────────────────────────
-- 10. What the owner presses in the hub (owner only)
-- ─────────────────────────────────────────────────────────────────────────────
-- Move a call. Implemented as cancel + a new booking with the same answers, because:
--   * the new row gets a new confirmation through the existing trigger, and mail-tick then makes a
--     NEW Google event and Meet link at the new time (it only does that for a booking_confirmation);
--   * mail_outbox allows one row per booking per kind, so a booking that already had its confirmation
--     and its 24h reminder could never get them again for a new time.
-- The new confirmation is written as "your call has moved", with the new Meet link in it.
-- The OLD Google event cannot be moved or deleted from here (only the Apps Script touches Google, and
-- it only creates): the answer carries its address so the hub can tell the owner to delete it.
-- A no-show can be moved too: that is the rebook. Its follow-ups stop.
create or replace function public.booking_move(p_booking uuid, p_start timestamptz)
returns jsonb language plpgsql security definer set search_path to 'public' as $fn$
declare o public.discovery_bookings; v_min int; v_new uuid; v_invited boolean;
begin
  if not public.is_admin() then raise exception 'Only the owner can move a call.'; end if;
  perform pg_advisory_xact_lock(hashtext('aviance-calendar'));
  select * into o from public.discovery_bookings where id = p_booking for update;
  if not found then raise exception 'That call is not on the calendar any more.'; end if;
  if o.replaced_by is not null then raise exception 'This call has already been moved. Open the new booking instead.'; end if;
  if o.status = 'won' then raise exception 'They are already a client, so this call cannot be moved.'; end if;
  if o.status = 'held' then raise exception 'This call already happened. Mark it won or lost instead.'; end if;
  if o.status = 'lost' then raise exception 'This call is marked lost. Undo that first, then move it.'; end if;
  if o.status = 'cancelled' then raise exception 'This call was cancelled. They can book again on the website.'; end if;
  if p_start is null or p_start <= now() then raise exception 'Pick a time that has not passed yet.'; end if;
  if p_start = o.call_at then raise exception 'That is the time it is already booked for.'; end if;

  v_invited := exists (select 1 from public.mail_outbox x where x.booking_id = o.id and x.kind = 'booking_confirmation' and x.status in ('sent','sending'));
  if o.status <> 'no_show' then
    update public.discovery_bookings set status = 'cancelled', cancelled_at = now(), cancel_reason = 'Moved in Aviance OS.' where id = o.id;
    perform public.disc_cancel_pending_mail(o.id, 'the call was moved.');
  end if;
  -- the same rules the website books by: a slot free_slots() offers right now (notice, hours, clashes)
  select f.minutes into v_min from public.free_slots(31) f where f.starts_at = p_start;
  if v_min is null then raise exception 'That time is not free. Pick one of the times offered.'; end if;

  insert into public.discovery_bookings (name, email, role, company, website, city, country, industry, budget, decision_maker,
         goal, timeline, current_lead_gen, call_at, minutes, timezone, source, status, score, plan, phone, sells, capacity,
         tried_outbound, replaces)
  values (o.name, o.email, o.role, o.company, o.website, o.city, o.country, o.industry, o.budget, o.decision_maker,
         o.goal, o.timeline, o.current_lead_gen, p_start, v_min, o.timezone, o.source, 'booked', o.score, o.plan, o.phone, o.sells, o.capacity,
         o.tried_outbound, o.id)
  returning id into v_new;
  update public.discovery_bookings set replaced_by = v_new where id = o.id;
  if o.status = 'no_show' then perform public.disc_stop(o.id, 'rebooked'); end if;

  return jsonb_build_object('booking_id', v_new, 'old_booking_id', o.id, 'was', o.call_at, 'now', p_start,
    'when', public.disc_when(p_start, o.timezone), 'email', o.email,
    'old_invite', v_invited and o.status <> 'no_show', 'calendar_event_id', o.calendar_event_id,
    'event_url', public.disc_event_url(o.calendar_event_id));
end $fn$;

-- Cancel a call that is still coming, and tell them (unless p_tell is false, e.g. a spam booking).
create or replace function public.booking_cancel(p_booking uuid, p_reason text default null, p_tell boolean default true)
returns jsonb language plpgsql security definer set search_path to 'public' as $fn$
declare b public.discovery_bookings; v_mail uuid;
begin
  if not public.is_admin() then raise exception 'Only the owner can cancel a call.'; end if;
  select * into b from public.discovery_bookings where id = p_booking for update;
  if not found then raise exception 'That call is not on the calendar any more.'; end if;
  if b.status = 'cancelled' then raise exception 'This call is already cancelled.'; end if;
  if public.disc_closed(b.status) then raise exception 'This call already has an outcome. Mark it lost instead.'; end if;
  if b.call_at < now() - interval '30 minutes' then raise exception 'This call has already been. Mark it done, a no-show or lost instead.'; end if;
  update public.discovery_bookings
     set status = 'cancelled', cancelled_at = now(), cancel_reason = left(coalesce(nullif(btrim(p_reason), ''), 'Cancelled in Aviance OS.'), 300)
   where id = b.id;
  perform public.disc_cancel_pending_mail(b.id, 'the call was cancelled.');
  if coalesce(p_tell, true) then v_mail := public.disc_queue_now(b.id, 'cancelled'); end if;
  return jsonb_build_object('booking_id', b.id, 'told', v_mail is not null, 'email', b.email,
    'calendar_event_id', b.calendar_event_id, 'event_url', public.disc_event_url(b.calendar_event_id));
end $fn$;

-- "Running 5 / 10 / 15 minutes late" (decision 6): one email to the guest, nobody else is told.
create or replace function public.booking_running_late(p_booking uuid, p_minutes integer)
returns jsonb language plpgsql security definer set search_path to 'public' as $fn$
declare b public.discovery_bookings; v_mail uuid;
begin
  if not public.is_admin() then raise exception 'Only the owner can send that.'; end if;
  if p_minutes is null or p_minutes not in (5, 10, 15) then raise exception 'Pick 5, 10 or 15 minutes.'; end if;
  select * into b from public.discovery_bookings where id = p_booking;
  if not found then raise exception 'That call is not on the calendar any more.'; end if;
  if public.disc_closed(b.status) then raise exception 'This call already has an outcome, so there is nobody waiting.'; end if;
  if b.call_at > now() + interval '30 minutes' or b.call_at < now() - interval '30 minutes' then
    raise exception 'You can only say you are running late in the half hour either side of the call.';
  end if;
  v_mail := public.disc_queue_now(b.id, 'late_' || p_minutes);
  if v_mail is null then raise exception 'They have already been told you are running % minutes late.', p_minutes; end if;
  return jsonb_build_object('booking_id', b.id, 'mail_id', v_mail, 'email', b.email, 'minutes', p_minutes);
end $fn$;

-- "They replied": inbound replies to aviancelk@gmail.com are not stored anywhere in this database
-- (checked 2026-11-30: outreach_threads/messages are clients' campaigns only, client_id NOT NULL),
-- so the owner says so with one tap and the rest of the follow-ups stop.
create or replace function public.booking_replied(p_booking uuid)
returns jsonb language plpgsql security definer set search_path to 'public' as $fn$
declare b public.discovery_bookings; n int;
begin
  if not public.is_admin() then raise exception 'Only the owner can do that.'; end if;
  select * into b from public.discovery_bookings where id = p_booking;
  if not found then raise exception 'That call is not on the calendar any more.'; end if;
  if b.status <> 'no_show' or coalesce(b.nurture, '') not in ('running','second_noshow') then
    raise exception 'There are no follow-up emails running for this call.';
  end if;
  n := public.disc_stop(b.id, 'replied');
  update public.discovery_bookings set nurture = 'replied', nurture_at = now() where id = b.id;
  return jsonb_build_object('booking_id', b.id, 'stopped', n);
end $fn$;

-- Undo Lost: the call goes back to what it was before. A call still to come must still have its slot.
create or replace function public.booking_reopen(p_booking uuid)
returns jsonb language plpgsql security definer set search_path to 'public' as $fn$
declare b public.discovery_bookings; v_to text;
begin
  if not public.is_admin() then raise exception 'Only the owner can do that.'; end if;
  select * into b from public.discovery_bookings where id = p_booking for update;
  if not found then raise exception 'That call is not on the calendar any more.'; end if;
  if b.status <> 'lost' then raise exception 'This call is not marked lost.'; end if;
  v_to := case when b.lost_from is not null and not (b.lost_from = 'cancelled' or b.lost_from = 'lost') then b.lost_from
               when b.call_at > now() then 'booked' else 'held' end;
  if v_to not in ('held','no_show','won') and b.call_at > now() and exists (
       select 1 from public.discovery_bookings x where x.id <> b.id and not (x.status in ('cancelled','lost'))
          and tstzrange(x.call_at, x.call_at + make_interval(mins => x.minutes), '[)') && tstzrange(b.call_at, b.call_at + make_interval(mins => b.minutes), '[)')) then
    raise exception 'That time has been booked by someone else since. Undo is not possible; ask them to book again.';
  end if;
  begin
    update public.discovery_bookings
       set status = v_to, lost_reason = null, lost_at = null, lost_from = null, revisit_on = null, checkback_at = null
     where id = b.id;
  exception when unique_violation then
    raise exception 'That time has been booked by someone else since. Undo is not possible; ask them to book again.';
  end;
  return jsonb_build_object('booking_id', b.id, 'status', v_to);
end $fn$;

-- ─────────────────────────────────────────────────────────────────────────────
-- 11. "Not now": the check-back draft in Replies (decision 7). drafts.js lists bot_drafts through
--     drafts_pending() and sends through draft_send(); both now also handle a booker's draft, which
--     goes out as an email (mail_outbox) instead of a channel message. drafts.js itself is unchanged.
-- ─────────────────────────────────────────────────────────────────────────────
create or replace function public.disc_checkback_text(p_booking uuid)
returns text language sql stable security definer set search_path to 'public' as $fn$
  select 'Hi ' || public.disc_first(b.name) || E',\n\n'
    || 'When we spoke' || coalesce(' on ' || to_char(b.call_at at time zone public.disc_zone(b.timezone), 'FMDD Mon'), '') || ', '
    || case b.lost_reason
         when 'timing'    then 'you said the timing wasn''t right and to check back around now.'
         when 'no_budget' then 'the budget wasn''t there yet, so I said I''d check back around now.'
         when 'price'     then 'the price was the sticking point. If it helps, our Starter plan is 5 guaranteed calls a month.'
         else 'it wasn''t the right moment, so I said I''d check back.' end
    || E' Is now a better time?\n\n'
    || 'If it is, pick a time here: ' || public.disc_book_url() || E' (or just reply and I''ll find one).\n'
    || E'If not, reply "later" and I''ll leave it.\n\n'
    || public.disc_host() || E'\nAviance'
  from public.discovery_bookings b where b.id = p_booking
$fn$;

create or replace function public.disc_checkbacks()
returns integer language plpgsql security definer set search_path to 'public' as $fn$
declare r record; n int := 0; v_today date; v_who text;
begin
  v_today := (now() at time zone coalesce((select nullif(btrim(owner_zone), '') from public.calendar_settings where id = 1), 'Asia/Colombo'))::date;
  for r in select * from public.discovery_bookings b
            where b.status = 'lost' and b.revisit_on is not null and b.revisit_on <= v_today
              and b.checkback_at is null and coalesce(b.nurture, '') <> 'rebooked' and b.replaced_by is null
            order by b.revisit_on limit 100 loop
    begin
      v_who := coalesce(nullif(btrim(r.name), ''), 'Someone') || coalesce(' (' || nullif(btrim(r.company), '') || ')', '');
      insert into public.tasks(title, detail, department, priority, due_on)
      values (left('Check back with ' || v_who, 200),
              'They said not now' || coalesce(' on ' || to_char(r.lost_at at time zone 'Asia/Colombo', 'FMDD Mon'), '') || '. A short email to them is waiting for you in Replies. Send it, change it, or discard it.',
              'sales', 2, r.revisit_on);
      insert into public.bot_drafts (client_id, booking_id, kind, body, msg_kind, meta, reason)
      values (null, r.id, 'checkback', public.disc_checkback_text(r.id), 'bot',
              jsonb_build_object('subject', 'Is now a better time, ' || public.disc_first(r.name) || '?', 'to_email', r.email, 'to_name', r.name, 'booking_id', r.id),
              'Check back: they said not now. This goes to ' || r.email || ' as an email.')
      on conflict do nothing;
      update public.discovery_bookings set checkback_at = now() where id = r.id;
      n := n + 1;
    exception when others then
      raise warning 'check-back for % skipped: %', r.id, sqlerrm;
    end;
  end loop;
  return n;
end $fn$;

-- Live drafts_pending(), read 2026-11-30, with the client join made a left join and the booker's
-- name and company standing in for a draft that has no client.
create or replace function public.drafts_pending()
returns jsonb language plpgsql stable security definer set search_path to 'public' as $fn$
begin
  if not public.is_approved() then raise exception 'Only the Aviance team can see the drafts.'; end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
             'id', d.id, 'client_id', d.client_id,
             'company', coalesce(c.company, nullif(btrim(bk.company), ''), bk.name),
             'channel_id', ch.id,
             'kind', d.kind, 'body', d.body, 'msg_kind', d.msg_kind, 'meta', d.meta, 'reason', d.reason,
             'created_at', d.created_at,
             'last_client_message', lm.body, 'last_client_message_at', lm.created_at,
             'booking_id', d.booking_id)
           order by d.created_at)
      from public.bot_drafts d
      left join public.clients c on c.id = d.client_id
      left join public.discovery_bookings bk on bk.id = d.booking_id
      left join lateral (select case when d.client_id is null then null else coalesce(d.channel_id, (
               select x.id from public.channels x where x.kind = 'client' and x.client_id = d.client_id
                  and x.archived_at is null order by x.created_at limit 1)) end as id) ch on true
      left join lateral (select m.body, m.created_at from public.channel_messages m
                          where m.channel_id = ch.id and m.author_person is not null and m.deleted_at is null
                          order by m.created_at desc limit 1) lm on true
     where d.status = 'pending' and (c.id is not null or bk.id is not null)), '[]'::jsonb);
end $fn$;

-- Live draft_send(), read 2026-11-30, unchanged for a client's draft. A booker's draft is emailed.
create or replace function public.draft_send(p_draft uuid, p_body text default null)
returns jsonb language plpgsql security definer set search_path to 'public' as $fn$
declare d public.bot_drafts; v_ch uuid; v_body text; v_msg uuid; b public.discovery_bookings; v_mail uuid; v_html text; v_subj text;
begin
  if not public.is_admin() then raise exception 'Only the owner can send a draft.'; end if;
  select * into d from public.bot_drafts where id = p_draft for update;
  if not found then raise exception 'That draft is not here any more.'; end if;
  if d.status <> 'pending' then raise exception 'That draft was already %.', d.status; end if;
  v_body := coalesce(nullif(btrim(p_body), ''), d.body);
  if char_length(v_body) > 4000 then raise exception 'That message is too long.'; end if;

  if d.client_id is null and d.booking_id is not null then
    select * into b from public.discovery_bookings where id = d.booking_id;
    if not found or coalesce(btrim(b.email), '') = '' then raise exception 'That booking has no email address any more.'; end if;
    v_subj := left(coalesce(nullif(btrim(d.meta->>'subject'), ''), 'A note from Aviance'), 300);
    -- the owner's words as he left them, one paragraph per blank line, escaped
    select string_agg(public.disc_p(replace(public.disc_esc(p), E'\n', '<br>')), '' order by n) into v_html
      from unnest(regexp_split_to_array(v_body, E'\n\\s*\n')) with ordinality as x(p, n) where btrim(p) <> '';
    v_html := public.disc_shell('CHECKING IN', false,
      public.disc_h('CHECKING IN', null, 'Is now a better time?') || coalesce(v_html, '') || public.disc_btn(public.disc_book_url(), 'Pick a time', false),
      'Just reply. It comes straight to me.');
    insert into public.mail_outbox(to_email, to_name, subject, body_text, body_html, kind, booking_id, needs_meet_link)
    values (btrim(b.email), b.name, v_subj, v_body, v_html, 'other', null, false) returning id into v_mail;
    insert into public.discovery_touches(booking_id, step, status, mail_id, done_at) values (b.id, 'checkback', 'mailed', v_mail, now())
    on conflict (booking_id, step) do update set status = 'mailed', mail_id = excluded.mail_id, done_at = now();
    update public.bot_drafts set status = 'sent', body = v_body, decided_at = now(), decided_by = auth.uid() where id = d.id;
    return jsonb_build_object('mail_id', v_mail, 'email', b.email);
  end if;

  v_ch := coalesce(d.channel_id, (select id from public.channels where kind = 'client' and client_id = d.client_id
                                     and archived_at is null order by created_at limit 1));
  if v_ch is null then raise exception 'This client has no channel yet, so there is nowhere to send it.'; end if;

  insert into public.channel_messages (channel_id, author_user, body, msg_kind, meta)
  values (v_ch, coalesce(auth.uid(), public.aviance_owner()), v_body, d.msg_kind, d.meta)
  returning id into v_msg;

  update public.bot_drafts set status = 'sent', body = v_body, channel_id = v_ch, decided_at = now(),
         decided_by = auth.uid(), sent_message_id = v_msg
   where id = d.id;

  if d.kind = 'offer' and d.meta ? 'offer_id' then
    update public.schedule_offers set status = 'open', channel_id = coalesce(channel_id, v_ch)
     where id = (d.meta->>'offer_id')::uuid and status = 'draft';
  end if;
  return jsonb_build_object('message_id', v_msg);
end $fn$;

-- ─────────────────────────────────────────────────────────────────────────────
-- 12. The clock: every minute.
--   * 5 minutes before each discovery call: ping the owner (call_soon), with the link.
--   * 2 minutes after it starts, while nothing is recorded: "not here? call or text them" (booker_late).
--   * 3 days before a call booked 7 or more days ahead: "still good for Thursday?".
--   * whatever follow-up is due (day 1, 3, 7).
--   * the day's check-backs.
-- Each part catches its own errors, so one bad row never stops the rest.
-- ─────────────────────────────────────────────────────────────────────────────
create or replace function public.discovery_tick()
returns jsonb language plpgsql security definer set search_path to 'public' as $fn$
declare r record; n_soon int := 0; n_late int := 0; n_still int := 0; n_sent int := 0; n_back int := 0; v_who text;
begin
  begin
    for r in select * from public.discovery_bookings b
              where not public.disc_closed(b.status) and b.replaced_by is null
                and b.call_at between now() + interval '90 seconds' and now() + interval '6 minutes' loop
      v_who := coalesce(nullif(btrim(r.name), ''), 'Someone') || coalesce(' (' || nullif(btrim(r.company), '') || ')', '');
      if public.disc_alert('call_soon',
           'In 5 minutes: discovery call with ' || v_who || '.' || coalesce(' Join: ' || nullif(btrim(r.meet_link), ''), ''),
           '#inquiry/' || r.id, 'soon:' || r.id || ':' || extract(epoch from r.call_at)::bigint) is not null then
        n_soon := n_soon + 1;
      end if;
    end loop;
  exception when others then raise warning 'discovery_tick call_soon: %', sqlerrm; end;

  begin
    for r in select * from public.discovery_bookings b
              where not public.disc_closed(b.status) and b.replaced_by is null
                and b.call_at between now() - interval '10 minutes' and now() - interval '2 minutes' loop
      v_who := coalesce(nullif(btrim(r.name), ''), 'Someone') || coalesce(' (' || nullif(btrim(r.company), '') || ')', '');
      if public.disc_alert('booker_late',
           v_who || ' should be on the call now. Not there? '
             || case when nullif(btrim(r.phone), '') is not null then 'Call or text ' || btrim(r.phone) || '.'
                     else 'Email ' || r.email || ' (no phone was given).' end,
           '#inquiry/' || r.id, 'late:' || r.id || ':' || extract(epoch from r.call_at)::bigint) is not null then
        n_late := n_late + 1;
      end if;
    end loop;
  exception when others then raise warning 'discovery_tick booker_late: %', sqlerrm; end;

  begin
    insert into public.discovery_touches(booking_id, step, due_at)
    select b.id, 'still_on', now() from public.discovery_bookings b
     where not public.disc_closed(b.status) and b.replaced_by is null
       and b.created_at <= b.call_at - interval '7 days'
       and b.call_at between now() + interval '60 hours' and now() + interval '72 hours'
    on conflict (booking_id, step) do nothing;
    get diagnostics n_still = row_count;
  exception when others then raise warning 'discovery_tick still_on: %', sqlerrm; end;

  begin n_sent := public.disc_send_due(null);
  exception when others then raise warning 'discovery_tick send: %', sqlerrm; end;

  begin n_back := public.disc_checkbacks();
  exception when others then raise warning 'discovery_tick checkbacks: %', sqlerrm; end;

  return jsonb_build_object('call_soon', n_soon, 'booker_late', n_late, 'still_on', n_still, 'emails', n_sent, 'checkbacks', n_back);
end $fn$;

do $$ begin
  if exists (select 1 from pg_namespace where nspname = 'cron') and to_regclass('cron.job') is not null then
    if exists (select 1 from cron.job where jobname = 'aviance-discovery-tick') then
      perform cron.unschedule('aviance-discovery-tick');
    end if;
    perform cron.schedule('aviance-discovery-tick', '* * * * *', 'select public.discovery_tick();');
  end if;
end $$;

-- The owner's phone: the two moments around a call wake him (calls run 7am-9pm ET, which is the
-- middle of the night in Sri Lanka), and are stale soon after. Only if the care migration is in.
do $$ begin
  if to_regclass('public.owner_alert_kinds') is not null then
    execute $q$insert into public.owner_alert_kinds (kind, label, mode, wake, skip_own, hour_cap, fresh_minutes, source) values
      ('call_soon',     'Discovery call in 5 minutes',            'instant', true,  false, null, 8,    'discovery_tick(): 5 minutes before each discovery call'),
      ('booker_late',   'Discovery booker not on the call yet',   'instant', true,  false, null, 15,   'discovery_tick(): 2 minutes after a discovery call starts, nothing recorded'),
      ('booking_moved', 'Booked again: delete the old invite',    'instant', false, false, null, null, 'disc_same_email(): the same email booked another time')
      on conflict (kind) do nothing$q$;
  end if;
exception when others then
  -- the care migration's table has another shape than the contract says: the alerts still go, as
  -- plain instant alerts with its defaults; only the wake-up and freshness rules are missing
  raise warning 'owner_alert_kinds not seeded for discovery: %', sqlerrm;
end $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- 13. Who may call what
-- ─────────────────────────────────────────────────────────────────────────────
do $$ declare f text; begin
  foreach f in array array[
    'disc_closed(text)','disc_esc(text)','disc_first(text)','disc_host()','disc_book_url()','disc_zone(text)','disc_when(timestamptz,text)',
    'disc_utc(timestamptz)','disc_event_url(text)','disc_alert(text,text,text,text)','disc_two_slots(text)','disc_shell(text,boolean,text,text)',
    'disc_h(text,text,text)','disc_p(text)','disc_small(text)','disc_ticket(timestamptz,text,integer)','disc_btn(text,text,boolean)',
    'disc_list(text,text[])','disc_mail(text,uuid,jsonb)','disc_mail_touch(bigint)','disc_send_due(uuid)','disc_queue_now(uuid,text)',
    'disc_stop(uuid,text,text[])','disc_cancel_pending_mail(uuid,text)','disc_start_noshow(uuid)','disc_checkback_text(uuid)',
    'disc_checkbacks()','discovery_tick()'] loop
    execute 'revoke execute on function public.' || f || ' from public, anon, authenticated';
  end loop;
  foreach f in array array['booking_move(uuid,timestamptz)','booking_cancel(uuid,text,boolean)','booking_running_late(uuid,integer)',
                           'booking_replied(uuid)','booking_reopen(uuid)'] loop
    execute 'revoke execute on function public.' || f || ' from public, anon';
    execute 'grant execute on function public.' || f || ' to authenticated';
  end loop;
end $$;

-- ── proof ───────────────────────────────────────────────────────────────────
select 'policy: owner updates bookings' as part, count(*) from pg_policies where tablename = 'discovery_bookings' and policyname = 'owner updates bookings'
union all select 'new booking columns (9)', count(*) from information_schema.columns where table_schema = 'public' and table_name = 'discovery_bookings'
  and column_name in ('replaces','replaced_by','cancelled_at','cancel_reason','nurture','nurture_at','lost_from','revisit_on','checkback_at')
union all select 'discovery_touches', count(*) from information_schema.tables where table_schema = 'public' and table_name = 'discovery_touches'
union all select 'triggers (4 new)', count(*) from pg_trigger where not tgisinternal and tgname in
  ('mail_outbox_discovery_copy','discovery_bookings_a_same_email','discovery_bookings_keep_closed','discovery_bookings_followups')
union all select 'owner rpcs (5)', count(*) from pg_proc where proname in ('booking_move','booking_cancel','booking_running_late','booking_replied','booking_reopen')
union all select 'slot refusal says 23505', count(*) from pg_proc where proname = 'booking_must_be_free' and prosrc like '%errcode = ''23505''%';
