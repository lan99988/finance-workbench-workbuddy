CREATE TABLE finance_reimbursement_reviews (
  owner_id TEXT NOT NULL,
  id TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'pending',
  claimed_by TEXT,
  candidate TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (owner_id, id)
);
--> statement-breakpoint
CREATE INDEX finance_reimbursement_reviews_inbox
  ON finance_reimbursement_reviews (owner_id, status, id);
--> statement-breakpoint
CREATE TABLE finance_reimbursement_review_staging (
  owner_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  id TEXT NOT NULL,
  candidate TEXT NOT NULL,
  PRIMARY KEY (owner_id, request_id, id)
);
--> statement-breakpoint
CREATE TABLE finance_reimbursement_review_requests (
  owner_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  action TEXT NOT NULL,
  input TEXT NOT NULL,
  state TEXT NOT NULL,
  result TEXT,
  PRIMARY KEY (owner_id, request_id)
);
--> statement-breakpoint
CREATE TABLE finance_reimbursement_history (
  owner_id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL,
  status TEXT NOT NULL,
  first_month TEXT,
  last_month TEXT,
  next_month TEXT,
  scanned_months INTEGER NOT NULL DEFAULT 0,
  automatic INTEGER NOT NULL DEFAULT 0,
  review_count INTEGER NOT NULL DEFAULT 0,
  pending_json TEXT,
  last_error TEXT,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
