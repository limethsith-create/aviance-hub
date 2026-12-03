-- =====================================================================================
-- 20261214  Extra calls are billed, and the hub sees who actually turned up.
--
--  A. EXTRA CALLS. Every booked call over a client's number is $350, no cap.
--     When a month (or a pilot's 30 days) locks with more calls than promised, an invoice
--     for the extra calls is raised as a DRAFT, with a task to check and send it. A draft,
--     because the client has 5 business days to dispute a call (clause 2.3): the owner sends
--     it once the count is settled. It never carries a month_id, so month_fee() and the
--     guarantee refund keep reading the month's own invoice.
--     The agreement says so in clause 3.3.
--
--  B. DID THEY SHOW UP? After every call the hub made a Google Meet for, the attendance
--     checker (edge function attendance-tick, every 5 minutes) asks the Attendance script
--     inside aviancelk@gmail.com who joined that Meet and whether the guest accepted the
--     invite. The answer is kept on the booking or meeting (column `attendance`) and the
--     owner is told: "Dana joined (34 min)" or "Dana did not join. Mark it a no-show?".
--     Nothing is marked for them: a call's outcome moves money (the guarantee), so the
--     hub shows the evidence and the owner presses the button.
--
-- Safe to run twice. Needs 20261213_pilot.sql first (it patches the pilot's clause 3).
-- =====================================================================================

-- ═══ A. extra calls ═════════════════════════════════════════════════════════
alter table public.plan_prices add column if not exists extra_call_fee integer not null default 350;
alter table public.clients     add column if not exists extra_call_fee integer;     -- a one-off price for one client; null = the plan's
update public.plan_prices set extra_call_fee = 350 where extra_call_fee is distinct from 350;

create or replace function public.extra_call_fee_for(p_client uuid)
returns integer language sql stable security definer set search_path to 'public' as $fn$
  select coalesce(c.extra_call_fee, pp.extra_call_fee, 350)
    from public.clients c left join public.plan_prices pp on pp.plan = c.plan
   where c.id = p_client
$fn$;
revoke execute on function public.extra_call_fee_for(uuid) from public, anon;
grant  execute on function public.extra_call_fee_for(uuid) to authenticated;

create or replace function public.trg_extra_calls_invoice()
returns trigger language plpgsql security definer set search_path to 'public' as $fn$
declare
  c public.clients; inv public.invoices; v_n integer; v_fee integer; v_words text;
  v_today date := (now() at time zone coalesce((select us_zone from public.calendar_settings where id = 1), 'America/New_York'))::date;
begin
  if old.locked_at is not null or new.locked_at is null then return new; end if;
  v_n := coalesce(new.calls_delivered, 0) - coalesce(new.calls_promised, 0);
  if v_n <= 0 then return new; end if;
  select * into c from public.clients where id = new.client_id;
  if not found then return new; end if;
  -- one extra-calls invoice per month, however many times it locks
  if exists (select 1 from public.invoices where client_id = c.id and status <> 'void'
             and notes like 'Extra calls, ' || case when c.plan = 'pilot' then 'pilot' else 'month ' || new.month_no end || ':%') then
    return new;
  end if;
  v_fee := public.extra_call_fee_for(c.id);
  insert into public.invoices(client_id, month_id, number, gross_amount, amount, issued_on, due_on, status, notes, is_first, credit_applied, amount_paid)
  values (c.id, null, 'AV-' || to_char(now(), 'YYYY') || '-' || nextval('public.invoice_no_seq'),
          v_n * v_fee, v_n * v_fee, v_today, v_today + 7, 'draft',
          'Extra calls, ' || case when c.plan = 'pilot' then 'pilot' else 'month ' || new.month_no end || ': '
          || v_n || ' booked ' || case when v_n = 1 then 'call' else 'calls' end || ' over your ' || new.calls_promised
          || ' at $' || to_char(v_fee, 'FM999,990') || ' each (' || new.calls_delivered || ' booked in all, clause 3.3).',
          false, 0, 0)
  returning * into inv;
  v_words := c.company || ' got ' || v_n || ' extra ' || case when v_n = 1 then 'call' else 'calls' end
             || ' (' || new.calls_delivered || ' of ' || new.calls_promised || '). Invoice ' || inv.number || ' for $'
             || to_char(inv.amount, 'FM999,999,990') || ' is a draft: send it once no call is disputed (5 business days).';
  perform public.month_task(c.id, 'Send ' || c.company || ' their extra-calls invoice', v_words, v_today + 7);
  perform public.notify_owner('extra_calls', v_words, '#money', 'extra:' || new.id::text, false);
  insert into public.client_events(client_id, area, event, detail)
  values (c.id, 'invoice', 'extra_calls', jsonb_build_object('words', v_words, 'invoice_id', inv.id, 'month_id', new.id,
          'extra', v_n, 'fee', v_fee, 'amount', inv.amount));
  return new;
exception when others then
  raise warning 'extra-calls invoice skipped: %', sqlerrm;
  return new;
end $fn$;
revoke execute on function public.trg_extra_calls_invoice() from public, anon, authenticated;
drop trigger if exists client_months_extra_calls on public.client_months;
create trigger client_months_extra_calls
  after update of locked_at on public.client_months
  for each row execute function public.trg_extra_calls_invoice();

-- the agreement: clause 3.3 on every plan (the pilot's own clause 3 is patched in 20261213)
select pg_temp.patch_fn('public.agreement_terms(uuid)',
$o$  -- 4. What we need from you$o$,
$n$  -- extra calls: priced per call, no cap
  s3 := s3 || jsonb_build_array(
    '3.3 Extra calls: if we book more than ' || v_calls || ' calls in a '
      || case when c.plan = 'pilot' then 'pilot' else 'month' end || ', each extra booked call is $'
      || to_char(public.extra_call_fee_for(c.id), 'FM999,990') || ', invoiced at the end of that '
      || case when c.plan = 'pilot' then 'pilot' else 'month' end || '. There is no cap.');

  -- 4. What we need from you$n$);

-- ═══ B. did they show up? ═══════════════════════════════════════════════════
alter table public.discovery_bookings add column if not exists attendance jsonb;
alter table public.meetings           add column if not exists attendance jsonb;

-- What the checker should look at now. Calls the hub made a Meet for (so the Meet is owned by
-- aviancelk@gmail.com and Google will tell us who joined), that ended 10 minutes to 2 days ago,
-- still unsettled; plus calls in the next 26 hours, for the invite answer.
create or replace function public.attendance_due(p_limit integer default 25)
returns table(kind text, id uuid, starts_at timestamptz, minutes integer, meet_link text, event_id text,
              guest_email text, guest_name text, phase text)
language sql stable security definer set search_path to 'public' as $fn$
  with calls as (
    select 'booking'::text as kind, b.id, b.call_at as starts_at, coalesce(b.minutes, 30) as minutes, b.meet_link,
           b.calendar_event_id as event_id, b.email as guest_email, b.name as guest_name, b.attendance, b.status
      from public.discovery_bookings b
     where b.call_at is not null and b.meet_link like '%meet.google.com/%' and b.calendar_event_id is not null
       and coalesce(b.status, '') not in ('cancelled', 'lost')
    union all
    select 'meeting', m.id, m.starts_at, coalesce(m.minutes, 30), m.meet_link, m.calendar_event_id,
           m.guest_email, m.guest_name, m.attendance, m.status
      from public.meetings m
     where m.meet_link like '%meet.google.com/%' and m.calendar_event_id is not null
       and coalesce(m.status, '') <> 'cancelled'
  )
  select kind, id, starts_at, minutes, meet_link, event_id, guest_email, guest_name,
         case when starts_at > now() then 'before' else 'after' end
    from calls
   where (
           -- after: ended at least 10 minutes ago, at most 2 days ago, no final answer yet,
           -- and not asked in the last 15 minutes (Google can take a while to write it up)
           starts_at + make_interval(mins => minutes + 10) <= now()
       and starts_at >= now() - interval '2 days'
       and coalesce(attendance->>'status', 'pending') in ('pending', 'checking')
       and coalesce((attendance->>'checked_at')::timestamptz, 'epoch') < now() - interval '15 minutes'
     ) or (
           -- before: within 26 hours, the invite answer not looked at in the last 3 hours
           starts_at > now() and starts_at <= now() + interval '26 hours'
       and coalesce((attendance->>'rsvp_at')::timestamptz, 'epoch') < now() - interval '3 hours'
     )
   order by starts_at
   limit greatest(1, least(coalesce(p_limit, 25), 100))
$fn$;
revoke execute on function public.attendance_due(integer) from public, anon, authenticated;

-- The checker's answer. p_result from the edge function:
--   {phase:'before'|'after', rsvp:'yes'|'no'|'maybe'|'no_answer'|null,
--    status:'joined'|'no_show'|'nobody'|'checking'|'unavailable', guest_minutes, host_joined,
--    participants:[{name, minutes}], note}
create or replace function public.attendance_save(p_kind text, p_id uuid, p_result jsonb)
returns jsonb language plpgsql security definer set search_path to 'public' as $fn$
declare
  v_old jsonb; v_new jsonb; v_name text; v_start timestamptz; v_client uuid;
  v_status text := coalesce(p_result->>'status', '');
  v_phase text := coalesce(p_result->>'phase', 'after');
  v_rsvp text := nullif(p_result->>'rsvp', '');
  v_tries integer; v_link text;
begin
  if p_kind = 'booking' then
    select attendance, coalesce(nullif(name, ''), email), call_at into v_old, v_name, v_start from public.discovery_bookings where id = p_id;
    v_link := '#calendar';
  elsif p_kind = 'meeting' then
    select attendance, coalesce(nullif(guest_name, ''), nullif(title, ''), guest_email), starts_at, client_id into v_old, v_name, v_start, v_client
      from public.meetings where id = p_id;
    v_link := '#calendar';
  else
    raise exception 'Unknown call kind.';
  end if;
  if not found then return jsonb_build_object('ok', false, 'error', 'gone'); end if;
  v_old := coalesce(v_old, '{}'::jsonb);
  v_new := v_old;

  if v_rsvp is not null then
    v_new := v_new || jsonb_build_object('rsvp', v_rsvp, 'rsvp_at', now());
    if v_rsvp = 'no' and coalesce(v_old->>'rsvp', '') <> 'no' then
      perform public.notify_owner('call_declined',
        v_name || ' declined the invite for the call on ' || public.disc_when(v_start, 'Asia/Colombo') || '.',
        v_link, 'declined:' || p_id::text, false);
    end if;
  end if;

  if v_phase = 'after' then
    v_tries := coalesce((v_old->>'tries')::integer, 0) + 1;
    -- Google writes the record up a little after the call: keep asking for 3 hours, then settle
    if v_status in ('checking', 'nobody') and v_tries < 12 and now() < v_start + interval '4 hours' then
      v_status := 'checking';
    elsif v_status = 'checking' then
      v_status := 'unknown';
    end if;
    v_new := v_new || jsonb_build_object(
      'status', v_status, 'checked_at', now(), 'tries', v_tries,
      'guest_minutes', p_result->'guest_minutes', 'host_joined', p_result->'host_joined',
      'participants', coalesce(p_result->'participants', '[]'::jsonb),
      'note', nullif(left(coalesce(p_result->>'note', ''), 300), ''));

    if coalesce(v_old->>'status', '') is distinct from v_status then
      if v_status = 'joined' then
        perform public.notify_owner('call_joined',
          v_name || ' joined the call' || coalesce(' (' || (p_result->>'guest_minutes') || ' min)', '') || '. Mark how it went.',
          v_link, 'joined:' || p_id::text, false);
      elsif v_status in ('no_show', 'nobody') then
        perform public.notify_owner('call_no_show',
          v_name || ' did not join the call. Check, then mark it a no-show.',
          v_link, 'noshow:' || p_id::text, false);
      end if;
      if v_client is not null and v_status in ('joined', 'no_show', 'nobody') then
        insert into public.client_events(client_id, area, event, detail)
        values (v_client, 'meeting', 'attendance', jsonb_build_object(
          'words', case when v_status = 'joined'
                        then v_name || ' joined' || coalesce(' for ' || (p_result->>'guest_minutes') || ' minutes', '') || ' (from Google Meet).'
                        else v_name || ' did not join (from Google Meet).' end,
          'meeting_id', p_id, 'status', v_status));
      end if;
    end if;
  end if;

  if p_kind = 'booking' then update public.discovery_bookings set attendance = v_new where id = p_id;
  else update public.meetings set attendance = v_new where id = p_id; end if;
  return jsonb_build_object('ok', true, 'status', v_new->>'status', 'rsvp', v_new->>'rsvp');
end $fn$;
revoke execute on function public.attendance_save(text, uuid, jsonb) from public, anon, authenticated;

-- every 5 minutes, the same way the alerts job runs
do $$
begin
  if exists (select 1 from cron.job where jobname = 'aviance-attendance') then
    perform cron.unschedule('aviance-attendance');
  end if;
  perform cron.schedule('aviance-attendance', '*/5 * * * *', $job$
  select net.http_post(
    url     := 'https://zjbxnkpktbghhudjbxhk.supabase.co/functions/v1/attendance-tick',
    headers := jsonb_build_object('Content-Type', 'application/json',
                                  'x-aviance-secret', public.aviance_webhook_secret()),
    body    := '{}'::jsonb,
    timeout_milliseconds := 55000)
  where public.aviance_webhook_secret() is not null;
  $job$);
end $$;
