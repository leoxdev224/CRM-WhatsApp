ALTER TABLE users ADD COLUMN mfa_required BOOLEAN NOT NULL DEFAULT false;

UPDATE users SET mfa_required = true
WHERE role = 'admin' OR mfa_secret_encrypted IS NOT NULL;

UPDATE users SET role = 'operator' WHERE role = 'admin';

ALTER TABLE users DROP CONSTRAINT users_role_check;
ALTER TABLE users ALTER COLUMN organization_id DROP NOT NULL;
ALTER TABLE users ADD CONSTRAINT users_role_scope_check CHECK (
  (role = 'operator' AND organization_id IS NOT NULL)
  OR (role = 'platform_admin' AND organization_id IS NULL AND mfa_required)
);
