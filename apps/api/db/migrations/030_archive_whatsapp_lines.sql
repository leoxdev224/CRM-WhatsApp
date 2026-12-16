ALTER TABLE channel_accounts
  ADD COLUMN archived_at TIMESTAMPTZ,
  ADD CONSTRAINT channel_accounts_archive_requires_unlinked CHECK (
    archived_at IS NULL OR (connection_type='whatsapp_web' AND connection_status IN ('disconnected','revoked')
      AND phone_number IS NULL AND provider_account_id IS NULL AND proxy_encrypted IS NULL AND proxy_label IS NULL)
  );
