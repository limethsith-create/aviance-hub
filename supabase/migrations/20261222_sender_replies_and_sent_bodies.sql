-- Outreach: keep the words of every reply and every email sent, so the owner can read them in the hub.
create table if not exists public.sender_replies (
  id bigint generated always as identity primary key,
  lead_id uuid references public.sender_leads(id) on delete cascade,
  inbox_id uuid references public.sender_inboxes(id) on delete set null,
  from_email text not null check (char_length(from_email) <= 200),
  subject text not null default '' check (char_length(subject) <= 300),
  body text not null default '' check (char_length(body) <= 8000),
  kind text not null default 'reply' check (kind in ('reply','optout')),
  received_at timestamptz not null default now(),
  seen_at timestamptz
);
create index if not exists sender_replies_received_idx on public.sender_replies(received_at desc);
alter table public.sender_replies enable row level security;
create policy "owner reads sender replies" on public.sender_replies for select using (public.is_admin());
create policy "owner marks sender replies seen" on public.sender_replies for update using (public.is_admin()) with check (public.is_admin());

alter table public.sender_slots add column if not exists body text check (body is null or char_length(body) <= 8000);
-- how many reads in a row failed; a slow read is only shown to the owner after several
alter table public.sender_inboxes add column if not exists read_fails integer not null default 0;
