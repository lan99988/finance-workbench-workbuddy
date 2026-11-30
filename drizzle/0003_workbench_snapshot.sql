CREATE TABLE IF NOT EXISTS finance_workbench_groups (
  user_id TEXT NOT NULL,
  cache_group TEXT NOT NULL CHECK(cache_group IN ('finance','items','plans')),
  generation INTEGER NOT NULL DEFAULT 0,
  snapshot_generation INTEGER,
  refreshed_at INTEGER,
  source_day TEXT,
  binding_key TEXT,
  refresh_token TEXT,
  refresh_until INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(user_id,cache_group)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS finance_workbench_pages (
  user_id TEXT NOT NULL,
  cache_group TEXT NOT NULL,
  period TEXT NOT NULL,
  payload TEXT NOT NULL,
  PRIMARY KEY(user_id,cache_group,period),
  FOREIGN KEY(user_id,cache_group) REFERENCES finance_workbench_groups(user_id,cache_group) ON DELETE CASCADE
);
