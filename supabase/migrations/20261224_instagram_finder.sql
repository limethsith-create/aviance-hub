-- Instagram: the finder. Once a day a small program (supabase/functions/ig-finder)
-- asks a search service for Instagram accounts that match a few phrases, keeps
-- the ones that read as the owner of a US staffing agency on their own account,
-- and adds them to the pool. This file is its settings, its diary and its timer.

alter table public.ig_settings add column if not exists finder_enabled boolean not null default true;
alter table public.ig_settings add column if not exists finder_results_per_day integer not null default 100
  check (finder_results_per_day between 20 and 250);
alter table public.ig_settings add column if not exists finder_min_pool integer not null default 60
  check (finder_min_pool between 0 and 1000);

-- One row per search: what was asked, what came back, how many were kept.
create table if not exists public.ig_finder_runs (
  id bigint generated always as identity primary key,
  day date not null,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  terms text not null default '' check (char_length(terms) <= 600),
  apify_run_id text check (apify_run_id is null or char_length(apify_run_id) <= 80),
  dataset_id text check (dataset_id is null or char_length(dataset_id) <= 80),
  status text not null default 'running' check (status in ('running','done','failed')),
  found integer not null default 0,
  kept integer not null default 0,
  added integer not null default 0,
  note text not null default '' check (char_length(note) <= 400)
);
create index if not exists ig_finder_runs_day_idx on public.ig_finder_runs(day desc, id desc);
alter table public.ig_finder_runs enable row level security;

do $$
begin
  if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'ig_finder_runs' and policyname = 'owner reads instagram finder runs') then
    create policy "owner reads instagram finder runs" on public.ig_finder_runs for select using (public.is_admin());
  end if;
end $$;

-- Every fifteen minutes: start today's search if there is none, or collect the
-- one that is running. The program itself decides; this only wakes it.
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron')
     and exists (select 1 from pg_extension where extname = 'pg_net')
     and not exists (select 1 from cron.job where jobname = 'aviance-instagram-finder') then
    perform cron.schedule('aviance-instagram-finder', '4,19,34,49 * * * *', $job$
  select net.http_post(
    url     := 'https://zjbxnkpktbghhudjbxhk.supabase.co/functions/v1/ig-finder',
    headers := jsonb_build_object('Content-Type', 'application/json',
                                  'x-aviance-secret', public.aviance_webhook_secret()),
    body    := '{}'::jsonb,
    timeout_milliseconds := 55000)
  where public.aviance_webhook_secret() is not null
    and exists (select 1 from public.ig_settings where id = 1 and enabled and finder_enabled);
$job$);
  end if;
end $$;

-- The first message can now name the person's company when the finder read one
-- off their profile. [[...]] is said only when the blank inside it can be filled.
-- Only the untouched starting message is replaced; an owner's own wording stays.
update public.ig_settings set message =
  E'Hey {{first_name|there}}[[, saw you run {{company}}]]. {Quick one|Straight to it|I''ll keep this short}: we book staffing agencies 10 qualified sales meetings a month. If we {miss|fall short|don''t hit 10}, we pay you $7,000.\n\n{Worth a quick chat?|Open to hearing how it works?|Want me to send over how it works?}'
where id = 1 and message like 'Hey {{first_name|there}}, {quick one|straight to it|I''ll keep this short}. We book staffing agencies%';
