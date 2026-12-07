BEGIN;

GRANT SELECT ON organizations, users TO :"runtime_role";
GRANT INSERT (name, slug) ON organizations TO :"runtime_role";
GRANT UPDATE (status, archived_at) ON organizations TO :"runtime_role";
GRANT SELECT, INSERT, UPDATE ON operator_invitations TO :"runtime_role";

REVOKE INSERT, UPDATE, DELETE ON users FROM :"runtime_role";
-- Retira las escrituras que podían haber quedado de despliegues anteriores.
REVOKE INSERT (role, mfa_required, mfa_secret_encrypted, mfa_last_counter),
  UPDATE (role, organization_id, password_hash, mfa_required, mfa_secret_encrypted, mfa_last_counter)
  ON users FROM :"runtime_role";
GRANT INSERT (organization_id, email, display_name, password_hash) ON users TO :"runtime_role";
GRANT UPDATE (status, archived_at) ON users TO :"runtime_role";

GRANT SELECT, INSERT, UPDATE, DELETE ON auth_login_attempts TO :"runtime_role";
REVOKE INSERT, UPDATE ON auth_sessions FROM :"runtime_role";
REVOKE INSERT (mfa_verified), UPDATE (mfa_verified) ON auth_sessions FROM :"runtime_role";
GRANT SELECT, DELETE ON auth_sessions TO :"runtime_role";
GRANT INSERT (token_hash, user_id, expires_at) ON auth_sessions TO :"runtime_role";
GRANT SELECT, INSERT ON security_audit TO :"runtime_role";
GRANT USAGE ON SEQUENCE security_audit_id_seq TO :"runtime_role";

COMMIT;
