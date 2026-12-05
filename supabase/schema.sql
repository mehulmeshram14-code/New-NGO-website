-- DeepRoots Foundation: donation records.
-- Run once in Supabase → SQL Editor. Safe to re-run (it only creates what is missing).
--
-- This Supabase account is shared with other websites, so every object this file creates
-- (tables, indexes, function, trigger) starts with "drf_" to avoid clashing with theirs.
--
-- Access: Row Level Security is ON and no policies are defined, so the public "anon" key
-- (and anyone with it) can read or write nothing. Only the website's server, using the
-- service_role key, can access these tables.

-- One row per donation attempt, created when the donor clicks Pay.
create table if not exists public.drf_donations (
  id                  bigint generated always as identity primary key,
  reference           text        not null unique,           -- receipt number, e.g. DRF-ORD-MWX…
  campaign_id         text        not null,                  -- e.g. no-elder-sleeps-hungry (src/data/campaigns.ts)
  campaign_name       text        not null,
  donor_name          text        not null,
  donor_phone         text        not null,
  donor_email         text,                                  -- optional
  amount              integer     not null check (amount > 0),        -- rupees
  amount_paise        integer     not null check (amount_paise > 0),
  currency            text        not null default 'INR',
  razorpay_order_id   text        not null unique,
  razorpay_payment_id text        unique,                    -- set once the donor pays
  status              text        not null default 'pending'
                      check (status in ('pending', 'authorized', 'captured', 'failed', 'refunded')),
  verified_by         text,                                  -- how the payment was confirmed
  captured_at         timestamptz,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);

create index if not exists drf_donations_status_idx     on public.drf_donations (status);
create index if not exists drf_donations_campaign_idx   on public.drf_donations (campaign_id);
create index if not exists drf_donations_created_at_idx on public.drf_donations (created_at desc);

-- Razorpay webhook events already handled, so a redelivered event is not processed twice.
create table if not exists public.drf_webhook_events (
  event_id            text        primary key,
  event_type          text        not null,
  razorpay_order_id   text,
  razorpay_payment_id text,
  received_at         timestamptz not null default now()
);

-- Keep updated_at current on every change. Prefixed so it cannot replace another site's
-- function of the same purpose.
create or replace function public.drf_set_updated_at() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists drf_donations_set_updated_at on public.drf_donations;
create trigger drf_donations_set_updated_at
  before update on public.drf_donations
  for each row execute function public.drf_set_updated_at();

alter table public.drf_donations      enable row level security;
alter table public.drf_webhook_events enable row level security;

-- Handy queries (run in the SQL editor):
--   Successful donations, newest first:
--     select reference, created_at, donor_name, donor_phone, amount, campaign_name
--     from drf_donations where status = 'captured' order by created_at desc;
--   Total raised per campaign:
--     select campaign_name, count(*), sum(amount) from drf_donations
--     where status = 'captured' group by campaign_name;
