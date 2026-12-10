-- Sender: tell the owner the moment a lead replies (through the hub's existing owner alerts).
create or replace function public.trg_sender_reply_alert()
returns trigger language plpgsql security definer set search_path to 'public' as $$
declare v_inbox text;
begin
  if new.status = 'replied' and old.status is distinct from 'replied' then
    select email into v_inbox from public.sender_inboxes where id = new.inbox_id;
    perform public.notify_owner('sender_reply',
      new.email || coalesce(' (' || nullif(btrim(new.company), '') || ')', '') || ' replied to your outreach. Read it in ' || coalesce(v_inbox, 'the inbox that sent it') || '.',
      '#sender', 'sender_reply:' || new.id);
  end if;
  return null;
exception when others then
  return null;  -- an alert must never block the Sender
end $$;

drop trigger if exists sender_reply_alert on public.sender_leads;
create trigger sender_reply_alert after update of status on public.sender_leads
  for each row execute function public.trg_sender_reply_alert();
