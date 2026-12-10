-- Sender engine extras: the once-a-day guard, the atomic "what happened to this slot"
-- functions the sender-tick edge function calls, and the timer that calls it.
-- (Tables and owner functions: migrations sender_tables / sender_functions, see docs/SENDER-SPEC.md.)

-- Only one tick can plan a given day: the second insert of the same day fails.
create unique index if not exists sender_day_planned_once on public.sender_events (detail) where kind = 'day_planned';

-- A claimed slot was sent.
create or replace function public.sender_mark_sent(p_slot uuid, p_to text, p_subject text, p_smtp_id text, p_message uuid)
returns void language plpgsql security definer set search_path to 'public' as $$
declare s record;
begin
  select id, inbox_id, kind, lead_id into s from public.sender_slots where id = p_slot and status = 'claimed' for update;
  if not found then return; end if;
  update public.sender_slots set status = 'sent', to_email = left(p_to,200), subject = left(p_subject,200), done_at = now(), error = null where id = p_slot;
  if s.kind = 'cold' then
    update public.sender_leads set status = 'sent', sent_at = now(), message_id = p_message, smtp_message_id = left(p_smtp_id,300)
      where id = s.lead_id and status = 'sending';
    update public.sender_inboxes set sent_total = sent_total + 1, last_send_at = now(), consecutive_errors = 0, last_error = null where id = s.inbox_id;
    if p_message is not null then update public.sender_messages set sent_total = sent_total + 1 where id = p_message; end if;
  else
    update public.sender_inboxes set warm_sent_total = warm_sent_total + 1, last_send_at = now(), consecutive_errors = 0, last_error = null where id = s.inbox_id;
  end if;
end $$;

-- A claimed slot was not sent. p_verdict:
--   'recipient'  the address does not exist: the lead bounced, the inbox is fine
--   'temporary'  try the lead again later; one more error against the inbox
--   'auth' | 'limit'  the inbox has a problem (the engine sets its state); the lead goes back
--   'lead_back'  nothing wrong with anyone (rehearsal, or another message can render it)
--   'lead_skip'  this lead cannot be emailed (no message can be written for it)
create or replace function public.sender_mark_unsent(p_slot uuid, p_verdict text, p_error text)
returns void language plpgsql security definer set search_path to 'public' as $$
declare s record; v_err text := left(coalesce(p_error,''), 480);
begin
  select id, inbox_id, kind, lead_id into s from public.sender_slots where id = p_slot and status = 'claimed' for update;
  if not found then return; end if;
  update public.sender_slots set status = case when p_verdict in ('lead_back','lead_skip') then 'skipped' else 'failed' end,
    error = v_err, done_at = now() where id = p_slot;
  if s.lead_id is not null then
    if p_verdict = 'recipient' then
      update public.sender_leads set status = 'bounced', bounced_at = now() where id = s.lead_id and status = 'sending';
      update public.sender_inboxes set bounce_total = bounce_total + 1 where id = s.inbox_id;
    elsif p_verdict = 'lead_skip' then
      update public.sender_leads set status = 'skipped', skip_reason = left(v_err,200), inbox_id = null, sent_at = null where id = s.lead_id and status = 'sending';
    else
      update public.sender_leads set status = 'new', inbox_id = null, sent_at = null where id = s.lead_id and status = 'sending';
    end if;
  end if;
  if p_verdict = 'temporary' then
    update public.sender_inboxes set consecutive_errors = consecutive_errors + 1, last_error = v_err where id = s.inbox_id;
  elsif p_verdict in ('auth','limit') then
    update public.sender_inboxes set last_error = v_err where id = s.inbox_id;
  end if;
end $$;

-- Something arrived in an inbox about a lead: a reply, an opt-out, or a bounce notice.
-- Returns true when it matched a lead we emailed.
create or replace function public.sender_mark_inbound(p_inbox uuid, p_email text, p_kind text)
returns boolean language plpgsql security definer set search_path to 'public' as $$
declare v_email text := lower(btrim(coalesce(p_email,''))); l record;
begin
  select id, status, message_id, inbox_id into l from public.sender_leads where email = v_email for update;
  if not found or l.status not in ('sent','replied','unsubscribed','bounced') then return false; end if;
  if p_kind = 'bounce' then
    if l.status = 'sent' then
      update public.sender_leads set status = 'bounced', bounced_at = now() where id = l.id;
      update public.sender_inboxes set bounce_total = bounce_total + 1 where id = coalesce(l.inbox_id, p_inbox);
    end if;
    return true;
  end if;
  if l.status = 'sent' then
    update public.sender_inboxes set reply_total = reply_total + 1 where id = coalesce(l.inbox_id, p_inbox);
    if l.message_id is not null then update public.sender_messages set reply_total = reply_total + 1 where id = l.message_id; end if;
  end if;
  if p_kind = 'optout' then
    update public.sender_leads set status = 'unsubscribed', replied_at = coalesce(replied_at, now()) where id = l.id;
    insert into public.sender_suppressions (email, reason) values (v_email, 'asked to stop') on conflict (email) do nothing;
  elsif l.status = 'sent' then
    update public.sender_leads set status = 'replied', replied_at = now() where id = l.id;
  end if;
  return true;
end $$;

revoke all on function public.sender_mark_sent(uuid,text,text,text,uuid), public.sender_mark_unsent(uuid,text,text),
  public.sender_mark_inbound(uuid,text,text) from public, anon, authenticated;
grant execute on function public.sender_mark_sent(uuid,text,text,text,uuid), public.sender_mark_unsent(uuid,text,text),
  public.sender_mark_inbound(uuid,text,text) to service_role;

-- The timer. Every two minutes; the function itself does nothing while the Sender is off.
select cron.schedule('aviance-sender-tick', '*/2 * * * *', $cron$
  select net.http_post(
    url     := 'https://zjbxnkpktbghhudjbxhk.supabase.co/functions/v1/sender-tick',
    headers := jsonb_build_object('Content-Type', 'application/json',
                                  'x-aviance-secret', public.aviance_webhook_secret()),
    body    := '{}'::jsonb,
    timeout_milliseconds := 55000)
  where public.aviance_webhook_secret() is not null
    and exists (select 1 from public.sender_settings where id = 1 and enabled);
$cron$);
