-- migrate:up
-- Фаза 11: динамическое ценообразование (surge pricing) по гексагонам H3 r8.

create schema if not exists surge;

create table surge.config (
  service_area_id uuid primary key references geo.service_areas(id) on delete cascade,
  enabled boolean not null default true,
  emergency boolean not null default false,
  resolution smallint not null default 8 check (resolution between 7 and 9),
  tick_s integer not null default 30 check (tick_s between 5 and 300),
  window_s integer not null default 300 check (window_s between 60 and 1800),
  weights jsonb not null default '{"eyeballs":1,"searching":2,"unfulfilled":3,"neighborSupply":0.5,"finishingSupply":0.5}'::jsonb,
  alpha real not null default 1.0 check (alpha >= 0),
  beta real not null default 2.0 check (beta > 0),
  ewma_lambda real not null default 0.3 check (ewma_lambda > 0 and ewma_lambda <= 1),
  spatial_weight real not null default 0.4 check (spatial_weight >= 0 and spatial_weight <= 1),
  hysteresis_step numeric(3, 2) not null default 0.10 check (hysteresis_step >= 0),
  curve jsonb not null default '[[1.0,1.0],[1.5,1.3],[3.0,2.0],[5.0,2.5]]'::jsonb,
  max_multiplier numeric(3, 2) not null default 2.50 check (max_multiplier >= 1.00 and max_multiplier <= 5.00),
  confirm_threshold numeric(3, 2) not null default 1.50 check (confirm_threshold >= 1.00),
  min_demand integer not null default 3 check (min_demand >= 1),
  version integer not null default 1 check (version >= 1),
  updated_at timestamptz not null default now(),
  updated_by text not null default 'system'
);

create table surge.config_history (
  id uuid primary key,
  service_area_id uuid not null references geo.service_areas(id) on delete cascade,
  version integer not null,
  changed_by text not null,
  reason text not null default '',
  snapshot jsonb not null,
  created_at timestamptz not null default now()
);

create index surge_config_history_area_idx on surge.config_history (service_area_id, created_at desc);

create table surge.snapshots (
  service_area_id uuid not null references geo.service_areas(id) on delete cascade,
  computed_at timestamptz not null,
  h3_cell bigint not null,
  eyeballs integer not null default 0,
  searching integer not null default 0,
  unfulfilled integer not null default 0,
  supply real not null default 0,
  pressure real not null default 0,
  raw_multiplier numeric(3, 2) not null default 1.00,
  smoothed_multiplier numeric(3, 2) not null default 1.00,
  published_multiplier numeric(3, 2) not null default 1.00,
  primary key (service_area_id, computed_at, h3_cell)
);

create index surge_snapshots_computed_brin_idx on surge.snapshots using brin (computed_at);
create index surge_snapshots_cell_time_idx on surge.snapshots (h3_cell, computed_at desc);

-- Расширение orders.orders и pricing.fare_quotes для быстрого подсчёта спроса и фиксации версии surge
alter table orders.orders
  add column if not exists pickup_h3_r8 text null;

create index if not exists orders_searching_h3_idx
  on orders.orders (service_area_id, pickup_h3_r8)
  where status = 'searching' and pickup_h3_r8 is not null;

create index if not exists orders_unfulfilled_h3_idx
  on orders.orders (service_area_id, pickup_h3_r8, created_at desc)
  where status = 'no_drivers_found' and pickup_h3_r8 is not null;

alter table pricing.fare_quotes
  add column if not exists surge_version bigint null,
  add column if not exists surge_cell text null;

-- Инициализируем конфиг для всех существующих зон обслуживания (включая tas)
insert into surge.config (service_area_id)
select id from geo.service_areas
on conflict (service_area_id) do nothing;

-- migrate:down
alter table pricing.fare_quotes
  drop column if exists surge_cell,
  drop column if exists surge_version;

drop index if exists orders.orders_unfulfilled_h3_idx;
drop index if exists orders.orders_searching_h3_idx;
alter table orders.orders
  drop column if exists pickup_h3_r8;

drop table if exists surge.snapshots;
drop table if exists surge.config_history;
drop table if exists surge.config;
drop schema if exists surge;
