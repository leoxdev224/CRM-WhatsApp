import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { buildApp } from '../src/app.js';

const svg = (content: string) => 'data:image/svg+xml;base64,' + Buffer.from(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40">${content}</svg>`,
).toString('base64');

test('marca por organización, alcance de operadores y Máster y validación de archivos', async (t) => {
  const pool = new pg.Pool({ connectionTimeoutMillis: 3000 });
  const app = buildApp(pool);
  const orgs = [randomUUID(), randomUUID()];
  const users = [randomUUID(), randomUUID(), randomUUID()];
  const headers: { authorization: string }[] = [];
  t.after(async () => {
    await pool.query('DELETE FROM security_audit WHERE organization_id=ANY($1::uuid[])', [orgs]);
    await pool.query('DELETE FROM users WHERE id=ANY($1::uuid[])', [users]);
    await pool.query('DELETE FROM organizations WHERE id=ANY($1::uuid[])', [orgs]);
    await app.close();
  });
  for (const org of orgs) await pool.query('INSERT INTO organizations(id,name,slug) VALUES ($1,$1::uuid::text,$1::uuid::text)', [org]);
  for (const [i, id] of users.entries()) {
    const token = createHash('sha256').update(id).digest('hex');
    await pool.query('INSERT INTO users(id,organization_id,email,display_name,role) VALUES ($1,$2,$3,$4,$5)',
      [id, orgs[i] ?? null, id + '@example.test', 'Prueba', i === 2 ? 'platform_admin' : 'operator']);
    await pool.query("INSERT INTO auth_sessions(token_hash,user_id,expires_at) VALUES ($1,$2,now()+interval '1 hour')",
      [createHash('sha256').update(token).digest('hex'), id]);
    headers.push({ authorization: `Bearer ${token}` });
  }
  const local = '/api/organization/brand';
  const foreign = `/api/platform/organizations/${orgs[1]}/brand`;
  const read = (url: string, i?: number) => app.inject({ url, headers: i === undefined ? undefined : headers[i] });
  const save = (url: string, i: number, payload: object) => app.inject({ method: 'PUT', url, headers: headers[i], payload });
  const logo = svg('<circle cx="20" cy="20" r="16" fill="#f1b641"/>');
  const update = { displayName: 'Nombre de marca', color: '#8545AA', logo };

  assert.equal((await read(local)).statusCode, 401);
  assert.equal((await read(local, 0)).json().brand.color, null);
  assert.equal((await save(local, 0, { ...update, logo: svg('<script>alert(1)</script>') })).statusCode, 400);
  const malicious = svg('<rect onclick="run()" width="40" height="40" fill="url(https://external.test/pixel)"/>' +
    '<script>alert(1)</script><foreignObject><html xmlns="http://www.w3.org/1999/xhtml">x</html></foreignObject>' +
    '<a href="https://external.test/"><circle r="10"/></a>');
  const cleaned = await save(local, 0, { ...update, logo: malicious });
  assert.equal(cleaned.statusCode, 200);
  const sanitized = Buffer.from(cleaned.json().brand.logo.split(',')[1], 'base64').toString();
  assert.match(sanitized, /<rect width="40" height="40"\/>/);
  assert.doesNotMatch(sanitized, /script|onclick|foreignObject|external\.test|href|<circle/i);
  assert.equal((await save(local, 0, { ...update, color: 'red' })).statusCode, 400);
  const saved = await save(local, 0, { ...update, organizationId: orgs[1] });
  assert.equal(saved.statusCode, 200);
  assert.equal(saved.json().brand.slug, orgs[0]);
  assert.equal((await read(local, 1)).json().brand.logo, null);
  assert.equal((await save(foreign, 0, update)).statusCode, 403);
  assert.equal((await read(foreign, 2)).json().brand.logo, null);
  assert.equal((await save(foreign, 2, { ...update, displayName: 'Segunda' })).statusCode, 200);
  const publicBrand = (await read(`/api/public/brand/${orgs[0]}`)).json().brand;
  assert.deepEqual(publicBrand, { slug: orgs[0], name: orgs[0], ...update });
  assert.equal((await save(local, 0, { displayName: null, color: null })).json().brand.logo, logo);
  assert.equal((await save(local, 0, { displayName: null, color: null, logo: null })).json().brand.logo, null);
  await pool.query("UPDATE organizations SET status='disabled',archived_at=now() WHERE id=$1", [orgs[0]]);
  assert.equal((await read(`/api/public/brand/${orgs[0]}`)).statusCode, 404);
});
