import type { FastifyInstance, preHandlerAsyncHookHandler } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { hashPassword } from './password.js';

type Organization = { organizationId: string };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const invalid = { error: 'Datos inválidos' };
const notFound = { error: 'No encontrado' };
const unavailable = { error: 'Las invitaciones ya no están disponibles. Pedile a la cuenta máster que cree tu operador.' };

export async function transaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}

export async function audit(db: PoolClient, organization: string, actor: string | null, action: string, target: string, status: number) {
  await db.query('INSERT INTO security_audit (organization_id,actor_id,action,target_id,http_status) VALUES ($1,$2,$3,$4,$5)', [organization, actor, action, target, status]);
}

function validPassword(password: unknown): password is string {
  return typeof password === 'string' && password.length >= 8 && password.length <= 1024;
}

export function registerPlatformRoutes(app: FastifyInstance, pool: Pool, requirePlatformAdmin: preHandlerAsyncHookHandler) {
  const privileged = { preHandler: requirePlatformAdmin };
  const base = '/api/platform/organizations';
  const orgPath = `${base}/:organizationId`;

  app.get(base, privileged, async () => ({
    organizations: (await pool.query('SELECT id,name,slug,status FROM organizations WHERE archived_at IS NULL ORDER BY name,id')).rows,
  }));
  app.post(base, privileged, async (request, reply) => {
    const body = request.body as { name?: unknown; slug?: unknown } | null;
    if (typeof body?.name !== 'string' || !body.name.trim() || body.name.length > 100 ||
        typeof body.slug !== 'string' || body.slug.length > 64 || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(body.slug)) {
      return reply.code(400).send(invalid);
    }
    const name = body.name.trim(), slug = body.slug;
    const created = await transaction(pool, async (db) => {
      const { rows: [org] } = await db.query<{ id: string }>(
        'INSERT INTO organizations(name,slug) VALUES ($1,$2) ON CONFLICT (slug) DO NOTHING RETURNING id,name,slug,status', [name, slug],
      );
      if (org) await audit(db, org.id, request.principal!.id, 'platform.organization.create', org.id, 201);
      return org;
    });
    return created ? reply.code(201).send(created) : reply.code(409).send({ error: 'Ese identificador de empresa ya existe.' });
  });

  app.delete<{ Params: Organization }>(orgPath, privileged, async (request, reply) => {
    const { organizationId } = request.params;
    if (!uuid.test(organizationId)) return reply.code(404).send(notFound);
    const result = await transaction(pool, async (db) => {
      const org = await db.query('SELECT id FROM organizations WHERE id=$1 AND archived_at IS NULL FOR UPDATE', [organizationId]);
      if (!org.rowCount) return 404;
      const channels = await db.query(`SELECT 1 FROM channel_accounts a WHERE a.organization_id=$1 AND a.connection_type='whatsapp_web'
        AND (a.connection_status <> 'revoked' OR EXISTS (SELECT 1 FROM whatsapp_auth_state s WHERE s.channel_account_id=a.id)) LIMIT 1`, [organizationId]);
      if (channels.rowCount) return 409;
      await db.query("UPDATE organizations SET status='disabled', archived_at=now() WHERE id=$1", [organizationId]);
      await db.query('DELETE FROM auth_sessions s USING users u WHERE s.user_id=u.id AND u.organization_id=$1', [organizationId]);
      await db.query('UPDATE operator_invitations SET revoked_at=now(), secret_encrypted=NULL WHERE organization_id=$1 AND used_at IS NULL AND revoked_at IS NULL', [organizationId]);
      await audit(db, organizationId, request.principal!.id, 'platform.organization.archive', organizationId, 204);
      return 204;
    });
    if (result === 409) return reply.code(409).send({ error: 'Desvinculá las líneas de WhatsApp de esta empresa antes de eliminarla del panel.' });
    return result === 204 ? reply.code(204).send() : reply.code(404).send(notFound);
  });

  app.get<{ Params: Organization }>(`${orgPath}/operators`, privileged, async ({ params }, reply) => {
    if (!uuid.test(params.organizationId)) return reply.code(404).send(notFound);
    const result = await pool.query(`SELECT u.id,u.email,u.display_name,u.status FROM users u JOIN organizations o ON o.id=u.organization_id
      WHERE o.id=$1 AND o.archived_at IS NULL AND u.archived_at IS NULL AND u.role='operator' ORDER BY u.display_name,u.id`, [params.organizationId]);
    return { operators: result.rows };
  });
  app.post<{ Params: Organization }>(`${orgPath}/operators`, privileged, async (request, reply) => {
    const { organizationId } = request.params;
    const input = request.body as { displayName?: unknown; email?: unknown; password?: unknown } | null;
    const displayName = typeof input?.displayName === 'string' ? input.displayName.trim() : '';
    const email = typeof input?.email === 'string' ? input.email.trim().toLowerCase() : '';
    if (!uuid.test(organizationId)) return reply.code(404).send(notFound);
    if (!displayName || displayName.length > 100 || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return reply.code(400).send({ error: 'Ingresá un nombre y un correo válido.' });
    }
    if (!validPassword(input?.password)) return reply.code(400).send({ error: 'La contraseña debe tener entre 8 y 1024 caracteres.' });
    const hash = await hashPassword(input.password);
    const result = await transaction(pool, async (db) => {
      const organization = await db.query("SELECT 1 FROM organizations WHERE id=$1 AND status='active' AND archived_at IS NULL FOR SHARE", [organizationId]);
      if (!organization.rowCount) return { status: 404 as const };
      const { rows: [operator] } = await db.query<{ id: string; display_name: string; email: string; status: string }>(`
        INSERT INTO users (organization_id,email,display_name,password_hash)
        VALUES ($1,$2,$3,$4) ON CONFLICT (lower(email)) DO NOTHING RETURNING id,display_name,email,status`,
        [organizationId, email, displayName, hash],
      );
      if (!operator) return { status: 409 as const };
      await audit(db, organizationId, request.principal!.id, 'platform.operator.create', operator.id, 201);
      return { status: 201 as const, operator };
    });
    if (result.status === 404) return reply.code(404).send(notFound);
    if (result.status === 409) return reply.code(409).send({ error: 'Ya existe una cuenta con ese correo.' });
    return reply.code(201).send(result.operator);
  });

  app.put<{ Params: Organization & { userId: string } }>(`${orgPath}/operators/:userId/password`, privileged, async (request, reply) => {
    const { organizationId, userId } = request.params;
    const password = (request.body as { password?: unknown } | null)?.password;
    if (!uuid.test(organizationId) || !uuid.test(userId)) return reply.code(404).send(notFound);
    if (!validPassword(password)) return reply.code(400).send({ error: 'La contraseña debe tener entre 8 y 1024 caracteres.' });
    const hash = await hashPassword(password);
    const updated = await transaction(pool, async (db) => {
      const org = await db.query('SELECT 1 FROM organizations WHERE id=$1 AND archived_at IS NULL FOR SHARE', [organizationId]);
      if (!org.rowCount) return false;
      const { rows: [result] } = await db.query<{ updated: boolean }>(
        'SELECT public.set_operator_password($1,$2,$3) AS updated', [organizationId, userId, hash],
      );
      if (!result?.updated) return false;
      await db.query('DELETE FROM auth_sessions WHERE user_id=$1', [userId]);
      await audit(db, organizationId, request.principal!.id, 'platform.operator.password_reset', userId, 204);
      return true;
    });
    return updated ? reply.code(204).send() : reply.code(404).send(notFound);
  });

  app.patch<{ Params: Organization & { userId: string } }>(`${orgPath}/operators/:userId`, privileged, async (request, reply) => {
    const { organizationId, userId } = request.params;
    const status = (request.body as { status?: unknown } | null)?.status;
    if (!uuid.test(organizationId) || !uuid.test(userId)) return reply.code(404).send(notFound);
    if (status !== 'active' && status !== 'disabled') return reply.code(400).send(invalid);
    const updated = await transaction(pool, async (db) => {
      const result = await db.query(`UPDATE users u SET status=$1 FROM organizations o
        WHERE u.id=$2 AND u.organization_id=$3 AND u.role='operator' AND u.archived_at IS NULL
          AND o.id=u.organization_id AND o.archived_at IS NULL RETURNING u.id`, [status, userId, organizationId]);
      if (!result.rowCount) return false;
      if (status === 'disabled') await db.query('DELETE FROM auth_sessions WHERE user_id=$1', [userId]);
      await audit(db, organizationId, request.principal!.id, 'platform.operator.status', userId, 200);
      return true;
    });
    return updated ? { status } : reply.code(404).send(notFound);
  });

  app.delete<{ Params: Organization & { userId: string } }>(`${orgPath}/operators/:userId`, privileged, async (request, reply) => {
    const { organizationId, userId } = request.params;
    if (!uuid.test(organizationId) || !uuid.test(userId)) return reply.code(404).send(notFound);
    const result = await transaction(pool, async (db) => {
      const { rows: [operator] } = await db.query<{ status: string }>(`SELECT u.status FROM users u JOIN organizations o ON o.id=u.organization_id
        WHERE o.id=$1 AND o.archived_at IS NULL AND u.id=$2 AND u.role='operator' AND u.archived_at IS NULL FOR UPDATE OF u`, [organizationId, userId]);
      if (!operator) return 404;
      if (operator.status !== 'disabled') return 409;
      await db.query('UPDATE users SET archived_at=now() WHERE id=$1', [userId]);
      await db.query('DELETE FROM auth_sessions WHERE user_id=$1', [userId]);
      await audit(db, organizationId, request.principal!.id, 'platform.operator.archive', userId, 204);
      return 204;
    });
    if (result === 409) return reply.code(409).send({ error: 'Desactivá al operador antes de eliminarlo del panel.' });
    return result === 204 ? reply.code(204).send() : reply.code(404).send(notFound);
  });

  // Los enlaces antiguos deben fallar de forma explícita aun si se abre un frontend en caché.
  app.post('/api/invitations/start', (_request, reply) => reply.code(410).send(unavailable));
  app.post('/api/invitations/accept', (_request, reply) => reply.code(410).send(unavailable));
}
