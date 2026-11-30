-- =============================================================================
-- build/calls.sql — the booked calls the guarantee is counted from
-- =============================================================================
-- Area: calls. One idempotent migration (run it twice: the second run changes
-- nothing). It assumes the LIVE database of 2026-11-30: 20261207_showup.sql, the
-- month-end engine and recount_month as they are deployed, and the care
-- builder's notify_owner() (which runs first in the combined file; every call
-- to it here is guarded, so this file still works if it is missing).
--
-- Why this exists: nothing in the hub could record a client's booked call. With
-- the month-end engine live (cron aviance-month-end, :40 hourly), every month
-- would have read 0 delivered and month one would have raised a DOUBLE refund.
--
--   1. The owner's diary is the owner's. A client's prospect call no longer takes
--      a slot off the website (free_slots) and no longer collides with another
--      client's prospect call at the same time (the global unique index).
--   2. qualified_call_book(): one call in, the meeting AND the qualified_calls row,
--      in one transaction, with the prospect's reminders queued in the CLIENT's
--      name (24h with "reply YES", 1h), never Aviance's discovery copy.
--   3. call_verdict(): owner only; not before the call has started; a third
--      answer "showed — not a decision-maker" (does not count, and is not a
--      no-show); a correction recounts open months, and on a LOCKED month it is
--      recorded and a task raised by the existing locked-month triggers
--      (20261209_month_end_engine.sql) — the money never moves silently.
--      A no-show emails the prospect two new times in the client's name, tells
--      the client in their channel ("didn't count — we owe you another") and
--      alerts the owner (notify_owner 'call_no_show').
--   4. qualified_call_move(): moving a prospect call moves its money row, its
--      months and its reminders together.
--   5. meeting_running_late(): one tap, "running N minutes late, still on", to
--      the guest only (decision 6).
--   6. A missed kickoff / launch call can be booked again (sched_book and
--      portal_book_kickoff no longer treat a no-show as "already booked").
--   7. The portal: portal_month(), portal_calls() (security definer, scoped to
--      the signed-in client) and portal_call_dispute() — "That one shouldn't
--      count". call_dispute_settle() is the owner's answer.
--
-- Not here, on purpose: the hourly 'verdict_waiting' alert (the care builder's
-- scan owns it); any change to queue_due_reminders / queue_meeting_confirmation /
-- give_meeting_a_link (other builders may rewrite those; this file stays clear
-- of them — see "How the generic mail is kept off a prospect call" below).
-- =============================================================================


-- ─────────────────────────────────────────────────────────────────────────────
-- 0. A dispute knows which call it is about
-- ─────────────────────────────────────────────────────────────────────────────
-- client_requests had no call id, so a client's "that one should not count" could
-- never be tied to the call it was about, and settling it could not close it.
alter table public.client_requests add column if not exists call_id uuid
  references public.qualified_calls(id) on delete set null;
create index if not exists client_requests_call_idx on public.client_requests(call_id) where call_id is not null;


-- ─────────────────────────────────────────────────────────────────────────────
-- 1. The owner's diary is not the client's diary
-- ─────────────────────────────────────────────────────────────────────────────
-- Live had `meetings_one_per_start on meetings(starts_at) where status <> 'cancelled'`:
-- ONE call at any instant, across every client. Two clients' prospects could not
-- both book 10:00 ET on the same day, and a prospect call refused the owner's own
-- meeting at that time. The owner's calls keep the rule; prospect calls get their
-- own, per client.
drop index if exists public.meetings_one_per_start;
create unique index meetings_one_per_start on public.meetings (starts_at)
  where status <> 'cancelled' and kind <> 'qualified';
create unique index if not exists meetings_qualified_one_per_client_start on public.meetings (client_id, starts_at)
  where kind = 'qualified' and status <> 'cancelled';

-- free_slots: the LIVE body (20261127_lost_bookings_release_their_slot.sql, verified
-- by md5 of pg_get_functiondef) with ONE line added: a prospect call is on the
-- client's calendar, not the owner's, so it never takes a slot off the website.
create or replace function public.free_slots(p_days integer default 31)
 returns table(starts_at timestamp with time zone, minutes integer)
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  s            record;
  v_days       int;
  v_open       interval;
  v_close      interval;
  v_day        date;
  v_last       date;
  v_slot       timestamptz;
  v_day_open   timestamptz;
  v_day_close  timestamptz;
  v_earliest   timestamptz;
begin
  select * into s from public.calendar_settings where id = 1;
  if not found then
    s := row(1, '07:00', '21:00', array[1,2,3,4,5], 30, 12, 21,
             'America/New_York', 'Asia/Colombo', null, now())::public.calendar_settings;
  end if;

  v_days  := least(greatest(coalesce(p_days, 31), 1), 90);
  v_days  := least(v_days, s.days_ahead);
  v_open  := s.open_time::interval;
  v_close := s.close_time::interval;

  v_earliest := now() + make_interval(hours => s.min_notice_h);

  v_day  := (now() at time zone s.us_zone)::date;
  v_last := v_day + v_days;

  while v_day <= v_last loop
    if extract(isodow from v_day)::int = any (
         select case when d = 0 then 7 else d end from unnest(s.days) as d
       ) and not public.us_holiday(v_day) then

      v_day_open  := (v_day + v_open)  at time zone s.us_zone;
      v_day_close := (v_day + v_close) at time zone s.us_zone;
      v_slot      := v_day_open;

      while v_slot + make_interval(mins => s.slot_minutes) <= v_day_close loop
        if v_slot >= v_earliest
           and not exists (
             select 1 from public.meetings m
              where m.status <> 'cancelled'
                and m.kind <> 'qualified'      -- a client's prospect call is not the owner's busy time
                and tstzrange(m.starts_at, m.starts_at + make_interval(mins => m.minutes), '[)')
                    && tstzrange(v_slot, v_slot + make_interval(mins => s.slot_minutes), '[)')
           )
           and not exists (
             select 1 from public.calendar_blocks b
              where tstzrange(b.starts_at, b.ends_at, '[)')
                    && tstzrange(v_slot, v_slot + make_interval(mins => s.slot_minutes), '[)')
           )
           and not exists (
             select 1 from public.discovery_bookings d
              where d.status not in ('cancelled', 'lost')
                and tstzrange(d.call_at, d.call_at + make_interval(mins => d.minutes), '[)')
                    && tstzrange(v_slot, v_slot + make_interval(mins => s.slot_minutes), '[)')
           )
        then
          starts_at := v_slot;
          minutes   := s.slot_minutes;
          return next;
        end if;

        v_slot := v_slot + make_interval(mins => s.slot_minutes);
      end loop;
    end if;

    v_day := v_day + 1;
  end loop;
end $function$;


-- ─────────────────────────────────────────────────────────────────────────────
-- 2. Mail written in the CLIENT's name
-- ─────────────────────────────────────────────────────────────────────────────
-- The house of 20261206_email_design.sql (600px table, Ink rule, mono labels, Ink
-- footer, Red accent) — but the header carries the client's company, not the
-- Aviance logo, because the prospect is meeting the client. Every value that came
-- from a person (names, company, link) goes through esc_html. Lines are plain
-- text; a line break inside one becomes <br>.
create or replace function public.qcall_mail_html(p_company text, p_tag text, p_eyebrow text, p_head text,
                                                  p_hi text, p_lines text[], p_link text, p_link_label text, p_sign text)
returns text
language plpgsql
immutable
set search_path to 'public'
as $fn$
declare
  mono text := $s$font-family:'JetBrains Mono','Courier New',Courier,monospace;$s$;
  rows text := '';
  l    text;
  btn  text := '';
  e_link text;
begin
  foreach l in array coalesce(p_lines, '{}'::text[]) loop
    rows := rows || '<tr><td class="pad" style="padding:0 40px 16px;font-size:16px;line-height:1.6;color:#0A0A0C">'
                 || replace(public.esc_html(l), E'\n', '<br>') || '</td></tr>';
  end loop;
  if coalesce(p_link, '') ~ '^https://[^\s"''<>]+$' then
    e_link := public.esc_html(p_link);
    btn := '<tr><td class="pad" style="padding:4px 40px 10px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>'
        || '<td align="center" bgcolor="#C42408" style="background:#C42408"><a class="btn" href="' || e_link || '" style="display:block;padding:17px 18px;font-size:19px;font-weight:800;letter-spacing:-0.01em;color:#FFFFFF;text-decoration:none">'
        || public.esc_html(coalesce(nullif(p_link_label, ''), 'Join the call')) || ' &rarr;</a></td></tr></table></td></tr>'
        || '<tr><td class="pad" align="center" style="padding:0 40px 24px"><a href="' || e_link || '" style="' || mono
        || 'font-size:12px;color:#63636A;text-decoration:none;word-break:break-all">' || e_link || '</a></td></tr>';
  end if;
  return '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>'
    || public.esc_html(p_company) || '</title>'
    || '<style>@media (max-width:480px){.h1{font-size:32px!important}.pad{padding-left:22px!important;padding-right:22px!important}.btn{font-size:17px!important}}</style></head>'
    || '<body style="margin:0;padding:0;background:#F6F7F9"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F6F7F9"><tr><td align="center" style="padding:22px 0 26px">'
    || '<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:100%;max-width:600px;background:#FFFFFF;font-family:''Inter Tight'',Arial,Helvetica,sans-serif;color:#0A0A0C">'
    || '<tr><td class="pad" style="padding:18px 40px;border-bottom:2px solid #0A0A0C"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>'
    || '<td><span style="font-size:22px;font-weight:800;letter-spacing:-0.02em">' || public.esc_html(p_company) || '</span></td>'
    || '<td align="right"><span style="' || mono || 'font-size:11px;font-weight:700;letter-spacing:0.16em;border:2px solid #0A0A0C;color:#0A0A0C;padding:7px 10px;white-space:nowrap">'
    || public.esc_html(p_tag) || '</span></td></tr></table></td></tr>'
    || '<tr><td class="pad" style="padding:36px 40px 22px">'
    || '<div style="' || mono || 'font-size:11px;font-weight:700;letter-spacing:0.16em;color:#63636A">' || public.esc_html(p_eyebrow) || '</div>'
    || '<table role="presentation" cellpadding="0" cellspacing="0" style="margin-top:11px"><tr><td width="24" height="3" bgcolor="#C42408" style="background:#C42408;font-size:0;line-height:0">&nbsp;</td></tr></table>'
    || '<div style="font-size:17px;line-height:1.55;color:#63636A;padding:20px 0 4px">' || public.esc_html(p_hi) || '</div>'
    || '<div class="h1" style="font-size:40px;line-height:1.05;font-weight:800;letter-spacing:-0.035em">' || public.esc_html(p_head) || '</div></td></tr>'
    || rows || btn
    || '<tr><td class="pad" style="padding:6px 40px 32px;font-size:16px;line-height:1.55;color:#0A0A0C">' || replace(public.esc_html(p_sign), E'\n', '<br>') || '</td></tr>'
    || '<tr><td class="pad" bgcolor="#0A0A0C" style="background:#0A0A0C;padding:20px 40px;font-size:14px;line-height:1.5;color:#FFFFFF">'
    || public.esc_html(p_company) || '</td></tr>'
    || '</table></td></tr></table></body></html>';
end $fn$;

-- One row into the outbox. needs_meet_link is false: the link (or the words that
-- stand in for it) is already in the body, so mail-tick never holds it waiting for
-- a Meet that Aviance is not going to make. `on conflict do nothing` lets the
-- once-per-meeting index (meeting_id, kind) refuse a second copy quietly.
create or replace function public.qcall_queue(p_kind text, p_to text, p_name text, p_subject text, p_text text, p_html text,
                                              p_meeting uuid, p_client uuid, p_after timestamptz)
returns uuid
language plpgsql
security definer
set search_path to 'public'
as $fn$
declare v_id uuid;
begin
  if coalesce(btrim(p_to), '') !~* '^[^@\s]+@[^@\s]+\.[^@\s]{2,}$' then return null; end if;
  insert into public.mail_outbox(to_email, to_name, subject, body_text, body_html, kind, meeting_id, client_id, send_after, needs_meet_link)
  values (btrim(p_to), p_name, left(p_subject, 300), p_text, p_html, p_kind, p_meeting, p_client, coalesce(p_after, now()), false)
  on conflict do nothing
  returning id into v_id;
  return v_id;
end $fn$;

-- The prospect's two reminders: 24 hours out (with "reply YES to confirm") and an
-- hour out, in the PROSPECT's zone, signed by the client. Anything still pending
-- for this meeting is cancelled first, so a moved call never sends the old time.
--
-- How the generic mail is kept off a prospect call: queue_due_reminders() sends
-- Aviance's own discovery copy ("We speak tomorrow", Aviance logo, "reply and we'll
-- move it") to any booked meeting whose reminded_*_at is null. A prospect call
-- is stamped as reminded the moment it is booked (qualified_call_book), so that
-- loop never picks it up, and these rows are the only reminders it gets.
--
-- Timing (research 01, §3.2): the 24h reminder is skipped when the call is booked
-- less than 26 hours ahead (the same floor the live reminders use); it never lands
-- in the prospect's night — before 07:00 or after 21:00 their time it moves to
-- 18:00 the evening before. The 1h reminder is skipped when the call is booked
-- less than 2 hours ahead.
create or replace function public.qcall_reminders(p_meeting uuid)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $fn$
declare
  m       public.meetings;
  q       public.qualified_calls;
  c       public.clients;
  z       text;
  v_first text;
  v_sign  text;
  v_when  text;
  v_link  text;
  v_join  text;
  v_at    timestamptz;
  v_h     int;
  v_out   jsonb := '[]'::jsonb;
  v_id    uuid;
begin
  select * into m from public.meetings where id = p_meeting;
  if m.id is null or m.kind <> 'qualified' then return v_out; end if;
  select * into q from public.qualified_calls where meeting_id = m.id;
  select * into c from public.clients where id = m.client_id;

  update public.mail_outbox set status = 'cancelled', last_error = 'Not sent: the call was moved or called off.'
   where meeting_id = m.id and kind in ('reminder_24h', 'reminder_1h') and status in ('pending', 'failed');

  if m.status <> 'booked' or m.starts_at <= now() then return v_out; end if;
  if coalesce(btrim(m.guest_email), '') = '' then return v_out; end if;

  z := coalesce(nullif(btrim(m.time_zone), ''), 'America/New_York');
  v_first := coalesce(nullif(split_part(btrim(coalesce(m.guest_name, q.prospect_name, '')), ' ', 1), ''), 'there');
  v_sign  := coalesce(nullif(btrim(c.contact_name), ''), c.company) || E'\n' || c.company;
  v_when  := public.pretty_when(m.starts_at, z);
  v_link  := case when coalesce(m.meet_link, '') ~ '^https://[^\s"''<>]+$' then m.meet_link end;
  v_join  := case when v_link is not null then 'Join here: ' || v_link
                  else 'The link is in the calendar invitation from ' || coalesce(nullif(btrim(c.contact_name), ''), c.company) || '.' end;

  if m.starts_at - now() >= interval '26 hours' then
    v_at := m.starts_at - interval '24 hours';
    v_h  := extract(hour from v_at at time zone z)::int;
    if v_h < 7 or v_h >= 21 then
      v_at := ((((m.starts_at at time zone z)::date - 1) + time '18:00') at time zone z);
    end if;
    v_id := public.qcall_queue('reminder_24h', m.guest_email, m.guest_name,
      'Tomorrow: your call with ' || c.company || ' (' || v_when || ')',
      'Hi ' || v_first || E',\n\n'
        || 'Looking forward to our call tomorrow: ' || v_when || ', ' || m.minutes || E' minutes.\n\n'
        || v_join || E'\n\n'
        || E'Could you reply YES to confirm you can still make it? If the time no longer works, reply with one that does and we will move it.\n\n'
        || v_sign,
      public.qcall_mail_html(c.company, 'TOMORROW', 'YOUR CALL WITH ' || upper(c.company), 'See you tomorrow.',
        'Hi ' || v_first || ',',
        array['Looking forward to our call tomorrow: ' || v_when || ', ' || m.minutes || ' minutes.',
              case when v_link is null then v_join end,
              'Could you reply YES to confirm you can still make it? If the time no longer works, reply with one that does and we will move it.'],
        v_link, 'Join the call', v_sign),
      m.id, m.client_id, greatest(v_at, now()));
    if v_id is not null then v_out := v_out || jsonb_build_array(jsonb_build_object('kind', 'reminder_24h', 'send_after', greatest(v_at, now()))); end if;
  end if;

  if m.starts_at - now() >= interval '2 hours' then
    v_at := m.starts_at - interval '1 hour';
    v_id := public.qcall_queue('reminder_1h', m.guest_email, m.guest_name,
      'In an hour: your call with ' || c.company,
      'Hi ' || v_first || E',\n\n'
        || 'A quick note before our call at ' || v_when || ' (' || m.minutes || E' minutes).\n\n'
        || v_join || E'\n\nSee you shortly.\n\n' || v_sign,
      public.qcall_mail_html(c.company, 'IN 1 HOUR', 'TODAY · STARTING SOON', 'In about an hour.',
        'Hi ' || v_first || ',',
        array['A quick note before our call at ' || v_when || ' (' || m.minutes || ' minutes).',
              case when v_link is null then v_join end,
              'See you shortly.'],
        v_link, 'Join the call', v_sign),
      m.id, m.client_id, v_at);
    if v_id is not null then v_out := v_out || jsonb_build_array(jsonb_build_object('kind', 'reminder_1h', 'send_after', v_at)); end if;
  end if;
  return v_out;
end $fn$;

-- Two specific new times for a prospect who did not turn up (research 01, §3.3:
-- "two specific slots", not "let me know"). Business days, in the PROSPECT's zone:
-- the first at the time of day they had booked (10:00 if that was outside 9-5), the
-- second on the next business day at the other half of the day. Each is stepped
-- past the client's busy calendar (client_busy) and the client's other prospect
-- calls, half an hour at a time, and is at least four hours away.
create or replace function public.qcall_two_times(p_client uuid, p_zone text, p_like timestamptz, p_minutes integer)
returns timestamptz[]
language plpgsql
stable
security definer
set search_path to 'public'
as $fn$
declare
  z       text := coalesce(nullif(btrim(p_zone), ''), 'America/New_York');
  v_today date;
  v_like  time;
  v_first time;
  v_second time;
  v_d     date;
  v_try   timestamptz;
  v_end   timestamptz;
  v_mins  int := greatest(coalesce(p_minutes, 30), 15);
  v_ok    boolean;
  v_out   timestamptz[] := '{}';
  i       int;
begin
  begin
    v_today := (now() at time zone z)::date;
  exception when others then
    z := 'America/New_York'; v_today := (now() at time zone z)::date;
  end;
  v_like := coalesce((p_like at time zone z)::time, time '10:00');
  v_first := case when v_like < time '09:00' or v_like > time '16:30' then time '10:00'
                  else make_time(extract(hour from v_like)::int, case when extract(minute from v_like) < 30 then 0 else 30 end, 0) end;
  v_second := case when v_first < time '12:00' then time '14:00' else time '10:00' end;
  for i in 1..10 loop
    v_d := v_today + i;
    continue when extract(isodow from v_d) in (6, 7) or public.us_holiday(v_d);
    v_try := (v_d + case when coalesce(array_length(v_out, 1), 0) = 0 then v_first else v_second end) at time zone z;
    v_end := (v_d + time '17:00') at time zone z;
    v_ok := false;
    while v_try + make_interval(mins => v_mins) <= v_end loop
      if v_try >= now() + interval '4 hours'
         and not exists (select 1 from public.client_busy(p_client, v_try, v_try + make_interval(mins => v_mins)))
         and not exists (select 1 from public.meetings mm
                          where mm.client_id = p_client and mm.kind = 'qualified' and mm.status in ('booked', 'requested')
                            and tstzrange(mm.starts_at, mm.starts_at + make_interval(mins => mm.minutes), '[)')
                                && tstzrange(v_try, v_try + make_interval(mins => v_mins), '[)')) then
        v_ok := true; exit;
      end if;
      v_try := v_try + interval '30 minutes';
    end loop;
    if v_ok then v_out := array_append(v_out, v_try); end if;
    exit when coalesce(array_length(v_out, 1), 0) >= 2;
  end loop;
  return v_out;
end $fn$;


-- ─────────────────────────────────────────────────────────────────────────────
-- 3. Recounting a call's months — one place, used by every writer below
-- ─────────────────────────────────────────────────────────────────────────────
-- Exactly what live call_verdict did: the month the call points at and the month
-- the day it happened (or was booked for) falls in. An open month is recounted
-- with the LIVE recount_month(); a locked month is never touched — its triggers
-- (trg_locked_month_touched) have already recorded the change and raised the task.
-- p_extra_day lets a mover also recount the month a call has LEFT.
create or replace function public.qcall_recount(p_call uuid, p_extra_day date default null)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $fn$
declare
  q        public.qualified_calls;
  m        public.client_months;
  v_zone   text := coalesce((select us_zone from public.calendar_settings where id = 1), 'America/New_York');
  v_day    date;
  v_ids    uuid[] := '{}';
  v_id     uuid;
  v_months jsonb := '[]'::jsonb;
  v_locked boolean := false;
begin
  select * into q from public.qualified_calls where id = p_call;
  if q.id is null then return jsonb_build_object('months', v_months, 'locked', false); end if;
  v_day := (coalesce(q.happened_at, q.booked_for) at time zone v_zone)::date;
  if q.month_id is not null then v_ids := array_append(v_ids, q.month_id); end if;
  for v_id in
    select id from public.client_months
     where client_id = q.client_id
       and (v_day between starts_on and ends_on or (p_extra_day is not null and p_extra_day between starts_on and ends_on))
     order by month_no
  loop
    if not (v_id = any(v_ids)) then v_ids := array_append(v_ids, v_id); end if;
  end loop;

  foreach v_id in array v_ids loop
    select * into m from public.client_months where id = v_id;
    if m.id is null then continue; end if;
    if m.locked_at is null then
      perform public.recount_month(m.id);
      select * into m from public.client_months where id = v_id;
    else
      v_locked := true;
    end if;
    v_months := v_months || jsonb_build_array(jsonb_build_object(
      'month_id', m.id, 'month_no', m.month_no,
      'calls_delivered', m.calls_delivered, 'calls_promised', m.calls_promised,
      'verdict', m.verdict, 'refund_due', m.refund_due,
      'locked', (m.locked_at is not null), 'short', greatest(m.calls_promised - m.calls_delivered, 0)));
  end loop;
  return jsonb_build_object('months', v_months, 'locked', v_locked);
end $fn$;

-- A call's answer in one word, for deciding whether anything changed.
create or replace function public.qcall_state(q public.qualified_calls)
returns text
language sql
immutable
as $fn$
  select case when q.verdict_at is null then 'none'
              when not q.happened then 'no_show'
              when not q.matched_icp then 'not_dm'
              else 'showed' end;
$fn$;


-- ─────────────────────────────────────────────────────────────────────────────
-- 4. Booking a client's call
-- ─────────────────────────────────────────────────────────────────────────────
create or replace function public.qualified_call_book(
  p_client uuid, p_starts timestamptz, p_name text, p_email text default null, p_company text default null,
  p_minutes integer default 30, p_zone text default null, p_link text default null, p_note text default null)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $fn$
declare
  c        public.clients;
  m        public.meetings;
  q        public.qualified_calls;
  v_zone   text := coalesce((select us_zone from public.calendar_settings where id = 1), 'America/New_York');
  v_pz     text;
  v_name   text := btrim(coalesce(p_name, ''));
  v_email  text := lower(btrim(coalesce(p_email, '')));
  v_co     text := btrim(coalesce(p_company, ''));
  v_link   text := btrim(coalesce(p_link, ''));
  v_min    int  := coalesce(p_minutes, 30);
  v_month  public.client_months;
  v_rem    jsonb := '[]'::jsonb;
  v_warn   text := '';
  v_cz     text;
begin
  if not public.is_admin() then raise exception 'Only the owner can add a booked call.'; end if;
  select * into c from public.clients where id = p_client;
  if c.id is null then raise exception 'That client was not found.'; end if;
  if c.ended_on is not null or c.stage in ('ended', 'lost') then
    raise exception '% has stopped working with us, so a new call cannot be added for them.', c.company;
  end if;
  if p_starts is null then raise exception 'Pick the day and the time of the call.'; end if;
  if p_starts < now() - interval '60 days' then raise exception 'That call is more than 60 days ago. Check the date.'; end if;
  if p_starts > now() + interval '120 days' then raise exception 'That call is more than four months away. Check the date.'; end if;
  if v_name = '' then raise exception 'Who is the call with? Add the prospect''s name.'; end if;
  if char_length(v_name) > 120 then raise exception 'That name is too long.'; end if;
  if char_length(v_co) > 200 then raise exception 'That company name is too long.'; end if;
  if v_email <> '' and (v_email !~* '^[^@\s]+@[^@\s]+\.[^@\s]{2,}$' or char_length(v_email) > 200) then
    raise exception 'That email address does not look right. Check it, or leave it empty.';
  end if;
  if v_min < 15 or v_min > 240 then raise exception 'A call is between 15 and 240 minutes.'; end if;
  if v_link <> '' and v_link !~ '^https://[^\s"''<>]+$' then
    raise exception 'The meeting link must start with https://. Leave it empty if the invite carries it.';
  end if;
  -- the prospect's zone, checked against the zone list so a typo never reaches an email
  v_pz := nullif(btrim(coalesce(p_zone, '')), '');
  if v_pz is not null and not exists (select 1 from pg_timezone_names where name = v_pz) then
    raise exception 'That time zone is not one I know. Pick it from the list.';
  end if;
  v_pz := coalesce(v_pz, public.sched_zone(c.id), v_zone);

  -- one client, one prospect call at a time (their calendar, their rule)
  perform pg_advisory_xact_lock(hashtext('aviance-qcall:' || c.id::text));
  if exists (select 1 from public.meetings mm
              where mm.client_id = c.id and mm.kind = 'qualified' and mm.status in ('booked', 'requested', 'held')
                and tstzrange(mm.starts_at, mm.starts_at + make_interval(mins => mm.minutes), '[)')
                    && tstzrange(p_starts, p_starts + make_interval(mins => v_min), '[)')) then
    raise exception '% already has a call with a prospect at that time.', c.company;
  end if;

  -- Inserted WITHOUT the guest's email, and with every reminder stamped, so the
  -- live AFTER INSERT trigger (queue_meeting_confirmation) and queue_due_reminders
  -- never send the prospect Aviance's discovery-call copy and never ask mail-tick
  -- for an Aviance Google Meet. The email is written straight after, below.
  insert into public.meetings(client_id, kind, starts_at, minutes, time_zone, status, title, guest_name, guest_email,
                              meet_link, plan, notes, reminded_24h_at, reminded_1h_at, reminded_5min_at)
  values (c.id, 'qualified', p_starts, v_min, v_pz, 'booked',
          left('Sales call — ' || v_name || coalesce(' (' || nullif(v_co, '') || ')', '') || ' for ' || c.company, 160),
          left(v_name, 120), null,
          nullif(v_link, ''), case when c.plan in ('pilot','starter','growth','scale') then c.plan end,
          nullif(left(btrim(coalesce(p_note, '')), 2000), ''), now(), now(), now())
  returning * into m;
  -- give_meeting_a_link (BEFORE INSERT) gives every meeting an Aviance Jitsi room
  -- when it has none. A prospect call is in the CLIENT's room or none at all.
  update public.meetings set guest_email = nullif(v_email, ''), meet_link = nullif(v_link, '')
   where id = m.id returning * into m;

  select * into v_month from public.client_months
   where client_id = c.id and (p_starts at time zone v_zone)::date between starts_on and ends_on
   order by month_no limit 1;

  insert into public.qualified_calls(client_id, month_id, prospect_name, prospect_email, prospect_company, booked_for,
                                     matched_icp, happened, meeting_id)
  values (c.id, v_month.id, left(v_name, 160), nullif(v_email, ''), nullif(left(v_co, 200), ''), p_starts, true, false, m.id)
  returning * into q;

  if p_starts > now() then
    v_rem := public.qcall_reminders(m.id);
    if v_email = '' then v_warn := 'No email for the prospect, so no reminders will go to them.'; end if;
  end if;
  if v_month.id is null then
    v_warn := btrim(v_warn || ' No month of theirs covers that day yet. It will count in whichever month that day falls in.');
  elsif v_month.locked_at is not null then
    v_warn := btrim(v_warn || ' Month ' || v_month.month_no || ' is already locked, so this call cannot change it.');
  end if;

  insert into public.client_events(client_id, area, event, detail)
  values (c.id, 'calls', 'call_booked', jsonb_build_object('call_id', q.id, 'meeting_id', m.id,
          'prospect', q.prospect_name, 'company', q.prospect_company, 'booked_for', q.booked_for, 'by', auth.uid()));

  -- the client hears it the moment it is booked (the portal promises exactly this)
  v_cz := public.sched_zone(c.id);
  if p_starts > now() then
    perform public.steps_post_system(c.id,
      'New call booked: ' || v_name || coalesce(', ' || nullif(v_co, ''), '') || ' — ' || public.sched_when(p_starts, v_cz) || '.',
      jsonb_build_object('call_id', q.id, 'meeting_id', m.id, 'kind', 'call_booked'));
  end if;

  return jsonb_build_object('ok', true, 'meeting_id', m.id, 'call_id', q.id, 'company', c.company,
    'month_no', v_month.month_no, 'reminders', v_rem, 'warning', nullif(v_warn, ''),
    'said', 'Booked for ' || c.company || ': ' || v_name || ', ' || public.pretty_when(p_starts, v_pz) || '.');
end $fn$;


-- ─────────────────────────────────────────────────────────────────────────────
-- 5. Moving a client's call
-- ─────────────────────────────────────────────────────────────────────────────
-- The hub used to move a prospect call through the owner's rules (call hours,
-- owner clashes) and left the reminders and the month behind. Here the meeting,
-- the money row, both months and the reminders move together.
create or replace function public.qualified_call_move(p_meeting uuid, p_starts timestamptz)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $fn$
declare
  m      public.meetings;
  q      public.qualified_calls;
  v_zone text := coalesce((select us_zone from public.calendar_settings where id = 1), 'America/New_York');
  v_was  date;
  v_month public.client_months;
  v_rc   jsonb;
begin
  if not public.is_admin() then raise exception 'Only the owner can move a booked call.'; end if;
  select * into m from public.meetings where id = p_meeting for update;
  if m.id is null or m.kind <> 'qualified' then raise exception 'That booked call is not on the calendar any more.'; end if;
  if m.status = 'cancelled' then raise exception 'That call was cancelled. Add it again instead of moving it.'; end if;
  select * into q from public.qualified_calls where meeting_id = m.id for update;
  if q.verdict_at is not null then
    raise exception 'That call already has an answer. Change the answer instead, or add the new call as a new booking.';
  end if;
  if p_starts is null or p_starts < now() then raise exception 'Pick a new time that has not passed yet.'; end if;
  if p_starts > now() + interval '120 days' then raise exception 'That is more than four months away. Check the date.'; end if;
  perform pg_advisory_xact_lock(hashtext('aviance-qcall:' || m.client_id::text));
  if exists (select 1 from public.meetings mm
              where mm.client_id = m.client_id and mm.kind = 'qualified' and mm.id <> m.id and mm.status in ('booked', 'requested', 'held')
                and tstzrange(mm.starts_at, mm.starts_at + make_interval(mins => mm.minutes), '[)')
                    && tstzrange(p_starts, p_starts + make_interval(mins => m.minutes), '[)')) then
    raise exception 'They already have a call with a prospect at that time.';
  end if;
  v_was := (m.starts_at at time zone v_zone)::date;
  update public.meetings set starts_at = p_starts, status = 'booked' where id = m.id returning * into m;
  select * into v_month from public.client_months
   where client_id = m.client_id and (p_starts at time zone v_zone)::date between starts_on and ends_on
   order by month_no limit 1;
  if q.id is not null then
    update public.qualified_calls set booked_for = p_starts, month_id = v_month.id where id = q.id returning * into q;
    v_rc := public.qcall_recount(q.id, v_was);
  end if;
  insert into public.client_events(client_id, area, event, detail)
  values (m.client_id, 'calls', 'call_moved', jsonb_build_object('call_id', q.id, 'meeting_id', m.id,
          'from', v_was, 'to', p_starts, 'by', auth.uid()));
  return jsonb_build_object('ok', true, 'meeting_id', m.id, 'call_id', q.id, 'starts_at', m.starts_at,
    'reminders', public.qcall_reminders(m.id), 'months', coalesce(v_rc->'months', '[]'::jsonb),
    'said', 'Moved to ' || public.pretty_when(p_starts, m.time_zone) || '. Their reminders follow the new time.');
end $fn$;


-- ─────────────────────────────────────────────────────────────────────────────
-- 6. Did they show up? — call_verdict, owner only, three answers, correctable
-- ─────────────────────────────────────────────────────────────────────────────
-- The LIVE body (pg_get_functiondef, 2026-11-30) is the base. What changed, and why:
--   * is_approved() -> is_admin(). An approved TEAM MEMBER (read-only in the hub
--     by CSS only) could record a no-show from the browser console and raise a
--     refund. Whether a call happened is the owner's word.
--   * p_decision_maker. "Showed — but not a decision-maker" sets matched_icp
--     false with happened true: it does not count (the live generated column is
--     happened AND matched_icp AND dispute_status <> 'upheld') and it is NOT a
--     no-show, so it stays out of the show-rate numbers. "They showed" passes
--     true, so a correction from not-a-decision-maker back to showed counts again.
--   * Not before the call has started. "They showed" on tomorrow's call counted
--     it today.
--   * A cancelled call has nothing to answer.
--   * When the answer CHANGES (not on a repeat): the prospect is emailed two new
--     times on a no-show (in the client's name; never a second time for a second
--     no-show from the same person — research 01, §3.5), the email is withdrawn if
--     the no-show is corrected while it is still waiting, the client is told in
--     their channel, and the owner is alerted. On a LOCKED month the client is
--     not told (nothing about their money has moved; the owner decides), and the
--     locked-month triggers record the change and raise the task, as before.
drop function if exists public.call_verdict(uuid, boolean, text);
create or replace function public.call_verdict(p_call uuid, p_showed boolean, p_note text default null,
                                               p_decision_maker boolean default null)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  q        public.qualified_calls;
  c        public.clients;
  mt       public.meetings;
  v_was    text;
  v_now    text;
  v_rc     jsonb;
  v_months jsonb;
  v_locked boolean;
  v_said   text;
  v_who    text;
  v_co     text;
  v_when   text;
  v_cz     text;
  v_pz     text;
  v_first  text;
  v_sign   text;
  v_times  timestamptz[];
  v_lines  text[];
  v_tlines text := '';
  v_mail   uuid;
  v_mailed text := '';
  v_cur    jsonb;
  v_t      timestamptz;
begin
  if not public.is_admin() then
    raise exception 'Only the owner can say whether a call happened.';
  end if;
  if p_showed is null then
    raise exception 'Say either that they showed up or that they did not.';
  end if;

  select * into q from public.qualified_calls where id = p_call for update;
  if q.id is null then raise exception 'That booked call is not here any more.'; end if;
  if q.dispute_status = 'upheld' then
    raise exception 'A dispute on this call was upheld, so it no longer counts either way. Reopen the dispute first.';
  end if;
  if q.booked_for > now() then
    raise exception 'That call has not started yet. You can answer once it has begun.';
  end if;
  if q.meeting_id is not null then
    select * into mt from public.meetings where id = q.meeting_id;
    if mt.status = 'cancelled' then
      raise exception 'That call was cancelled, so there is nothing to answer. If it did happen, add it again as a booked call.';
    end if;
  end if;
  select * into c from public.clients where id = q.client_id;
  v_was := public.qcall_state(q);

  update public.qualified_calls
     set happened     = p_showed,
         happened_at  = case when p_showed then coalesce(q.happened_at, q.booked_for) else null end,
         matched_icp  = case when p_showed and p_decision_maker is not null then p_decision_maker else matched_icp end,
         verdict_at   = now(),
         verdict_by   = auth.uid(),
         verdict_note = nullif(btrim(coalesce(p_note,'')), '')
   where id = q.id
   returning * into q;
  v_now := public.qcall_state(q);

  if q.meeting_id is not null then
    update public.meetings
       set status  = case when p_showed then 'held' else 'no_show' end,
           held_at = case when p_showed then coalesce(held_at, q.booked_for) else null end
     where id = q.meeting_id
     returning * into mt;
  end if;

  v_rc := public.qcall_recount(q.id);
  v_months := v_rc->'months';
  v_locked := coalesce((v_rc->>'locked')::boolean, false);

  insert into public.client_events(client_id, area, event, detail)
  values (q.client_id, 'calls',
          case v_now when 'showed' then 'showed_up' when 'not_dm' then 'showed_not_decision_maker' else 'no_show' end,
          jsonb_build_object('call_id', q.id, 'meeting_id', q.meeting_id,
                             'prospect', q.prospect_name, 'booked_for', q.booked_for,
                             'rsvp_hint', q.rsvp, 'counts', q.counts, 'was', v_was,
                             'by', auth.uid(), 'note', q.verdict_note));

  v_who  := coalesce(nullif(btrim(q.prospect_name), ''), 'The prospect');
  v_co   := nullif(btrim(q.prospect_company), '');
  v_cz   := public.sched_zone(c.id);
  v_when := public.sched_when(q.booked_for, v_cz);

  if v_was is distinct from v_now then
    -- a no-show that is no longer a no-show: its "we missed you" is withdrawn if it has not gone
    if v_was = 'no_show' and q.meeting_id is not null then
      update public.mail_outbox set status = 'cancelled', last_error = 'Not sent: the no-show was corrected.'
       where meeting_id = q.meeting_id and kind = 'other' and status in ('pending', 'failed');
    end if;

    if v_now = 'no_show' then
      -- the prospect: two specific times, in the client's name. Not for a second
      -- no-show by the same person — that one is rebooked only after they reply.
      if coalesce(q.prospect_email, '') <> ''
         and not exists (select 1 from public.qualified_calls o
                          where o.client_id = q.client_id and o.id <> q.id and o.verdict_at is not null and not o.happened
                            and lower(o.prospect_email) = lower(q.prospect_email)) then
        v_pz := coalesce(nullif(btrim(mt.time_zone), ''), v_cz);
        v_times := public.qcall_two_times(c.id, v_pz, q.booked_for, coalesce(mt.minutes, 30));
        v_first := coalesce(nullif(split_part(btrim(q.prospect_name), ' ', 1), ''), 'there');
        v_sign := coalesce(nullif(btrim(c.contact_name), ''), c.company) || E'\n' || c.company;
        v_lines := array['Looks like something came up today — no problem at all.'];
        if coalesce(array_length(v_times, 1), 0) > 0 then
          v_lines := array_append(v_lines, 'Would either of these work instead?');
          foreach v_t in array v_times loop
            v_lines := array_append(v_lines, '• ' || public.pretty_when(v_t, v_pz));
            v_tlines := v_tlines || '- ' || public.pretty_when(v_t, v_pz) || E'\n';
          end loop;
          v_lines := array_append(v_lines, 'Just reply with the one that suits, or another time, and a fresh invitation will follow.');
        else
          v_lines := array_append(v_lines, 'Is there a time in the next few days that suits you? Just reply and a fresh invitation will follow.');
        end if;
        v_mail := public.qcall_queue('other', q.prospect_email, q.prospect_name,
          'Sorry we missed you — ' || c.company,
          'Hi ' || v_first || E',\n\nLooks like something came up today — no problem at all.\n\n'
            || case when v_tlines <> '' then E'Would either of these work instead?\n' || v_tlines
                    || E'\nJust reply with the one that suits, or another time, and a fresh invitation will follow.\n\n'
                    else E'Is there a time in the next few days that suits you? Just reply and a fresh invitation will follow.\n\n' end
            || v_sign,
          public.qcall_mail_html(c.company, 'NEW TIME', 'WE MISSED YOU', 'Let''s find another time.',
            'Hi ' || v_first || ',', v_lines, null, null, v_sign),
          q.meeting_id, c.id, now() + interval '15 minutes');   -- a quarter of an hour in which a mistaken tap can be undone
        if v_mail is not null then v_mailed := ' We have emailed them two new times.'; end if;
      elsif coalesce(q.prospect_email, '') <> '' then
        v_mailed := ' This is their second no-show, so no automatic email went: rebook them only after they reply.';
      end if;

      if to_regprocedure('public.notify_owner(text,text,text,text,boolean)') is not null then
        -- The care builder's trigger on qualified_calls (trg_owner_alert_call) raises the
        -- same alert under the key 'cnoshow:<call>'. Sharing the key, and not counting a
        -- repeat, makes the two one alert; this one carries what was done about it.
        execute 'select public.notify_owner($1, $2, $3, $4, $5)'
          using 'call_no_show',
                format('%s%s did not turn up to %s''s call (%s). It does not count.%s',
                       v_who, coalesce(' (' || v_co || ')', ''), c.company, public.pretty_when(q.booked_for, v_cz), v_mailed),
                '#calendar', 'cnoshow:' || q.id::text, false;
      end if;
    end if;

    -- the client hears it in their own channel — but not about a locked month,
    -- where nothing about their money has moved and the owner has a task to decide
    if not v_locked then
      select x.value into v_cur from jsonb_array_elements(coalesce(v_months, '[]'::jsonb)) as x(value) order by (x.value->>'month_no')::int desc limit 1;
      perform public.steps_post_system(c.id,
        case when v_was <> 'none' then 'Correction: ' else '' end ||
        case v_now
          when 'no_show' then v_who || coalesce(' (' || v_co || ')', '') || ' didn''t make the call on ' || v_when
                              || '. It didn''t count — we owe you another.'
                              || case when v_mailed like ' We have emailed%' then ' We''ve asked them to pick a new time.' else '' end
          when 'not_dm'  then v_who || coalesce(' (' || v_co || ')', '') || ' turned up on ' || v_when
                              || ', but wasn''t a decision-maker, so it didn''t count — we owe you another.'
          else v_who || coalesce(' from ' || v_co, '') || ' turned up on ' || v_when || ' — that one counts.'
               || case when v_cur is not null then ' ' || (v_cur->>'calls_delivered') || ' of ' || (v_cur->>'calls_promised') || ' this month.' else '' end
        end,
        jsonb_build_object('call_id', q.id, 'meeting_id', q.meeting_id, 'kind', 'call_verdict', 'verdict', v_now));
    end if;
  end if;

  v_said := case v_now
    when 'showed' then case when q.counts then 'Counted as a delivered call for the month.'
                            else 'Marked as held, but it does not count towards the month.' end
    when 'not_dm' then 'Marked as held, but they were not a decision-maker, so it does not count. It is not a no-show either.'
    else 'Marked as a no-show. It does not count towards the month.' || v_mailed end;
  if v_was <> 'none' and v_was is distinct from v_now then
    v_said := 'Answer changed. ' || v_said;
  end if;
  if v_locked then
    v_said := v_said || ' One of its months is already locked, so that month''s number and any refund did not move'
           || case when v_was is distinct from v_now and v_was <> 'none' then '; the change is recorded and a task is raised for you to check it.' else '.' end;
  end if;

  return jsonb_build_object('ok', true, 'call_id', q.id, 'meeting_id', q.meeting_id,
    'happened', q.happened, 'matched_icp', q.matched_icp, 'counts', q.counts, 'verdict_at', q.verdict_at,
    'verdict', v_now, 'was', v_was,
    'rsvp_hint', q.rsvp, 'company', c.company, 'months', coalesce(v_months, '[]'::jsonb),
    'locked_month', v_locked, 'said', v_said);
end
$function$;

-- The meeting-side door, from the LIVE body; it now carries the third answer and
-- the owner-only rule.
drop function if exists public.call_verdict_by_meeting(uuid, boolean, text);
create or replace function public.call_verdict_by_meeting(p_meeting uuid, p_showed boolean, p_note text default null,
                                                          p_decision_maker boolean default null)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $function$
declare v_call uuid; mt public.meetings;
begin
  if not public.is_admin() then
    raise exception 'Only the owner can say whether a call happened.';
  end if;
  select * into mt from public.meetings where id = p_meeting;
  if mt.id is null then raise exception 'That call is not in the calendar any more.'; end if;

  select id into v_call from public.qualified_calls where meeting_id = p_meeting;
  if v_call is null and mt.client_id is not null then
    select id into v_call from public.qualified_calls
     where client_id = mt.client_id and booked_for = mt.starts_at and meeting_id is null
     limit 1;
    if v_call is not null then
      update public.qualified_calls set meeting_id = p_meeting where id = v_call;
    end if;
  end if;
  if v_call is null then
    return jsonb_build_object('ok', false,
      'error', 'No booked sales call is linked to this calendar entry, so there is no month to move. Mark it on the client''s page instead.');
  end if;
  return public.call_verdict(v_call, p_showed, p_note, p_decision_maker);
end
$function$;


-- ─────────────────────────────────────────────────────────────────────────────
-- 7. Running late — one tap, the guest only (decision 6)
-- ─────────────────────────────────────────────────────────────────────────────
-- Kickoff and launch (kind 'onboarding', from the owner) and a client's prospect
-- call (kind 'qualified', in the client's name). Asking twice with the same number
-- inside half an hour sends nothing new.
create or replace function public.meeting_running_late(p_meeting uuid, p_minutes integer)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $fn$
declare
  m      public.meetings;
  c      public.clients;
  q      public.qualified_calls;
  v_to   text;
  v_name text;
  v_first text;
  v_what text;
  v_from text;
  v_sign text;
  v_co   text;
  v_when text;
  v_link text;
  v_lines text[];
  v_id   uuid;
begin
  if not public.is_admin() then raise exception 'Only the owner can send that.'; end if;
  if p_minutes is null or p_minutes not in (5, 10, 15) then raise exception 'Pick 5, 10 or 15 minutes.'; end if;
  select * into m from public.meetings where id = p_meeting;
  if m.id is null then raise exception 'That call is not on the calendar any more.'; end if;
  if m.kind not in ('onboarding', 'qualified') then
    raise exception 'Running late can be sent for a kickoff, a launch call or a client''s booked call.';
  end if;
  if m.status <> 'booked' then raise exception 'That call is not booked any more, so there is nobody to tell.'; end if;
  if now() < m.starts_at - interval '60 minutes' or now() > m.starts_at + interval '20 minutes' then
    raise exception 'That can only be sent from an hour before the call until 20 minutes after it starts.';
  end if;
  select * into c from public.clients where id = m.client_id;
  v_to   := coalesce(nullif(btrim(m.guest_email), ''), case when m.kind = 'onboarding' then nullif(btrim(c.contact_email), '') end);
  v_name := coalesce(nullif(btrim(m.guest_name), ''), case when m.kind = 'onboarding' then c.contact_name end);
  if coalesce(v_to, '') = '' then raise exception 'There is no email for the person on this call, so they cannot be told.'; end if;
  if exists (select 1 from public.client_events e
              where e.event = 'running_late' and e.detail->>'meeting_id' = m.id::text
                and (e.detail->>'minutes')::int = p_minutes and e.at > now() - interval '30 minutes') then
    return jsonb_build_object('ok', true, 'already', true, 'said', 'They were already told ' || p_minutes || ' minutes.');
  end if;

  v_first := coalesce(nullif(split_part(btrim(coalesce(v_name, '')), ' ', 1), ''), 'there');
  v_when  := public.pretty_when(m.starts_at, coalesce(nullif(m.time_zone, ''), 'America/New_York'));
  v_link  := case when coalesce(m.meet_link, '') ~ '^https://[^\s"''<>]+$' then m.meet_link end;
  if m.kind = 'qualified' then
    select * into q from public.qualified_calls where meeting_id = m.id;
    v_co   := c.company;
    v_from := coalesce(nullif(split_part(btrim(coalesce(c.contact_name, '')), ' ', 1), ''), c.company);
    v_sign := coalesce(nullif(btrim(c.contact_name), ''), c.company) || E'\n' || c.company;
    v_what := 'our call';
  else
    v_co   := 'Aviance';
    v_from := coalesce(nullif(public.biz('signer_name'), ''), 'Limethsith');
    v_sign := v_from || E'\nAviance';
    v_what := case when coalesce(m.title, '') like 'Kickoff%' then 'our kickoff' else 'our launch call' end;
  end if;
  v_lines := array[v_from || ' here — I''m running about ' || p_minutes || ' minutes late for ' || v_what || ' at ' || v_when || '.',
                   'Still on. ' || case when v_link is not null then 'Same link as before.' else 'Same link as in the invitation.' end,
                   'Sorry to keep you waiting.'];
  -- meeting_id is left empty on purpose: the outbox allows one row per meeting per
  -- kind, and "5 minutes" followed by "15 minutes" must both be able to go.
  insert into public.mail_outbox(to_email, to_name, subject, body_text, body_html, kind, client_id, send_after, needs_meet_link)
  values (v_to, v_name, 'Running ' || p_minutes || ' minutes late — still on',
          'Hi ' || v_first || E',\n\n' || array_to_string(v_lines, E'\n\n')
            || case when v_link is not null then E'\n\nJoin: ' || v_link else '' end || E'\n\n' || v_sign,
          public.qcall_mail_html(v_co, 'RUNNING LATE', 'STILL ON', 'About ' || p_minutes || ' minutes late.',
            'Hi ' || v_first || ',', v_lines, v_link, 'Join the call', v_sign),
          'other', m.client_id, now(), false)
  returning id into v_id;
  insert into public.client_events(client_id, area, event, detail)
  values (m.client_id, 'calls', 'running_late', jsonb_build_object('meeting_id', m.id, 'minutes', p_minutes,
          'mail_id', v_id, 'by', auth.uid()));
  return jsonb_build_object('ok', true, 'mail_id', v_id,
    'said', 'Sent: ' || coalesce(v_name, v_to) || ' knows you are about ' || p_minutes || ' minutes late.');
end $fn$;


-- ─────────────────────────────────────────────────────────────────────────────
-- 8. A missed kickoff or launch call can be booked again
-- ─────────────────────────────────────────────────────────────────────────────
-- sched_book (LIVE body, 20261124_scheduling.sql, md5-verified) refused with "This
-- call is already booked" whenever ANY kickoff meeting existed that was not
-- cancelled — including the one nobody turned up to, and the no-show had no
-- Cancel button. A no-show no longer blocks. Only that line changed.
create or replace function public.sched_book(p_offer uuid, p_index int, p_person uuid)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $fn$
declare
  o       public.schedule_offers;
  per     public.client_people;
  c       public.clients;
  m       public.meetings;
  v_start timestamptz;
  v_min   int;
  v_zone  text;
  v_cal   text;
  v_when  text;
  v_title text;
begin
  perform pg_advisory_xact_lock(hashtext('aviance-calendar'));   -- same lock as portal_book_kickoff
  select * into o from public.schedule_offers where id = p_offer for update;
  if not found then raise exception 'Those times are not available any more.'; end if;
  select * into per from public.client_people where id = p_person;
  if not found or per.client_id <> o.client_id then raise exception 'Those times are not available any more.'; end if;
  if o.status = 'booked' then raise exception 'This call is already booked.'; end if;
  if o.status <> 'open' then raise exception 'Those times are not available any more. We will send new ones.'; end if;
  if p_index is null or p_index < 1 or p_index > jsonb_array_length(o.options) then raise exception 'Pick one of the times.'; end if;

  v_start := (o.options->(p_index - 1)->>'starts_at')::timestamptz;
  v_min   := coalesce((o.options->(p_index - 1)->>'minutes')::int, case when o.kind = 'kickoff' then 45 else 30 end);
  select * into c from public.clients where id = o.client_id;
  v_zone  := public.sched_zone(o.client_id, per.id);
  v_cal   := coalesce((select us_zone from public.calendar_settings where id = 1), 'America/New_York');
  v_title := case when o.kind = 'kickoff' then 'Kickoff — ' else 'Onboarding call — ' end || c.company;

  if exists (select 1 from public.meetings where client_id = c.id and kind = 'onboarding'
               and status in ('requested', 'booked', 'held')      -- a no-show can be booked again
               and title like (case when o.kind = 'kickoff' then 'Kickoff — %' else 'Onboarding call — %' end)) then
    raise exception 'This call is already booked.';
  end if;
  -- still free? every half hour the call covers must still be a free slot
  if v_start is null
     or exists (select 1 from generate_series(0, v_min - 1, 30) g(off)
                 where not exists (select 1 from public.free_slots(21) f where f.starts_at = v_start + make_interval(mins => g.off))) then
    raise exception 'That time has just gone. Please pick another, or message us.';
  end if;

  insert into public.meetings(client_id, kind, starts_at, minutes, time_zone, status, title, guest_name, guest_email, plan)
  values (c.id, 'onboarding', v_start, v_min, v_zone, 'booked', left(v_title, 160), left(per.full_name, 120),
          case when coalesce(per.email, '') ~* '^[^@\s]+@[^@\s]+\.[^@\s]+$' and char_length(per.email) <= 200 then per.email end,
          c.plan)
  returning * into m;                         -- meetings_confirm queues the email; mail-tick makes the Meet

  update public.schedule_offers set status = 'booked', meeting_id = m.id where id = o.id;
  update public.channel_messages cm
     set meta = cm.meta || jsonb_build_object('status', 'booked', 'picked', p_index, 'meeting_id', m.id)
   where cm.channel_id = o.channel_id and cm.msg_kind = 'offer' and cm.meta->>'offer_id' = o.id::text;

  update public.journey_steps
     set planned_on = (v_start at time zone v_zone)::date, status = 'doing'
   where client_id = c.id and step = o.kind and status <> 'done';

  v_when := public.sched_when(v_start, v_zone);
  insert into public.channel_messages(channel_id, author_user, body, msg_kind, meta)
  values (o.channel_id, public.aviance_owner(), 'booked: ' || v_when || '. meet link coming in a sec', 'system',
          jsonb_build_object('offer_id', o.id, 'meeting_id', m.id, 'starts_at', m.starts_at, 'kind', o.kind));

  insert into public.client_events(client_id, area, event, detail)
  values (c.id, 'client', o.kind || '_booked', jsonb_build_object(
    'words', (case when o.kind = 'kickoff' then 'Kickoff' else 'Onboarding call' end) || ' booked by '
             || coalesce(per.full_name, 'the client') || ' for ' || public.pretty_when(m.starts_at, v_cal) || '.',
    'meeting_id', m.id));

  if o.kind = 'kickoff' and to_regprocedure('public.precall_request(uuid)') is not null then
    execute 'select public.precall_request($1)' using c.id;   -- E's pre-call form draft
  end if;

  return jsonb_build_object('offer_id', o.id, 'meeting_id', m.id, 'starts_at', m.starts_at, 'minutes', m.minutes,
                            'kind', o.kind, 'when', v_when);
end $fn$;

-- portal_book_kickoff (LIVE body, 20261124_documents_v2.sql, md5-verified): the same
-- dead end, and it also counted the LAUNCH call (also kind 'onboarding') as "your
-- kickoff". Now only a kickoff that is booked or held blocks a new one.
create or replace function public.portal_book_kickoff(p_start timestamptz)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $fn$
declare per public.client_people; c public.clients; m public.meetings; v_zone text;
begin
  select * into per from public.client_people where user_id = auth.uid() and auth.uid() is not null limit 1;
  if not found or public.portal_home() is null then
    raise exception 'Only a signed-in client can book a kickoff.';
  end if;
  select * into c from public.clients where id = per.client_id;
  select coalesce((select us_zone from public.calendar_settings where id = 1), 'America/New_York') into v_zone;

  -- one booking at a time, so two clicks (or two clients) cannot take the same time
  perform pg_advisory_xact_lock(hashtext('aviance-calendar'));

  if exists (select 1 from public.meetings where client_id = c.id and kind = 'onboarding'
               and status in ('requested', 'booked', 'held') and coalesce(title, '') like 'Kickoff%') then
    raise exception 'Your kickoff is already booked.';
  end if;
  if p_start is null then raise exception 'Pick a time first.'; end if;
  -- the slot and the half hour after it must both still be free (a kickoff is 45 minutes)
  if not exists (select 1 from public.free_slots(21) f where f.starts_at = p_start)
     or not exists (select 1 from public.free_slots(21) f where f.starts_at = p_start + interval '30 minutes') then
    raise exception 'That time has just gone. Please pick another.';
  end if;

  insert into public.meetings(client_id, kind, starts_at, minutes, time_zone, status, title, guest_name, guest_email, plan)
  values (c.id, 'onboarding', p_start, 45, coalesce(nullif(per.timezone, ''), v_zone), 'booked',
          left('Kickoff — ' || c.company, 160), left(per.full_name, 120),
          case when coalesce(per.email, '') ~* '^[^@\s]+@[^@\s]+\.[^@\s]+$' then left(per.email, 200) end, c.plan)
  returning * into m;

  insert into public.client_events(client_id, area, event, detail)
  values (c.id, 'client', 'kickoff_booked', jsonb_build_object(
    'words', 'Kickoff booked by ' || coalesce(per.full_name, 'the client') || ' for ' || public.pretty_when(m.starts_at, v_zone) || '.',
    'meeting_id', m.id));

  return jsonb_build_object('starts_at', m.starts_at, 'minutes', m.minutes, 'meet_link', m.meet_link);
end $fn$;


-- ─────────────────────────────────────────────────────────────────────────────
-- 9. The portal: the client's own month, their own calls, and a dispute
-- ─────────────────────────────────────────────────────────────────────────────
-- Both readers are scoped by portal_client_id() (the signed-in person's client)
-- and nothing else: no argument can name another client. Neither returns a
-- prospect's email, a dispute reason or a verdict note.
--
-- portal_month's calls_delivered is the number the month-end engine will lock:
-- for an open month it is counted live with recount_month's own rule (counts, by
-- the day it happened, in the US zone); for a locked month it is the locked number.
-- The Calls tab says "N of M counted" from this same answer, so the two can never
-- disagree.
create or replace function public.portal_month()
returns jsonb
language plpgsql
stable
security definer
set search_path to 'public'
as $fn$
declare
  v_client uuid := public.portal_client_id();
  v_zone   text := coalesce((select us_zone from public.calendar_settings where id = 1), 'America/New_York');
  v_today  date := (now() at time zone v_zone)::date;
  m        public.client_months;
  c        public.clients;
  v_n      int;
  v_wait   int;
begin
  if v_client is null then return null; end if;
  select * into m from public.client_months
   where client_id = v_client
   order by (v_today between starts_on and ends_on) desc, (starts_on <= v_today) desc,
            case when starts_on <= v_today then -month_no else month_no end
   limit 1;
  if m.id is null then return null; end if;
  select * into c from public.clients where id = v_client;
  if m.locked_at is not null then
    v_n := m.calls_delivered;
  else
    select count(*) into v_n from public.qualified_calls q
     where q.client_id = v_client and q.counts
       and (q.happened_at at time zone v_zone)::date between m.starts_on and m.ends_on;
  end if;
  select count(*) into v_wait from public.qualified_calls q
    left join public.meetings mm on mm.id = q.meeting_id
   where q.client_id = v_client and q.verdict_at is null and q.booked_for < now()
     and q.dispute_status <> 'upheld' and coalesce(mm.status, '') <> 'cancelled'
     and (q.booked_for at time zone v_zone)::date between m.starts_on and m.ends_on;
  return jsonb_build_object(
    'client_id', v_client, 'month_id', m.id, 'month_no', m.month_no,
    'starts_on', m.starts_on, 'ends_on', m.ends_on,
    'calls_promised', m.calls_promised, 'calls_delivered', v_n,
    'awaiting', v_wait, 'locked_at', m.locked_at, 'verdict', m.verdict, 'refund_due', m.refund_due,
    'plan', c.plan, 'plan_label', (select pp.label from public.plan_prices pp where pp.plan = c.plan));
end $fn$;

create or replace function public.portal_calls()
returns jsonb
language sql
stable
security definer
set search_path to 'public'
as $fn$
  select jsonb_build_object('client_id', public.portal_client_id(), 'calls', coalesce((
    select jsonb_agg(jsonb_build_object(
             'client_id', q.client_id, 'id', q.id,
             'who', q.prospect_name, 'company', q.prospect_company,
             'booked_for', q.booked_for, 'happened', q.happened, 'happened_at', q.happened_at,
             'answered', (q.verdict_at is not null), 'verdict_at', q.verdict_at,
             'matched_icp', q.matched_icp, 'counts', q.counts,
             'dispute', q.dispute_status, 'month_id', q.month_id)
           order by q.booked_for desc)
      from (select q.* from public.qualified_calls q
              left join public.meetings mm on mm.id = q.meeting_id
             where q.client_id = public.portal_client_id()
               and coalesce(mm.status, '') <> 'cancelled'
             order by q.booked_for desc limit 400) q), '[]'::jsonb))
   where public.portal_client_id() is not null;
$fn$;

-- "That one shouldn't count." A client can dispute a call that COUNTED. The call
-- goes to dispute_status 'raised', which the month-end engine already treats as a
-- reason to hold the month (v_months_to_close), a client_requests row ties it to
-- the call, and the owner is alerted.
create or replace function public.portal_call_dispute(p_call uuid, p_reason text)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $fn$
declare
  v_client uuid := public.portal_client_id();
  per      public.client_people;
  q        public.qualified_calls;
  c        public.clients;
  v_why    text := btrim(coalesce(p_reason, ''));
  v_req    uuid;
begin
  if v_client is null then raise exception 'Please sign in again.'; end if;
  select * into per from public.client_people where user_id = auth.uid() and client_id = v_client limit 1;
  select * into q from public.qualified_calls where id = p_call for update;
  if q.id is null or q.client_id <> v_client then raise exception 'That call is not on your list.'; end if;
  if q.dispute_status = 'raised' then
    return jsonb_build_object('ok', true, 'already', true, 'said', 'We already have this one and are looking at it.');
  end if;
  if q.dispute_status = 'upheld' then raise exception 'This call already does not count.'; end if;
  if q.dispute_status = 'rejected' then
    raise exception 'We have looked at this call already and it stands. If something has changed, tell us in Chat.';
  end if;
  if q.verdict_at is null or not q.counts then
    raise exception 'Only a call that counted can be disputed. This one does not count towards your number.';
  end if;
  if char_length(v_why) < 3 then raise exception 'Tell us in a few words why it should not count.'; end if;
  v_why := left(v_why, 600);
  select * into c from public.clients where id = v_client;

  update public.qualified_calls set dispute_status = 'raised', dispute_reason = v_why where id = q.id returning * into q;
  insert into public.client_requests(client_id, person_id, kind, subject, body, call_id)
  values (v_client, per.id, 'dispute',
          left('That call should not count: ' || coalesce(q.prospect_name, 'a prospect') || coalesce(' (' || q.prospect_company || ')', ''), 200),
          v_why, q.id)
  returning id into v_req;
  insert into public.client_events(client_id, area, event, detail)
  values (v_client, 'calls', 'dispute_raised', jsonb_build_object('call_id', q.id, 'request_id', v_req,
          'by_person', per.id, 'prospect', q.prospect_name));
  if to_regprocedure('public.notify_owner(text,text,text,text,boolean)') is not null then
    -- same key as the care builder's trigger ('dispute:<call>'), so it is one alert
    execute 'select public.notify_owner($1, $2, $3, $4, $5)'
      using 'call_disputed',
            format('%s says the call with %s should not count: "%s"', c.company, coalesce(q.prospect_name, 'a prospect'), left(v_why, 140)),
            '#calendar', 'dispute:' || q.id::text, false;
  end if;
  return jsonb_build_object('ok', true, 'request_id', v_req,
    'said', 'Thanks — we have it. This call is under review and we will answer you here in Chat.');
end $fn$;

-- The owner's answer to a dispute. 'upheld' = it no longer counts; 'rejected' = it
-- stands. The open months are recounted (a locked month is recorded and tasked by
-- its triggers, never moved), the client's request is closed and they are told.
create or replace function public.call_dispute_settle(p_call uuid, p_outcome text, p_note text default null)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $fn$
declare
  q    public.qualified_calls;
  c    public.clients;
  v_rc jsonb;
  v_locked boolean;
  v_note text := nullif(btrim(coalesce(p_note, '')), '');
begin
  if not public.is_admin() then raise exception 'Only the owner can settle a dispute.'; end if;
  if p_outcome is null or p_outcome not in ('upheld', 'rejected') then raise exception 'Uphold it or reject it.'; end if;
  select * into q from public.qualified_calls where id = p_call for update;
  if q.id is null then raise exception 'That booked call is not here any more.'; end if;
  if q.dispute_status <> 'raised' then raise exception 'There is no open dispute on that call.'; end if;
  select * into c from public.clients where id = q.client_id;
  update public.qualified_calls set dispute_status = p_outcome where id = q.id returning * into q;
  v_rc := public.qcall_recount(q.id);
  v_locked := coalesce((v_rc->>'locked')::boolean, false);
  update public.client_requests set status = 'closed', closed_at = now()
   where call_id = q.id and status <> 'closed';
  insert into public.client_events(client_id, area, event, detail)
  values (q.client_id, 'calls', 'dispute_' || p_outcome, jsonb_build_object('call_id', q.id, 'note', v_note, 'by', auth.uid()));
  if not v_locked then
    perform public.steps_post_system(q.client_id,
      case p_outcome
        when 'upheld' then 'You were right about ' || coalesce(q.prospect_name, 'that call') || ' — it no longer counts, and we owe you another.'
        else 'We looked again at ' || coalesce(q.prospect_name, 'that call') || ': it stands and still counts.' || coalesce(' ' || v_note, '')
      end,
      jsonb_build_object('call_id', q.id, 'kind', 'dispute_' || p_outcome));
  end if;
  return jsonb_build_object('ok', true, 'call_id', q.id, 'counts', q.counts, 'months', coalesce(v_rc->'months', '[]'::jsonb),
    'locked_month', v_locked,
    'said', case p_outcome when 'upheld' then 'Upheld: it no longer counts.' else 'Rejected: it still counts.' end
         || case when v_locked then ' Its month is locked, so the number and any refund did not move; a task is raised to check it.' else '' end);
end $fn$;


-- ─────────────────────────────────────────────────────────────────────────────
-- 10. Who may call what
-- ─────────────────────────────────────────────────────────────────────────────
-- New functions are executable by PUBLIC by default. The helpers are for the
-- functions above only; the doors are for signed-in users, and each checks who
-- is asking (is_admin, or portal_client_id for the client's three).
revoke all on function public.qcall_mail_html(text, text, text, text, text, text[], text, text, text) from public, anon, authenticated;
revoke all on function public.qcall_queue(text, text, text, text, text, text, uuid, uuid, timestamptz) from public, anon, authenticated;
revoke all on function public.qcall_reminders(uuid) from public, anon, authenticated;
revoke all on function public.qcall_two_times(uuid, text, timestamptz, integer) from public, anon, authenticated;
revoke all on function public.qcall_recount(uuid, date) from public, anon, authenticated;
revoke all on function public.qcall_state(public.qualified_calls) from public, anon, authenticated;
grant execute on function public.qcall_mail_html(text, text, text, text, text, text[], text, text, text),
                          public.qcall_queue(text, text, text, text, text, text, uuid, uuid, timestamptz),
                          public.qcall_reminders(uuid), public.qcall_two_times(uuid, text, timestamptz, integer),
                          public.qcall_recount(uuid, date), public.qcall_state(public.qualified_calls) to service_role;

revoke all on function public.qualified_call_book(uuid, timestamptz, text, text, text, integer, text, text, text),
                       public.qualified_call_move(uuid, timestamptz),
                       public.call_verdict(uuid, boolean, text, boolean),
                       public.call_verdict_by_meeting(uuid, boolean, text, boolean),
                       public.meeting_running_late(uuid, integer),
                       public.call_dispute_settle(uuid, text, text),
                       public.portal_month(), public.portal_calls(),
                       public.portal_call_dispute(uuid, text) from public, anon;
grant execute on function public.qualified_call_book(uuid, timestamptz, text, text, text, integer, text, text, text),
                          public.qualified_call_move(uuid, timestamptz),
                          public.call_verdict(uuid, boolean, text, boolean),
                          public.call_verdict_by_meeting(uuid, boolean, text, boolean),
                          public.meeting_running_late(uuid, integer),
                          public.call_dispute_settle(uuid, text, text),
                          public.portal_month(), public.portal_calls(),
                          public.portal_call_dispute(uuid, text) to authenticated, service_role;
-- sched_book keeps its live grants (service_role only); portal_book_kickoff and
-- free_slots keep theirs: create or replace does not touch them.

notify pgrst, 'reload schema';
