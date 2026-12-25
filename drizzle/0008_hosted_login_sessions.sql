-- Deduplicate login timestamps across Worker isolates. Never store JWTs.
CREATE TABLE hosted_login_sessions (
  user_id TEXT NOT NULL REFERENCES hosted_identities(user_id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  PRIMARY KEY (user_id, session_id)
);
