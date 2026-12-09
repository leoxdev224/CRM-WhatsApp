import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { buildApp } from '../src/app.js';
import { hashPassword } from '../src/auth/password.js';
import { createAuthStore } from '../src/whatsapp/store.js';
import { claimAccount } from '../src/whatsapp/claim.js';

test('sesiones y permisos aíslan organizaciones y roles', async (t) => {
  const pool = new pg.Pool({ connectionTimeoutMillis: 3000 });
  const app = buildApp(pool);
  const org = randomUUID();
  const otherOrg = randomUUID();
  const operator = randomUUID();
  const admin = randomUUID();
  const master = randomUUID();
  const email = `${operator}@example.test`;
  const adminEmail = `${admin}@example.test`;
  const masterEmail = `${master}@example.test`;
  const password = 'contraseña larga de prueba';
  process.env.WHATSAPP_SESSION_KEY = 'cc'.repeat(32);
  t.after(async () => {
    await pool.query('DELETE FROM security_audit WHERE organization_id = ANY($1::uuid[]) OR actor_id=$2', [[org, otherOrg], master]);
    await pool.query('DELETE FROM conversations WHERE organization_id=$1', [org]);
    await pool.query('DELETE FROM channel_accounts WHERE organization_id = $1', [org]);
    await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [[operator, admin, master]]);
    await pool.query('DELETE FROM organizations WHERE id = ANY($1::uuid[])', [[org, otherOrg]]);
    await app.close();
  });
  await pool.query('INSERT INTO organizations (id, name, slug) VALUES ($1, $2, $3)', [org, 'Test', org]);
  const hash = await hashPassword(password);
  await pool.query(`INSERT INTO users (id, organization_id, email, display_name, role, password_hash, mfa_required)
    VALUES ($1,$3,$4,'Operador','operator',$6,false), ($2,$3,$5,'Operador con MFA','operator',$6,true)`, [operator, admin, org, email, adminEmail, hash]);
  assert.equal((await app.inject({ method: 'GET', url: '/api/conversations' })).statusCode, 401);
  assert.equal((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: 'incorrecta' } })).statusCode, 401);
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password } });
  assert.equal(login.statusCode, 200);
  const token = login.json().token as string;
  const headers = { authorization: `Bearer ${token}` };
  assert.deepEqual((await app.inject({ method: 'GET', url: '/api/conversations', headers })).json(), { conversations: [], hasMore: false });
  assert.equal((await app.inject({ method: 'GET', url: '/api/channels', headers })).statusCode, 200);
  await pool.query("UPDATE users SET mfa_secret_encrypted = 'secreto cifrado anterior' WHERE id = $1", [admin]);
  const adminLogin = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: adminEmail, password } });
  assert.equal(adminLogin.statusCode, 200);
  const adminHeaders = { authorization: `Bearer ${adminLogin.json().token}` };
  await pool.query("INSERT INTO users (id,email,display_name,role,password_hash,mfa_required,mfa_secret_encrypted) VALUES ($1,$2,'Máster','platform_admin',$3,true,'secreto cifrado anterior')", [master, masterEmail, hash]);
  const masterLogin = await app.inject({ method: 'POST', url: '/api/auth/login', payload: {
    email: masterEmail, password,
  } });
  assert.equal(masterLogin.statusCode, 200);
  const masterHeaders = { authorization: `Bearer ${masterLogin.json().token}` };
  assert.equal((await app.inject({ method: 'GET', url: '/api/audit', headers })).statusCode, 403);
  await pool.query("INSERT INTO security_audit (organization_id,action,http_status) VALUES ($1,'foreign.secret',200)", [otherOrg]);
  await pool.query("INSERT INTO security_audit (organization_id,actor_id,action,http_status) VALUES ($1,$2,'platform.organization.create',201)", [org, master]);
  const audit = await app.inject({ method: 'GET', url: '/api/audit', headers: masterHeaders });
  assert.equal(audit.statusCode, 200);
  assert.ok(audit.json().events.some((event: { action: string; actor_id: string }) => event.action === 'platform.organization.create' && event.actor_id === master));
  assert.ok(!audit.body.includes(password));
  assert.ok(!audit.body.includes('foreign.secret'));
  assert.equal((await app.inject({ method: 'GET', url: '/api/audit?before=abc', headers: masterHeaders })).statusCode, 400);

  assert.equal((await app.inject({ method: 'GET', url: '/api/channels', headers: adminHeaders })).statusCode, 200);
  const created = await app.inject({ method: 'POST', url: '/api/channels', headers: adminHeaders, payload: { displayName: 'Prueba QR' } });
  assert.equal(created.statusCode, 201);
  const channel = created.json().id as string;
  assert.equal((await app.inject({ method: 'POST', url: `/api/channels/${channel}/connect`, headers: masterHeaders })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: `/api/channels/${channel}/disconnect`, headers: masterHeaders })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: `/api/channels/${channel}/disconnect`, headers: adminHeaders })).statusCode, 204);
  const channelAudit = await pool.query("SELECT action,actor_id FROM security_audit WHERE organization_id=$1 AND action IN ('channel.create','channel.disconnect') AND http_status BETWEEN 200 AND 299 ORDER BY id", [org]);
  assert.deepEqual(channelAudit.rows.map((row) => row.action), ['channel.create', 'channel.disconnect']);
  assert.ok(channelAudit.rows.every((row) => row.actor_id === admin));

  assert.equal((await pool.query<{ connection_status: string }>('SELECT connection_status FROM channel_accounts WHERE id=$1', [channel])).rows[0]?.connection_status, 'revoked');
  assert.equal((await app.inject({ method: 'GET', url: `/api/channels/${channel}/connection`, headers })).statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: '/api/channels/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/connection', headers: adminHeaders })).statusCode, 404);
  const status = await app.inject({ method: 'GET', url: `/api/channels/${channel}/connection`, headers: adminHeaders });
  assert.deepEqual(status.json(), { status: 'disconnected', qr: null, exitIp: null, reconnects: 0, lastError: null, nextRetryAt: null });
  assert.equal(status.headers['cache-control'], 'no-store');
  const store = await createAuthStore(pool, channel);
  await store.state.keys.set({ 'lid-mapping': { example: 'contenido-privado' } });
  const ciphertext = await pool.query<{ encrypted_value: string }>('SELECT encrypted_value FROM whatsapp_auth_state WHERE channel_account_id = $1', [channel]);
  assert.equal(ciphertext.rows.length, 1);
  assert.ok(!ciphertext.rows[0]!.encrypted_value.includes('contenido-privado'));
  const restored = await createAuthStore(pool, channel);
  assert.deepEqual(await restored.state.keys.get('lid-mapping', ['example']), { example: 'contenido-privado' });
  await pool.query(`UPDATE channel_accounts SET connection_status='disconnected', phone_number='+5491100099998',
    provider_account_id='5491100099998@s.whatsapp.net', connected_at=now() WHERE id=$1`, [channel]);
  const historicalChat = await pool.query("INSERT INTO conversations (organization_id, channel_account_id, external_id, kind) VALUES ($1,$2,'prueba@g.us','group') RETURNING id", [org, channel]);
  const unlink = await app.inject({ method: 'POST', url: `/api/channels/${channel}/disconnect`, headers: adminHeaders });
  assert.equal(unlink.statusCode, 204);
  assert.equal(unlink.headers['x-whatsapp-unlink'], 'local-only');
  const unlinked = await pool.query('SELECT connection_status,phone_number,provider_account_id,connected_at FROM channel_accounts WHERE id=$1', [channel]);
  assert.deepEqual(unlinked.rows[0], { connection_status: 'revoked', phone_number: null, provider_account_id: null, connected_at: null });
  assert.equal((await pool.query('SELECT 1 FROM whatsapp_auth_state WHERE channel_account_id=$1', [channel])).rowCount, 0);
  assert.equal((await pool.query('SELECT 1 FROM conversations WHERE id=$1', [historicalChat.rows[0].id])).rowCount, 1);
  assert.equal((await app.inject({ method: 'POST', url: `/api/channels/${channel}/disconnect`, headers: adminHeaders })).statusCode, 204);
  const firstChannel = randomUUID();
  await pool.query(`UPDATE channel_accounts SET proxy_encrypted='cifrado', proxy_exit_ip='203.0.113.50',
    proxy_checked_at=now(), proxy_label='socks5://gw.dataimpulse.com:18281' WHERE id=$1`, [channel]);
  await pool.query(`INSERT INTO channel_accounts
    (id, organization_id, display_name, phone_number, provider_account_id, connection_type, connection_status,
      proxy_encrypted, proxy_label, proxy_exit_ip, proxy_checked_at)
    VALUES ($1,$2,'Existente','+5491100099999','5491100099999@s.whatsapp.net','whatsapp_web','connected',
      'cifrado','socks5://gw.dataimpulse.com:18282','203.0.113.51',now())`, [firstChannel, org]);
  let unlinkCalls = 0;
  assert.equal(await claimAccount(pool, channel, '5491100099999@s.whatsapp.net', '+5491100099999', async () => { unlinkCalls++; }), 'duplicate');
  assert.equal(unlinkCalls, 1);
  assert.equal((await pool.query('SELECT 1 FROM whatsapp_auth_state WHERE channel_account_id=$1', [channel])).rowCount, 0);
  const original = await pool.query<{ connection_status: string }>('SELECT connection_status FROM channel_accounts WHERE id=$1', [firstChannel]);
  assert.equal(original.rows[0]?.connection_status, 'connected');
  await store.state.keys.set({ 'lid-mapping': { example: 'contenido-privado' } });
  assert.equal(await claimAccount(pool, channel, '5491100099999@s.whatsapp.net', '+5491100099999', async () => { throw new Error('sin conexión'); }), 'duplicate_cleanup_failed');
  assert.equal((await pool.query('SELECT 1 FROM whatsapp_auth_state WHERE channel_account_id=$1', [channel])).rowCount, 1);
  assert.equal((await app.inject({ method: 'POST', url: '/api/auth/logout', headers })).statusCode, 204);
  assert.equal((await app.inject({ method: 'GET', url: '/api/conversations', headers })).statusCode, 401);
  const command = fileURLToPath(new URL('../src/auth/set-password.ts', import.meta.url));
  const env = { ...process.env, CRM_USER_EMAIL: email, CRM_USER_PASSWORD: password, CRM_AUDIT_ACTOR_ID: master };
  const reset = spawnSync(process.execPath, ['--import', 'tsx', command], { env, encoding: 'utf8' });
  assert.equal(reset.status, 0, reset.stderr);
  assert.equal((await pool.query("SELECT 1 FROM security_audit WHERE organization_id=$1 AND actor_id=$2 AND target_id=$3 AND action='credential.password_reset'", [org, master, operator])).rowCount, 1);
  const rejected = spawnSync(process.execPath, ['--import', 'tsx', command], { env: { ...env, CRM_AUDIT_ACTOR_ID: randomUUID() }, encoding: 'utf8' });
  assert.notEqual(rejected.status, 0);
});
