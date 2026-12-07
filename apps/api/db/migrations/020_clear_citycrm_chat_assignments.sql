-- Liberar las conversaciones de la cuenta Citycrm identificada en el CRM.
-- Se usa el ID exacto para conservar las asignaciones de operadores homónimos.
UPDATE conversations
SET assigned_user_id = NULL
WHERE assigned_user_id = 'afa40b9e-adbb-4a29-aca4-a18dc4d0d66d';
