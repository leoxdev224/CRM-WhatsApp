import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import Fastify from 'fastify';
import pg from 'pg';
import { registerAuth } from '../src/auth/routes.js';
import { CampaignWorker } from '../src/crm/campaign-worker.js';
import { unsubscribeFooter, unsubscribeReply } from '../src/crm/campaign-policy.js';
import type { CampaignTransport } from '../src/crm/campaign-policy.js';
import { WhatsAppIngestion } from '../src/whatsapp/ingestion.js';
import type { WhatsAppManager } from '../src/whatsapp/manager.js';

const at = (time: string, day = '06') => new Date(`2026-12-${day}T${time}:00-03:00`);
const plus = (time: Date, seconds: number) => new Date(time.getTime() + seconds * 1000);
type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';

async function setup(t: TestContext) {
  const pool = new pg.Pool({ connectionTimeoutMillis: 3000, query_timeout: 5000 });
  const app = Fastify();
  const calls: { channel: string; jid: string; body: string; providerId: string }[] = [];
  const errors: string[] = [];
  const connected = new Set<string>();
  let fail = false;
  const transport: CampaignTransport = {
    get: id => ({ state: connected.has(id) ? 'connected' : 'disconnected' }),
    async sendText(channel, jid, body, providerId) {
      calls.push({ channel, jid, body, providerId });
      if (fail) throw new Error('No se pudo confirmar');
    },
  };
  const worker = new CampaignWorker(pool, transport, code => errors.push(code));
  const ingestion = new WhatsAppIngestion(pool, code => errors.push(code));
  registerAuth(app, pool, {} as WhatsAppManager, transport);
  const organizations: string[] = [];
  t.after(async () => {
    await worker.stop();
    await ingestion.stop();
    await app.close();
    for (const table of ['campaign_opt_out_replies', 'campaign_recipients', 'campaigns', 'whatsapp_pending_statuses', 'messages',
      'whatsapp_message_events', 'conversations', 'contact_identities', 'contact_tags', 'contacts', 'tags', 'channel_accounts', 'security_audit', 'users']) {
      await pool.query(`DELETE FROM ${table} WHERE organization_id=ANY($1::uuid[])`, [organizations]);
    }
    await pool.query('DELETE FROM organizations WHERE id=ANY($1::uuid[])', [organizations]);
    await pool.end();
  });

  async function tenant() {
    const organization = randomUUID(), user = randomUUID(), channel = randomUUID(), tag = randomUUID();
    const token = randomBytes(32).toString('hex');
    organizations.push(organization);
    await pool.query('INSERT INTO organizations(id,name,slug) VALUES ($1,$1::uuid::text,$1::uuid::text)', [organization]);
    await pool.query("INSERT INTO users(id,organization_id,email,display_name) VALUES ($1,$2,$3,'Operador')", [user, organization, `${user}@example.test`]);
    await pool.query("INSERT INTO auth_sessions(token_hash,user_id,expires_at) VALUES ($1,$2,now()+interval '1 hour')", [createHash('sha256').update(token).digest('hex'), user]);
    await pool.query("INSERT INTO channel_accounts(id,organization_id,display_name,connection_type,connection_status) VALUES ($1,$2,'Línea','whatsapp_web','connected')", [channel, organization]);
    connected.add(channel);
    await pool.query("INSERT INTO tags(id,organization_id,name) VALUES ($1,$2,'Audiencia')", [tag, organization]);
    const { rows: [stage] } = await pool.query<{ id: string }>('SELECT id FROM pipeline_stages WHERE organization_id=$1 ORDER BY position LIMIT 1', [organization]);
    const call = (method: Method, url: string, payload?: object) => app.inject({ method, url, headers: { authorization: `Bearer ${token}` }, ...(payload ? { payload } : {}) });
    async function contact(phone: string | null, options: { optIn?: boolean; optedOut?: boolean; tagged?: boolean; staged?: boolean; name?: string } = {}) {
      const id = randomUUID();
      await pool.query(`INSERT INTO contacts(id,organization_id,phone_number,display_name,marketing_opt_in,opted_out_at,stage_id)
        VALUES ($1,$2,$3,$4,$5,CASE WHEN $6 THEN now() END,$7)`,
      [id, organization, phone, options.name ?? 'Ana', options.optIn ?? !options.optedOut, options.optedOut ?? false, options.staged ? stage!.id : null]);
      if (options.tagged !== false) await pool.query('INSERT INTO contact_tags (contact_id,tag_id,organization_id) VALUES ($1,$2,$3)', [id, tag, organization]);
      return id;
    }
    const draft = (extra: object = {}) => ({ name: 'Campaña de prueba', channelAccountId: channel, body: 'Hola {nombre}', tagIds: [tag], ...extra });
    async function create(extra: object = {}) {
      const response = await call('POST', '/api/campaigns', draft(extra));
      assert.equal(response.statusCode, 201, response.body);
      return response.json().id as string;
    }
    const route = (id: string, suffix = '') => `/api/campaigns/${id}${suffix}`;
    async function action(id: string, actionName: 'launch' | 'resume' | 'cancel' | 'pause') {
      const response = await call('POST', route(id, `/${actionName}`));
      assert.equal(response.statusCode, 200, response.body);
      return response.json().status as string;
    }
    async function get(id: string) {
      const response = await call('GET', route(id));
      assert.equal(response.statusCode, 200, response.body);
      return response.json().campaign;
    }
    return { organization, user, channel, tag, stage: stage!.id, contact, draft, call, create, action, get, route };
  }

  async function settleIngestion(organization: string) {
    for (let attempt = 0; attempt < 50; attempt++) {
      await ingestion.drain();
      if ((await pool.query("SELECT 1 FROM whatsapp_message_events WHERE organization_id=$1 AND status<>'processed'", [organization])).rowCount === 0) return;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error('No terminó la ingesta de prueba');
  }
  return { pool, worker, ingestion, settleIngestion, calls, errors, connected, tenant, transport, setFailure(value: boolean) { fail = value; } };
}

test('campañas aíslan empresas, validan audiencia y guardan solo contactos elegibles', async t => {
  const { pool, tenant, worker, ingestion, settleIngestion, calls, errors } = await setup(t);
  const a = await tenant(), b = await tenant();
  await a.contact('+5491100100001');
  await a.contact('+5491100100002', { optIn: false });
  await a.contact('+5491100100003', { optedOut: true });
  await a.contact(null);
  await a.contact('+5491100100004', { tagged: false, staged: true, name: 'Beto' });
  await b.contact('+5491100100005');
  const other = await b.create();
  const id = await a.create({ stageId: a.stage });
  assert.equal((await a.call('GET', '/api/campaigns')).json().campaigns[0].id, id);
  assert.equal((await b.call('GET', '/api/campaigns')).json().campaigns[0].id, other);
  for (const foreign of [[a, other], [b, id]] as const) {
    const [actor, target] = foreign;
    for (const [method, suffix, data] of [['GET', ''], ['GET', '/recipients'], ['PATCH', '', { name: 'Otro' }], ['POST', '/launch'], ['DELETE', '']] as const) {
      assert.equal((await actor.call(method, actor.route(target, suffix), data)).statusCode, 404);
    }
  }
  assert.equal((await a.call('POST', '/api/campaigns', a.draft({ channelAccountId: b.channel }))).statusCode, 404);
  await assert.rejects(pool.query('UPDATE campaigns SET tag_ids=$2 WHERE id=$1', [id, [b.tag]]), { code: '23503' });
  assert.equal((await a.call('POST', '/api/campaigns', a.draft({ body: 'Hola {empresa}' }))).statusCode, 400);
  assert.equal((await a.call('GET', `/api/campaigns/audience-preview?tags=${b.tag}`)).statusCode, 400);
  assert.equal((await a.call('GET', `/api/campaigns/audience-preview?stage=${b.stage}`)).statusCode, 400);
  assert.equal((await a.call('GET', `/api/campaigns/audience-preview?tags=${a.tag}&stage=${a.stage}`)).json().total, 2);
  assert.equal(await a.action(id, 'launch'), 'running');
  const snapshot = (await a.call('GET', a.route(id, '/recipients?status=pending&limit=1'))).json();
  assert.deepEqual(snapshot.recipients.map((row: { phone: string }) => row.phone), ['+5491100100001']);
  assert.equal(snapshot.hasMore, true);
  assert.equal((await a.call('POST', a.route(id, '/launch'))).statusCode, 409);
  await worker.tick(at('10:00'));
  assert.equal(calls[0]?.body, `Hola Ana\n\n${unsubscribeFooter}`);
  assert.equal(calls[0]?.channel, a.channel);
  const chat = await pool.query(`SELECT c.external_id,m.send_state,m.body FROM conversations c
    JOIN messages m ON m.conversation_id=c.id AND m.organization_id=c.organization_id WHERE c.organization_id=$1`, [a.organization]);
  assert.deepEqual(chat.rows, [{ external_id: '5491100100001@s.whatsapp.net', send_state: 'submitted', body: calls[0]?.body }]);
  await ingestion.messages(a.channel, [{ key: { id: 'reply-lid', fromMe: false, remoteJid: '147111000@lid', remoteJidAlt: '5491100100001@s.whatsapp.net' },
    message: { conversation: 'Gracias' }, messageTimestamp: Math.floor(Date.now() / 1000) }]);
  await settleIngestion(a.organization);
  const thread = await pool.query('SELECT count(DISTINCT conversation_id)::int AS chats,count(*)::int AS messages FROM messages WHERE organization_id=$1', [a.organization]);
  assert.deepEqual(thread.rows[0], { chats: 1, messages: 2 });
  const audit = await pool.query("SELECT action FROM security_audit WHERE organization_id=$1 AND action='campaign.launch' AND target_id=$2 AND http_status=200", [a.organization, id]);
  assert.equal(audit.rowCount, 1);
  assert.deepEqual(errors, []);
});

test('la línea respeta la franja argentina, la velocidad y el límite diario compartido', async t => {
  const { tenant, pool, worker, calls, errors } = await setup(t);
  const a = await tenant();
  await a.contact('+5491100200001');
  await a.contact('+5491100200002');
  await a.contact('+5491100200003');
  const one = await a.create({ dailyLimit: 2, ratePerMinute: 6 });
  const two = await a.create({ dailyLimit: 5, ratePerMinute: 6 });
  const scheduled = await a.create({ scheduledAt: '2099-01-01T12:00:00-03:00' });
  assert.equal(await a.action(scheduled, 'launch'), 'scheduled');
  await a.action(one, 'launch');
  await a.action(two, 'launch');
  await worker.tick(at('08:59'));
  assert.equal((await a.get(one)).status, 'running');
  assert.equal(calls.length, 0);
  const time = at('09:00');
  await worker.tick(time);
  await worker.tick(plus(time, 9));
  assert.equal(calls.length, 1);
  await worker.tick(plus(time, 10));
  assert.equal(calls.length, 2);
  await worker.tick(plus(time, 20));
  assert.equal(calls.length, 2);
  for (const id of [one, two]) assert.equal((await a.get(id)).pause_reason, 'daily_limit');
  await worker.tick(at('09:00', '07'));
  assert.equal(calls.length, 2, 'no se reanuda por sí sola al día siguiente');
  await a.action(one, 'resume');
  await worker.tick(at('09:01', '07'));
  assert.equal(calls.length, 3);
  assert.equal((await a.get(one)).status, 'completed');
  assert.equal((await a.get(scheduled)).status, 'scheduled');
  await pool.query('UPDATE campaigns SET scheduled_at=$2 WHERE id=$1', [scheduled, at('04:00', '08')]);
  await worker.tick(at('08:30', '08'));
  assert.equal((await a.get(scheduled)).status, 'scheduled');
  await worker.tick(at('09:00', '08'));
  assert.equal(calls.length, 4);
  assert.equal((await a.get(scheduled)).status, 'running');
  assert.deepEqual(errors, []);
});

test('desconexión, reinicio y tres fallos pausan o descartan intentos sin repetirlos', async t => {
  const { tenant, pool, worker, transport, connected, calls, errors, setFailure } = await setup(t);
  const a = await tenant();
  for (const index of [1, 2, 3, 4, 5, 6]) await a.contact(`+549110030000${index}`);
  const id = await a.create();
  await a.action(id, 'launch');
  const time = at('11:00');
  await worker.tick(time);
  connected.delete(a.channel);
  await worker.tick(plus(time, 10));
  assert.equal((await a.get(id)).pause_reason, 'channel_disconnected');
  connected.add(a.channel);
  await worker.tick(plus(time, 20));
  assert.equal(calls.length, 1);
  await a.action(id, 'resume');

  const fake = await pool.query<{ id: string }>(`INSERT INTO messages (organization_id,channel_account_id,conversation_id,provider_message_id,direction,message_type,body,occurred_at,send_state)
    SELECT organization_id,channel_account_id,id,'interrupted-test','outgoing','text','Interrumpido',$2,'sending'
    FROM conversations WHERE organization_id=$1 LIMIT 1 RETURNING id`, [a.organization, plus(time, 20)]);
  await pool.query("UPDATE campaign_recipients SET status='sending',message_id=$2,attempted_at=$3 WHERE campaign_id=$1 AND phone='+5491100300002'", [id, fake.rows[0]!.id, plus(time, 20)]);
  const restarted = new CampaignWorker(pool, transport, code => errors.push(code));
  await restarted.tick(plus(time, 21));
  const recovered = (await a.call('GET', a.route(id, '/recipients?status=unknown'))).json().recipients;
  assert.equal(recovered[0].phone, '+5491100300002');
  assert.equal((await pool.query('SELECT send_state FROM messages WHERE id=$1', [fake.rows[0]!.id])).rows[0].send_state, 'unknown');
  assert.equal(calls.length, 1);
  setFailure(true);
  for (const delay of [30, 40, 50, 60]) await restarted.tick(plus(time, delay));
  assert.equal((await a.get(id)).pause_reason, 'consecutive_failures');
  assert.equal((await a.get(id)).failed, 3);
  assert.deepEqual(calls.map(call => call.jid), [1, 3, 4, 5].map(index => `549110030000${index}@s.whatsapp.net`));
  await a.action(id, 'cancel');
  assert.equal((await a.get(id)).skipped, 1);
  assert.deepEqual(errors, Array(3).fill('campaign_send_unconfirmed'));
});

test('BAJA con alias verificado excluye envíos pendientes y confirma una vez por la misma línea', async t => {
  const { tenant, worker, calls, errors, ingestion, settleIngestion, pool } = await setup(t);
  const a = await tenant(), b = await tenant();
  const phone = '+5491100400001';
  const optedOut = await a.contact(phone);
  await a.contact('+5491100400002');
  const foreign = await b.contact(phone);
  const id = await a.create();
  await a.action(id, 'launch');

  const incoming = (external: string, body: string) => ingestion.messages(a.channel, [{
    key: { id: external, fromMe: false, remoteJid: '147111000@lid', remoteJidAlt: '5491100400001@s.whatsapp.net' },
    message: { conversation: body }, messageTimestamp: Date.now() / 1000,
  }]);
  await incoming('first-baja', '  bája  ');
  await incoming('second-baja', 'No  molestar');
  await settleIngestion(a.organization);
  const local = (await pool.query('SELECT marketing_opt_in,opted_out_at FROM contacts WHERE id=$1', [optedOut])).rows[0];
  assert.equal(local.marketing_opt_in, false);
  assert(local.opted_out_at instanceof Date);
  assert.equal((await pool.query('SELECT marketing_opt_in FROM contacts WHERE id=$1', [foreign])).rows[0].marketing_opt_in, true);
  assert.equal((await a.call('PATCH', `/api/contacts/${optedOut}`, { marketingOptIn: true })).statusCode, 409);
  assert.equal((await a.call('GET', a.route(id, '/recipients?status=skipped'))).json().recipients[0].error_code, 'opted_out');
  assert.equal((await a.call('GET', `/api/campaigns/audience-preview?tags=${a.tag}`)).json().total, 1);
  await pool.query("UPDATE contacts SET phone_number='+5491100400003' WHERE id=$1", [optedOut]);
  await a.contact(phone);
  assert.equal((await a.call('GET', `/api/campaigns/audience-preview?tags=${a.tag}`)).json().total, 1, 'volver a crear el contacto no borra la baja del número');
  await worker.tick(at('12:00'));
  await worker.tick(at('12:01'));
  await worker.tick(at('12:02'));
  assert.deepEqual(calls.map(({ channel, jid, body }) => ({ channel, jid, body })), [
    { channel: a.channel, jid: '147111000@lid', body: unsubscribeReply },
    { channel: a.channel, jid: '5491100400002@s.whatsapp.net', body: `Hola Ana\n\n${unsubscribeFooter}` },
  ]);
  assert.deepEqual(errors, []);
});
