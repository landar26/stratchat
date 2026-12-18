-- One row per user with at least one live inbox socket, regardless of device count.
CREATE TABLE IF NOT EXISTS inbox_presence (
  user_id TEXT PRIMARY KEY NOT NULL REFERENCES users (user_id) ON DELETE CASCADE
);
