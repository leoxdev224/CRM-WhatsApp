CREATE TABLE quick_replies (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 100),
  command TEXT NOT NULL CHECK (length(command) BETWEEN 2 AND 64 AND left(command, 1) = '/'),
  message TEXT NOT NULL CHECK (length(btrim(message)) BETWEEN 1 AND 4096),
  active BOOLEAN NOT NULL DEFAULT true,
  CONSTRAINT quick_replies_organization_command_unique UNIQUE (organization_id, command)
);
