-- migrate:up
-- Фаза 12: батч-матчинг (Венгерский алгоритм), цепочки заказов (expand/contract), фильтр «еду домой» и аналитика экспериментов.

create table dispatch.batches (
  id uuid primary key,
  service_area_id uuid not null references geo.service_areas(id) on delete cascade,
  partition_key text null,
  started_at timestamptz not null default now(),
  orders_count integer not null default 0 check (orders_count >= 0),
  drivers_count integer not null default 0 check (drivers_count >= 0),
  pairs_count integer not null default 0 check (pairs_count >= 0),
  osrm_ms integer not null default 0 check (osrm_ms >= 0),
  solver_ms integer not null default 0 check (solver_ms >= 0),
  total_ms integer not null default 0 check (total_ms >= 0),
  solver text not null check (solver in ('hungarian', 'greedy', 'greedy_fallback')),
  matched_count integer not null default 0 check (matched_count >= 0),
  total_cost_s integer not null default 0 check (total_cost_s >= 0),
  greedy_cost_s integer null check (greedy_cost_s is null or greedy_cost_s >= 0),
  matrix_snapshot jsonb not null default '{}'::jsonb
);

create index dispatch_batches_area_started_idx on dispatch.batches (service_area_id, started_at desc);

create table dispatch.batch_matches (
  batch_id uuid not null references dispatch.batches(id) on delete cascade,
  order_id uuid not null references orders.orders(id) on delete cascade,
  driver_id uuid not null references identity.users(id),
  cost_s integer not null check (cost_s >= 0),
  eta_s integer not null check (eta_s >= 0),
  chained boolean not null default false,
  offer_id uuid null references dispatch.offers(id) on delete set null,
  primary key (batch_id, order_id)
);

alter table dispatch.offers
  add column if not exists batch_id uuid null references dispatch.batches(id) on delete set null,
  add column if not exists strategy text not null default 'sequential',
  add column if not exists chained boolean not null default false;

alter table dispatch.dispatch_sessions
  drop constraint if exists dispatch_sessions_strategy_check;

alter table dispatch.dispatch_sessions
  add constraint dispatch_sessions_strategy_check check (strategy in ('sequential', 'broadcast', 'batch'));

-- Expand / Contract эволюция инварианта активного заказа водителя для цепочек (§12.1-E):
-- позиция 0 = текущий заказ, позиция 1 = следующий заказ в очереди (только в driver_assigned).
alter table orders.orders
  add column if not exists driver_queue_position smallint not null default 0 check (driver_queue_position in (0, 1));

alter table orders.orders
  drop constraint if exists orders_queue_pos_status_check;

alter table orders.orders
  add constraint orders_queue_pos_status_check check (
    driver_queue_position = 0 or status = 'driver_assigned'
  );

create unique index if not exists orders_one_active_driver_pos_uidx
  on orders.orders (driver_id, driver_queue_position)
  where driver_id is not null and status in ('driver_assigned', 'driver_arrived', 'in_progress');

drop index if exists orders.orders_one_active_driver_uidx;

-- Фильтр водителя «еду домой» (макс. 2 использования в сутки)
create table dispatch.driver_destinations (
  driver_id uuid primary key references identity.users(id) on delete cascade,
  lat double precision not null,
  lon double precision not null,
  set_at timestamptz not null default now(),
  active boolean not null default true,
  uses_on_day date not null default current_date,
  uses_count smallint not null default 0 check (uses_count >= 0 and uses_count <= 2)
);

-- Схема analytics для воспроизводимых экспериментов диспетчеризации
create schema if not exists analytics;

create table analytics.experiments (
  id uuid primary key,
  name text not null,
  created_at timestamptz not null default now(),
  report jsonb not null default '{}'::jsonb
);

create table analytics.experiment_runs (
  id uuid primary key,
  experiment_id uuid not null references analytics.experiments(id) on delete cascade,
  variant jsonb not null,
  scenario text not null,
  seed integer not null,
  sim_duration_s integer not null,
  demand_level text not null,
  git_sha text not null default '',
  started_at timestamptz not null default now(),
  finished_at timestamptz null
);

create table analytics.experiment_metrics (
  run_id uuid not null references analytics.experiment_runs(id) on delete cascade,
  metric text not null,
  value double precision not null,
  primary key (run_id, metric)
);

-- migrate:down
drop table if exists analytics.experiment_metrics;
drop table if exists analytics.experiment_runs;
drop table if exists analytics.experiments;
drop schema if exists analytics;
drop table if exists dispatch.driver_destinations;

create unique index if not exists orders_one_active_driver_uidx
  on orders.orders (driver_id)
  where driver_id is not null and status in ('driver_assigned', 'driver_arrived', 'in_progress');
drop index if exists orders.orders_one_active_driver_pos_uidx;
alter table orders.orders drop constraint if exists orders_queue_pos_status_check;
alter table orders.orders drop column if exists driver_queue_position;

alter table dispatch.dispatch_sessions drop constraint if exists dispatch_sessions_strategy_check;
alter table dispatch.dispatch_sessions
  add constraint dispatch_sessions_strategy_check check (strategy in ('sequential', 'broadcast'));

alter table dispatch.offers
  drop column if exists chained,
  drop column if exists strategy,
  drop column if exists batch_id;

drop table if exists dispatch.batch_matches;
drop table if exists dispatch.batches;
