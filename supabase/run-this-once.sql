-- Rounds 10 to 12. Paste all of this into the SQL editor and press Run once.
-- Part 1: the third call is called the Launch call everywhere.
-- Part 2: undo a Won, change a plan, tell the guest when a call moves.
-- Part 3: the $500 Pilot, and laptop notifications.
-- Part 4: extra calls at $350 each, and the did-they-show-up checker.
-- If anything does not match what is live, the whole run stops and nothing changes.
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
  if v_plan not in ('pilot', 'starter', 'growth', 'scale') then raise exception 'Pick a plan: Pilot, Starter, Growth or Scale.'; end if;
  if v_term not in ('monthly', '3month') then raise exception 'The term is either monthly or 3 months.'; end if;
  select * into pp from public.plan_prices where plan = v_plan;
  if not found then raise exception 'That plan has no price yet. Add it in Settings first.'; end if;
  if coalesce(pp.three_month_fee, 0) = 0 then v_term := 'monthly'; end if;
  if v_plan = c.plan and v_term = c.term then raise exception 'They are already on that plan and term.'; end if;

  v_was := initcap(c.plan) || case when c.plan = 'pilot' then ' · one time' when c.term = '3month' then ' · 3 months' else ' · monthly' end;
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

  v_label := case when pp.plan = 'pilot'
                  then pp.label || ' · ' || pp.calls_promised || ' booked sales calls within 30 days of launch'
                  else pp.label || ' · ' || pp.calls_promised || ' qualified calls a month'
                       || case when v_term = '3month' then ' · 3-month term' else ' · month 1' end end;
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
                || case when pp.plan = 'pilot' then ' · one time' when v_term = '3month' then ' · 3 months' else ' · monthly' end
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

-- =====================================================================================
-- 20261213  The $500 Pilot.
--
--   $500, once. 2 booked sales calls within 30 days of launch, or we pay $1,000 back.
--   Nothing renews. Move to Starter, Growth or Scale within 30 days of the pilot ending
--   and the $500 comes off the first invoice on that plan.
--
-- What already works for it, untouched:
--   * lock_month: month one missed pays back twice month_fee(), and month_fee() reads the
--     pilot's own $500 invoice, so a missed pilot owes exactly $1,000.
--   * months_keep_running only rolls starter/growth/scale, so a pilot never gets a month 2
--     or a second invoice on its own.
--   * discovery_bookings, meetings and qualified_call_book already accept 'pilot'.
--
-- What this file changes:
--   1. plan_prices: the pilot row is $500, 2 calls, one time
--   2. close_won, agreement_terms, mail_pack, documents_preview accept and describe it.
--      These are patched in place (exact text, found once) so whatever else is live in
--      them stays exactly as it is. If any text is not found the whole run stops and
--      nothing changes.
--   3. pilot_upgrade(): pilot -> monthly plan, with the $500 credit inside 30 days
--   4. when a pilot's 30 days lock: a task and an alert to offer them a plan
--   5. owner_alerts goes on the realtime feed, so the hub can pop laptop notifications
--
-- Safe to run twice.
-- =====================================================================================

create or replace function pg_temp.patch_fn(p_fn regprocedure, p_old text, p_new text)
returns void language plpgsql as $p$
declare src text; n int;
begin
  src := pg_get_functiondef(p_fn);
  if position(p_new in src) > 0 then return; end if;          -- already done
  n := (length(src) - length(replace(src, p_old, ''))) / greatest(length(p_old), 1);
  if n <> 1 then
    raise exception 'Stopped, nothing changed: % did not look as expected (found the text % times): %', p_fn, n, left(p_old, 90);
  end if;
  execute replace(src, p_old, p_new);
end $p$;

-- ═══ 1. the price ═══════════════════════════════════════════════════════════
insert into public.plan_prices(plan, label, calls_promised, monthly_fee, three_month_fee, is_recurring, portal_seats, updated_at)
values ('pilot', 'The $500 Pilot', 2, 500, 0, false, 1, now())
on conflict (plan) do update
   set label = excluded.label, calls_promised = excluded.calls_promised, monthly_fee = excluded.monthly_fee,
       three_month_fee = 0, is_recurring = false, updated_at = now();

-- ═══ 2a. close_won sells it ══════════════════════════════════════════════════
select pg_temp.patch_fn('public.close_won(uuid,text,text)',
$o$  if v_plan not in ('starter','growth','scale') then
    raise exception 'That plan is no longer offered. Choose Starter, Growth or Scale.';
  end if;$o$,
$n$  if v_plan not in ('pilot','starter','growth','scale') then
    raise exception 'Pick a plan: Pilot, Starter, Growth or Scale.';
  end if;$n$);

select pg_temp.patch_fn('public.close_won(uuid,text,text)',
$o$'Pick a plan first: Starter, Growth or Scale.'$o$,
$n$'Pick a plan first: Pilot, Starter, Growth or Scale.'$n$);

select pg_temp.patch_fn('public.close_won(uuid,text,text)',
$o$  v_label := pp.label || ' · ' || pp.calls_promised || ' qualified calls a month'
             || case when v_term = '3month' then ' · 3-month term' else ' · month 1' end;$o$,
$n$  v_label := case when pp.plan = 'pilot'
                  then pp.label || ' · ' || pp.calls_promised || ' booked sales calls within 30 days of launch'
                  else pp.label || ' · ' || pp.calls_promised || ' qualified calls a month'
                       || case when v_term = '3month' then ' · 3-month term' else ' · month 1' end end;$n$);

-- ═══ 2b. the agreement ══════════════════════════════════════════════════════
select pg_temp.patch_fn('public.agreement_terms(uuid)',
$o$  if c.plan not in ('starter','growth','scale') then
    raise exception 'That plan is no longer offered. Choose Starter, Growth or Scale.';
  end if;$o$,
$n$  if c.plan not in ('pilot','starter','growth','scale') then
    raise exception 'That plan is not on offer. Choose Pilot, Starter, Growth or Scale.';
  end if;$n$);

select pg_temp.patch_fn('public.agreement_terms(uuid)',
$o$  return jsonb_build_object(
    'title', 'Service Agreement',$o$,
$n$  -- the pilot: one fee, 30 days from launch, nothing renews
  if c.plan = 'pilot' then
    s1 := jsonb_build_array(
      '1.1 You are on the ' || v_fee || ' Pilot: ' || v_calls || ' booked sales calls within 30 days of your launch day. We find people who match your target profile, email them, and book the calls on your calendar.',
      '1.2 Domains, inboxes, warm-up, contact data and software are all included. There is no setup fee.',
      '1.3 [The 30 days start on the day your first emails go out (your launch day), not the day you sign.]');
    s3 := jsonb_build_array(
      '3.1 The fee is ' || v_fee || ', once. It is not a subscription and nothing renews.',
      '3.2 The invoice is payable [in full within 7 days of the invoice date]. All fees are in US dollars. We start work when it is paid.',
      '3.3 Extra calls: if we book more than ' || v_calls || ' calls in the pilot, each extra booked call is $350, invoiced at the end of the pilot. There is no cap.');
    s4 := jsonb_set(s4, '{2}', to_jsonb(replace(s4->>2, 'the 14 days in 5.3 and to the month we are in', 'the 14 days in 5.2 and to the 30 days')));
    s5 := jsonb_build_array(
      '5.1 If we deliver fewer than ' || v_calls || ' booked calls within 30 days of your launch day, we pay you ' || v_double || ' back: twice what you paid.',
      '5.2 [If your campaign is not live within 14 days of your kickoff call, you can ask for your ' || v_fee || ' back in full.]',
      '5.3 A refund is money back, not a credit. We pay it [by bank transfer to the account you paid from] within [10 business days] of the end of the 30 days.',
      '5.4 We guarantee booked calls, not sales. What happens on the call is up to you.',
      '5.5 If you move to the Starter, Growth or Scale plan within 30 days of the pilot ending, the ' || v_fee || ' you paid comes off your first invoice on that plan.');
    s7 := jsonb_build_array(
      '7.1 The pilot ends 30 days after your launch day. Nothing renews, and you are not charged again unless you choose a plan in writing.',
      '7.2 The pilot fee is not refunded, except under the guarantee in clause 5.');
    ph := coalesce((select array_agg(x) from unnest(ph) x where x !~ '^Clause (1\.3|5\.3|5\.4|7\.2):'), '{}'::text[])
          || array[
            'Clause 1.3: when do the pilot''s 30 days start? Draft says the day their first emails go out.',
            'Clause 5.2: if the pilot is not live within 14 days of kickoff, can the client ask for the ' || v_fee || ' back? Draft says yes, in full.',
            'Clause 5.3: how and how fast do you pay a pilot refund? Draft says by bank transfer to the account they paid from, within 10 business days of the end of the 30 days.'
          ]::text[];
  end if;

  return jsonb_build_object(
    'title', 'Service Agreement',$n$);

-- ═══ 2c. the "agreement + invoice" email ════════════════════════════════════
select pg_temp.patch_fn('public.mail_pack(uuid,text,text)',
$o$  v_calls := c.calls_promised || ' qualified calls a month';$o$,
$n$  v_calls := c.calls_promised || case when c.plan = 'pilot' then ' booked calls within 30 days of launch' else ' qualified calls a month' end;$n$);

select pg_temp.patch_fn('public.mail_pack(uuid,text,text)',
$o$  v_term  := case when c.term = '3month'$o$,
$n$  v_term  := case when c.plan = 'pilot' then 'One time &middot; $' || to_char(c.monthly_fee, 'FM999,999,990') || ', nothing renews'
                  when c.term = '3month'$n$);

select pg_temp.patch_fn('public.mail_pack(uuid,text,text)',
$o$  return jsonb_build_object('subject', v_subj, 'text', txt, 'html', html);$o$,
$n$  if c.plan = 'pilot' then
    html := replace(html,
      'Miss your number in month one and we refund <b>twice</b> that month&rsquo;s fee. Miss it in any later month and that month is refunded in full. Not live within 14 days of kickoff and your next month is free.',
      'Fewer than ' || c.calls_promised || ' booked calls within 30 days of launch and we pay you <b>$' || to_char(c.monthly_fee * 2, 'FM999,999,990')
      || '</b> back, twice what you paid. Move to a monthly plan within 30 days of the pilot ending and your $'
      || to_char(c.monthly_fee, 'FM999,999,990') || ' comes off your first invoice.');
    txt := replace(txt,
      E'Your guarantee: miss your number in month one and we refund twice that month''s fee.\nMiss it in any later month and that month is refunded in full. Not live within 14 days\nof kickoff and your next month is free.',
      'Your guarantee: fewer than ' || c.calls_promised || ' booked calls within 30 days of launch and we pay you $'
      || to_char(c.monthly_fee * 2, 'FM999,999,990') || E' back,\ntwice what you paid. Move to a monthly plan within 30 days of the pilot ending and your $'
      || to_char(c.monthly_fee, 'FM999,999,990') || E'\ncomes off your first invoice.');
  end if;
  return jsonb_build_object('subject', v_subj, 'text', txt, 'html', html);$n$);

-- ═══ 2d. Documents shows the pilot pack too ═════════════════════════════════
select pg_temp.patch_fn('public.documents_preview()',
$o$foreach v_plan in array array['starter','starter3','growth','growth3','scale','scale3'] loop$o$,
$n$foreach v_plan in array array['pilot','starter','starter3','growth','growth3','scale','scale3'] loop$n$);

-- ═══ 3. pilot_upgrade ═══════════════════════════════════════════════════════
-- After (or during) the pilot, the client picks a monthly plan. Their month 2 opens the day
-- after the pilot ends (or today, if that has passed), on the new plan, with the new
-- agreement and invoice sent together. Inside 30 days of the pilot ending, the $500 comes off
-- that invoice. Month to month only: a 3-month term is priced from month 1, which on a pilot
-- client was the pilot itself.
create or replace function public.pilot_upgrade(p_client uuid, p_plan text, p_term text default 'monthly')
returns jsonb language plpgsql security definer set search_path to 'public' as $fn$
declare
  c public.clients; pp public.plan_prices; m1 public.client_months; nm public.client_months;
  inv public.invoices; ag public.client_agreements; m jsonb;
  v_plan text := lower(btrim(coalesce(p_plan, '')));
  v_term text := coalesce(nullif(btrim(p_term), ''), 'monthly');
  v_today date := (now() at time zone coalesce((select us_zone from public.calendar_settings where id = 1), 'America/New_York'))::date;
  v_paid integer; v_credit integer := 0; v_until date; v_start date; v_shift text := '';
  v_site text := rtrim(public.biz('site'), '/');
begin
  if not public.is_admin() then raise exception 'Only the owner can move a client onto a plan.'; end if;
  select * into c from public.clients where id = p_client for update;
  if not found then raise exception 'That client is not here any more.'; end if;
  if c.plan <> 'pilot' then raise exception 'They are not on the pilot.'; end if;
  if c.ended_on is not null or c.stage in ('ended', 'lost') then
    raise exception 'They have ended. Win them again from a new discovery call.';
  end if;
  if v_plan not in ('starter', 'growth', 'scale') then raise exception 'Pick a plan: Starter, Growth or Scale.'; end if;
  if v_term <> 'monthly' then
    raise exception 'Moving on from the pilot is month to month. A 3-month term has to start from month one.';
  end if;

  select coalesce(sum(case when status = 'paid' then greatest(amount, coalesce(amount_paid, 0)) else coalesce(amount_paid, 0) end), 0)
    into v_paid from public.invoices where client_id = c.id and status <> 'void';
  if v_paid = 0 then
    raise exception 'They have not paid for the pilot yet. Swap it with Change plan instead; nothing has started.';
  end if;
  if c.day1_on is null then
    raise exception 'Their pilot has not launched yet. Move them once it is live, so the pilot''s 30 days are honoured.';
  end if;
  select * into m1 from public.client_months where client_id = c.id and month_no = 1;
  if not found then raise exception 'Their pilot month has not been opened yet. Try again after launch day.'; end if;
  if exists (select 1 from public.client_months where client_id = c.id and month_no > 1) then
    raise exception 'They already have a month after the pilot.';
  end if;

  select * into pp from public.plan_prices where plan = v_plan;
  if not found then raise exception 'That plan has no price yet. Add it in Settings first.'; end if;

  v_until := m1.ends_on + 30;
  v_start := greatest(m1.ends_on + 1, v_today);
  -- months are counted from day1_on; if they come back after a gap, count from today
  if v_start > m1.ends_on + 1 then
    update public.clients set day1_on = (v_start - interval '1 month')::date where id = c.id;
    v_shift := ' Their pilot ended ' || to_char(m1.ends_on, 'FMDD Mon') || ', so the new plan starts today.';
  end if;

  update public.clients
     set plan = pp.plan, term = 'monthly', calls_promised = pp.calls_promised, monthly_fee = pp.monthly_fee,
         pilot_credit = case when v_today <= v_until then v_paid else 0 end,
         pilot_credit_used = false, updated_at = now()
   where id = c.id returning * into c;

  nm := public.open_next_month(c.id);
  if nm.id is null or nm.month_no <> 2 then raise exception 'Their first month on the new plan did not open. Nothing was changed.'; end if;
  inv := public.raise_invoice(nm.id, greatest(nm.starts_on - v_today, 7));
  if inv.id is null then raise exception 'The invoice for the new plan was not raised. Nothing was changed.'; end if;

  if c.pilot_credit > 0 then
    v_credit := least(c.pilot_credit, inv.amount);
    update public.invoices
       set amount = amount - v_credit, pilot_credit = v_credit,
           notes = coalesce(notes, '') || ' Less the $' || to_char(v_credit, 'FM999,990') || ' pilot.'
     where id = inv.id returning * into inv;
    update public.clients set pilot_credit_used = true where id = c.id;
  end if;
  update public.invoices
     set status = case when amount = 0 then 'paid' else 'sent' end, sent_at = now(),
         paid_at = case when amount = 0 then now() end, paid_via = case when amount = 0 then 'pilot credit' end
   where id = inv.id returning * into inv;

  insert into public.client_agreements(client_id, terms) values (c.id, public.agreement_terms(c.id)) returning * into ag;
  m := public.mail_pack(c.id, v_site || '/doc.html#' || public.doc_token('a', ag.id),
                              v_site || '/doc.html#' || public.doc_token('i', inv.id));
  insert into public.mail_outbox(to_email, to_name, subject, body_text, body_html, kind, client_id, needs_meet_link)
  values (c.contact_email, c.contact_name, 'Your ' || pp.label || ' plan: ' || (m->>'subject'),
          m->>'text', m->>'html', 'agreement', c.id, false);

  insert into public.client_events(client_id, area, event, detail) values
    (c.id, 'client', 'plan_changed', jsonb_build_object(
      'words', 'Moved from the pilot to ' || pp.label || ' (' || pp.calls_promised || ' calls a month, $'
               || to_char(pp.monthly_fee, 'FM999,990') || '), from ' || to_char(nm.starts_on, 'FMDD Mon') || '.'
               || case when v_credit > 0 then ' The $' || to_char(v_credit, 'FM999,990') || ' pilot comes off their first invoice.'
                       else ' No pilot credit: they moved more than 30 days after it ended (' || to_char(v_until, 'FMDD Mon') || ').' end
               || v_shift,
      'from', 'pilot', 'plan', pp.plan, 'credit', v_credit)),
    (c.id, 'invoice', 'sent', jsonb_build_object(
      'words', 'Invoice ' || inv.number || ' for $' || to_char(inv.amount, 'FM999,999,990') || ' sent with the new agreement, due '
               || to_char(inv.due_on, 'FMDD Mon') || '.',
      'invoice_id', inv.id, 'number', inv.number, 'amount', inv.amount));

  return jsonb_build_object('client_id', c.id, 'month_id', nm.id, 'starts_on', nm.starts_on,
                            'invoice_id', inv.id, 'invoice_number', inv.number, 'amount', inv.amount,
                            'credit', v_credit, 'email', c.contact_email);
end $fn$;

revoke execute on function public.pilot_upgrade(uuid, text, text) from public, anon;
grant  execute on function public.pilot_upgrade(uuid, text, text) to authenticated;

-- ═══ 4. the pilot's 30 days are up ══════════════════════════════════════════
create or replace function public.trg_pilot_month_locked()
returns trigger language plpgsql security definer set search_path to 'public' as $fn$
declare c public.clients; v_words text; v_until date;
begin
  if old.locked_at is not null or new.locked_at is null or new.month_no <> 1 then return new; end if;
  select * into c from public.clients where id = new.client_id;
  if not found or c.plan <> 'pilot' then return new; end if;
  v_until := new.ends_on + 30;
  v_words := c.company || '''s pilot ended: ' || new.calls_delivered || ' of ' || new.calls_promised || ' calls.'
    || case when new.verdict = 'missed' then ' Missed, so $' || to_char(new.refund_due, 'FM999,990') || ' is owed back to them.'
            else ' Hit.' end
    || ' Offer them a plan: their $' || to_char(c.monthly_fee, 'FM999,990') || ' comes off the first invoice if they move by '
    || to_char(v_until, 'FMDD Mon') || '.';
  perform public.month_task(c.id, 'Offer ' || c.company || ' a plan: their pilot ended', v_words, current_date);
  perform public.notify_owner('pilot_ended', v_words, '#clients', 'pilot_end:' || new.id::text, true);
  insert into public.client_events(client_id, area, event, detail)
  values (c.id, 'guarantee', 'pilot_ended', jsonb_build_object('words', v_words, 'month_id', new.id, 'credit_until', v_until));
  return new;
exception when others then
  raise warning 'pilot ended note skipped: %', sqlerrm;
  return new;
end $fn$;

revoke execute on function public.trg_pilot_month_locked() from public, anon, authenticated;
drop trigger if exists client_months_pilot_ended on public.client_months;
create trigger client_months_pilot_ended
  after update of locked_at on public.client_months
  for each row execute function public.trg_pilot_month_locked();

-- a pilot being won is worth a ping of its own
create or replace function public.trg_owner_alert_pilot_won()
returns trigger language plpgsql security definer set search_path to 'public' as $fn$
begin
  if new.plan = 'pilot' and (tg_op = 'INSERT' or old.plan is distinct from 'pilot') then
    perform public.notify_owner('pilot_won', new.company || ' took the $500 pilot. Agreement and invoice are on their way.',
                                '#clients', 'pilot_won:' || new.id::text, false);
  end if;
  return new;
exception when others then return new;
end $fn$;
revoke execute on function public.trg_owner_alert_pilot_won() from public, anon, authenticated;
drop trigger if exists clients_pilot_won_alert on public.clients;
create trigger clients_pilot_won_alert
  after insert or update of plan on public.clients
  for each row execute function public.trg_owner_alert_pilot_won();

-- ═══ 5. laptop notifications: the hub listens for new alerts ════════════════
do $$
begin
  if not exists (select 1 from pg_publication_tables
                  where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'owner_alerts') then
    execute 'alter publication supabase_realtime add table public.owner_alerts';
  end if;
end $$;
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
commit;

-- Proof: every row should say 1, except 'still says onboarding call', which must be 0.
select 'change_plan' as part, count(*) from pg_proc where proname = 'change_plan'
union all select 'undo_won', count(*) from pg_proc where proname = 'undo_won'
union all select 'meetings_moved_tell_guest', count(*) from pg_trigger where tgname = 'meetings_moved_tell_guest'
union all select 'still says onboarding call', count(*) from pg_proc where pronamespace = 'public'::regnamespace and prokind = 'f' and pg_get_functiondef(oid) like '%nboarding call%'
union all select 'pilot is $500', count(*) from plan_prices where plan = 'pilot' and monthly_fee = 500 and calls_promised = 2
union all select 'pilot_upgrade', count(*) from pg_proc where proname = 'pilot_upgrade'
union all select 'laptop alerts feed', count(*) from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'owner_alerts'
union all select 'extra calls are $350', count(*) from plan_prices where plan = 'growth' and extra_call_fee = 350
union all select 'agreement has clause 3.3', count(*) from pg_proc where proname = 'agreement_terms' and pg_get_functiondef(oid) like '%3.3 Extra calls%'
union all select 'attendance checker scheduled', count(*) from cron.job where jobname = 'aviance-attendance';
