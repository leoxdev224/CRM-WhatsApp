BEGIN;
GRANT UPDATE (brand_name, brand_color, brand_logo) ON organizations TO :"runtime_role";
COMMIT;
