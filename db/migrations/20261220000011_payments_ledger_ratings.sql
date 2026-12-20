-- migrate:up
-- Фаза 10: двойная бухгалтерия (ledger), платежи (mock PSP), финальная цена, чеки, промокоды, чаевые и рейтинги.

create schema if not exists ledger;
create schema if not exists payments;

-- === Схема ledger: неизменяемый журнал двойной записи ===

create table ledger.accounts (
  id uuid primary key,
  code text not null unique,
  type text not null check (type in ('asset', 'liability', 'revenue', 'expense')),
  owner_type text null check (owner_type in ('driver', 'passenger', 'platform')),
  owner_id uuid null,
  currency char(3) not null,
  created_at timestamptz not null default now()
);

create table ledger.entries (
  id uuid primary key,
  kind text not null check (kind in (
    'ride_capture', 'ride_cash', 'tip', 'cancel_fee', 'refund', 'payout', 'debt_settlement', 'driver_topup', 'reversal'
  )),
  idempotency_key text not null unique,
  order_id uuid null references orders.orders(id) on delete set null,
  payment_id uuid null,
  reverses_entry_id uuid null references ledger.entries(id),
  description text not null default '',
  created_at timestamptz not null default now(),
  created_by text not null default 'system'
);

create table ledger.postings (
  id bigint generated always as identity primary key,
  entry_id uuid not null references ledger.entries(id) on delete restrict,
  account_id uuid not null references ledger.accounts(id) on delete restrict,
  amount_minor bigint not null check (amount_minor <> 0),
  currency char(3) not null
);

create index ledger_postings_account_id_idx on ledger.postings (account_id, id);
create index ledger_postings_entry_id_idx on ledger.postings (entry_id);

-- Кэш остатков только для «холодных» счетов (водители, пассажиры) — горячие счета считаются суммой без сериализации.
create table ledger.account_balances (
  account_id uuid primary key references ledger.accounts(id) on delete restrict,
  balance_minor bigint not null default 0,
  last_posting_id bigint not null default 0,
  updated_at timestamptz not null default now()
);

-- Отложенный constraint trigger: физически запрещает коммит несбалансированной проводки (SUM(amount_minor) <> 0).
create or replace function ledger.check_entry_balanced() returns trigger as $$
declare
  v_entry_id uuid;
  v_sum bigint;
  v_cnt integer;
begin
  v_entry_id := coalesce(new.entry_id, old.entry_id);
  select coalesce(sum(amount_minor), 0), count(*)
    into v_sum, v_cnt
    from ledger.postings
   where entry_id = v_entry_id;

  if v_cnt < 2 or v_sum <> 0 then
    raise exception 'LEDGER_UNBALANCED: entry % has % postings with sum %', v_entry_id, v_cnt, v_sum
      using errcode = '23514';
  end if;
  return null;
end;
$$ language plpgsql;

create constraint trigger ledger_postings_balanced_trg
  after insert or update or delete on ledger.postings
  deferrable initially deferred
  for each row execute function ledger.check_entry_balanced();

-- Запрет UPDATE/DELETE существующих строк журнала (исправления только через сторнирующую проводку).
create or replace function ledger.forbid_posting_mutation() returns trigger as $$
begin
  raise exception 'LEDGER_IMMUTABLE: postings cannot be updated or deleted; create a reversing entry instead'
    using errcode = '42501';
end;
$$ language plpgsql;

create trigger ledger_postings_immutable_trg
  before update or delete on ledger.postings
  for each row execute function ledger.forbid_posting_mutation();

-- === Схема payments ===

create table payments.payment_methods (
  id uuid primary key,
  user_id uuid not null references identity.users(id) on delete cascade,
  psp_payment_method_id text not null unique,
  brand text not null,
  last4 char(4) not null,
  exp_month smallint not null check (exp_month between 1 and 12),
  exp_year smallint not null check (exp_year >= 2024),
  is_default boolean not null default false,
  created_at timestamptz not null default now(),
  deleted_at timestamptz null
);

create unique index payment_methods_one_default_uidx
  on payments.payment_methods (user_id)
  where is_default and deleted_at is null;

create table payments.payments (
  id uuid primary key,
  order_id uuid null references orders.orders(id) on delete set null,
  user_id uuid not null references identity.users(id),
  kind text not null check (kind in ('ride', 'cancel_fee', 'tip', 'debt', 'topup')),
  method text not null check (method in ('card', 'cash')),
  payment_method_id uuid null references payments.payment_methods(id),
  psp_intent_id text null unique,
  status text not null check (status in (
    'created', 'requires_action', 'authorized', 'captured',
    'partially_refunded', 'refunded', 'voided', 'failed', 'capture_failed'
  )),
  amount_authorized_minor bigint not null default 0 check (amount_authorized_minor >= 0),
  amount_captured_minor bigint not null default 0 check (amount_captured_minor >= 0),
  amount_refunded_minor bigint not null default 0 check (
    amount_refunded_minor >= 0 and amount_refunded_minor <= amount_captured_minor
  ),
  currency char(3) not null default 'UZS',
  failure_code text null,
  version integer not null default 1 check (version >= 1),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index payments_order_idx on payments.payments (order_id);
create index payments_pending_reconcile_idx
  on payments.payments (status, updated_at)
  where status in ('created', 'authorized', 'requires_action');

create table payments.payment_events (
  id bigint generated always as identity primary key,
  payment_id uuid not null references payments.payments(id) on delete cascade,
  from_status text null,
  to_status text not null,
  source text not null,
  meta jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create table payments.psp_events (
  id text primary key,
  type text not null,
  payload jsonb not null,
  received_at timestamptz not null default now(),
  processed_at timestamptz null,
  processing_error text null
);

create table payments.refunds (
  id uuid primary key,
  payment_id uuid not null references payments.payments(id) on delete restrict,
  order_id uuid null references orders.orders(id) on delete set null,
  psp_refund_id text not null unique,
  amount_minor bigint not null check (amount_minor > 0),
  reason text not null,
  fault text not null check (fault in ('platform', 'driver')),
  status text not null check (status in ('succeeded', 'failed')),
  created_by text not null,
  created_at timestamptz not null default now()
);

create table payments.fares (
  order_id uuid primary key references orders.orders(id) on delete cascade,
  upfront_minor bigint not null check (upfront_minor >= 0),
  final_minor bigint not null check (final_minor >= 0),
  currency char(3) not null default 'UZS',
  lines jsonb not null,
  policy_version integer not null default 1,
  flags text[] not null default '{}',
  computed_at timestamptz not null default now()
);

create table payments.payouts (
  id uuid primary key,
  driver_id uuid not null references identity.users(id),
  amount_minor bigint not null check (amount_minor > 0),
  currency char(3) not null default 'UZS',
  status text not null check (status in ('pending', 'completed', 'failed')),
  idempotency_key text not null unique,
  psp_payout_id text null,
  ledger_entry_id uuid null references ledger.entries(id),
  created_at timestamptz not null default now(),
  completed_at timestamptz null
);

create table payments.receipt_counters (
  year integer primary key,
  last_seq integer not null default 0 check (last_seq >= 0)
);

create table payments.receipts (
  id uuid primary key,
  order_id uuid not null unique references orders.orders(id) on delete cascade,
  number text not null unique,
  year integer not null,
  seq integer not null check (seq >= 1),
  lines jsonb not null,
  total_minor bigint not null check (total_minor >= 0),
  currency char(3) not null default 'UZS',
  payment_summary jsonb not null,
  created_at timestamptz not null default now(),
  unique (year, seq)
);

-- === Промокоды (схема pricing) ===

create table pricing.promo_codes (
  id uuid primary key,
  code text not null unique,
  kind text not null check (kind in ('fixed', 'percent')),
  value bigint not null check (value > 0),
  max_discount_minor bigint null check (max_discount_minor is null or max_discount_minor > 0),
  min_fare_minor bigint not null default 0 check (min_fare_minor >= 0),
  valid_from timestamptz not null,
  valid_to timestamptz not null,
  max_uses_total integer not null check (max_uses_total > 0),
  used_count integer not null default 0 check (used_count >= 0 and used_count <= max_uses_total),
  first_ride_only boolean not null default false,
  is_active boolean not null default true,
  created_at timestamptz not null default now()
);

create table pricing.promo_redemptions (
  id uuid primary key,
  promo_id uuid not null references pricing.promo_codes(id) on delete restrict,
  user_id uuid not null references identity.users(id),
  order_id uuid null unique references orders.orders(id) on delete set null,
  status text not null check (status in ('reserved', 'used', 'released')),
  discount_minor bigint not null check (discount_minor >= 0),
  created_at timestamptz not null default now()
);

create unique index promo_redemptions_one_per_user_uidx
  on pricing.promo_redemptions (promo_id, user_id)
  where status in ('reserved', 'used');

-- === Оценки и блокировка пар (dispatch.blocked_pairs) ===

create table orders.ratings (
  order_id uuid not null references orders.orders(id) on delete cascade,
  rater_role text not null check (rater_role in ('passenger', 'driver')),
  rater_id uuid not null references identity.users(id),
  ratee_id uuid not null references identity.users(id),
  stars smallint not null check (stars between 1 and 5),
  tags text[] not null default '{}',
  comment text not null default '' check (char_length(comment) <= 500),
  created_at timestamptz not null default now(),
  primary key (order_id, rater_role)
);

create index ratings_ratee_created_idx on orders.ratings (ratee_id, created_at desc);

create table identity.rating_aggregates (
  user_id uuid not null references identity.users(id) on delete cascade,
  role text not null check (role in ('passenger', 'driver')),
  count integer not null default 0 check (count >= 0),
  window_avg numeric(3, 2) not null default 5.00,
  bayes_avg numeric(3, 2) not null default 4.70,
  updated_at timestamptz not null default now(),
  primary key (user_id, role)
);

create table dispatch.blocked_pairs (
  passenger_id uuid not null references identity.users(id) on delete cascade,
  driver_id uuid not null references identity.users(id) on delete cascade,
  reason text not null default 'low_rating',
  created_at timestamptz not null default now(),
  primary key (passenger_id, driver_id)
);

-- migrate:down
drop table if exists dispatch.blocked_pairs;
drop table if exists identity.rating_aggregates;
drop table if exists orders.ratings;
drop table if exists pricing.promo_redemptions;
drop table if exists pricing.promo_codes;
drop table if exists payments.receipts;
drop table if exists payments.receipt_counters;
drop table if exists payments.payouts;
drop table if exists payments.fares;
drop table if exists payments.refunds;
drop table if exists payments.psp_events;
drop table if exists payments.payment_events;
drop table if exists payments.payments;
drop table if exists payments.payment_methods;
drop schema if exists payments;
drop trigger if exists ledger_postings_immutable_trg on ledger.postings;
drop trigger if exists ledger_postings_balanced_trg on ledger.postings;
drop function if exists ledger.forbid_posting_mutation();
drop function if exists ledger.check_entry_balanced();
drop table if exists ledger.account_balances;
drop table if exists ledger.postings;
drop table if exists ledger.entries;
drop table if exists ledger.accounts;
drop schema if exists ledger;
