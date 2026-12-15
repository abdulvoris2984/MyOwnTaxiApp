-- Минимальная таблица пользователей для Фаз 2–3 (dev-аутентификация через X-Dev-User-Id).
-- В Фазе 4 расширим её отдельной миграцией: телефон, статусы, профили водителей и сессии.

-- migrate:up
CREATE TABLE identity.users (
    id           uuid        PRIMARY KEY,
    display_name text        NOT NULL CHECK (char_length(btrim(display_name)) > 0),
    role         text        NOT NULL CHECK (role IN ('passenger', 'driver', 'admin')),
    created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX users_role_idx ON identity.users (role);

-- migrate:down
DROP TABLE IF EXISTS identity.users;
