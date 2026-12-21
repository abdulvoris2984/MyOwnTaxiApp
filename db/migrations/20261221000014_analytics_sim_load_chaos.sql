-- migrate:up
-- Фаза 13: журналы прогонов симуляции города, нагрузочных тестов и хаос-экспериментов

CREATE TABLE analytics.sim_runs (
  id uuid PRIMARY KEY,
  scenario text NOT NULL,
  seed integer NOT NULL,
  speed numeric(6,2) NOT NULL DEFAULT 1,
  sim_duration_s integer NOT NULL,
  recording_path text,
  metrics jsonb NOT NULL DEFAULT '{}'::jsonb,
  git_sha text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX sim_runs_created_idx ON analytics.sim_runs (created_at DESC);

CREATE TABLE analytics.load_test_runs (
  id uuid PRIMARY KEY,
  scenario text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('smoke', 'load', 'stress', 'spike', 'soak')),
  params jsonb NOT NULL DEFAULT '{}'::jsonb,
  git_sha text,
  started_at timestamptz NOT NULL DEFAULT now(),
  duration_s integer NOT NULL DEFAULT 0,
  results jsonb NOT NULL DEFAULT '{}'::jsonb,
  thresholds_passed boolean NOT NULL DEFAULT true,
  notes text
);

CREATE INDEX load_test_runs_started_idx ON analytics.load_test_runs (started_at DESC);

CREATE TABLE analytics.chaos_experiments (
  id uuid PRIMARY KEY,
  name text NOT NULL,
  hypothesis text NOT NULL,
  fault jsonb NOT NULL DEFAULT '{}'::jsonb,
  started_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz,
  steady_state_before jsonb NOT NULL DEFAULT '{}'::jsonb,
  observed jsonb NOT NULL DEFAULT '{}'::jsonb,
  invariants_ok boolean NOT NULL DEFAULT true,
  outcome text NOT NULL CHECK (outcome IN ('confirmed', 'refuted', 'inconclusive')),
  findings text
);

CREATE INDEX chaos_experiments_started_idx ON analytics.chaos_experiments (started_at DESC);

-- migrate:down
DROP TABLE IF EXISTS analytics.chaos_experiments;
DROP TABLE IF EXISTS analytics.load_test_runs;
DROP TABLE IF EXISTS analytics.sim_runs;
