-- Job queue (leases, fencing, backoff, dead-letter).
CREATE TABLE jobs (
  id bigserial PRIMARY KEY,
  kind text NOT NULL,
  payload jsonb NOT NULL,
  idempotency_key text NOT NULL UNIQUE,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'dead')),
  attempts int NOT NULL DEFAULT 0,
  max_attempts int NOT NULL,
  run_at timestamptz NOT NULL DEFAULT now(),
  locked_by text,
  lease_until timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX jobs_ready ON jobs (run_at, id) WHERE status = 'queued';

-- HighLevel users of a sub-account, with the attributes policies can reference.
-- role is synced from HighLevel; teams and attrs are set by an admin here.
CREATE TABLE users (
  location_id text NOT NULL,
  user_id text NOT NULL,
  name text NOT NULL DEFAULT '',
  role text NOT NULL,
  teams text[] NOT NULL DEFAULT '{}',
  attrs jsonb NOT NULL DEFAULT '{}',
  synced_at timestamptz,
  PRIMARY KEY (location_id, user_id)
);

-- Per-user access tokens for the enforcing proxy. Only a SHA-256 hash is stored.
CREATE TABLE api_tokens (
  id uuid PRIMARY KEY,
  location_id text NOT NULL,
  user_id text NOT NULL,
  token_hash text NOT NULL UNIQUE,
  label text,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  last_used_at timestamptz,
  FOREIGN KEY (location_id, user_id) REFERENCES users (location_id, user_id)
);

-- Versioned, immutable policy documents. One published version per object at a time.
CREATE TABLE policies (
  id uuid PRIMARY KEY,
  location_id text NOT NULL,
  object_key text NOT NULL,
  version int NOT NULL,
  doc jsonb NOT NULL,
  status text NOT NULL CHECK (status IN ('draft', 'published', 'archived')),
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz,
  UNIQUE (location_id, object_key, version)
);
CREATE UNIQUE INDEX one_published_policy ON policies (location_id, object_key) WHERE status = 'published';

-- Every decision on a single record, every write, and one row per list request.
CREATE TABLE decisions (
  id bigserial PRIMARY KEY,
  location_id text NOT NULL,
  object_key text NOT NULL,
  record_id text,
  user_id text NOT NULL,
  action text NOT NULL,
  allowed boolean NOT NULL,
  rule_id text,
  reason text NOT NULL,
  policy_version int,
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX decisions_recent ON decisions (location_id, object_key, at DESC);

-- "What would change if I publish this draft?" Run as a resumable job over every record and user.
CREATE TABLE simulations (
  id uuid PRIMARY KEY,
  policy_id uuid NOT NULL REFERENCES policies(id),
  status text NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed')),
  page int NOT NULL DEFAULT 1,
  records_scanned int NOT NULL DEFAULT 0,
  totals jsonb NOT NULL DEFAULT '{}',
  examples jsonb NOT NULL DEFAULT '[]',
  error text,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);

CREATE TABLE audit_log (
  id bigserial PRIMARY KEY,
  location_id text,
  action text NOT NULL,
  actor text NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}',
  at timestamptz NOT NULL DEFAULT now()
);

-- Sandbox HighLevel (sandbox mode only).
CREATE TABLE sbx_users (location_id text NOT NULL, id text NOT NULL, name text NOT NULL, role text NOT NULL, PRIMARY KEY (location_id, id));
CREATE TABLE sbx_records (
  location_id text NOT NULL, object_key text NOT NULL, id text NOT NULL,
  owner text[] NOT NULL DEFAULT '{}', followers text[] NOT NULL DEFAULT '{}', properties jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (location_id, object_key, id)
);
