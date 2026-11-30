CREATE TABLE IF NOT EXISTS finance_classification_preferences (
  owner_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK(version > 0),
  operation TEXT NOT NULL CHECK(operation IN ('preferences','apply','undo')),
  request_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  state_json TEXT NOT NULL,
  PRIMARY KEY(owner_id,version),
  UNIQUE(owner_id,operation,request_id)
);
