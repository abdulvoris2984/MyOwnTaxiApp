-- Фаза 5: реалтайм-транспорт, долговременные уведомления и журнал рассылок админа.
-- Паттерн «надёжный ящик + реалтайм-подсказка»:
--   уведомление сначала сохраняется в PostgreSQL (источник истины, ADR 0002),
--   затем публикуется через Redis Streams + Socket.IO; при потере WS ничего не пропадает.

-- migrate:up
CREATE SCHEMA IF NOT EXISTS realtime;

CREATE TABLE realtime.notifications (
    id         uuid        PRIMARY KEY,
    user_id    uuid        NOT NULL REFERENCES identity.users (id) ON DELETE CASCADE,
    ns         text        NOT NULL CHECK (ns IN ('passenger', 'driver', 'admin')),
    kind       text        NOT NULL,
    title      text        NOT NULL,
    body       text        NOT NULL,
    payload    jsonb       NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    read_at    timestamptz
);

-- Лента уведомлений пользователя в конкретном приложении (cursor pagination по created_at DESC, id DESC)
CREATE INDEX notifications_user_ns_created_idx
    ON realtime.notifications (user_id, ns, created_at DESC, id DESC);

-- Быстрый подсчёт непрочитанных для колокольчика и snapshot
CREATE INDEX notifications_user_ns_unread_idx
    ON realtime.notifications (user_id, ns)
    WHERE read_at IS NULL;

CREATE TABLE realtime.broadcasts (
    id               uuid        PRIMARY KEY,
    author_id        uuid        NOT NULL REFERENCES identity.users (id) ON DELETE RESTRICT,
    audience         text        NOT NULL CHECK (audience IN ('all', 'drivers', 'passengers')),
    level            text        NOT NULL DEFAULT 'info' CHECK (level IN ('info', 'warning')),
    text             text        NOT NULL,
    created_at       timestamptz NOT NULL DEFAULT now(),
    recipients_count integer     NOT NULL DEFAULT 0 CHECK (recipients_count >= 0)
);

CREATE INDEX broadcasts_created_idx ON realtime.broadcasts (created_at DESC);

-- migrate:down
DROP TABLE IF EXISTS realtime.broadcasts;
DROP TABLE IF EXISTS realtime.notifications;
DROP SCHEMA IF EXISTS realtime;
