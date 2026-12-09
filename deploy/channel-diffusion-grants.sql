BEGIN;
GRANT SELECT, INSERT, UPDATE ON channel_diffusions TO :"runtime_role";
GRANT SELECT, INSERT, DELETE ON channel_diffusion_lines TO :"runtime_role";
COMMIT;
