-- Migration: Add email_attach_requests table
-- Confirms an email address for an account that has none before its login completes

BEGIN;

CREATE TABLE IF NOT EXISTS email_attach_requests (
  idx serial primary key,
  token_digest text unique not null check (token_digest <> ''),
  user_idx integer unique not null references users(idx) on delete cascade,
  email_idx integer references email_addresses(idx) on delete set null,
  code_digest text,
  code_expires timestamp with time zone,
  attempts integer not null default 0,
  send_count integer not null default 0,
  expires timestamp with time zone not null,
  created_at timestamp with time zone not null default now()
);

COMMIT;
