import type { FastifyInstance, FastifyRequest, preHandlerAsyncHookHandler } from 'fastify';
import type { Pool } from 'pg';
import { audit, transaction } from './platform.js';

type Reply = { id: string; name: string; command: string; message: string; active: boolean };
type Params = { organizationId?: string; id?: string };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const duplicate = { error: 'Ya existe ese comando en esta empresa.' };
const notFound = { error: 'No encontrado.' };

function readReply(body: unknown): Omit<Reply, 'id'> | null {
  const data = body as Record<string, unknown> | null;
  if (typeof data?.name !== 'string' || typeof data.command !== 'string' ||
      typeof data.message !== 'string' || typeof data.active !== 'boolean') return null;
  const name = data.name.trim();
  const command = data.command.trim().normalize('NFC').toLowerCase();
  if (!name || name.length > 100 || command.length > 64 || !/^\/[\p{L}\p{N}_-]+$/u.test(command) ||
      !data.message.trim() || data.message.length > 4096 || data.message.includes('\0') || name.includes('\0')) return null;
  return { name, command, message: data.message, active: data.active };
}

export function registerQuickReplyRoutes(
  app: FastifyInstance, pool: Pool,
  requireOperator: preHandlerAsyncHookHandler, requirePlatformAdmin: preHandlerAsyncHookHandler,
) {
  function register(base: string, requireRole: preHandlerAsyncHookHandler) {
    const options = { preHandler: requireRole };
    const organizationId = (request: FastifyRequest<{ Params: Params }>) =>
      request.principal?.organization_id ?? request.params.organizationId ?? '';
    const item = `${base}/:id`;

    app.get<{ Params: Params; Querystring: { active?: string } }>(base, options, async (request, reply) => {
      const org = organizationId(request);
      if (!uuid.test(org)) return reply.code(404).send(notFound);
      const { rows } = await pool.query<Reply>(`SELECT q.id,q.name,q.command,q.message,q.active
        FROM quick_replies q JOIN organizations o ON o.id=q.organization_id
        WHERE q.organization_id=$1 AND o.archived_at IS NULL AND (NOT $2 OR q.active)
        ORDER BY q.command,q.id`, [org, request.query.active === 'true']);
      return { replies: rows };
    });

    app.post<{ Params: Params }>(base, options, async (request, reply) => {
      const org = organizationId(request);
      if (!uuid.test(org)) return reply.code(404).send(notFound);
      const body = readReply(request.body);
      if (!body) return reply.code(400).send({ error: 'Ingresá un nombre, un comando con / y un mensaje de hasta 4096 caracteres.' });
      const result = await transaction(pool, async (db) => {
        if (!(await db.query('SELECT 1 FROM organizations WHERE id=$1 AND archived_at IS NULL FOR SHARE', [org])).rowCount) return undefined;
        const { rows: [created] } = await db.query<Reply>(`INSERT INTO quick_replies (organization_id,name,command,message,active)
          VALUES ($1,$2,$3,$4,$5) ON CONFLICT (organization_id,command) DO NOTHING RETURNING id,name,command,message,active`,
          [org, body.name, body.command, body.message, body.active]);
        if (!created) return null;
        await audit(db, org, request.principal!.id, 'platform.quick_reply.create', created.id, 201);
        return created;
      });
      if (result === undefined) return reply.code(404).send(notFound);
      if (result === null) return reply.code(409).send(duplicate);
      return reply.code(201).send(result);
    });

    app.put<{ Params: Params }>(item, options, async (request, reply) => {
      const org = organizationId(request);
      const id = request.params.id ?? '';
      if (!uuid.test(org) || !uuid.test(id)) return reply.code(404).send(notFound);
      const body = readReply(request.body);
      if (!body) return reply.code(400).send({ error: 'Ingresá un nombre, un comando con / y un mensaje de hasta 4096 caracteres.' });
      try {
        const result = await transaction(pool, async (db) => {
          if (!(await db.query('SELECT 1 FROM organizations WHERE id=$1 AND archived_at IS NULL FOR SHARE', [org])).rowCount) return undefined;
          const { rows: [updated] } = await db.query<Reply>(`UPDATE quick_replies SET name=$3,command=$4,message=$5,active=$6
            WHERE id=$1 AND organization_id=$2 RETURNING id,name,command,message,active`,
            [id, org, body.name, body.command, body.message, body.active]);
          if (updated) await audit(db, org, request.principal!.id, 'platform.quick_reply.update', id, 200);
          return updated;
        });
        return result ?? reply.code(404).send(notFound);
      } catch (error) {
        if ((error as { constraint?: string }).constraint === 'quick_replies_organization_command_unique') return reply.code(409).send(duplicate);
        throw error;
      }
    });

    app.delete<{ Params: Params }>(item, options, async (request, reply) => {
      const org = organizationId(request);
      const id = request.params.id ?? '';
      if (!uuid.test(org) || !uuid.test(id)) return reply.code(404).send(notFound);
      const removed = await transaction(pool, async (db) => {
        if (!(await db.query('SELECT 1 FROM organizations WHERE id=$1 AND archived_at IS NULL FOR SHARE', [org])).rowCount) return false;
        const result = await db.query('DELETE FROM quick_replies WHERE id=$1 AND organization_id=$2', [id, org]);
        if (!result.rowCount) return false;
        await audit(db, org, request.principal!.id, 'platform.quick_reply.delete', id, 204);
        return true;
      });
      return removed ? reply.code(204).send() : reply.code(404).send(notFound);
    });
  }

  register('/api/quick-replies', requireOperator);
  register('/api/platform/organizations/:organizationId/quick-replies', requirePlatformAdmin);
}
