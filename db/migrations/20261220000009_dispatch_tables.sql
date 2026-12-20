-- migrate:up
-- Фаза 8: диспетчеризация v1 — сессии поиска, офферы водителям и индексы-гарантии корректности.

create schema if not exists dispatch;

create table dispatch.dispatch_sessions (
  order_id uuid primary key references orders.orders(id) on delete cascade,
  status text not null check (status in ('active', 'completed', 'failed', 'cancelled')),
  round smallint not null default 1 check (round >= 1),
  radius_m integer not null default 1500 check (radius_m > 0),
  excluded_driver_ids uuid[] not null default '{}',
  offers_count smallint not null default 0 check (offers_count >= 0),
  strategy text not null default 'sequential' check (strategy in ('sequential', 'broadcast')),
  fence bigint not null default 0 check (fence >= 0),
  version integer not null default 1 check (version >= 1),
  candidates_snapshot jsonb not null default '[]'::jsonb,
  started_at timestamptz not null default now(),
  completed_at timestamptz null,
  next_step_at timestamptz null
);

create index dispatch_sessions_active_next_idx
  on dispatch.dispatch_sessions (next_step_at)
  where status = 'active';

create table dispatch.offers (
  id uuid primary key,
  order_id uuid not null references orders.orders(id) on delete cascade,
  driver_id uuid not null references identity.users(id),
  vehicle_id uuid not null references identity.vehicles(id),
  round smallint not null check (round >= 1),
  rank smallint not null check (rank >= 1),
  eta_s integer not null check (eta_s >= 0),
  distance_m integer not null check (distance_m >= 0),
  score numeric(10, 2) not null,
  status text not null check (status in ('pending', 'accepted', 'declined', 'expired', 'cancelled', 'failed')),
  decline_reason text null,
  fence bigint not null default 0 check (fence >= 0),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  responded_at timestamptz null
);

-- Инвариант корректности №1: у водителя не может быть больше одного ожидающего оффера одновременно.
create unique index offers_one_pending_per_driver_uidx
  on dispatch.offers (driver_id)
  where status = 'pending';

-- Инвариант корректности №2: у заказа может быть не более одного принятого оффера.
create unique index offers_one_accepted_per_order_uidx
  on dispatch.offers (order_id)
  where status = 'accepted';

-- Индекс для сверщика просроченных офферов
create index offers_pending_expires_idx
  on dispatch.offers (status, expires_at)
  where status = 'pending';

-- Индекс для расчёта доли принятия (acceptance rate) водителя
create index offers_driver_created_idx
  on dispatch.offers (driver_id, created_at desc);

create index offers_order_created_idx
  on dispatch.offers (order_id, created_at desc);

-- migrate:down
drop table if exists dispatch.offers;
drop table if exists dispatch.dispatch_sessions;
drop schema if exists dispatch;
