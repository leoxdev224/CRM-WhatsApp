BEGIN;

GRANT SELECT ON organizations, users TO :"runtime_role";
GRANT INSERT (name, slug) ON organizations TO :"runtime_role";
GRANT UPDATE (status, archived_at) ON organizations TO :"runtime_role";
GRANT SELECT, INSERT, UPDATE ON operator_invitations TO :"runtime_role";

REVOKE INSERT, UPDATE, DELETE ON users FROM :"runtime_role";
REVOKE INSERT (role), UPDATE (role, organization_id, mfa_required, password_hash, mfa_secret_encrypted)
  ON users FROM :"runtime_role";
GRANT INSERT (organization_id, email, display_name, password_hash, mfa_required, mfa_secret_encrypted, mfa_last_counter)
  ON users TO :"runtime_role";
GRANT UPDATE (status, mfa_last_counter, archived_at) ON users TO :"runtime_role";
GRANT EXECUTE ON FUNCTION public.set_operator_password(UUID, UUID, TEXT) TO :"runtime_role";

GRANT SELECT, INSERT, UPDATE, DELETE ON auth_login_attempts TO :"runtime_role";
GRANT SELECT, INSERT, DELETE ON auth_sessions TO :"runtime_role";
GRANT SELECT, INSERT ON security_audit TO :"runtime_role";
GRANT USAGE ON SEQUENCE security_audit_id_seq TO :"runtime_role";

COMMIT;
