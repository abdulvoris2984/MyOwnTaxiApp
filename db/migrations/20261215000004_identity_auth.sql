-- Фаза 4, шаг EXPAND (паттерн expand / contract, ADR 0023):
--   identity.users         — телефон в E.164, статус, имя становится необязательным (новый пользователь вводит его после входа)
--   identity.user_roles    — роли пользователя (у одного человека их может быть несколько); данные переносятся из users.role
--   identity.sessions      — сессии входа (sid в JWT), отзыв и абсолютный срок жизни 90 дней
--   identity.refresh_tokens — хеши refresh-токенов с цепочкой ротации (parent_id) для обнаружения кражи
--   identity.auth_events   — журнал событий безопасности
--   identity.driver_profiles / vehicles / driver_documents — онбординг водителя
-- Колонка users.role здесь только становится необязательной; удаляет её отдельная миграция (шаг CONTRACT).

-- migrate:up
ALTER TABLE identity.users
    ADD COLUMN phone_e164     text        CHECK (phone_e164 ~ '^\+[1-9][0-9]{6,14}$'),
    ADD COLUMN status         text        NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'blocked', 'deleted')),
    ADD COLUMN blocked_reason text,
    ADD COLUMN updated_at     timestamptz NOT NULL DEFAULT now(),
    ALTER COLUMN display_name DROP NOT NULL,
    ALTER COLUMN role DROP NOT NULL;

ALTER TABLE identity.users ADD CONSTRAINT users_phone_e164_uk UNIQUE (phone_e164);

CREATE TABLE identity.user_roles (
    user_id    uuid        NOT NULL REFERENCES identity.users (id) ON DELETE CASCADE,
    role       text        NOT NULL CHECK (role IN ('passenger', 'driver', 'admin')),
    granted_at timestamptz NOT NULL DEFAULT now(),
    granted_by uuid        REFERENCES identity.users (id) ON DELETE SET NULL,
    PRIMARY KEY (user_id, role)
);

-- Перенос данных: каждая старая роль из users.role становится строкой user_roles
INSERT INTO identity.user_roles (user_id, role, granted_at)
SELECT id, role, created_at FROM identity.users WHERE role IS NOT NULL
ON CONFLICT DO NOTHING;

CREATE TABLE identity.sessions (
    id                  uuid        PRIMARY KEY,
    user_id             uuid        NOT NULL REFERENCES identity.users (id) ON DELETE CASCADE,
    device_name         text,
    user_agent          text,
    ip                  inet,
    created_at          timestamptz NOT NULL,
    last_seen_at        timestamptz NOT NULL,
    absolute_expires_at timestamptz NOT NULL,
    revoked_at          timestamptz,
    revoke_reason       text        CHECK (revoke_reason IN ('logout', 'reuse_detected', 'admin_block', 'user_revoked'))
);

CREATE INDEX sessions_user_active_idx ON identity.sessions (user_id) WHERE revoked_at IS NULL;

CREATE TABLE identity.refresh_tokens (
    id         uuid        PRIMARY KEY,
    session_id uuid        NOT NULL REFERENCES identity.sessions (id) ON DELETE CASCADE,
    -- SHA-256 от 32 случайных байт: сам токен в базе не хранится
    token_hash bytea       NOT NULL CHECK (octet_length(token_hash) = 32),
    parent_id  uuid        REFERENCES identity.refresh_tokens (id) ON DELETE SET NULL,
    created_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    used_at    timestamptz,
    revoked_at timestamptz,
    CONSTRAINT refresh_tokens_hash_uk UNIQUE (token_hash)
);

CREATE INDEX refresh_tokens_session_idx ON identity.refresh_tokens (session_id);

CREATE TABLE identity.auth_events (
    id           bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id      uuid        REFERENCES identity.users (id) ON DELETE SET NULL,
    type         text        NOT NULL CHECK (type IN (
                     'otp_requested', 'otp_failed', 'otp_verified', 'login', 'dev_login', 'refresh',
                     'refresh_reuse_detected', 'logout', 'session_revoked', 'role_granted',
                     'driver_status_changed', 'user_blocked', 'user_unblocked'
                 )),
    phone_masked text,
    ip           inet,
    user_agent   text,
    meta         jsonb       NOT NULL DEFAULT '{}'::jsonb,
    created_at   timestamptz NOT NULL
);

CREATE INDEX auth_events_user_created_idx ON identity.auth_events (user_id, created_at DESC);

CREATE TABLE identity.driver_profiles (
    user_id              uuid        PRIMARY KEY REFERENCES identity.users (id) ON DELETE CASCADE,
    status               text        NOT NULL DEFAULT 'draft'
                         CHECK (status IN ('draft', 'pending_review', 'approved', 'rejected', 'suspended')),
    first_name           text        NOT NULL CHECK (char_length(btrim(first_name)) > 0),
    last_name            text        NOT NULL CHECK (char_length(btrim(last_name)) > 0),
    -- номер водительского удостоверения открыто не храним: только хвост для показа и HMAC для поиска дубликатов
    license_number_last4 char(4),
    license_number_hash  bytea,
    license_expires_at   date,
    reject_reason        text,
    reviewed_by          uuid        REFERENCES identity.users (id) ON DELETE SET NULL,
    reviewed_at          timestamptz,
    version              integer     NOT NULL DEFAULT 1 CHECK (version >= 1),
    created_at           timestamptz NOT NULL,
    updated_at           timestamptz NOT NULL,
    CONSTRAINT driver_profiles_license_hash_uk UNIQUE (license_number_hash)
);

CREATE INDEX driver_profiles_status_idx ON identity.driver_profiles (status, updated_at);

CREATE TABLE identity.vehicles (
    id               uuid        PRIMARY KEY,
    driver_id        uuid        NOT NULL REFERENCES identity.driver_profiles (user_id) ON DELETE CASCADE,
    make             text        NOT NULL,
    model            text        NOT NULL,
    color            text        NOT NULL,
    year             smallint    NOT NULL CHECK (year BETWEEN 1990 AND 2100),
    -- узбекский госномер латиницей без пробелов: 01A123BC или 01123ABC (ADR 0024)
    plate_normalized text        NOT NULL CHECK (plate_normalized ~ '^[0-9]{2}([A-Z][0-9]{3}[A-Z]{2}|[0-9]{3}[A-Z]{3})$'),
    plate_display    text        NOT NULL,
    seats            smallint    NOT NULL CHECK (seats BETWEEN 1 AND 20),
    vehicle_class    text        NOT NULL REFERENCES pricing.vehicle_classes (code),
    status           text        NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
    is_current       boolean     NOT NULL DEFAULT false,
    created_at       timestamptz NOT NULL,
    updated_at       timestamptz NOT NULL
);

-- Один номер — у одной активной машины; один «текущий» автомобиль у водителя
CREATE UNIQUE INDEX vehicles_plate_active_uk ON identity.vehicles (plate_normalized) WHERE status = 'active';
CREATE UNIQUE INDEX vehicles_driver_current_uk ON identity.vehicles (driver_id) WHERE is_current;

CREATE TABLE identity.driver_documents (
    id          uuid        PRIMARY KEY,
    driver_id   uuid        NOT NULL REFERENCES identity.driver_profiles (user_id) ON DELETE CASCADE,
    kind        text        NOT NULL
                CHECK (kind IN ('license_front', 'license_back', 'vehicle_registration', 'driver_photo')),
    storage_key text        NOT NULL,
    mime_type   text        NOT NULL CHECK (mime_type IN ('image/jpeg', 'image/png', 'application/pdf')),
    size_bytes  integer     NOT NULL CHECK (size_bytes > 0),
    sha256      bytea       NOT NULL CHECK (octet_length(sha256) = 32),
    status      text        NOT NULL DEFAULT 'uploaded' CHECK (status IN ('uploaded', 'accepted', 'rejected')),
    expires_at  date,
    uploaded_at timestamptz NOT NULL,
    reviewed_at timestamptz
);

CREATE INDEX driver_documents_driver_idx ON identity.driver_documents (driver_id, kind, uploaded_at DESC);

-- migrate:down
DROP TABLE IF EXISTS identity.driver_documents;
DROP TABLE IF EXISTS identity.vehicles;
DROP TABLE IF EXISTS identity.driver_profiles;
DROP TABLE IF EXISTS identity.auth_events;
DROP TABLE IF EXISTS identity.refresh_tokens;
DROP TABLE IF EXISTS identity.sessions;
-- Вернуть users.role из user_roles (берём «старшую» роль), затем удалить новую таблицу
UPDATE identity.users u SET role = r.role
FROM (
    SELECT DISTINCT ON (user_id) user_id, role
    FROM identity.user_roles
    ORDER BY user_id, CASE role WHEN 'admin' THEN 1 WHEN 'driver' THEN 2 ELSE 3 END
) r
WHERE r.user_id = u.id AND u.role IS NULL;
UPDATE identity.users SET role = 'passenger' WHERE role IS NULL;
UPDATE identity.users SET display_name = 'Без имени' WHERE display_name IS NULL;
DROP TABLE IF EXISTS identity.user_roles;
ALTER TABLE identity.users DROP CONSTRAINT IF EXISTS users_phone_e164_uk;
ALTER TABLE identity.users
    DROP COLUMN IF EXISTS phone_e164,
    DROP COLUMN IF EXISTS status,
    DROP COLUMN IF EXISTS blocked_reason,
    DROP COLUMN IF EXISTS updated_at,
    ALTER COLUMN display_name SET NOT NULL,
    ALTER COLUMN role SET NOT NULL;
