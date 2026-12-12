-- Instagram: the best-evidenced people first.
--
-- The finder (supabase/functions/ig-finder) now gives every person it keeps a
-- fit number, 0 to 100: how clearly their own profile reads as the owner of a
-- real, small US staffing agency (instagram-finder.js, igfFit). It also writes
-- the two or three strongest reasons in a line, so the owner can see why
-- somebody is on the list. Neither says who will buy. Nobody can know that
-- from a profile; the number only puts the clearest owners at the front.
--
-- `note` already holds the person's bio, so the reasons get their own column.
-- A person added by hand, or found before this file ran, has no reasons.

-- The default is 100, not 0: a person the owner adds by hand (the screen sends no fit) is one he
-- chose himself, so he goes ahead of anyone the finder scored. The finder always writes its own fit.
alter table public.ig_prospects add column if not exists fit smallint not null default 100
  check (fit between 0 and 100);
alter table public.ig_prospects add column if not exists why text not null default ''
  check (char_length(why) <= 200);
create index if not exists ig_prospects_fit_idx on public.ig_prospects(status, fit desc, created_at, id);

-- Top today's queue up to the daily number: the highest fit first.
-- This is public.ig_fill_queue() from 20261223_instagram_queue.sql, word for
-- word. ONLY the "order by" moved: it was "created_at, id" and is now
-- "fit desc, created_at, id". Nothing else changed: the same guard, the same
-- day, the same count, the same lock.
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
    order by fit desc, created_at, id limit v_need for update skip locked
  )
  update public.ig_prospects p set status = 'queued', queued_on = v_day
    from pick where p.id = pick.id;
  get diagnostics v_n = row_count;
  return v_n;
end $$;
