-- Two small things the rehearsal found that no single builder owned.
-- Safe to run twice.

-- 1. One client per discovery booking. Marking a call Won makes the client;
--    adding the same company by hand afterwards made a second, bare one with no
--    agreement or invoice, and nothing said so. (A hand-added client with no
--    booking is still allowed: booking_id is null for them.)
create unique index if not exists clients_one_per_booking
  on public.clients(booking_id) where booking_id is not null;

-- 2. Fix a client's name or email. A typo in the address meant the agreement,
--    the invoice and the welcome email all went to nobody, and nothing could
--    correct it: no screen wrote clients.contact_email. This changes the client
--    and their primary contact together, so every later email reaches the right
--    person, and leaves a line in their history saying what changed.
create or replace function public.client_fix_contact(
  p_client uuid, p_company text, p_name text, p_email text)
returns jsonb language plpgsql security definer set search_path to 'public' as $fn$
declare
  c public.clients;
  v_co text := nullif(btrim(coalesce(p_company, '')), '');
  v_nm text := nullif(btrim(coalesce(p_name, '')), '');
  v_em text := lower(nullif(btrim(coalesce(p_email, '')), ''));
  v_was jsonb;
begin
  if not public.is_admin() then raise exception 'Only the owner can change a client''s details.'; end if;
  select * into c from public.clients where id = p_client for update;
  if not found then raise exception 'That client is not here any more.'; end if;
  if v_co is null then raise exception 'The company needs a name.'; end if;
  if v_em is null or v_em !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
    raise exception 'That email address does not look right. Check it and try again.';
  end if;

  v_was := jsonb_build_object('company', c.company, 'name', c.contact_name, 'email', c.contact_email);

  update public.clients
     set company = v_co, contact_name = coalesce(v_nm, contact_name), contact_email = v_em,
         updated_at = now()
   where id = c.id;

  update public.client_people
     set email = v_em, full_name = coalesce(v_nm, full_name)
   where id = (select id from public.client_people
                where client_id = c.id
                order by is_primary desc, created_at limit 1);

  -- A pending invitation to the old, wrong address is no use to anybody.
  update public.portal_invites set email = v_em
   where client_id = c.id and status = 'pending' and lower(email) is distinct from v_em;

  insert into public.client_events(client_id, area, event, detail)
  values (c.id, 'client', 'details_fixed', jsonb_build_object(
    'words', 'Details corrected'
      || case when lower(coalesce(c.contact_email,'')) <> v_em
              then ': email ' || coalesce(c.contact_email, 'none') || ' → ' || v_em else '' end
      || case when c.company is distinct from v_co then ', company ' || coalesce(c.company,'none') || ' → ' || v_co else '' end
      || '.',
    'was', v_was));

  return jsonb_build_object('client_id', c.id, 'email', v_em, 'company', v_co);
end $fn$;

revoke execute on function public.client_fix_contact(uuid, text, text, text) from public, anon;
grant  execute on function public.client_fix_contact(uuid, text, text, text) to authenticated;

select 'clients_one_per_booking' as part, count(*) from pg_indexes where indexname = 'clients_one_per_booking'
union all select 'client_fix_contact', count(*) from pg_proc where proname = 'client_fix_contact';
