BEGIN;
GRANT DELETE ON channel_accounts TO :"runtime_role";
GRANT INSERT ON whatsapp_connection_closes TO :"runtime_role";
COMMIT;
