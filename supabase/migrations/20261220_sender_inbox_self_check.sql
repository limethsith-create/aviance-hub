-- Sender: what each mailbox really is (filled in by the engine the first time it reads the inbox),
-- and a quick way to count warm-up notes that landed in Spam.
alter table public.sender_inboxes
  add column if not exists age_checked_at timestamptz,
  add column if not exists sent_ever integer,
  add column if not exists first_mail_on date,
  add column if not exists last_sent_on date;
create index if not exists sender_events_kind_at on public.sender_events(kind, at);
