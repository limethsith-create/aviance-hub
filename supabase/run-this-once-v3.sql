-- Offer v3 (round 15). Paste all of this into the SQL editor and press Run once.
--   Launch Month $1,000 once (no call target, live by day 14 or $2,000 back, the $1,000 off the
--   first invoice of ANY plan within 30 days); Core $3,500 / $3,150, 10 calls, extra $400;
--   Growth $6,000 / $5,400, 20 calls, extra $350; Enterprise from $11,000 / $9,900, 40 calls,
--   extra $325. Miss the first PAID month: twice the plan price back. Later months: in full.
-- It is supabase/migrations/20261215_offer_v3.sql, in one transaction.
-- If anything does not match what is live, the whole run stops and nothing changes.
-- Safe to run twice. The last result is the proof: one row per plan, every column true.
begin;
-- =====================================================================================
-- 20261215  Offer v3: Launch Month, Core, Growth, Enterprise.
--
--   The plan KEYS stay pilot / starter / growth / scale (the CHECK constraints allow only
--   those). Only what a person reads changes:
--     pilot   = "Launch Month"  $1,000 once, 30 days, no call target (calls are a bonus).
--                                Live by day 14 or $2,000 back. The $1,000 comes off the first
--                                invoice of ANY plan (monthly or 3-month) taken within 30 days
--                                of the Launch Month ending.
--     starter = "Core"          $3,500 a month, $3,150 on 3 months, 10 calls, extra call $400
--     growth  = "Growth"        $6,000 a month, $5,400 on 3 months, 20 calls, extra call $350
--     scale   = "Enterprise"    from $11,000 a month, $9,900 on 3 months, 40 calls, extra $325
--
--   The guarantee on a plan: miss the number in the FIRST PAID month and we refund twice that
--   month's PLAN PRICE (the full price, even if the Launch Month credit lowered the invoice).
--   Any later month short is refunded in full. Monthly plans end on 14 days' notice; 3-month
--   plans commit for 3 months.
--
-- How it is done:
--   * clients.first_paid_month (new, default 1). pilot_upgrade sets it to 2: month 1 was the
--     Launch Month, month 2 is the first paid month. Two small helpers read it:
--     first_paid_month(client) and month_is_launch(month).
--   * lock_month / relock_month / month_lock_check / month_end_close: a Launch Month always
--     closes as hit with nothing refunded; the double refund is on the first PAID month.
--   * month_fee adds the Launch Month credit back, so a refund is worked out on the plan price.
--   * raise_invoice / month_fee / month_is_paid / unmark_paid: a 3-month term that starts in
--     month 2 (after a Launch Month) covers months 2-4, not 1-3.
--   * trg_extra_calls_invoice: no extra-calls invoice for a Launch Month.
--   * launch_late_refund (new): the owner raises the $2,000 when a Launch Month was not live
--     by day 14 (kickoff + 14, the same day free_month_deadline already works out).
--   * Every text a client or the owner reads: agreement_terms, mail_pack, doc_get_core,
--     close_won, change_plan, documents_preview, the follow-up and check-back emails.
--
-- Live functions are patched in place (exact text, found once). If any text is not found
-- the whole run stops and nothing changes. Safe to run twice.
-- Do not touch: email-distributor, mail-tick.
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

-- A view the same way: every piece found once, then the view is made again from its own
-- definition with the same options (security_invoker stays as it was).
create or replace function pg_temp.patch_view(p_view regclass, p_done text, p_old text[], p_new text[])
returns void language plpgsql as $p$
declare src text; n int; i int; v_opts text;
begin
  src := pg_get_viewdef(p_view);
  if position(p_done in src) > 0 then return; end if;          -- already done
  for i in 1 .. array_length(p_old, 1) loop
    n := (length(src) - length(replace(src, p_old[i], ''))) / greatest(length(p_old[i]), 1);
    if n <> 1 then
      raise exception 'Stopped, nothing changed: % did not look as expected (found the text % times): %', p_view, n, left(p_old[i], 90);
    end if;
    src := replace(src, p_old[i], p_new[i]);
  end loop;
  select array_to_string(reloptions, ', ') into v_opts from pg_class where oid = p_view;
  execute 'create or replace view ' || p_view::text || coalesce(' with (' || v_opts || ')', '') || ' as ' || rtrim(btrim(src), ';');
end $p$;

-- ═══ 0. which month is the first paid one ════════════════════════════════════
alter table public.clients add column if not exists first_paid_month integer not null default 1;
comment on column public.clients.first_paid_month is
  'The month the plan guarantee starts on (double refund if missed). 1, or 2 when month 1 was a Launch Month (pilot_upgrade sets it).';

-- Both helpers run as the caller (no security definer): they read clients and client_months
-- under the caller's own row security, so a portal client learns nothing from them (no rows:
-- 1 and false). The month engine that needs them is the owner's or runs as a definer itself.
create or replace function public.first_paid_month(p_client uuid)
returns integer language sql stable set search_path to 'public' as $fn$
  select coalesce((select greatest(coalesce(c.first_paid_month, 1), 1) from public.clients c where c.id = p_client), 1)
$fn$;

-- A Launch Month: the month of a client still on it, or a month before their first paid one.
create or replace function public.month_is_launch(p_month uuid)
returns boolean language sql stable set search_path to 'public' as $fn$
  select coalesce((select c.plan = 'pilot' or cm.month_no < coalesce(c.first_paid_month, 1)
                     from public.client_months cm join public.clients c on c.id = cm.client_id
                    where cm.id = p_month), false)
$fn$;
revoke execute on function public.first_paid_month(uuid) from public, anon;
revoke execute on function public.month_is_launch(uuid) from public, anon;
grant  execute on function public.first_paid_month(uuid) to authenticated, service_role;
grant  execute on function public.month_is_launch(uuid) to authenticated, service_role;

-- ═══ 1. the prices ═══════════════════════════════════════════════════════════
-- portal_seats are left as they are.
insert into public.plan_prices(plan, label, calls_promised, monthly_fee, three_month_fee, is_recurring, extra_call_fee, updated_at)
values ('pilot',   'Launch Month',  0,  1000,    0, false,   0, now()),
       ('starter', 'Core',         10,  3500, 3150, true,  400, now()),
       ('growth',  'Growth',       20,  6000, 5400, true,  350, now()),
       ('scale',   'Enterprise',   40, 11000, 9900, true,  325, now())
on conflict (plan) do update
   set label = excluded.label, calls_promised = excluded.calls_promised, monthly_fee = excluded.monthly_fee,
       three_month_fee = excluded.three_month_fee, is_recurring = excluded.is_recurring,
       extra_call_fee = excluded.extra_call_fee, updated_at = now();

-- ═══ 2. the money engine ═════════════════════════════════════════════════════
-- 2a. a refund is worked out on the plan price: the Launch Month credit is added back.
--     A 3-month term that starts after a Launch Month covers months 2-4.
select pg_temp.patch_fn('public.month_fee(uuid)',
$o$    select cm.client_id, cm.month_no, c.term, c.monthly_fee
      from public.client_months cm join public.clients c on c.id = cm.client_id$o$,
$n$    select cm.client_id, cm.month_no, c.term, c.monthly_fee, coalesce(c.first_paid_month, 1) as f
      from public.client_months cm join public.clients c on c.id = cm.client_id$n$);

select pg_temp.patch_fn('public.month_fee(uuid)',
$o$    select i.amount, case when m.term = '3month' and m.month_no <= 3 then 3 else 1 end as covers
      from m
      join public.client_months cm on cm.client_id = m.client_id
       and cm.month_no = case when m.term = '3month' and m.month_no <= 3 then 1 else m.month_no end$o$,
$n$    -- the plan price: a Launch Month credit lowers the invoice, never the guarantee
    select i.amount + coalesce(i.pilot_credit, 0) as amount,
           case when m.term = '3month' and m.month_no between m.f and m.f + 2 then 3 else 1 end as covers
      from m
      join public.client_months cm on cm.client_id = m.client_id
       and cm.month_no = case when m.term = '3month' and m.month_no between m.f and m.f + 2 then m.f else m.month_no end$n$);

select pg_temp.patch_fn('public.month_is_paid(uuid)',
$o$    select cm.id, cm.client_id, cm.month_no, c.term
      from public.client_months cm$o$,
$n$    select cm.id, cm.client_id, cm.month_no, c.term, coalesce(c.first_paid_month, 1) as f
      from public.client_months cm$n$);

select pg_temp.patch_fn('public.month_is_paid(uuid)',
$o$           case when m.term = '3month' and m.month_no <= 3 then 1 else m.month_no end as month_no$o$,
$n$           case when m.term = '3month' and m.month_no between m.f and m.f + 2 then m.f else m.month_no end as month_no$n$);

select pg_temp.patch_fn('public.raise_invoice(uuid,integer)',
$o$    if m.month_no <= 3 then
      if m.month_no <> 1 then return null; end if;      -- inside the prepaid term$o$,
$n$    if m.month_no <= coalesce(c.first_paid_month, 1) + 2 then
      if m.month_no <> coalesce(c.first_paid_month, 1) then return null; end if;      -- inside the prepaid term (months 2-4 after a Launch Month)$n$);

select pg_temp.patch_fn('public.raise_invoice(uuid,integer)',
$o$'Their 3-month term ended with month 3. From month '$o$,
$n$'Their 3-month term ended with month ' || (m.month_no - 1) || '. From month '$n$);

select pg_temp.patch_fn('public.raise_invoice(uuid,integer)',
$o$    raise exception 'That plan is no longer offered. Choose Starter, Growth or Scale.';$o$,
$n$    raise exception 'That plan is not billed by the month. Choose Core, Growth or Enterprise.';$n$);

select pg_temp.patch_fn('public.unmark_paid(uuid,text)',
$o$          or (c.term = '3month' and cm.month_no between 2 and 3
              and exists (select 1 from public.client_months f where f.id = inv.month_id and f.month_no = 1)))$o$,
$n$          or (c.term = '3month' and cm.month_no between coalesce(c.first_paid_month, 1) + 1 and coalesce(c.first_paid_month, 1) + 2
              and exists (select 1 from public.client_months f where f.id = inv.month_id and f.month_no = coalesce(c.first_paid_month, 1))))$n$);

-- 2b. closing a month: a Launch Month has no call target; the double is the first PAID month
select pg_temp.patch_fn('public.lock_month(uuid)',
$o$  if m.calls_delivered >= m.calls_promised then
    update public.client_months$o$,
$n$  if m.calls_delivered >= m.calls_promised or public.month_is_launch(p_month) then   -- a Launch Month: calls are a bonus
    update public.client_months$n$);

select pg_temp.patch_fn('public.lock_month(uuid)',
$o$    -- month one pays double. every month after pays that month back in full.
    if m.month_no = 1 then mult := 2.0; why := 'missed_month_one';$o$,
$n$    -- the first PAID month pays double (month one, or the month after a Launch Month),
    -- on the plan price. every month after pays that month back in full.
    if m.month_no = public.first_paid_month(m.client_id) then mult := 2.0; why := 'missed_month_one';$n$);

select pg_temp.patch_fn('public.relock_month(uuid,text)',
$o$  if d >= m.calls_promised then
    update public.client_months set calls_delivered = d, verdict = 'hit', refund_due = 0 where id = m.id;$o$,
$n$  if d >= m.calls_promised or public.month_is_launch(m.id) then   -- a Launch Month: calls are a bonus
    update public.client_months set calls_delivered = d, verdict = 'hit', refund_due = 0 where id = m.id;$n$);

select pg_temp.patch_fn('public.relock_month(uuid,text)',
$o$    mult := case when m.month_no = 1 then 2.0 else 1.0 end;$o$,
$n$    mult := case when m.month_no = public.first_paid_month(m.client_id) then 2.0 else 1.0 end;$n$);

select pg_temp.patch_fn('public.relock_month(uuid,text)',
$o$      values (m.client_id, m.id, owed, mult, case when m.month_no = 1 then 'missed_month_one' else 'missed_month' end,$o$,
$n$      values (m.client_id, m.id, owed, mult, case when m.month_no = public.first_paid_month(m.client_id) then 'missed_month_one' else 'missed_month' end,$n$);

select pg_temp.patch_fn('public.month_lock_check(uuid)',
$o$  v_refund := case when v_got >= m.calls_promised then 0
                   else coalesce(public.month_fee(m.id), 0) * case when m.month_no = 1 then 2 else 1 end end;$o$,
$n$  v_refund := case when v_got >= m.calls_promised or public.month_is_launch(m.id) then 0
                   else coalesce(public.month_fee(m.id), 0) * case when m.month_no = public.first_paid_month(m.client_id) then 2 else 1 end end;$n$);

select pg_temp.patch_fn('public.month_end_close()',
$o$The guarantee owes $%s (%s the month''s fee%s).$o$,
$n$The guarantee owes $%s (%s the month''s plan price%s).$n$);

select pg_temp.patch_fn('public.month_end_close()',
$o$                 case when m.month_no = 1 then 'twice' else 'all of' end,
                 case when m.month_no = 1 then ', because it is month one' else '' end));$o$,
$n$                 case when m.month_no = public.first_paid_month(m.client_id) then 'twice' else 'all of' end,
                 case when m.month_no = public.first_paid_month(m.client_id) then ', because it is their first paid month' else '' end));$n$);

-- 2c. what the screens add up: the double sits on the first paid month
select pg_temp.patch_view('public.v_month_standing', 'first_paid_month(',
  array[$o$WHEN (m.month_no = 1) THEN (month_fee(m.id) * 2)$o$],
  array[$n$WHEN (m.month_no = first_paid_month(m.client_id)) THEN (month_fee(m.id) * 2)$n$]);

select pg_temp.patch_view('public.v_months_to_close', 'first_paid_month(',
  array[$o$WHEN (m.month_no = 1) THEN 2.0$o$,
        $o$WHEN (m.month_no = 1) THEN (month_fee(m.id) * 2)$o$],
  array[$n$WHEN (m.month_no = first_paid_month(m.client_id)) THEN 2.0$n$,
        $n$WHEN (m.month_no = first_paid_month(m.client_id)) THEN (month_fee(m.id) * 2)$n$]);

-- 2d. no extra-calls invoice for a Launch Month: every call in it is a bonus
select pg_temp.patch_fn('public.trg_extra_calls_invoice()',
$o$  select * into c from public.clients where id = new.client_id;
  if not found then return new; end if;$o$,
$n$  select * into c from public.clients where id = new.client_id;
  if not found then return new; end if;
  if public.month_is_launch(new.id) then return new; end if;   -- a Launch Month: calls are a bonus, never billed$n$);

-- 2e. a Launch Month has no free month: its promise is double the money back (launch_late_refund)
select pg_temp.patch_fn('public.grant_free_month(uuid,text)',
$o$  if coalesce(c.monthly_fee, 0) <= 0 then
    raise exception 'That client has no monthly fee set, so there is nothing to credit.';$o$,
$n$  if c.plan = 'pilot' then
    raise exception 'A Launch Month has no free month. If it was not live by day 14, pay them double back instead (Late launch, on their page).';
  end if;
  if coalesce(c.monthly_fee, 0) <= 0 then
    raise exception 'That client has no monthly fee set, so there is nothing to credit.';$n$);

-- ═══ 3. the Launch Month ═════════════════════════════════════════════════════
-- 3a. selling it, and changing it before anything is paid
select pg_temp.patch_fn('public.close_won(uuid,text,text)',
$o$'Pick a plan first: Pilot, Starter, Growth or Scale.'$o$,
$n$'Pick a plan first: Launch Month, Core, Growth or Enterprise.'$n$);

select pg_temp.patch_fn('public.close_won(uuid,text,text)',
$o$    raise exception 'Pick a plan: Pilot, Starter, Growth or Scale.';$o$,
$n$    raise exception 'Pick a plan: Launch Month, Core, Growth or Enterprise.';$n$);

select pg_temp.patch_fn('public.close_won(uuid,text,text)',
$o$                  then pp.label || ' · ' || pp.calls_promised || ' booked sales calls within 30 days of launch'$o$,
$n$                  then pp.label || ' · 30 days to find the copy that works for your market, one time'$n$);

select pg_temp.patch_fn('public.close_won(uuid,text,text)',
$o$'Won on the discovery call: ' || initcap(pp.plan) || case when v_term = '3month' then ' · 3 months' else ' · monthly' end || '.',$o$,
$n$'Won on the discovery call: ' || pp.label || case when pp.plan = 'pilot' then ' · one time' when v_term = '3month' then ' · 3 months' else ' · monthly' end || '.',$n$);

select pg_temp.patch_fn('public.change_plan(uuid,text,text)',
$o$raise exception 'Pick a plan: Pilot, Starter, Growth or Scale.'; end if;$o$,
$n$raise exception 'Pick a plan: Launch Month, Core, Growth or Enterprise.'; end if;$n$);

select pg_temp.patch_fn('public.change_plan(uuid,text,text)',
$o$  v_was := initcap(c.plan) ||$o$,
$n$  v_was := coalesce((select pp0.label from public.plan_prices pp0 where pp0.plan = c.plan), initcap(c.plan)) ||$n$);

select pg_temp.patch_fn('public.change_plan(uuid,text,text)',
$o$                  then pp.label || ' · ' || pp.calls_promised || ' booked sales calls within 30 days of launch'$o$,
$n$                  then pp.label || ' · 30 days to find the copy that works for your market, one time'$n$);

select pg_temp.patch_fn('public.change_plan(uuid,text,text)',
$o$'Plan changed from ' || v_was || ' to ' || initcap(pp.plan)$o$,
$n$'Plan changed from ' || v_was || ' to ' || pp.label$n$);

-- 3b. pilot_upgrade: from the Launch Month onto ANY plan, monthly or 3-month. Month 2 is the
-- first paid month. Inside 30 days of the Launch Month ending (or while it is still running)
-- what they paid for it comes off the first invoice on the plan. After that window, no credit.
create or replace function public.pilot_upgrade(p_client uuid, p_plan text, p_term text default 'monthly')
returns jsonb language plpgsql security definer set search_path to 'public' as $fn$
declare
  c public.clients; pp public.plan_prices; m1 public.client_months; nm public.client_months;
  inv public.invoices; ag public.client_agreements; m jsonb;
  v_plan text := lower(btrim(coalesce(p_plan, '')));
  v_term text := coalesce(nullif(btrim(p_term), ''), 'monthly');
  v_today date := (now() at time zone coalesce((select us_zone from public.calendar_settings where id = 1), 'America/New_York'))::date;
  v_paid integer; v_credit integer := 0; v_until date; v_start date; v_shift text := ''; v_fee integer;
  v_site text := rtrim(public.biz('site'), '/');
begin
  if not public.is_admin() then raise exception 'Only the owner can move a client onto a plan.'; end if;
  select * into c from public.clients where id = p_client for update;
  if not found then raise exception 'That client is not here any more.'; end if;
  if c.plan <> 'pilot' then raise exception 'They are not on the Launch Month.'; end if;
  if c.ended_on is not null or c.stage in ('ended', 'lost') then
    raise exception 'They have ended. Win them again from a new discovery call.';
  end if;
  if v_plan not in ('starter', 'growth', 'scale') then raise exception 'Pick a plan: Core, Growth or Enterprise.'; end if;
  if v_term not in ('monthly', '3month') then raise exception 'The term is either monthly or 3 months.'; end if;

  select coalesce(sum(case when status = 'paid' then greatest(amount, coalesce(amount_paid, 0)) else coalesce(amount_paid, 0) end), 0)
    into v_paid from public.invoices where client_id = c.id and status <> 'void';
  if v_paid = 0 then
    raise exception 'They have not paid for the Launch Month yet. Swap it with Change plan instead; nothing has started.';
  end if;
  if c.day1_on is null then
    raise exception 'Their Launch Month has not launched yet. Move them once it is live, so its 30 days are honoured.';
  end if;
  select * into m1 from public.client_months where client_id = c.id and month_no = 1;
  if not found then raise exception 'Their Launch Month has not been opened yet. Try again after launch day.'; end if;
  if exists (select 1 from public.client_months where client_id = c.id and month_no > 1) then
    raise exception 'They already have a month after the Launch Month.';
  end if;

  select * into pp from public.plan_prices where plan = v_plan;
  if not found then raise exception 'That plan has no price yet. Add it in Settings first.'; end if;
  if coalesce(pp.three_month_fee, 0) = 0 then v_term := 'monthly'; end if;
  v_fee := case when v_term = '3month' then pp.three_month_fee else pp.monthly_fee end;

  v_until := m1.ends_on + 30;
  v_start := greatest(m1.ends_on + 1, v_today);
  -- months are counted from day1_on; if they come back after a gap, count from today
  if v_start > m1.ends_on + 1 then
    update public.clients set day1_on = (v_start - interval '1 month')::date where id = c.id;
    v_shift := ' Their Launch Month ended ' || to_char(m1.ends_on, 'FMDD Mon') || ', so the new plan starts today.';
  end if;

  update public.clients
     set plan = pp.plan, term = v_term, calls_promised = pp.calls_promised, monthly_fee = v_fee,
         first_paid_month = 2,
         pilot_credit = case when v_today <= v_until then v_paid else 0 end,
         pilot_credit_used = false, updated_at = now()
   where id = c.id returning * into c;

  nm := public.open_next_month(c.id);
  if nm.id is null or nm.month_no <> 2 then raise exception 'Their first month on the new plan did not open. Nothing was changed.'; end if;
  -- on a 3-month term this invoice covers months 2-4, up front
  inv := public.raise_invoice(nm.id, greatest(nm.starts_on - v_today, 7));
  if inv.id is null then raise exception 'The invoice for the new plan was not raised. Nothing was changed.'; end if;

  if c.pilot_credit > 0 then
    v_credit := least(c.pilot_credit, inv.amount);
    update public.invoices
       set amount = amount - v_credit, pilot_credit = v_credit,
           notes = coalesce(notes, '') || ' Less the $' || to_char(v_credit, 'FM999,990') || ' Launch Month.'
     where id = inv.id returning * into inv;
    update public.clients set pilot_credit_used = true where id = c.id;
  end if;
  update public.invoices
     set status = case when amount = 0 then 'paid' else 'sent' end, sent_at = now(),
         paid_at = case when amount = 0 then now() end, paid_via = case when amount = 0 then 'Launch Month credit' end
   where id = inv.id returning * into inv;

  insert into public.client_agreements(client_id, terms) values (c.id, public.agreement_terms(c.id)) returning * into ag;
  m := public.mail_pack(c.id, v_site || '/doc.html#' || public.doc_token('a', ag.id),
                              v_site || '/doc.html#' || public.doc_token('i', inv.id));
  insert into public.mail_outbox(to_email, to_name, subject, body_text, body_html, kind, client_id, needs_meet_link)
  values (c.contact_email, c.contact_name, 'Your ' || pp.label || ' plan: ' || (m->>'subject'),
          m->>'text', m->>'html', 'agreement', c.id, false);

  insert into public.client_events(client_id, area, event, detail) values
    (c.id, 'client', 'plan_changed', jsonb_build_object(
      'words', 'Moved from the Launch Month to ' || pp.label
               || case when v_term = '3month' then ' on a 3-month term' else ', month to month' end
               || ' (' || pp.calls_promised || ' calls a month, $' || to_char(v_fee, 'FM999,990') || ' a month), from '
               || to_char(nm.starts_on, 'FMDD Mon') || '.'
               || case when v_credit > 0 then ' The $' || to_char(v_credit, 'FM999,990') || ' Launch Month fee comes off their first invoice.'
                       else ' No Launch Month credit: they moved more than 30 days after it ended (' || to_char(v_until, 'FMDD Mon') || ').' end
               || v_shift,
      'from', 'pilot', 'plan', pp.plan, 'term', v_term, 'credit', v_credit)),
    (c.id, 'invoice', 'sent', jsonb_build_object(
      'words', 'Invoice ' || inv.number || ' for $' || to_char(inv.amount, 'FM999,999,990') || ' sent with the new agreement, due '
               || to_char(inv.due_on, 'FMDD Mon') || '.',
      'invoice_id', inv.id, 'number', inv.number, 'amount', inv.amount));

  return jsonb_build_object('client_id', c.id, 'month_id', nm.id, 'starts_on', nm.starts_on,
                            'invoice_id', inv.id, 'invoice_number', inv.number, 'amount', inv.amount,
                            'credit', v_credit, 'term', v_term, 'email', c.contact_email);
end $fn$;

revoke execute on function public.pilot_upgrade(uuid, text, text) from public, anon;
grant  execute on function public.pilot_upgrade(uuid, text, text) to authenticated;

-- 3c. the Launch Month is over: offer a plan (no "missed": there was no target)
create or replace function public.trg_pilot_month_locked()
returns trigger language plpgsql security definer set search_path to 'public' as $fn$
declare c public.clients; v_words text; v_until date;
begin
  if old.locked_at is not null or new.locked_at is null or new.month_no <> 1 then return new; end if;
  select * into c from public.clients where id = new.client_id;
  if not found or c.plan <> 'pilot' then return new; end if;
  v_until := new.ends_on + 30;
  v_words := c.company || '''s Launch Month ended: ' || new.calls_delivered
    || case when new.calls_delivered = 1 then ' call' else ' calls' end || ' booked, all of them a bonus.'
    || ' Offer them a plan, monthly or 3-month: their $' || to_char(c.monthly_fee, 'FM999,990')
    || ' comes off the first invoice if they move by ' || to_char(v_until, 'FMDD Mon') || '.';
  perform public.month_task(c.id, 'Offer ' || c.company || ' a plan: their Launch Month ended', v_words, current_date);
  perform public.notify_owner('pilot_ended', v_words, '#clients', 'pilot_end:' || new.id::text, true);
  insert into public.client_events(client_id, area, event, detail)
  values (c.id, 'guarantee', 'pilot_ended', jsonb_build_object('words', v_words, 'month_id', new.id, 'credit_until', v_until));
  return new;
exception when others then
  raise warning 'Launch Month ended note skipped: %', sqlerrm;
  return new;
end $fn$;
revoke execute on function public.trg_pilot_month_locked() from public, anon, authenticated;

create or replace function public.trg_owner_alert_pilot_won()
returns trigger language plpgsql security definer set search_path to 'public' as $fn$
begin
  if new.plan = 'pilot' and (tg_op = 'INSERT' or old.plan is distinct from 'pilot') then
    perform public.notify_owner('pilot_won', new.company || ' took the Launch Month ($' || to_char(coalesce(new.monthly_fee, 0), 'FM999,990')
                                || '). Agreement and invoice are on their way.',
                                '#clients', 'pilot_won:' || new.id::text, false);
  end if;
  return new;
exception when others then return new;
end $fn$;
revoke execute on function public.trg_owner_alert_pilot_won() from public, anon, authenticated;

-- 3d. live by day 14 of the Launch Month, or double the money back
-- Day 14 is the kickoff call + 14 days (free_month_deadline works the same day out for a plan).
-- The owner presses it; nothing raises it by itself. Once per client.
create or replace function public.launch_late_refund(p_client uuid, p_note text default null)
returns jsonb language plpgsql security definer set search_path to 'public' as $fn$
declare
  c public.clients; r public.refunds; v_deadline date; v_fee integer; v_m1 uuid;
  v_note text := left(btrim(coalesce(p_note, '')), 300);
  v_today date := (now() at time zone coalesce((select us_zone from public.calendar_settings where id = 1), 'America/New_York'))::date;
begin
  if not public.is_admin() then raise exception 'Only the owner can raise a late-launch refund.'; end if;
  select * into c from public.clients where id = p_client for update;
  if not found then raise exception 'That client is not here any more.'; end if;
  if c.plan <> 'pilot' and coalesce(c.first_paid_month, 1) < 2 then
    raise exception 'Only a Launch Month promises live by day 14 or double back. On a plan, a late launch earns a free month instead.';
  end if;
  if exists (select 1 from public.refunds where client_id = c.id and reason = 'pilot_not_delivered' and status <> 'waived') then
    raise exception 'Their late-launch refund was raised already. It has not been raised twice.';
  end if;
  v_deadline := public.free_month_deadline(c.id);
  if v_deadline is null then
    raise exception 'Their kickoff call is not marked done yet, so day 14 of the Launch Month is not known.';
  end if;
  if c.day1_on is not null and c.day1_on <= v_deadline then
    raise exception 'They went live on %, by day 14 (%). Nothing is owed.', to_char(c.day1_on, 'FMDD Mon'), to_char(v_deadline, 'FMDD Mon');
  end if;
  if c.day1_on is null and v_today <= v_deadline then
    raise exception 'Day 14 is %. They are not late yet.', to_char(v_deadline, 'FMDD Mon');
  end if;
  -- what they paid for the Launch Month: its first invoice
  select coalesce(max(i.gross_amount), 0) into v_fee from public.invoices i
   where i.client_id = c.id and i.is_first and i.status <> 'void' and (i.status = 'paid' or coalesce(i.amount_paid, 0) > 0);
  if v_fee <= 0 then raise exception 'They have not paid for the Launch Month, so there is nothing to pay back.'; end if;
  select id into v_m1 from public.client_months where client_id = c.id and month_no = 1;

  insert into public.refunds(client_id, month_id, amount, multiplier, reason, status, notes)
  values (c.id, v_m1, v_fee * 2, 2.0, 'pilot_not_delivered', 'owed',
          'Launch Month not live by day 14 (' || to_char(v_deadline, 'FMDD Mon YYYY') || ')'
          || case when c.day1_on is not null then ', live on ' || to_char(c.day1_on, 'FMDD Mon') else '' end || '.'
          || case when v_note <> '' then ' ' || v_note else '' end)
  returning * into r;
  perform public.refund_net(r.id);

  insert into public.client_events(client_id, area, event, detail)
  values (c.id, 'guarantee', 'late_launch_refund', jsonb_build_object(
    'words', 'Launch Month not live by day 14 (' || to_char(v_deadline, 'FMDD Mon') || '): $' || to_char(r.amount, 'FM999,999,990')
             || ' is owed back to them, twice what they paid.' || case when v_note <> '' then ' ' || v_note else '' end,
    'refund_id', r.id, 'amount', r.amount, 'deadline', v_deadline));
  return jsonb_build_object('client_id', c.id, 'refund_id', r.id, 'amount', r.amount, 'deadline', v_deadline);
end $fn$;
revoke execute on function public.launch_late_refund(uuid, text) from public, anon;
grant  execute on function public.launch_late_refund(uuid, text) to authenticated;

-- ═══ 4. what the client reads ════════════════════════════════════════════════
-- 4a. the agreement
select pg_temp.patch_fn('public.agreement_terms(uuid)',
$o$    raise exception 'That plan is not on offer. Choose Pilot, Starter, Growth or Scale.';$o$,
$n$    raise exception 'That plan is not on offer. Choose Launch Month, Core, Growth or Enterprise.';$n$);

select pg_temp.patch_fn('public.agreement_terms(uuid)',
$o$  v_plan   := initcap(c.plan);$o$,
$n$  v_plan   := coalesce((select nullif(btrim(pp.label), '') from public.plan_prices pp where pp.plan = c.plan), initcap(c.plan));$n$);

select pg_temp.patch_fn('public.agreement_terms(uuid)',
$o$    '5.1 Month one: if we deliver fewer than ' || v_calls || ' booked calls in your first month, we refund twice that month''s fee: ' || v_double || ' back.',$o$,
$n$    '5.1 Your first paid month: if we deliver fewer than ' || v_calls || ' booked calls in your first paid month on this plan, we refund twice that month''s plan price: ' || v_double || ' back. It is the full plan price, even if a Launch Month credit lowered that invoice.',$n$);

select pg_temp.patch_fn('public.agreement_terms(uuid)',
$o$[Each month''s refund is worked out on that month''s share of what you paid: ' || v_fee || '.]$o$,
$n$[Each month''s refund is worked out on the plan price for one month: ' || v_fee || '.]$n$);

select pg_temp.patch_fn('public.agreement_terms(uuid)',
$o$Draft says that month''s share of what they paid (' || v_fee || ').'$o$,
$n$Draft says the plan price for one month (' || v_fee || '), even when a Launch Month credit lowered the invoice.'$n$);

select pg_temp.patch_fn('public.agreement_terms(uuid)',
$o$'7.1 This agreement runs for 3 months from your launch day. After that it carries on month to month$o$,
$n$'7.1 This agreement commits both of us for 3 months from the first day of your first month on this plan. Neither of us can end it inside those 3 months. After that it carries on month to month$n$);

select pg_temp.patch_fn('public.agreement_terms(uuid)',
$o$  -- 4. What we need from you (the guarantee's conditions, with a fair mechanism)$o$,
$n$  -- moved on from a Launch Month: what they paid for it comes off the first invoice on this plan
  if c.plan <> 'pilot' and coalesce(c.pilot_credit, 0) > 0 then
    s3 := s3 || jsonb_build_array(
      '3.4 The $' || to_char(c.pilot_credit, 'FM999,999,990') || ' you paid for your Launch Month comes off your first invoice on this plan. It does not lower the guarantee in clause 5.1.');
  end if;

  -- 4. What we need from you (the guarantee's conditions, with a fair mechanism)$n$);

select pg_temp.patch_fn('public.agreement_terms(uuid)',
$o$  -- the pilot: one fee, 30 days from launch, nothing renews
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
  end if;$o$,
$n$  -- the Launch Month: one fee, 30 days to find the copy, no call target, nothing renews
  if c.plan = 'pilot' then
    s1 := jsonb_build_array(
      '1.1 You are on the Launch Month: 30 days in which we find the email copy that works for your market. We find people who match your target profile, write and test the emails, and send them.',
      '1.2 Domains, inboxes, warm-up, contact data and software are all included. There is no setup fee.',
      '1.3 [Your Launch Month starts on the day of your kickoff call and runs for 30 days.]',
      '1.4 There is no promised number of calls in the Launch Month. Any sales calls we book for you in it are a bonus.');
    s3 := jsonb_build_array(
      '3.1 The fee is ' || v_fee || ', once. It is not a subscription and nothing renews.',
      '3.2 The invoice is payable [in full within 7 days of the invoice date]. All fees are in US dollars. We start work when it is paid.',
      '3.3 There is no charge for calls we book in the Launch Month, however many there are.');
    s4 := jsonb_set(s4, '{2}', to_jsonb(replace(s4->>2, 'the 14 days in 5.3 and to the month we are in', 'the 14 days in 5.1')));
    s5 := jsonb_build_array(
      '5.1 Your campaigns are live by day 14 of your Launch Month. If they are not, we pay you ' || v_double || ' back: twice what you paid.',
      '5.2 A refund is money back, not a credit. We pay it [by bank transfer to the account you paid from] within [10 business days] of day 14.',
      '5.3 We do not promise a number of calls in the Launch Month, and we never guarantee sales. What happens on a call is up to you.',
      '5.4 If you move to any plan, monthly or 3-month, within 30 days of your Launch Month ending, the ' || v_fee || ' you paid comes off your first invoice on that plan.');
    s7 := jsonb_build_array(
      '7.1 The Launch Month ends 30 days after it starts. Nothing renews, and you are not charged again unless you choose a plan in writing.',
      '7.2 The Launch Month fee is not refunded, except under the guarantee in clause 5.');
    ph := coalesce((select array_agg(x) from unnest(ph) x where x !~ '^Clause (1\.3|4\.3|5\.3|5\.4|7\.2):'), '{}'::text[])
          || array[
            'Clause 1.3: when does the Launch Month start? Draft says the day of the kickoff call, for 30 days. (The hub counts the Launch Month''s own month from launch day, so its dates in the hub can end later than this.)',
            'Clause 4.3: what happens while you wait on the client? Draft says the clock pauses: those days are added to the 14 days in 5.1.',
            'Clause 5.2: how and how fast do you pay a Launch Month refund? Draft says by bank transfer to the account they paid from, within 10 business days of day 14.'
          ]::text[];
  end if;$n$);

-- 4b. the "agreement + invoice" email
select pg_temp.patch_fn('public.mail_pack(uuid,text,text)',
$o$  v_plan  := initcap(c.plan);$o$,
$n$  v_plan  := coalesce((select nullif(btrim(pp.label), '') from public.plan_prices pp where pp.plan = c.plan), initcap(c.plan));$n$);

select pg_temp.patch_fn('public.mail_pack(uuid,text,text)',
$o$  v_calls := c.calls_promised || case when c.plan = 'pilot' then ' booked calls within 30 days of launch' else ' qualified calls a month' end;$o$,
$n$  v_calls := case when c.plan = 'pilot' then '30 days to find the copy that works for your market' else c.calls_promised || ' qualified calls a month' end;$n$);

select pg_temp.patch_fn('public.mail_pack(uuid,text,text)',
$o$                  else 'Monthly &middot; $' || to_char(c.monthly_fee, 'FM999,999,990') || ' a month' end;$o$,
$n$                  else 'Monthly &middot; $' || to_char(c.monthly_fee, 'FM999,999,990') || ' a month, 14 days'' notice to end' end;$n$);

select pg_temp.patch_fn('public.mail_pack(uuid,text,text)',
$o$color:#0A0A0C">Miss your number in month one and we refund <b>twice</b> that month&rsquo;s fee.$o$,
$n$color:#0A0A0C">Miss your number in your first paid month and we refund <b>twice</b> that month&rsquo;s plan price.$n$);

select pg_temp.patch_fn('public.mail_pack(uuid,text,text)',
$o$|| E'Your guarantee: miss your number in month one and we refund twice that month''s fee.\n'$o$,
$n$|| E'Your guarantee: miss your number in your first paid month and we refund twice that month''s plan price.\n'$n$);

select pg_temp.patch_fn('public.mail_pack(uuid,text,text)',
$o$  if c.plan = 'pilot' then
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
  end if;$o$,
$n$  -- the Launch Month: live by day 14 or double back, no call target
  if c.plan = 'pilot' then
    html := replace(html,
      'Miss your number in your first paid month and we refund <b>twice</b> that month&rsquo;s plan price. Miss it in any later month and that month is refunded in full. Not live within 14 days of kickoff and your next month is free.',
      'Your campaigns are live by day 14 of your Launch Month, or we pay you <b>$' || to_char(c.monthly_fee * 2, 'FM999,999,990')
      || '</b> back, twice what you paid. There is no call target: any calls we book are a bonus. Move to any plan, monthly or 3-month, within 30 days of your Launch Month ending and your $'
      || to_char(c.monthly_fee, 'FM999,999,990') || ' comes off your first invoice.');
    html := replace(html,
      'A booked call matches the target profile we agree together and has accepted a confirmed time. No-shows do not count against you.',
      'The Launch Month is 30 days to find the copy that works for your market. Nothing renews.');
    txt := replace(txt,
      E'Your guarantee: miss your number in your first paid month and we refund twice that month''s plan price.\nMiss it in any later month and that month is refunded in full. Not live within 14 days\nof kickoff and your next month is free. A booked call matches the target profile we agree\ntogether and has accepted a confirmed time. No-shows do not count against you.',
      'Your guarantee: your campaigns are live by day 14 of your Launch Month, or we pay you $'
      || to_char(c.monthly_fee * 2, 'FM999,999,990') || E' back,\ntwice what you paid. There is no call target: any calls we book are a bonus. Move to any\nplan, monthly or 3-month, within 30 days of your Launch Month ending and your $'
      || to_char(c.monthly_fee, 'FM999,999,990') || E'\ncomes off your first invoice.');
  end if;$n$);

-- 4c. the invoice page: the Launch Month line, and its credit named on a plan's first invoice
select pg_temp.patch_fn('public.doc_get_core(text)',
$o$        v_service := v_label || ' · ' || c.calls_promised || ' qualified calls a month'
          || case when c.term = '3month' then ' · 3-month term' else '' end;$o$,
$n$        -- a Launch Month invoice reads as one, even after the client moved on to a plan
        v_service := case when c.plan = 'pilot' or (m.id is not null and m.month_no < coalesce(c.first_paid_month, 1))
                          then coalesce((select pl.label from public.plan_prices pl where pl.plan = 'pilot'), 'Launch Month')
                               || ' · 30 days to find the copy that works for your market'
                          else v_label || ' · ' || c.calls_promised || ' qualified calls a month'
                               || case when c.term = '3month' then ' · 3-month term' else '' end end;$n$);

select pg_temp.patch_fn('public.doc_get_core(text)',
$o$        v_period := case when v_months = 3 then 'Months 1–3' else 'Month 1' end || ' · starts the day your first emails go out';$o$,
$n$        v_period := case when c.plan = 'pilot' then 'Launch Month · 30 days, one time'
                         else case when v_months = 3 then 'Months 1–3' else 'Month 1' end || ' · starts the day your first emails go out' end;$n$);

select pg_temp.patch_fn('public.doc_get_core(text)',
$o$jsonb_build_object('label', 'Adjustment', 'amount', inv.amount - inv.gross_amount)$o$,
$n$jsonb_build_object('label', case when coalesce(inv.pilot_credit, 0) > 0 and inv.gross_amount - inv.amount = inv.pilot_credit
                                                         then 'Launch Month credit' else 'Adjustment' end,
                                                    'amount', inv.amount - inv.gross_amount)$n$);

-- 4d. Documents shows every pack under its new name
select pg_temp.patch_fn('public.documents_preview()',
$o$    v_label := initcap(v_base) || case when v_term = '3month' then ' (3 months)' else '' end;$o$,
$n$    v_label := coalesce((select pp.label from public.plan_prices pp where pp.plan = v_base), initcap(v_base))
               || case when v_term = '3month' then ' (3 months)' else '' end;$n$);

-- 4e. what a lead reads after a discovery call
select pg_temp.patch_fn('public.disc_mail(text,uuid,jsonb)',
$o$If we miss it in month one, you get <b>double</b> that month&rsquo;s fee back.$o$,
$n$If we miss it in your first paid month, you get <b>double</b> that month&rsquo;s plan price back.$n$);

select pg_temp.patch_fn('public.disc_mail(text,uuid,jsonb)',
$o$If we miss it in month one, you get double that month''s fee back.$o$,
$n$If we miss it in your first paid month, you get double that month''s plan price back.$n$);

select pg_temp.patch_fn('public.disc_checkback_text(uuid)',
$o$the price was the sticking point. If it helps, our Starter plan is 5 guaranteed calls a month.$o$,
$n$the price was the sticking point. If it helps, our Launch Month is $1,000 for 30 days, and it comes off your first invoice if you carry on.$n$);

select pg_temp.patch_fn('public.fu_copy(text,integer,text,text,text,text)',
$o$The short version: we put 5, 10 or 15 qualified sales calls a month on your calendar, live 14 days after kickoff. If we miss the number in month one, you get double that month's fee back.$o$,
$n$The short version: we put 10, 20 or 40 qualified sales calls a month on your calendar, live 14 days after kickoff. If we miss the number in your first paid month, you get double that month's plan price back.$n$);

select pg_temp.patch_fn('public.fu_copy(text,integer,text,text,text,text)',
$o$If it helps, the smallest thing we sell is one month of Starter: 5 guaranteed calls for $1,500. Miss them and month one pays you $3,000 back.$o$,
$n$If it helps, the smallest thing we sell is the Launch Month: $1,000 for 30 days to find the copy that works for your market, live by day 14 or $2,000 back.$n$);

select pg_temp.patch_fn('public.fu_copy(text,integer,text,text,text,text)',
$o$Miss the number in month one and you get double that month's fee back. After that, a missed month is refunded in full.$o$,
$n$Miss the number in your first paid month and you get double that month's plan price back. After that, a missed month is refunded in full.$n$);

select pg_temp.patch_fn('public.fu_copy(text,integer,text,text,text,text)',
$o$If you ever want to test it, the shortest thing we sell is one month of Starter: 5 guaranteed calls for $1,500, and $3,000 back if we miss.$o$,
$n$If you ever want to test it, the shortest thing we sell is the Launch Month: $1,000 for 30 days, live by day 14 or $2,000 back.$n$);

select pg_temp.patch_fn('public.fu_copy(text,integer,text,text,text,text)',
$o$You pick 5, 10 or 15 a month.

If we miss the number in month one, we pay you back double that month's fee.$o$,
$n$You pick 10, 20 or 40 a month.

If we miss the number in your first paid month, we pay you back double that month's plan price.$n$);

select pg_temp.patch_fn('public.fu_copy(text,integer,text,text,text,text)',
$o$Miss your number in month one and you get double that month's fee back, as money in your account, not a credit.$o$,
$n$Miss your number in your first paid month and you get double that month's plan price back, as money in your account, not a credit.$n$);

-- 4f. the daily testing update in their chat: replies and reply rate, not the send volume
select pg_temp.patch_fn('public.testing_day(uuid,integer,integer,text,text)',
$o$  line := 'Day ' || dayno || ' of testing: ' || p_sent || ' sent, ' || p_replies || case when p_replies = 1 then ' reply' else ' replies' end || '.'$o$,
$n$  line := 'Day ' || dayno || ' of testing: ' || p_replies || case when p_replies = 1 then ' reply' else ' replies' end
       || case when p_sent > 0 then ' (' || round(100.0 * p_replies / p_sent, 1) || '% reply rate)' else '' end || '.'$n$);

commit;

-- ── proof ───────────────────────────────────────────────────────────────────
select plan, label, calls_promised, monthly_fee, three_month_fee, extra_call_fee, is_recurring,
       (select count(*) from information_schema.columns where table_schema = 'public' and table_name = 'clients'
           and column_name = 'first_paid_month') = 1 as first_paid_month_column,
       (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public'
           and p.proname in ('first_paid_month', 'month_is_launch', 'launch_late_refund')) = 3 as new_functions,
       position('first_paid_month' in pg_get_functiondef('public.lock_month(uuid)'::regprocedure)) > 0 as lock_month_v3,
       position('pilot_credit' in pg_get_functiondef('public.month_fee(uuid)'::regprocedure)) > 0 as refund_on_plan_price,
       position('Launch Month' in pg_get_functiondef('public.agreement_terms(uuid)'::regprocedure)) > 0 as agreement_v3
  from public.plan_prices order by monthly_fee;
