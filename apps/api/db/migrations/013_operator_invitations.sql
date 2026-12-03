CREATE TABLE operator_invitations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  email TEXT NOT NULL CHECK (email = lower(email)),
  token_hash TEXT NOT NULL UNIQUE,
  secret_encrypted TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL DEFAULT (now() + interval '24 hours'),
  used_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),
  CHECK ((used_at IS NULL AND revoked_at IS NULL) = (secret_encrypted IS NOT NULL))
);

CREATE UNIQUE INDEX operator_invitations_pending_idx
  ON operator_invitations (email, organization_id) WHERE used_at IS NULL AND revoked_at IS NULL;
CREATE INDEX operator_invitations_organization_idx ON operator_invitations (organization_id, created_at DESC);
