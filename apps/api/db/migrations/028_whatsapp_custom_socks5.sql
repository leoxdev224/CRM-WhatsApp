ALTER TABLE channel_accounts
  DROP CONSTRAINT channel_accounts_whatsapp_connected_requires_proxy,
  ADD CONSTRAINT channel_accounts_whatsapp_connected_requires_proxy CHECK (
    connection_type <> 'whatsapp_web' OR connection_status <> 'connected'
    OR (proxy_encrypted IS NOT NULL AND proxy_exit_ip IS NOT NULL AND proxy_checked_at IS NOT NULL
      AND (proxy_label ~ '^socks5h?://([0-9]{1,3}[.]){3}[0-9]{1,3}:[0-9]{1,5}$'
        OR (proxy_sticky_port IS NOT NULL AND proxy_label ~ '^socks5h?://gw[.]dataimpulse[.]com:'))) IS TRUE
  );
