import type { FastifyInstance, preHandlerAsyncHookHandler } from 'fastify';
import type { Pool } from 'pg';
import { isMediaKind, maxDiffusionMedia, mediaTypes, scheduleDiffusion } from '../whatsapp/diffusion-content.js';
import { transaction } from './platform.js';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const whole = (value: unknown, low: number, high: number): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= low && value <= high;

function settings(body: Record<string, unknown>) {
  const { name, minSeconds, maxSeconds, startMinute, endMinute, activeDays, rotation } = body;
  if (typeof name !== 'string' || !name.trim() || name.length > 100 ||
      !whole(minSeconds, 10, 86400) || !whole(maxSeconds, minSeconds, 86400) ||
      !whole(startMinute, 0, 1439) || !whole(endMinute, startMinute + 1, 1440) ||
      !Array.isArray(activeDays) || !activeDays.length || activeDays.length > 7 ||
      !activeDays.every(day => whole(day, 1, 7)) || new Set(activeDays).size !== activeDays.length ||
      (rotation !== 'sequential' && rotation !== 'random')) return null;
  return { name: name.trim(), minSeconds, maxSeconds, startMinute, endMinute, activeDays, rotation };
}

function bankMessage(body: Record<string, unknown>) {
  const { kind, content, mimeType, fileName, fileBase64 } = body;
  if (typeof content !== 'string' || content.length > 1000) return null;
  if (kind === 'text') return content.trim() ? { kind, content, mimeType: null, fileName: null, data: null } : null;
  if (!isMediaKind(kind) || typeof mimeType !== 'string' || !mediaTypes[kind].includes(mimeType) ||
      typeof fileName !== 'string' || !fileName.trim() || fileName.length > 180 || /[\x00-\x1f\\/]/.test(fileName) ||
      typeof fileBase64 !== 'string' || fileBase64.length > 4 * Math.ceil(maxDiffusionMedia / 3) ||
      ((kind === 'audio' || kind === 'document') && content.trim())) return null;
  const data = Buffer.from(fileBase64, 'base64');
  if (!data.length || data.length > maxDiffusionMedia || data.toString('base64') !== fileBase64) return null;
  return { kind, content, mimeType, fileName, data };
}

export function registerDiffusion(app: FastifyInstance, pool: Pool, operator: preHandlerAsyncHookHandler) {
  const path = '/api/diffusion';
  const guard = { preHandler: operator };

  app.get(path, guard, async ({ principal }) => {
    const org = principal!.organization_id;
    const [schedule, bank] = await Promise.all([
      pool.query(`
        SELECT d.name,d.min_seconds,d.max_seconds,d.start_minute,d.end_minute,d.active_days,d.rotation,
          d.next_send_at,d.last_attempt_at,d.last_result,
          ARRAY(SELECT l.channel_account_id FROM channel_diffusion_lines l
            WHERE l.organization_id=d.organization_id ORDER BY l.position) AS channel_ids
        FROM channel_diffusions d WHERE d.organization_id=$1
      `, [org]),
      pool.query(`
        SELECT id,kind,content,mime_type,file_name FROM channel_diffusion_messages
        WHERE organization_id=$1 ORDER BY created_at,id
      `, [org]),
    ]);
    return { diffusion: schedule.rows[0] ?? null, bank: bank.rows };
  });

  app.put(path, guard, async (request, reply) => {
    const org = request.principal!.organization_id;
    const body = (request.body ?? {}) as Record<string, unknown>;
    const { channelIds } = body;
    const selected = settings(body);
    if (!selected || !Array.isArray(channelIds) || !channelIds.length ||
        !channelIds.every((id): id is string => typeof id === 'string' && uuid.test(id)) ||
        new Set(channelIds.map(id => id.toLowerCase())).size !== channelIds.length) {
      return reply.code(400).send({ error: 'Revisá el nombre, las líneas, los intervalos, el horario y los días activos.' });
    }
    const saved = await transaction(pool, async db => {
      const { rows } = await db.query<{ id: string; provider_account_id: string }>(`
        SELECT id,provider_account_id FROM channel_accounts WHERE organization_id=$1 AND id=ANY($2::uuid[]) AND archived_at IS NULL
          AND connection_type='whatsapp_web' AND connection_status<>'revoked' AND NOT needs_new_qr
          AND provider_account_id ~ '^[0-9]+@(s[.]whatsapp[.]net|lid)$'
        ORDER BY array_position($2::uuid[],id)
      `, [org, channelIds]);
      if (rows.length !== channelIds.length) return false;
      await db.query(`
        INSERT INTO channel_diffusions (organization_id,name,min_seconds,max_seconds,start_minute,end_minute,active_days,rotation,allow_self)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (organization_id) DO UPDATE SET
          name=EXCLUDED.name,min_seconds=EXCLUDED.min_seconds,max_seconds=EXCLUDED.max_seconds,start_minute=EXCLUDED.start_minute,
          end_minute=EXCLUDED.end_minute,active_days=EXCLUDED.active_days,rotation=EXCLUDED.rotation,
          allow_self=EXCLUDED.allow_self,cursor=0,next_send_at=NULL
      `, [org, selected.name, selected.minSeconds, selected.maxSeconds, selected.startMinute, selected.endMinute,
        selected.activeDays, selected.rotation, rows.length === 1]);
      await db.query('DELETE FROM channel_diffusion_lines WHERE organization_id=$1', [org]);
      await db.query(`
        INSERT INTO channel_diffusion_lines (organization_id,channel_account_id,account_jid,position)
        SELECT $1,l.id,l.jid,(l.position-1)::int
        FROM unnest($2::uuid[],$3::text[]) WITH ORDINALITY AS l(id,jid,position)
      `, [org, rows.map(line => line.id), rows.map(line => line.provider_account_id)]);
      return true;
    });
    return saved ? reply.code(204).send() : reply.code(422).send({ error: 'Elegí líneas vinculadas a tu empresa.' });
  });

  app.post(path + '/start', guard, async (request, reply) => {
    const { rowCount } = await pool.query(`
      UPDATE channel_diffusions d SET next_send_at=COALESCE(next_send_at,${scheduleDiffusion})
      WHERE organization_id=$1 AND EXISTS (SELECT 1 FROM channel_diffusion_lines l WHERE l.organization_id=d.organization_id)
        AND EXISTS (SELECT 1 FROM channel_diffusion_messages m WHERE m.organization_id=d.organization_id)
    `, [request.principal!.organization_id]);
    if (!rowCount) return reply.code(409).send({ error: 'Guardá la programación y agregá al menos un mensaje al banco.' });
    return reply.code(204).send();
  });

  app.post(path + '/pause', guard, async (request, reply) => {
    await pool.query('UPDATE channel_diffusions SET next_send_at=NULL WHERE organization_id=$1', [request.principal!.organization_id]);
    return reply.code(204).send();
  });

  app.post(path + '/messages', { ...guard, bodyLimit: 12 * 1024 * 1024 }, async (request, reply) => {
    const item = bankMessage((request.body ?? {}) as Record<string, unknown>);
    if (!item) return reply.code(400).send({ error: 'Revisá el contenido y elegí un archivo compatible de hasta 8 MB.' });
    const { rows: [saved] } = await pool.query(`
      INSERT INTO channel_diffusion_messages(organization_id,kind,content,mime_type,file_name,file_data)
      VALUES ($1,$2,$3,$4,$5,$6) RETURNING id
    `, [request.principal!.organization_id, item.kind, item.content, item.mimeType, item.fileName, item.data]);
    return reply.code(201).send(saved);
  });

  app.delete<{ Params: { id: string } }>(path + '/messages/:id', guard, async (request, reply) => {
    const { id } = request.params;
    const org = request.principal!.organization_id;
    if (!uuid.test(id)) return reply.code(404).send({ error: 'Mensaje no encontrado.' });
    const deleted = await transaction(pool, async db => {
      await db.query('SELECT 1 FROM channel_diffusions WHERE organization_id=$1 FOR UPDATE', [org]);
      const { rowCount } = await db.query('DELETE FROM channel_diffusion_messages WHERE id=$1 AND organization_id=$2', [id, org]);
      if (rowCount) await db.query(`
        UPDATE channel_diffusions SET next_send_at=NULL WHERE organization_id=$1
          AND NOT EXISTS (SELECT 1 FROM channel_diffusion_messages WHERE organization_id=$1)
      `, [org]);
      return rowCount;
    });
    return deleted ? reply.code(204).send() : reply.code(404).send({ error: 'Mensaje no encontrado.' });
  });
}
