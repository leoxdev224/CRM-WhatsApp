import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import Fastify from 'fastify';
import pg from 'pg';
import { registerAuth } from '../src/auth/routes.js';
import { CampaignWorker } from '../src/crm/campaign-worker.js';
import type { WhatsAppManager } from '../src/whatsapp/manager.js';
import { WhatsAppIngestion } from '../src/whatsapp/ingestion.js';

test('el CSV confirma consentimiento, respeta bajas y programa el envío espaciado por línea', async t => {
  const pool = new pg.Pool({ connectionTimeoutMillis: 3000 });
  const app = Fastify();
  const org = randomUUID(), other = randomUUID(), actor = randomUUID(), peer = randomUUID(), line = randomUUID();
  const token = randomBytes(32).toString('hex'), otherToken = randomBytes(32).toString('hex');
  const sends: { channel: string; jid: string; text: string }[] = [];
  const whatsapp = {
    get: () => ({ state: 'connected' }),
    sendText: async (channel: string, jid: string, text: string) => { sends.push({ channel, jid, text }); },
  };
  registerAuth(app, pool, whatsapp as unknown as WhatsAppManager);
  const worker = new CampaignWorker(pool, whatsapp);
  const ingestion = new WhatsAppIngestion(pool, () => {});
  t.after(async () => {
    await worker.stop();
    await ingestion.stop();
    await app.close();
    await pool.query('DELETE FROM campaigns WHERE organization_id=$1', [org]);
    await pool.query('DELETE FROM messages WHERE organization_id=$1', [org]);
    await pool.query('DELETE FROM conversations WHERE organization_id=$1', [org]);
    await pool.query('DELETE FROM contact_identities WHERE organization_id=$1', [org]);
    await pool.query('DELETE FROM contacts WHERE organization_id=$1', [org]);
    await pool.query('DELETE FROM whatsapp_message_events WHERE organization_id=$1', [org]);
    await pool.query('DELETE FROM channel_accounts WHERE organization_id=$1', [org]);
    await pool.query('DELETE FROM security_audit WHERE organization_id=ANY($1::uuid[])', [[org,other]]);
    await pool.query('DELETE FROM users WHERE organization_id=ANY($1::uuid[])', [[org,other]]);
    await pool.query('DELETE FROM organizations WHERE id=ANY($1::uuid[])', [[org,other]]);
    await pool.end();
  });
  await pool.query('INSERT INTO organizations (id,name,slug) SELECT id,id::text,id::text FROM unnest($1::uuid[]) id', [[org,other]]);
  for (const [company,user,session] of [[org,actor,token],[other,peer,otherToken]] as const) {
    await pool.query('INSERT INTO users (id,organization_id,email,display_name) VALUES ($1,$2,$1::uuid::text||\'@test.invalid\',\'Operador\')', [user,company]);
    await pool.query("INSERT INTO auth_sessions (token_hash,user_id,expires_at) VALUES ($1,$2,now()+interval '1 hour')",
      [createHash('sha256').update(session).digest('hex'),user]);
  }
  await pool.query("INSERT INTO channel_accounts (id,organization_id,display_name,connection_type) VALUES ($1,$2,'Línea de prueba','whatsapp_web')", [line,org]);
  await pool.query("INSERT INTO contacts (organization_id,display_name,phone_number,opted_out_at) VALUES ($1,'Baja','+5491100001004',now())", [org]);
  const csv = [
    'nombre;telefono;consentimiento','Ana;+5491100001001;sí','Ana;+5491100001001;sí',
    'Juan;+5491100001002;no','Luis;+5491100001003;sí','Baja;+5491100001004;sí','Paula;+5491100001005;sí',
  ].join('\n');
  const headers = { authorization: 'Bearer ' + token };
  const route = '/api/campaigns';
  const preview = await app.inject({ method: 'POST', url: route + '/audience-preview', headers, payload: { csv } });
  assert.deepEqual(preview.json(), { total: 3, excluded: 3 });
  const csvWithoutConsent = 'Usuario;Telefono;Estado\nana;5491100001001;Activa\nbaja;5491100001004;Activa\nsin teléfono;;Activa';
  const pasted = '5491100001001\n+5491100001004\n5491100001001';
  for (const input of [csvWithoutConsent, pasted]) {
    const preview = await app.inject({ method: 'POST', url: route + '/audience-preview', headers, payload: { csv: input } });
    assert.deepEqual(preview.json(), { total: 1, excluded: 2 });
  }
  const { rows: [clock] } = await pool.query(`SELECT (((now() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date + 1
    + time '12:00') AT TIME ZONE 'America/Argentina/Buenos_Aires') AS scheduled`);
  const scheduled = clock.scheduled as Date;
  const payload = { name: 'Prueba CSV', channelAccountId: line, body: 'Hola {nombre}', csv,
    minSeconds: 60, maxSeconds: 160, scheduledAt: scheduled.toISOString() };
  assert.equal((await app.inject({ method: 'POST', url: route, headers, payload })).statusCode, 400);
  const created = await app.inject({ method: 'POST', url: route, headers, payload: { ...payload, confirmed: true } });
  assert.equal(created.statusCode, 201, created.body);
  const id = created.json().id;
  const launch = `${route}/${id}/launch`;
  assert.equal((await app.inject({ method: 'POST', url: launch, headers: { authorization: 'Bearer ' + otherToken } })).statusCode, 404);
  assert.equal((await app.inject({ method: 'POST', url: launch, headers })).json().status, 'scheduled');
  await worker.tick(new Date(scheduled.getTime() - 1000));
  assert.equal(sends.length, 0);
  await worker.tick(scheduled);
  assert.deepEqual(sends, [{ channel: line, jid: '5491100001001@s.whatsapp.net', text: 'Hola Ana\n\nRespondé BAJA para no recibir más mensajes.' }]);
  const { rows: [first] } = await pool.query('SELECT next_allowed_at FROM campaign_recipients WHERE campaign_id=$1 AND status=\'sent\'', [id]);
  const delay = first.next_allowed_at.getTime() - scheduled.getTime();
  assert.ok(delay >= 60_000 && delay <= 160_000);
  await worker.tick(new Date(first.next_allowed_at.getTime() - 1000));
  assert.equal(sends.length, 1);
  await worker.tick(first.next_allowed_at);
  assert.equal(sends.length, 2);
  assert.equal(sends[1]?.jid, '5491100001003@s.whatsapp.net');
  await ingestion.messages(line, [{ key: { id: 'campaign-opt-out', remoteJid: '5491100001005@s.whatsapp.net', fromMe: false },
    messageTimestamp: Math.floor(Date.now()/1000), message: { conversation: 'BAJA' } }]);
  await ingestion.stop();
  const { rows: [next] } = await pool.query("SELECT status,error_code FROM campaign_recipients WHERE campaign_id=$1 AND phone='+5491100001005'", [id]);
  assert.deepEqual(next, { status: 'skipped', error_code: 'opted_out' });
  const after = await app.inject({ method: 'POST', url: route + '/audience-preview', headers, payload: { csv } });
  assert.equal(after.json().total, 2);
});
