-- Instagram: a pool of people to message by hand, and a queue of today's.
--
-- Nothing here sends anything. Instagram has no approved way to message a
-- stranger from a program, so the owner sends each message from their own
-- phone. What runs by itself is the list: every hour, in US waking hours, the
-- database tops today's queue up to the daily number from the pool, and tells
-- the owner once that it is ready. The hub's Instagram screen reads the queue.

create table if not exists public.ig_settings (
  id integer primary key default 1 check (id = 1),
  enabled boolean not null default true,
  daily_target integer not null default 20 check (daily_target between 1 and 40),
  window_start time not null default '07:00',
  window_end time not null default '22:00',
  message text not null default '' check (char_length(message) <= 1000),
  updated_at timestamptz not null default now()
);

insert into public.ig_settings (id, message) values (1,
  E'Hey {{first_name|there}}, {quick one|straight to it|I''ll keep this short}. We book staffing agencies 10 qualified sales meetings a month. If we {miss|fall short|don''t hit 10}, we pay you $7,000.\n\n{Worth a quick chat?|Open to hearing how it works?|Want me to send over how it works?}')
on conflict (id) do nothing;

create table if not exists public.ig_prospects (
  id bigint generated always as identity primary key,
  handle text not null unique check (handle ~ '^[a-z0-9._]{1,30}$'),
  full_name text not null default '' check (char_length(full_name) <= 120),
  first_name text not null default '' check (char_length(first_name) <= 60),
  company text not null default '' check (char_length(company) <= 160),
  role text not null default '' check (char_length(role) <= 120),
  state text not null default '' check (char_length(state) <= 60),
  tz text not null default 'America/New_York' check (char_length(tz) <= 64),
  source_url text not null default '' check (char_length(source_url) <= 500),
  note text not null default '' check (char_length(note) <= 500),
  status text not null default 'new' check (status in ('new','queued','sent','replied','skipped')),
  queued_on date,
  sent_at timestamptz,
  replied_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists ig_prospects_status_idx on public.ig_prospects(status, created_at);

alter table public.ig_settings enable row level security;
alter table public.ig_prospects enable row level security;

do $$
begin
  if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'ig_settings' and policyname = 'owner reads instagram settings') then
    create policy "owner reads instagram settings" on public.ig_settings for select using (public.is_admin());
    create policy "owner changes instagram settings" on public.ig_settings for update using (public.is_admin()) with check (public.is_admin());
  end if;
  if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'ig_prospects' and policyname = 'owner reads instagram prospects') then
    create policy "owner reads instagram prospects" on public.ig_prospects for select using (public.is_admin());
    create policy "owner adds instagram prospects" on public.ig_prospects for insert with check (public.is_admin());
    create policy "owner changes instagram prospects" on public.ig_prospects for update using (public.is_admin()) with check (public.is_admin());
    create policy "owner removes instagram prospects" on public.ig_prospects for delete using (public.is_admin());
  end if;
end $$;

-- A handle is stored the way Instagram spells it: no @, no address, lower case.
-- The person's time zone comes from their state, the same way a lead's does.
create or replace function public.ig_prospect_tidy()
returns trigger language plpgsql set search_path to 'public' as $$
declare h text;
begin
  h := lower(btrim(coalesce(new.handle, '')));
  h := regexp_replace(h, '^https?://', '');
  h := regexp_replace(h, '^(www\.)?instagram\.com/', '');
  h := regexp_replace(h, '[/?#].*$', '');
  h := regexp_replace(h, '^@+', '');
  new.handle := h;
  new.full_name := btrim(coalesce(new.full_name, ''));
  new.first_name := btrim(coalesce(new.first_name, ''));
  if new.first_name = '' and new.full_name <> '' then
    new.first_name := initcap(split_part(new.full_name, ' ', 1));
  end if;
  new.state := btrim(coalesce(new.state, ''));
  new.tz := public.sender_lead_tz(jsonb_build_object('state', new.state), 'America/New_York');
  return new;
end $$;

do $$
begin
  if not exists (select 1 from pg_trigger where tgname = 'ig_prospect_tidy' and tgrelid = 'public.ig_prospects'::regclass) then
    create trigger ig_prospect_tidy before insert or update of handle, full_name, first_name, state
      on public.ig_prospects for each row execute function public.ig_prospect_tidy();
  end if;
end $$;

-- Top today's queue up to the daily number. "Today" is the US east-coast day.
-- Waiting messages from an earlier day still count, so the queue never grows
-- past one day's worth. Returns how many people were added.
-- Only the database's own timer and the owner may call it.
create or replace function public.ig_fill_queue()
returns integer language plpgsql security definer set search_path to 'public' as $$
declare s public.ig_settings; v_day date; v_have integer; v_need integer; v_n integer := 0;
begin
  if session_user = 'authenticator' and not public.is_admin() then
    raise exception 'Only the owner can do this.';
  end if;
  select * into s from public.ig_settings where id = 1;
  if not found or not s.enabled then return 0; end if;
  v_day := (now() at time zone 'America/New_York')::date;
  select count(*) into v_have from public.ig_prospects
    where status = 'queued'
       or (status in ('sent','replied') and (sent_at at time zone 'America/New_York')::date = v_day);
  v_need := s.daily_target - v_have;
  if v_need <= 0 then return 0; end if;
  with pick as (
    select id from public.ig_prospects where status = 'new'
    order by created_at, id limit v_need for update skip locked
  )
  update public.ig_prospects p set status = 'queued', queued_on = v_day
    from pick where p.id = pick.id;
  get diagnostics v_n = row_count;
  return v_n;
end $$;

-- The hourly timer. In US waking hours it fills the queue, tells the owner once
-- a day that it is ready, and once a week if the pool is running out.
create or replace function public.ig_tick()
returns void language plpgsql security definer set search_path to 'public' as $$
declare s public.ig_settings; v_now timestamp; v_day date; v_waiting integer; v_pool integer;
begin
  if session_user = 'authenticator' and not public.is_admin() then
    raise exception 'Only the owner can do this.';
  end if;
  select * into s from public.ig_settings where id = 1;
  if not found or not s.enabled then return; end if;
  v_now := now() at time zone 'America/New_York';
  v_day := v_now::date;
  if v_now::time < s.window_start or v_now::time >= s.window_end then return; end if;
  perform public.ig_fill_queue();
  select count(*) into v_waiting from public.ig_prospects where status = 'queued';
  select count(*) into v_pool from public.ig_prospects where status = 'new';
  if v_waiting > 0 then
    perform public.notify_owner('ig_queue',
      v_waiting || case when v_waiting = 1 then ' Instagram message is' else ' Instagram messages are' end || ' ready to send today.',
      '#instagram', 'ig_queue:' || v_day, false);
  end if;
  if v_pool < s.daily_target * 2 then
    perform public.notify_owner('ig_pool_low',
      'The Instagram pool is running low: ' || v_pool || ' people left to message. Add more.',
      '#instagram', 'ig_pool_low:' || to_char(v_day, 'IYYY-IW'), false);
  end if;
end $$;

do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron')
     and not exists (select 1 from cron.job where jobname = 'aviance-instagram-queue') then
    perform cron.schedule('aviance-instagram-queue', '12 * * * *', 'select public.ig_tick();');
  end if;
end $$;
