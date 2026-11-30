ALTER TABLE finance_write_guards ADD COLUMN tool TEXT;
--> statement-breakpoint
ALTER TABLE finance_write_guards ADD COLUMN phase TEXT;
--> statement-breakpoint
ALTER TABLE finance_write_guards ADD COLUMN checkpoint_json TEXT;
--> statement-breakpoint
ALTER TABLE finance_write_guards ADD COLUMN fence TEXT;
--> statement-breakpoint
ALTER TABLE finance_write_guards ADD COLUMN lease_until INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE finance_write_guards ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;
