-- Wave 1.1.3: password sign-in next to email/phone codes.
ALTER TABLE users
  ADD COLUMN password_hash text NULL,             -- scrypt$N$r$p$salt$hash
  ADD COLUMN password_updated_at timestamptz NULL,
  ADD COLUMN failed_logins int NOT NULL DEFAULT 0,
  ADD COLUMN locked_until timestamptz NULL;
