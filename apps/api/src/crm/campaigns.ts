import type { FastifyInstance, FastifyRequest, preHandlerAsyncHookHandler } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { campaignAudience, campaignTransaction } from './campaign-policy.js';
import type { CampaignTransport } from './campaign-policy.js';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const clock = /^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/;
const isId = (value: unknown): value is string => typeof value === 'string' && uuid.test(value);
const org = (request: FastifyRequest) => request.principal!.organization_id as string;
const notFound = { error: 'Campaña no encontrada' };
const invalid = { error: 'Revisá el nombre, el mensaje, la audiencia, la programación y los límites.' };
const unavailable = { error: 'Seleccioná una línea de WhatsApp conectada de tu empresa.' };
const invalidAudience = { error: 'Seleccioná etiquetas o una etapa de tu empresa.' };
const recipientsStates = ['pending', 'sending', 'sent', 'failed', 'skipped', 'unknown'];

type Audience = { tagIds: string[]; stageId: string | null };
type Draft = Audience & {
  name: string; channelAccountId: string; body: string; scheduledAt: string | null;
  ratePerMinute: number; dailyLimit: number; sendWindowStart: string; sendWindowEnd: string;
};
type Stored = {
  id: string; status: string; name: string; channel_account_id: string; body: string; tag_ids: string[]; stage_id: string | null;
  scheduled_at: Date | null; rate_per_minute: number; daily_limit: number; send_window_start: string; send_window_end: string;
};

function audience(tagInput: unknown, stageInput: unknown): Audience | null {
  if (!Array.isArray(tagInput) || tagInput.length > 50 || !tagInput.every(isId) || (stageInput !== null && !isId(stageInput))) return null;
  const tagIds = [...new Set(tagInput.map(id => id.toLowerCase()))];
  return tagIds.length || stageInput ? { tagIds, stageId: stageInput } : null;
}

function draft(input: Record<string, unknown>, existing?: Stored): Draft | null {
  const name = input.name ?? existing?.name;
  const channelAccountId = input.channelAccountId ?? existing?.channel_account_id;
  const body = input.body ?? existing?.body;
  const target = audience(input.tagIds ?? existing?.tag_ids ?? [], input.stageId === undefined ? existing?.stage_id ?? null : input.stageId);
  const scheduledAt = input.scheduledAt === undefined ? existing?.scheduled_at?.toISOString() ?? null : input.scheduledAt;
  const ratePerMinute = input.ratePerMinute ?? existing?.rate_per_minute ?? 6;
  const dailyLimit = input.dailyLimit ?? existing?.daily_limit ?? 200;
  const sendWindowStart = input.sendWindowStart ?? existing?.send_window_start.slice(0, 5) ?? '09:00';
  const sendWindowEnd = input.sendWindowEnd ?? existing?.send_window_end.slice(0, 5) ?? '21:00';
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 100 || !isId(channelAccountId) ||
      typeof body !== 'string' || !body.trim() || body.trim().length > 1000 || /[{}]/.test(body.replaceAll('{nombre}', '')) || !target ||
      (scheduledAt !== null && (typeof scheduledAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(scheduledAt) || !Number.isFinite(Date.parse(scheduledAt)))) ||
      typeof ratePerMinute !== 'number' || !Number.isInteger(ratePerMinute) || ratePerMinute < 1 || ratePerMinute > 15 ||
      typeof dailyLimit !== 'number' || !Number.isInteger(dailyLimit) || dailyLimit < 1 || dailyLimit > 500 ||
      typeof sendWindowStart !== 'string' || !clock.test(sendWindowStart) || typeof sendWindowEnd !== 'string' || !clock.test(sendWindowEnd) ||
      sendWindowStart >= sendWindowEnd) return null;
  return { ...target, name: name.trim(), channelAccountId, body: body.trim(), scheduledAt, ratePerMinute, dailyLimit, sendWindowStart, sendWindowEnd };
}

async function validAudience(db: Pool | PoolClient, organization: string, { tagIds, stageId }: Audience) {
  const { rows: [result] } = await db.query<{ valid: boolean }>(`SELECT (
    (SELECT count(*) FROM tags WHERE organization_id=$1 AND id=ANY($2::uuid[]))=cardinality($2::uuid[])
    AND ($3::uuid IS NULL OR EXISTS (SELECT 1 FROM pipeline_stages WHERE organization_id=$1 AND id=$3))) AS valid`,
  [organization, tagIds, stageId]);
  return result?.valid ?? false;
}

async function ownLine(db: PoolClient, organization: string, channel: string) {
  return Boolean((await db.query("SELECT 1 FROM channel_accounts WHERE id=$1 AND organization_id=$2 AND connection_type='whatsapp_web'", [channel, organization])).rowCount);
}

async function lockCampaign(db: PoolClient, organization: string, id: string) {
  const result = await db.query<Stored>('SELECT * FROM campaigns WHERE organization_id=$1 AND id=$2 FOR UPDATE', [organization, id]);
  return result.rows[0];
}

const summary = `SELECT c.*, a.display_name AS channel_name, count(r.phone)::int AS total,
  count(*) FILTER (WHERE r.status='sent')::int AS sent,
  count(*) FILTER (WHERE r.status='failed')::int AS failed,
  count(*) FILTER (WHERE r.status='skipped')::int AS skipped,
  count(*) FILTER (WHERE r.status='unknown')::int AS unknown
  FROM campaigns c JOIN channel_accounts a ON a.id=c.channel_account_id AND a.organization_id=c.organization_id
  LEFT JOIN campaign_recipients r ON r.campaign_id=c.id AND r.organization_id=c.organization_id`;

export function registerCampaignRoutes(app: FastifyInstance, pool: Pool, requireOperator: preHandlerAsyncHookHandler, whatsapp: CampaignTransport) {
  const guarded = { preHandler: requireOperator };

  app.get('/api/campaigns', guarded, async (request) => {
    const result = await pool.query(`${summary} WHERE c.organization_id=$1 GROUP BY c.id,a.display_name ORDER BY c.created_at DESC,c.id`, [org(request)]);
    return { campaigns: result.rows };
  });

  app.get('/api/campaigns/audience-preview', guarded, async (request, reply) => {
    const { tags = '', stage = null } = request.query as Record<string, unknown>;
    const target = typeof tags === 'string' ? audience(tags ? tags.split(',') : [], stage) : null;
    if (!target || !await validAudience(pool, org(request), target)) return reply.code(400).send(invalidAudience);
    const { rows: [result] } = await pool.query(`SELECT count(DISTINCT c.phone_number)::int AS total ${campaignAudience}`, [org(request), target.tagIds, target.stageId]);
    return result;
  });

  app.get('/api/campaigns/:id', guarded, async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!isId(id)) return reply.code(404).send(notFound);
    const { rows: [campaign] } = await pool.query(`${summary} WHERE c.organization_id=$1 AND c.id=$2 GROUP BY c.id,a.display_name`, [org(request), id]);
    return campaign ? { campaign } : reply.code(404).send(notFound);
  });

  app.post('/api/campaigns', guarded, async (request, reply) => {
    const input = request.body as Record<string, unknown> | null;
    const data = input && typeof input === 'object' ? draft(input) : null;
    if (!data) return reply.code(400).send(invalid);
    const organization = org(request);
    const created = await campaignTransaction(pool, async db => {
      if (!await ownLine(db, organization, data.channelAccountId)) return 404;
      if (!await validAudience(db, organization, data)) return 400;
      const result = await db.query(`INSERT INTO campaigns
        (organization_id,name,channel_account_id,body,tag_ids,stage_id,scheduled_at,rate_per_minute,daily_limit,send_window_start,send_window_end,created_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id,status`,
      [organization, data.name, data.channelAccountId, data.body, data.tagIds, data.stageId, data.scheduledAt, data.ratePerMinute,
        data.dailyLimit, data.sendWindowStart, data.sendWindowEnd, request.principal!.id]);
      return result.rows[0];
    });
    if (created === 404) return reply.code(404).send(unavailable);
    if (created === 400) return reply.code(400).send(invalidAudience);
    return reply.code(201).send(created);
  });

  app.patch('/api/campaigns/:id', guarded, async (request, reply) => {
    const { id } = request.params as { id: string };
    const input = request.body as Record<string, unknown> | null;
    if (!isId(id)) return reply.code(404).send(notFound);
    if (!input || typeof input !== 'object' || Array.isArray(input)) return reply.code(400).send(invalid);
    const organization = org(request);
    const result = await campaignTransaction(pool, async db => {
      const current = await lockCampaign(db, organization, id);
      if (!current) return 404;
      if (current.status !== 'draft') return 409;
      const data = draft(input, current);
      if (!data || !await validAudience(db, organization, data) || !await ownLine(db, organization, data.channelAccountId)) return 400;
      await db.query(`UPDATE campaigns SET name=$3,channel_account_id=$4,body=$5,tag_ids=$6,stage_id=$7,scheduled_at=$8,
        rate_per_minute=$9,daily_limit=$10,send_window_start=$11,send_window_end=$12 WHERE organization_id=$1 AND id=$2`,
      [organization, id, data.name, data.channelAccountId, data.body, data.tagIds, data.stageId, data.scheduledAt,
        data.ratePerMinute, data.dailyLimit, data.sendWindowStart, data.sendWindowEnd]);
      return 204;
    });
    if (result === 404) return reply.code(404).send(notFound);
    if (result === 409) return reply.code(409).send({ error: 'Solo se pueden editar borradores.' });
    return result === 204 ? reply.code(204).send() : reply.code(400).send(invalid);
  });

  app.delete('/api/campaigns/:id', guarded, async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!isId(id)) return reply.code(404).send(notFound);
    const deleted = await pool.query("DELETE FROM campaigns WHERE id=$1 AND organization_id=$2 AND status='draft'", [id, org(request)]);
    if (deleted.rowCount) return reply.code(204).send();
    const found = await pool.query('SELECT 1 FROM campaigns WHERE id=$1 AND organization_id=$2', [id, org(request)]);
    return found.rowCount ? reply.code(409).send({ error: 'Solo se pueden eliminar borradores.' }) : reply.code(404).send(notFound);
  });

  for (const action of ['launch', 'pause', 'resume', 'cancel'] as const) {
    app.post(`/api/campaigns/:id/${action}`, guarded, async (request, reply) => {
      const { id } = request.params as { id: string };
      if (!isId(id)) return reply.code(404).send(notFound);
      const organization = org(request);
      const result = await campaignTransaction(pool, async db => {
        const current = await lockCampaign(db, organization, id);
        if (!current) return { error: 404 } as const;
        if ((action === 'launch' && current.status !== 'draft') ||
            (action === 'pause' && !['running', 'scheduled'].includes(current.status)) ||
            (action === 'resume' && current.status !== 'paused') ||
            (action === 'cancel' && ['completed', 'cancelled'].includes(current.status))) return { error: 409 } as const;
        if ((action === 'launch' || action === 'resume') && whatsapp.get(current.channel_account_id).state !== 'connected') return { error: 422 } as const;
        if (action === 'launch') {
          const target = audience(current.tag_ids, current.stage_id);
          if (!target || !await validAudience(db, organization, target)) return { error: 400 } as const;
          const inserted = await db.query(`INSERT INTO campaign_recipients (campaign_id,organization_id,contact_id,phone)
            SELECT DISTINCT ON (c.phone_number) $4,c.organization_id,c.id,c.phone_number ${campaignAudience}
            ORDER BY c.phone_number,c.id ON CONFLICT DO NOTHING`, [organization, target.tagIds, target.stageId, id]);
          if (!inserted.rowCount) return { error: 410 } as const;
        }
        if (action === 'cancel') await db.query("UPDATE campaign_recipients SET status='skipped',error_code='cancelled' WHERE campaign_id=$1 AND organization_id=$2 AND status='pending'", [id, organization]);
        const next = action === 'pause' ? 'paused' : action === 'cancel' ? 'cancelled' : 'running';
        const { rows: [updated] } = await db.query(`UPDATE campaigns SET
          status=CASE WHEN $3='running' AND scheduled_at>now() THEN 'scheduled' ELSE $3 END,
          started_at=CASE WHEN $3='running' AND (scheduled_at IS NULL OR scheduled_at<=now()) THEN COALESCE(started_at,now()) ELSE started_at END,
          finished_at=CASE WHEN $3='cancelled' THEN now() ELSE finished_at END,
          pause_reason=CASE WHEN $3='paused' THEN 'manual' ELSE NULL END,
          consecutive_failures=CASE WHEN $3='running' THEN 0 ELSE consecutive_failures END
          WHERE id=$1 AND organization_id=$2 RETURNING status`, [id, organization, next]);
        return { updated };
      });
      if ('updated' in result) return result.updated;
      if (result.error === 404) return reply.code(404).send(notFound);
      if (result.error === 422) return reply.code(409).send(unavailable);
      if (result.error === 400) return reply.code(400).send(invalidAudience);
      if (result.error === 410) return reply.code(409).send({ error: 'No hay destinatarios habilitados en la audiencia.' });
      return reply.code(409).send({ error: 'La acción no está disponible en este estado.' });
    });
  }

  app.get('/api/campaigns/:id/recipients', guarded, async (request, reply) => {
    const { id } = request.params as { id: string };
    const { status = '', offset = '0', limit = '50' } = request.query as Record<string, unknown>;
    if (!isId(id)) return reply.code(404).send(notFound);
    if (typeof status !== 'string' || (status && !recipientsStates.includes(status)) || typeof offset !== 'string' || !/^\d{1,9}$/.test(offset) ||
        typeof limit !== 'string' || !/^\d{1,3}$/.test(limit) || Number(limit) < 1 || Number(limit) > 100) return reply.code(400).send({ error: 'Filtros inválidos' });
    const organization = org(request);
    if (!(await pool.query('SELECT 1 FROM campaigns WHERE id=$1 AND organization_id=$2', [id, organization])).rowCount) return reply.code(404).send(notFound);
    const result = await pool.query(`SELECT r.contact_id,r.phone,r.status,r.message_id,r.error_code,r.sent_at,c.display_name
      FROM campaign_recipients r LEFT JOIN contacts c ON c.id=r.contact_id AND c.organization_id=r.organization_id
      WHERE r.organization_id=$1 AND r.campaign_id=$2 AND ($3='' OR r.status=$3) ORDER BY r.phone LIMIT $4 OFFSET $5`,
    [organization, id, status, Number(limit) + 1, Number(offset)]);
    return { recipients: result.rows.slice(0, Number(limit)), hasMore: result.rows.length > Number(limit) };
  });
}
