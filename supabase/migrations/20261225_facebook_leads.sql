-- Facebook: people in the owner's groups who are asking for clients.
--
-- Nothing here posts, comments or messages on Facebook, and nothing here
-- reaches out of the database. A Chrome add-on on the owner's laptop reads
-- his own groups feed every half hour, keeps the posts where somebody is
-- asking for help getting clients (facebook-spotter.js decides), and hands
-- them to fb_report() below. The database writes each one down once, tells
-- the owner once, and the hub's Facebook screen shows it with a reply ready
-- to copy. The owner pastes the reply himself.
--
-- Safe to run twice.

-- One row: the switch, how often the add-on looks, and the owner's own reply
-- texts by kind ({"pay": "...", "struggling": "...", "howto": "..."}; a kind
-- left out or blank uses the built-in wording).
create table if not exists public.fb_settings (
  id integer primary key default 1 check (id = 1),
  enabled boolean not null default true,
  interval_minutes integer not null default 30 check (interval_minutes between 20 and 240),
  extra_groups integer not null default 2 check (extra_groups between 0 and 5),
  replies jsonb not null default '{}'::jsonb check (jsonb_typeof(replies) = 'object' and char_length(replies::text) <= 4000),
  last_scan_at timestamptz,
  last_scan_note text not null default '' check (char_length(last_scan_note) <= 300),
  updated_at timestamptz not null default now()
);

insert into public.fb_settings (id) values (1) on conflict (id) do nothing;

-- One row per post worth answering. post_key is the add-on's name for the
-- post (group + author + its first words): the same post seen again at the
-- next scan is the same row, so the owner is told about it once.
create table if not exists public.fb_leads (
  id bigint generated always as identity primary key,
  post_key text not null unique check (char_length(post_key) between 4 and 80),
  kind text not null check (kind in ('pay','struggling','howto')),
  why text not null default '' check (char_length(why) <= 200),
  text text not null default '' check (char_length(text) <= 2000),
  reply text not null default '' check (char_length(reply) <= 800),
  group_id text not null default '' check (char_length(group_id) <= 64),
  group_name text not null default '' check (char_length(group_name) <= 120),
  author_id text not null default '' check (char_length(author_id) <= 64),
  author_name text not null default '' check (char_length(author_name) <= 120),
  group_url text not null default '' check (char_length(group_url) <= 200),
  author_url text not null default '' check (char_length(author_url) <= 200),
  post_url text not null default '' check (char_length(post_url) <= 500),
  status text not null default 'new' check (status in ('new','replied','skipped')),
  found_at timestamptz not null default now(),
  replied_at timestamptz
);
create index if not exists fb_leads_status_idx on public.fb_leads(status, found_at desc);

-- A short diary: one row per scan. Only the newest 500 are kept.
create table if not exists public.fb_scans (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  seen integer not null default 0 check (seen >= 0),
  matched integer not null default 0 check (matched >= 0),
  added integer not null default 0 check (added >= 0),
  note text not null default '' check (char_length(note) <= 300)
);

alter table public.fb_settings enable row level security;
alter table public.fb_leads enable row level security;
alter table public.fb_scans enable row level security;

-- Only the owner reads or changes any of it. There is no insert policy on
-- purpose: a lead or a scan is written by fb_report() and by nothing else.
do $$
begin
  if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'fb_settings' and policyname = 'owner reads facebook settings') then
    create policy "owner reads facebook settings" on public.fb_settings for select using (public.is_admin());
    create policy "owner changes facebook settings" on public.fb_settings for update using (public.is_admin()) with check (public.is_admin());
  end if;
  if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'fb_leads' and policyname = 'owner reads facebook leads') then
    create policy "owner reads facebook leads" on public.fb_leads for select using (public.is_admin());
    create policy "owner changes facebook leads" on public.fb_leads for update using (public.is_admin()) with check (public.is_admin());
  end if;
  if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'fb_scans' and policyname = 'owner reads facebook scans') then
    create policy "owner reads facebook scans" on public.fb_scans for select using (public.is_admin());
  end if;
end $$;

-- Somebody who is not signed in has no business with these tables at all.
revoke all on public.fb_settings, public.fb_leads, public.fb_scans from anon;
revoke insert, delete, truncate on public.fb_settings, public.fb_leads, public.fb_scans from authenticated;
grant select, update on public.fb_settings, public.fb_leads to authenticated;
grant select on public.fb_scans to authenticated;

-- A piece of text from the add-on, made safe to store: no control characters,
-- no stray spaces, never longer than p_max. Never raises.
create or replace function public.fb_clip(p_text text, p_max integer)
returns text language sql immutable set search_path to 'public' as $fn$
  select left(btrim(regexp_replace(coalesce(p_text, ''), '[\x01-\x08\x0B\x0C\x0E-\x1F\x7F]', '', 'g')), greatest(coalesce(p_max, 0), 0))
$fn$;

-- A whole number out of a jsonb field, or 0. Never raises.
create or replace function public.fb_count(p_value text)
returns integer language sql immutable set search_path to 'public' as $fn$
  select case when p_value ~ '^\d{1,6}$' then p_value::integer else 0 end
$fn$;

-- What the add-on calls after each scan.
--   p_posts  the posts worth answering, as fbsPick() returns them:
--            [{key, kind, why, text, reply, group_id, group_name, author_id, author_name, post_url}]
--   p_scan   {seen, matched, note}: how many posts it looked at, how many passed
-- Returns {added, known}: new rows written, and posts it already had.
--
-- Only the owner may call it (the add-on signs in as him). Every field is
-- checked and cut to length here, whatever the add-on sent. A post that is
-- malformed is left out; it does not stop the others. Fifty posts at most.
-- The owner is told once per post: the dedupe key is the post's own key.
-- The addresses are built here, from ids that are letters, digits and dots
-- only, so a row can never carry a link to anywhere but facebook.com.
-- While the spotter is switched off, the scan is still written down but no
-- post is saved and nobody is told.
create or replace function public.fb_report(p_posts jsonb, p_scan jsonb default '{}'::jsonb)
returns jsonb language plpgsql security definer set search_path to 'public' as $fn$
declare
  r jsonb; v_on boolean := true; v_id bigint;
  v_key text; v_kind text; v_text text; v_gid text; v_aid text; v_gname text; v_aname text; v_post text;
  v_added integer := 0; v_known integer := 0;
  v_scan jsonb := case when jsonb_typeof(p_scan) = 'object' then p_scan else '{}'::jsonb end;
  v_note text;
begin
  if session_user = 'authenticator' and not public.is_admin() then
    raise exception 'Only the owner can do this.';
  end if;

  select enabled into v_on from public.fb_settings where id = 1;
  v_on := coalesce(v_on, true);

  if v_on and jsonb_typeof(p_posts) = 'array' then
    for r in select value from jsonb_array_elements(p_posts) with ordinality as t(value, n) order by n limit 50 loop
      begin
        if jsonb_typeof(r) <> 'object' then continue; end if;
        v_key := btrim(coalesce(r ->> 'key', r ->> 'post_key', ''));
        v_kind := coalesce(r ->> 'kind', '');
        v_text := public.fb_clip(r ->> 'text', 2000);
        if v_key !~ '^[A-Za-z0-9_.:-]{4,80}$' or v_kind not in ('pay','struggling','howto') or v_text = '' then continue; end if;

        v_gid := btrim(coalesce(r ->> 'group_id', ''));
        v_aid := btrim(coalesce(r ->> 'author_id', ''));
        if v_gid !~ '^[A-Za-z0-9.]{1,64}$' then v_gid := ''; end if;
        if v_aid !~ '^[A-Za-z0-9.]{1,64}$' then v_aid := ''; end if;
        v_gname := public.fb_clip(r ->> 'group_name', 120);
        v_aname := public.fb_clip(r ->> 'author_name', 120);
        v_post := btrim(coalesce(r ->> 'post_url', ''));
        if char_length(v_post) > 500 or v_post !~ '^https://www\.facebook\.com/[A-Za-z0-9/_.?=&%:-]+$' then v_post := ''; end if;

        v_id := null;
        insert into public.fb_leads (post_key, kind, why, text, reply, group_id, group_name, author_id, author_name,
                                     group_url, author_url, post_url)
        values (v_key, v_kind, public.fb_clip(r ->> 'why', 200), v_text, public.fb_clip(r ->> 'reply', 800),
                v_gid, v_gname, v_aid, v_aname,
                case when v_gid <> '' and v_aid <> '' then 'https://www.facebook.com/groups/' || v_gid || '/' else '' end,
                case when v_gid <> '' and v_aid <> '' then 'https://www.facebook.com/groups/' || v_gid || '/user/' || v_aid || '/' else '' end,
                v_post)
        on conflict (post_key) do nothing
        returning id into v_id;

        if v_id is null then
          v_known := v_known + 1;
          continue;
        end if;
        v_added := v_added + 1;

        -- telling the owner must never undo the row that was just written
        begin
          perform public.notify_owner('fb_lead',
            coalesce(nullif(v_aname, ''), 'Someone') || ' in ' || coalesce(nullif(v_gname, ''), 'a Facebook group')
              || E'\n' || left(v_text, 200),
            '#facebook', 'fb_lead:' || v_key, false);
        exception when others then null;
        end;
      exception when others then
        null;   -- one bad post is skipped; the rest still go in
      end;
    end loop;
  end if;

  -- the diary and the "last scan" line, which must not fail the call either
  begin
    v_note := public.fb_clip(v_scan ->> 'note', 300);
    insert into public.fb_scans (seen, matched, added, note)
    values (public.fb_count(v_scan ->> 'seen'), public.fb_count(v_scan ->> 'matched'), v_added, v_note);
    delete from public.fb_scans where id not in (select id from public.fb_scans order by id desc limit 500);
    update public.fb_settings set last_scan_at = now(), last_scan_note = v_note where id = 1;
  exception when others then null;
  end;

  return jsonb_build_object('added', v_added, 'known', v_known);
end $fn$;

-- The owner answered a post, or decided not to. 'new' puts it back.
create or replace function public.fb_mark(p_id bigint, p_status text)
returns boolean language plpgsql security definer set search_path to 'public' as $fn$
declare v_n integer;
begin
  if session_user = 'authenticator' and not public.is_admin() then
    raise exception 'Only the owner can do this.';
  end if;
  if p_status is null or p_status not in ('new','replied','skipped') then
    raise exception 'A lead is new, replied or skipped.';
  end if;
  update public.fb_leads
     set status = p_status,
         replied_at = case when p_status = 'replied' then now() else null end
   where id = p_id;
  get diagnostics v_n = row_count;
  return v_n > 0;
end $fn$;

revoke execute on function public.fb_report(jsonb, jsonb) from public, anon;
revoke execute on function public.fb_mark(bigint, text) from public, anon;
grant execute on function public.fb_report(jsonb, jsonb) to authenticated, service_role;
grant execute on function public.fb_mark(bigint, text) to authenticated, service_role;

-- The alert has a name the owner can switch off under Settings. skip_own is
-- false on purpose: the add-on is signed in as the owner, so every one of
-- these is "his own action", and he still wants to hear about it.
do $$
begin
  if to_regclass('public.owner_alert_kinds') is not null then
    insert into public.owner_alert_kinds (kind, label, mode, skip_own, source)
    values ('fb_lead', 'Facebook: someone is asking for clients', 'instant', false, 'fb_report')
    on conflict (kind) do nothing;
  end if;
exception when others then
  null;   -- alerts are not set up in this database: fb_report still saves the leads
end $$;

-- (No realtime publication here: the Instagram tables are not in it either.
--  The screen re-reads once a minute, and the alert itself arrives through
--  owner_alerts, which is.)

-- How to check it worked (in the Supabase SQL editor, which may call these):
--
--   select public.fb_report(
--     '[{"key":"fbtest0001","kind":"pay","why":"Test.","text":"Is there someone I can pay to get contracts for my agency?",
--        "reply":"Hi there, test.","group_id":"123","group_name":"Test group","author_id":"456","author_name":"Test Person"},
--       {"key":"bad key!","kind":"pay","text":"left out: the key is not a key"},
--       "left out: not an object"]'::jsonb,
--     '{"seen": 3, "matched": 1, "note": "a test"}'::jsonb);
--   -- expect {"added": 1, "known": 0}; run it again and expect {"added": 0, "known": 1}
--
--   select post_key, kind, status, group_url, author_url from public.fb_leads where post_key = 'fbtest0001';
--   -- expect https://www.facebook.com/groups/123/ and https://www.facebook.com/groups/123/user/456/
--
--   select kind, text, link, hits from public.owner_alerts where dedupe_key = 'fb_lead:fbtest0001';
--   -- expect one row, link '#facebook', however many times the report was sent
--
--   select seen, matched, added, note from public.fb_scans order by id desc limit 2;
--   select last_scan_at, last_scan_note from public.fb_settings;
--
--   select public.fb_mark((select id from public.fb_leads where post_key = 'fbtest0001'), 'skipped');
--   -- then tidy up (the SQL editor may; the hub may not):
--   delete from public.fb_leads where post_key = 'fbtest0001';
--   delete from public.owner_alerts where dedupe_key = 'fb_lead:fbtest0001';
