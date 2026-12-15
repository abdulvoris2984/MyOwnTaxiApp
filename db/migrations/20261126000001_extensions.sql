-- Расширения PostgreSQL, нужные проекту.
-- postgis            — пространственные типы и функции (точки, полигоны, расстояния)
-- pg_stat_statements — статистика запросов: главный инструмент поиска медленного SQL
-- citext             — текст без учёта регистра (пригодится для email и кодов промокодов)
-- btree_gist         — обычные сравнения в GiST-индексах (нужно для exclusion constraint тарифов в Фазе 3)

-- migrate:up
CREATE EXTENSION IF NOT EXISTS postgis;
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS btree_gist;

-- migrate:down
-- postgis намеренно не удаляем: образ postgis/postgis ставит его вместе с зависимыми расширениями,
-- и удаление сломало бы их. Откатываем только то, что добавили сами.
DROP EXTENSION IF EXISTS btree_gist;
DROP EXTENSION IF EXISTS citext;
DROP EXTENSION IF EXISTS pg_stat_statements;
