import type { FastifyInstance, FastifyRequest, preHandlerAsyncHookHandler } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { campaignConsent, campaignTransaction } from './campaign-policy.js';
import type { CampaignTransport } from './campaign-policy.js';
import { parseCampaignCsv } from './campaign-csv.js';
import type { CsvContact } from './campaign-csv.js';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const clock = /^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/;
const isId = (value: unknown): value is string => typeof value === 'string' && uuid.test(value);
const org = (request: FastifyRequest) => request.principal!.organization_id as string;
const notFound = { error: 'Campaña no encontrada' };
const invalid = { error: 'Revisá el nombre, el mensaje, la audiencia, la programación y los límites.' };
const unavailable = { error: 'Seleccioná una línea de WhatsApp conectada de tu empresa.' };
const invalidAudience = { error: 'Subí un CSV con las columnas teléfono y consentimiento y confirmá el permiso de los destinatarios.' };
const recipientsStates = ['pending', 'sending', 'sent', 'failed', 'skipped', 'unknown'];

type Draft = {
  name: string; channelAccountId: string; body: string; scheduledAt: string | null;
  audience: CsvContact[]; minSeconds: number; maxSeconds: number; dailyLimit: number; sendWindowStart: string; sendWindowEnd: string;
};
type Stored = {
  id: string; status: string; name: string; channel_account_id: string; body: string; audience: CsvContact[];
  scheduled_at: Date | null; min_seconds: number; max_seconds: number; daily_limit: number; send_window_start: string; send_window_end: string;
};

function draft(input: Record<string, unknown>, existing?: Stored): Draft | null {
  const name = input.name ?? existing?.name;
  const channelAccountId = input.channelAccountId ?? existing?.channel_account_id;
  const body = input.body ?? existing?.body;
  const audience = input.csv === undefined ? existing?.audience : input.confirmed === true ? parseCampaignCsv(input.csv)?.audience : undefined;
  const scheduledAt = input.scheduledAt === undefined ? existing?.scheduled_at?.toISOString() ?? null : input.scheduledAt;
  const minSeconds = input.minSeconds ?? existing?.min_seconds ?? 60;
  const maxSeconds = input.maxSeconds ?? existing?.max_seconds ?? 160;
  const dailyLimit = input.dailyLimit ?? existing?.daily_limit ?? 200;
  const sendWindowStart = input.sendWindowStart ?? existing?.send_window_start.slice(0, 5) ?? '09:00';
  const sendWindowEnd = input.sendWindowEnd ?? existing?.send_window_end.slice(0, 5) ?? '21:00';
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 100 || !isId(channelAccountId) ||
      typeof body !== 'string' || !body.trim() || body.trim().length > 1000 || /[{}]/.test(body.replaceAll('{nombre}', '')) || !audience?.length ||
      (scheduledAt !== null && (typeof scheduledAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(scheduledAt) || !Number.isFinite(Date.parse(scheduledAt)))) ||
      typeof minSeconds !== 'number' || !Number.isInteger(minSeconds) || minSeconds < 4 ||
      typeof maxSeconds !== 'number' || !Number.isInteger(maxSeconds) || maxSeconds < minSeconds || maxSeconds > 86400 ||
      typeof dailyLimit !== 'number' || !Number.isInteger(dailyLimit) || dailyLimit < 1 || dailyLimit > 500 ||
      typeof sendWindowStart !== 'string' || !clock.test(sendWindowStart) || typeof sendWindowEnd !== 'string' || !clock.test(sendWindowEnd) ||
      sendWindowStart >= sendWindowEnd) return null;
  return { audience, name: name.trim(), channelAccountId, body: body.trim(), scheduledAt, minSeconds, maxSeconds, dailyLimit, sendWindowStart, sendWindowEnd };
}

const allowedPhone = `NOT EXISTS (SELECT 1 FROM contacts c WHERE c.organization_id=$1 AND c.phone_number=uploaded.phone AND c.opted_out_at IS NOT NULL)
  AND NOT EXISTS (SELECT 1 FROM campaign_opt_out_replies b WHERE b.organization_id=$1 AND b.phone=uploaded.phone)`;

async function ownLine(db: PoolClient, organization: string, channel: string) {
  return Boolean((await db.query("SELECT 1 FROM channel_accounts WHERE id=$1 AND organization_id=$2 AND connection_type='whatsapp_web' AND archived_at IS NULL", [channel, organization])).rowCount);
}

async function lockCampaign(db: PoolClient, organization: string, id: string) {
  const result = await db.query<Stored>('SELECT * FROM campaigns WHERE organization_id=$1 AND id=$2 FOR UPDATE', [organization, id]);
  return result.rows[0];
}

const summary = `SELECT c.id,c.name,c.channel_account_id,c.body,c.status,c.pause_reason,c.scheduled_at,c.min_seconds,c.max_seconds,c.daily_limit,
  c.send_window_start,c.send_window_end,jsonb_array_length(c.audience) AS audience_size,a.display_name AS channel_name,count(r.phone)::int AS total,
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

  app.post('/api/campaigns/audience-preview', guarded, async (request, reply) => {
    const csv = parseCampaignCsv((request.body as { csv?: unknown } | null)?.csv);
    if (!csv) return reply.code(400).send(invalidAudience);
    const { rows: [result] } = await pool.query<{ total: number }>(`SELECT count(*)::int AS total
      FROM jsonb_to_recordset($2::jsonb) uploaded(phone text) WHERE ${allowedPhone}`, [org(request), JSON.stringify(csv.audience)]);
    const total = result!.total;
    return { total, excluded: csv.excluded + csv.audience.length - total };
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
      const result = await db.query(`INSERT INTO campaigns
        (organization_id,name,channel_account_id,body,audience,scheduled_at,min_seconds,max_seconds,daily_limit,send_window_start,send_window_end,created_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id,status`,
      [organization, data.name, data.channelAccountId, data.body, JSON.stringify(data.audience), data.scheduledAt, data.minSeconds,data.maxSeconds,
        data.dailyLimit, data.sendWindowStart, data.sendWindowEnd, request.principal!.id]);
      return result.rows[0];
    });
    if (created === 404) return reply.code(404).send(unavailable);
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
      if (!data || !await ownLine(db, organization, data.channelAccountId)) return 400;
      await db.query(`UPDATE campaigns SET name=$3,channel_account_id=$4,body=$5,audience=$6,scheduled_at=$7,
        min_seconds=$8,max_seconds=$9,daily_limit=$10,send_window_start=$11,send_window_end=$12 WHERE organization_id=$1 AND id=$2`,
      [organization, id, data.name, data.channelAccountId, data.body, JSON.stringify(data.audience), data.scheduledAt,
        data.minSeconds, data.maxSeconds, data.dailyLimit, data.sendWindowStart, data.sendWindowEnd]);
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
        const scheduled = current.scheduled_at && current.scheduled_at.getTime() > Date.now();
        if ((action === 'launch' || action === 'resume') && (
          !await ownLine(db, organization, current.channel_account_id) || (!scheduled && whatsapp.get(current.channel_account_id).state !== 'connected')
        )) return { error: 422 } as const;
        if (action === 'launch') {
          await db.query(`INSERT INTO contacts (organization_id,display_name,phone_number,marketing_opt_in,opt_in_at)
            SELECT $1,uploaded.name,uploaded.phone,true,now() FROM jsonb_to_recordset($2::jsonb) uploaded(name text,phone text)
            WHERE ${allowedPhone}
            ON CONFLICT (organization_id,phone_number) WHERE phone_number IS NOT NULL
            DO UPDATE SET marketing_opt_in=true,opt_in_at=COALESCE(contacts.opt_in_at,now())
            WHERE contacts.opted_out_at IS NULL AND NOT contacts.marketing_opt_in`, [organization, JSON.stringify(current.audience)]);
          const inserted = await db.query(`INSERT INTO campaign_recipients (campaign_id,organization_id,contact_id,phone)
            SELECT $3,c.organization_id,c.id,c.phone_number FROM contacts c
            JOIN jsonb_to_recordset($2::jsonb) uploaded(phone text) ON uploaded.phone=c.phone_number
            WHERE c.organization_id=$1 AND ${campaignConsent} ON CONFLICT DO NOTHING`, [organization, JSON.stringify(current.audience), id]);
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
