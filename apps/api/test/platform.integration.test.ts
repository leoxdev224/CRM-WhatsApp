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

  await pool.query("INSERT INTO users (id, email, display_name, role) VALUES ($1, $1::uuid::text || '@example.test', 'Máster', 'platform_admin')", [master]);
  await pool.query("INSERT INTO auth_sessions (token_hash,user_id,expires_at) VALUES ($1,$2,now()+interval '1 hour')", [digest(masterToken), master]);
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
  const pending = await app.inject({ method: 'POST', url: `${platform}/${org}/invitations`, headers: masterHeaders, payload: { email: `${org}@example.test` } });
  assert.equal(pending.statusCode, 201);
  assert.equal((await app.inject({ method: 'DELETE', url: `${platform}/${org}`, headers: masterHeaders })).statusCode, 204);
  const visible = (await app.inject({ method: 'GET', url: platform, headers: masterHeaders })).json().organizations as { id: string }[];
  assert(!visible.some(row => row.id === org));
  assert(visible.some(row => row.id === otherOrg));
  assert.equal((await app.inject({ method: 'GET', url: '/api/auth/me', headers })).statusCode, 401);
  assert.equal((await app.inject({ method: 'POST', url: '/api/invitations/start', payload: { token: pending.json().token } })).statusCode, 410);
  assert.equal((await pool.query('SELECT 1 FROM conversations WHERE id=$1', [chat.rows[0].id])).rowCount, 1);
});

test('la máster invita a un operador que activa su cuenta una sola vez con contraseña', async (t) => {
  const pool = new pg.Pool({ connectionTimeoutMillis: 3000 });
  const app = buildApp(pool);
  const master = randomUUID(), slug = randomUUID();
  const masterToken = randomBytes(32).toString('hex');
  const email = `${slug}@example.test`;
  let org: string | undefined;
  const otherOrg = randomUUID();
  t.after(async () => {
    if (org) {
      await pool.query('DELETE FROM auth_login_attempts WHERE identity_hash=$1', [digest(email)]);
      await pool.query('DELETE FROM security_audit WHERE organization_id=ANY($1::uuid[])', [[org, otherOrg]]);
      await pool.query('DELETE FROM users WHERE organization_id=ANY($1::uuid[])', [[org, otherOrg]]);
      await pool.query('DELETE FROM organizations WHERE id=ANY($1::uuid[])', [[org, otherOrg]]);
    }
    await pool.query('DELETE FROM users WHERE id=$1', [master]);
    await app.close();
  });
  await pool.query("INSERT INTO users (id,email,display_name,role) VALUES ($1,$2,'Máster','platform_admin')", [master, `${master}@example.test`]);
  await pool.query("INSERT INTO auth_sessions (token_hash,user_id,expires_at) VALUES ($1,$2,now()+interval '1 hour')", [digest(masterToken), master]);
  const headers = authorization(masterToken);
  const created = await app.inject({ method: 'POST', url: '/api/platform/organizations', headers, payload: { name: 'Empresa de prueba', slug } });
  assert.equal(created.statusCode, 201);
  org = created.json().id as string;
  const base = `/api/platform/organizations/${org}`;
  const issue = () => app.inject({ method: 'POST', url: `${base}/invitations`, headers, payload: { email } });
  const first = await issue();
  assert.equal(first.statusCode, 201);
  const second = await issue();
  assert.equal(second.statusCode, 201);
  const start = (token: string) => app.inject({ method: 'POST', url: '/api/invitations/start', payload: { token } });
  assert.equal((await start(first.json().token)).statusCode, 410);
  const { token } = second.json();
  const started = await start(token);
  assert.equal(started.statusCode, 200);
  assert.deepEqual(started.json(), { organization: 'Empresa de prueba', email });
  const password = 'clave ficticia segura para la prueba';
  const accept = () => app.inject({ method: 'POST', url: '/api/invitations/accept', payload: { token, displayName: 'Operador nuevo', password } });
  const accepted = await Promise.all([accept(), accept()]);
  assert.deepEqual(accepted.map(response => response.statusCode).sort(), [201, 410]);
  assert.equal((await pool.query('SELECT 1 FROM users WHERE lower(email)=$1 AND organization_id=$2', [email, org])).rowCount, 1);
  assert.equal((await start(token)).statusCode, 410);
  const loggedIn = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password } });
  assert.equal(loggedIn.statusCode, 200);
  const operatorHeaders = authorization(loggedIn.json().token);
  assert.equal((await app.inject({ method: 'GET', url: '/api/platform/organizations', headers: operatorHeaders })).statusCode, 403);
  const operators = await app.inject({ method: 'GET', url: `${base}/operators`, headers });
  assert.equal(operators.json().operators.length, 1);
  const { id } = operators.json().operators[0];
  assert.equal((await app.inject({
    method: 'PATCH', url: `/api/platform/organizations/${randomUUID()}/operators/${id}`, headers, payload: { status: 'disabled' },
  })).statusCode, 404);
  for (const status of ['disabled', 'active']) {
    assert.equal((await app.inject({ method: 'PATCH', url: `${base}/operators/${id}`, headers, payload: { status } })).statusCode, 200);
    assert.equal((await app.inject({ method: 'GET', url: '/api/auth/me', headers: operatorHeaders })).statusCode, 401);
  }

  await pool.query("INSERT INTO organizations (id,name,slug) VALUES ($1,'Otra empresa',$1::uuid::text)", [otherOrg]);
  const sharedEmail = `shared-${email}`;
  const tokens = await Promise.all([org, otherOrg].map(async orgId => {
    const issued = await app.inject({
      method: 'POST', url: `/api/platform/organizations/${orgId}/invitations`, headers, payload: { email: sharedEmail },
    });
    assert.equal(issued.statusCode, 201);
    return issued.json().token as string;
  }));
  const responses = await Promise.all(tokens.map(value => app.inject({
    method: 'POST', url: '/api/invitations/accept',
    payload: { token: value, displayName: 'Operador de una empresa', password },
  })));
  assert.deepEqual(responses.map(response => response.statusCode).sort(), [201, 410]);
  for (const value of tokens) assert.equal((await start(value)).statusCode, 410);
  assert.equal((await pool.query('SELECT 1 FROM users WHERE lower(email)=$1', [sharedEmail])).rowCount, 1);

  const expiring = await app.inject({ method: 'POST', url: `${base}/invitations`, headers, payload: { email: `expired-${email}` } });
  const expiringToken = expiring.json().token as string;
  assert.equal((await app.inject({
    method: 'POST', url: '/api/invitations/accept', payload: { token: expiringToken, displayName: 'Prueba', password: 'corta' },
  })).statusCode, 400);
  await pool.query("UPDATE operator_invitations SET expires_at=now()-interval '1 second' WHERE token_hash=$1", [digest(expiringToken)]);
  assert.equal((await start(expiringToken)).statusCode, 410);
  assert.equal((await app.inject({
    method: 'POST', url: '/api/invitations/accept', payload: { token: expiringToken, displayName: 'Prueba', password },
  })).statusCode, 410);

  const operatorPath = `${base}/operators/${id}`;
  assert.equal((await app.inject({ method: 'DELETE', url: operatorPath, headers })).statusCode, 409);
  assert.equal((await app.inject({ method: 'PATCH', url: operatorPath, headers, payload: { status: 'disabled' } })).statusCode, 200);
  assert.equal((await app.inject({ method: 'DELETE', url: operatorPath, headers })).statusCode, 204);
  const remaining = (await app.inject({ method: 'GET', url: `${base}/operators`, headers })).json().operators as { id: string }[];
  assert(!remaining.some(row => row.id === id));
  assert.equal((await app.inject({ method: 'PATCH', url: operatorPath, headers, payload: { status: 'active' } })).statusCode, 404);
  assert.equal((await pool.query('SELECT 1 FROM users WHERE id=$1 AND archived_at IS NOT NULL', [id])).rowCount, 1);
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
  await db.query(`GRANT INSERT (mfa_required, mfa_secret_encrypted, mfa_last_counter), UPDATE (mfa_last_counter) ON users TO ${role}`);
  await db.query(`GRANT INSERT ON auth_sessions TO ${role}`);
  const org = randomUUID();
  await db.query('INSERT INTO organizations(id,name,slug) VALUES ($1,$1::uuid::text,$1::uuid::text)', [org]);
  const grants = await readFile(new URL('../../../deploy/platform-grants.sql', import.meta.url), 'utf8');
  await db.query(grants.replace(/^BEGIN;\s*|\s*COMMIT;\s*$/g, '').replaceAll(':"runtime_role"', role));
  await db.query(`SET LOCAL ROLE ${role}`);
  const result = await db.query(
    "INSERT INTO users (organization_id,email,display_name) VALUES ($1,$2,'Operador autorizado') RETURNING id, role",
    [org, `${org}@example.test`],
  );
  assert.equal(result.rows[0].role, 'operator');
  assert.equal((await db.query(
    "INSERT INTO auth_sessions (token_hash,user_id,expires_at) VALUES ($1,$2,now()+interval '1 hour')",
    [digest(randomUUID()), result.rows[0].id],
  )).rowCount, 1);
  const { rows: [legacyWrites] } = await db.query(`
    SELECT
      has_any_column_privilege('auth_sessions', 'UPDATE') AS updates_sessions,
      has_column_privilege('auth_sessions', 'mfa_verified', 'INSERT') AS inserts_verified,
      EXISTS (
        SELECT 1 FROM unnest(ARRAY['mfa_required', 'mfa_secret_encrypted', 'mfa_last_counter']) AS fields(column_name)
        WHERE has_column_privilege('users', column_name, 'INSERT')
           OR has_column_privilege('users', column_name, 'UPDATE')
      ) AS writes_legacy_user_columns
  `);
  assert.deepEqual(legacyWrites, { updates_sessions: false, inserts_verified: false, writes_legacy_user_columns: false });
  assert.equal((await db.query('SELECT id FROM organizations WHERE id=$1 FOR SHARE', [org])).rowCount, 1);
  assert.equal((await db.query("UPDATE organizations SET status='disabled', archived_at=now() WHERE id=$1", [org])).rowCount, 1);
  await assert.rejects(
    db.query("INSERT INTO users (email,display_name,role) VALUES ($1,'Máster inválida','platform_admin')", [`master-${org}@example.test`]),
    { code: '42501' },
  );
});
