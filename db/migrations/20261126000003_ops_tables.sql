-- Служебные таблицы модуля ops.

-- migrate:up

-- Журнал запусков API. Если у записи нет stopped_at — процесс умер аварийно (не через graceful shutdown).
CREATE TABLE ops.boot_log (
    id          uuid        PRIMARY KEY,              -- UUIDv7 из приложения
    instance_id text        NOT NULL,                 -- api-1, api-2 …
    version     text        NOT NULL,                 -- версия из package.json
    git_sha     text,                                 -- коммит сборки (если известен)
    started_at  timestamptz NOT NULL DEFAULT now(),
    stopped_at  timestamptz,                          -- заполняется при корректной остановке
    stop_reason text                                  -- SIGINT, SIGTERM, fatal: …
);
CREATE INDEX boot_log_instance_started_idx ON ops.boot_log (instance_id, started_at DESC);

-- Фича-флаги: переключатели поведения без передеплоя.
CREATE TABLE ops.feature_flags (
    key         text        PRIMARY KEY CHECK (key ~ '^[a-z0-9_.]+$'),
    enabled     boolean     NOT NULL DEFAULT false,
    payload     jsonb       NOT NULL DEFAULT '{}'::jsonb,
    description text,
    updated_at  timestamptz NOT NULL DEFAULT now()
);

-- migrate:down
DROP TABLE IF EXISTS ops.feature_flags;
DROP TABLE IF EXISTS ops.boot_log;
