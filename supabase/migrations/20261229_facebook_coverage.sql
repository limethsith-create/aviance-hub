-- Facebook: which groups were read, and how deep.
--
-- The owner looked at a scan that said "18 posts" and could not tell which of his
-- forty groups those came from, or whether the rest had been looked at at all. The
-- add-on now reads at least 15 posts down each group's own page and tells the hub,
-- with every scan, what each group gave. This file keeps that:
--
--   public.fb_groups   one row per group: its name, when it was last read, how many
--                      posts that reading gave, and the running total
--   fb_scans.groups    how many groups one scan touched
--   fb_report()        the same function as 20261225_facebook_leads.sql, word for
--                      word, plus two blocks at the end that fill fb_groups from
--                      p_scan.known (every group the owner is in) and p_scan.groups
--                      (what this scan read). An older add-on that sends neither
--                      still works: both blocks do nothing.

create table if not exists public.fb_groups (
  group_id text primary key check (group_id ~ '^[A-Za-z0-9._-]{1,80}$'),
  name text not null default '' check (char_length(name) <= 120),
  first_seen_at timestamptz not null default now(),
  last_read_at timestamptz,        -- the last scan in which it gave a post or its own page was opened
  last_direct_at timestamptz,      -- the last time its own page was opened
  last_posts integer not null default 0 check (last_posts >= 0),
  posts_total bigint not null default 0 check (posts_total >= 0),
  reads integer not null default 0 check (reads >= 0)
);
create index if not exists fb_groups_read_idx on public.fb_groups(last_read_at desc nulls last);
alter table public.fb_groups enable row level security;
do $$
begin
  if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'fb_groups' and policyname = 'owner reads facebook groups') then
    create policy "owner reads facebook groups" on public.fb_groups for select using (public.is_admin());
  end if;
end $$;
revoke all on public.fb_groups from anon;
revoke insert, update, delete, truncate on public.fb_groups from authenticated;
grant select on public.fb_groups to authenticated;

alter table public.fb_scans add column if not exists groups integer not null default 0 check (groups >= 0);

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
    insert into public.fb_scans (seen, matched, added, note, groups)
    values (public.fb_count(v_scan ->> 'seen'), public.fb_count(v_scan ->> 'matched'), v_added, v_note,
            case when jsonb_typeof(v_scan -> 'groups') = 'array' then least(jsonb_array_length(v_scan -> 'groups'), 80) else 0 end);
    delete from public.fb_scans where id not in (select id from public.fb_scans order by id desc limit 500);
    update public.fb_settings set last_scan_at = now(), last_scan_note = v_note where id = 1;
  exception when others then null;
  end;

  -- Which groups exist (the add-on read the owner's own list), so a group that has not
  -- had its turn yet is still on the hub's list.
  begin
    if jsonb_typeof(v_scan -> 'known') = 'array' then
      insert into public.fb_groups (group_id, name)
      select distinct on (id) id, name
        from (select btrim(coalesce(x ->> 'id', '')) as id, public.fb_clip(x ->> 'name', 120) as name, n
                from jsonb_array_elements(v_scan -> 'known') with ordinality as t(x, n)
               where n <= 300 and jsonb_typeof(x) = 'object') q
       where id ~ '^[A-Za-z0-9._-]{1,80}$'
       order by id, n
      on conflict (group_id) do update
        set name = case when excluded.name <> '' then excluded.name else public.fb_groups.name end;
    end if;
  exception when others then null;
  end;
  -- What each group gave in this scan: a post in the combined feed, or its own page opened.
  begin
    if jsonb_typeof(v_scan -> 'groups') = 'array' then
      insert into public.fb_groups (group_id, name, last_read_at, last_direct_at, last_posts, posts_total, reads)
      select distinct on (id) id, name, now(), case when direct then now() end, posts, posts, 1
        from (select btrim(coalesce(x ->> 'id', '')) as id, public.fb_clip(x ->> 'name', 120) as name,
                     least(public.fb_count(x ->> 'posts'), 500) as posts, coalesce(x ->> 'direct', '') = 'true' as direct, n
                from jsonb_array_elements(v_scan -> 'groups') with ordinality as t(x, n)
               where n <= 80 and jsonb_typeof(x) = 'object') q
       where id ~ '^[A-Za-z0-9._-]{1,80}$'
       order by id, n
      on conflict (group_id) do update
        set name = case when excluded.name <> '' then excluded.name else public.fb_groups.name end,
            last_read_at = now(),
            last_direct_at = coalesce(excluded.last_direct_at, public.fb_groups.last_direct_at),
            last_posts = excluded.last_posts,
            posts_total = public.fb_groups.posts_total + excluded.posts_total,
            reads = public.fb_groups.reads + 1;
    end if;
  exception when others then null;
  end;
  return jsonb_build_object('added', v_added, 'known', v_known);
end $fn$;
revoke execute on function public.fb_report(jsonb, jsonb) from public, anon;
grant execute on function public.fb_report(jsonb, jsonb) to authenticated, service_role;
