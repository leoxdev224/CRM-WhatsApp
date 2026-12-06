-- Permisos del rol de la API para la migración 016 (contactos, etiquetas y embudo).
-- Uso: psql -X -v ON_ERROR_STOP=1 -v runtime_role=ROL_REAL_DE_LA_API -f deploy/contacts-grants.sql
BEGIN;
GRANT SELECT, INSERT, UPDATE, DELETE ON tags, contact_tags, pipeline_stages TO :"runtime_role";
GRANT SELECT, INSERT, UPDATE, DELETE ON contacts TO :"runtime_role";
COMMIT;
