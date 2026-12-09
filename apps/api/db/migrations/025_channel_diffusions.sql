CREATE TABLE channel_diffusions (
  organization_id uuid PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  message text NOT NULL CHECK (length(btrim(message)) BETWEEN 1 AND 4096),
  interval_minutes integer NOT NULL CHECK (interval_minutes BETWEEN 1 AND 1440),
  allow_self boolean NOT NULL DEFAULT false,
  cursor integer NOT NULL DEFAULT 0 CHECK (cursor >= 0),
  next_send_at timestamptz,
  last_result text CHECK (last_result IN ('waiting', 'sending', 'submitted', 'unknown')),
  last_message_id uuid,
  last_attempt_at timestamptz
);

CREATE TABLE channel_diffusion_lines (
  organization_id uuid NOT NULL REFERENCES channel_diffusions(organization_id) ON DELETE CASCADE,
  channel_account_id uuid NOT NULL,
  account_jid text NOT NULL CHECK (account_jid ~ '^[0-9]+@(s[.]whatsapp[.]net|lid)$'),
  position integer NOT NULL CHECK (position >= 0),
  PRIMARY KEY (organization_id, channel_account_id),
  UNIQUE (organization_id, position),
  FOREIGN KEY (channel_account_id, organization_id)
    REFERENCES channel_accounts (id, organization_id) ON DELETE CASCADE
);

CREATE INDEX channel_diffusions_next_send ON channel_diffusions (next_send_at) WHERE next_send_at IS NOT NULL;
