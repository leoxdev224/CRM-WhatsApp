import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { verifyPassword } from './password.js';
import { registerPlatformRoutes } from './platform.js';
import { registerBranding } from './branding.js';
import { registerQuickReplyRoutes } from './quick-replies.js';
import { registerDiffusion } from './diffusions.js';
import { registerCampaignRoutes } from '../crm/campaigns.js';
import QRCode from 'qrcode';
import type { WhatsAppManager } from '../whatsapp/manager.js';
import { StoredSessionRequired } from '../whatsapp/manager.js';
import { generateMessageIDV2 } from '@whiskeysockets/baileys';
import { encryptProxy, maskProxy, parseCustomSocks5Proxy, parseProxyUrl, probeChannelProxy, proxyIpChangeAssignments, dataImpulseStickyProxy } from '../whatsapp/proxy.js';
import type { ProxyLocation } from '../whatsapp/proxy.js';
import { downloadChatImage } from '../whatsapp/chat-images.js';
import type { ImageReference } from '../whatsapp/chat-images.js';
import { phoneFromStoredLid } from '../whatsapp/store.js';

type Principal = { id: string; display_name: string } & (
  { role: 'operator'; organization_id: string } | { role: 'platform_admin'; organization_id: null }
);
declare module 'fastify' { interface FastifyRequest { principal: Principal | null } }

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const sessionToken = (request: FastifyRequest) => {
  const match = request.headers.authorization?.match(/^Bearer ([a-f0-9]{64})$/);
  return match?.[1];
};

type ChannelProxyInput = { proxyUrl?: unknown; stickyPort?: unknown };
type ProxyProof = ProxyLocation & { label: string; sharedIp: boolean };
const duplicateStickyPort = 'El puerto sticky ya está en uso. Elegí otro puerto.';
const contactPhone = `COALESCE(contact.phone_number,'+' || substring(c.external_id FROM '^([1-9][0-9]{6,14})@s[.]whatsapp[.]net$'),
  (SELECT m.metadata->>'contactPhone' FROM messages m WHERE m.conversation_id=c.id AND m.organization_id=c.organization_id
    AND m.metadata->>'contactPhone' ~ '^[+][1-9][0-9]{6,14}$' ORDER BY m.occurred_at DESC,m.id DESC LIMIT 1))`;
const phoneMappingJoin = `LEFT JOIN whatsapp_auth_state phone_mapping ON phone_mapping.channel_account_id=c.channel_account_id
  AND phone_mapping.key_type='lid-mapping' AND phone_mapping.key_id=substring(c.external_id FROM '^([0-9]+)@lid$') || '_reverse'`;
const phoneMappingFields = 'phone_mapping.key_id AS phone_mapping_key,phone_mapping.encrypted_value AS phone_mapping_value';

function withContactPhone<T extends { contact_phone: string | null; channel_account_id: string; phone_mapping_key: string | null; phone_mapping_value: string | null }>(
  { phone_mapping_key, phone_mapping_value, ...row }: T,
) {
  return { ...row, contact_phone: row.contact_phone ?? phoneFromStoredLid(row.channel_account_id, phone_mapping_key, phone_mapping_value) };
}
function validLeadDay(day: unknown): day is string {
  if (typeof day !== 'string' || !/^[1-9][0-9]{3}-[0-9]{2}-[0-9]{2}$/.test(day)) return false;
  const date = new Date(day);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === day;
}
// Match an owned number or the same direct WhatsApp message captured on two company lines.
const internalConversation = `(c.kind='individual' AND account.connection_type='whatsapp_web' AND (
  EXISTS (SELECT 1 FROM channel_accounts own WHERE own.organization_id=c.organization_id
    AND own.connection_type='whatsapp_web' AND (own.provider_account_id=c.external_id
      OR substring(c.external_id FROM '^([1-9][0-9]{6,14})@s[.]whatsapp[.]net$')=ltrim(own.phone_number, '+')))
  OR EXISTS (SELECT 1 FROM channel_diffusion_lines l WHERE l.organization_id=c.organization_id AND l.account_jid=c.external_id)
  OR EXISTS (
    SELECT 1 FROM messages original
    JOIN channel_accounts peer ON peer.organization_id=original.organization_id
      AND peer.id<>original.channel_account_id AND peer.connection_type='whatsapp_web'
    JOIN messages mirror ON mirror.organization_id=peer.organization_id AND mirror.channel_account_id=peer.id
      AND mirror.provider_message_id=original.provider_message_id AND mirror.direction<>original.direction
    JOIN conversations mirror_chat ON mirror_chat.id=mirror.conversation_id
      AND mirror_chat.organization_id=mirror.organization_id AND mirror_chat.kind='individual'
    WHERE original.conversation_id=c.id AND original.organization_id=c.organization_id
  )
))`;
const verifiedProxy = `a.proxy_encrypted IS NOT NULL AND a.proxy_exit_ip IS NOT NULL AND a.proxy_checked_at IS NOT NULL
  AND (a.proxy_label ~ '^socks5h?://([0-9]{1,3}[.]){3}[0-9]{1,3}:[0-9]{1,5}$'
    OR (a.proxy_sticky_port IS NOT NULL AND a.proxy_label ~ '^socks5h?://gw[.]dataimpulse[.]com:'))`;
const storedSession = `NOT a.needs_new_qr AND EXISTS (
  SELECT 1 FROM whatsapp_auth_state s WHERE s.channel_account_id=a.id AND s.key_type='credentials' AND s.key_id='main'
)`;

function stickyPortConflict(error: unknown) {
  const pgError = error as { code?: string; constraint?: string };
  return pgError.code === '23505' && pgError.constraint === 'channel_accounts_dataimpulse_sticky_port_unique';
}

async function prepareChannelProxy(pool: Pool, id: string, body: ChannelProxyInput | null, probe: typeof probeChannelProxy):
  Promise<{ encrypted: string; proof: ProxyProof } | { code: number; error: string }> {
  const value = typeof body?.proxyUrl === 'string' ? body.proxyUrl : '';
  const stickyPort = body?.stickyPort;
  const isSticky = stickyPort !== undefined;
  const parsed = isSticky ? parseProxyUrl(value) : null;
  const config = isSticky
    ? parsed && typeof stickyPort === 'number' && dataImpulseStickyProxy(parsed, stickyPort)
    : parseCustomSocks5Proxy(value);
  if (!config) return { code: 400, error: isSticky
    ? 'Ingresá un proxy SOCKS5 de DataImpulse con credenciales y un puerto sticky entre 10000 y 20000.'
    : 'Ingresá una IP pública en formato IP:puerto:usuario:contraseña.' };
  if (isSticky && (await pool.query('SELECT 1 FROM channel_accounts WHERE proxy_sticky_port=$1 AND id<>$2', [config.port, id])).rowCount) {
    return { code: 409, error: duplicateStickyPort };
  }
  let location: ProxyLocation;
  try { location = await probe(config); }
  catch { return { code: 422, error: 'No se pudo comprobar la IP y el país. Revisá el proxy y volvé a probar.' }; }
  let encrypted: string;
  try { encrypted = encryptProxy(config, id); }
  catch { return { code: 503, error: 'Falta configurar WHATSAPP_SESSION_KEY en el servidor.' }; }
  const shared = await pool.query('SELECT 1 FROM channel_accounts WHERE proxy_exit_ip=$1 AND id<>$2 LIMIT 1', [location.exitIp, id]);
  return { encrypted, proof: { ...location, label: maskProxy(config), sharedIp: Boolean(shared.rowCount) } };
}

export function registerAuth(
  app: FastifyInstance, pool: Pool, whatsapp: WhatsAppManager, probe = probeChannelProxy,
) {
  app.decorateRequest('principal', null);
  let photoDownloads = 0;
  const auditedRoutes: Record<string, string> = {
    'POST /api/auth/login': 'login', 'POST /api/auth/logout': 'logout',
    'POST /api/channels': 'channel.create', 'POST /api/channels/:id/connect': 'channel.connect',
    'POST /api/channels/:id/disconnect': 'channel.disconnect', 'DELETE /api/channels/:id': 'channel.delete', 'PUT /api/channels/:id/proxy': 'channel.proxy.update',
    'PATCH /api/conversations/:id': 'conversation.update', 'POST /api/conversations/:id/notes': 'note.create',
    'POST /api/conversations/:id/hide': 'conversation.hide',
    'POST /api/diffusion/messages': 'diffusion.message.create', 'DELETE /api/diffusion/messages/:id': 'diffusion.message.delete',
    'POST /api/campaigns': 'campaign.create', 'PATCH /api/campaigns/:id': 'campaign.update',
    'DELETE /api/campaigns/:id': 'campaign.delete', 'POST /api/campaigns/:id/launch': 'campaign.launch',
    'POST /api/campaigns/:id/pause': 'campaign.pause', 'POST /api/campaigns/:id/resume': 'campaign.resume',
    'POST /api/campaigns/:id/cancel': 'campaign.cancel',
    'PUT /api/diffusion': 'diffusion.configure', 'POST /api/diffusion/start': 'diffusion.start', 'POST /api/diffusion/pause': 'diffusion.pause',
    'POST /api/conversations/:id/messages': 'message.send', 'GET /api/audit': 'audit.read',
  };
  app.addHook('onSend', async (request, reply, payload) => {
    const action = auditedRoutes[request.method + ' ' + request.routeOptions.url];
    if (!action || (action === 'login' && reply.statusCode >= 200 && reply.statusCode < 300)) return payload;
    const candidate = (request.params as { id?: string } | null)?.id;
    const target = candidate && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(candidate) ? candidate : null;
    try {
      await pool.query('INSERT INTO security_audit (organization_id,actor_id,action,target_id,http_status) VALUES ($1,$2,$3,$4,$5)',
        [request.principal?.organization_id ?? null, request.principal?.id ?? null, action, target, reply.statusCode]);
    } catch { request.log.error({ code: 'security_audit_write_failed' }, 'No se pudo guardar la auditoría'); }
    return payload;
  });

  app.post('/api/auth/login', async (request, reply) => {
    const body = request.body as { email?: unknown; password?: unknown } | null;
    if (typeof body?.email !== 'string' || typeof body.password !== 'string' || body.email.length > 254 || body.password.length > 1024 || !body.email.trim()) {
      return reply.code(400).send({ error: 'Datos inválidos' });
    }
    const email = body.email.trim().toLowerCase();
    const key = digest(email);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('INSERT INTO auth_login_attempts (identity_hash) VALUES ($1) ON CONFLICT DO NOTHING', [key]);
      const attempts = await client.query<{ locked: boolean }>(
        'SELECT locked_until > now() AS locked FROM auth_login_attempts WHERE identity_hash = $1 FOR UPDATE', [key],
      );
      if (attempts.rows[0]?.locked) {
        await client.query('COMMIT');
        return reply.code(429).send({ error: 'Demasiados intentos. Intentalo más tarde.' });
      }
      const result = await client.query<Principal & { password_hash: string | null }>(
        `SELECT u.id, u.organization_id, u.role, u.display_name, u.password_hash
         FROM users u LEFT JOIN organizations o ON o.id = u.organization_id
         WHERE lower(u.email) = $1 AND u.status = 'active' AND (u.role = 'platform_admin' OR o.status = 'active')
         FOR UPDATE OF u`, [email],
      );
      const user = result.rows[0];
      const placeholder = 'scrypt:00000000000000000000000000000000:' + '0'.repeat(128);
      const valid = await verifyPassword(body.password, user?.password_hash ?? placeholder);
      if (!user || !user.password_hash || !valid) {
        await client.query(`UPDATE auth_login_attempts SET
          failures = CASE WHEN window_started_at < now() - interval '15 minutes' THEN 1 ELSE failures + 1 END,
          locked_until = CASE WHEN window_started_at >= now() - interval '15 minutes' AND failures + 1 >= 5 THEN now() + interval '15 minutes' ELSE NULL END,
          window_started_at = CASE WHEN window_started_at < now() - interval '15 minutes' THEN now() ELSE window_started_at END
          WHERE identity_hash = $1`, [key]);
        await client.query('COMMIT');
        return reply.code(401).send({ error: 'Credenciales inválidas' });
      }
      const token = randomBytes(32).toString('hex');
      await client.query("INSERT INTO auth_sessions (token_hash, user_id, expires_at) VALUES ($1, $2, now() + interval '8 hours')", [digest(token), user.id]);
      await client.query("INSERT INTO security_audit (organization_id,actor_id,action,http_status) VALUES ($1,$2,'login',200)", [user.organization_id, user.id]);
      await client.query('DELETE FROM auth_login_attempts WHERE identity_hash = $1', [key]);
      await client.query('COMMIT');
      request.principal = user;
      reply.header('Cache-Control', 'no-store');
      return { token, user: { id: user.id, organizationId: user.organization_id, role: user.role, displayName: user.display_name } };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }
  });

  async function authenticate(request: FastifyRequest, reply: FastifyReply) {
    const token = sessionToken(request);
    if (!token) { await reply.code(401).send({ error: 'Sesión requerida' }); return; }
    const result = await pool.query<Principal>(`SELECT u.id, u.organization_id, u.role, u.display_name
      FROM auth_sessions s JOIN users u ON u.id = s.user_id LEFT JOIN organizations o ON o.id = u.organization_id
      WHERE s.token_hash = $1 AND s.expires_at > now() AND u.status = 'active'
        AND (u.role = 'platform_admin' OR o.status = 'active')`, [digest(token)]);
    if (!result.rows[0]) { await reply.code(401).send({ error: 'Sesión inválida o vencida' }); return; }
    request.principal = result.rows[0];
    const action = auditedRoutes[request.method + ' ' + request.routeOptions.url];
    if (action && action !== 'audit.read') {
      const candidate = (request.params as { id?: string } | null)?.id;
      const target = candidate && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(candidate) ? candidate : null;
      try { await pool.query('INSERT INTO security_audit (organization_id,actor_id,action,target_id,http_status) VALUES ($1,$2,$3,$4,100)', [request.principal.organization_id,request.principal.id,action,target]); }
      catch { request.log.error({ code: 'security_audit_write_failed' }, 'No se pudo guardar la auditoría'); await reply.code(503).send({ error: 'Auditoría no disponible' }); }
    }
  }
  async function requireOperator(request: FastifyRequest, reply: FastifyReply) {
    await authenticate(request, reply);
    if (!reply.sent && request.principal?.role !== 'operator') await reply.code(403).send({ error: 'Permiso denegado' });
  }
  async function requirePlatformAdmin(request: FastifyRequest, reply: FastifyReply) {
    await authenticate(request, reply);
    if (!reply.sent && request.principal?.role !== 'platform_admin') await reply.code(403).send({ error: 'Permiso denegado' });
  }
  registerPlatformRoutes(app, pool, requirePlatformAdmin);
  registerQuickReplyRoutes(app, pool, requireOperator, requirePlatformAdmin);
  registerDiffusion(app, pool, requireOperator);
  registerCampaignRoutes(app, pool, requireOperator, whatsapp);
  registerBranding(app, pool, requireOperator, requirePlatformAdmin);
  app.get('/api/auth/me', { preHandler: authenticate }, async (request) => ({ user: request.principal }));
  app.post('/api/auth/logout', { preHandler: authenticate }, async (request, reply) => {
    await pool.query('DELETE FROM auth_sessions WHERE token_hash = $1', [digest(sessionToken(request)!)]);
    return reply.code(204).send();
  });
  app.get('/api/audit', { preHandler: requirePlatformAdmin }, async (request, reply) => {
    const { before = '' } = request.query as { before?: unknown };
    if (typeof before !== 'string' || (before !== '' && !/^[1-9][0-9]{0,17}$/.test(before))) return reply.code(400).send({ error: 'Solicitud inválida' });
    const result = await pool.query(`SELECT id,organization_id,actor_id,action,target_id,http_status,created_at
      FROM security_audit WHERE action LIKE 'platform.%' AND ($1='' OR id < NULLIF($1,'')::bigint)
      ORDER BY id DESC LIMIT 100`, [before]);
    reply.header('Cache-Control', 'no-store');
    return { events: result.rows };
  });
  app.get('/api/conversations', { preHandler: requireOperator }, async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    const { search = '', channel = '', status = '', operator = '', stage = '', scope = 'customers', unanswered = '', order = 'recent', limit = '20', offset = '0' } = query;
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if ([search, channel, status, operator, stage, limit, offset].some((value) => typeof value !== 'string') ||
      (scope !== 'customers' && scope !== 'internal') ||
      (unanswered !== '' && unanswered !== 'true') ||
      (order !== 'recent' && order !== 'unanswered') ||
      (search as string).length > 100 || (channel !== '' && !uuid.test(channel as string)) ||
      (operator !== '' && operator !== 'unassigned' && !uuid.test(operator as string)) ||
      (status !== '' && !['open', 'pending', 'resolved', 'spam'].includes(status as string)) ||
      (stage !== '' && !['incoming', 'converted', 'lost'].includes(stage as string)) ||
      !/^\d+$/.test(limit as string) || Number(limit) < 1 || Number(limit) > 100 ||
      !/^\d+$/.test(offset as string) || Number(offset) > 100000) return reply.code(400).send({ error: 'Filtros inválidos' });
    const result = await pool.query(`SELECT c.id,c.channel_account_id,c.contact_id,c.kind,c.status,c.lead_stage,c.last_message_at,c.assigned_user_id,
      COALESCE(contact.display_name, c.external_id) AS contact_name, ${contactPhone} AS contact_phone,
      ${phoneMappingFields},
      account.display_name AS channel_name, account.phone_number AS channel_phone, operator.display_name AS operator_name,
      (account.connection_type='whatsapp_web' AND account.connection_status<>'connected') AS channel_disconnected,
      (pending_reply.since IS NOT NULL) AS needs_reply,
      last.body AS last_message,last.message_type AS last_message_type,last.direction AS last_message_direction
      FROM conversations c
      JOIN channel_accounts account ON account.id=c.channel_account_id AND account.organization_id=c.organization_id
      LEFT JOIN contacts contact ON contact.id=c.contact_id AND contact.organization_id=c.organization_id
      ${phoneMappingJoin}
      LEFT JOIN users operator ON operator.id=c.assigned_user_id AND operator.organization_id=c.organization_id
      LEFT JOIN LATERAL (SELECT body,message_type,direction FROM messages m WHERE m.conversation_id=c.id AND m.organization_id=c.organization_id ORDER BY m.occurred_at DESC,m.id DESC LIMIT 1) last ON true
      LEFT JOIN LATERAL (
        SELECT occurred_at AS since FROM (
          SELECT m.direction,m.occurred_at FROM messages m
          WHERE $9='customers' AND c.kind='individual' AND account.connection_type='whatsapp_web'
            AND m.conversation_id=c.id AND m.organization_id=c.organization_id
            AND (m.direction='incoming' OR m.send_state IS NULL OR m.send_state='submitted' OR m.delivery_status>=2)
          ORDER BY m.occurred_at DESC,m.id DESC LIMIT 1
        ) latest WHERE latest.direction='incoming'
      ) pending_reply ON true
      WHERE c.organization_id=$1 AND ($2='' OR position(lower($2) in lower(concat_ws(' ',contact.display_name,contact.phone_number,c.external_id)))>0)
      AND ($3='' OR c.channel_account_id::text=$3) AND ($4='' OR c.status=$4)
      AND ($5='' OR ($5='unassigned' AND c.assigned_user_id IS NULL) OR c.assigned_user_id::text=$5)
      AND ($8='' OR c.lead_stage=$8)
      AND (${internalConversation})=($9='internal')
      AND (c.hidden_at IS NULL OR EXISTS (SELECT 1 FROM messages newer
        WHERE newer.conversation_id=c.id AND newer.organization_id=c.organization_id AND newer.direction='incoming'
          AND newer.created_at>c.hidden_at AND newer.occurred_at>=date_trunc('second',c.hidden_at)))
      AND ($10='' OR pending_reply.since IS NOT NULL)
      ORDER BY CASE WHEN $11='unanswered' THEN pending_reply.since END DESC NULLS LAST,
        c.last_message_at DESC NULLS LAST,c.id DESC LIMIT $6 OFFSET $7`,
    [request.principal!.organization_id, (search as string).trim(), channel, status, operator, Number(limit) + 1, Number(offset), stage, scope, unanswered, order]);
    return { conversations: result.rows.slice(0, Number(limit)).map(withContactPhone), hasMore: result.rows.length > Number(limit) };
  });
  app.get('/api/leads/daily', { preHandler: requireOperator }, async (request, reply) => {
    const { day } = request.query as { day?: unknown };
    if (!validLeadDay(day)) {
      return reply.code(400).send({ error: 'Fecha inválida' });
    }
    const { rows: [totals] } = await pool.query(`WITH period AS (
      SELECT $2::date::timestamp AT TIME ZONE 'America/Argentina/Buenos_Aires' AS starts_at,
             ($2::date + 1)::timestamp AT TIME ZONE 'America/Argentina/Buenos_Aires' AS ends_at
    ), lead_chats AS (
      SELECT c.id FROM conversations c JOIN channel_accounts account
        ON account.id=c.channel_account_id AND account.organization_id=c.organization_id
      WHERE c.organization_id=$1 AND c.kind='individual' AND account.connection_type='whatsapp_web'
        AND NOT ${internalConversation}
    ), latest_stage AS (
      SELECT DISTINCT ON (e.conversation_id) e.new_value
      FROM conversation_activity e JOIN lead_chats c ON c.id=e.conversation_id CROSS JOIN period p
      WHERE e.organization_id=$1 AND e.field='lead_stage' AND e.created_at>=p.starts_at AND e.created_at<p.ends_at
      ORDER BY e.conversation_id,e.created_at DESC,e.id DESC
    )
    SELECT (SELECT count(*)::int FROM lead_chats c CROSS JOIN period p
      JOIN LATERAL (SELECT m.occurred_at FROM messages m
        WHERE m.conversation_id=c.id AND m.organization_id=$1 AND m.direction='incoming'
        ORDER BY m.occurred_at,m.id LIMIT 1) first_message
      ON first_message.occurred_at>=p.starts_at AND first_message.occurred_at<p.ends_at) AS incoming,
      count(*) FILTER (WHERE new_value='converted')::int AS converted,
      count(*) FILTER (WHERE new_value='lost')::int AS lost FROM latest_stage`, [request.principal!.organization_id, day]);
    reply.header('Cache-Control', 'no-store');
    return totals;
  });
  app.get('/api/leads/daily/contacts', { preHandler: requireOperator }, async (request, reply) => {
    const { day, offset = '0' } = request.query as Record<string, unknown>;
    if (!validLeadDay(day) || typeof offset !== 'string' || !/^\d+$/.test(offset) || Number(offset) > 100000) {
      return reply.code(400).send({ error: 'Filtros inválidos' });
    }
    const result = await pool.query(`WITH period AS (
      SELECT $2::date::timestamp AT TIME ZONE 'America/Argentina/Buenos_Aires' AS starts_at,
        ($2::date+1)::timestamp AT TIME ZONE 'America/Argentina/Buenos_Aires' AS ends_at
    )
    SELECT c.id,c.channel_account_id,COALESCE(contact.display_name,c.external_id) AS contact_name,
      ${contactPhone} AS contact_phone,${phoneMappingFields},first_message.occurred_at AS first_message_at,c.lead_stage
    FROM conversations c JOIN channel_accounts account ON account.id=c.channel_account_id AND account.organization_id=c.organization_id
    LEFT JOIN contacts contact ON contact.id=c.contact_id AND contact.organization_id=c.organization_id
    ${phoneMappingJoin}
    CROSS JOIN period p
    JOIN LATERAL (SELECT m.occurred_at FROM messages m WHERE m.conversation_id=c.id AND m.organization_id=c.organization_id
      AND m.direction='incoming' ORDER BY m.occurred_at,m.id LIMIT 1) first_message
      ON first_message.occurred_at>=p.starts_at AND first_message.occurred_at<p.ends_at
    WHERE c.organization_id=$1 AND c.kind='individual' AND account.connection_type='whatsapp_web' AND NOT ${internalConversation}
    ORDER BY first_message.occurred_at,c.id LIMIT 51 OFFSET $3`, [request.principal!.organization_id, day, Number(offset)]);
    return { contacts: result.rows.slice(0, 50).map(withContactPhone), hasMore: result.rows.length > 50 };
  });
  app.get('/api/inbox/arrivals', { preHandler: requireOperator }, async (request) => {
    const { rows: [latest] } = await pool.query<{ cursor: string }>(`
      SELECT to_char(m.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US') || '/' || m.id::text AS cursor
      FROM messages m JOIN conversations c ON c.id=m.conversation_id AND c.organization_id=m.organization_id
      JOIN channel_accounts account ON account.id=c.channel_account_id AND account.organization_id=c.organization_id
      WHERE m.organization_id=$1 AND m.direction='incoming' AND c.kind='individual'
        AND account.connection_type='whatsapp_web' AND NOT ${internalConversation}
      ORDER BY m.created_at DESC,m.id DESC LIMIT 1
    `, [request.principal!.organization_id]);
    return { cursor: latest?.cursor ?? null };
  });
  app.get('/api/inbox/options', { preHandler: requireOperator }, async (request) => {
    const org = request.principal!.organization_id;
    const [channels, operators] = await Promise.all([
      pool.query('SELECT id,display_name,phone_number FROM channel_accounts WHERE organization_id=$1 AND archived_at IS NULL ORDER BY display_name,id', [org]),
      pool.query("SELECT id,display_name FROM users WHERE organization_id=$1 AND role='operator' AND status='active' AND archived_at IS NULL ORDER BY display_name,id", [org]),
    ]);
    return { channels: channels.rows, operators: operators.rows };
  });

  const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  app.post('/api/conversations/:id/hide', { preHandler: requireOperator }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const unavailable = { error: 'Conversación no encontrada' };
    if (!uuidPattern.test(id)) return reply.code(404).send(unavailable);
    const result = await pool.query('UPDATE conversations SET hidden_at=clock_timestamp() WHERE id=$1 AND organization_id=$2',
      [id, request.principal!.organization_id]);
    return result.rowCount ? reply.code(204).send() : reply.code(404).send(unavailable);
  });
  app.get('/api/conversations/:id/images/:messageId', { preHandler: requireOperator }, async (request, reply) => {
    const { id, messageId } = request.params as { id: string; messageId: string };
    const unavailable = { error: 'La foto no está disponible.' };
    if (!uuidPattern.test(id) || !uuidPattern.test(messageId)) return reply.code(404).send(unavailable);
    const { rows: [photo] } = await pool.query<{ reference: ImageReference | null; proxy_encrypted: string | null; channel_account_id: string }>(`
      SELECT m.metadata->'image' AS reference,a.proxy_encrypted,m.channel_account_id
      FROM messages m JOIN channel_accounts a ON a.id=m.channel_account_id AND a.organization_id=m.organization_id
      WHERE m.id=$1 AND m.conversation_id=$2 AND m.organization_id=$3 AND m.message_type='image'
    `, [messageId, id, request.principal!.organization_id]);
    if (!photo?.reference || !photo.proxy_encrypted) return reply.code(404).send(unavailable);
    if (photoDownloads >= 8) return reply.code(429).send({ error: 'Hay varias fotos cargando. Volvé a intentar.' });
    photoDownloads++;
    try {
      const image = await downloadChatImage(photo.reference, photo.proxy_encrypted, photo.channel_account_id);
      return reply.header('X-Content-Type-Options', 'nosniff').type(image.type).send(image.data);
    } catch {
      return reply.code(422).send({ error: 'No se pudo recuperar la foto de WhatsApp.' });
    } finally { photoDownloads--; }
  });
  app.patch('/api/conversations/:id', { preHandler: requireOperator }, async (request, reply) => {
    const id = (request.params as { id: string }).id;
    const body = request.body as { status?: unknown; assignedUserId?: unknown; leadStage?: unknown } | null;
    if (!uuidPattern.test(id) || !body || (body.status === undefined && body.assignedUserId === undefined && body.leadStage === undefined) ||
      (body.leadStage !== undefined && (typeof body.leadStage !== 'string' || !['incoming', 'converted', 'lost'].includes(body.leadStage))) ||
      (body.status !== undefined && (typeof body.status !== 'string' || !['open', 'pending', 'resolved'].includes(body.status))) ||
      (body.assignedUserId !== undefined && body.assignedUserId !== null && (typeof body.assignedUserId !== 'string' || !uuidPattern.test(body.assignedUserId)))) return reply.code(400).send({ error: 'Datos inválidos' });
    const org = request.principal!.organization_id;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [id]);
      const current = await client.query<{status: string; assigned_user_id: string | null; lead_stage: string}>('SELECT status,assigned_user_id,lead_stage FROM conversations WHERE id=$1 AND organization_id=$2 FOR UPDATE', [id, org]);
      if (!current.rowCount) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Conversación no encontrada' }); }
      if (body.assignedUserId && !(await client.query("SELECT 1 FROM users WHERE id=$1 AND organization_id=$2 AND role='operator' AND status='active' AND archived_at IS NULL", [body.assignedUserId, org])).rowCount) { await client.query('ROLLBACK'); return reply.code(400).send({ error: 'Responsable inválido' }); }
      const old = current.rows[0]!;
      const assigned = body.assignedUserId === undefined ? old.assigned_user_id : body.assignedUserId as string | null;
      const status = body.status === undefined ? old.status : body.status as string;
      const leadStage = body.leadStage === undefined ? old.lead_stage : body.leadStage as string;
      if (body.status !== undefined || body.assignedUserId !== undefined) {
        await client.query('UPDATE conversations SET status=$1,assigned_user_id=$2 WHERE id=$3 AND organization_id=$4', [status, assigned, id, org]);
      }
      if (leadStage !== old.lead_stage) {
        await client.query('UPDATE conversations SET lead_stage=$1 WHERE id=$2 AND organization_id=$3', [leadStage, id, org]);
      }
      for (const [field, previous, next] of [['status', old.status, status], ['assigned_user_id', old.assigned_user_id, assigned], ['lead_stage', old.lead_stage, leadStage]]) {
        if (previous !== next) await client.query('INSERT INTO conversation_activity (organization_id,conversation_id,actor_id,field,old_value,new_value) VALUES ($1,$2,$3,$4,$5,$6)', [org,id,request.principal!.id,field,previous,next]);
      }
      await client.query('COMMIT');
      return { status, assigned_user_id: assigned, ...(body.leadStage !== undefined ? { lead_stage: leadStage } : {}) };
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  });
  app.get('/api/conversations/:id/:section', { preHandler: requireOperator }, async (request, reply) => {
    const { id, section } = request.params as { id: string; section: string };
    if (!uuidPattern.test(id) || !['notes', 'activity'].includes(section)) return reply.code(404).send({ error: 'No encontrado' });
    const org = request.principal!.organization_id;
    if (!(await pool.query('SELECT 1 FROM conversations WHERE id=$1 AND organization_id=$2', [id, org])).rowCount) return reply.code(404).send({ error: 'Conversación no encontrada' });
    const result = section === 'notes'
      ? await pool.query('SELECT n.id,n.body,n.created_at,u.display_name AS author FROM conversation_notes n JOIN users u ON u.id=n.author_id AND u.organization_id=n.organization_id WHERE n.conversation_id=$1 AND n.organization_id=$2 ORDER BY n.created_at DESC,n.id DESC', [id,org])
      : await pool.query('SELECT a.id,a.field,a.old_value,a.new_value,a.created_at,u.display_name AS actor,old_user.display_name AS old_name,new_user.display_name AS new_name FROM conversation_activity a JOIN users u ON u.id=a.actor_id AND u.organization_id=a.organization_id LEFT JOIN users old_user ON old_user.id::text=a.old_value AND old_user.organization_id=a.organization_id AND a.field=\'assigned_user_id\' LEFT JOIN users new_user ON new_user.id::text=a.new_value AND new_user.organization_id=a.organization_id AND a.field=\'assigned_user_id\' WHERE a.conversation_id=$1 AND a.organization_id=$2 ORDER BY a.id DESC', [id,org]);
    reply.header('Cache-Control', 'no-store');
    return { [section]: result.rows };
  });
  app.post('/api/conversations/:id/notes', { preHandler: requireOperator }, async (request, reply) => {
    const id = (request.params as { id: string }).id;
    const body = request.body as { body?: unknown } | null;
    if (!uuidPattern.test(id) || typeof body?.body !== 'string' || !body.body.trim() || body.body.length > 4000) return reply.code(400).send({ error: 'Nota inválida' });
    const org = request.principal!.organization_id;
    const result = await pool.query('INSERT INTO conversation_notes (organization_id,conversation_id,author_id,body) SELECT $1,id,$3,$4 FROM conversations WHERE id=$2 AND organization_id=$1 RETURNING id', [org,id,request.principal!.id,body.body.trim()]);
    if (!result.rowCount) return reply.code(404).send({ error: 'Conversación no encontrada' });
    return reply.code(201).send(result.rows[0]);
  });
  app.get('/api/conversations/:id/messages', { preHandler: requireOperator }, async (request, reply) => {
    const id = (request.params as { id: string }).id;
    const { before = '' } = request.query as { before?: string };
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!uuid.test(id) || typeof before !== 'string' || (before !== '' && !uuid.test(before))) return reply.code(400).send({ error: 'Solicitud inválida' });
    const org = request.principal!.organization_id;
    const conversation = await pool.query(`SELECT c.id,c.channel_account_id,c.kind,c.status,c.lead_stage,c.assigned_user_id,${contactPhone} AS contact_phone,${phoneMappingFields},c.external_id,COALESCE(contact.display_name,c.external_id) AS contact_name,
      a.display_name AS channel_name,a.phone_number AS channel_phone,a.connection_type
      FROM conversations c JOIN channel_accounts a ON a.id=c.channel_account_id AND a.organization_id=c.organization_id
      LEFT JOIN contacts contact ON contact.id=c.contact_id AND contact.organization_id=c.organization_id
      ${phoneMappingJoin}
      WHERE c.id=$1 AND c.organization_id=$2`, [id, org]);
    if (!conversation.rowCount) return reply.code(404).send({ error: 'Conversación no encontrada' });
    const messages = await pool.query(`SELECT id,direction,message_type,body,occurred_at,sender_external_id,delivery_status,send_state,
      (message_type='image' AND metadata ? 'image') AS has_image
      FROM messages WHERE conversation_id=$1 AND organization_id=$2 AND ($3='' OR (occurred_at,id) <
        (SELECT anchor.occurred_at,anchor.id FROM messages anchor WHERE anchor.id::text=$3 AND anchor.conversation_id=$1 AND anchor.organization_id=$2))
      ORDER BY occurred_at DESC,id DESC LIMIT 51`, [id, org, before]);
    reply.header('Cache-Control', 'no-store');
    return { current_user_id: request.principal!.id, conversation: withContactPhone(conversation.rows[0]), messages: messages.rows.slice(0, 50).reverse(), hasMore: messages.rows.length > 50 };
  });
  app.post('/api/conversations/:id/messages', { preHandler: requireOperator }, async (request, reply) => {
    const id = (request.params as { id: string }).id;
    const body = request.body as { id?: unknown; text?: unknown } | null;
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!uuid.test(id) || typeof body?.id !== 'string' || !uuid.test(body.id) || typeof body.text !== 'string' || !body.text.trim() || body.text.length > 4096) return reply.code(400).send({ error: 'Mensaje inválido' });
    const org = request.principal!.organization_id;
    const client = await pool.connect();
    try {
    await client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [id]);
    const conv = await client.query<{ channel_account_id: string; external_id: string; connection_type: string; assigned_user_id: string | null }>(`SELECT c.channel_account_id,c.external_id,c.assigned_user_id,a.connection_type FROM conversations c
      JOIN channel_accounts a ON a.id=c.channel_account_id AND a.organization_id=c.organization_id WHERE c.id=$1 AND c.organization_id=$2`, [id, org]);
    const target = conv.rows[0];
    if (!target) return reply.code(404).send({ error: 'Conversación no encontrada' });
    const existing = async () => {
      const found = await client.query<{ conversation_id: string; body: string; send_state: string | null }>('SELECT conversation_id,body,send_state FROM messages WHERE id=$1 AND organization_id=$2', [body.id, org]);
      return found.rows[0];
    };
    const prior = await existing();
    if (prior) {
      if (prior.conversation_id !== id || prior.body !== body.text || !prior.send_state) return reply.code(409).send({ error: 'Identificador de envío ya utilizado' });
      return reply.code(202).send({ id: body.id, send_state: prior.send_state });
    }
    if (target.connection_type !== 'whatsapp_web' || !/@(s\.whatsapp\.net|lid|g\.us)$/.test(target.external_id)) return reply.code(409).send({ error: 'Este canal no permite enviar mensajes' });
    if (whatsapp.get(target.channel_account_id).state !== 'connected') return reply.code(409).send({ error: 'El canal está desconectado' });
    const externalId = generateMessageIDV2();
    const inserted = await client.query(`INSERT INTO messages(id,organization_id,channel_account_id,conversation_id,provider_message_id,direction,message_type,body,occurred_at,send_state)
      VALUES ($1,$2,$3,$4,$5,'outgoing','text',$6,now(),'sending') ON CONFLICT (id) DO NOTHING RETURNING id`, [body.id, org, target.channel_account_id, id, externalId, body.text]);
    if (!inserted.rowCount) {
      const concurrent = await existing();
      if (!concurrent || concurrent.conversation_id !== id || concurrent.body !== body.text || !concurrent.send_state) return reply.code(409).send({ error: 'Identificador de envío ya utilizado' });
      return reply.code(202).send({ id: body.id, send_state: concurrent.send_state });
    }
    await client.query('UPDATE conversations SET last_message_at=GREATEST(COALESCE(last_message_at,now()),now()) WHERE id=$1 AND organization_id=$2', [id, org]);
    let state = 'submitted';
    try { await whatsapp.sendText(target.channel_account_id, target.external_id, body.text, externalId); }
    catch { state = 'unknown'; request.log.warn({ code: 'whatsapp_send_unconfirmed' }, 'Resultado de envío incierto'); }
    if (state === 'submitted' && target.assigned_user_id === null) {
      await client.query(`WITH submitted AS (
        UPDATE messages SET send_state='submitted' WHERE id=$1 AND organization_id=$2 RETURNING conversation_id,organization_id
      ), assigned AS (
        UPDATE conversations c SET assigned_user_id=$3 FROM submitted
        WHERE c.id=submitted.conversation_id AND c.organization_id=submitted.organization_id AND c.assigned_user_id IS NULL
          AND EXISTS (SELECT 1 FROM users WHERE id=$3 AND organization_id=$2
            AND role='operator' AND status='active' AND archived_at IS NULL)
        RETURNING c.id,c.organization_id
      )
      INSERT INTO conversation_activity (organization_id,conversation_id,actor_id,field,new_value)
      SELECT organization_id,id,$3,'assigned_user_id',$3::uuid::text FROM assigned`, [body.id, org, request.principal!.id]);
    } else {
      await client.query('UPDATE messages SET send_state=$1 WHERE id=$2 AND organization_id=$3', [state, body.id, org]);
    }
    return reply.code(202).send({ id: body.id, send_state: state });
    } finally { try { await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [id]); } finally { client.release(); } }
  });
  app.get('/api/channels', { preHandler: requireOperator }, async (request) => {
    const result = await pool.query<{ id: string; connection_type: string; connection_status: string; needs_new_qr: boolean }>(`SELECT
      id,phone_number,display_name,connection_status,connection_type,proxy_label,proxy_exit_ip,proxy_country_code,proxy_checked_at,
      proxy_sticky_port,proxy_previous_ip,proxy_changed_ip,proxy_ip_changed_at,needs_new_qr,
      (phone_number IS NOT NULL OR provider_account_id IS NOT NULL) AS linked_account,
      (${storedSession}) AS can_resume,
      (${verifiedProxy}) AS proxy_ready
      FROM channel_accounts a WHERE organization_id=$1 AND a.archived_at IS NULL`, [request.principal!.organization_id]);
    return { channels: result.rows.map((channel) => {
      if (channel.connection_type !== 'whatsapp_web') return channel;
      const live = whatsapp.get(channel.id);
      const connectionStatus = live.state === 'disconnected'
        ? channel.needs_new_qr ? 'needs_new_qr' : channel.connection_status === 'revoked' ? 'revoked' : 'disconnected'
        : live.state;
      return { ...channel, connection_status: connectionStatus,
        reconnects: live.reconnects, last_error: live.lastError, next_retry_at: live.nextRetryAt };
    }) };
  });
  app.post('/api/channels', { preHandler: requireOperator }, async (request, reply) => {
    const body = request.body as (ChannelProxyInput & { displayName?: unknown }) | null;
    if (typeof body?.displayName !== 'string' || !body.displayName.trim() || body.displayName.length > 100) return reply.code(400).send({ error: 'Nombre inválido' });
    const id = randomUUID();
    const inputsProvided = body.proxyUrl !== undefined || body.stickyPort !== undefined;
    const prepared = inputsProvided ? await prepareChannelProxy(pool, id, body, probe) : null;
    if (prepared && 'error' in prepared) return reply.code(prepared.code).send({ error: prepared.error });
    const proof = prepared?.proof;
    try {
      const result = await pool.query<{ id: string }>(`WITH available AS (SELECT id FROM organizations WHERE id=$1 AND status='active' FOR SHARE)
        INSERT INTO channel_accounts (id,organization_id,display_name,connection_type,connection_status,created_by_user_id,
          proxy_encrypted,proxy_label,proxy_exit_ip,proxy_country_code,proxy_checked_at)
        SELECT $4,id,$2,'whatsapp_web','disconnected',$3,$5,$6,$7,$8,CASE WHEN $5::text IS NOT NULL THEN now() END
        FROM available RETURNING id`, [request.principal!.organization_id, body.displayName.trim(), request.principal!.id, id,
        prepared?.encrypted ?? null, proof?.label ?? null, proof?.exitIp ?? null, proof?.countryCode ?? null]);
      if (!result.rows[0]) return reply.code(404).send({ error: 'Empresa no disponible.' });
      return reply.code(201).send(proof ? { id, proxy: proof } : { id });
    } catch (error) {
      if (stickyPortConflict(error)) return reply.code(409).send({ error: duplicateStickyPort });
      throw error;
    }
  });
  async function ownChannel(request: FastifyRequest, reply: FastifyReply) {
    const id = (request.params as { id: string }).id;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) { await reply.code(404).send({ error: 'Canal no encontrado' }); return; }
    const result = await pool.query("SELECT id FROM channel_accounts WHERE id=$1 AND organization_id=$2 AND connection_type='whatsapp_web' AND archived_at IS NULL", [id, request.principal!.organization_id]);
    if (!result.rowCount) await reply.code(404).send({ error: 'Canal no encontrado' });
  }
  app.post('/api/channels/:id/connect', { preHandler: [requireOperator, ownChannel] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const resumeOnly = (request.body as { resumeOnly?: unknown } | null)?.resumeOnly === true;
    const { rows: [state] } = await pool.query<{ available: boolean; ready: boolean; can_resume: boolean; previous_status: string; changed: boolean }>(`WITH available AS (
      SELECT id FROM organizations WHERE id=$2 AND status='active' FOR SHARE
    ), target AS MATERIALIZED (
      SELECT a.id,a.connection_status AS previous_status,(${verifiedProxy}) AS ready,(${storedSession}) AS can_resume
      FROM channel_accounts a JOIN available o ON a.organization_id=o.id
      WHERE a.id=$1 AND a.archived_at IS NULL FOR UPDATE OF a
    ), starting AS (
      UPDATE channel_accounts a SET connection_status='awaiting_qr' FROM target t
      WHERE a.id=t.id AND t.ready AND (NOT $3::boolean OR t.can_resume) AND t.previous_status IN ('revoked','disconnected') RETURNING a.id
    )
    SELECT EXISTS (SELECT 1 FROM available) AS available,
      (SELECT ready FROM target) AS ready, (SELECT previous_status FROM target) AS previous_status,
      (SELECT can_resume FROM target) AS can_resume,
      EXISTS (SELECT 1 FROM starting) AS changed`, [id, request.principal!.organization_id, resumeOnly]);
    if (!state?.available) return reply.code(404).send({ error: 'Empresa no disponible.' });
    if (!state.ready) return reply.code(409).send({ error: 'Probá y guardá el proxy SOCKS5 antes de generar el QR.' });
    const qrRequired = { error: 'La línea necesita un nuevo QR.' };
    if (resumeOnly && !state.can_resume) return reply.code(409).send(qrRequired);
    try { await whatsapp.start(id, resumeOnly); return reply.code(202).send({ status: 'starting' }); }
    catch (error) {
      if (error instanceof StoredSessionRequired) return reply.code(409).send(qrRequired);
      if (state.changed) await pool.query("UPDATE channel_accounts SET connection_status=$2 WHERE id=$1 AND connection_status='awaiting_qr'", [id, state.previous_status]);
      return reply.code(503).send({ error: 'No se pudo iniciar la conexión. Comprobá que el proxy esté disponible.' });
    }
  });
  app.get('/api/channels/:id/connection', { preHandler: [requireOperator, ownChannel] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const result = whatsapp.get(id);
    const state = result.state === 'disconnected' && (await pool.query(
      "SELECT 1 FROM channel_accounts WHERE id=$1 AND organization_id=$2 AND needs_new_qr",
      [id, request.principal!.organization_id],
    )).rowCount ? 'needs_new_qr' : result.state;
    reply.header('Cache-Control', 'no-store');
    return { status: state, qr: result.qr ? await QRCode.toDataURL(result.qr, { errorCorrectionLevel: 'M' }) : null,
      exitIp: result.exitIp, ...(result.countryCode ? { countryCode: result.countryCode } : {}), reconnects: result.reconnects, lastError: result.lastError, nextRetryAt: result.nextRetryAt };
  });
  app.put('/api/channels/:id/proxy', { preHandler: [requireOperator, ownChannel] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const org = request.principal!.organization_id;
    const unavailable = { error: 'Desvinculá la línea antes de cambiar su proxy.' };
    const editable = "archived_at IS NULL AND connection_status IN ('disconnected','revoked') AND phone_number IS NULL AND provider_account_id IS NULL";
    if (whatsapp.isActive(id) || !(await pool.query(
      `SELECT 1 FROM channel_accounts WHERE id=$1 AND organization_id=$2 AND ${editable}`, [id, org],
    )).rowCount) return reply.code(409).send(unavailable);
    const prepared = await prepareChannelProxy(pool, id, request.body as ChannelProxyInput | null, probe);
    if ('error' in prepared) return reply.code(prepared.code).send({ error: prepared.error });
    if (whatsapp.isActive(id)) return reply.code(409).send(unavailable);
    const { proof, encrypted } = prepared;
    try {
      const result = await pool.query(`UPDATE channel_accounts SET proxy_encrypted=$3, proxy_label=$4,
        ${proxyIpChangeAssignments}, proxy_country_code=$6
        WHERE id=$1 AND organization_id=$5 AND ${editable}`, [id, proof.exitIp, encrypted, proof.label, org, proof.countryCode]);
      if (!result.rowCount) return reply.code(409).send(unavailable);
    } catch (error) {
      if (stickyPortConflict(error)) return reply.code(409).send({ error: duplicateStickyPort });
      throw error;
    }
    return reply.code(200).send({ proxy: proof });
  });
  app.delete('/api/channels/:id', { preHandler: [requireOperator, ownChannel] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const retained = { error: 'Desvinculá la línea y cerrá su sesión antes de quitarla.' };
    if (whatsapp.isActive(id)) return reply.code(409).send(retained);
    try {
      const { rows: [result] } = await pool.query<{ removed: boolean }>(`WITH eligible AS MATERIALIZED (
        SELECT a.id, EXISTS (SELECT 1 FROM conversations c
          WHERE c.channel_account_id=a.id AND c.organization_id=a.organization_id) AS has_history
        FROM channel_accounts a WHERE a.id=$1 AND a.organization_id=$2 AND a.archived_at IS NULL
          AND a.connection_type='whatsapp_web' AND a.connection_status IN ('disconnected','revoked')
          AND a.phone_number IS NULL AND a.provider_account_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM whatsapp_auth_state s WHERE s.channel_account_id=a.id)
        FOR UPDATE OF a
      ), archived AS (
        UPDATE channel_accounts a SET archived_at=now(),proxy_encrypted=NULL,proxy_label=NULL,
          proxy_exit_ip=NULL,proxy_country_code=NULL,proxy_checked_at=NULL
        FROM eligible e WHERE a.id=e.id AND e.has_history RETURNING a.id
      ), deleted AS (
        DELETE FROM channel_accounts a USING eligible e WHERE a.id=e.id AND NOT e.has_history RETURNING a.id
      ) SELECT EXISTS (SELECT 1 FROM archived UNION ALL SELECT 1 FROM deleted) AS removed`,
        [id, request.principal!.organization_id]);
      return result?.removed ? reply.code(204).send() : reply.code(409).send(retained);
    } catch (error) {
      if ((error as { code?: string }).code === '23503') return reply.code(409).send(retained);
      throw error;
    }
  });
  app.post('/api/channels/:id/disconnect', { preHandler: [requireOperator, ownChannel] }, async (request, reply) => {
    try {
      const result = await whatsapp.disconnect((request.params as { id: string }).id);
      return reply.header('X-WhatsApp-Unlink', result).code(204).send();
    }
    catch { return reply.code(409).send({ error: 'No se pudo desvincular. Comprobá el estado e intentá nuevamente.' }); }
  });
}
