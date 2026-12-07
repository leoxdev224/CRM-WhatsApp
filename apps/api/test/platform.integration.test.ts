import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { buildApp } from '../src/app.js';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const authorization = (token: string) => ({ authorization: `Bearer ${token}` });

test('operadores administran canales propios y la máster solo administra la plataforma', async (t) => {
  const pool = new pg.Pool({ connectionTimeoutMillis: 3000 });
  const app = buildApp(pool);
  const org = randomUUID(), otherOrg = randomUUID(), operator = randomUUID(), master = randomUUID();
  const own = randomUUID(), foreign = randomUUID();
  const operatorToken = randomBytes(32).toString('hex'), masterToken = randomBytes(32).toString('hex');
  t.after(async () => {
    await pool.query('DELETE FROM security_audit WHERE organization_id = ANY($1::uuid[]) OR actor_id = ANY($2::uuid[])', [[org, otherOrg], [operator, master]]);
    await pool.query('DELETE FROM conversations WHERE organization_id=$1', [org]);
    await pool.query('DELETE FROM channel_accounts WHERE organization_id = ANY($1::uuid[])', [[org, otherOrg]]);
    await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [[operator, master]]);
    await pool.query('DELETE FROM organizations WHERE id = ANY($1::uuid[])', [[org, otherOrg]]);
    await app.close();
  });
  await pool.query("INSERT INTO organizations (id, name, slug) VALUES ($1, 'Propia', $1::uuid::text), ($2, 'Otra', $2::uuid::text)", [org, otherOrg]);
  await pool.query("INSERT INTO users (id, organization_id, email, display_name) VALUES ($1, $2, $1::uuid::text || '@example.test', 'Operador')", [operator, org]);
  await pool.query("INSERT INTO channel_accounts (id, organization_id, display_name, connection_type) VALUES ($1,$2,'Canal propio','whatsapp_web'),($3,$4,'Canal ajeno','whatsapp_web')", [own, org, foreign, otherOrg]);
  await pool.query("INSERT INTO auth_sessions (token_hash,user_id,expires_at) VALUES ($1,$2,now()+interval '1 hour')", [digest(operatorToken), operator]);
  const headers = authorization(operatorToken);
  const list = await app.inject({ method: 'GET', url: '/api/channels', headers });
  assert.equal(list.statusCode, 200);
  assert.deepEqual(list.json().channels.map((channel: { id: string }) => channel.id), [own]);
  assert.equal((await app.inject({ method: 'GET', url: `/api/channels/${foreign}/connection`, headers })).statusCode, 404);
  const created = await app.inject({ method: 'POST', url: '/api/channels', headers, payload: { displayName: 'Nuevo' } });
  assert.equal(created.statusCode, 201);
  assert.equal((await app.inject({ method: 'POST', url: `/api/channels/${own}/disconnect`, headers })).statusCode, 204);

  await pool.query("INSERT INTO users (id, email, display_name, role, mfa_required, mfa_secret_encrypted) VALUES ($1, $1::uuid::text || '@example.test', 'Máster', 'platform_admin', true, 'prueba')", [master]);
  await pool.query("INSERT INTO auth_sessions (token_hash,user_id,expires_at,mfa_verified) VALUES ($1,$2,now()+interval '1 hour',true)", [digest(masterToken), master]);
  const masterHeaders = authorization(masterToken);
  assert.equal((await app.inject({ method: 'GET', url: '/api/auth/me', headers: masterHeaders })).json().user.role, 'platform_admin');
  for (const url of ['/api/conversations', '/api/channels', '/api/inbox/options']) {
    assert.equal((await app.inject({ method: 'GET', url, headers: masterHeaders })).statusCode, 403);
  }

  const platform = '/api/platform/organizations';
  assert.equal((await app.inject({ method: 'DELETE', url: `${platform}/${org}`, headers })).statusCode, 403);
  assert.equal((await app.inject({ method: 'DELETE', url: `${platform}/${org}`, headers: masterHeaders })).statusCode, 409);
  assert.equal((await app.inject({ method: 'POST', url: `/api/channels/${created.json().id}/disconnect`, headers })).statusCode, 204);
  const chat = await pool.query("INSERT INTO conversations (organization_id,channel_account_id,kind,external_id) VALUES ($1,$2,'group','grupo@g.us') RETURNING id", [org, own]);
  assert.equal((await app.inject({ method: 'DELETE', url: `${platform}/${org}`, headers: masterHeaders })).statusCode, 204);
  const visible = (await app.inject({ method: 'GET', url: platform, headers: masterHeaders })).json().organizations as { id: string }[];
  assert(!visible.some(row => row.id === org));
  assert(visible.some(row => row.id === otherOrg));
  assert.equal((await app.inject({ method: 'GET', url: '/api/auth/me', headers })).statusCode, 401);
  assert.equal((await pool.query('SELECT 1 FROM conversations WHERE id=$1', [chat.rows[0].id])).rowCount, 1);
});

test('la máster crea un operador activo y restablece su contraseña dentro de su empresa', async (t) => {
  const pool = new pg.Pool({ connectionTimeoutMillis: 3000 });
  const app = buildApp(pool);
  const master = randomUUID(), org = randomUUID(), other = randomUUID();
  const ownChannel = randomUUID(), otherChannel = randomUUID();
  const masterToken = randomBytes(32).toString('hex');
  const email = `${org}@example.test`;
  const password = 'prueba01', replacement = 'prueba02';
  const headers = authorization(masterToken);
  const ownPath = `/api/platform/organizations/${org}/operators`;
  const otherPath = `/api/platform/organizations/${other}/operators`;

  t.after(async () => {
    await pool.query('DELETE FROM auth_login_attempts WHERE identity_hash=$1', [digest(email)]);
    await pool.query('DELETE FROM security_audit WHERE organization_id=ANY($1::uuid[]) OR actor_id=$2', [[org, other], master]);
    await pool.query('DELETE FROM channel_accounts WHERE organization_id=ANY($1::uuid[])', [[org, other]]);
    await pool.query('DELETE FROM users WHERE organization_id=ANY($1::uuid[]) OR id=$2', [[org, other], master]);
    await pool.query('DELETE FROM organizations WHERE id=ANY($1::uuid[])', [[org, other]]);
    await app.close();
  });
  await pool.query("INSERT INTO organizations (id,name,slug) VALUES ($1,'Empresa propia',$1::uuid::text),($2,'Otra empresa',$2::uuid::text)", [org, other]);
  await pool.query("INSERT INTO users (id,email,display_name,role) VALUES ($1,$2,'Máster','platform_admin')", [master, `${master}@example.test`]);
  await pool.query("INSERT INTO auth_sessions (token_hash,user_id,expires_at) VALUES ($1,$2,now()+interval '1 hour')", [digest(masterToken), master]);
  await pool.query("INSERT INTO channel_accounts (id,organization_id,display_name,connection_type) VALUES ($1,$2,'Propio','whatsapp_web'),($3,$4,'Ajeno','whatsapp_web')",
    [ownChannel,org,otherChannel,other]);

  const create = (url: string, credentials: { authorization: string }, emailInput: string, secret: string) =>
    app.inject({ method: 'POST', url, headers: credentials, payload: { displayName: 'Operador nuevo', email: emailInput, password: secret } });
  const login = (secret: string) => app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: secret } });
  assert.equal((await create(ownPath, headers, email, 'corta')).statusCode, 400);
  const created = await create(ownPath, headers, ' ' + email.toUpperCase() + ' ', password);
  assert.equal(created.statusCode, 201);
  const { id } = created.json();
  assert.deepEqual(created.json(), { id, email, display_name: 'Operador nuevo', status: 'active' });
  assert.equal((await create(otherPath, headers, email.toUpperCase(), password)).statusCode, 409);
  assert.deepEqual((await app.inject({ method: 'GET', url: otherPath, headers })).json(), { operators: [] });

  const session = await login(password);
  assert.equal(session.statusCode, 200);
  const operatorHeaders = authorization(session.json().token);
  assert.equal(session.json().user.organizationId, org);
  assert.equal((await create(ownPath, operatorHeaders, `nuevo-${email}`, password)).statusCode, 403);
  assert.deepEqual((await app.inject({ method: 'GET', url: '/api/channels', headers: operatorHeaders })).json().channels.map((row: { id: string }) => row.id), [ownChannel]);
  assert.equal((await app.inject({ method: 'GET', url: `/api/channels/${otherChannel}/connection`, headers: operatorHeaders })).statusCode, 404);

  const reset = (path: string, credentials: { authorization: string }, secret: string) =>
    app.inject({ method: 'PUT', url: `${path}/${id}/password`, headers: credentials, payload: { password: secret } });
  assert.equal((await reset(ownPath, operatorHeaders, replacement)).statusCode, 403);
  assert.equal((await reset(otherPath, headers, replacement)).statusCode, 404);
  assert.equal((await reset(ownPath, headers, 'corta')).statusCode, 400);
  assert.equal((await reset(ownPath, headers, replacement)).statusCode, 204);
  assert.equal((await app.inject({ method: 'GET', url: '/api/auth/me', headers: operatorHeaders })).statusCode, 401);
  assert.equal((await login(password)).statusCode, 401);
  assert.equal((await login(replacement)).statusCode, 200);

  const operatorPath = `${ownPath}/${id}`;
  const status = (value: string) => app.inject({ method: 'PATCH', url: operatorPath, headers, payload: { status: value } });
  assert.equal((await app.inject({ method: 'DELETE', url: operatorPath, headers })).statusCode, 409);
  assert.equal((await status('disabled')).statusCode, 200);
  assert.equal((await login(replacement)).statusCode, 401);
  assert.equal((await status('active')).statusCode, 200);
  assert.equal((await login(replacement)).statusCode, 200);
  assert.equal((await status('disabled')).statusCode, 200);
  assert.equal((await app.inject({ method: 'DELETE', url: operatorPath, headers })).statusCode, 204);
  assert.deepEqual((await app.inject({ method: 'GET', url: ownPath, headers })).json().operators, []);
  assert.equal((await reset(ownPath, headers, replacement)).statusCode, 404);
  for (const path of ['start', 'accept']) {
    assert.equal((await app.inject({ method: 'POST', url: `/api/invitations/${path}`, payload: { token: 'a'.repeat(64) } })).statusCode, 410);
  }
  const { rows } = await pool.query("SELECT action FROM security_audit WHERE target_id=$1 AND action IN ('platform.operator.create','platform.operator.password_reset') ORDER BY id", [id]);
  assert.deepEqual(rows.map(row => row.action), ['platform.operator.create', 'platform.operator.password_reset']);
});

test('la migración revoca las invitaciones pendientes y conserva los registros anteriores', async () => {
  const pool = new pg.Pool({ connectionTimeoutMillis: 3000 });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`CREATE TEMP TABLE operator_invitations (
      email text, secret_encrypted text, used_at timestamptz, revoked_at timestamptz, expires_at timestamptz
    )`);
    await client.query(`INSERT INTO operator_invitations VALUES
      ('pendiente','anterior',NULL,NULL,now()+interval '1 day'),
      ('aceptada',NULL,now(),NULL,now()+interval '1 day'),
      ('expirada','anterior',NULL,NULL,now()-interval '1 day')`);
    const migration = await readFile(new URL('../db/migrations/019_operator_credentials.sql', import.meta.url), 'utf8');
    await client.query(migration.slice(0, migration.indexOf(';') + 1));
    const { rows } = await client.query('SELECT email,secret_encrypted,revoked_at IS NOT NULL AS revoked FROM operator_invitations ORDER BY email');
    assert.deepEqual(rows, [
      { email: 'aceptada', secret_encrypted: null, revoked: false },
      { email: 'expirada', secret_encrypted: 'anterior', revoked: false },
      { email: 'pendiente', secret_encrypted: null, revoked: true },
    ]);
  } finally {
    await client.query('ROLLBACK');
    client.release();
    await pool.end();
  }
});

test('el rol SQL de la API solo puede insertar el rol predeterminado de operador', async (t) => {
  const pool = new pg.Pool({ connectionTimeoutMillis: 3000 });
  const db = await pool.connect();
  const role = `crm_test_${randomUUID().replaceAll('-', '')}`;
  t.after(async () => {
    await db.query('ROLLBACK');
    db.release();
    await pool.end();
  });
  await db.query('BEGIN');
  await db.query(`CREATE ROLE ${role}`);
  await db.query(`GRANT INSERT, UPDATE, DELETE ON users TO ${role}`);
  const org = randomUUID();
  await db.query('INSERT INTO organizations(id,name,slug) VALUES ($1,$1::uuid::text,$1::uuid::text)', [org]);
  const grants = await readFile(new URL('../../../deploy/platform-grants.sql', import.meta.url), 'utf8');
  await db.query(grants.replace(/^BEGIN;\s*|\s*COMMIT;\s*$/g, '').replaceAll(':"runtime_role"', role));
  await db.query(`SET LOCAL ROLE ${role}`);
  const result = await db.query(
    "INSERT INTO users (organization_id,email,display_name,mfa_required) VALUES ($1,$2,'Operador autorizado',true) RETURNING id, role",
    [org, `${org}@example.test`],
  );
  assert.equal(result.rows[0].role, 'operator');
  const { rows: [writes] } = await db.query(`SELECT
    public.set_operator_password($1,$2,'hash de prueba') AS updated,
    has_column_privilege('users','password_hash','UPDATE') AS can_write_directly`, [org, result.rows[0].id]);
  assert.deepEqual(writes, { updated: true, can_write_directly: false });
  assert.equal((await db.query("SELECT public.set_operator_password(gen_random_uuid(),$1,'otro hash') AS updated", [result.rows[0].id])).rows[0].updated, false);
  assert.equal((await db.query('SELECT id FROM organizations WHERE id=$1 FOR SHARE', [org])).rowCount, 1);
  assert.equal((await db.query("UPDATE organizations SET status='disabled', archived_at=now() WHERE id=$1", [org])).rowCount, 1);
  await assert.rejects(
    db.query("INSERT INTO users (email,display_name,role,mfa_required) VALUES ($1,'Máster inválida','platform_admin',true)", [`master-${org}@example.test`]),
    { code: '42501' },
  );
});
