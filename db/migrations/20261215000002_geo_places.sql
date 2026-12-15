-- Таблицы геокодинга и пользовательских мест (Фаза 2):
--   geo.places          — канонический реестр мест, выбранных из геокодера или на карте
--   geo.saved_places    — «Дом», «Работа» (по одному на пользователя) и «Избранное»
--   geo.recent_places   — последние использованные точки подачи/назначения со счётчиком
--   geo.search_feedback — телеметрия сессий поиска для расчёта MRR (качество ранжирования)

-- migrate:up
CREATE TABLE geo.places (
    id           uuid                   PRIMARY KEY,
    provider     text                   NOT NULL CHECK (provider IN ('photon', 'nominatim', 'manual')),
    provider_ref text                   NOT NULL,
    title        text                   NOT NULL,
    subtitle     text,
    address      jsonb                  NOT NULL DEFAULT '{}'::jsonb,
    category     text                   NOT NULL CHECK (category IN ('house', 'street', 'poi', 'locality')),
    location     geography(Point, 4326) NOT NULL,
    created_at   timestamptz            NOT NULL DEFAULT now(),
    updated_at   timestamptz            NOT NULL DEFAULT now(),
    CONSTRAINT places_provider_ref_uk UNIQUE (provider, provider_ref)
);

CREATE INDEX places_location_gix ON geo.places USING gist (location);

-- Межмодульный FK на identity.users — осознанный компромисс монолита (см. ADR 0012).
CREATE TABLE geo.saved_places (
    id             uuid                   PRIMARY KEY,
    user_id        uuid                   NOT NULL REFERENCES identity.users (id) ON DELETE CASCADE,
    kind           text                   NOT NULL CHECK (kind IN ('home', 'work', 'favorite')),
    label          text                   CHECK (label IS NULL OR char_length(label) <= 80),
    place_id       uuid                   REFERENCES geo.places (id) ON DELETE SET NULL,
    title          text                   NOT NULL,
    subtitle       text,
    location       geography(Point, 4326) NOT NULL,
    entrance       text                   CHECK (entrance IS NULL OR char_length(entrance) <= 40),
    driver_comment text                   CHECK (driver_comment IS NULL OR char_length(driver_comment) <= 300),
    created_at     timestamptz            NOT NULL DEFAULT now(),
    updated_at     timestamptz            NOT NULL DEFAULT now()
);

-- Частичный уникальный индекс: «Дом» и «Работа» — максимум по одному, «Избранное» — без ограничений
CREATE UNIQUE INDEX saved_places_user_singleton_kind_uidx
    ON geo.saved_places (user_id, kind)
    WHERE kind IN ('home', 'work');

CREATE INDEX saved_places_user_created_idx ON geo.saved_places (user_id, created_at DESC);

CREATE TABLE geo.recent_places (
    user_id      uuid                   NOT NULL REFERENCES identity.users (id) ON DELETE CASCADE,
    place_key    text                   NOT NULL,
    role         text                   NOT NULL CHECK (role IN ('pickup', 'dropoff')),
    title        text                   NOT NULL,
    subtitle     text,
    location     geography(Point, 4326) NOT NULL,
    use_count    integer                NOT NULL DEFAULT 1 CHECK (use_count >= 1),
    last_used_at timestamptz            NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, place_key, role)
);

CREATE INDEX recent_places_user_role_used_idx ON geo.recent_places (user_id, role, last_used_at DESC);

-- Внутренняя таблица аналитики качества поиска: наружу id не уходит, поэтому bigint identity (ADR 0004)
CREATE TABLE geo.search_feedback (
    id            bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    session_id    uuid        NOT NULL,
    user_id       uuid        NOT NULL REFERENCES identity.users (id) ON DELETE CASCADE,
    query_norm    text        NOT NULL,
    provider      text        NOT NULL,
    result_count  smallint    NOT NULL CHECK (result_count >= 0),
    selected_rank smallint    CHECK (selected_rank IS NULL OR selected_rank >= 1),
    latency_ms    integer     NOT NULL CHECK (latency_ms >= 0),
    created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX search_feedback_created_idx ON geo.search_feedback (created_at DESC);

-- migrate:down
DROP TABLE IF EXISTS geo.search_feedback;
DROP TABLE IF EXISTS geo.recent_places;
DROP TABLE IF EXISTS geo.saved_places;
DROP TABLE IF EXISTS geo.places;
