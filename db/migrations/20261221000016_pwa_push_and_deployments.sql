-- migrate:up
-- Фаза 15: Web Push подписки, журнал деплоев и минимальные версии клиентов (426 Upgrade Required)

CREATE TABLE realtime.push_subscriptions (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES identity.users(id) ON DELETE CASCADE,
  ns text NOT NULL CHECK (ns IN ('passenger', 'driver')),
  endpoint text NOT NULL UNIQUE,
  p256dh text NOT NULL,
  auth text NOT NULL,
  user_agent text,
  failures smallint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_success_at timestamptz,
  expired_at timestamptz
);

CREATE INDEX push_subs_user_ns_active_idx
  ON realtime.push_subscriptions (user_id, ns)
  WHERE expired_at IS NULL;

CREATE TABLE ops.deployments (
  id uuid PRIMARY KEY,
  version text NOT NULL,
  git_sha text NOT NULL,
  environment text NOT NULL CHECK (environment IN ('staging', 'production')),
  status text NOT NULL CHECK (status IN ('running', 'succeeded', 'rolled_back', 'failed')),
  migrations_applied text[] NOT NULL DEFAULT '{}'::text[],
  smoke_result jsonb,
  triggered_by text,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);

CREATE TABLE ops.client_versions (
  app text PRIMARY KEY CHECK (app IN ('passenger', 'driver')),
  min_supported text NOT NULL,
  latest text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO ops.client_versions (app, min_supported, latest)
VALUES ('passenger', '1.0.0', '1.0.0'), ('driver', '1.0.0', '1.0.0')
ON CONFLICT (app) DO NOTHING;

-- migrate:down
DROP TABLE IF EXISTS ops.client_versions;
DROP TABLE IF EXISTS ops.deployments;
DROP TABLE IF EXISTS realtime.push_subscriptions;
