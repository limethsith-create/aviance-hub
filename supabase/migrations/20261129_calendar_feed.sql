-- Your Aviance calendar, on your phone and your laptop.
-- Paste the whole file and run it once. Safe to run twice.
--
-- This makes a private, read-only calendar feed. Your phone and your laptop
-- both subscribe to the same web address, so they always agree with each
-- other and with the hub, without either of them having to talk to the other.
--
-- The address contains a secret the DATABASE makes up, not one anybody types.
-- Nobody else can read the feed without it. If it ever gets out, press Replace
-- on the Calendar screen and the old address stops working immediately.

create table if not exists public.calendar_feeds (
  id          uuid primary key default extensions.gen_random_uuid(),
  token       text not null unique,
  label       text not null default 'My devices',
  revoked_at  timestamptz,
  last_read_at timestamptz,
  reads       integer not null default 0,
  created_at  timestamptz not null default now()
);

comment on table public.calendar_feeds is
  'Private calendar feed addresses. The token is the whole secret, so this table is owner-only.';

alter table public.calendar_feeds enable row level security;

-- Only the owner. The feed itself is served by an edge function holding the
-- service key, so nothing on the public internet needs a policy here.
drop policy if exists calendar_feeds_admin on public.calendar_feeds;
create policy calendar_feeds_admin on public.calendar_feeds
  for all to authenticated using (public.is_admin()) with check (public.is_admin());

-- Hand back the live address, making one the first time it is asked for.
-- The secret is generated here, by Postgres, and never passes through anybody
-- else's hands on its way to being created.
create or replace function public.calendar_feed_token()
returns text language plpgsql security definer set search_path to 'public' as $fn$
declare t text;
begin
  if not public.is_admin() then
    raise exception 'Only the owner has a calendar feed.';
  end if;
  select token into t from public.calendar_feeds
   where revoked_at is null order by created_at desc limit 1;
  if t is not null then return t; end if;

  t := encode(extensions.gen_random_bytes(24), 'hex');
  insert into public.calendar_feeds(token) values (t);
  return t;
end $fn$;

-- Start again with a new address. The old one stops working the moment this
-- returns, which is what you want the day a laptop goes missing.
create or replace function public.calendar_feed_replace()
returns text language plpgsql security definer set search_path to 'public' as $fn$
declare t text;
begin
  if not public.is_admin() then
    raise exception 'Only the owner can replace the calendar feed.';
  end if;
  update public.calendar_feeds set revoked_at = now() where revoked_at is null;
  t := encode(extensions.gen_random_bytes(24), 'hex');
  insert into public.calendar_feeds(token) values (t);
  return t;
end $fn$;

revoke execute on function public.calendar_feed_token()   from public, anon;
revoke execute on function public.calendar_feed_replace() from public, anon;
grant  execute on function public.calendar_feed_token()   to authenticated;
grant  execute on function public.calendar_feed_replace() to authenticated;

-- Everything the feed shows, in one place, so the edge function stays a
-- formatter and the decisions about WHAT goes in a calendar live here.
--   call      a booked sales call, with whoever it is with, and every discovery
--             call booked on the website (discovery_bookings), with its Meet link
--   block     time you have marked busy
--   month     the day a client's month ends, and whether it is on track
--   invoice   the day an invoice is due
--   task      anything with a due date that is not done
create or replace view public.v_calendar_feed as
  -- A client's prospect call (kind 'qualified') is on the CLIENT's calendar, run
  -- by the client. It is in this feed so he can see the day, but as 'client_call':
  -- no alarm, and shown as free time, so his phone never tells him he is busy
  -- for a call he is not on. The stored kind 'onboarding' is the call people
  -- now know as the Launch call, so that is what it is called here too.
  select 'call-' || m.id::text                        as uid,
         case when m.kind = 'qualified' then 'client_call' else 'call' end as kind,
         m.starts_at                                  as starts_at,
         m.starts_at + make_interval(mins => coalesce(m.minutes, 30)) as ends_at,
         false                                        as all_day,
         case
           when m.kind = 'qualified' then
             coalesce(nullif(btrim(c.company), ''), 'A client') || ' - call with '
             || coalesce(nullif(btrim(m.guest_name), ''), 'a prospect')
           else coalesce(nullif(btrim(m.title), ''),
             case m.kind when 'kickoff' then 'Kickoff call'
                         when 'onboarding' then 'Launch call'
                         else initcap(coalesce(m.kind, 'call')) || ' call' end
             || ' - '
             || coalesce(nullif(btrim(c.company), ''), nullif(btrim(m.guest_name), ''), 'a guest'))
         end                                          as summary,
         concat_ws(E'\n',
           nullif(btrim(coalesce(c.company, m.guest_name, '')), ''),
           nullif(btrim(coalesce(c.contact_email, m.guest_email, '')), ''),
           case when m.plan is not null then 'Plan: ' || initcap(m.plan) end,
           nullif(btrim(m.notes), ''))                as detail,
         nullif(btrim(m.meet_link), '')               as link,
         m.created_at                                 as changed_at
    from public.meetings m
    left join public.clients c on c.id = m.client_id
   where coalesce(m.status, 'booked') not in ('cancelled', 'canceled')
     and m.starts_at > now() - interval '60 days'

  -- A discovery call booked on the website. Kind 'call', so the feed gives it the same
  -- 10-minute alarm as every other call, and the Meet link is the event's link. A cancelled
  -- one (moved, booked again, or cancelled) is left out; so is a lost one still to come,
  -- because that call is not going to happen. A lost or no-show call in the past stays, as
  -- the record of what was on the day.
  union all
  select 'discovery-' || d.id::text, 'call',
         d.call_at,
         d.call_at + make_interval(mins => coalesce(d.minutes, 30)),
         false,
         'Discovery call - ' || coalesce(nullif(btrim(d.company), ''), nullif(btrim(d.name), ''), 'a prospect'),
         concat_ws(E'\n',
           nullif(btrim(coalesce(d.name, '') || coalesce(', ' || nullif(btrim(d.role), ''), '')), ''),
           nullif(btrim(d.email), ''),
           case when nullif(btrim(d.phone), '') is not null then 'Phone: ' || btrim(d.phone) end,
           case when d.plan is not null then 'Plan they picked: ' || initcap(d.plan) end,
           case when nullif(btrim(d.timezone), '') is not null then 'Their time zone: ' || btrim(d.timezone) end,
           case d.status when 'no_show' then 'They did not come.' when 'held' then 'Call done.'
                         when 'won' then 'Won.' when 'lost' then 'Lost.' end),
         nullif(btrim(d.meet_link), ''),
         d.created_at
    from public.discovery_bookings d
   where d.status not in ('cancelled', 'canceled')
     and not (d.status = 'lost' and d.call_at > now())
     and d.call_at > now() - interval '60 days'

  union all
  select 'block-' || b.id::text, 'block',
         b.starts_at, b.ends_at, false,
         'Busy' || case when nullif(btrim(b.reason), '') is not null
                        then ' - ' || btrim(b.reason) else '' end,
         nullif(btrim(b.reason), ''), null, b.created_at
    from public.calendar_blocks b
   where b.ends_at > now() - interval '60 days'

  union all
  select 'month-' || cm.id::text, 'month',
         cm.ends_on::timestamptz, (cm.ends_on + 1)::timestamptz, true,
         coalesce(cl.company, 'A client') || ' - month ' || cm.month_no || ' ends',
         cm.calls_delivered || ' of ' || cm.calls_promised || ' booked'
           || case when cm.calls_delivered >= cm.calls_promised then '. Hit.'
                   else '. ' || (cm.calls_promised - cm.calls_delivered) || ' short.' end,
         null, cm.created_at
    from public.client_months cm
    join public.clients cl on cl.id = cm.client_id
   where cm.verdict = 'open'
     and cm.ends_on > current_date - 60

  union all
  select 'invoice-' || i.id::text, 'invoice',
         i.due_on::timestamptz, (i.due_on + 1)::timestamptz, true,
         'Invoice ' || coalesce(i.number, '') || ' due'
           || case when cl.company is not null then ' - ' || cl.company else '' end,
         '$' || to_char(i.amount, 'FM999,999,990') || ' due.',
         null, i.created_at
    from public.invoices i
    left join public.clients cl on cl.id = i.client_id
   where i.status not in ('paid', 'void')
     and i.due_on is not null
     and i.due_on > current_date - 60

  union all
  select 'task-' || t.id::text, 'task',
         t.due_on::timestamptz, (t.due_on + 1)::timestamptz, true,
         t.title,
         concat_ws(E'\n', nullif(btrim(t.detail), ''), nullif(cl.company, '')),
         null, t.created_at
    from public.tasks t
    left join public.clients cl on cl.id = t.client_id
   where t.status not in ('done', 'cancelled')
     and t.due_on is not null
     and t.due_on > current_date - 60;

comment on view public.v_calendar_feed is
  'Everything that belongs in a calendar: calls (meetings and website discovery calls), busy time, month deadlines, invoices due, tasks due. Sixty days back, everything forward.';

-- ── proof ───────────────────────────────────────────────────────────────────
select 'calendar_feeds' as part, count(*) from information_schema.tables
  where table_schema='public' and table_name='calendar_feeds'
union all select 'v_calendar_feed', count(*) from information_schema.views
  where table_schema='public' and table_name='v_calendar_feed'
union all select 'things in the feed now', count(*) from public.v_calendar_feed;
