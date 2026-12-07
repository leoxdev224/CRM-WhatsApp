UPDATE operator_invitations
SET revoked_at=now(), secret_encrypted=NULL
WHERE used_at IS NULL AND revoked_at IS NULL AND expires_at > now();

-- El rol de la API puede restablecer contraseñas de operadores, incluso si están
-- desactivados. La escritura directa de hashes sigue reservada a mantenimiento.
CREATE FUNCTION public.set_operator_password(
  p_organization_id UUID, p_user_id UUID, p_password_hash TEXT
) RETURNS BOOLEAN
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
  WITH updated AS (
    UPDATE public.users
    SET password_hash = p_password_hash
    WHERE id = p_user_id AND organization_id = p_organization_id
      AND role = 'operator' AND archived_at IS NULL
    RETURNING id
  )
  SELECT EXISTS (SELECT 1 FROM updated)
$function$;

REVOKE ALL ON FUNCTION public.set_operator_password(UUID, UUID, TEXT) FROM PUBLIC;
