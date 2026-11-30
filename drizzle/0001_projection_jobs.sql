CREATE TABLE IF NOT EXISTS finance_projection_jobs (
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('display','life')),
  request_id TEXT NOT NULL,
  status TEXT NOT NULL,
  phase TEXT,
  token TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id,kind,request_id)
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS finance_projection_active
ON finance_projection_jobs(user_id,kind) WHERE status IN ('running','unknown');
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS finance_projection_queue
ON finance_projection_jobs(user_id,kind,status,updated_at);
