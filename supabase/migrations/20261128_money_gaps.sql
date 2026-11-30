-- ============================================================================
-- MONEY GAPS — one file, safe to run twice.
--
-- This file was written in round 1 and NEVER RAN LIVE (checked 2026-11-30:
-- invoices.amount_paid, clients.credit_owed, record_payment, grant_free_month
-- and invoices_overdue_sweep do not exist on the project). The round-1 version
-- would also have failed on the live database: it inserted refund_due into the
-- MIDDLE of v_month_standing (Postgres refuses to rename a view column), and
-- its string-patching of raise_invoice errored on a second run ("duplicate
-- declaration of v_credit"). So it has been rewritten in place, against the
-- LIVE function bodies (pg_get_functiondef, md5-checked against a local copy),
-- with the round-8 money audit (07-money-audit.md, F1-F12) folded in, and the
-- three decisions the owner took (BUILD.md):
--   1. a free month that misses refunds $0 in cash — they paid $0 for it;
--   2. a 3-month term continues month to month at the normal monthly price
--      after month 3 (clause 7.1) — no setting;
--   3. a refund is netted against any unpaid balance; the difference is paid.
--
-- APPLY AFTER every 20261209_* file (the month-end engine, refunds_paid,
-- recount_never_moves_a_locked_month) — they are already live. It redefines:
--   raise_invoice, mark_paid, lock_month, month_is_paid, trg_locked_month_touched,
--   trg_locked_month_call_added_or_removed, journey_json, doc_get,
--   v_month_standing (adds a column at the end), v_months_to_close (same
--   columns), v_money_back (same columns).
-- It adds: invoices.amount_paid, invoices.credit_applied, clients.credit_owed,
--   client_credits, month_fee, record_payment, unmark_paid, grant_free_month,
--   refund_net, relock_month, month_lock_check, months_keep_running,
--   invoices_overdue_sweep, money_tell, and two cron jobs
--   (aviance-months-keep-running :45, aviance-invoice-chase :20).
--
-- Proven twice in a row on a local Postgres 16 holding a stub of the live
-- tables and the live bodies (see /home/claude/r8/build/money.md).
-- ============================================================================

do $$ begin
  if to_regprocedure('public.month_task(uuid,text,text,date)') is null
     or to_regclass('public.v_months_to_close') is null then
    raise exception 'Apply 20261209_month_end_engine.sql before this file.';
  end if;
end $$;

-- ── 1. the columns ──────────────────────────────────────────────────────────
-- DECISION (kept from round 1): a part-paid invoice keeps its status; how much
-- has arrived is a number. The invoice is paid the moment the number reaches
-- the amount, and only then does anything downstream happen.
alter table public.invoices add column if not exists amount_paid integer not null default 0;
alter table public.invoices add column if not exists credit_applied integer not null default 0;
alter table public.clients  add column if not exists credit_owed integer not null default 0;
do $$ begin
  alter table public.invoices add constraint invoices_amount_paid_check check (amount_paid >= 0);
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.invoices add constraint invoices_credit_applied_check check (credit_applied >= 0);
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.clients add constraint clients_credit_owed_check check (credit_owed >= 0);
exception when duplicate_object then null; end $$;

comment on column public.invoices.amount_paid is
  'How much of this invoice has actually arrived. Equals amount once it is paid. Includes any refund netted against it (decision 3).';
comment on column public.invoices.credit_applied is
  'Free-month credit taken off this invoice. gross_amount - credit_applied = amount.';
comment on column public.clients.credit_owed is
  'Credit waiting to come off this client''s next invoice (a free month for a late launch, clause 5.3).';

-- anything already settled is fully paid, by definition
update public.invoices set amount_paid = amount where status = 'paid' and amount_paid <> amount;

-- ── 2. one free month per client per reason ────────────────────────────────
-- B2 in the audit: two clicks gave two free months. The guard is a unique row,
-- so two tabs, two clicks or two retries at the same moment still make one.
create table if not exists public.client_credits (
  id                 uuid primary key default gen_random_uuid(),
  client_id          uuid not null references public.clients(id) on delete cascade,
  reason             text not null check (reason in ('late_launch')),
  amount             integer not null check (amount > 0),
  deadline           date,
  note               text check (char_length(note) <= 400),
  granted_at         timestamptz not null default now(),
  granted_by         uuid,
  applied_invoice_id uuid references public.invoices(id) on delete set null,
  unique (client_id, reason)
);
comment on table public.client_credits is
  'A credit the agreement owes a client, once per reason. late_launch = clause 5.3: not live within 14 days of the kickoff call, so the next month is free.';
alter table public.client_credits enable row level security;
do $$ begin
  create policy "admin reads credits" on public.client_credits for select using (public.is_admin());
exception when duplicate_object then null; end $$;
do $$ begin
  create policy "admin writes credits" on public.client_credits for all using (public.is_admin()) with check (public.is_admin());
exception when duplicate_object then null; end $$;

-- ── 3. telling the owner ────────────────────────────────────────────────────
-- notify_owner() is the care builder's, and runs first in the combined file.
-- If it is not there (this file run alone), a task is the record and nothing fails.
create or replace function public.money_tell(p_kind text, p_text text, p_dedupe text default null)
returns void language plpgsql security definer set search_path = public as $$
begin
  if to_regprocedure('public.notify_owner(text,text,text,text,boolean)') is not null then
    begin
      execute 'select public.notify_owner($1, $2, null, $3, true)' using p_kind, p_text, p_dedupe;
    exception when others then null;   -- an alert that fails must never undo the money it reports
    end;
  end if;
end $$;
revoke execute on function public.money_tell(text, text, text) from public, anon, authenticated;

-- ── 4. what a month was charged ─────────────────────────────────────────────
-- H1 + decision 1. A refund is worked out on what THAT month was charged — its
-- invoice, or its third of a 3-month invoice, after any free-month credit —
-- not on whatever clients.monthly_fee says today. A free month was charged $0,
-- so missing it refunds $0. Falls back to the fee when nothing was invoiced.
create or replace function public.month_fee(p_month uuid)
returns integer language sql stable set search_path = public as $$
  with m as (
    select cm.client_id, cm.month_no, c.term, c.monthly_fee
      from public.client_months cm join public.clients c on c.id = cm.client_id
     where cm.id = p_month
  ), inv as (
    select i.amount, case when m.term = '3month' and m.month_no <= 3 then 3 else 1 end as covers
      from m
      join public.client_months cm on cm.client_id = m.client_id
       and cm.month_no = case when m.term = '3month' and m.month_no <= 3 then 1 else m.month_no end
      join public.invoices i on i.month_id = cm.id and i.status <> 'void'
     limit 1
  )
  select coalesce((select round(amount::numeric / covers)::integer from inv),
                  (select monthly_fee from m));
$$;
comment on function public.month_fee(uuid) is
  'What one month was charged: its invoice (or a third of a 3-month invoice), after credit. The basis of the refund.';

-- ── 5. was this month paid for ──────────────────────────────────────────────
-- Live body, with the billing rhythm of decision 2: a 3-month term pays months
-- 1-3 on month 1's invoice; from month 4 every month has its own.
create or replace function public.month_is_paid(p_month uuid)
returns boolean language sql stable set search_path = public as $$
  with m as (
    select cm.id, cm.client_id, cm.month_no, c.term
      from public.client_months cm
      join public.clients c on c.id = cm.client_id
     where cm.id = p_month
  ), covers as (
    select m.client_id,
           case when m.term = '3month' and m.month_no <= 3 then 1 else m.month_no end as month_no
      from m
  )
  select exists (
    select 1
      from public.invoices i
      join public.client_months cm on cm.id = i.month_id
      join covers v on v.client_id = cm.client_id and v.month_no = cm.month_no
     where (i.paid_at is not null or i.status = 'paid')
       and i.status <> 'void'
  );
$$;

-- ── 6. raise_invoice ────────────────────────────────────────────────────────
-- The LIVE body (20261208) with:
--   * the free-month credit comes off (B1: live never applied it);
--   * a voided invoice no longer blocks a re-raise (H3);
--   * 3-month term: months 1-3 billed together on month 1; from month 4 month
--     to month at the plan's NORMAL monthly price (decision 2, clause 7.1) —
--     the client's fee moves to it, once, with a line on their page;
--   * a $0 invoice (credit covered it all) settles itself;
--   * the client row is locked, so the credit and the invoice are one decision;
--   * dates in the house US zone, not UTC.
create or replace function public.raise_invoice(p_month uuid, p_due_days integer default 0)
returns public.invoices
language plpgsql
set search_path to 'public'
as $function$
declare
  m public.client_months;
  c public.clients;
  inv public.invoices;
  covers integer := 1;
  gross integer;
  v_credit integer := 0;
  v_fee integer;
  v_normal integer;
  v_today date := (now() at time zone coalesce((select us_zone from public.calendar_settings where id = 1), 'America/New_York'))::date;
begin
  select * into m from public.client_months where id = p_month;
  if not found then raise exception 'That month does not exist.'; end if;
  select * into c from public.clients where id = m.client_id for update;

  select * into inv from public.invoices where month_id = p_month and status <> 'void' limit 1;
  if found then return inv; end if;

  if m.month_no = 1 then
    select * into inv from public.invoices
      where client_id = c.id and is_first and month_id is null and status <> 'void' limit 1;
    if found then
      update public.invoices set month_id = m.id where id = inv.id returning * into inv;
      return inv;
    end if;
  end if;

  -- a client left on a plan that is not on offer is never invoiced as if it were another plan
  if c.plan not in ('starter','growth','scale') then
    raise exception 'That plan is no longer offered. Choose Starter, Growth or Scale.';
  end if;

  v_fee := c.monthly_fee;
  if c.term = '3month' then
    if m.month_no <= 3 then
      if m.month_no <> 1 then return null; end if;      -- inside the prepaid term
      covers := 3;
    else
      -- the term is over: month to month at the normal monthly price (clause 7.1)
      select monthly_fee into v_normal from public.plan_prices where plan = c.plan;
      if coalesce(v_normal, 0) > 0 and v_normal <> c.monthly_fee then
        update public.clients set monthly_fee = v_normal where id = c.id;
        insert into public.client_events(client_id, area, event, detail)
        values (c.id, 'invoice', 'term_rolled', jsonb_build_object(
          'words', 'Their 3-month term ended with month 3. From month ' || m.month_no
                   || ' they carry on month to month at $' || to_char(v_normal, 'FM999,999,990')
                   || ' a month, the normal price (clause 7.1).',
          'was', c.monthly_fee, 'now', v_normal));
        v_fee := v_normal;
      end if;
    end if;
  end if;

  gross := v_fee * covers;
  -- a free month owed comes off here, never more than the invoice itself
  v_credit := least(greatest(coalesce(c.credit_owed, 0), 0), gross);
  if v_credit > 0 then
    update public.clients set credit_owed = credit_owed - v_credit where id = c.id;
  end if;

  insert into public.invoices (client_id, month_id, number, gross_amount, amount,
                               issued_on, due_on, status, notes, is_first,
                               credit_applied, amount_paid, paid_at, paid_via)
  values (c.id, m.id,
          'AV-' || to_char(now(),'YYYY') || '-' || nextval('public.invoice_no_seq'),
          gross, gross - v_credit,
          v_today, v_today + greatest(coalesce(p_due_days, 0), 0),
          case when gross - v_credit = 0 and m.month_no > 1 then 'paid' else 'draft' end,
          case when covers = 3 then format('Months %s-%s, 3-month term.', m.month_no, m.month_no + 2)
               else format('Month %s.', m.month_no) end
          || case when v_credit > 0
                  then ' Less a free month credited (late launch, clause 5.3): $' || to_char(v_credit, 'FM999,999,990') || '.'
                  else '' end,
          -- month one is the first invoice. mark_paid() opens the portal and
          -- sends the welcome off this flag, so it must be right here too.
          (m.month_no = 1),
          v_credit, 0,
          case when gross - v_credit = 0 and m.month_no > 1 then now() end,
          case when gross - v_credit = 0 and m.month_no > 1 then 'free month credit' end)
  returning * into inv;

  if v_credit > 0 then
    update public.client_credits set applied_invoice_id = inv.id
     where client_id = c.id and applied_invoice_id is null;
    insert into public.client_events(client_id, area, event, detail)
    values (c.id, 'invoice', 'credit_applied', jsonb_build_object(
      'words', 'Free month applied: $' || to_char(v_credit, 'FM999,999,990') || ' taken off invoice ' || inv.number
               || ' (month ' || m.month_no || ')'
               || case when inv.amount = 0 then ', so month ' || m.month_no || ' costs them nothing.' else '.' end,
      'invoice_id', inv.id, 'amount', v_credit));
  end if;
  return inv;
end $function$;
revoke execute on function public.raise_invoice(uuid, integer) from public, anon;
grant  execute on function public.raise_invoice(uuid, integer) to authenticated, service_role;

-- A voided invoice gives its credit back, so the free month is not lost with it.
create or replace function public.trg_invoice_void_returns_credit()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.status = 'void' and old.status <> 'void' and coalesce(old.credit_applied, 0) > 0 then
    update public.clients set credit_owed = credit_owed + old.credit_applied where id = old.client_id;
    update public.client_credits set applied_invoice_id = null where applied_invoice_id = old.id;
    insert into public.client_events(client_id, area, event, detail)
    values (old.client_id, 'invoice', 'credit_returned', jsonb_build_object(
      'words', 'Invoice ' || coalesce(old.number,'') || ' was cancelled, so its $'
               || to_char(old.credit_applied, 'FM999,999,990') || ' free-month credit goes back on their next invoice.',
      'invoice_id', old.id, 'amount', old.credit_applied));
  end if;
  return new;
end $$;
drop trigger if exists invoices_void_returns_credit on public.invoices;
create trigger invoices_void_returns_credit after update of status on public.invoices
  for each row execute function public.trg_invoice_void_returns_credit();

-- ── 7. mark_paid ────────────────────────────────────────────────────────────
-- The LIVE body with three changes:
--   * amount_paid agrees with the status;
--   * what had arrived BEFORE is written on the event, so an undo can put it back;
--   * the welcome email waits 10 minutes before the mail room may send it, so a
--     tap on the wrong invoice can be undone before anything reaches the client.
create or replace function public.mark_paid(p_invoice uuid, p_via text default null::text)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  inv public.invoices; c public.clients; per public.client_people; ag public.client_agreements;
  raw text; v_site text := rtrim(public.biz('site'),'/'); m jsonb; v_welcome boolean := false;
  v_before integer;
begin
  if not public.is_admin() then raise exception 'Only the owner can mark an invoice paid.'; end if;
  select * into inv from public.invoices where id = p_invoice for update;
  if not found then raise exception 'That invoice is not here any more.'; end if;
  if inv.status = 'paid' then raise exception 'That invoice is already marked paid.'; end if;
  if inv.status = 'void' then raise exception 'That invoice was cancelled, so it cannot be paid.'; end if;
  v_before := coalesce(inv.amount_paid, 0);

  update public.invoices set status = 'paid', amount_paid = amount, paid_at = now(), paid_via = left(btrim(coalesce(p_via,'')), 60)
   where id = inv.id returning * into inv;
  select * into c from public.clients where id = inv.client_id;

  insert into public.client_events(client_id, area, event, detail)
  values (c.id, 'invoice', 'paid', jsonb_build_object(
    'words', 'Invoice ' || coalesce(inv.number,'') || ' paid: $' || to_char(inv.amount, 'FM999,999,990') ||
             case when coalesce(inv.paid_via,'') <> '' then ' by ' || inv.paid_via else '' end || '.',
    'invoice_id', inv.id, 'number', inv.number, 'amount', inv.amount, 'amount_paid_before', v_before));

  if inv.is_first and not exists (select 1 from public.portal_invites where client_id = c.id and status in ('pending','accepted')) then
    select * into per from public.client_people where client_id = c.id order by is_primary desc, created_at limit 1;
    if not found then
      insert into public.client_people(client_id, full_name, email, is_primary) values (c.id, c.contact_name, c.contact_email, true) returning * into per;
    end if;
    raw := encode(extensions.gen_random_bytes(24), 'hex');
    insert into public.portal_invites(client_id, person_id, email, token_hash)
    values (c.id, per.id, lower(coalesce(nullif(btrim(per.email),''), c.contact_email)), public.invite_hash(raw));

    select * into ag from public.client_agreements where client_id = c.id and status <> 'void' order by created_at desc limit 1;
    m := public.mail_welcome(c.id,
           v_site || '/join.html#' || raw,
           case when ag.id is null then v_site else v_site || '/doc.html#' || public.doc_token('a', ag.id) end,
           v_site || '/doc.html#' || public.doc_token('i', inv.id),
           public.biz('kickoff_link'));
    insert into public.mail_outbox(to_email, to_name, subject, body_text, body_html, kind, client_id, needs_meet_link, send_after)
    values (c.contact_email, c.contact_name, m->>'subject', m->>'text', m->>'html', 'portal_invite', c.id, false,
            now() + interval '10 minutes');
    update public.clients set stage = 'onboarding' where id = c.id and stage = 'won';
    v_welcome := true;

    insert into public.client_events(client_id, area, event, detail)
    values (c.id, 'email', 'welcome_sent', jsonb_build_object(
      'words', 'Welcome email sent to ' || lower(coalesce(nullif(btrim(per.email),''), c.contact_email)) || ', with their way in to the portal.',
      'invoice_id', inv.id));
  end if;

  return jsonb_build_object('invoice_id', inv.id, 'client_id', c.id, 'welcome_sent', v_welcome,
                            'undo_until', case when v_welcome then now() + interval '10 minutes' end);
end $function$;

-- ── 8. part payments ────────────────────────────────────────────────────────
-- H8: whole dollars, refused in words otherwise. The argument is numeric on
-- purpose: an integer argument let "1499.50" be rounded to 1500 on the way in,
-- which settled a $1,500 invoice and sent the welcome email.
create or replace function public.record_payment(p_invoice uuid, p_amount numeric, p_via text default null)
returns jsonb language plpgsql security definer set search_path to 'public' as $fn$
declare inv public.invoices; v_left integer; v_amount integer;
begin
  if not public.is_admin() then raise exception 'Only the owner can record a payment.'; end if;
  if p_amount is null or p_amount <= 0 then raise exception 'A payment has to be more than zero.'; end if;
  if p_amount <> trunc(p_amount) then
    raise exception 'Invoices are in whole dollars. $% has cents: record the whole dollars that arrived.',
      to_char(p_amount, 'FM999,999,990.00');
  end if;
  v_amount := p_amount::integer;

  select * into inv from public.invoices where id = p_invoice for update;
  if not found then raise exception 'That invoice is not here any more.'; end if;
  if inv.status = 'void' then raise exception 'That invoice was cancelled, so it cannot be paid.'; end if;
  if inv.status = 'paid' then raise exception 'That invoice is already paid in full.'; end if;

  v_left := inv.amount - inv.amount_paid;
  if v_amount > v_left then
    raise exception 'That is more than is left on the invoice ($% still due).', to_char(v_left, 'FM999,999,990');
  end if;

  update public.invoices set amount_paid = amount_paid + v_amount where id = inv.id returning * into inv;

  insert into public.client_events(client_id, area, event, detail)
  values (inv.client_id, 'invoice', 'part_paid', jsonb_build_object(
    'words', '$' || to_char(v_amount, 'FM999,999,990') || ' received against invoice '
             || coalesce(inv.number,'') || '. $'
             || to_char(inv.amount - inv.amount_paid, 'FM999,999,990') || ' still due.',
    'invoice_id', inv.id, 'number', inv.number, 'amount', v_amount));

  -- the last instalment settles it, and everything that hangs off a paid
  -- invoice — the portal, the welcome email — happens exactly once, there.
  if inv.amount_paid >= inv.amount then
    return public.mark_paid(inv.id, p_via) || jsonb_build_object('paid_so_far', inv.amount, 'still_due', 0);
  end if;

  return jsonb_build_object('invoice_id', inv.id, 'client_id', inv.client_id,
                            'paid_so_far', inv.amount_paid,
                            'still_due', inv.amount - inv.amount_paid,
                            'welcome_sent', false);
end $fn$;
comment on function public.record_payment(uuid, numeric, text) is
  'Records whole dollars arriving against an invoice. The invoice settles itself, and opens the portal, when the total reaches the amount.';
revoke execute on function public.record_payment(uuid, numeric, text) from public, anon;
grant  execute on function public.record_payment(uuid, numeric, text) to authenticated, service_role;

-- ── 9. paid by mistake ──────────────────────────────────────────────────────
-- F-08. Undone only while nothing downstream has fired. When something has, it
-- refuses and says what fired and what the honest correction is instead.
create or replace function public.unmark_paid(p_invoice uuid, p_why text)
returns jsonb language plpgsql security definer set search_path to 'public' as $fn$
declare
  inv public.invoices; c public.clients; v_why text := left(btrim(coalesce(p_why,'')), 400);
  v_before integer; v_sent public.mail_outbox; v_month public.client_months; v_n integer;
  v_fix text := ' If the money has not arrived, leave it as it is, tell them in writing, and record a correction with the owner''s accountant — do not mark it again by hand.';
begin
  if not public.is_admin() then raise exception 'Only the owner can undo a payment.'; end if;
  if v_why = '' then raise exception 'Say why this payment is being undone. It goes on the client''s record.'; end if;
  select * into inv from public.invoices where id = p_invoice for update;
  if not found then raise exception 'That invoice is not here any more.'; end if;
  if inv.status <> 'paid' then raise exception 'That invoice is not marked paid, so there is nothing to undo.'; end if;
  if coalesce(inv.paid_via,'') = 'free month credit' then
    raise exception 'That invoice was settled by the free-month credit, not by a payment, so there is nothing to undo.';
  end if;
  if coalesce(inv.paid_via,'') = 'refund netted' or exists (
       select 1 from public.client_events e where e.client_id = inv.client_id and e.event = 'refund_netted'
          and e.detail->'invoice_ids' ? inv.id::text) then
    raise exception 'Part of this invoice was paid by taking a refund off it, so undoing it would change a refund too. It cannot be undone here.%', v_fix;
  end if;
  select * into c from public.clients where id = inv.client_id for update;

  -- a month that was CLOSED counting this invoice as paid stands on it
  select cm.* into v_month from public.client_months cm
   where cm.client_id = inv.client_id and cm.locked_at is not null and cm.locked_at >= inv.paid_at
     and (cm.id = inv.month_id
          or (c.term = '3month' and cm.month_no between 2 and 3
              and exists (select 1 from public.client_months f where f.id = inv.month_id and f.month_no = 1)))
   order by cm.month_no limit 1;
  if v_month.id is not null then
    raise exception 'Month % was closed on % counting this invoice as paid, and its verdict and any refund stand on that. It cannot be undone now.%',
      v_month.month_no, to_char(v_month.locked_at, 'FMDD Mon'), v_fix;
  end if;

  if inv.is_first then
    select * into v_sent from public.mail_outbox
     where client_id = inv.client_id and kind = 'portal_invite' and created_at >= inv.paid_at - interval '1 minute'
       and status in ('sending','sent') order by created_at limit 1;
    if v_sent.id is not null then
      raise exception 'Their welcome email already went to % at % (UTC), with their way in to the portal. It cannot be undone now.%',
        v_sent.to_email, to_char(coalesce(v_sent.sent_at, v_sent.created_at) at time zone 'UTC', 'HH24:MI on FMDD Mon'), v_fix;
    end if;
    if exists (select 1 from public.portal_invites where client_id = inv.client_id and status = 'accepted') then
      raise exception 'They have already signed in to their portal. It cannot be undone now.%', v_fix;
    end if;
    if c.day1_on is not null then
      raise exception 'They are already live (day one %), so their months are running on this payment. It cannot be undone now.%',
        to_char(c.day1_on, 'FMDD Mon'), v_fix;
    end if;
    if exists (select 1 from public.journey_steps where client_id = inv.client_id and status <> 'todo') then
      raise exception 'Their journey to launch has started (a step is in progress or done). It cannot be undone now.%', v_fix;
    end if;
  end if;

  -- what had arrived before the mark, as mark_paid wrote it down
  select coalesce((e.detail->>'amount_paid_before')::integer, 0) into v_before
    from public.client_events e
   where e.client_id = inv.client_id and e.event = 'paid' and e.detail->>'invoice_id' = inv.id::text
   order by e.at desc limit 1;

  update public.invoices
     set status = case when sent_at is not null then 'sent' else 'draft' end,
         paid_at = null, paid_via = null, amount_paid = least(coalesce(v_before, 0), amount)
   where id = inv.id returning * into inv;

  v_n := 0;
  if inv.is_first then
    update public.mail_outbox set status = 'cancelled', last_error = 'Payment was undone before it was sent.'
     where client_id = inv.client_id and kind = 'portal_invite' and status in ('pending','failed');
    get diagnostics v_n = row_count;
    update public.portal_invites set status = 'revoked' where client_id = inv.client_id and status = 'pending';
    update public.clients set stage = 'won' where id = inv.client_id and stage = 'onboarding';
    delete from public.journey_steps where client_id = inv.client_id
       and not exists (select 1 from public.invoices i2 where i2.client_id = inv.client_id and i2.status = 'paid' and i2.is_first);
  end if;

  insert into public.client_events(client_id, area, event, detail)
  values (inv.client_id, 'invoice', 'paid_undone', jsonb_build_object(
    'words', 'Invoice ' || coalesce(inv.number,'') || ' is no longer marked paid: ' || v_why
             || case when v_n > 0 then ' Their welcome email was stopped before it went.' else '' end,
    'invoice_id', inv.id, 'amount_paid', inv.amount_paid));

  return jsonb_build_object('invoice_id', inv.id, 'status', inv.status, 'amount_paid', inv.amount_paid,
                            'welcome_stopped', v_n > 0);
end $fn$;
revoke execute on function public.unmark_paid(uuid, text) from public, anon;
grant  execute on function public.unmark_paid(uuid, text) to authenticated, service_role;

-- ── 10. the free month ──────────────────────────────────────────────────────
-- Clause 5.3: not live within 14 days of the KICKOFF CALL, the next month is
-- free. It is a credit of one month's fee — what they pay for one month today
-- — against their next invoice (on a 3-month term that is month 4's).
-- One per client: client_credits (client_id, reason) is unique.
create or replace function public.free_month_deadline(p_client uuid)
returns date language sql stable security definer set search_path = public as $$
  with z as (select coalesce((select us_zone from public.calendar_settings where id = 1), 'America/New_York') as zone)
  select coalesce(
    (select min((mt.starts_at at time zone (select zone from z))::date) from public.meetings mt
      where mt.client_id = p_client and mt.status = 'held' and coalesce(mt.title,'') ilike 'kickoff%'),
    (select (k.done_at at time zone (select zone from z))::date from public.journey_steps k
      where k.client_id = p_client and k.step = 'kickoff' and k.status = 'done')
  ) + 14;
$$;
comment on function public.free_month_deadline(uuid) is
  'Clause 5.3: the day 14 days after the kickoff call (the held kickoff meeting, else the day the kickoff step was marked done), in the house US zone. Null until there has been a kickoff.';
revoke execute on function public.free_month_deadline(uuid) from public, anon;

create or replace function public.grant_free_month(p_client uuid, p_reason text default null)
returns jsonb language plpgsql security definer set search_path to 'public' as $fn$
declare c public.clients; cr public.client_credits; v_note text := left(btrim(coalesce(p_reason,'')), 400);
begin
  if not public.is_admin() then raise exception 'Only the owner can give a free month.'; end if;
  select * into c from public.clients where id = p_client for update;
  if not found then raise exception 'That client is not here any more.'; end if;
  if coalesce(c.monthly_fee, 0) <= 0 then
    raise exception 'That client has no monthly fee set, so there is nothing to credit.';
  end if;

  insert into public.client_credits(client_id, reason, amount, deadline, note, granted_by)
  values (c.id, 'late_launch', c.monthly_fee, public.free_month_deadline(c.id), nullif(v_note, ''), auth.uid())
  on conflict (client_id, reason) do nothing
  returning * into cr;
  if cr.id is null then
    select * into cr from public.client_credits where client_id = c.id and reason = 'late_launch';
    raise exception 'This client was already given their free month on %. It has not been given twice.',
      to_char(cr.granted_at at time zone coalesce((select us_zone from public.calendar_settings where id = 1),'America/New_York'), 'FMDD Mon YYYY');
  end if;

  update public.clients set credit_owed = credit_owed + c.monthly_fee where id = c.id returning * into c;

  insert into public.client_events(client_id, area, event, detail)
  values (c.id, 'invoice', 'credit_given', jsonb_build_object(
    'words', 'One free month credited (late launch, clause 5.3): $' || to_char(cr.amount, 'FM999,999,990')
             || ' comes off their next invoice.'
             || case when v_note <> '' then ' ' || v_note else '' end,
    'amount', cr.amount, 'credit_id', cr.id, 'deadline', cr.deadline));
  return jsonb_build_object('client_id', c.id, 'credit_owed', c.credit_owed,
                            'granted_at', cr.granted_at, 'amount', cr.amount);
end $fn$;
revoke execute on function public.grant_free_month(uuid, text) from public, anon;
grant  execute on function public.grant_free_month(uuid, text) to authenticated, service_role;

-- ── 11. refunds, netted (decision 3) ────────────────────────────────────────
-- A refund is set off against what the client still owes on invoices they have
-- been sent (sent/overdue, oldest due first); only the difference is paid out.
-- Stored the way refund_pay already stores a part payment — status 'paid' with
-- paid_amount below amount means "the rest is still owed" — so every existing
-- reader (finance.js, portal, v_money_back) reads it right, and refund_pay pays
-- the rest. Drafts are not netted: nobody has asked them for that money yet.
create or replace function public.refund_net(p_refund uuid)
returns integer language plpgsql security definer set search_path = public as $$
declare
  r public.refunds; i public.invoices; v_left integer; v_take integer; v_total integer := 0;
  v_nums text[] := '{}'; v_ids text[] := '{}'; v_month integer;
begin
  if auth.uid() is not null and not public.is_admin() then
    raise exception 'Only the owner can net a refund.' using errcode = '42501';
  end if;
  select * into r from public.refunds where id = p_refund for update;
  if not found or r.status <> 'owed' or r.amount <= 0 then return 0; end if;
  v_left := r.amount;

  for i in select * from public.invoices
            where client_id = r.client_id and status in ('sent','overdue') and amount_paid < amount
            order by due_on, issued_on, created_at
            for update
  loop
    exit when v_left <= 0;
    v_take := least(v_left, i.amount - i.amount_paid);
    update public.invoices set amount_paid = amount_paid + v_take where id = i.id returning * into i;
    if i.amount_paid >= i.amount then
      if i.is_first and public.is_admin() then
        perform public.mark_paid(i.id, 'refund netted');           -- the welcome goes, exactly once
      else
        update public.invoices set status = 'paid', paid_at = now(), paid_via = 'refund netted' where id = i.id;
        if i.is_first then
          perform public.month_task(i.client_id, 'Send ' || coalesce((select company from public.clients where id = i.client_id),'their') || ' their welcome email',
            'Their first invoice ' || i.number || ' was settled by netting a refund against it, so the welcome email did not go by itself. Open the client and send it.');
        end if;
      end if;
    end if;
    v_left := v_left - v_take; v_total := v_total + v_take;
    v_nums := v_nums || i.number; v_ids := v_ids || i.id::text;
  end loop;

  if v_total > 0 then
    select month_no into v_month from public.client_months where id = r.month_id;
    update public.refunds
       set status = 'paid', paid_amount = v_total, paid_at = now(),
           paid_via = 'netted against unpaid invoices',
           paid_reference = left(array_to_string(v_nums, ', '), 120)
     where id = r.id;
    insert into public.client_events(client_id, area, event, detail)
    values (r.client_id, 'refund', 'refund_netted', jsonb_build_object(
      'words', coalesce('Month ' || v_month || ' refund', 'Refund') || ' of $' || to_char(r.amount, 'FM999,999,990') || ': $'
               || to_char(v_total, 'FM999,999,990') || ' taken off what they still owed (' || array_to_string(v_nums, ', ') || ')'
               || case when v_left > 0 then '. $' || to_char(v_left, 'FM999,999,990') || ' is left to send them.'
                       else '. Nothing is left to send.' end,
      'refund_id', r.id, 'netted', v_total, 'left', v_left, 'invoices', to_jsonb(v_nums), 'invoice_ids', to_jsonb(v_ids)));
  end if;
  return v_total;
end $$;
revoke execute on function public.refund_net(uuid) from public, anon;
grant  execute on function public.refund_net(uuid) to authenticated, service_role;

-- lock_month: the LIVE body (20261130), refunding on what the month was
-- charged (month_fee). A $0 month raises no refund row and says why in words
-- (decision 1). A refund it raises is netted at once (decision 3).
create or replace function public.lock_month(p_month uuid)
returns public.client_months
language plpgsql
set search_path to 'public'
as $function$
declare
  m public.client_months;
  owed integer := 0;
  mult numeric(3,1) := 1.0;
  why text;
  v_fee integer;
  v_rid uuid;
  v_free boolean;
begin
  select * into m from public.client_months where id = p_month for update;
  if not found then raise exception 'no such month'; end if;
  if m.locked_at is not null then return m; end if;

  perform public.recount_month(p_month);
  select * into m from public.client_months where id = p_month;

  if m.calls_delivered >= m.calls_promised then
    update public.client_months
       set verdict = 'hit', locked_at = now(), refund_due = 0
     where id = p_month;
  else
    -- month one pays double. every month after pays that month back in full.
    if m.month_no = 1 then mult := 2.0; why := 'missed_month_one';
    else                   mult := 1.0; why := 'missed_month'; end if;
    v_fee := coalesce(public.month_fee(p_month), 0);
    owed := round(v_fee * mult);

    update public.client_months
       set verdict = 'missed', locked_at = now(), refund_due = owed
     where id = p_month;

    if owed > 0 then
      insert into public.refunds (client_id, month_id, amount, multiplier, reason, status, notes)
      values (m.client_id, m.id, owed, mult, why, 'owed',
              format('Month %s: %s of %s calls delivered.', m.month_no, m.calls_delivered, m.calls_promised))
      returning id into v_rid;
      perform public.refund_net(v_rid);
    else
      select exists (select 1 from public.invoices i where i.month_id = m.id and i.status <> 'void' and i.credit_applied > 0)
        into v_free;
      insert into public.client_events(client_id, area, event, detail)
      values (m.client_id, 'guarantee', 'missed_nothing_to_refund', jsonb_build_object(
        'words', format('Month %s missed: %s of %s calls. %s, so $0 is refunded.', m.month_no, m.calls_delivered, m.calls_promised,
                        case when v_free then 'It was their free month and they paid $0 for it' else 'They were charged $0 for it' end),
        'month_id', m.id));
    end if;
  end if;

  select * into m from public.client_months where id = p_month;
  return m;
end $function$;

-- the sentence every "this locked month moved" task ends with: where the money is
create or replace function public.money_refund_words(p_month uuid)
returns text language sql stable security definer set search_path = public as $$
  select coalesce((
    select case
      when r.status = 'paid' and coalesce(r.paid_amount, r.amount) >= r.amount
        then format('Its refund of $%s was already PAID (%s).', to_char(r.amount, 'FM999,999,990'), coalesce(r.paid_via, 'sent'))
      when r.status = 'paid'
        then format('$%s of its $%s refund has gone already (%s); $%s is still owed.', to_char(r.paid_amount, 'FM999,999,990'),
                    to_char(r.amount, 'FM999,999,990'), coalesce(r.paid_via, 'sent'), to_char(r.amount - r.paid_amount, 'FM999,999,990'))
      when r.status = 'owed'
        then format('Its refund of $%s is still owed: check it before you pay it.', to_char(r.amount, 'FM999,999,990'))
      else 'Its refund was set aside.' end
      from public.refunds r where r.month_id = p_month and r.reason in ('missed_month_one','missed_month') limit 1),
    'It raised no refund.');
$$;
revoke execute on function public.money_refund_words(uuid) from public, anon;

-- ── 12. correcting a locked month, on purpose ───────────────────────────────
-- B8. A verdict reversed after the lock had no way back. relock_month recounts
-- and makes the refund match the calls, with a reason the client may ask for.
create or replace function public.relock_month(p_month uuid, p_why text)
returns public.client_months language plpgsql security definer set search_path = public as $$
declare
  v_zone text := coalesce((select us_zone from public.calendar_settings where id = 1), 'America/New_York');
  m public.client_months; r public.refunds; d integer; owed integer; mult numeric(3,1);
  v_company text; v_why text := left(btrim(coalesce(p_why,'')), 600);
begin
  if not public.is_admin() then raise exception 'Only the owner can correct a locked month.'; end if;
  if v_why = '' then raise exception 'Say why this month is being corrected. The client may ask.'; end if;
  select * into m from public.client_months where id = p_month for update;
  if not found then raise exception 'That month is not here any more.'; end if;
  if m.locked_at is null then raise exception 'That month is not locked yet, so it will be counted when it closes.'; end if;
  select company into v_company from public.clients where id = m.client_id;

  select count(*) into d from public.qualified_calls q
   where q.client_id = m.client_id and q.counts
     and (q.happened_at at time zone v_zone)::date between m.starts_on and m.ends_on;
  select * into r from public.refunds
   where month_id = m.id and reason in ('missed_month_one','missed_month') for update;

  if d >= m.calls_promised then
    update public.client_months set calls_delivered = d, verdict = 'hit', refund_due = 0 where id = m.id;
    if r.id is not null and r.status = 'owed' then
      update public.refunds set status = 'waived',
             notes = coalesce(notes || ' ', '') || 'Corrected: the month hit. ' || v_why where id = r.id;
    elsif r.id is not null and r.status = 'paid' then
      perform public.month_task(m.client_id, format('Month %s refund was paid but the month was hit', m.month_no),
        format('$%s went back to %s for month %s (%s), and on correction the month delivered %s of %s, so nothing was owed. Nothing has been taken back. Decide whether to ask for it back or let it stand, and tell them either way. %s',
               to_char(coalesce(r.paid_amount, r.amount), 'FM999,999,990'), v_company, m.month_no, coalesce(r.paid_via, 'sent'),
               d, m.calls_promised, v_why));
      perform public.money_tell('refund_paid_not_owed',
        format('%s month %s: a refund of $%s was paid, but the month turns out to have hit.', v_company, m.month_no,
               to_char(coalesce(r.paid_amount, r.amount), 'FM999,999,990')), 'relock:' || m.id);
    end if;
  else
    mult := case when m.month_no = 1 then 2.0 else 1.0 end;
    owed := round(coalesce(public.month_fee(m.id), 0) * mult);
    update public.client_months set calls_delivered = d, verdict = 'missed', refund_due = owed where id = m.id;
    if r.id is null and owed > 0 then
      insert into public.refunds (client_id, month_id, amount, multiplier, reason, status, notes)
      values (m.client_id, m.id, owed, mult, case when m.month_no = 1 then 'missed_month_one' else 'missed_month' end,
              'owed', format('Month %s corrected: %s of %s calls. %s', m.month_no, d, m.calls_promised, v_why))
      returning * into r;
      perform public.refund_net(r.id);
    elsif r.id is not null and r.status in ('owed', 'waived') then
      update public.refunds set amount = owed, status = 'owed',
             notes = coalesce(notes || ' ', '') || format('Corrected to %s of %s. %s', d, m.calls_promised, v_why)
       where id = r.id;
      perform public.refund_net(r.id);
    elsif r.id is not null and r.status = 'paid' and owed <> r.amount then
      -- part of it is out of the door already: the amount owed moves, and any
      -- remainder reads as still owed on every screen (paid_amount < amount)
      update public.refunds set amount = greatest(owed, coalesce(paid_amount, 0)),
             notes = coalesce(notes || ' ', '') || format('Corrected to %s of %s ($%s owed). %s', d, m.calls_promised, owed, v_why)
       where id = r.id;
      if owed < coalesce(r.paid_amount, r.amount) then
        perform public.month_task(m.client_id, format('Month %s refund was overpaid', m.month_no),
          format('$%s went back to %s for month %s, and on correction $%s was owed. Decide whether to ask for the difference back. %s',
                 to_char(coalesce(r.paid_amount, r.amount), 'FM999,999,990'), v_company, m.month_no,
                 to_char(owed, 'FM999,999,990'), v_why));
      end if;
    end if;
  end if;

  update public.tasks set status = 'done', done_at = now()
   where client_id = m.client_id and status not in ('done','cancelled')
     and (title = format('Locked month %s no longer matches its calls', m.month_no)
          or (d < m.calls_promised and title = format('Month %s refund was paid but the month was hit', m.month_no)));
  insert into public.client_events(client_id, area, event, detail)
  values (m.client_id, 'guarantee', 'month_corrected', jsonb_build_object(
    'words', format('Month %s corrected after it closed: %s of %s calls. %s', m.month_no, d, m.calls_promised, v_why),
    'month_id', m.id, 'was_delivered', m.calls_delivered, 'now_delivered', d));
  select * into m from public.client_months where id = p_month;
  return m;
end $$;
revoke execute on function public.relock_month(uuid, text) from public, anon;
grant  execute on function public.relock_month(uuid, text) to authenticated, service_role;

-- ── 13. edits to calls inside a locked month ────────────────────────────────
-- B7: a counted call MOVED out of a locked month (happened_at / booked_for, as
-- meetings.js does on a reschedule) was not seen. Watch the time and the client
-- too, look at BOTH the month it left and the month it landed in, and end the
-- task with where the money actually is (B8: it said "before it is paid" after
-- it had been paid).
create or replace function public.trg_locked_month_touched()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_zone  text := coalesce((select us_zone from public.calendar_settings where id = 1), 'America/New_York');
  m       public.client_months;
  v_old   date;
  v_new   date;
  v_moved boolean;
begin
  v_moved := (coalesce(new.happened_at, new.booked_for) is distinct from coalesce(old.happened_at, old.booked_for))
             or new.client_id is distinct from old.client_id;
  if new.happened is not distinct from old.happened
     and new.matched_icp is not distinct from old.matched_icp
     and coalesce(new.dispute_status, '') = coalesce(old.dispute_status, '')
     and not v_moved
  then return new; end if;

  v_old := (coalesce(old.happened_at, old.booked_for) at time zone v_zone)::date;
  v_new := (coalesce(new.happened_at, new.booked_for) at time zone v_zone)::date;

  for m in
    select * from public.client_months
     where locked_at is not null
       and ((client_id = old.client_id and v_old between starts_on and ends_on)
         or (client_id = new.client_id and v_new between starts_on and ends_on))
  loop
    insert into public.client_events (client_id, area, event, detail)
    values (m.client_id, 'guarantee', 'locked_month_touched', jsonb_build_object(
      'month_id', m.id, 'month_no', m.month_no, 'locked_at', m.locked_at, 'month_verdict', m.verdict,
      'month_says_delivered', m.calls_delivered, 'month_says_promised', m.calls_promised,
      'month_refund_due', m.refund_due,
      'call_id', new.id, 'prospect', new.prospect_name, 'booked_for', new.booked_for,
      'was', jsonb_build_object('happened', old.happened, 'happened_at', old.happened_at, 'booked_for', old.booked_for,
                                'matched_icp', old.matched_icp, 'dispute_status', old.dispute_status, 'counts', old.counts),
      'now', jsonb_build_object('happened', new.happened, 'happened_at', new.happened_at, 'booked_for', new.booked_for,
                                'matched_icp', new.matched_icp, 'dispute_status', new.dispute_status, 'counts', new.counts),
      'by', auth.uid()));
    if new.counts is distinct from old.counts or (v_moved and (coalesce(old.counts,false) or coalesce(new.counts,false))) then
      perform public.month_task(m.client_id,
        format('Locked month %s no longer matches its calls', m.month_no),
        format('Month %s was locked on %s saying %s of %s calls delivered (%s). A call in it (%s, %s) has changed since%s: it %s now. The locked number has NOT moved. %s If the change is right, correct the month from Month end (relock_month).',
               m.month_no, to_char(m.locked_at, 'FMDD Mon YYYY'), m.calls_delivered, m.calls_promised, m.verdict,
               coalesce(new.prospect_name, 'a prospect'), to_char(new.booked_for, 'FMDD Mon YYYY'),
               case when v_moved then ', and was moved from ' || to_char(v_old, 'FMDD Mon') || ' to ' || to_char(v_new, 'FMDD Mon') else '' end,
               case when new.counts then 'counts' else 'does not count' end,
               public.money_refund_words(m.id)));
    end if;
  end loop;
  return new;
end $$;

create or replace function public.trg_locked_month_call_added_or_removed()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_zone  text := coalesce((select us_zone from public.calendar_settings where id = 1), 'America/New_York');
  q       public.qualified_calls;
  m       public.client_months;
  v_day   date;
begin
  if tg_op = 'DELETE' then q := old; else q := new; end if;
  if not coalesce(q.counts, false) then return null; end if;
  -- a client being deleted takes its calls with it (on delete cascade): not an edit
  if not exists (select 1 from public.clients where id = q.client_id) then return null; end if;

  v_day := (coalesce(q.happened_at, q.booked_for) at time zone v_zone)::date;
  select * into m from public.client_months
   where client_id = q.client_id and v_day between starts_on and ends_on
   order by month_no limit 1;
  if m.id is null or m.locked_at is null then return null; end if;

  insert into public.client_events (client_id, area, event, detail)
  values (q.client_id, 'guarantee', 'locked_month_touched', jsonb_build_object(
    'month_id', m.id, 'month_no', m.month_no, 'locked_at', m.locked_at, 'month_verdict', m.verdict,
    'month_says_delivered', m.calls_delivered, 'month_says_promised', m.calls_promised,
    'month_refund_due', m.refund_due, 'call_id', q.id, 'prospect', q.prospect_name, 'booked_for', q.booked_for,
    'change', case when tg_op = 'DELETE' then 'call removed' else 'call added' end, 'by', auth.uid()));

  perform public.month_task(q.client_id,
    format('Locked month %s no longer matches its calls', m.month_no),
    format('Month %s was locked on %s saying %s of %s calls delivered. A call that counts (%s, %s) has been %s since. The locked number has NOT moved. %s If the change is right, correct the month from Month end (relock_month).',
           m.month_no, to_char(m.locked_at, 'FMDD Mon YYYY'), m.calls_delivered, m.calls_promised,
           coalesce(q.prospect_name, 'a prospect'), to_char(q.booked_for, 'FMDD Mon YYYY'),
           case when tg_op = 'DELETE' then 'removed from that month' else 'added to that month' end,
           public.money_refund_words(m.id)));
  return null;
end $$;

-- ── 14. a settled refund closes its task ────────────────────────────────────
-- H4: Today kept saying "Refund owed" after the money had gone.
create or replace function public.trg_refund_settled_closes_task()
returns trigger language plpgsql security definer set search_path = public as $$
declare v_no integer; v_company text;
begin
  if (new.status = 'paid' and coalesce(new.paid_amount, new.amount) >= new.amount) or new.status = 'waived' then
    select cm.month_no into v_no from public.client_months cm where cm.id = new.month_id;
    select company into v_company from public.clients where id = new.client_id;
    update public.tasks set status = 'done', done_at = now()
     where client_id = new.client_id and status not in ('done','cancelled')
       and title = format('Refund owed: %s month %s', v_company, v_no);
  end if;
  return new;
end $$;
drop trigger if exists refunds_settled_close_task on public.refunds;
create trigger refunds_settled_close_task after update of status, paid_amount on public.refunds
  for each row execute function public.trg_refund_settled_closes_task();

-- Inserted already settled (netted in full inside lock_month) and the task is
-- raised AFTER, by month_end_close: so month_task must not raise "Refund owed"
-- for a refund with nothing left. That is handled where the task is read:
-- the trigger below closes such a task the moment it is inserted.
create or replace function public.trg_task_refund_already_settled()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.title like 'Refund owed: %' and new.client_id is not null and exists (
       select 1 from public.refunds r join public.client_months cm on cm.id = r.month_id
        join public.clients c on c.id = r.client_id
        where r.client_id = new.client_id
          and new.title = format('Refund owed: %s month %s', c.company, cm.month_no)
          and ((r.status = 'paid' and coalesce(r.paid_amount, r.amount) >= r.amount) or r.status = 'waived')) then
    new.status := 'done';
    new.done_at := now();
    new.detail := coalesce(new.detail, '') || ' Already settled: the whole refund was taken off what they still owed us.';
  end if;
  return new;
end $$;
drop trigger if exists tasks_refund_already_settled on public.tasks;
create trigger tasks_refund_already_settled before insert on public.tasks
  for each row execute function public.trg_task_refund_already_settled();

-- ── 15. keep the clock running ──────────────────────────────────────────────
-- B3 + decision 2. The month-end engine locks a month and opens nothing, and
-- once it is locked no screen can open the next one. So, for every live client
-- with no notice given whose latest month ends within 7 days: open the next
-- month and raise its invoice as a draft, due the day the month starts (3.1:
-- invoiced in advance), with a task to send it. Inside a 3-month prepaid term
-- (months 2 and 3) there is nothing to bill; from month 4 it is month to month
-- at the normal price (raise_invoice). Notice given = ended_on set: nothing opens.
create or replace function public.months_keep_running()
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_zone  text := coalesce((select us_zone from public.calendar_settings where id = 1), 'America/New_York');
  v_today date := (now() at time zone v_zone)::date;
  r record; nm public.client_months; inv public.invoices; v_opened jsonb := '[]'::jsonb; v_failed jsonb := '[]'::jsonb;
begin
  if auth.uid() is not null and not public.is_admin() then
    raise exception 'Only the owner can open months.' using errcode = '42501';
  end if;
  if not pg_try_advisory_xact_lock(hashtext('aviance.months_keep_running')) then
    return jsonb_build_object('ok', true, 'skipped', 'already running');
  end if;
  for r in
    select c.id as client_id, c.company, last.month_no, last.ends_on
      from public.clients c
      join lateral (select month_no, ends_on from public.client_months
                     where client_id = c.id order by month_no desc limit 1) last on true
     where c.ended_on is null
       and coalesce(c.stage, '') not in ('ended', 'paused', 'lost')
       and c.day1_on is not null
       and c.plan in ('starter', 'growth', 'scale')
       and coalesce(c.monthly_fee, 0) > 0
       and last.ends_on <= v_today + 7
     order by c.id
  loop
    begin
      nm := public.open_next_month(r.client_id);
      if nm.id is null or nm.month_no <> r.month_no + 1 then
        raise exception 'month % did not open', r.month_no + 1;
      end if;
      inv := public.raise_invoice(nm.id, greatest(nm.starts_on - v_today, 0));
      v_opened := v_opened || jsonb_build_array(jsonb_build_object(
        'company', r.company, 'month_no', nm.month_no, 'starts_on', nm.starts_on,
        'invoice', inv.number, 'amount', inv.amount, 'status', inv.status));
      insert into public.client_events(client_id, area, event, detail)
      values (r.client_id, 'guarantee', 'month_opened', jsonb_build_object(
        'words', format('Month %s opened (%s to %s)%s.', nm.month_no,
                        to_char(nm.starts_on, 'FMDD Mon'), to_char(nm.ends_on, 'FMDD Mon YYYY'),
                        case when inv.id is null then ', inside the 3-month term they already paid for'
                             when inv.status = 'paid' then ', invoice ' || inv.number || ' for $0: the free month covers it'
                             else ', invoice ' || inv.number || ' for $' || to_char(inv.amount, 'FM999,999,990') || ' raised as a draft, due '
                                  || to_char(inv.due_on, 'FMDD Mon') end),
        'month_id', nm.id, 'invoice_id', inv.id));
      if inv.id is not null and inv.status = 'draft' and inv.amount > 0 then
        perform public.month_task(r.client_id, format('Send %s their month %s invoice', r.company, nm.month_no),
          format('Invoice %s for $%s is raised as a draft for month %s (%s to %s), due %s, the day the month starts (clause 3.1, in advance). Send it from Invoices.',
                 inv.number, to_char(inv.amount, 'FM999,999,990'), nm.month_no, to_char(nm.starts_on, 'FMDD Mon'),
                 to_char(nm.ends_on, 'FMDD Mon'), to_char(inv.due_on, 'FMDD Mon')), v_today);
      end if;
    exception when others then
      v_failed := v_failed || jsonb_build_array(jsonb_build_object('company', r.company, 'error', sqlerrm));
      perform public.month_task(r.client_id, format('Month %s for %s could not be opened', r.month_no + 1, r.company),
                                'The next month did not open by itself: ' || sqlerrm);
      perform public.money_tell('month_not_opened',
        format('Month %s for %s did not open by itself: %s', r.month_no + 1, r.company, sqlerrm),
        'keep_running:' || r.client_id || ':' || (r.month_no + 1));
    end;
  end loop;
  return jsonb_build_object('ok', true, 'as_of', v_today, 'opened', v_opened, 'failed', v_failed);
end $$;
comment on function public.months_keep_running() is
  'Opens the next month (and raises its invoice as a draft, due the day it starts) for every live client with no notice given whose latest month ends within 7 days. One month per client per run. Safe to run as often as you like.';
revoke execute on function public.months_keep_running() from public, anon;
grant  execute on function public.months_keep_running() to authenticated, service_role;
select cron.schedule('aviance-months-keep-running', '45 * * * *', $c$select public.months_keep_running();$c$);

-- ── 16. a late invoice chases itself — once per invoice per 3 days ──────────
-- DECISION (round 1, kept): it raises a task, it does not email the client.
-- H5: month_task dedups only on OPEN tasks, so a chase marked done came back
-- the next hour. Now: no new chase while one is open, nor within 3 days of the
-- last one. Owner-only when a person runs it (P4).
create or replace function public.invoices_overdue_sweep()
returns jsonb language plpgsql security definer set search_path to 'public' as $fn$
declare r record; n integer := 0; v_today date; v_title text;
begin
  if auth.uid() is not null and not public.is_admin() then
    raise exception 'Only the owner can run the invoice chase.' using errcode = '42501';
  end if;
  v_today := (now() at time zone coalesce((select us_zone from public.calendar_settings where id = 1), 'America/New_York'))::date;
  for r in
    select i.id, i.number, i.client_id, i.amount, i.amount_paid, i.due_on, v_today - i.due_on as days_late
      from public.invoices i
     where i.status in ('sent', 'overdue') and i.due_on is not null and i.due_on < v_today
       and coalesce(i.amount_paid, 0) < i.amount
     order by i.due_on
  loop
    v_title := 'Invoice ' || coalesce(r.number, '') || ' is late';
    if exists (select 1 from public.tasks t where t.client_id = r.client_id and t.title = v_title
                 and (t.status not in ('done','cancelled') or t.created_at > now() - interval '3 days')) then
      continue;
    end if;
    perform public.month_task(r.client_id, v_title,
      'It was due on ' || to_char(r.due_on, 'FMDay FMDD Mon') || ', ' || r.days_late
        || case when r.days_late = 1 then ' day ago. $' else ' days ago. $' end
        || to_char(r.amount - coalesce(r.amount_paid, 0), 'FM999,999,990')
        || ' is still due. Chase it, or record what has arrived.', v_today);
    n := n + 1;
  end loop;
  return jsonb_build_object('chased', n, 'as_of', v_today);
end $fn$;
comment on function public.invoices_overdue_sweep() is
  'Raises a task for an invoice past its due date and not fully paid: never while one is open, and at most once every 3 days per invoice.';
revoke execute on function public.invoices_overdue_sweep() from public, anon;
grant  execute on function public.invoices_overdue_sweep() to authenticated, service_role;
select cron.schedule('aviance-invoice-chase', '20 * * * *', $c$select public.invoices_overdue_sweep();$c$);

-- ── 17. the views ───────────────────────────────────────────────────────────
-- v_month_standing: refund_due is APPENDED (a view column cannot be inserted in
-- the middle — that is what broke the round-1 file); at_risk is what the month
-- was charged; days_left counts in the house US zone, not UTC (P1).
create or replace view public.v_month_standing as
 with today as (select (now() at time zone coalesce((select us_zone from public.calendar_settings where id = 1), 'America/New_York'))::date as d)
 select m.id as month_id, c.id as client_id, c.company, c.plan, m.month_no,
        m.starts_on, m.ends_on, m.calls_promised, m.calls_delivered,
        greatest(m.calls_promised - m.calls_delivered, 0) as calls_short,
        m.ends_on - (select d from today) as days_left,
        m.verdict, m.locked_at,
        case when m.verdict <> 'open' then m.refund_due
             when m.calls_delivered >= m.calls_promised then 0
             when m.month_no = 1 then public.month_fee(m.id) * 2
             else public.month_fee(m.id) end as at_risk,
        m.verdict = 'open' and m.calls_delivered < m.calls_promised
          and (m.ends_on - (select d from today)) <= 10 as warn_now,
        m.refund_due
   from public.client_months m
   join public.clients c on c.id = m.client_id;

-- v_months_to_close: the LIVE engine view, refund_if_locked off month_fee (H1). Same columns.
create or replace view public.v_months_to_close
with (security_invoker = true) as
with cfg as (
  select coalesce((select us_zone from public.calendar_settings where id = 1),
                  'America/New_York') as zone
), today as (
  select (now() at time zone (select zone from cfg))::date as us_today
)
select
  m.id                                   as month_id,
  m.client_id,
  c.company,
  c.plan,
  c.term,
  c.monthly_fee,
  m.month_no,
  m.starts_on,
  m.ends_on,
  m.calls_promised,
  m.calls_delivered,
  /* THE STORED COUNT IS NOT THE DECIDING COUNT.
     client_months.calls_delivered is a cached number: nothing in the database
     recounts it on its own (there is no trigger on qualified_calls), so a
     direct write to a call leaves it stale. lock_month() runs recount_month()
     FIRST and then judges, so the verdict it reaches is based on this count,
     not on the stored one. Every decision below that turns on "did it hit?" —
     and in particular the one that lets an unpaid month lock because it hit —
     must therefore use the same count lock_month will use, or a month with a
     stale 5-of-5 could be waved through as a hit and come back as a $3,000
     refund on money that never arrived. Counted exactly as recount_month
     counts: calls that COUNT whose day, in the house zone, falls in the
     window. */
  (select count(*) from public.qualified_calls q
    where q.client_id = m.client_id
      and q.counts
      and (q.happened_at at time zone (select zone from cfg))::date
          between m.starts_on and m.ends_on)        as delivered_counted,
  greatest(m.calls_promised - m.calls_delivered, 0) as calls_short,
  (select us_today from today) - m.ends_on          as days_over,
  case when m.month_no = 1 then 2.0 else 1.0 end    as multiplier,
  /* what lock_month would raise if it ran now, off the count it would use */
  /* MONEY ROUND: off what THIS month was charged (public.month_fee), the same
     figure lock_month now refunds on: a free month reads $0, a month-4 rollover
     reads the normal price, a fee changed since reads what was billed. */
  case when (select count(*) from public.qualified_calls q
              where q.client_id = m.client_id and q.counts
                and (q.happened_at at time zone (select zone from cfg))::date
                    between m.starts_on and m.ends_on) >= m.calls_promised then 0
       when m.month_no = 1 then public.month_fee(m.id) * 2
       else public.month_fee(m.id) end              as refund_if_locked,
  /* calls inside this month's window that nobody has judged yet */
  /* The same question v_calls_awaiting_verdict asks, by this month's window
     rather than by qualified_calls.month_id (the pointer can be stale; the
     window is what recount_month counts by). A call whose meeting was
     CANCELLED will never be given a verdict, so it is not waiting on one —
     without that clause a cancelled call would hold its month forever. */
  (select count(*) from public.qualified_calls q
    where q.client_id = m.client_id
      and q.verdict_at is null
      and coalesce(q.dispute_status, '') <> 'upheld'
      and coalesce((select mt.status from public.meetings mt where mt.id = q.meeting_id), '') <> 'cancelled'
      and (q.booked_for at time zone (select zone from cfg))::date
          between m.starts_on and m.ends_on)        as awaiting_verdict,
  /* a dispute still being decided can still change the count */
  (select count(*) from public.qualified_calls q
    where q.client_id = m.client_id
      and q.dispute_status = 'raised'
      and (q.booked_for at time zone (select zone from cfg))::date
          between m.starts_on and m.ends_on)        as disputes_open,
  public.month_is_paid(m.id)                        as month_paid,
  (c.ended_on is not null or coalesce(c.stage, '') in ('ended', 'paused')) as client_gone,
  /* the whole decision */
  (    m.starts_on is not null
   and m.ends_on   is not null
   and c.plan in ('starter', 'growth', 'scale')
   and coalesce(c.monthly_fee, 0) > 0
   and c.ended_on is null
   and coalesce(c.stage, '') not in ('ended', 'paused')
   and not exists (select 1 from public.qualified_calls q
                    where q.client_id = m.client_id
                      and (q.verdict_at is null or q.dispute_status = 'raised')
                      and coalesce(q.dispute_status, '') <> 'upheld'
                      and coalesce((select mt.status from public.meetings mt where mt.id = q.meeting_id), '') <> 'cancelled'
                      and (q.booked_for at time zone (select zone from cfg))::date
                          between m.starts_on and m.ends_on)
   and ((select count(*) from public.qualified_calls q
          where q.client_id = m.client_id and q.counts
            and (q.happened_at at time zone (select zone from cfg))::date
                between m.starts_on and m.ends_on) >= m.calls_promised
        or public.month_is_paid(m.id))
  ) as ready,
  case
    when m.starts_on is null or m.ends_on is null
      then 'This month has no start or end date, so there is nothing to count. Set its dates.'
    when c.plan not in ('starter', 'growth', 'scale')
      then 'They are on a plan that is no longer offered, so the fee to refund is not known. Move them to Starter, Growth or Scale.'
    when coalesce(c.monthly_fee, 0) <= 0
      then 'Their monthly fee is not set, so a refund cannot be worked out.'
    when c.ended_on is not null or coalesce(c.stage, '') in ('ended', 'paused')
      then 'This client has stopped, so whether this month is owed back is your decision, not the clock''s. Close it from the Ending screen.'
    when exists (select 1 from public.qualified_calls q
                  where q.client_id = m.client_id and q.verdict_at is null
                    and coalesce(q.dispute_status, '') <> 'upheld'
                    and coalesce((select mt.status from public.meetings mt where mt.id = q.meeting_id), '') <> 'cancelled'
                    and (q.booked_for at time zone (select zone from cfg))::date
                        between m.starts_on and m.ends_on)
      then 'Some calls in this month have not been marked as held or missed yet. Mark them and it closes by itself within the hour.'
    when exists (select 1 from public.qualified_calls q
                  where q.client_id = m.client_id and q.dispute_status = 'raised'
                    and (q.booked_for at time zone (select zone from cfg))::date
                        between m.starts_on and m.ends_on)
      then 'A dispute on a call in this month is still open, and settling it could change the count. Settle it first.'
    /* a HIT is locked whatever the invoice says — locking it raises no money —
       so the unpaid sentence belongs only to a month that came up short */
    when (select count(*) from public.qualified_calls q
           where q.client_id = m.client_id and q.counts
             and (q.happened_at at time zone (select zone from cfg))::date
                 between m.starts_on and m.ends_on) < m.calls_promised
         and not public.month_is_paid(m.id)
      then 'This month was never paid for, so locking it short would raise a refund for money that never arrived. Chase the invoice, or lock it by hand once you have decided.'
    else ''
  end as why_not
from public.client_months m
join public.clients c on c.id = m.client_id, today
where m.locked_at is null
  and m.verdict = 'open'
  and m.ends_on is not null
  and m.ends_on < today.us_today;

;

-- v_money_back: money that arrived in part payments (and refunds netted
-- against invoices) is money in (F10). Same columns as live.
create or replace view public.v_money_back
with (security_invoker = true) as
select
  c.id as client_id,
  c.company,
  c.plan,
  c.term,
  c.monthly_fee,
  c.ended_on,
  coalesce(p.paid_in, 0)        as paid_in,
  coalesce(r.owed, 0)           as refunds_owed,   -- includes the unpaid rest of a part-paid refund
  coalesce(r.paid_out, 0)       as refunds_paid,
  coalesce(r.owed, 0) + coalesce(r.paid_out, 0) as refunds_total,
  coalesce(r.owed, 0) + coalesce(r.paid_out, 0) - coalesce(p.paid_in, 0) as over_by
from public.clients c
left join (
  select client_id,
         sum(case when status = 'paid' then greatest(amount, coalesce(amount_paid, 0))
                  else coalesce(amount_paid, 0) end)::bigint as paid_in
    from public.invoices where status <> 'void' group by client_id
) p on p.client_id = c.id
left join (
  select client_id,
         sum(case when status = 'owed' then amount
                  when status = 'paid' then greatest(amount - coalesce(paid_amount, amount), 0)
                  else 0 end) as owed,
         sum(coalesce(paid_amount, case when status = 'paid' then amount else 0 end)) as paid_out
    from public.refunds group by client_id
) r on r.client_id = c.id;

-- ── 18. one month, held or not (for Ending) ─────────────────────────────────
-- B5: ending a client locked straight through every hold the engine has. The
-- same tests as v_months_to_close, for one month, on any day (the view only
-- lists months that ended before today), without the "client has stopped"
-- test — ending them IS the person deciding.
create or replace function public.month_lock_check(p_month uuid)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  v_zone text := coalesce((select us_zone from public.calendar_settings where id = 1), 'America/New_York');
  m public.client_months; c public.clients; v_await integer; v_disp integer; v_got integer; v_paid boolean;
  v_refund integer; v_why text := '';
begin
  if not public.is_admin() then raise exception 'Only the owner can check a month.'; end if;
  select * into m from public.client_months where id = p_month;
  if not found then raise exception 'That month is not here any more.'; end if;
  select * into c from public.clients where id = m.client_id;
  select count(*) into v_await from public.qualified_calls q
   where q.client_id = m.client_id and q.verdict_at is null and coalesce(q.dispute_status,'') <> 'upheld'
     and coalesce((select mt.status from public.meetings mt where mt.id = q.meeting_id), '') <> 'cancelled'
     and (q.booked_for at time zone v_zone)::date between m.starts_on and m.ends_on;
  select count(*) into v_disp from public.qualified_calls q
   where q.client_id = m.client_id and q.dispute_status = 'raised'
     and (q.booked_for at time zone v_zone)::date between m.starts_on and m.ends_on;
  select count(*) into v_got from public.qualified_calls q
   where q.client_id = m.client_id and q.counts
     and (q.happened_at at time zone v_zone)::date between m.starts_on and m.ends_on;
  v_paid := public.month_is_paid(m.id);
  v_refund := case when v_got >= m.calls_promised then 0
                   else coalesce(public.month_fee(m.id), 0) * case when m.month_no = 1 then 2 else 1 end end;
  if m.locked_at is not null then v_why := '';
  elsif v_await > 0 then
    v_why := format('Month %s has %s call%s nobody has marked as held or missed. Locking now would count %s as not delivered and refund for %s.',
                    m.month_no, v_await, case when v_await = 1 then '' else 's' end,
                    case when v_await = 1 then 'it' else 'them' end, case when v_await = 1 then 'it' else 'them' end);
  elsif v_disp > 0 then
    v_why := format('Month %s has a dispute on a call that is not settled, and settling it could change the count.', m.month_no);
  elsif v_got < m.calls_promised and not v_paid then
    v_why := format('Month %s came up short (%s of %s) and was never paid for, so locking it would raise a $%s refund on money that never arrived. Decide it on Month end first (Lock it anyway).',
                    m.month_no, v_got, m.calls_promised, to_char(v_refund, 'FM999,999,990'));
  end if;
  return jsonb_build_object('month_id', m.id, 'month_no', m.month_no, 'locked', m.locked_at is not null,
    'awaiting_verdict', v_await, 'disputes_open', v_disp, 'delivered_counted', v_got,
    'calls_promised', m.calls_promised, 'month_paid', v_paid, 'refund_if_locked', v_refund,
    'ready', v_why = '' and m.locked_at is null, 'why_not', v_why);
end $$;
revoke execute on function public.month_lock_check(uuid) from public, anon;
grant  execute on function public.month_lock_check(uuid) to authenticated, service_role;

-- ── 19. the journey knows the free month ────────────────────────────────────
-- The LIVE body (20261124) plus one key, free_month: the clause-5.3 deadline
-- (kickoff + 14, not the launch step's planned day, which is payment + 14 and
-- which the owner can move — H6), whether it is owed, whether it was given,
-- and where it went.
create or replace function public.journey_json(p_client uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare c public.clients; v_paid date; v_launch date; v_steps jsonb; v_next text;
        v_zone text := coalesce((select us_zone from public.calendar_settings where id = 1), 'America/New_York');
        v_today date; v_deadline date; v_live date; cr public.client_credits; v_inv public.invoices; v_month integer;
begin
  select * into c from public.clients where id = p_client;
  if not found then return null; end if;
  v_today := (now() at time zone v_zone)::date;
  v_paid := coalesce(
    (select min(paid_at)::date from public.invoices where client_id = p_client and status = 'paid' and is_first),
    (select min(paid_at)::date from public.invoices where client_id = p_client and status = 'paid'));
  select planned_on into v_launch from public.journey_steps where client_id = p_client and step = 'launch';
  select step into v_next from public.journey_steps where client_id = p_client and status <> 'done' order by position limit 1;
  select coalesce(jsonb_agg(jsonb_build_object(
           'step', s.step, 'title', s.title, 'position', s.position, 'planned_on', s.planned_on,
           'status', s.status, 'done_at', s.done_at, 'note', s.note,
           'late', (s.planned_on < current_date and s.status <> 'done')) order by s.position), '[]'::jsonb)
    into v_steps from public.journey_steps s where s.client_id = p_client;

  v_deadline := public.free_month_deadline(p_client);
  v_live := coalesce(c.day1_on,
    (select (done_at at time zone v_zone)::date from public.journey_steps where client_id = p_client and step = 'launch' and status = 'done'));
  select * into cr from public.client_credits where client_id = p_client and reason = 'late_launch';
  if cr.applied_invoice_id is not null then
    select * into v_inv from public.invoices where id = cr.applied_invoice_id;
    select month_no into v_month from public.client_months where id = v_inv.month_id;
  end if;

  return jsonb_build_object(
    'client_id', c.id, 'company', c.company, 'paid_on', v_paid, 'launch_on', v_launch,
    'days_to_launch', case when v_launch is null then null else v_launch - current_date end,
    'steps', v_steps, 'next_step', v_next,
    'free_month', jsonb_build_object(
      'deadline', v_deadline,
      'live_on', v_live,
      'owed', cr.id is null and v_deadline is not null and coalesce(v_live, v_today) > v_deadline,
      'days_past', case when v_deadline is null then null else greatest(coalesce(v_live, v_today) - v_deadline, 0) end,
      'granted_at', cr.granted_at,
      'amount', cr.amount,
      'credit_waiting', c.credit_owed,
      'applied_invoice', v_inv.number,
      'applied_month_no', v_month));
end $$;

-- ── 20. the invoice a client opens asks only for what is still due ──────────
-- doc_get is the LIVE body (20261125 + live edits); after doc_get_core builds an
-- invoice, this adds amount_paid / still_due, names the free-month line, and
-- when part has arrived shows it as a line and makes the total what is LEFT.
-- The lines still add up to the total, which portal-client.js checks.
create or replace function public.doc_get(p_token text)
returns jsonb
language plpgsql
stable security definer
set search_path to 'public'
as $function$
declare v uuid; s public.staff; v_site text; v_doc jsonb; inv public.invoices; v_lines jsonb;
begin
  v := public.doc_id(p_token, 's');
  if v is not null then
    select * into s from public.staff where id = v;
    if found then
      v_site := coalesce(nullif(btrim(public.biz('site')), ''), 'https://aviance.store');
      return jsonb_build_object(
        'kind', 'staff',
        'name', s.name, 'email', s.email,
        'status', case when s.status = 'new' then 'invited' else s.status end,
        'owner', coalesce(nullif(btrim(public.biz('signer_name')), ''),
                                   (select nullif(btrim(o2.name),'') from public.profiles o2 where o2.id = public.aviance_owner())),
        'owner_name', (select nullif(btrim(o.name),'')
                         from public.profiles o where o.id = public.aviance_owner()),
        'owner_email', public.biz('email'),
        'site', v_site,
        'team_url', rtrim(v_site, '/') || '/team');
    end if;
    raise exception 'This link is not valid.';
  end if;
  v_doc := public.doc_get_core(p_token);
  if coalesce(v_doc->>'kind', '') <> 'invoice' then return v_doc; end if;

  select * into inv from public.invoices where id = public.doc_id(p_token, 'i');
  if inv.id is null then return v_doc; end if;

  v_lines := coalesce(v_doc->'lines', '[]'::jsonb);
  if coalesce(inv.credit_applied, 0) > 0 then
    select coalesce(jsonb_agg(case when l->>'label' = 'Adjustment' and (l->>'amount')::numeric = -inv.credit_applied
                                   then l || jsonb_build_object('label', 'Free month — late launch (clause 5.3)')
                                   else l end), '[]'::jsonb)
      into v_lines from jsonb_array_elements(v_lines) l;
  end if;
  if coalesce(inv.amount_paid, 0) > 0 and inv.status not in ('paid', 'void') then
    v_lines := v_lines || jsonb_build_array(jsonb_build_object('label', 'Received so far — thank you', 'amount', -inv.amount_paid));
    v_doc := v_doc || jsonb_build_object('amount', inv.amount - inv.amount_paid, 'invoice_total', inv.amount);
  end if;
  return v_doc || jsonb_build_object(
    'lines', v_lines,
    'amount_paid', coalesce(inv.amount_paid, 0),
    'still_due', case when inv.status in ('paid', 'void') then 0 else greatest(inv.amount - coalesce(inv.amount_paid, 0), 0) end,
    'credit_applied', coalesce(inv.credit_applied, 0));
end $function$;

-- ── proof ───────────────────────────────────────────────────────────────────
select 'amount_paid' as part, count(*) from information_schema.columns
  where table_schema='public' and table_name='invoices' and column_name='amount_paid'
union all select 'credit_owed', count(*) from information_schema.columns
  where table_schema='public' and table_name='clients' and column_name='credit_owed'
union all select 'client_credits', count(*) from information_schema.tables
  where table_schema='public' and table_name='client_credits'
union all select 'refund_due on v_month_standing', count(*) from information_schema.columns
  where table_schema='public' and table_name='v_month_standing' and column_name='refund_due'
union all select 'raise_invoice applies credit', count(*) from pg_proc p join pg_namespace n on n.oid=p.pronamespace
  where n.nspname='public' and p.proname='raise_invoice' and pg_get_functiondef(p.oid) like '%credit_applied%'
union all select 'cron: keep running + chase', count(*) from cron.job
  where jobname in ('aviance-months-keep-running','aviance-invoice-chase');
