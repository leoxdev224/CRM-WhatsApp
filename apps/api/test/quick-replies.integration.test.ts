import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { buildApp } from '../src/app.js';

test('CRUD de mensajes rápidos por empresa, permisos de Máster y opciones activas', async (t) => {
  const pool = new pg.Pool({ connectionTimeoutMillis: 3000 });
  const app = buildApp(pool);
  const tenants = [randomUUID(), randomUUID()];
  const accounts = [randomUUID(), randomUUID(), randomUUID()];
  const tokens = accounts.map(() => randomBytes(32).toString('hex'));
  const headers = tokens.map(token => ({ authorization: `Bearer ${token}` }));
  const local = '/api/quick-replies';
  const masterPath = (org: string) => `/api/platform/organizations/${org}/quick-replies`;
  const message = '¡Hola! 👋\n¿En qué te ayudamos?';
  const greeting = { name: 'Saludo', command: '/Équipo', message, active: true };
  const inactive = { name: 'Otro', command: '/otro', message: 'Pendiente', active: false };

  t.after(async () => {
    await pool.query('DELETE FROM security_audit WHERE organization_id=ANY($1::uuid[])', [tenants]);
    await pool.query('DELETE FROM users WHERE id=ANY($1::uuid[])', [accounts]);
    await pool.query('DELETE FROM organizations WHERE id=ANY($1::uuid[])', [tenants]);
    await app.close();
  });
  for (const org of tenants) {
    await pool.query('INSERT INTO organizations(id,name,slug) VALUES ($1,$1::uuid::text,$1::uuid::text)', [org]);
  }
  for (let index = 0; index < accounts.length; index++) {
    const id = accounts[index]!;
    await pool.query('INSERT INTO users(id,organization_id,email,display_name,role) VALUES ($1,$2,$3,$4,$5)', [
      id, tenants[index] ?? null, id + '@example.test', 'Prueba ' + index, index === 2 ? 'platform_admin' : 'operator',
    ]);
    await pool.query("INSERT INTO auth_sessions(token_hash,user_id,expires_at) VALUES ($1,$2,now()+interval '1 hour')", [
      createHash('sha256').update(tokens[index]!).digest('hex'), id,
    ]);
  }
  const ownOrg = tenants[0]!, otherOrg = tenants[1]!;
  const own = headers[0]!, other = headers[1]!, master = headers[2]!;
  for (const payload of [{ ...greeting, command: 'saludo' }, { ...greeting, message: ' \n ' }]) {
    assert.equal((await app.inject({ method: 'POST', url: local, headers: own, payload })).statusCode, 400);
  }
  const created = await app.inject({ method: 'POST', url: local, headers: own, payload: greeting });
  assert.equal(created.statusCode, 201);
  const ownReply = created.json();
  assert.equal(ownReply.command, '/équipo');
  assert.equal(ownReply.message, message);
  assert.equal((await app.inject({ method: 'POST', url: local, headers: own, payload: { ...greeting, command: '/équipo' } })).statusCode, 409);
  const differentOrg = await app.inject({ method: 'POST', url: masterPath(otherOrg), headers: master, payload: greeting });
  assert.equal(differentOrg.statusCode, 201);
  const foreignId = differentOrg.json().id;

  const savedInactive = await app.inject({ method: 'POST', url: masterPath(ownOrg), headers: master, payload: inactive });
  assert.equal(savedInactive.statusCode, 201);
  const inactiveId = savedInactive.json().id;
  const all = (await app.inject({ url: local, headers: own })).json().replies as { id: string }[];
  assert.deepEqual(all.map(reply => reply.id).sort(), [ownReply.id, inactiveId].sort());
  assert.deepEqual((await app.inject({ url: local + '?active=true', headers: own })).json().replies.map((reply: { id: string }) => reply.id), [ownReply.id]);
  assert.deepEqual((await app.inject({ url: local, headers: other })).json().replies.map((reply: { id: string }) => reply.id), [foreignId]);
  assert.equal((await app.inject({ url: masterPath(otherOrg), headers: own })).statusCode, 403);

  assert.equal((await app.inject({ method: 'PUT', url: local + '/' + foreignId, headers: own, payload: greeting })).statusCode, 404);
  assert.equal((await app.inject({ method: 'DELETE', url: local + '/' + foreignId, headers: own })).statusCode, 404);
  assert.equal((await app.inject({ method: 'PUT', url: local + '/' + inactiveId, headers: own, payload: { ...inactive, command: greeting.command } })).statusCode, 409);
  const updated = await app.inject({
    method: 'PUT', url: masterPath(ownOrg) + '/' + ownReply.id, headers: master, payload: { ...greeting, name: 'Editado', active: false },
  });
  assert.equal(updated.statusCode, 200);
  assert.equal(updated.json().name, 'Editado');
  assert.deepEqual((await app.inject({ url: local + '?active=true', headers: own })).json(), { replies: [] });
  assert.equal((await app.inject({ method: 'DELETE', url: local + '/' + ownReply.id, headers: own })).statusCode, 204);
  assert.deepEqual((await app.inject({ url: local, headers: own })).json().replies.map((reply: { id: string }) => reply.id), [inactiveId]);
});
