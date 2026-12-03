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
