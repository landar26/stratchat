-- StratChat V1 initial D1 schema

CREATE TABLE IF NOT EXISTS users (
  user_id       TEXT PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,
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
  type            TEXT NOT NULL CHECK (type IN ('dm_human', 'group')),
  dm_key          TEXT UNIQUE,
  latest_seq      INTEGER NOT NULL DEFAULT 0,
  last_preview    TEXT,
  last_sender_id  TEXT REFERENCES users (user_id),
  title           TEXT,
  avatar_url      TEXT,
  created_by      TEXT NOT NULL REFERENCES users (user_id),
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS conversation_members (
  conversation_id TEXT NOT NULL REFERENCES conversations (conversation_id) ON DELETE CASCADE,
  user_id         TEXT NOT NULL REFERENCES users (user_id) ON DELETE CASCADE,
  hidden_through_seq INTEGER,
  role            TEXT NOT NULL DEFAULT 'member', -- 'owner' | 'admin' | 'member'
  joined_at       INTEGER NOT NULL,
  last_read_seq   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (conversation_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_conv_members_user ON conversation_members (user_id, conversation_id);
