CREATE TABLE IF NOT EXISTS finance_classification_continuations (
  owner_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  fingerprint TEXT NOT NULL,
  envelope_json TEXT NOT NULL,
  PRIMARY KEY (owner_id, request_id, ordinal)
);
