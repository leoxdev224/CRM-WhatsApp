BEGIN;
GRANT SELECT, INSERT, DELETE ON channel_diffusion_messages TO :"runtime_role";
GRANT EXECUTE ON FUNCTION next_channel_diffusion_slot(timestamptz,integer,integer,smallint[]) TO :"runtime_role";
COMMIT;
