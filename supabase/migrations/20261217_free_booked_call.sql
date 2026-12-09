-- The website's "first booked sales call is free" offer (aviance.online/book?offer=free).
-- A free-call booking is saved with plan = 'free' so the Calendar can colour it
-- (meetings.js MT_PLANS.free) and the owner alert names it. Not a paid plan:
-- it is never offered in close_won, plan_prices or the hand-added meeting picker.
-- Applied to the live database on 2026-12-10.

alter table public.discovery_bookings drop constraint discovery_bookings_plan_check;
alter table public.discovery_bookings add constraint discovery_bookings_plan_check
  check (plan is null or plan = any (array['pilot','starter','growth','scale','free']));

create or replace function public.trg_owner_alert_booking()
 returns trigger language plpgsql security definer set search_path to 'public'
as $function$
declare v_who text; v_soon boolean; v_free boolean;
begin
  v_who := coalesce(nullif(btrim(new.name), ''), 'Someone')
        || coalesce(', ' || nullif(btrim(new.role), ''), '')
        || ' at ' || coalesce(nullif(btrim(new.company), ''), 'a company not given');
  v_free := (to_jsonb(new) ->> 'plan') = 'free';
  if tg_op = 'INSERT' and (to_jsonb(new) ->> 'replaces') is not null then
    return null;
  elsif tg_op = 'INSERT' then
    v_soon := new.call_at is not null and new.call_at > now() and new.call_at < now() + interval '12 hours';
    perform public.notify_owner(
      case when v_soon then 'booking_soon' else 'booking_done' end,
      case when v_free then 'FREE booked call request: ' else 'Discovery call booked: ' end
        || v_who || '. ' || public.owner_alert_when(new.call_at)
        || case when v_soon then ' (' || public.owner_alert_in(new.call_at) || ')' else '' end
        || case when v_free then '' else coalesce('. Plan: ' || nullif(btrim(new.plan), ''), '') end || '.',
      '#inquiry/' || new.id, 'booked:' || new.id);
  elsif new.status is distinct from old.status
        and (new.status = 'no_show' or (new.status = 'lost' and new.lost_reason = 'no_show')) then
    perform public.notify_owner('discovery_no_show',
      'No-show: ' || v_who || ' missed their discovery call (' || public.owner_alert_when(new.call_at) || ').',
      '#inquiry/' || new.id, 'dnoshow:' || new.id);
  end if;
  return null;
exception when others then
  raise warning 'owner alert (%) skipped: %', tg_name, sqlerrm;
  return null;
end $function$;
