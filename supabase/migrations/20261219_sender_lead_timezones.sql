-- Sender: each lead is emailed in ITS OWN working hours.
--
-- A lead's time zone comes from the list it was imported with: a column called
-- "timezone" / "time zone" / "tz" (ET, Central, America/Denver ...) or, failing
-- that, a "state" / "region" column (TX, Texas ...). A lead with neither is
-- treated as living in the Sender's own time zone, exactly as before.
--
-- A lead is only handed to an inbox while the clock where the lead lives is
-- inside the sending window (09:00-17:00 unless the owner changed it).

create or replace function public.sender_lead_tz(p_custom jsonb, p_default text)
returns text language plpgsql stable set search_path to 'public' as $$
declare v text; s text;
begin
  v := lower(btrim(coalesce(p_custom->>'timezone', p_custom->>'time_zone', p_custom->>'tz', '')));
  if v <> '' then
    if v in ('et','est','edt','eastern','eastern time','us/eastern') then return 'America/New_York'; end if;
    if v in ('ct','cst','cdt','central','central time','us/central') then return 'America/Chicago'; end if;
    if v in ('mt','mst','mdt','mountain','mountain time','us/mountain') then return 'America/Denver'; end if;
    if v in ('pt','pst','pdt','pacific','pacific time','us/pacific') then return 'America/Los_Angeles'; end if;
    if v in ('akt','akst','akdt','alaska') then return 'America/Anchorage'; end if;
    if v in ('ht','hst','hawaii') then return 'Pacific/Honolulu'; end if;
    select name into s from pg_timezone_names where lower(name) = v limit 1;
    if s is not null then return s; end if;
  end if;
  v := lower(btrim(coalesce(p_custom->>'state', p_custom->>'region', p_custom->>'state_code', p_custom->>'province', '')));
  if v <> '' then
    if v in ('ct','de','dc','fl','ga','in','ky','me','md','ma','mi','nh','nj','ny','nc','oh','pa','ri','sc','vt','va','wv',
      'connecticut','delaware','district of columbia','florida','georgia','indiana','kentucky','maine','maryland','massachusetts',
      'michigan','new hampshire','new jersey','new york','north carolina','ohio','pennsylvania','rhode island','south carolina',
      'vermont','virginia','west virginia') then return 'America/New_York'; end if;
    if v in ('al','ar','il','ia','ks','la','mn','ms','mo','ne','nd','ok','sd','tn','tx','wi',
      'alabama','arkansas','illinois','iowa','kansas','louisiana','minnesota','mississippi','missouri','nebraska','north dakota',
      'oklahoma','south dakota','tennessee','texas','wisconsin') then return 'America/Chicago'; end if;
    if v in ('az','arizona') then return 'America/Phoenix'; end if;
    if v in ('co','id','mt','nm','ut','wy','colorado','idaho','montana','new mexico','utah','wyoming') then return 'America/Denver'; end if;
    if v in ('ca','nv','or','wa','california','nevada','oregon','washington') then return 'America/Los_Angeles'; end if;
    if v in ('ak','alaska') then return 'America/Anchorage'; end if;
    if v in ('hi','hawaii') then return 'Pacific/Honolulu'; end if;
  end if;
  return coalesce(nullif(btrim(p_default), ''), 'America/New_York');
end $$;

revoke all on function public.sender_lead_tz(jsonb, text) from public, anon;
grant execute on function public.sender_lead_tz(jsonb, text) to authenticated, service_role;

create or replace function public.sender_claim_due(p_limit integer default 5)
returns table(slot_id uuid, inbox_id uuid, kind text, lead_id uuid)
language plpgsql security definer set search_path to 'public' as $function$
#variable_conflict use_column
declare s record; v_lead uuid; v_set public.sender_settings; v_rc int;
begin
  select * into v_set from public.sender_settings where id = 1;
  update public.sender_slots set status = 'failed', error = 'Cut off mid-send; not retried so nobody is emailed twice.', done_at = now()
    where status = 'claimed' and claimed_at < now() - interval '15 minutes';
  update public.sender_leads l set status = 'skipped', skip_reason = 'A send was cut off; check the Sent folder before trying again.'
    where l.status = 'sending' and not exists (select 1 from public.sender_slots x where x.lead_id = l.id and x.status = 'claimed');
  update public.sender_slots set status = 'skipped', error = 'Missed its time.', done_at = now()
    where status = 'due' and due_at < now() - interval '45 minutes';
  for s in
    select distinct on (sl.inbox_id) sl.id, sl.inbox_id as ibx, sl.kind as knd
    from public.sender_slots sl join public.sender_inboxes i on i.id = sl.inbox_id
    where sl.status = 'due' and sl.due_at <= now()
      and ((sl.kind = 'cold' and i.state = 'active') or (sl.kind = 'warm' and i.state in ('warming','ready','active','resting')))
      and not exists (select 1 from public.sender_slots c where c.inbox_id = sl.inbox_id and c.status = 'claimed')
    order by sl.inbox_id, sl.due_at
    limit greatest(1, least(coalesce(p_limit,5), 20))
  loop
    v_lead := null;
    if s.knd = 'cold' then
      select l.id into v_lead from public.sender_leads l
      where l.status = 'new'
        and not exists (select 1 from public.sender_suppressions x where x.email = l.email or x.email = '@' || split_part(l.email,'@',2))
        and (split_part(l.email,'@',2) in ('gmail.com','yahoo.com','outlook.com','hotmail.com','icloud.com','aol.com','live.com','msn.com','proton.me','protonmail.com')
             or (select count(*) from public.sender_leads d where split_part(d.email,'@',2) = split_part(l.email,'@',2)
                   and d.status in ('sending','sent','replied','bounced') and d.sent_at > now() - interval '20 hours') < v_set.max_per_domain_day)
        -- only while it is working hours where this lead lives
        and (now() at time zone public.sender_lead_tz(l.custom, v_set.timezone))::time between v_set.window_start and v_set.window_end
      order by l.added_at, l.id
      limit 1 for update skip locked;
      if v_lead is null then
        update public.sender_slots set status = 'skipped', done_at = now(),
          error = case when exists (select 1 from public.sender_leads where status = 'new')
                       then 'No lead is in working hours right now.' else 'No leads left to send to.' end
          where id = s.id and status = 'due';
        continue;
      end if;
      update public.sender_leads set status = 'sending', inbox_id = s.ibx, sent_at = now() where id = v_lead;
    end if;
    update public.sender_slots set status = 'claimed', claimed_at = now(), lead_id = v_lead where id = s.id and status = 'due';
    get diagnostics v_rc = row_count;
    if v_rc = 0 then
      if v_lead is not null then update public.sender_leads set status = 'new', inbox_id = null, sent_at = null where id = v_lead; end if;
      continue;
    end if;
    slot_id := s.id; inbox_id := s.ibx; kind := s.knd; lead_id := v_lead;
    return next;
  end loop;
end $function$;
