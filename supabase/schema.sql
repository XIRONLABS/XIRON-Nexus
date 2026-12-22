-- XIRON DAO + Treasury database (Supabase / PostgreSQL 15+)
-- Run once in the Supabase SQL Editor (or psql). Safe to run again.
-- The browser never talks to these tables. Only the XIRON server connects,
-- using DATABASE_URL (a server-side secret). Row level security is ON and
-- no policy is granted to anon/authenticated, so the public Supabase API
-- cannot read or write anything here.

begin;

-- ---------- 1. XIRON transfer index (source of snapshot voting power) ----------
create table if not exists public.xiron_index_state (
  id smallint primary key default 1 check (id = 1),
  token text not null check (token ~ '^0x[0-9a-f]{40}$'),
  deploy_block bigint not null check (deploy_block >= 0),
  last_block bigint not null check (last_block >= 0),
  updated_at timestamptz not null default now()
);

create table if not exists public.xiron_transfers (
  tx_hash text not null check (tx_hash ~ '^0x[0-9a-f]{64}$'),
  log_index integer not null check (log_index >= 0),
  block_number bigint not null check (block_number >= 0),
  block_time timestamptz,
  from_addr text not null check (from_addr ~ '^0x[0-9a-f]{40}$'),
  to_addr text not null check (to_addr ~ '^0x[0-9a-f]{40}$'),
  amount numeric(78,0) not null check (amount >= 0),
  primary key (tx_hash, log_index)
);
create index if not exists xiron_transfers_from on public.xiron_transfers (from_addr, block_number);
create index if not exists xiron_transfers_to on public.xiron_transfers (to_addr, block_number);
create index if not exists xiron_transfers_block on public.xiron_transfers (block_number desc, log_index desc);

-- Balance of an address at the end of a block, rebuilt from indexed Transfer events.
create or replace function public.xiron_balance_at(p_addr text, p_block bigint)
returns numeric language sql stable set search_path = '' as $$
  select coalesce((select sum(amount) from public.xiron_transfers where to_addr = p_addr and block_number <= p_block), 0)
       - coalesce((select sum(amount) from public.xiron_transfers where from_addr = p_addr and block_number <= p_block), 0)
$$;

-- Reorg protection: the hash of the last indexed block and of every block that holds
-- indexed transfers. The indexer compares them with the chain and rewinds on mismatch.
alter table public.xiron_index_state add column if not exists last_block_hash text;
alter table public.xiron_index_state add column if not exists reorgs integer not null default 0;
alter table public.xiron_index_state add column if not exists last_reorg_at timestamptz;
create table if not exists public.xiron_index_blocks (
  number bigint primary key,
  hash text not null check (hash ~ '^0x[0-9a-f]{64}$')
);

-- ---------- 2. DAO ----------
create table if not exists public.dao_excluded_voters (
  address text primary key check (address ~ '^0x[0-9a-f]{40}$'),
  reason text not null default ''
);

create table if not exists public.dao_proposals (
  id text primary key check (id ~ '^0x[0-9a-f]{64}$'),          -- EIP-712 hash of the signed proposal
  number serial unique,
  category text not null check (category in ('digital_assets','global_stocks','quant_strategies','real_estate','general')),
  title_en text not null check (length(title_en) between 3 and 160),
  title_ko text not null check (length(title_ko) between 1 and 160),
  body_en text not null check (length(body_en) <= 8000),
  body_ko text not null check (length(body_ko) <= 8000),
  snapshot_block bigint not null check (snapshot_block > 0),
  snapshot_hash text not null check (snapshot_hash ~ '^0x[0-9a-f]{64}$'),
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  quorum_bps integer not null check (quorum_bps between 0 and 10000),
  eligible_supply numeric(78,0) not null check (eligible_supply >= 0),
  created_by text not null check (created_by ~ '^0x[0-9a-f]{40}$'),
  created_sig text not null check (created_sig ~ '^0x[0-9a-f]{130}$'),
  created_at timestamptz not null default now(),
  cancelled_at timestamptz,
  check (ends_at > starts_at),
  check (ends_at - starts_at <= interval '60 days')
);

-- Wallets excluded from a proposal, frozen with their snapshot balance when the proposal
-- is created. Later changes to dao_excluded_voters never change an existing proposal.
create table if not exists public.dao_proposal_exclusions (
  proposal_id text not null references public.dao_proposals(id) on delete cascade,
  address text not null check (address ~ '^0x[0-9a-f]{40}$'),
  reason text not null default '',
  balance numeric(78,0) not null check (balance >= 0),
  primary key (proposal_id, address)
);
alter table public.dao_proposals add column if not exists exclusions_frozen boolean not null default false;
alter table public.dao_proposals add column if not exists snapshot_reorged_at timestamptz;

create table if not exists public.dao_votes (
  proposal_id text not null references public.dao_proposals(id) on delete restrict,
  voter text not null check (voter ~ '^0x[0-9a-f]{40}$'),
  choice smallint not null check (choice in (0,1,2)),               -- 0 For, 1 Against, 2 Abstain
  weight numeric(78,0) not null check (weight > 0 and weight <= 10000000000000000000000000000),
  signature text not null unique check (signature ~ '^0x[0-9a-f]{130}$'),
  created_at timestamptz not null default now(),
  primary key (proposal_id, voter)                                 -- one vote per wallet per proposal
);

-- Defence in depth: the database itself refuses votes outside the window.
create or replace function public.dao_votes_window() returns trigger
language plpgsql set search_path = '' as $$
declare p public.dao_proposals%rowtype;
begin
  select * into p from public.dao_proposals where id = new.proposal_id;
  if p.cancelled_at is not null then raise exception 'PROPOSAL_CANCELLED'; end if;
  if now() < p.starts_at or now() >= p.ends_at then raise exception 'VOTING_CLOSED'; end if;
  if p.snapshot_reorged_at is not null then raise exception 'SNAPSHOT_REORGED'; end if;
  if p.exclusions_frozen then
    if exists (select 1 from public.dao_proposal_exclusions e where e.proposal_id = p.id and e.address = new.voter) then raise exception 'VOTER_EXCLUDED'; end if;
  elsif exists (select 1 from public.dao_excluded_voters e where e.address = new.voter) then raise exception 'VOTER_EXCLUDED'; end if;
  return new;
end $$;
drop trigger if exists dao_votes_window on public.dao_votes;
create trigger dao_votes_window before insert on public.dao_votes for each row execute function public.dao_votes_window();

-- Votes are final: no updates or deletes.
create or replace function public.dao_votes_immutable() returns trigger
language plpgsql set search_path = '' as $$ begin raise exception 'VOTE_IMMUTABLE'; end $$;
drop trigger if exists dao_votes_immutable on public.dao_votes;
create trigger dao_votes_immutable before update or delete on public.dao_votes for each row execute function public.dao_votes_immutable();

create or replace function public.dao_tally(p_id text)
returns table (choice smallint, voters bigint, weight text)
language sql stable set search_path = '' as $$
  select v.choice, count(*), sum(v.weight)::text from public.dao_votes v where v.proposal_id = p_id group by v.choice order by v.choice
$$;

-- ---------- 3. Treasury: link Safe transactions to DAO decisions ----------
create table if not exists public.treasury_links (
  safe_tx_hash text primary key check (safe_tx_hash ~ '^0x[0-9a-f]{64}$'),
  safe_address text not null check (safe_address ~ '^0x[0-9a-f]{40}$'),
  dao_proposal_id text references public.dao_proposals(id),
  proposed_by text not null check (proposed_by ~ '^0x[0-9a-f]{40}$'),
  note text not null default '' check (length(note) <= 500),
  created_at timestamptz not null default now()
);

-- ---------- 4. Lock down ----------
alter table public.xiron_index_state enable row level security;
alter table public.xiron_transfers enable row level security;
alter table public.dao_excluded_voters enable row level security;
alter table public.dao_proposals enable row level security;
alter table public.dao_votes enable row level security;
alter table public.treasury_links enable row level security;
alter table public.xiron_index_blocks enable row level security;
alter table public.dao_proposal_exclusions enable row level security;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on public.xiron_index_state, public.xiron_transfers, public.dao_excluded_voters,
      public.dao_proposals, public.dao_votes, public.treasury_links,
      public.xiron_index_blocks, public.dao_proposal_exclusions from anon, authenticated;
    revoke all on function public.xiron_balance_at(text,bigint), public.dao_tally(text) from anon, authenticated, public;
  end if;
end $$;

commit;

create index if not exists treasury_links_dao_proposal_idx on public.treasury_links (dao_proposal_id);
