-- Aplicar después de la migración 034.
BEGIN;
GRANT SELECT, INSERT, UPDATE, DELETE ON campaigns TO :"runtime_role";
GRANT SELECT, INSERT, UPDATE ON campaign_recipients, campaign_opt_out_replies TO :"runtime_role";
GRANT INSERT (organization_id, display_name, phone_number, marketing_opt_in, opt_in_at),
  UPDATE (marketing_opt_in, opt_in_at, opted_out_at) ON contacts TO :"runtime_role";
COMMIT;
