-- 20261211_followups.sql — after a cold call: three follow-up emails, one personal page, and an
-- honest answer to "is this person interested?".
--
-- What it does
--   followup_start()       the owner, from the hub, after a call: queues THREE emails into
--                          mail_outbox (day 0 within the hour, day 3, day 7, in business hours in
--                          the prospect's zone, else US Eastern). Each carries ONE plain link to
--                          https://aviance.store/p#<token>, a token this database mints.
--   followup_page()        anon: the personal page asks for its words with the token. It records
--                          the moment the page was opened (a timestamp, nothing else) so the next
--                          call can prove the reader stayed.
--   followup_seen()        anon: the page reports real engagement (>= 8s visible, or a real scroll
--                          or click). Counted only if the page was opened long enough ago, never
--                          within 20 seconds of an email's sent_at, at most once per 30 minutes.
--   followup_unsubscribe() anon: the "stop" link. Ends the sequence and is respected for good.
--   followup_stop()        the owner: "They replied", "They said no thanks", or "Stop".
--   a trigger on discovery_bookings stops the sequence the moment that email books a call.
--   notify_owner('followup_read', ...) the first time each person reads the page (deduped per
--   person) and notify_owner('followup_booked', ...) when they book.
--
-- Why no pixel and no redirect: decision 4 in BUILD.md and the research in
-- 02-winback-and-tracking-research.md (B1-B4). An "open" is mostly Apple/Google/scanner noise and
-- a tracked link costs inbox placement; a page that records only human dwell is the honest signal.
--
-- Replies: inbound email is NOT stored anywhere in this database (checked live 2026-11-30:
-- mail_outbox.gmail_message_id holds the Google Calendar event id that mail-tick gets back from the
-- Apps Script for booking confirmations, not a Gmail thread, and no table holds inbound mail). So
-- "Replied" is the owner's button. If inbound capture is ever built, it should call
-- followup_stop_by_email(email, 'replied') — that function is here, ready, and owner/service only.
--
-- The kind on mail_outbox is 'other': mail_outbox_kind_check allows a fixed list and widening it
-- here would collide with any other migration that widens it. Which rows are follow-ups is kept in
-- followup_mails (followup_id, step, mail_id), not in the kind.
--
-- Idempotent: create ... if not exists, create or replace, drop policy/trigger if exists. Nothing
-- is deleted. Runs cleanly twice in a row.

create extension if not exists pgcrypto with schema extensions;

-- ===================================================================== 1. tables

create table if not exists public.followups (
  id              uuid primary key default gen_random_uuid(),
  created_at      timestamptz not null default now(),
  created_by      uuid default auth.uid(),
  name            text not null,
  email           text not null,
  company         text,
  call_note       text,                         -- "You mentioned ..." — the prospect sees this line
  template        text not null default 'interested',
  timezone        text,                         -- null = not known, sent on US Eastern
  -- the whole secret of the personal page; 48 hex characters, minted here and nowhere else
  token           text not null unique default encode(extensions.gen_random_bytes(24), 'hex'),
  stopped_at      timestamptz,
  stop_reason     text,
  replied_at      timestamptz,
  booked_at       timestamptz,
  booking_id      uuid,
  unsubscribed_at timestamptz,
  page_opened_at  timestamptz,                  -- last time the page asked for its words; proves dwell
  reads           integer not null default 0,
  first_read_at   timestamptz,
  last_read_at    timestamptz,
  read_alerted_at timestamptz,
  booked_alerted_at timestamptz
);
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'followups_template_check') then
    alter table public.followups add constraint followups_template_check
      check (template in ('interested','later','doubtful'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'followups_stop_reason_check') then
    alter table public.followups add constraint followups_stop_reason_check
      check (stop_reason is null or stop_reason in ('replied','booked','owner','unsubscribed'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'followups_token_check') then
    alter table public.followups add constraint followups_token_check check (token ~ '^[0-9a-f]{48}$');
  end if;
end $$;
create index if not exists followups_email_idx on public.followups (lower(email));
create index if not exists followups_created_idx on public.followups (created_at desc);

comment on table public.followups is
  'One person the owner cold-called and is following up by email (three mails, one personal page). Read only by the owner; written only through the followup_* functions.';

create table if not exists public.followup_mails (
  followup_id uuid not null references public.followups(id) on delete cascade,
  step        integer not null check (step between 1 and 3),
  mail_id     uuid references public.mail_outbox(id) on delete set null,
  send_after  timestamptz not null,
  primary key (followup_id, step)
);
create index if not exists followup_mails_mail_idx on public.followup_mails (mail_id);

-- One row per counted read. Only a time and how it was shown to be human: nothing about the reader.
create table if not exists public.followup_reads (
  id          bigserial primary key,
  followup_id uuid not null references public.followups(id) on delete cascade,
  at          timestamptz not null default now(),
  how         text not null check (how in ('dwell','scroll','click'))
);
create index if not exists followup_reads_fu_idx on public.followup_reads (followup_id, at desc);

alter table public.followups      enable row level security;
alter table public.followup_mails enable row level security;
alter table public.followup_reads enable row level security;
drop policy if exists followups_owner_read on public.followups;
create policy followups_owner_read on public.followups for select to authenticated using (public.is_admin());
drop policy if exists followup_mails_owner_read on public.followup_mails;
create policy followup_mails_owner_read on public.followup_mails for select to authenticated using (public.is_admin());
drop policy if exists followup_reads_owner_read on public.followup_reads;
create policy followup_reads_owner_read on public.followup_reads for select to authenticated using (public.is_admin());
-- no insert/update/delete policies: every write goes through the definer functions below
revoke all on public.followups, public.followup_mails, public.followup_reads from anon;

-- ===================================================================== 2. small helpers

-- One line of text a person typed: no line breaks (they would break a subject header), trimmed, capped.
create or replace function public.fu_line(p text, p_max integer default 200)
returns text language sql immutable as $fn$
  select nullif(left(btrim(regexp_replace(coalesce(p,''), '[[:cntrl:]]+', ' ', 'g')), p_max), '')
$fn$;

-- The five-character HTML escape, the same set as coreEsc() in the browser.
create or replace function public.fu_esc(p text)
returns text language sql immutable as $fn$
  select replace(replace(replace(replace(replace(coalesce(p,''),
    '&','&amp;'), '<','&lt;'), '>','&gt;'), '"','&quot;'), '''','&#39;')
$fn$;

-- A zone the database knows, else US Eastern. A typo must never stop an email being scheduled.
create or replace function public.fu_zone(p text)
returns text language sql stable as $fn$
  select coalesce((select name from pg_timezone_names where name = nullif(btrim(coalesce(p,'')),'') limit 1),
                  'America/New_York')
$fn$;

-- The first moment at or after p_from that is a weekday between 09:00 and 16:30 in the zone.
-- Outside those hours it is the next weekday at 09:30 local: a cold follow-up that lands at 3am
-- is read on a phone in bed, skimmed and deleted.
create or replace function public.fu_business(p_from timestamptz, p_zone text)
returns timestamptz language plpgsql stable as $fn$
declare
  z   text := public.fu_zone(p_zone);
  loc timestamp := p_from at time zone z;
  d   date := loc::date;
begin
  if extract(isodow from loc) <= 5 and loc::time >= time '09:00' and loc::time < time '16:30' then
    return p_from;
  end if;
  if not (extract(isodow from loc) <= 5 and loc::time < time '09:00') then
    d := d + 1;                                   -- after hours, or a weekend: the next day
  end if;
  while extract(isodow from d) > 5 loop d := d + 1; end loop;
  return (d + time '09:30') at time zone z;
end $fn$;

-- A later step: that many local days after the first send, at a set morning time, weekend -> Monday.
create or replace function public.fu_later(p_first timestamptz, p_days integer, p_at time, p_zone text)
returns timestamptz language plpgsql stable as $fn$
declare
  z text := public.fu_zone(p_zone);
  d date := (p_first at time zone z)::date + p_days;
begin
  while extract(isodow from d) > 5 loop d := d + 1; end loop;
  return (d + p_at) at time zone z;
end $fn$;

create or replace function public.fu_url(p_token text, p_stop boolean default false)
returns text language sql immutable as $fn$
  select 'https://aviance.store/p#' || coalesce(p_token,'') || case when p_stop then '?stop' else '' end
$fn$;

-- Tell the owner. notify_owner() belongs to the owner-alerts migration (it runs first in the
-- combined file); this looks it up at run time so a missing or failing alert can never undo a
-- booking, a read or a stop.
create or replace function public.fu_notify(p_kind text, p_text text, p_dedupe text)
returns void language plpgsql security definer set search_path = public as $fn$
begin
  if to_regprocedure('public.notify_owner(text,text,text,text,boolean)') is not null then
    execute 'select public.notify_owner($1,$2,$3,$4,true)' using p_kind, p_text, '#prospects', p_dedupe;
  end if;
exception when others then
  null;
end $fn$;
revoke execute on function public.fu_notify(text,text,text) from public, anon, authenticated;

-- ===================================================================== 3. the words

-- One email of one template, as plain text. Written in the owner's voice: short, specific, one ask.
-- Never "today": outside their business hours the first one goes the next morning.
-- The link appears once as itself; the stop link once in the footer. Nothing else is a link.
create or replace function public.fu_copy(p_template text, p_step integer, p_name text, p_company text,
                                         p_note text, p_token text)
returns jsonb language plpgsql stable as $fn$
declare
  v_first text := coalesce(split_part(public.fu_line(p_name, 80), ' ', 1), 'there');
  v_co    text := coalesce(public.fu_line(p_company, 80), 'your team');
  v_note  text := regexp_replace(coalesce(public.fu_line(p_note, 200), ''), '[\s.!?]+$', '');
  v_said  text := case when v_note = '' then '' else 'You mentioned ' || v_note || '.' end;
  s text; b text;
  foot text := E'\n\n--\nNot for you? Reply "no thanks" and I''ll stop. Or stop these emails in one click: [[STOP]]';
begin
  if v_first = '' then v_first := 'there'; end if;
  if p_template = 'later' then
    if p_step = 1 then
      s := 'Good to speak, [[FIRST]]';
      b := $t$Hi [[FIRST]],

Thanks for your time on the call. I heard you: the timing isn't right yet. [[SAID]]

So no pitch. I put the whole offer on one page, so it's there when you need it:
[[URL]]

The short version: we put 5, 10 or 15 qualified sales calls a month on your calendar, live 14 days after kickoff. If we miss the number in month one, you get double that month's fee back.

Limethsith
Aviance$t$;
    elsif p_step = 2 then
      s := 'A thought for [[CO]]';
      b := $t$Hi [[FIRST]],

A quick thought, then I'll leave you be. It takes 14 days from kickoff to campaigns live, so the teams that start a little before they need pipeline are the ones with calls landing when they do.

If it helps, the smallest thing we sell is one month of Starter: 5 guaranteed calls for $1,500. Miss them and month one pays you $3,000 back.

Your page is still here:
[[URL]]

Limethsith$t$;
    else
      s := 'When should I check back?';
      b := $t$Hi [[FIRST]],

Last one from me. If there's a better month to talk, reply with it and I'll come back then, with nothing in between.

Your page stays up in the meantime:
[[URL]]

Limethsith$t$;
    end if;
  elsif p_template = 'doubtful' then
    if p_step = 1 then
      s := 'Calls on your calendar, or your money back';
      b := $t$Hi [[FIRST]],

Thanks for being straight with me on the call. [[SAID]]

That's why we don't sell emails sent or "pipeline influenced". We sell one number: qualified sales calls that actually happen, agreed in writing before anything sends.

Miss the number in month one and you get double that month's fee back. After that, a missed month is refunded in full.

What that would look like for [[CO]]:
[[URL]]

Limethsith
Aviance$t$;
    elsif p_step = 2 then
      s := 'What counts as a call';
      b := $t$Hi [[FIRST]],

To be exact about it: a call counts only if it's a decision-maker at a company on the list you signed off, who booked a time and showed up. No-shows don't count toward your number.

So the risk sits with us, not with you. It's all on your page:
[[URL]]

Limethsith$t$;
    else
      s := 'Closing the loop';
      b := $t$Hi [[FIRST]],

I'll stop here. If you ever want to test it, the shortest thing we sell is one month of Starter: 5 guaranteed calls for $1,500, and $3,000 back if we miss.

Your page:
[[URL]]

Thanks again for the call.

Limethsith$t$;
    end if;
  else  -- interested
    if p_step = 1 then
      s := 'The page I mentioned, [[FIRST]]';
      b := $t$Hi [[FIRST]],

Thanks for taking my call. [[SAID]]

Here's what we'd do for [[CO]]: we build and run the whole cold email engine (domains, inboxes, lists, copy, replies) and put qualified sales calls on your calendar. You pick 5, 10 or 15 a month.

If we miss the number in month one, we pay you back double that month's fee.

I put it on one page for you:
[[URL]]

Worth 30 minutes this week to see if it fits?

Limethsith
Aviance$t$;
    elsif p_step = 2 then
      s := 'The guarantee, in one line';
      b := $t$Hi [[FIRST]],

The question I get most after a call: what's the catch with the guarantee?

There isn't a hidden one. A qualified call is a decision-maker at a company on the list you sign off, who booked and showed up. Miss your number in month one and you get double that month's fee back, as money in your account, not a credit.

Everything for [[CO]] is on your page:
[[URL]]

Limethsith$t$;
    else
      s := 'Shall I close the file?';
      b := $t$Hi [[FIRST]],

I don't want to fill your inbox, so this is my last email.

If guaranteed sales calls for [[CO]] make sense later, your page stays up, and the "Book a time" button on it goes straight to my calendar:
[[URL]]

If now's not right, no reply needed. Thanks for the call.

Limethsith$t$;
    end if;
  end if;
  b := b || foot;
  b := replace(b, '[[SAID]]', v_said);
  b := regexp_replace(b, ' +\n', E'\n', 'g');          -- a blank [[SAID]] leaves no trailing space
  s := replace(replace(s, '[[FIRST]]', v_first), '[[CO]]', v_co);
  b := replace(replace(b, '[[FIRST]]', v_first), '[[CO]]', v_co);
  b := replace(b, '[[STOP]]', public.fu_url(p_token, true));
  b := replace(b, '[[URL]]', public.fu_url(p_token, false));
  return jsonb_build_object('subject', s, 'body_text', b);
end $fn$;

-- The HTML twin: the house frame of 20261206_email_design.sql (600px table, Ink header rule, mono
-- label, Ink footer), as a letter. NO image (a remote image is a pixel whether we mean it or not),
-- and the only links are the page and the stop link, each showing its own address. Everything
-- from the body text is escaped first, so a name or a call note can never become markup.
create or replace function public.fu_html(p_text text)
returns text language plpgsql immutable as $fn$
declare
  mono text := $s$font-family:'JetBrains Mono','Courier New',Courier,monospace;$s$;
  t text := public.fu_esc(p_text);
  paras text[]; p text; body text := ''; i integer := 0;
begin
  t := regexp_replace(t, '(https://aviance\.store/p#[0-9a-f]{48}(\?stop)?)',
         '<a href="\1" style="color:#C42408;text-decoration:underline;word-break:break-all">\1</a>', 'g');
  paras := regexp_split_to_array(t, E'\n\n');
  foreach p in array paras loop
    i := i + 1;
    if p like '--%' then
      body := body || '<tr><td class="pad" style="padding:6px 40px 30px;font-size:13px;line-height:1.55;color:#63636A;border-top:1px solid #DCDCE0">'
           || replace(regexp_replace(p, '^--\n?', ''), E'\n', '<br>') || '</td></tr>';
    else
      body := body || '<tr><td class="pad" style="padding:0 40px 16px;font-size:16px;line-height:1.6;color:#0A0A0C">'
           || replace(p, E'\n', '<br>') || '</td></tr>';
    end if;
  end loop;
  return '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Aviance</title>'
    || '<style>@media (max-width:480px){.pad{padding-left:22px!important;padding-right:22px!important}}</style></head>'
    || '<body style="margin:0;padding:0;background:#F6F7F9"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F6F7F9"><tr><td align="center" style="padding:22px 0 26px">'
    || '<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:100%;max-width:600px;background:#FFFFFF;font-family:''Inter Tight'',Arial,Helvetica,sans-serif;color:#0A0A0C">'
    || '<tr><td class="pad" style="padding:16px 40px;border-bottom:2px solid #0A0A0C"><span style="font-size:20px;font-weight:800;letter-spacing:-0.02em">Aviance</span></td></tr>'
    || '<tr><td style="padding:28px 0 0;font-size:0;line-height:0">&nbsp;</td></tr>'
    || body
    || '<tr><td class="pad" bgcolor="#0A0A0C" style="background:#0A0A0C;padding:18px 40px;' || mono || 'font-size:11px;letter-spacing:0.16em;color:#DCDCE0">LIMETHSITH &middot; AVIANCE &middot; GUARANTEED BOOKED SALES CALLS</td></tr>'
    || '</table></td></tr></table></body></html>';
end $fn$;

-- ===================================================================== 4. the owner's side

-- When each of the three would go, if started at p_now. Exposed so the hub can show it before
-- anything is queued.
create or replace function public.fu_schedule(p_now timestamptz, p_zone text)
returns timestamptz[] language plpgsql stable as $fn$
declare
  s1 timestamptz := public.fu_business(p_now + interval '10 minutes', p_zone);
  s2 timestamptz := public.fu_later(s1, 3, time '10:05', p_zone);
  s3 timestamptz := public.fu_later(s1, 7, time '09:50', p_zone);
begin
  if s2 <= s1 then s2 := s1 + interval '3 days'; end if;
  if s3 <= s2 then s3 := s2 + interval '4 days'; end if;
  return array[s1, s2, s3];
end $fn$;

-- What the three emails will say and when they go. Writes nothing.
create or replace function public.followup_preview(p_name text, p_company text, p_note text,
                                                   p_template text, p_zone text)
returns jsonb language plpgsql stable security definer set search_path = public as $fn$
declare
  t text := coalesce(nullif(p_template,''), 'interested');
  at timestamptz[] := public.fu_schedule(now(), p_zone);
  out jsonb := '[]'::jsonb; c jsonb; i integer;
begin
  if not public.is_admin() then raise exception 'Only the owner can do that.' using errcode = '42501'; end if;
  if t not in ('interested','later','doubtful') then raise exception 'Pick one of the three follow-ups.'; end if;
  for i in 1..3 loop
    c := public.fu_copy(t, i, p_name, p_company, p_note, repeat('0', 48));
    out := out || jsonb_build_array(c || jsonb_build_object('step', i, 'send_after', at[i]));
  end loop;
  return jsonb_build_object('zone', public.fu_zone(p_zone), 'mails', out);
end $fn$;

create or replace function public.followup_start(p_name text, p_email text, p_company text, p_note text,
                                                 p_template text, p_zone text default null)
returns jsonb language plpgsql volatile security definer set search_path = public as $fn$
declare
  v_name  text := public.fu_line(p_name, 120);
  v_email text := lower(public.fu_line(p_email, 200));
  v_co    text := public.fu_line(p_company, 120);
  v_note  text := public.fu_line(p_note, 200);
  v_t     text := coalesce(nullif(p_template,''), 'interested');
  v_zone  text := case when public.fu_zone(p_zone) = btrim(coalesce(p_zone,'')) then btrim(p_zone) else null end;
  f public.followups; at timestamptz[]; c jsonb; mid uuid; i integer; v_when timestamptz;
begin
  if not public.is_admin() then raise exception 'Only the owner can start a follow-up.' using errcode = '42501'; end if;
  if v_name is null then raise exception 'Type their name.'; end if;
  if v_email is null or v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then raise exception 'That email address does not look right.'; end if;
  if v_t not in ('interested','later','doubtful') then raise exception 'Pick one of the three follow-ups.'; end if;
  -- they asked us to stop, once: that is for good
  select min(unsubscribed_at) into v_when from public.followups where lower(email) = v_email and unsubscribed_at is not null;
  if v_when is not null then
    raise exception 'They asked us to stop emailing on %. Nothing was sent.', to_char(v_when at time zone 'UTC', 'DD Mon YYYY');
  end if;
  if exists (select 1 from public.followups x join public.followup_mails m on m.followup_id = x.id
             join public.mail_outbox o on o.id = m.mail_id
             where lower(x.email) = v_email and x.stopped_at is null and o.status in ('pending','sending')) then
    raise exception 'A follow-up to % is already running. Stop it first if you want to start again.', v_email;
  end if;
  select min(call_at) into v_when from public.discovery_bookings
   where lower(email) = v_email and call_at > now() and coalesce(status,'booked') not in ('lost','cancelled');
  if v_when is not null then
    raise exception 'They already have a call booked, so no follow-up was queued.';
  end if;

  insert into public.followups(name, email, company, call_note, template, timezone)
  values (v_name, v_email, v_co, v_note, v_t, v_zone) returning * into f;

  at := public.fu_schedule(now(), v_zone);
  for i in 1..3 loop
    c := public.fu_copy(v_t, i, f.name, f.company, f.call_note, f.token);
    insert into public.mail_outbox(to_email, to_name, subject, body_text, body_html, kind, send_after)
    values (f.email, f.name, c->>'subject', c->>'body_text', public.fu_html(c->>'body_text'), 'other', at[i])
    returning id into mid;
    insert into public.followup_mails(followup_id, step, mail_id, send_after) values (f.id, i, mid, at[i]);
  end loop;
  return jsonb_build_object('id', f.id, 'send_after', to_jsonb(at), 'zone', public.fu_zone(v_zone));
end $fn$;

-- The one way a sequence ends. Cancels every email not yet picked up, in the same transaction, so
-- nothing queued can go after this returns. (One already claimed by mail-tick — status 'sending' —
-- is mid-send and cannot be called back.)
create or replace function public.fu_end(p_id uuid, p_reason text)
returns void language plpgsql security definer set search_path = public as $fn$
begin
  update public.followups set
    stopped_at      = coalesce(stopped_at, now()),
    stop_reason     = coalesce(stop_reason, p_reason),
    replied_at      = case when p_reason = 'replied' then coalesce(replied_at, now()) else replied_at end,
    unsubscribed_at = case when p_reason = 'unsubscribed' then coalesce(unsubscribed_at, now()) else unsubscribed_at end
  where id = p_id;
  update public.mail_outbox o set status = 'cancelled', last_error = 'Follow-up stopped: ' || p_reason
    from public.followup_mails m
   where m.followup_id = p_id and o.id = m.mail_id and o.status in ('pending','failed');
end $fn$;
revoke execute on function public.fu_end(uuid,text) from public, anon, authenticated;

-- The owner's buttons: 'replied' (they wrote back), 'unsubscribed' (they said no thanks), 'owner'.
create or replace function public.followup_stop(p_id uuid, p_reason text default 'owner')
returns jsonb language plpgsql volatile security definer set search_path = public as $fn$
declare r text := coalesce(nullif(p_reason,''), 'owner');
begin
  if not public.is_admin() then raise exception 'Only the owner can stop a follow-up.' using errcode = '42501'; end if;
  if r not in ('replied','unsubscribed','owner') then raise exception 'That is not a reason this knows.'; end if;
  if not exists (select 1 from public.followups where id = p_id) then raise exception 'That follow-up is not there any more.'; end if;
  perform public.fu_end(p_id, r);
  -- "Replied" after an earlier plain stop still records the reply: it is the strongest signal there is
  if r = 'replied' then update public.followups set replied_at = coalesce(replied_at, now()) where id = p_id; end if;
  if r = 'unsubscribed' then update public.followups set unsubscribed_at = coalesce(unsubscribed_at, now()) where id = p_id; end if;
  return jsonb_build_object('id', p_id, 'stopped', true, 'reason', r);
end $fn$;

-- For a future inbound-mail capture (none exists today): stop every running follow-up to an address.
create or replace function public.followup_stop_by_email(p_email text, p_reason text default 'replied')
returns integer language plpgsql volatile security definer set search_path = public as $fn$
declare x record; n integer := 0;
begin
  if not (public.is_admin() or coalesce(current_setting('request.jwt.claim.role', true), '') = 'service_role'
          or current_user in ('postgres','service_role')) then
    raise exception 'Only the owner can stop a follow-up.' using errcode = '42501';
  end if;
  for x in select id from public.followups where lower(email) = lower(btrim(coalesce(p_email,''))) loop
    perform public.fu_end(x.id, case when p_reason in ('replied','unsubscribed') then p_reason else 'replied' end);
    if p_reason <> 'unsubscribed' then update public.followups set replied_at = coalesce(replied_at, now()) where id = x.id; end if;
    n := n + 1;
  end loop;
  return n;
end $fn$;

-- Booked: any discovery booking from this address made after the follow-up started.
-- Called by the trigger and, as a catch-up, by followup_list.
create or replace function public.fu_match_bookings()
returns integer language plpgsql security definer set search_path = public as $fn$
declare x record; n integer := 0; z text;
begin
  select coalesce(nullif(owner_zone,''), 'Asia/Colombo') into z from public.calendar_settings limit 1;
  z := coalesce(z, 'Asia/Colombo');
  for x in
    select f.id, f.name, f.company, b.id as bid, b.call_at, b.created_at as bat
      from public.followups f
      join lateral (select * from public.discovery_bookings b
                     where lower(b.email) = lower(f.email) and b.created_at >= f.created_at
                     order by b.created_at limit 1) b on true
     where f.booked_at is null
  loop
    update public.followups set booked_at = x.bat, booking_id = x.bid where id = x.id;
    perform public.fu_end(x.id, 'booked');
    update public.followups set booked_alerted_at = now() where id = x.id and booked_alerted_at is null;
    if found then
      perform public.fu_notify('followup_booked',
        x.name || coalesce(' (' || x.company || ')', '') || ' booked a call'
        || coalesce(' for ' || to_char(x.call_at at time zone z, 'Dy DD Mon, HH24:MI') || ' your time', '')
        || '. Their follow-up emails have stopped.',
        'followup_booked:' || x.id);
    end if;
    n := n + 1;
  end loop;
  return n;
end $fn$;
revoke execute on function public.fu_match_bookings() from public, anon, authenticated;

create or replace function public.trg_followup_booked()
returns trigger language plpgsql security definer set search_path = public as $fn$
begin
  -- a website booking must never fail because of this: anything wrong here is swallowed
  begin
    if new.email is not null and exists (select 1 from public.followups
                                          where lower(email) = lower(new.email) and booked_at is null) then
      perform public.fu_match_bookings();
    end if;
  exception when others then null;
  end;
  return null;
end $fn$;
drop trigger if exists followup_booked on public.discovery_bookings;
create trigger followup_booked after insert or update of email on public.discovery_bookings
  for each row execute function public.trg_followup_booked();

-- Everything the hub's list needs, one row per follow-up, newest first.
create or replace function public.followup_list()
returns jsonb language plpgsql volatile security definer set search_path = public as $fn$
begin
  if not public.is_admin() then raise exception 'Only the owner can see follow-ups.' using errcode = '42501'; end if;
  perform public.fu_match_bookings();          -- a booking made before the trigger existed
  return coalesce((
    select jsonb_agg(row order by created_at desc) from (
      select f.id, f.created_at, f.name, f.email, f.company, f.call_note, f.template, f.timezone,
             f.token, f.stopped_at, f.stop_reason, f.replied_at, f.booked_at, f.unsubscribed_at,
             f.reads, f.first_read_at, f.last_read_at,
             (select b.call_at from public.discovery_bookings b where b.id = f.booking_id) as call_at,
             (select count(*) from public.followup_mails m join public.mail_outbox o on o.id = m.mail_id
               where m.followup_id = f.id and o.status = 'sent') as sent,
             (select count(*) from public.followup_mails m join public.mail_outbox o on o.id = m.mail_id
               where m.followup_id = f.id and o.status in ('pending','sending')) as queued,
             (select count(*) from public.followup_mails m join public.mail_outbox o on o.id = m.mail_id
               where m.followup_id = f.id and o.status = 'failed') as failed,
             (select min(o.send_after) from public.followup_mails m join public.mail_outbox o on o.id = m.mail_id
               where m.followup_id = f.id and o.status in ('pending','sending')) as next_at,
             (select max(o.sent_at) from public.followup_mails m join public.mail_outbox o on o.id = m.mail_id
               where m.followup_id = f.id and o.status = 'sent') as last_sent_at,
             (select coalesce(jsonb_agg(r.at order by r.at desc), '[]'::jsonb)
                from (select at from public.followup_reads where followup_id = f.id order by at desc limit 10) r) as read_times
        from public.followups f
       order by f.created_at desc
       limit 500
    ) row), '[]'::jsonb);
end $fn$;

-- ===================================================================== 5. the page's side (anon)

-- The words for the page. Returns null for a token that is not ours, so a guess learns nothing.
-- Records page_opened_at (a time, nothing about who) so followup_seen can check the dwell itself
-- instead of believing the browser.
create or replace function public.followup_page(p_token text)
returns jsonb language plpgsql volatile security definer set search_path = public as $fn$
declare f public.followups;
begin
  if p_token is null or p_token !~ '^[0-9a-f]{48}$' then return null; end if;
  select * into f from public.followups where token = p_token;
  if not found then return null; end if;
  update public.followups set page_opened_at = now() where id = f.id;
  return jsonb_build_object(
    'first',    coalesce(nullif(split_part(f.name, ' ', 1), ''), 'there'),
    'name',     f.name,
    'company',  f.company,
    'note',     f.call_note,
    'template', f.template,
    'stopped',  f.unsubscribed_at is not null,
    'booked',   f.booked_at is not null);
end $fn$;

-- A human read. The browser sends only the token and what it saw ('dwell' after 8 visible seconds,
-- 'scroll', 'click'); every rule that matters is checked here.
create or replace function public.followup_seen(p_token text, p_how text)
returns jsonb language plpgsql volatile security definer set search_path = public as $fn$
declare
  f public.followups;
  v_how text := case when p_how in ('dwell','scroll','click') then p_how else null end;
  v_sent timestamptz; v_sent_n integer; v_first boolean;
begin
  if v_how is null or p_token is null or p_token !~ '^[0-9a-f]{48}$' then
    return jsonb_build_object('counted', false, 'why', 'bad');
  end if;
  select * into f from public.followups where token = p_token for update;
  if not found then return jsonb_build_object('counted', false, 'why', 'bad'); end if;
  -- the owner looking at the page while signed in is not the prospect reading it
  if public.is_admin() then return jsonb_build_object('counted', false, 'why', 'owner'); end if;
  select max(o.sent_at), count(*) into v_sent, v_sent_n
    from public.followup_mails m join public.mail_outbox o on o.id = m.mail_id
   where m.followup_id = f.id and o.status = 'sent' and o.sent_at is not null;
  -- no email has gone: nobody outside has the link yet
  if v_sent is null then return jsonb_build_object('counted', false, 'why', 'not_sent'); end if;
  -- a link scanner opens the page seconds after delivery; a person does not
  if now() < v_sent + interval '20 seconds' then return jsonb_build_object('counted', false, 'why', 'too_soon'); end if;
  -- the page must have asked for its words first, and long enough ago for what is claimed
  if f.page_opened_at is null or f.page_opened_at < now() - interval '3 hours'
     or now() - f.page_opened_at < (case when v_how = 'dwell' then interval '7 seconds' else interval '1 second' end) then
    return jsonb_build_object('counted', false, 'why', 'no_dwell');
  end if;
  -- one visit is one read, however much they scroll
  if f.last_read_at is not null and f.last_read_at > now() - interval '30 minutes' then
    return jsonb_build_object('counted', false, 'why', 'already');
  end if;
  v_first := f.first_read_at is null;
  insert into public.followup_reads(followup_id, how) values (f.id, v_how);
  update public.followups set reads = reads + 1, first_read_at = coalesce(first_read_at, now()), last_read_at = now()
   where id = f.id;
  if f.read_alerted_at is null then
    update public.followups set read_alerted_at = now() where id = f.id;
    perform public.fu_notify('followup_read',
      f.name || coalesce(' (' || f.company || ')', '') || ' is reading the page from your follow-up right now'
      || ' (' || v_sent_n || ' of 3 emails sent). A good moment to call.',
      'followup_read:' || f.id);
  end if;
  return jsonb_build_object('counted', true, 'first', v_first);
end $fn$;

-- The stop link. One click from the email, ends it for good.
create or replace function public.followup_unsubscribe(p_token text)
returns jsonb language plpgsql volatile security definer set search_path = public as $fn$
declare v_id uuid;
begin
  if p_token is null or p_token !~ '^[0-9a-f]{48}$' then return jsonb_build_object('ok', false); end if;
  select id into v_id from public.followups where token = p_token;
  if v_id is null then return jsonb_build_object('ok', false); end if;
  perform public.fu_end(v_id, 'unsubscribed');
  update public.followups set unsubscribed_at = coalesce(unsubscribed_at, now()) where id = v_id;
  return jsonb_build_object('ok', true);
end $fn$;

-- ===================================================================== 6. who may call what

revoke execute on function public.followup_page(text), public.followup_seen(text,text),
  public.followup_unsubscribe(text) from public;
grant execute on function public.followup_page(text), public.followup_seen(text,text),
  public.followup_unsubscribe(text) to anon, authenticated;

revoke execute on function public.followup_start(text,text,text,text,text,text), public.followup_stop(uuid,text),
  public.followup_list(), public.followup_preview(text,text,text,text,text),
  public.followup_stop_by_email(text,text) from public, anon;
grant execute on function public.followup_start(text,text,text,text,text,text), public.followup_stop(uuid,text),
  public.followup_list(), public.followup_preview(text,text,text,text,text) to authenticated;
grant execute on function public.followup_stop_by_email(text,text) to authenticated, service_role;

-- Owner-alert kinds, if the owner-alerts migration made the table: both instant, neither wakes him
-- in quiet hours (wake defaults to false). Skipped quietly when the table is not there or has other columns.
do $$ begin
  if to_regclass('public.owner_alert_kinds') is not null then
    begin
      execute $q$insert into public.owner_alert_kinds(kind, label, mode, source)
                 values ('followup_read','Read the page from a follow-up','instant',
                         'followup_seen(): first human read of a personal page, once per person'),
                        ('followup_booked','A follow-up booked a call','instant',
                         'trigger on discovery_bookings: an address with a follow-up booked')
                 on conflict (kind) do nothing$q$;
    exception when others then null;
    end;
  end if;
end $$;
