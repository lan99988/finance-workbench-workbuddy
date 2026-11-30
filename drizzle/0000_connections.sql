CREATE TABLE IF NOT EXISTS finance_connections (user_id TEXT PRIMARY KEY, ciphertext TEXT NOT NULL, updated_at INTEGER NOT NULL, lease_until INTEGER NOT NULL DEFAULT 0, version INTEGER NOT NULL DEFAULT 0, refresh_status TEXT NOT NULL DEFAULT 'ready' CHECK(refresh_status IN ('ready','refreshing','unknown')));
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS finance_oauth_states (state TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at INTEGER NOT NULL);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS finance_write_guards (user_id TEXT PRIMARY KEY, request_id TEXT NOT NULL, status TEXT NOT NULL);
