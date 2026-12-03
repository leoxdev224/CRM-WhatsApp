ALTER TABLE organizations ADD COLUMN archived_at TIMESTAMPTZ;
ALTER TABLE organizations ADD CONSTRAINT organizations_archived_disabled_check
  CHECK (archived_at IS NULL OR status = 'disabled');

ALTER TABLE users ADD COLUMN archived_at TIMESTAMPTZ;
ALTER TABLE users ADD CONSTRAINT users_archived_operator_check
  CHECK (archived_at IS NULL OR (status = 'disabled' AND role = 'operator'));
