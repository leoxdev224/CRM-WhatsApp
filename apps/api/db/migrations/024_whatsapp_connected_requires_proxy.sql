UPDATE channel_accounts SET connection_status='disconnected'
WHERE connection_type='whatsapp_web' AND connection_status='connected'
  AND (proxy_sticky_port IS NOT NULL AND proxy_encrypted IS NOT NULL AND proxy_exit_ip IS NOT NULL
    AND proxy_checked_at IS NOT NULL AND proxy_label ~ '^socks5h?://gw[.]dataimpulse[.]com:') IS NOT TRUE;

ALTER TABLE channel_accounts ADD CONSTRAINT channel_accounts_whatsapp_connected_requires_proxy CHECK (
  connection_type <> 'whatsapp_web' OR connection_status <> 'connected'
  OR (proxy_sticky_port IS NOT NULL AND proxy_encrypted IS NOT NULL AND proxy_exit_ip IS NOT NULL
    AND proxy_checked_at IS NOT NULL AND proxy_label ~ '^socks5h?://gw[.]dataimpulse[.]com:') IS TRUE
);
