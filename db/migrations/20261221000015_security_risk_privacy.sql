-- migrate:up
-- Фаза 14: журнал действий админов (append-only), антифрод (risk) и приватность (privacy)

CREATE SCHEMA IF NOT EXISTS risk;
CREATE SCHEMA IF NOT EXISTS privacy;

CREATE TABLE ops.admin_audit (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  admin_id uuid REFERENCES identity.users(id),
  action text NOT NULL,
  target_type text NOT NULL,
  target_id text NOT NULL,
  before_state jsonb,
  after_state jsonb,
  reason text,
  ip text,
  trace_id text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX admin_audit_created_idx ON ops.admin_audit (created_at DESC);
CREATE INDEX admin_audit_target_idx ON ops.admin_audit (target_type, target_id);

-- Защита неизменяемости журнала действий администраторов (append-only)
CREATE OR REPLACE FUNCTION ops.prevent_audit_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'ops.admin_audit is append-only (UPDATE/DELETE forbidden)';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_admin_audit_immutable
  BEFORE UPDATE OR DELETE ON ops.admin_audit
  FOR EACH ROW EXECUTE FUNCTION ops.prevent_audit_mutation();

-- Антифрод: сигналы, кейсы ручного разбора и отпечатки устройств
CREATE TABLE risk.signals (
  id uuid PRIMARY KEY,
  subject_type text NOT NULL CHECK (subject_type IN ('user', 'driver', 'pair', 'device')),
  subject_id text NOT NULL,
  rule text NOT NULL,
  weight real NOT NULL,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX risk_signals_subject_idx ON risk.signals (subject_type, subject_id, created_at DESC);

CREATE TABLE risk.cases (
  id uuid PRIMARY KEY,
  subject_type text NOT NULL CHECK (subject_type IN ('user', 'driver', 'pair', 'device')),
  subject_id text NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'in_review', 'resolved')),
  risk_score real NOT NULL DEFAULT 0,
  action_taken text,
  verdict text CHECK (verdict IN ('fraud', 'legit', 'unclear')),
  assigned_to uuid REFERENCES identity.users(id),
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz
);

CREATE INDEX risk_cases_status_idx ON risk.cases (status, created_at DESC);

CREATE TABLE risk.device_fingerprints (
  user_id uuid NOT NULL REFERENCES identity.users(id) ON DELETE CASCADE,
  fingerprint_hash text NOT NULL,
  first_seen timestamptz NOT NULL DEFAULT now(),
  last_seen timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, fingerprint_hash)
);

CREATE INDEX risk_fingerprints_hash_idx ON risk.device_fingerprints (fingerprint_hash);

-- Приватность: экспорт персональных данных и отложенное удаление аккаунта
CREATE TABLE privacy.deletion_requests (
  user_id uuid PRIMARY KEY REFERENCES identity.users(id) ON DELETE CASCADE,
  requested_at timestamptz NOT NULL DEFAULT now(),
  scheduled_for timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'cancelled', 'completed')),
  completed_at timestamptz
);

CREATE TABLE privacy.data_exports (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES identity.users(id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'ready' CHECK (status IN ('pending', 'ready', 'expired')),
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX privacy_exports_user_idx ON privacy.data_exports (user_id, created_at DESC);

-- migrate:down
DROP TABLE IF EXISTS privacy.data_exports;
DROP TABLE IF EXISTS privacy.deletion_requests;
DROP TABLE IF EXISTS risk.device_fingerprints;
DROP TABLE IF EXISTS risk.cases;
DROP TABLE IF EXISTS risk.signals;
DROP TRIGGER IF EXISTS trg_admin_audit_immutable ON ops.admin_audit;
DROP FUNCTION IF EXISTS ops.prevent_audit_mutation();
DROP TABLE IF EXISTS ops.admin_audit;
DROP SCHEMA IF EXISTS privacy;
DROP SCHEMA IF EXISTS risk;
