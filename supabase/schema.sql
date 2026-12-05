-- DeepRoots Foundation: donation records, in their own "drf" schema.
-- Run once in Supabase → SQL Editor. Safe to re-run (it only creates what is missing).
--
-- After running it, expose the schema to the Data API (the website uses it):
--   Project Settings → Data API → Exposed schemas → add "drf" → Save.
--
-- Why a separate schema: this Supabase project is shared with other websites. Keeping
-- DeepRoots in "drf" means nothing here can clash with their tables or functions.
--
-- Access: NOT accessible to visitors or end users. Three independent locks:
--   1. The browser roles (anon, authenticated) have no USAGE on schema drf, so any
--      request from a browser key is refused before it reaches a table.
--   2. They have no privileges on the tables, sequence or function either.
--   3. Row Level Security is ON with no policies, so even if 1 and 2 were undone by
--      mistake, they would see no rows.
-- Only the website's server, using the service_role key, can read or write.

create schema if not exists drf;

-- One row per donation attempt, created when the donor clicks Pay.
create table if not exists drf.donations (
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

create index if not exists donations_status_idx     on drf.donations (status);
create index if not exists donations_campaign_idx   on drf.donations (campaign_id);
create index if not exists donations_created_at_idx on drf.donations (created_at desc);

-- Razorpay webhook events already handled, so a redelivered event is not processed twice.
create table if not exists drf.webhook_events (
  event_id            text        primary key,
  event_type          text        not null,
  razorpay_order_id   text,
  razorpay_payment_id text,
  received_at         timestamptz not null default now()
);

-- Keep updated_at current on every change.
create or replace function drf.set_updated_at() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists donations_set_updated_at on drf.donations;
create trigger donations_set_updated_at
  before update on drf.donations
  for each row execute function drf.set_updated_at();

-- Lock 1: no use of the schema for visitors or signed-in users; the server's role may use it.
revoke all on schema drf from public, anon, authenticated;
grant usage on schema drf to service_role;

-- Lock 2: no privileges on anything inside it for those roles; full access for the server.
revoke all on all tables    in schema drf from public, anon, authenticated;
revoke all on all sequences in schema drf from public, anon, authenticated;
revoke all on all functions in schema drf from public, anon, authenticated;
grant all on all tables    in schema drf to service_role;
grant all on all sequences in schema drf to service_role;
grant execute on all functions in schema drf to service_role;

-- Anything created in drf later gets the same treatment automatically.
alter default privileges in schema drf revoke all on tables    from public, anon, authenticated;
alter default privileges in schema drf revoke all on sequences from public, anon, authenticated;
alter default privileges in schema drf revoke all on functions from public, anon, authenticated;
alter default privileges in schema drf grant all on tables    to service_role;
alter default privileges in schema drf grant all on sequences to service_role;

-- Lock 3: Row Level Security on, with no policies.
alter table drf.donations      enable row level security;
alter table drf.webhook_events enable row level security;

-- Tell the Data API to pick up the new schema and tables.
notify pgrst, 'reload schema';

-- Check the locks:
--   Schema access for visitors (should return false, false):
--     select has_schema_privilege('anon', 'drf', 'usage') as anon_usage,
--            has_schema_privilege('authenticated', 'drf', 'usage') as authenticated_usage;
--   Table privileges for visitors (should return no rows):
--     select grantee, table_name, privilege_type from information_schema.role_table_grants
--     where table_schema = 'drf' and grantee in ('anon', 'authenticated');

-- Handy queries (run in the SQL editor):
--   Successful donations, newest first:
--     select reference, created_at, donor_name, donor_phone, amount, campaign_name
--     from drf.donations where status = 'captured' order by created_at desc;
--   Total raised per campaign:
--     select campaign_name, count(*), sum(amount) from drf.donations
--     where status = 'captured' group by campaign_name;
