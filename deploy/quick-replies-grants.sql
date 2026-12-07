BEGIN;
GRANT SELECT, INSERT, UPDATE, DELETE ON quick_replies TO :"runtime_role";
COMMIT;
