-- Фаза 6: трекинг водителей — смены, журнал статусов и партиционированная история координат.
-- Партиционирование по диапазону recorded_at (суточные партиции) даёт:
--   1) partition pruning при выборке трека за день/час;
--   2) мгновенное удаление старых данных через DETACH + DROP PARTITION без VACUUM;
--   3) крошечный BRIN-индекс по времени вставки + B-tree (driver_id, recorded_at).

-- migrate:up
CREATE SCHEMA IF NOT EXISTS tracking;

CREATE TABLE tracking.driver_shifts (
    id                uuid                   PRIMARY KEY,
    driver_id         uuid                   NOT NULL REFERENCES identity.driver_profiles (user_id) ON DELETE CASCADE,
    vehicle_id        uuid                   NOT NULL REFERENCES identity.vehicles (id) ON DELETE RESTRICT,
    vehicle_class     text                   NOT NULL,
    service_area_id   uuid                   NOT NULL REFERENCES geo.service_areas (id) ON DELETE RESTRICT,
    started_at        timestamptz            NOT NULL DEFAULT now(),
    ended_at          timestamptz,
    end_reason        text                   CHECK (
        end_reason IS NULL OR end_reason IN ('manual', 'stale_timeout', 'admin', 'recovered', 'device_replaced', 'left_area')
    ),
    start_location    geography(Point, 4326) NOT NULL,
    end_location      geography(Point, 4326),
    device_session_id uuid                   NOT NULL,
    online_seconds    integer                CHECK (online_seconds IS NULL OR online_seconds >= 0)
);

-- База гарантирует инвариант: у водителя не может быть двух открытых смен одновременно
CREATE UNIQUE INDEX driver_shifts_one_open_uidx
    ON tracking.driver_shifts (driver_id)
    WHERE ended_at IS NULL;

CREATE INDEX driver_shifts_driver_started_idx
    ON tracking.driver_shifts (driver_id, started_at DESC);

CREATE TABLE tracking.driver_status_events (
    id          bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    driver_id   uuid        NOT NULL REFERENCES identity.driver_profiles (user_id) ON DELETE CASCADE,
    shift_id    uuid        REFERENCES tracking.driver_shifts (id) ON DELETE SET NULL,
    from_status text        NOT NULL,
    to_status   text        NOT NULL,
    reason      text        NOT NULL,
    at          timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX driver_status_events_driver_at_idx
    ON tracking.driver_status_events (driver_id, at DESC);

CREATE TABLE tracking.location_points (
    driver_id         uuid                   NOT NULL,
    recorded_at       timestamptz            NOT NULL,
    received_at       timestamptz            NOT NULL DEFAULT now(),
    shift_id          uuid                   NOT NULL,
    order_id          uuid,
    location          geography(Point, 4326) NOT NULL,
    filtered_location geography(Point, 4326),
    accuracy_m        real                   NOT NULL,
    speed_mps         real,
    heading_deg       real,
    source            text                   NOT NULL DEFAULT 'gps' CHECK (source IN ('gps', 'sim', 'manual')),
    flags             smallint               NOT NULL DEFAULT 0,
    device_seq        integer                NOT NULL,
    PRIMARY KEY (driver_id, recorded_at, device_seq)
) PARTITION BY RANGE (recorded_at);

-- Индексы, автоматически наследуемые всеми будущими суточными партициями
CREATE INDEX location_points_recorded_brin_idx
    ON tracking.location_points USING brin (recorded_at);

CREATE INDEX location_points_driver_recorded_idx
    ON tracking.location_points (driver_id, recorded_at DESC);

-- Создаём партиции на вчера, сегодня и 3 дня вперёд + DEFAULT-страховку
DO $$
DECLARE
    d date;
    p_name text;
    p_from timestamptz;
    p_to timestamptz;
BEGIN
    FOR i IN -1..3 LOOP
        d := (current_date + i);
        p_name := format('location_points_%s', to_char(d, 'YYYYMMDD'));
        p_from := (d::timestamp AT TIME ZONE 'UTC');
        p_to := ((d + 1)::timestamp AT TIME ZONE 'UTC');
        EXECUTE format(
            'CREATE TABLE IF NOT EXISTS tracking.%I PARTITION OF tracking.location_points FOR VALUES FROM (%L) TO (%L)',
            p_name, p_from, p_to
        );
    END LOOP;
END $$;

CREATE TABLE IF NOT EXISTS tracking.location_points_default
    PARTITION OF tracking.location_points DEFAULT;

-- migrate:down
DROP TABLE IF EXISTS tracking.location_points;
DROP TABLE IF EXISTS tracking.driver_status_events;
DROP TABLE IF EXISTS tracking.driver_shifts;
DROP SCHEMA IF EXISTS tracking;
