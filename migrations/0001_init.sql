-- StratChat V1 initial D1 schema

CREATE TABLE IF NOT EXISTS users (
  user_id       TEXT PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,
  handle        TEXT UNIQUE,
  display_name  TEXT,
  avatar_url    TEXT,
  created_at    INTEGER NOT NULL,
  last_login_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  session_id         TEXT PRIMARY KEY,
  user_id            TEXT NOT NULL REFERENCES users (user_id) ON DELETE CASCADE,
  device_id          TEXT NOT NULL,
  platform           TEXT NOT NULL DEFAULT 'unknown',
  device_name        TEXT,
  refresh_token_hash TEXT NOT NULL,
  apns_token         TEXT,
  apns_env           TEXT,
  expires_at         INTEGER NOT NULL,
  revoked_at         INTEGER,
  created_at         INTEGER NOT NULL,
  last_seen          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions (user_id) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_sessions_refresh ON sessions (refresh_token_hash);

CREATE TABLE IF NOT EXISTS email_otps (
  otp_id     TEXT PRIMARY KEY,
  email      TEXT NOT NULL,
  code_hash  TEXT NOT NULL,
  attempts   INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_email_otps_email ON email_otps (email, created_at);
CREATE INDEX IF NOT EXISTS idx_email_otps_expiry ON email_otps (expires_at);

-- Friendships: one directed row per requester -> addressee for pending/rejected,
-- or symmetric pair query via (requester_id, addressee_id).
CREATE TABLE IF NOT EXISTS friendships (
  friendship_id TEXT PRIMARY KEY,
  requester_id  TEXT NOT NULL REFERENCES users (user_id) ON DELETE CASCADE,
  addressee_id  TEXT NOT NULL REFERENCES users (user_id) ON DELETE CASCADE,
  pair_key      TEXT NOT NULL UNIQUE, -- min(u1, u2) || ':' || max(u1, u2)
  status        TEXT NOT NULL,        -- 'pending' | 'accepted' | 'rejected' | 'blocked'
  note          TEXT,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_friendships_requester ON friendships (requester_id, status);
CREATE INDEX IF NOT EXISTS idx_friendships_addressee ON friendships (addressee_id, status);

CREATE TABLE IF NOT EXISTS conversations (
  conversation_id TEXT PRIMARY KEY,
  type            TEXT NOT NULL,      -- 'dm_human' | 'dm_agent' | 'group'
  dm_key          TEXT UNIQUE,        -- unique key for dm_human or dm_agent
  title           TEXT,
  avatar_url      TEXT,
  created_by      TEXT NOT NULL REFERENCES users (user_id),
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS conversation_members (
  conversation_id TEXT NOT NULL REFERENCES conversations (conversation_id) ON DELETE CASCADE,
  principal_id    TEXT NOT NULL,
  principal_type  TEXT NOT NULL,      -- 'user' | 'agent'
  role            TEXT NOT NULL DEFAULT 'member', -- 'owner' | 'admin' | 'member'
  joined_at       INTEGER NOT NULL,
  last_read_seq   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (conversation_id, principal_id)
);
CREATE INDEX IF NOT EXISTS idx_conv_members_principal ON conversation_members (principal_id, principal_type);

-- M2/M3 tables prepared in V1 baseline schema
CREATE TABLE IF NOT EXISTS agents (
  agent_id           TEXT PRIMARY KEY,
  owner_user_id      TEXT NOT NULL REFERENCES users (user_id) ON DELETE CASCADE,
  host_device_id     TEXT,
  slug               TEXT NOT NULL UNIQUE,
  name               TEXT NOT NULL,
  description        TEXT,
  avatar_url         TEXT,
  transport_type     TEXT NOT NULL,   -- 'a2a' | 'local_harness'
  a2a_endpoint_url   TEXT,
  a2a_auth_encrypted TEXT,
  agent_card_json    TEXT NOT NULL DEFAULT '{}',
  access_mode        TEXT NOT NULL DEFAULT 'private', -- 'private' | 'friends_auto' | 'approval_required'
  default_quota_json TEXT NOT NULL DEFAULT '{}',
  global_quota_json  TEXT NOT NULL DEFAULT '{}',
  status             TEXT NOT NULL DEFAULT 'active',  -- 'active' | 'paused'
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agents_owner ON agents (owner_user_id);

CREATE TABLE IF NOT EXISTS agent_share_links (
  link_id             TEXT PRIMARY KEY,
  agent_id            TEXT NOT NULL REFERENCES agents (agent_id) ON DELETE CASCADE,
  slug                TEXT NOT NULL UNIQUE,
  token_hash          TEXT NOT NULL,
  auto_approve        INTEGER NOT NULL DEFAULT 0,
  allow_group_invite  INTEGER NOT NULL DEFAULT 0,
  quota_template_json TEXT NOT NULL DEFAULT '{}',
  max_claims          INTEGER,
  current_claims      INTEGER NOT NULL DEFAULT 0,
  expires_at          INTEGER,
  revoked_at          INTEGER,
  created_at          INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_grants (
  grant_id           TEXT PRIMARY KEY,
  agent_id           TEXT NOT NULL REFERENCES agents (agent_id) ON DELETE CASCADE,
  grantee_user_id    TEXT NOT NULL REFERENCES users (user_id) ON DELETE CASCADE,
  source_link_id     TEXT REFERENCES agent_share_links (link_id) ON DELETE SET NULL,
  status             TEXT NOT NULL,   -- 'pending' | 'active' | 'revoked' | 'rejected'
  allow_group_invite INTEGER NOT NULL DEFAULT 0,
  harness_profile    TEXT NOT NULL DEFAULT 'guest_readonly',
  quota_limit_json   TEXT NOT NULL DEFAULT '{}',
  request_note       TEXT,
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL,
  UNIQUE (agent_id, grantee_user_id)
);

CREATE TABLE IF NOT EXISTS agent_tasks (
  task_id            TEXT PRIMARY KEY,
  agent_id           TEXT NOT NULL REFERENCES agents (agent_id) ON DELETE CASCADE,
  conversation_id    TEXT NOT NULL REFERENCES conversations (conversation_id) ON DELETE CASCADE,
  trigger_message_id TEXT NOT NULL,
  caller_user_id     TEXT NOT NULL REFERENCES users (user_id),
  external_task_id   TEXT,
  status             TEXT NOT NULL,
  title              TEXT,
  progress_text      TEXT,
  result_summary     TEXT,
  artifacts_json     TEXT NOT NULL DEFAULT '[]',
  error_message      TEXT,
  created_at         INTEGER NOT NULL,
  started_at         INTEGER,
  finished_at        INTEGER
);
CREATE INDEX IF NOT EXISTS idx_agent_tasks_conv ON agent_tasks (conversation_id, created_at);

CREATE TABLE IF NOT EXISTS usage_ledger (
  ledger_id      TEXT PRIMARY KEY,
  agent_id       TEXT NOT NULL REFERENCES agents (agent_id) ON DELETE CASCADE,
  grant_id       TEXT REFERENCES agent_grants (grant_id) ON DELETE SET NULL,
  caller_user_id TEXT NOT NULL REFERENCES users (user_id),
  task_id        TEXT REFERENCES agent_tasks (task_id) ON DELETE SET NULL,
  request_units  INTEGER NOT NULL DEFAULT 1,
  input_tokens   INTEGER NOT NULL DEFAULT 0,
  output_tokens  INTEGER NOT NULL DEFAULT 0,
  duration_ms    INTEGER NOT NULL DEFAULT 0,
  status         TEXT NOT NULL,       -- 'reserved' | 'committed' | 'refunded'
  created_at     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_usage_ledger_agent ON usage_ledger (agent_id, created_at);
