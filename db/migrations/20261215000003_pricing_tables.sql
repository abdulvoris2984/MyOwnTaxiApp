-- Таблицы модуля pricing (Фаза 3):
--   pricing.vehicle_classes — классы автомобилей («Эконом», «Комфорт», «Бизнес», «Минивэн XL»)
--   pricing.tariffs         — неизменяемые версии тарифов с запретом пересечения периодов (EXCLUDE USING gist)
--   pricing.time_factors    — коэффициенты ETA по локальному времени и дням недели зоны обслуживания
--   pricing.zone_surcharges — геозоны фиксированных доплат (аэропорт, вокзал)
--   pricing.fare_quotes     — выданные предложения цены (quote) со сроком жизни и снимком маршрута

-- migrate:up
CREATE TABLE pricing.vehicle_classes (
    code       text     PRIMARY KEY CHECK (code ~ '^[a-z0-9_]+$'),
    title      text     NOT NULL,
    seats      smallint NOT NULL CHECK (seats BETWEEN 1 AND 20),
    sort_order smallint NOT NULL,
    is_active  boolean  NOT NULL DEFAULT true
);

CREATE TABLE pricing.tariffs (
    id                  uuid        PRIMARY KEY,
    service_area_id     uuid        NOT NULL REFERENCES geo.service_areas (id) ON DELETE CASCADE,
    vehicle_class       text        NOT NULL REFERENCES pricing.vehicle_classes (code),
    version             integer     NOT NULL CHECK (version >= 1),
    currency            char(3)     NOT NULL,
    base_fare_minor     bigint      NOT NULL CHECK (base_fare_minor >= 0),
    per_km_minor        bigint      NOT NULL CHECK (per_km_minor >= 0),
    per_min_minor       bigint      NOT NULL CHECK (per_min_minor >= 0),
    min_fare_minor      bigint      NOT NULL CHECK (min_fare_minor >= 0),
    rounding_step_minor bigint      NOT NULL DEFAULT 100 CHECK (rounding_step_minor >= 1),
    free_waiting_s      integer     NOT NULL DEFAULT 180 CHECK (free_waiting_s >= 0),
    waiting_per_min_minor bigint    NOT NULL DEFAULT 0 CHECK (waiting_per_min_minor >= 0),
    cancel_fee_minor    bigint      NOT NULL DEFAULT 0 CHECK (cancel_fee_minor >= 0),
    valid_from          timestamptz NOT NULL,
    valid_to            timestamptz,
    created_at          timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT tariffs_area_class_version_uk UNIQUE (service_area_id, vehicle_class, version),
    CONSTRAINT tariffs_valid_period_chk CHECK (valid_to IS NULL OR valid_to > valid_from),
    -- База сама гарантирует, что у одного класса в одной зоне никогда нет двух пересекающихся версий тарифа
    CONSTRAINT tariffs_no_overlap_excl EXCLUDE USING gist (
        service_area_id WITH =,
        vehicle_class WITH =,
        tstzrange(valid_from, valid_to, '[)') WITH &&
    )
);

CREATE TABLE pricing.time_factors (
    id              uuid         PRIMARY KEY,
    service_area_id uuid         NOT NULL REFERENCES geo.service_areas (id) ON DELETE CASCADE,
    -- Битовая маска дней недели: бит 0 (1) = Пн, бит 1 (2) = Вт, …, бит 6 (64) = Вс; Пн–Пт = 31, Сб–Вс = 96, все = 127
    days_mask       smallint     NOT NULL CHECK (days_mask > 0 AND days_mask < 128),
    start_local     time         NOT NULL,
    end_local       time         NOT NULL,
    eta_factor      numeric(4,2) NOT NULL CHECK (eta_factor >= 0.50 AND eta_factor <= 3.00),
    priority        smallint     NOT NULL DEFAULT 0,
    label           text
);

CREATE INDEX time_factors_area_idx ON pricing.time_factors (service_area_id, priority DESC);

CREATE TABLE pricing.zone_surcharges (
    id              uuid                         PRIMARY KEY,
    service_area_id uuid                         NOT NULL REFERENCES geo.service_areas (id) ON DELETE CASCADE,
    name            text                         NOT NULL,
    zone            geometry(MultiPolygon, 4326) NOT NULL CHECK (ST_IsValid(zone)),
    applies_to      text                         NOT NULL CHECK (applies_to IN ('pickup', 'dropoff', 'both')),
    amount_minor    bigint                       NOT NULL CHECK (amount_minor >= 0),
    is_active       boolean                      NOT NULL DEFAULT true
);

CREATE INDEX zone_surcharges_zone_gix ON pricing.zone_surcharges USING gist (zone);

CREATE TABLE pricing.fare_quotes (
    id               uuid                   PRIMARY KEY,
    quote_group_id   uuid                   NOT NULL,
    user_id          uuid                   NOT NULL REFERENCES identity.users (id) ON DELETE CASCADE,
    service_area_id  uuid                   NOT NULL REFERENCES geo.service_areas (id),
    vehicle_class    text                   NOT NULL REFERENCES pricing.vehicle_classes (code),
    tariff_id        uuid                   NOT NULL REFERENCES pricing.tariffs (id),
    pickup           geography(Point, 4326) NOT NULL,
    dropoff          geography(Point, 4326) NOT NULL,
    pickup_snapped   geography(Point, 4326) NOT NULL,
    dropoff_snapped  geography(Point, 4326) NOT NULL,
    pickup_title     text,
    dropoff_title    text,
    route_distance_m integer                NOT NULL CHECK (route_distance_m >= 0),
    route_duration_s integer                NOT NULL CHECK (route_duration_s >= 0),
    eta_factor       numeric(4,2)           NOT NULL,
    route_polyline6  text                   NOT NULL,
    surge_multiplier numeric(4,2)           NOT NULL DEFAULT 1.00,
    price_minor      bigint                 NOT NULL CHECK (price_minor >= 0),
    currency         char(3)                NOT NULL,
    breakdown        jsonb                  NOT NULL,
    approximate      boolean                NOT NULL DEFAULT false,
    created_at       timestamptz            NOT NULL DEFAULT now(),
    expires_at       timestamptz            NOT NULL,
    consumed_at      timestamptz
);

CREATE INDEX fare_quotes_user_created_idx ON pricing.fare_quotes (user_id, created_at DESC);
CREATE INDEX fare_quotes_group_idx ON pricing.fare_quotes (quote_group_id);
CREATE INDEX fare_quotes_active_idx ON pricing.fare_quotes (id) WHERE consumed_at IS NULL;

-- migrate:down
DROP TABLE IF EXISTS pricing.fare_quotes;
DROP TABLE IF EXISTS pricing.zone_surcharges;
DROP TABLE IF EXISTS pricing.time_factors;
DROP TABLE IF EXISTS pricing.tariffs;
DROP TABLE IF EXISTS pricing.vehicle_classes;
