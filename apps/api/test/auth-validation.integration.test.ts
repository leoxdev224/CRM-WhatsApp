import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { buildApp } from '../src/app.js';
import { hashPassword, verifyPassword } from '../src/auth/password.js';

const password = 'clave ficticia para pruebas';
const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex');
const authHeader = (token: string) => ({ authorization: `Bearer ${token}` });
const cli = (name: string) => fileURLToPath(new URL(`../src/auth/${name}.ts`, import.meta.url));

test('la primera máster se crea una sola vez con correo y contraseña', async (t) => {
  const pool = new pg.Pool({ connectionTimeoutMillis: 3000 });
  const schema = `master_${randomUUID().replaceAll('-', '')}`;
  t.after(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool.end();
  });
  await pool.query(`CREATE SCHEMA ${schema}`);
  await pool.query(`CREATE TABLE ${schema}.users (LIKE public.users INCLUDING ALL)`);
  await pool.query(`CREATE TABLE ${schema}.security_audit (LIKE public.security_audit INCLUDING ALL)`);
  const env = { ...process.env, PGOPTIONS: `-csearch_path=${schema},public`, CRM_USER_EMAIL: 'master@example.test', CRM_USER_PASSWORD: password };
  const bootstrap = (overrides: NodeJS.ProcessEnv = {}) =>
    spawnSync(process.execPath, ['--import', 'tsx', cli('bootstrap-platform-admin')], { env: { ...env, ...overrides }, encoding: 'utf8' });
  assert.notEqual(bootstrap({ CRM_USER_PASSWORD: 'corta' }).status, 0);
  assert.equal((await pool.query(`SELECT 1 FROM ${schema}.users`)).rowCount, 0);
  const first = bootstrap();
  assert.equal(first.status, 0, first.stderr);
  const { rows: [account] } = await pool.query(`SELECT email,role,organization_id,password_hash FROM ${schema}.users`);
  assert.equal(account.role, 'platform_admin');
  assert.equal(account.organization_id, null);
  assert.equal(account.email, env.CRM_USER_EMAIL);
  assert.equal(await verifyPassword(password, account.password_hash), true);
  assert.notEqual(bootstrap({ CRM_USER_EMAIL: 'segunda@example.test' }).status, 0);
  assert.equal((await pool.query(`SELECT 1 FROM ${schema}.users`)).rowCount, 1);
});

test('la máster puede restablecer la contraseña de un operador y revocar su sesión', async (t) => {
  const pool = new pg.Pool({ connectionTimeoutMillis: 3000 });
  const app = buildApp(pool);
  const org = randomUUID(), operator = randomUUID(), master = randomUUID(), email = `${operator}@example.test`;
  t.after(async () => {
    await pool.query('DELETE FROM auth_login_attempts WHERE identity_hash=$1', [tokenHash(email)]);
    await pool.query('DELETE FROM security_audit WHERE organization_id=$1', [org]);
    await pool.query('DELETE FROM users WHERE id=ANY($1::uuid[])', [[operator, master]]);
    await pool.query('DELETE FROM organizations WHERE id=$1', [org]);
    await app.close();
  });
  await pool.query('INSERT INTO organizations(id,name,slug) VALUES ($1,$1::uuid::text,$1::uuid::text)', [org]);
  await pool.query("INSERT INTO users(id,organization_id,email,display_name,password_hash) VALUES ($1,$2,$3,'Operador',$4)", [operator, org, email, await hashPassword(password)]);
  await pool.query("INSERT INTO users(id,email,display_name,role) VALUES ($1,$1::uuid::text||'@example.test','Máster','platform_admin')", [master]);
  const login = (candidate: string) => app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: candidate } });
  const session = await login(password);
  assert.equal(session.statusCode, 200);
  const headers = authHeader(session.json().token);
  const newPassword = 'contraseña nueva para el operador';
  const env = { ...process.env, CRM_USER_EMAIL: email, CRM_USER_PASSWORD: newPassword, CRM_AUDIT_ACTOR_ID: master };
  const reset = spawnSync(process.execPath, ['--import', 'tsx', cli('set-password')], { env, encoding: 'utf8' });
  assert.equal(reset.status, 0, reset.stderr);
  assert.equal((await app.inject({ method: 'GET', url: '/api/auth/me', headers })).statusCode, 401);
  assert.equal((await login(password)).statusCode, 401);
  assert.equal((await login(newPassword)).statusCode, 200);
  assert.equal((await pool.query("SELECT 1 FROM security_audit WHERE organization_id=$1 AND actor_id=$2 AND target_id=$3 AND action='credential.password_reset'", [org, master, operator])).rowCount, 1);
});

test('el bloqueo temporal y el vencimiento de sesión se aplican en el servidor', async (t) => {
  const pool = new pg.Pool({ connectionTimeoutMillis: 3000 });
  const app = buildApp(pool);
  const org = randomUUID(), user = randomUUID(), email = `${user}@example.test`;
  t.after(async () => {
    await pool.query('DELETE FROM auth_login_attempts WHERE identity_hash=$1', [tokenHash(email)]);
    await pool.query('DELETE FROM security_audit WHERE organization_id=$1', [org]);
    await pool.query('DELETE FROM users WHERE id=$1', [user]);
    await pool.query('DELETE FROM organizations WHERE id=$1', [org]);
    await app.close();
  });
  await pool.query('INSERT INTO organizations(id,name,slug) VALUES ($1,$1::uuid::text,$1::uuid::text)', [org]);
  await pool.query("INSERT INTO users(id,organization_id,email,display_name,role,password_hash) VALUES ($1,$2,$3,'Operador','operator',$4)", [user,org,email,await hashPassword(password)]);
  const login = (pass: string) => app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: pass } });
  for (let i=0; i<5; i++) assert.equal((await login('clave incorrecta')).statusCode, 401);
  assert.equal((await login(password)).statusCode, 429);
  await pool.query("UPDATE auth_login_attempts SET locked_until=now()-interval '1 second' WHERE identity_hash=$1", [tokenHash(email)]);
  const response = await login(password); assert.equal(response.statusCode, 200);
  const token = response.json().token as string;
  const lifetime = await pool.query<{ seconds: string }>('SELECT EXTRACT(EPOCH FROM expires_at-created_at) AS seconds FROM auth_sessions WHERE token_hash=$1', [tokenHash(token)]);
  assert.equal(Number(lifetime.rows[0]!.seconds), 28800);
  assert.equal((await app.inject({ method: 'GET', url: '/api/auth/me', headers: authHeader(token) })).statusCode, 200);
  await pool.query("UPDATE auth_sessions SET expires_at=now()-interval '1 second' WHERE token_hash=$1", [tokenHash(token)]);
  assert.equal((await app.inject({ method: 'GET', url: '/api/auth/me', headers: authHeader(token) })).statusCode, 401);
  assert.equal((await app.inject({ method: 'POST', url: '/api/auth/logout', headers: authHeader(token) })).statusCode, 401);
  const again = await login(password); assert.equal(again.statusCode, 200);
  const newToken = again.json().token as string;
  await pool.query("UPDATE users SET status='disabled' WHERE id=$1", [user]);
  assert.equal((await app.inject({ method: 'GET', url: '/api/auth/me', headers: authHeader(newToken) })).statusCode, 401);
  await pool.query("UPDATE users SET status='active' WHERE id=$1", [user]);
  await pool.query("UPDATE organizations SET status='disabled' WHERE id=$1", [org]);
  assert.equal((await app.inject({ method: 'GET', url: '/api/auth/me', headers: authHeader(newToken) })).statusCode, 401);
  await pool.query("UPDATE organizations SET status='active' WHERE id=$1", [org]);
  assert.equal((await app.inject({ method: 'POST', url: '/api/auth/logout', headers: authHeader(newToken) })).statusCode, 204);
  assert.equal((await app.inject({ method: 'GET', url: '/api/auth/me', headers: authHeader(newToken) })).statusCode, 401);
});

test('lecturas y escrituras respetan roles y organizaciones', async (t) => {
  const pool = new pg.Pool({ connectionTimeoutMillis: 3000 });
  const app = buildApp(pool);
  const org = randomUUID(), other = randomUUID(), operator = randomUUID(), admin = randomUUID(), foreignUser = randomUUID();
  const channel = randomUUID(), foreignChannel = randomUUID(), conv = randomUUID(), foreignConv = randomUUID();
  const operatorToken = randomBytes(32).toString('hex'), adminToken = randomBytes(32).toString('hex');
  t.after(async () => {
    await pool.query('DELETE FROM security_audit WHERE organization_id=ANY($1::uuid[])', [[org,other]]);
    await pool.query('DELETE FROM messages WHERE organization_id=ANY($1::uuid[])', [[org,other]]);
    await pool.query('DELETE FROM conversations WHERE organization_id=ANY($1::uuid[])', [[org,other]]);
    await pool.query('DELETE FROM channel_accounts WHERE organization_id=ANY($1::uuid[])', [[org,other]]);
    await pool.query('DELETE FROM users WHERE organization_id=ANY($1::uuid[])', [[org,other]]);
    await pool.query('DELETE FROM organizations WHERE id=ANY($1::uuid[])', [[org,other]]);
    await app.close();
  });
  await pool.query('INSERT INTO organizations(id,name,slug) VALUES ($1,$1::uuid::text,$1::uuid::text),($2,$2::uuid::text,$2::uuid::text)', [org,other]);
  await pool.query("INSERT INTO users(id,organization_id,email,display_name,mfa_required,mfa_secret_encrypted) VALUES ($1,$4,$1::uuid::text||'@example.test','Operador',false,NULL),($2,$4,$2::uuid::text||'@example.test','Operador con MFA',true,$6),($3,$5,$3::uuid::text||'@example.test','Externo',false,NULL)", [operator,admin,foreignUser,org,other,'secreto cifrado anterior']);
  await pool.query("INSERT INTO auth_sessions(token_hash,user_id,expires_at,mfa_verified) VALUES ($1,$3,now()+interval '1 hour',false),($2,$4,now()+interval '1 hour',true)", [tokenHash(operatorToken),tokenHash(adminToken),operator,admin]);
  await pool.query("INSERT INTO channel_accounts(id,organization_id,display_name,phone_number,connection_type) VALUES ($1,$3,'Local','+5491100080001','whatsapp_web'),($2,$4,'Externo','+5491100080002','whatsapp_web')", [channel,foreignChannel,org,other]);
  await pool.query("INSERT INTO conversations(id,organization_id,channel_account_id,kind,external_id) VALUES ($1,$3,$5,'group','local@g.us'),($2,$4,$6,'group','extranjero@g.us')", [conv,foreignConv,org,other,channel,foreignChannel]);
  const op = authHeader(operatorToken), adm = authHeader(adminToken);
  assert.equal((await app.inject({ method: 'GET', url: `/api/conversations/${conv}/messages`, headers: op })).statusCode, 200);
  assert.equal((await app.inject({ method: 'PATCH', url: `/api/conversations/${conv}`, headers: op, payload: { status: 'pending', assignedUserId: operator } })).statusCode, 200);
  assert.equal((await app.inject({ method: 'POST', url: `/api/conversations/${conv}/notes`, headers: op, payload: { body: 'Nota local' } })).statusCode, 201);
  assert.equal((await app.inject({ method: 'GET', url: `/api/conversations/${conv}/notes`, headers: adm })).json().notes.length, 1);
  assert.equal((await app.inject({ method: 'GET', url: `/api/conversations/${conv}/activity`, headers: op })).json().activity.length, 2);
  assert.equal((await app.inject({ method: 'GET', url: '/api/channels', headers: op })).statusCode, 200);
  assert.equal((await app.inject({ method: 'POST', url: '/api/channels', headers: op, payload: { displayName: 'Nuevo canal' } })).statusCode, 201);
  assert.equal((await app.inject({ method: 'GET', url: '/api/audit', headers: op })).statusCode, 403);
  for (const headers of [op, adm]) {
    for (const section of ['messages','notes','activity']) assert.equal((await app.inject({ method: 'GET', url: `/api/conversations/${foreignConv}/${section}`, headers })).statusCode, 404);
    assert.equal((await app.inject({ method: 'PATCH', url: `/api/conversations/${foreignConv}`, headers, payload: { status: 'resolved' } })).statusCode, 404);
    assert.equal((await app.inject({ method: 'POST', url: `/api/conversations/${foreignConv}/notes`, headers, payload: { body: 'Privado' } })).statusCode, 404);
    assert.equal((await app.inject({ method: 'POST', url: `/api/conversations/${foreignConv}/messages`, headers, payload: { id: randomUUID(), text: 'Privado' } })).statusCode, 404);
  }
  assert.equal((await app.inject({ method: 'PATCH', url: `/api/conversations/${conv}`, headers: op, payload: { assignedUserId: foreignUser } })).statusCode, 400);
  assert.equal((await app.inject({ method: 'POST', url: `/api/channels/${foreignChannel}/disconnect`, headers: adm })).statusCode, 404);
  const inbox = (await app.inject({ method: 'GET', url: '/api/conversations', headers: op })).json();
  assert.deepEqual(inbox.conversations.map((item: { id: string }) => item.id), [conv]);
  const options = (await app.inject({ method: 'GET', url: '/api/inbox/options', headers: op })).json();
  assert.ok(options.channels.every((item: { id: string }) => item.id !== foreignChannel));
  assert.ok(options.operators.every((item: { id: string }) => item.id !== foreignUser));
});
