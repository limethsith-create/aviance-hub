-- Round 10. Paste all of this into the SQL editor and press Run once.
-- Part 1: the third call is called the Launch call everywhere.
-- Part 2: undo a Won, change a plan, and tell the guest when a call moves.
begin;
-- The third call is the LAUNCH call, not the onboarding call.
-- The three calls a client has are: Discovery → Kickoff → Launch.
--
-- Only the WORDS change. The stored meetings.kind stays 'onboarding' and the
-- journey step stays 'onboarding', so nothing that reads them has to change and
-- nothing can break. The hub and the portal already show "Launch call"; this is
-- the same rename for the text that lives in the database — email subjects, the
-- documents preview, the booking title and the journey seed.
--
-- It rewrites each function from its own current definition, so nothing else in
-- the body can drift: pg_get_functiondef gives back CREATE OR REPLACE ... and the
-- only edit is the wording. Safe to run twice (the second run finds nothing).
--
-- Note on the title matchers: sched_book and queue_meeting_confirmation match a
-- meeting title with LIKE 'Onboarding call%'. Those become 'Launch call%', which
-- matches the titles they now write. No meeting exists with an old title — the
-- table is empty — so nothing is orphaned.
do $$
declare r record; src text; n int := 0;
begin
  for r in
    select p.oid, p.proname
      from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace
     where ns.nspname = 'public'
       and p.prokind = 'f' and pg_get_functiondef(p.oid) like '%nboarding call%'
     order by p.proname
  loop
    src := pg_get_functiondef(r.oid);
    src := replace(src, 'Onboarding call', 'Launch call');
    src := replace(src, 'onboarding call', 'launch call');
    execute src;
    n := n + 1;
    raise notice 'reworded %', r.proname;
  end loop;
  raise notice '% function(s) reworded', n;
end $$;

-- The last of the "still not handled" list from the 30 November round.
-- Safe to run twice.
--
--   1. Undo a Won, or change the plan it was won on, while nothing is paid
--   2. Moving a kickoff or launch call tells the guest, and resets its reminders

-- ═══ 1a. change_plan ═══════════════════════════════════════════════════════
-- Won on the wrong plan or term, and the client has not paid. Before this, the
-- only way out was to end the client and start again, which left a second
-- client, a second channel and two agreements in their inbox. This swaps the
-- plan in place: the unpaid invoice and the agreement are voided, new ones are
-- made the way close_won makes them, and one email goes out that says it
-- replaces the earlier one.
create or replace function public.change_plan(p_client uuid, p_plan text, p_term text default 'monthly')
returns jsonb language plpgsql security definer set search_path to 'public' as $fn$
declare
  c public.clients; pp public.plan_prices; ag public.client_agreements; inv public.invoices;
  v_plan text := lower(btrim(coalesce(p_plan, '')));
  v_term text := coalesce(nullif(btrim(p_term), ''), 'monthly');
  v_fee integer; v_gross integer; v_label text; m jsonb;
  v_site text := rtrim(public.biz('site'), '/');
  v_was text;
begin
  if not public.is_admin() then raise exception 'Only the owner can change a client''s plan.'; end if;
  select * into c from public.clients where id = p_client for update;
  if not found then raise exception 'That client is not here any more.'; end if;
  if c.day1_on is not null or exists (select 1 from public.client_months where client_id = c.id) then
    raise exception 'They have started, so the plan cannot be swapped here. Agree the change with them; it takes effect from their next month.';
  end if;
  if exists (select 1 from public.invoices where client_id = c.id and status <> 'void'
             and (status = 'paid' or coalesce(amount_paid, 0) > 0)) then
    raise exception 'They have already paid, so the plan cannot be swapped here. Agree the change with them; it takes effect from their next month.';
  end if;
  if v_plan not in ('starter', 'growth', 'scale') then raise exception 'Pick a plan: Starter, Growth or Scale.'; end if;
  if v_term not in ('monthly', '3month') then raise exception 'The term is either monthly or 3 months.'; end if;
  select * into pp from public.plan_prices where plan = v_plan;
  if not found then raise exception 'That plan has no price yet. Add it in Settings first.'; end if;
  if coalesce(pp.three_month_fee, 0) = 0 then v_term := 'monthly'; end if;
  if v_plan = c.plan and v_term = c.term then raise exception 'They are already on that plan and term.'; end if;

  v_was := initcap(c.plan) || case when c.term = '3month' then ' · 3 months' else ' · monthly' end;
  v_fee := case when v_term = '3month' then pp.three_month_fee else pp.monthly_fee end;
  v_gross := v_fee * (case when v_term = '3month' then 3 else 1 end);

  -- the old pack is withdrawn: its invoice, its agreement, and the email if it has not gone yet
  update public.invoices set status = 'void' where client_id = c.id and status <> 'void';
  update public.client_agreements set status = 'void' where client_id = c.id and status <> 'void';
  update public.mail_outbox set status = 'cancelled'
   where client_id = c.id and kind = 'agreement' and status = 'pending';

  update public.clients
     set plan = pp.plan, term = v_term, calls_promised = pp.calls_promised, monthly_fee = v_fee,
         updated_at = now()
   where id = c.id returning * into c;

  v_label := pp.label || ' · ' || pp.calls_promised || ' qualified calls a month'
             || case when v_term = '3month' then ' · 3-month term' else ' · month 1' end;
  insert into public.invoices(client_id, month_id, number, gross_amount, amount, issued_on, due_on, status, sent_at, notes, is_first)
  values (c.id, null, 'AV-' || to_char(now(), 'YYYY') || '-' || nextval('public.invoice_no_seq'),
          v_gross, v_gross, current_date, current_date + 7, 'sent', now(),
          v_label || '. Replaces the earlier invoice.', true)
  returning * into inv;

  insert into public.client_agreements(client_id, terms) values (c.id, public.agreement_terms(c.id))
  returning * into ag;

  update public.discovery_bookings set plan = pp.plan where id = c.booking_id;

  m := public.mail_pack(c.id, v_site || '/doc.html#' || public.doc_token('a', ag.id),
                              v_site || '/doc.html#' || public.doc_token('i', inv.id));
  insert into public.mail_outbox(to_email, to_name, subject, body_text, body_html, kind, client_id, needs_meet_link)
  values (c.contact_email, c.contact_name,
          'Updated: ' || (m->>'subject'),
          'This replaces the agreement and invoice I sent earlier. Please use these ones.' || E'\n\n' || (m->>'text'),
          m->>'html', 'agreement', c.id, false);

  insert into public.client_events(client_id, area, event, detail) values
    (c.id, 'client', 'plan_changed', jsonb_build_object(
       'words', 'Plan changed from ' || v_was || ' to ' || initcap(pp.plan)
                || case when v_term = '3month' then ' · 3 months' else ' · monthly' end
                || '. The earlier invoice and agreement were withdrawn and new ones sent.',
       'from', v_was, 'plan', pp.plan, 'term', v_term)),
    (c.id, 'invoice', 'sent', jsonb_build_object(
       'words', 'Invoice ' || inv.number || ' for $' || to_char(inv.amount, 'FM999,999,990') || ' sent, due '
                || to_char(inv.due_on, 'FMDD Mon') || '. It replaces the earlier one.',
       'invoice_id', inv.id, 'number', inv.number, 'amount', inv.amount));

  return jsonb_build_object('client_id', c.id, 'invoice_id', inv.id, 'agreement_id', ag.id,
                            'invoice_number', inv.number, 'amount', inv.amount, 'email', c.contact_email);
end $fn$;

revoke execute on function public.change_plan(uuid, text, text) from public, anon;
grant  execute on function public.change_plan(uuid, text, text) to authenticated;

-- ═══ 1b. undo_won ═══════════════════════════════════════════════════════════
-- Marked Won by mistake — the wrong booking, or they changed their mind before
-- paying. Everything close_won made is stood down, nothing is deleted: the
-- invoice and agreement are voided, unsent email is cancelled, the channel is
-- archived, the client is kept as 'lost' with the reason, and the booking goes
-- back to "call done" so it can be won again properly. If the agreement email
-- already went, a short note tells them to ignore it — unless the owner says not.
create or replace function public.undo_won(p_client uuid, p_reason text default null, p_tell boolean default true)
returns jsonb language plpgsql security definer set search_path to 'public' as $fn$
declare
  c public.clients; b public.discovery_bookings; per public.client_people;
  v_reason text := nullif(btrim(coalesce(p_reason, '')), '');
  v_told boolean := false; v_first text; v_html text; v_text text;
begin
  if not public.is_admin() then raise exception 'Only the owner can undo a Won.'; end if;
  select * into c from public.clients where id = p_client for update;
  if not found then raise exception 'That client is not here any more.'; end if;
  if c.stage = 'lost' then raise exception 'That Won has already been undone.'; end if;
  if c.day1_on is not null or exists (select 1 from public.client_months where client_id = c.id) then
    raise exception 'They have started, so this cannot be undone. End them from their page instead; that works out what is owed.';
  end if;
  if exists (select 1 from public.invoices where client_id = c.id and status <> 'void'
             and (status = 'paid' or coalesce(amount_paid, 0) > 0)) then
    raise exception 'They have paid, so this cannot be undone here. Refund them first, then end them from their page.';
  end if;

  update public.invoices set status = 'void' where client_id = c.id and status <> 'void';
  update public.client_agreements set status = 'void' where client_id = c.id and status <> 'void';
  update public.mail_outbox set status = 'cancelled' where client_id = c.id and status = 'pending';
  update public.channels set archived_at = coalesce(archived_at, now()) where client_id = c.id;

  -- the booking can be won again; the unique index on clients.booking_id would
  -- otherwise refuse the second Won because this row still holds it
  if c.booking_id is not null then
    select * into b from public.discovery_bookings where id = c.booking_id for update;
    if found then
      update public.discovery_bookings set status = 'held', plan = null where id = b.id;
    end if;
  end if;

  update public.clients
     set stage = 'lost', booking_id = null,
         end_reason = left('Won undone' || coalesce(': ' || v_reason, '') || '.', 400),
         updated_at = now()
   where id = c.id;

  -- only if they have actually been sent something to ignore
  if p_tell and exists (select 1 from public.mail_outbox
                         where client_id = c.id and kind = 'agreement' and status = 'sent') then
    v_first := coalesce(nullif(split_part(coalesce(c.contact_name, ''), ' ', 1), ''), 'there');
    v_text := 'Hi ' || v_first || E',\n\n'
      || 'Please ignore the agreement and invoice I sent you. Nothing is owed and nothing has started.'
      || E'\n\nIf you want to pick this up again later, just reply.\n\nLimethsith\nAviance';
    v_html := public.disc_shell('NOTHING OWED', false,
        public.disc_h('A QUICK CORRECTION', public.disc_esc(v_first), 'Please ignore that agreement.')
        || public.disc_p('The agreement and invoice I sent you can be ignored. Nothing is owed and nothing has started.')
        || public.disc_p('If you want to pick this up again later, just reply to this email.')
        || public.disc_p('Limethsith<br><span style="color:#63636A">Aviance</span>'),
        'Sorry for the extra email.');
    insert into public.mail_outbox(to_email, to_name, subject, body_text, body_html, kind, client_id, needs_meet_link)
    values (c.contact_email, c.contact_name, 'Please ignore the agreement I sent', v_text, v_html, 'other', c.id, false);
    v_told := true;
  end if;

  insert into public.client_events(client_id, area, event, detail)
  values (c.id, 'client', 'won_undone', jsonb_build_object(
    'words', 'Won undone' || coalesce(': ' || v_reason, '') || '. Invoice and agreement voided'
             || case when v_told then ', and they were told to ignore them.' else '.' end,
    'reason', v_reason, 'booking_id', c.booking_id, 'told', v_told));

  return jsonb_build_object('client_id', c.id, 'booking_id', c.booking_id, 'told', v_told);
end $fn$;

revoke execute on function public.undo_won(uuid, text, boolean) from public, anon;
grant  execute on function public.undo_won(uuid, text, boolean) to authenticated;

-- ═══ 2. A kickoff or launch call that moves ══════════════════════════════════
-- Moving a meeting in the hub changed one column and told nobody. The guest
-- kept the old time; the reminders already sent stayed marked as sent, so the
-- new time got none; and any reminder still waiting carried the old time. Now:
-- the waiting mail for that meeting is cancelled, the reminder stamps are
-- cleared so the new time gets its own, and the guest gets one email with the
-- new time in their zone. A client's prospect call (kind 'qualified') is moved
-- through qualified_call_move, which already does this in the client's name,
-- so it is left alone here.
create or replace function public.trg_meeting_moved()
returns trigger language plpgsql security definer set search_path to 'public' as $fn$
declare
  v_to text; v_name text; v_zone text; v_what text; v_first text; v_when text;
  v_html text; v_text text; v_link text;
  per public.client_people;
begin
  if new.starts_at is not distinct from old.starts_at then return new; end if;
  if coalesce(new.kind, '') = 'qualified' then return new; end if;
  if coalesce(new.status, 'booked') <> 'booked' or new.starts_at <= now() then return new; end if;

  -- the new time earns its own reminders
  new.reminded_24h_at := null;
  new.reminded_1h_at := null;
  new.reminded_5min_at := null;

  -- anything still waiting to go for this meeting carries the old time
  update public.mail_outbox set status = 'cancelled'
   where meeting_id = new.id and status = 'pending'
     and kind in ('booking_confirmation', 'reminder_24h', 'reminder_1h', 'reminder_5min');

  v_to := nullif(btrim(coalesce(new.guest_email, '')), '');
  v_name := new.guest_name;
  if v_to is null and new.client_id is not null then
    select * into per from public.client_people
     where client_id = new.client_id order by is_primary desc, created_at limit 1;
    if found then v_to := nullif(btrim(coalesce(per.email, '')), ''); v_name := coalesce(v_name, per.full_name); end if;
  end if;
  if v_to is null or v_to !~ '^[^\s@]+@[^\s@]+\.[^\s@]{2,}$' then return new; end if;

  v_zone := coalesce(nullif(new.time_zone, ''), per.timezone, 'America/New_York');
  v_what := case new.kind when 'kickoff' then 'kickoff call' when 'onboarding' then 'launch call' else 'call' end;
  v_first := coalesce(nullif(split_part(coalesce(v_name, ''), ' ', 1), ''), 'there');
  v_when := public.disc_when(new.starts_at, v_zone);
  v_link := nullif(btrim(coalesce(new.meet_link, '')), '');

  v_text := 'Hi ' || v_first || E',\n\n'
    || 'Your ' || v_what || ' has moved to ' || v_when || ' (' || public.disc_utc(new.starts_at) || ').'
    || E'\n\nThe invite already in your calendar shows the old time, so please move it or delete it.'
    || coalesce(E'\n\nJoin here: ' || v_link, '')
    || E'\n\nIf the new time does not work, just reply.\n\nLimethsith\nAviance';
  v_html := public.disc_shell('CALL MOVED', true,
      public.disc_h(upper(v_what) || ' MOVED', public.disc_esc(v_first), 'Your ' || v_what || ' has a new time.')
      || public.disc_p('<b style="font-size:20px">' || public.disc_esc(v_when) || '</b>')
      || public.disc_small(public.disc_esc(public.disc_utc(new.starts_at)))
      || public.disc_p('The invite already in your calendar shows the old time, so please move it or delete it.')
      || case when v_link is null then '' else public.disc_btn(v_link, 'Join the call', true) end
      || public.disc_p('If the new time does not work, just reply.'),
      'Limethsith, Aviance');

  insert into public.mail_outbox(to_email, to_name, subject, body_text, body_html, kind, meeting_id, client_id, needs_meet_link)
  values (v_to, v_name, 'Your ' || v_what || ' has moved: ' || v_when, v_text, v_html, 'other', new.id, new.client_id, false);

  if new.client_id is not null then
    insert into public.client_events(client_id, area, event, detail)
    values (new.client_id, 'meeting', 'moved', jsonb_build_object(
      'words', 'The ' || v_what || ' moved to ' || v_when || '; ' || v_to || ' was told.',
      'meeting_id', new.id, 'from', old.starts_at, 'to', new.starts_at));
  end if;
  return new;
exception when others then
  -- telling the guest must never stop the move itself
  raise warning 'meeting moved email skipped: %', sqlerrm;
  return new;
end $fn$;

revoke execute on function public.trg_meeting_moved() from public, anon, authenticated;

drop trigger if exists meetings_moved_tell_guest on public.meetings;
create trigger meetings_moved_tell_guest
  before update of starts_at on public.meetings
  for each row execute function public.trg_meeting_moved();

commit;

-- Proof: four rows, all 1 except 'still says onboarding call', which must be 0.
select 'change_plan' as part, count(*) from pg_proc where proname = 'change_plan'
union all select 'undo_won', count(*) from pg_proc where proname = 'undo_won'
union all select 'meetings_moved_tell_guest', count(*) from pg_trigger where tgname = 'meetings_moved_tell_guest'
union all select 'still says onboarding call', count(*) from pg_proc where pronamespace = 'public'::regnamespace and prokind = 'f' and pg_get_functiondef(oid) like '%nboarding call%';
