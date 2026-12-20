-- Фаза 7: жизненный цикл заказа — конечный автомат, оптимистичная блокировка,
-- append-only журнал переходов, transactional outbox и идемпотентные POST-ключи.

-- migrate:up
CREATE SCHEMA IF NOT EXISTS orders;

CREATE TABLE orders.orders (
    id                    uuid                   PRIMARY KEY,
    passenger_id          uuid                   NOT NULL REFERENCES identity.users (id) ON DELETE RESTRICT,
    driver_id             uuid                   REFERENCES identity.driver_profiles (user_id) ON DELETE RESTRICT,
    vehicle_id            uuid                   REFERENCES identity.vehicles (id) ON DELETE RESTRICT,
    service_area_id       uuid                   NOT NULL REFERENCES geo.service_areas (id) ON DELETE RESTRICT,
    vehicle_class         text                   NOT NULL,
    status                text                   NOT NULL CHECK (
        status IN (
            'searching', 'driver_assigned', 'driver_arrived', 'in_progress',
            'completed', 'cancelled', 'no_drivers_found'
        )
    ),
    version               integer                NOT NULL DEFAULT 1 CHECK (version >= 1),
    quote_id              uuid                   NOT NULL UNIQUE REFERENCES pricing.fare_quotes (id) ON DELETE RESTRICT,
    tariff_id             uuid                   NOT NULL REFERENCES pricing.tariffs (id) ON DELETE RESTRICT,
    price_minor           bigint                 NOT NULL CHECK (price_minor >= 0),
    currency              char(3)                NOT NULL,
    price_breakdown       jsonb                  NOT NULL,
    surge_multiplier      numeric(4,2)           NOT NULL DEFAULT 1.00,
    pickup                geography(Point, 4326) NOT NULL,
    pickup_snapped        geography(Point, 4326) NOT NULL,
    pickup_title          text,
    pickup_subtitle       text,
    pickup_entrance       text,
    pickup_comment        text,
    dropoff               geography(Point, 4326) NOT NULL,
    dropoff_snapped       geography(Point, 4326) NOT NULL,
    dropoff_title         text,
    dropoff_subtitle      text,
    route_distance_m      integer                NOT NULL CHECK (route_distance_m >= 0),
    route_duration_s      integer                NOT NULL CHECK (route_duration_s >= 0),
    route_polyline6       text                   NOT NULL,
    driver_snapshot       jsonb,
    vehicle_snapshot      jsonb,
    payment_method        text                   NOT NULL DEFAULT 'cash' CHECK (payment_method IN ('cash', 'card')),
    created_at            timestamptz            NOT NULL DEFAULT now(),
    assigned_at           timestamptz,
    arrived_at            timestamptz,
    started_at            timestamptz,
    completed_at          timestamptz,
    cancelled_at          timestamptz,
    cancelled_by          text                   CHECK (cancelled_by IS NULL OR cancelled_by IN ('passenger', 'driver', 'system', 'admin')),
    cancel_reason         text,
    cancel_fee_applicable boolean                NOT NULL DEFAULT false,
    search_deadline_at    timestamptz            NOT NULL,
    excluded_driver_ids   uuid[]                 NOT NULL DEFAULT '{}',

    -- Последняя линия обороны целостности: CHECK-согласованность статуса и обязательных колонок
    CONSTRAINT orders_driver_required_chk CHECK (
        status NOT IN ('driver_assigned', 'driver_arrived', 'in_progress') OR driver_id IS NOT NULL
    ),
    CONSTRAINT orders_cancelled_fields_chk CHECK (
        status <> 'cancelled' OR (cancelled_at IS NOT NULL AND cancelled_by IS NOT NULL)
    ),
    CONSTRAINT orders_completed_fields_chk CHECK (
        status <> 'completed' OR completed_at IS NOT NULL
    )
);

-- Инвариант БД: не более одного активного заказа на пассажира
CREATE UNIQUE INDEX orders_one_active_passenger_uidx
    ON orders.orders (passenger_id)
    WHERE status IN ('searching', 'driver_assigned', 'driver_arrived', 'in_progress');

-- Инвариант БД: не более одного активного заказа на водителя
CREATE UNIQUE INDEX orders_one_active_driver_uidx
    ON orders.orders (driver_id)
    WHERE status IN ('driver_assigned', 'driver_arrived', 'in_progress');

-- Keyset-пагинация истории поездок пассажира и водителя (без OFFSET и без сортировки в памяти)
CREATE INDEX orders_passenger_history_idx
    ON orders.orders (passenger_id, created_at DESC, id DESC);

CREATE INDEX orders_driver_history_idx
    ON orders.orders (driver_id, created_at DESC, id DESC)
    WHERE driver_id IS NOT NULL;

CREATE INDEX orders_active_status_idx
    ON orders.orders (status, created_at DESC)
    WHERE status IN ('searching', 'driver_assigned', 'driver_arrived', 'in_progress');

-- Append-only журнал переходов автомата
CREATE TABLE orders.order_events (
    id          bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    order_id    uuid        NOT NULL REFERENCES orders.orders (id) ON DELETE CASCADE,
    version     integer     NOT NULL CHECK (version >= 1),
    type        text        NOT NULL,
    from_status text,
    to_status   text        NOT NULL,
    actor_type  text        NOT NULL CHECK (actor_type IN ('passenger', 'driver', 'system', 'admin')),
    actor_id    uuid,
    payload     jsonb       NOT NULL DEFAULT '{}'::jsonb,
    created_at  timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT order_events_order_version_uk UNIQUE (order_id, version)
);

CREATE INDEX order_events_order_idx ON orders.order_events (order_id, version ASC);

-- Transactional outbox: события пишутся в одной SQL-транзакции с заказом и публикуются ретранслятором
CREATE TABLE orders.outbox (
    id             bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    event_id       uuid        NOT NULL UNIQUE,
    aggregate_type text        NOT NULL,
    aggregate_id   uuid        NOT NULL,
    event_type     text        NOT NULL,
    payload        jsonb       NOT NULL,
    targets        jsonb       NOT NULL,
    created_at     timestamptz NOT NULL DEFAULT now(),
    published_at   timestamptz,
    attempts       integer     NOT NULL DEFAULT 0,
    last_error     text
);

CREATE INDEX outbox_unpublished_idx
    ON orders.outbox (id ASC)
    WHERE published_at IS NULL;

-- Идемпотентные ключи POST-операций (хранятся 24 часа)
CREATE TABLE orders.idempotency_keys (
    user_id       uuid        NOT NULL,
    endpoint      text        NOT NULL,
    key           text        NOT NULL,
    request_hash  bytea       NOT NULL,
    status        text        NOT NULL CHECK (status IN ('in_progress', 'completed')),
    response_code smallint,
    response_body jsonb,
    resource_id   uuid,
    created_at    timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, endpoint, key)
);

CREATE INDEX idempotency_keys_created_idx ON orders.idempotency_keys (created_at);

-- migrate:down
DROP TABLE IF EXISTS orders.idempotency_keys;
DROP TABLE IF EXISTS orders.outbox;
DROP TABLE IF EXISTS orders.order_events;
DROP TABLE IF EXISTS orders.orders;
DROP SCHEMA IF EXISTS orders;
