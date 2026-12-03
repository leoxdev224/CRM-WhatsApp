ALTER TABLE users DROP CONSTRAINT users_role_scope_check;
ALTER TABLE users ADD CONSTRAINT users_role_scope_check CHECK (
  (role = 'operator' AND organization_id IS NOT NULL)
  OR (role = 'platform_admin' AND organization_id IS NULL)
);

ALTER TABLE operator_invitations DROP CONSTRAINT operator_invitations_check;
ALTER TABLE operator_invitations ADD CONSTRAINT operator_invitations_secret_check CHECK (
  secret_encrypted IS NULL OR (used_at IS NULL AND revoked_at IS NULL)
);

-- Prevent sessions rejected by the old MFA check from becoming valid again.
DELETE FROM auth_sessions s USING users u
WHERE s.user_id = u.id AND u.mfa_required
  AND (u.mfa_secret_encrypted IS NULL OR NOT s.mfa_verified);
