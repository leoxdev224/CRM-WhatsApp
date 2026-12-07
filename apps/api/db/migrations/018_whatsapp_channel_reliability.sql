ALTER TABLE channel_accounts
  ADD COLUMN proxy_sticky_port INTEGER GENERATED ALWAYS AS (
    substring(proxy_label FROM '^(?:socks5h?|https?)://gw[.]dataimpulse[.]com:(1[0-9]{4}|20000)$')::integer
  ) STORED,
  ADD COLUMN proxy_previous_ip TEXT CHECK (length(proxy_previous_ip) <= 45),
  ADD COLUMN proxy_changed_ip TEXT CHECK (length(proxy_changed_ip) <= 45),
  ADD COLUMN proxy_ip_changed_at TIMESTAMPTZ,
  ADD COLUMN needs_new_qr BOOLEAN NOT NULL DEFAULT false;

CREATE UNIQUE INDEX channel_accounts_dataimpulse_sticky_port_unique
  ON channel_accounts (proxy_sticky_port) WHERE proxy_sticky_port IS NOT NULL;

CREATE TABLE whatsapp_connection_closes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  channel_account_id UUID NOT NULL,
  organization_id UUID NOT NULL,
  reason TEXT NOT NULL,
  provider_code INTEGER,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (channel_account_id, organization_id)
    REFERENCES channel_accounts (id, organization_id) ON DELETE CASCADE
);

CREATE INDEX whatsapp_connection_closes_channel_idx
  ON whatsapp_connection_closes (channel_account_id, organization_id, occurred_at DESC);
