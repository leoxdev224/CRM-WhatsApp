import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import Fastify from 'fastify';
import pg from 'pg';
import { registerAuth } from '../src/auth/routes.js';
import { ChannelDiffusions } from '../src/whatsapp/diffusions.js';
import type { WhatsAppManager } from '../src/whatsapp/manager.js';

test('difusiÃ³n aÃ­sla empresas, respeta el intervalo y solo usa las cuentas vinculadas seleccionadas', async (t) => {
  const schema = 'diffusion_test_' + randomBytes(8).toString('hex');
  const pool = new pg.Pool({ connectionTimeoutMillis: 3000, options: '-c search_path=' + schema + ',public' });
  await pool.query('CREATE SCHEMA ' + schema);
  await pool.query(await readFile(new URL('../db/migrations/025_channel_diffusions.sql', import.meta.url), 'utf8'));
  const app = Fastify();
  registerAuth(app, pool, {} as WhatsAppManager);
  const org = randomUUID(), otherOrg = randomUUID();
  const ids = [randomUUID(), randomUUID(), randomUUID()];
  const actor = randomUUID(), otherActor = randomUUID();
  const tokens = [randomBytes(32).toString('hex'), randomBytes(32).toString('hex')];
  const jids = ['5491100066101@s.whatsapp.net', '5491100066102@s.whatsapp.net', '5491100066103@s.whatsapp.net'];
  const own = [org, otherOrg];
  const connected = new Set<string>(ids);
  const sent: { sender: string; recipient: string; jid: string; text: string }[] = [];
  const errors: string[] = [];
  const worker = new ChannelDiffusions(pool, {
    get: id => ({ state: connected.has(id) ? 'connected' : 'disconnected', qr: null, exitIp: null, countryCode: undefined, reconnects: 0, lastError: null, nextRetryAt: null }),
    sendBetweenLines: async (sender, _senderJid, recipient, jid, text) => { sent.push({ sender, recipient, jid, text }); },
  }, code => errors.push(code));

  t.after(async () => {
    await worker.stop();
    await app.close();
    await pool.query('DELETE FROM channel_diffusions WHERE organization_id=ANY($1::uuid[])', [own]);
    await pool.query('DELETE FROM messages WHERE organization_id=ANY($1::uuid[])', [own]);
    await pool.query('DELETE FROM conversations WHERE organization_id=ANY($1::uuid[])', [own]);
    await pool.query('DELETE FROM contact_identities WHERE organization_id=ANY($1::uuid[])', [own]);
    await pool.query('DELETE FROM contacts WHERE organization_id=ANY($1::uuid[])', [own]);
    await pool.query('DELETE FROM channel_accounts WHERE organization_id=ANY($1::uuid[])', [own]);
    await pool.query('DELETE FROM security_audit WHERE organization_id=ANY($1::uuid[])', [own]);
    await pool.query('DELETE FROM users WHERE organization_id=ANY($1::uuid[])', [own]);
    await pool.query('DELETE FROM organizations WHERE id=ANY($1::uuid[])', [own]);
    await pool.query('DROP TABLE ' + schema + '.channel_diffusion_lines, ' + schema + '.channel_diffusions');
    await pool.query('DROP SCHEMA ' + schema);
    await pool.end();
  });
  await pool.query('INSERT INTO organizations (id,name,slug) SELECT id,id::text,id::text FROM unnest($1::uuid[]) id', [own]);
  for (const [i, user] of [actor, otherActor].entries()) {
    await pool.query("INSERT INTO users (id,organization_id,email,display_name) VALUES ($1,$2,$1::uuid::text||'@example.test','Operador')", [user, own[i]]);
    await pool.query("INSERT INTO auth_sessions (token_hash,user_id,expires_at) VALUES ($1,$2,now()+interval '1 hour')",
      [createHash('sha256').update(tokens[i]!).digest('hex'), user]);
  }
  for (const [i, id] of ids.entries()) {
    await pool.query(`
      INSERT INTO channel_accounts (id,organization_id,display_name,connection_type,connection_status,provider_account_id,
        proxy_encrypted,proxy_label,proxy_exit_ip,proxy_checked_at)
      VALUES ($1,$2,'LÃ­nea de prueba','whatsapp_web','connected',$3,'cifrado',$4,'203.0.113.66',now())
    `, [id, i < 2 ? org : otherOrg, jids[i], 'socks5://gw.dataimpulse.com:' + (18880 + i)]);
  }

  const headers = { authorization: 'Bearer ' + tokens[0] };
  const path = '/api/diffusion';
  const send = (channelIds: string[]) => app.inject({ method: 'PUT', url: path, headers,
    payload: { channelIds, message: 'Mensaje interno', intervalMinutes: 10 } });
  assert.equal((await send([ids[0]!, ids[2]!])).statusCode, 422);
  assert.equal((await send(ids.slice(0, 2))).statusCode, 204);
  assert.equal((await app.inject({ method: 'GET', url: path, headers: { authorization: 'Bearer ' + tokens[1] } })).json().diffusion, null);
  assert.equal((await app.inject({ method: 'POST', url: path + '/start', headers })).statusCode, 204);

  const due = () => pool.query(`WITH fixture AS (
    UPDATE channel_accounts SET connection_status='connected' WHERE id=ANY($2::uuid[]) RETURNING id
  ) UPDATE channel_diffusions SET next_send_at=now()-interval '1 second' WHERE organization_id=$1`, [org, ids]);
  await worker.tick();
  assert.deepEqual(sent, []);
  await due();
  await Promise.all([worker.tick(), worker.tick()]);
  assert.deepEqual(sent, [{ sender: ids[0], recipient: ids[1], jid: jids[1], text: 'Mensaje interno' }]);
  assert.equal((await pool.query("SELECT 1 FROM channel_diffusions WHERE organization_id=$1 AND next_send_at>now()+interval '9 minutes'", [org])).rowCount, 1);
  await worker.tick();
  assert.equal(sent.length, 1);
  await due();
  await worker.tick();
  assert.deepEqual(sent[1], { sender: ids[1], recipient: ids[0], jid: jids[0], text: 'Mensaje interno' });
  assert.equal((await pool.query("SELECT count(*)::int AS total FROM messages WHERE organization_id=$1 AND send_state='submitted'", [org])).rows[0].total, 2);

  await pool.query(`
    WITH interrupted AS (UPDATE channel_diffusions SET last_result='sending' WHERE organization_id=$1 RETURNING last_message_id)
    UPDATE messages SET send_state='sending' FROM interrupted WHERE id=interrupted.last_message_id
  `, [org]);
  await worker.tick();
  assert.equal((await pool.query("SELECT 1 FROM messages WHERE organization_id=$1 AND send_state='unknown'", [org])).rowCount, 1);
  assert.equal(sent.length, 2);

  connected.delete(ids[1]!);
  await due();
  await worker.tick();
  assert.equal(sent.length, 2);
  connected.add(ids[1]!);
  await pool.query("UPDATE channel_accounts SET provider_account_id='5491100066199@s.whatsapp.net' WHERE id=$1", [ids[1]]);
  await due();
  await worker.tick();
  assert.equal(sent.length, 2);
  assert.equal((await app.inject({ method: 'GET', url: path, headers })).json().diffusion.last_result, 'waiting');

  assert.equal((await send([ids[0]!])).statusCode, 204);
  assert.equal((await app.inject({ method: 'POST', url: path + '/start', headers })).statusCode, 204);
  await due();
  await worker.tick();
  assert.deepEqual(sent[2], { sender: ids[0], recipient: ids[0], jid: jids[0], text: 'Mensaje interno' });

  assert.equal((await app.inject({ method: 'POST', url: path + '/pause', headers })).statusCode, 204);
  assert.equal((await app.inject({ method: 'GET', url: path, headers })).json().diffusion.next_send_at, null);
  assert.deepEqual(errors, []);
});
