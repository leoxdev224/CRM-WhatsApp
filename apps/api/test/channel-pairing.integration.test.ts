import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import Fastify from 'fastify';
import pg from 'pg';
import { registerAuth } from '../src/auth/routes.js';
import { decryptProxy } from '../src/whatsapp/proxy.js';
import type { WhatsAppManager } from '../src/whatsapp/manager.js';

process.env.WHATSAPP_SESSION_KEY ??= 'ab'.repeat(32);

test('se prueba y guarda el proxy antes de generar un QR y se protege la línea en PostgreSQL', async (t) => {
  const pool = new pg.Pool({ connectionTimeoutMillis: 3000 });
  const app = Fastify();
  const org = randomUUID(), actor = randomUUID();
  const token = randomBytes(32).toString('hex');
  const headers = { authorization: `Bearer ${token}` };
  const proxy = { proxyUrl: 'socks5://prueba:contraseña@gw.dataimpulse.com:824', stickyPort: 17_751 };
  let probes = 0;
  let starts = 0;
  let lastResumeOnly = false;
  let fail = true;
  registerAuth(app, pool, {
    get: () => ({ state: 'disconnected' }),
    isActive: () => false,
    start: async (_: string, resumeOnly: boolean) => { starts++; lastResumeOnly = resumeOnly; throw new Error('Proxy caído antes del QR'); },
  } as unknown as WhatsAppManager, async () => {
    probes++;
    if (fail) throw new Error('No responde');
    return { exitIp: '203.0.113.7', countryCode: 'AR' };
  });
  t.after(async () => {
    await app.close();
    await pool.query('DELETE FROM security_audit WHERE organization_id=$1', [org]);
    await pool.query('DELETE FROM conversations WHERE organization_id=$1', [org]);
    await pool.query('DELETE FROM channel_accounts WHERE organization_id=$1', [org]);
    await pool.query('DELETE FROM contacts WHERE organization_id=$1', [org]);
    await pool.query('DELETE FROM users WHERE id=$1', [actor]);
    await pool.query('DELETE FROM organizations WHERE id=$1', [org]);
    await pool.end();
  });
  await pool.query('INSERT INTO organizations (id,name,slug) VALUES ($1,$1::uuid::text,$1::uuid::text)', [org]);
  await pool.query("INSERT INTO users (id,organization_id,email,display_name) VALUES ($1,$2,$1::uuid::text||'@example.test','Operador')", [actor, org]);
  await pool.query("INSERT INTO auth_sessions (token_hash,user_id,expires_at) VALUES ($1,$2,now()+interval '1 hour')",
    [createHash('sha256').update(token).digest('hex'), actor]);
  const create = (payload: object) => app.inject({ method: 'POST', url: '/api/channels', headers, payload: { displayName: 'Prueba', ...payload } });
  const draft = await create({});
  assert.equal(draft.statusCode, 201);
  const path = '/api/channels/' + draft.json().id;
  assert.equal((await app.inject({ method: 'POST', url: path + '/connect', headers })).statusCode, 409);
  assert.equal(starts, 0);
  assert.equal((await create(proxy)).statusCode, 422);
  assert.equal((await pool.query('SELECT 1 FROM channel_accounts WHERE organization_id=$1', [org])).rowCount, 1);
  fail = false;
  const result = await app.inject({ method: 'PUT', url: path + '/proxy', headers, payload: proxy });
  assert.equal(result.statusCode, 200);
  assert.equal(result.json().proxy.countryCode, 'AR');
  const { rows: [row] } = await pool.query('SELECT id,proxy_encrypted,proxy_country_code,proxy_checked_at FROM channel_accounts WHERE organization_id=$1', [org]);
  assert.equal(decryptProxy(row.proxy_encrypted, row.id).port, proxy.stickyPort);
  assert.equal(row.proxy_country_code, 'AR');
  assert.ok(row.proxy_checked_at instanceof Date);
  assert.equal((await create(proxy)).statusCode, 409);
  assert.equal(probes, 2);
  assert.equal((await app.inject({ method: 'POST', url: path + '/connect', headers })).statusCode, 503);
  assert.equal(starts, 1);
  assert.equal(lastResumeOnly, false);
  const reconnect = () => app.inject({ method: 'POST', url: path + '/connect', headers, payload: { resumeOnly: true } });
  assert.equal((await reconnect()).statusCode, 409);
  assert.equal(starts, 1);
  await pool.query("INSERT INTO whatsapp_auth_state (channel_account_id,key_type,key_id,encrypted_value) VALUES ($1,'credentials','main','fixture')", [row.id]);
  assert.equal((await reconnect()).statusCode, 503);
  assert.equal(lastResumeOnly, true);
  assert.equal(starts, 2);
  await pool.query('DELETE FROM whatsapp_auth_state WHERE channel_account_id=$1', [row.id]);
  assert.equal((await pool.query('SELECT connection_status FROM channel_accounts WHERE id=$1', [row.id])).rows[0].connection_status, 'disconnected');
  const disposable = '/api/channels/' + (await create({})).json().id;
  const remove = (url: string) => app.inject({ method: 'DELETE', url, headers });
  assert.equal((await remove(disposable)).statusCode, 204);
  assert.equal((await remove(disposable)).statusCode, 404);
  const { rows: [contact] } = await pool.query("INSERT INTO contacts (organization_id,display_name) VALUES ($1,'Prueba') RETURNING id", [org]);
  await pool.query('INSERT INTO conversations (organization_id,channel_account_id,contact_id,external_id) VALUES ($1,$2,$3,$4)',
    [org, row.id, contact.id, 'prueba-historial']);
  await pool.query("UPDATE channel_accounts SET connection_status='connected', phone_number='+5491100001001' WHERE id=$1", [row.id]);
  assert.equal((await app.inject({ method: 'PUT', url: path + '/proxy', headers, payload: proxy })).statusCode, 409);
  assert.equal((await remove(path)).statusCode, 409);
  await pool.query("UPDATE channel_accounts SET connection_status='revoked', phone_number=NULL WHERE id=$1", [row.id]);
  assert.equal((await remove(path)).statusCode, 204);
  const archived = (await pool.query('SELECT archived_at,proxy_sticky_port FROM channel_accounts WHERE id=$1', [row.id])).rows[0];
  assert.ok(archived.archived_at instanceof Date);
  assert.equal(archived.proxy_sticky_port, null);
  const lines = await app.inject({ method: 'GET', url: '/api/channels', headers });
  assert.deepEqual(lines.json().channels, []);
  const inbox = await app.inject({ method: 'GET', url: '/api/conversations', headers });
  assert.equal(inbox.json().conversations[0].channel_account_id, row.id);
  assert.equal((await app.inject({ method: 'POST', url: path + '/connect', headers })).statusCode, 404);
  assert.equal((await create(proxy)).statusCode, 201);
});
