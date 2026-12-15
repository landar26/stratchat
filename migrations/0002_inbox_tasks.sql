ALTER TABLE conversations ADD COLUMN latest_seq INTEGER NOT NULL DEFAULT 0;
ALTER TABLE conversations ADD COLUMN last_preview TEXT;
ALTER TABLE conversations ADD COLUMN last_sender_id TEXT;
ALTER TABLE agent_tasks ADD COLUMN input_target TEXT;
ALTER TABLE agent_tasks ADD COLUMN input_prompt TEXT;
ALTER TABLE agent_grants ADD COLUMN allow_dm INTEGER NOT NULL DEFAULT 1;
CREATE INDEX IF NOT EXISTS idx_agent_tasks_caller ON agent_tasks(caller_user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_agent_tasks_agent ON agent_tasks(agent_id, created_at);
CREATE TABLE task_steps (
  step_id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL REFERENCES agent_tasks(task_id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  detail TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_task_steps_task ON task_steps(task_id, step_id);
