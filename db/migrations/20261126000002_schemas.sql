-- Схема PostgreSQL на каждый модуль монолита: модуль владеет только своими таблицами.
-- Остальные схемы (realtime, risk, privacy, analytics, surge, ledger) появятся в своих фазах.

-- migrate:up
CREATE SCHEMA IF NOT EXISTS identity;
CREATE SCHEMA IF NOT EXISTS geo;
CREATE SCHEMA IF NOT EXISTS pricing;
CREATE SCHEMA IF NOT EXISTS orders;
CREATE SCHEMA IF NOT EXISTS dispatch;
CREATE SCHEMA IF NOT EXISTS tracking;
CREATE SCHEMA IF NOT EXISTS payments;
CREATE SCHEMA IF NOT EXISTS ops;

-- migrate:down
-- Без CASCADE: если в схеме остались таблицы, откат остановится, а не удалит данные молча.
DROP SCHEMA IF EXISTS ops;
DROP SCHEMA IF EXISTS payments;
DROP SCHEMA IF EXISTS tracking;
DROP SCHEMA IF EXISTS dispatch;
DROP SCHEMA IF EXISTS orders;
DROP SCHEMA IF EXISTS pricing;
DROP SCHEMA IF EXISTS geo;
DROP SCHEMA IF EXISTS identity;
