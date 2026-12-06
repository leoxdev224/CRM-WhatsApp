-- Aplicar después de la migración 017 y de contacts-grants.sql.
BEGIN;
GRANT SELECT, INSERT, UPDATE, DELETE ON campaigns TO :"runtime_role";
GRANT SELECT, INSERT, UPDATE ON campaign_recipients, campaign_opt_out_replies TO :"runtime_role";
COMMIT;
