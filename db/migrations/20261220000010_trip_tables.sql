-- migrate:up
-- Фаза 9: живое исполнение поездки — активный маршрут, ожидание, PIN посадки, чат, публичный шеринг и финализация трека.

alter table orders.orders
  add column active_route_version integer not null default 0,
  add column active_route_leg text null check (active_route_leg in ('to_pickup', 'to_dropoff')),
  add column start_pin char(4) null,
  add column pin_enabled boolean not null default false,
  add column waiting_paid_s integer null check (waiting_paid_s is null or waiting_paid_s >= 0),
  add column approaching_notified_at timestamptz null,
  add column reroute_count smallint not null default 0 check (reroute_count >= 0),
  add column arrived_distance_m integer null,
  add column completed_distance_m integer null,
  add column completed_far_from_dropoff boolean not null default false,
  add column complete_reason text null,
  add column actual_distance_m integer null check (actual_distance_m is null or actual_distance_m >= 0),
  add column actual_duration_s integer null check (actual_duration_s is null or actual_duration_s >= 0),
  add column matched_polyline6 text null,
  add column match_confidence real null,
  add column gap_bridged_m integer null,
  add column finalize_status text null check (finalize_status in ('pending', 'done', 'failed'));

create table orders.order_routes (
  id uuid primary key,
  order_id uuid not null references orders.orders(id) on delete cascade,
  version integer not null check (version >= 1),
  leg text not null check (leg in ('to_pickup', 'to_dropoff')),
  reason text not null check (reason in ('initial', 'start', 'reroute')),
  origin_lat double precision not null,
  origin_lon double precision not null,
  polyline6 text not null,
  distance_m integer not null check (distance_m >= 0),
  duration_s integer not null check (duration_s >= 0),
  steps jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  unique (order_id, version)
);

create index order_routes_order_ver_idx on orders.order_routes (order_id, version desc);

create table orders.chat_messages (
  id uuid primary key,
  order_id uuid not null references orders.orders(id) on delete cascade,
  sender_id uuid not null references identity.users(id),
  sender_role text not null check (sender_role in ('passenger', 'driver', 'system')),
  text text not null check (char_length(text) between 1 and 1000),
  created_at timestamptz not null default now(),
  delivered_at timestamptz null,
  read_at timestamptz null
);

create index chat_messages_order_created_idx on orders.chat_messages (order_id, created_at asc);

create table orders.share_links (
  id uuid primary key,
  order_id uuid not null references orders.orders(id) on delete cascade,
  token_hash bytea not null unique,
  created_by uuid not null references identity.users(id),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  revoked_at timestamptz null,
  views integer not null default 0 check (views >= 0)
);

create index share_links_order_idx on orders.share_links (order_id);

-- migrate:down
drop table if exists orders.share_links;
drop table if exists orders.chat_messages;
drop table if exists orders.order_routes;

alter table orders.orders
  drop column if exists finalize_status,
  drop column if exists gap_bridged_m,
  drop column if exists match_confidence,
  drop column if exists matched_polyline6,
  drop column if exists actual_duration_s,
  drop column if exists actual_distance_m,
  drop column if exists complete_reason,
  drop column if exists completed_far_from_dropoff,
  drop column if exists completed_distance_m,
  drop column if exists arrived_distance_m,
  drop column if exists reroute_count,
  drop column if exists approaching_notified_at,
  drop column if exists waiting_paid_s,
  drop column if exists pin_enabled,
  drop column if exists start_pin,
  drop column if exists active_route_leg,
  drop column if exists active_route_version;
