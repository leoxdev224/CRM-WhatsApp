import type { FastifyInstance, preHandlerAsyncHookHandler } from 'fastify';
import type { Pool } from 'pg';
import { transaction } from './platform.js';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function registerDiffusion(app: FastifyInstance, pool: Pool, operator: preHandlerAsyncHookHandler) {
  const path = '/api/diffusion';
  const guard = { preHandler: operator };

  app.get(path, guard, async ({ principal }) => {
    const { rows: [diffusion] } = await pool.query(`
      SELECT d.message, d.interval_minutes, d.next_send_at, d.last_attempt_at, d.last_result,
        ARRAY(SELECT l.channel_account_id FROM channel_diffusion_lines l
          WHERE l.organization_id=d.organization_id ORDER BY l.position) AS channel_ids
      FROM channel_diffusions d WHERE d.organization_id=$1
    `, [principal!.organization_id]);
    return { diffusion: diffusion ?? null };
  });

  app.put(path, guard, async (request, reply) => {
    const org = request.principal!.organization_id;
    const { channelIds, message, intervalMinutes } = (request.body ?? {}) as Record<string, unknown>;
    if (!Array.isArray(channelIds) || channelIds.length < 1 || channelIds.length > 100 ||
        !channelIds.every((id): id is string => typeof id === 'string' && uuid.test(id)) ||
        new Set(channelIds.map(id => id.toLowerCase())).size !== channelIds.length ||
        typeof message !== 'string' || !message.trim() || message.length > 4096 ||
        typeof intervalMinutes !== 'number' || !Number.isInteger(intervalMinutes) || intervalMinutes < 1 || intervalMinutes > 1440) {
      return reply.code(400).send({ error: 'ElegÃ­ lÃ­neas, escribÃ­ un mensaje y definÃ­ un intervalo entre 1 y 1440 minutos.' });
    }
    const saved = await transaction(pool, async db => {
      const { rows } = await db.query<{ id: string; provider_account_id: string }>(`
        SELECT id,provider_account_id FROM channel_accounts WHERE organization_id=$1 AND id=ANY($2::uuid[])
          AND connection_type='whatsapp_web' AND connection_status<>'revoked' AND NOT needs_new_qr
          AND provider_account_id ~ '^[0-9]+@(s[.]whatsapp[.]net|lid)$'
        ORDER BY array_position($2::uuid[], id)
      `, [org, channelIds]);
      if (rows.length !== channelIds.length) return false;
      await db.query(`
        INSERT INTO channel_diffusions (organization_id,message,interval_minutes,allow_self)
        VALUES ($1,$2,$3,$4) ON CONFLICT (organization_id) DO UPDATE
          SET message=EXCLUDED.message,interval_minutes=EXCLUDED.interval_minutes,
            allow_self=EXCLUDED.allow_self,cursor=0,next_send_at=NULL
      `, [org, message, intervalMinutes, rows.length === 1]);
      await db.query('DELETE FROM channel_diffusion_lines WHERE organization_id=$1', [org]);
      await db.query(`
        INSERT INTO channel_diffusion_lines (organization_id,channel_account_id,account_jid,position)
        SELECT $1, l.id, l.jid, (l.position-1)::int
        FROM unnest($2::uuid[], $3::text[]) WITH ORDINALITY AS l(id,jid,position)
      `, [org, rows.map(line => line.id), rows.map(line => line.provider_account_id)]);
      return true;
    });
    return saved ? reply.code(204).send() : reply.code(422).send({ error: 'ElegÃ­ lÃ­neas vinculadas a tu empresa.' });
  });

  app.post(path + '/start', guard, async (request, reply) => {
    const { rowCount } = await pool.query(`
      UPDATE channel_diffusions d SET next_send_at=COALESCE(next_send_at,now()+make_interval(mins=>interval_minutes))
      WHERE organization_id=$1 AND EXISTS (SELECT 1 FROM channel_diffusion_lines l WHERE l.organization_id=d.organization_id)
    `, [request.principal!.organization_id]);
    if (!rowCount) return reply.code(409).send({ error: 'GuardÃ¡ una programaciÃ³n con lÃ­neas vinculadas para empezar.' });
    return reply.code(204).send();
  });

  app.post(path + '/pause', guard, async (request, reply) => {
    await pool.query('UPDATE channel_diffusions SET next_send_at=NULL WHERE organization_id=$1', [request.principal!.organization_id]);
    return reply.code(204).send();
  });
}
