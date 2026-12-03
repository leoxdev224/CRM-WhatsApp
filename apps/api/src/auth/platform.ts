import { createHash, randomBytes } from 'node:crypto';
import type { FastifyInstance, preHandlerAsyncHookHandler } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { hashPassword } from './password.js';

type Organization = { organizationId: string };
type Invitation = {
  id: string; organization_id: string; organization_name: string; email: string;
};
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const digest = (token: string) => createHash('sha256').update(token).digest('hex');
const invalid = { error: 'Datos inválidos' };
const notFound = { error: 'No encontrado' };
const unavailable = { error: 'La invitación ya no está disponible. Pedí un enlace nuevo.' };

async function transaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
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

async function audit(db: PoolClient, organization: string, actor: string | null, action: string, target: string, status: number) {
  await db.query('INSERT INTO security_audit (organization_id,actor_id,action,target_id,http_status) VALUES ($1,$2,$3,$4,$5)', [organization, actor, action, target, status]);
}

async function lockInvitationEmail(db: PoolClient, email: string) {
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 719912348))', [email]);
}

const activeInvitation = `SELECT i.id,i.organization_id,o.name AS organization_name,i.email
  FROM operator_invitations i JOIN organizations o ON o.id=i.organization_id
  WHERE i.token_hash=$1 AND i.used_at IS NULL AND i.revoked_at IS NULL
    AND i.expires_at > clock_timestamp() AND o.status='active'`;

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

  app.get<{ Params: Organization }>(`${orgPath}/invitations`, privileged, async ({ params }, reply) => {
    if (!uuid.test(params.organizationId)) return reply.code(404).send(notFound);
    const result = await pool.query(`SELECT id,email,expires_at,
      CASE WHEN used_at IS NOT NULL THEN 'accepted' WHEN revoked_at IS NOT NULL THEN 'revoked'
           WHEN expires_at <= now() THEN 'expired' ELSE 'pending' END AS status
      FROM operator_invitations WHERE organization_id=$1
        AND EXISTS (SELECT 1 FROM organizations WHERE id=$1 AND archived_at IS NULL) ORDER BY created_at DESC,id`, [params.organizationId]);
    return { invitations: result.rows };
  });
  app.post<{ Params: Organization }>(`${orgPath}/invitations`, privileged, async (request, reply) => {
    const { organizationId } = request.params;
    const input = (request.body as { email?: unknown } | null)?.email;
    const email = typeof input === 'string' ? input.trim().toLowerCase() : '';
    if (!uuid.test(organizationId)) return reply.code(404).send(notFound);
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return reply.code(400).send(invalid);
    const token = randomBytes(32).toString('hex');
    const result = await transaction(pool, async (db) => {
      if (!(await db.query("SELECT 1 FROM organizations WHERE id=$1 AND status='active' FOR SHARE", [organizationId])).rowCount) return 404;
      await lockInvitationEmail(db, email);
      if ((await db.query('SELECT 1 FROM users WHERE lower(email)=$1', [email])).rowCount) return 409;
      const { rows: revoked } = await db.query<{ id: string }>(`UPDATE operator_invitations SET revoked_at=now(),secret_encrypted=NULL
        WHERE organization_id=$1 AND email=$2 AND used_at IS NULL AND revoked_at IS NULL RETURNING id`, [organizationId, email]);
      for (const item of revoked) await audit(db, organizationId, request.principal!.id, 'platform.invitation.revoke', item.id, 200);
      const { rows: [invitation] } = await db.query<{ id: string; expires_at: Date }>(
        'INSERT INTO operator_invitations (organization_id,email,token_hash) VALUES ($1,$2,$3) RETURNING id,expires_at',
        [organizationId, email, digest(token)],
      );
      await audit(db, organizationId, request.principal!.id, 'platform.invitation.create', invitation!.id, 201);
      return invitation!;
    });
    if (result === 404) return reply.code(404).send(notFound);
    if (result === 409) return reply.code(409).send({ error: 'Ya existe una cuenta con ese correo.' });
    return reply.code(201).send({ token, expiresAt: result.expires_at });
  });
  app.post<{ Params: Organization & { invitationId: string } }>(`${orgPath}/invitations/:invitationId/revoke`, privileged, async (request, reply) => {
    const { organizationId, invitationId } = request.params;
    if (!uuid.test(organizationId) || !uuid.test(invitationId)) return reply.code(404).send(notFound);
    const revoked = await transaction(pool, async (db) => {
      const result = await db.query(`UPDATE operator_invitations SET revoked_at=now(),secret_encrypted=NULL
        WHERE id=$1 AND organization_id=$2 AND used_at IS NULL AND revoked_at IS NULL RETURNING id`, [invitationId, organizationId]);
      if (!result.rowCount) return false;
      await audit(db, organizationId, request.principal!.id, 'platform.invitation.revoke', invitationId, 204);
      return true;
    });
    return revoked ? reply.code(204).send() : reply.code(404).send(notFound);
  });

  app.post('/api/invitations/start', async (request, reply) => {
    const token = (request.body as { token?: unknown } | null)?.token;
    if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) return reply.code(410).send(unavailable);
    const { rows: [invite] } = await pool.query<Invitation>(activeInvitation, [digest(token)]);
    if (!invite) return reply.code(410).send(unavailable);
    return { organization: invite.organization_name, email: invite.email };
  });
  app.post('/api/invitations/accept', async (request, reply) => {
    const body = request.body as { token?: unknown; displayName?: unknown; password?: unknown } | null;
    if (typeof body?.token !== 'string' || !/^[a-f0-9]{64}$/.test(body.token)) return reply.code(410).send(unavailable);
    const { token, displayName, password } = body;
    if (typeof displayName !== 'string' || !displayName.trim() || displayName.length > 100 ||
        typeof password !== 'string' || password.length < 12 || password.length > 1024) {
      return reply.code(400).send(invalid);
    }
    const result = await transaction(pool, async (db) => {
      const hashOfToken = digest(token);
      const { rows: [candidate] } = await db.query<{ email: string; organization_id: string }>('SELECT email,organization_id FROM operator_invitations WHERE token_hash=$1', [hashOfToken]);
      if (!candidate) return 410;
      if (!(await db.query("SELECT 1 FROM organizations WHERE id=$1 AND status='active' FOR SHARE", [candidate.organization_id])).rowCount) return 410;
      // Lock the email before any invite rows so competing links can revoke one another without a deadlock.
      await lockInvitationEmail(db, candidate.email);
      const { rows: [invite] } = await db.query<Invitation>(`${activeInvitation} FOR UPDATE OF i`, [hashOfToken]);
      if (!invite) return 410;
      const hash = await hashPassword(password);
      if (!(await db.query('SELECT 1 FROM operator_invitations WHERE id=$1 AND expires_at > clock_timestamp()', [invite.id])).rowCount) return 410;
      const { rows: [operator] } = await db.query<{ id: string }>(
        `INSERT INTO users (organization_id,email,display_name,password_hash)
        VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING id`,
        [invite.organization_id, invite.email, displayName.trim(), hash],
      );
      if (!operator) return 409;
      await db.query('UPDATE operator_invitations SET used_at=now(),secret_encrypted=NULL WHERE id=$1', [invite.id]);
      await audit(db, invite.organization_id, operator.id, 'platform.invitation.accept', invite.id, 201);
      const { rows: revoked } = await db.query<{ id: string; organization_id: string }>(
        `UPDATE operator_invitations SET revoked_at=now(),secret_encrypted=NULL
          WHERE email=$1 AND used_at IS NULL AND revoked_at IS NULL RETURNING id,organization_id`, [invite.email],
      );
      for (const other of revoked) await audit(db, other.organization_id, operator.id, 'platform.invitation.revoke', other.id, 200);
      return 201;
    });
    if (result !== 201) return reply.code(410).send(unavailable);
    return reply.code(201).send({ status: 'active' });
  });
}
