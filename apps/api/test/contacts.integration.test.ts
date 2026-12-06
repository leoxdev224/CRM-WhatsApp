import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { buildApp } from '../src/app.js';
import { normalizePhone } from '../src/crm/contacts.js';
import { WhatsAppIngestion } from '../src/whatsapp/ingestion.js';

test('normalizePhone exige código de país y limpia separadores', () => {
  assert.equal(normalizePhone('+54 9 11 2233-4455'), '+5491122334455');
  assert.equal(normalizePhone('005491122334455'), '+5491122334455');
  assert.equal(normalizePhone('5491122334455'), '+5491122334455');
  assert.equal(normalizePhone(''), null);
  assert.equal(normalizePhone('abc'), undefined);
  assert.equal(normalizePhone('0111'), undefined);
});

test('contactos, etiquetas y embudo quedan aislados por empresa', async (t) => {
  const pool = new pg.Pool({ connectionTimeoutMillis: 3000 });
  const app = buildApp(pool);
  const orgA = randomUUID(), orgB = randomUUID(), userA = randomUUID(), userB = randomUUID();
  const master = randomUUID();
  const tokenA = randomBytes(32).toString('hex'), tokenB = randomBytes(32).toString('hex');
  const orgs = [orgA, orgB];
  t.after(async () => {
    for (const table of ['messages', 'whatsapp_message_events', 'conversations', 'contact_identities', 'contact_tags', 'contacts', 'tags', 'pipeline_stages', 'channel_accounts', 'security_audit']) {
      await pool.query(`DELETE FROM ${table} WHERE organization_id = ANY($1::uuid[])`, [orgs]);
    }
    await pool.query('DELETE FROM users WHERE organization_id = ANY($1::uuid[]) OR id=$2', [orgs, master]);
    await pool.query('DELETE FROM organizations WHERE id = ANY($1::uuid[])', [orgs]);
    await app.close();
  });
  await pool.query('INSERT INTO organizations (id,name,slug) VALUES ($1,$1::uuid::text,$1::uuid::text),($2,$2::uuid::text,$2::uuid::text)', orgs);
  for (const [user, organization, token] of [[userA, orgA, tokenA], [userB, orgB, tokenB]] as const) {
    await pool.query("INSERT INTO users (id,organization_id,email,display_name,role) VALUES ($1,$2,$3,'Operador','operator')", [user, organization, `${user}@example.test`]);
    await pool.query("INSERT INTO auth_sessions (token_hash,user_id,expires_at) VALUES ($1,$2,now()+interval '1 hour')", [createHash('sha256').update(token).digest('hex'), user]);
  }
  const a = { authorization: `Bearer ${tokenA}` }, b = { authorization: `Bearer ${tokenB}` };
  type Method = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  const call = (headers: Record<string, string>, method: Method, url: string, payload?: object) =>
    payload === undefined ? app.inject({ method, url, headers }) : app.inject({ method, url, headers, payload });

  // Etiquetas
  const vip = await call(a, 'POST', '/api/tags', { name: 'VIP', color: '#f59e0b' });
  assert.equal(vip.statusCode, 201);
  const vipId = vip.json().id as string;
  assert.equal((await call(a, 'POST', '/api/tags', { name: 'vip' })).statusCode, 409);
  assert.equal((await call(b, 'POST', '/api/tags', { name: 'VIP' })).statusCode, 201, 'otra empresa puede usar el mismo nombre');
  assert.equal((await call(b, 'PATCH', `/api/tags/${vipId}`, { name: 'robada' })).statusCode, 404);
  assert.equal((await call(b, 'DELETE', `/api/tags/${vipId}`)).statusCode, 404);

  // Contactos manuales
  const created = await call(a, 'POST', '/api/contacts', { displayName: 'Ana', phone: '+54 9 11 5555-0001', tagIds: [vipId], marketingOptIn: true });
  assert.equal(created.statusCode, 201);
  const ana = created.json().id as string;
  assert.equal((await call(a, 'POST', '/api/contacts', { displayName: 'Ana bis', phone: '5491155550001' })).statusCode, 409);
  assert.equal((await call(b, 'POST', '/api/contacts', { displayName: 'Ana en B', phone: '5491155550001' })).statusCode, 201, 'el mismo número puede existir en otra empresa');
  assert.equal((await call(a, 'POST', '/api/contacts', { displayName: 'Sin código', phone: '' })).statusCode, 400);

  const listA = (await call(a, 'GET', '/api/contacts')).json();
  assert.equal(listA.total, 1);
  assert.equal(listA.contacts[0].phone_number, '+5491155550001');
  assert.deepEqual(listA.contacts[0].tags.map((tag: { name: string }) => tag.name), ['VIP']);
  assert.equal(listA.contacts[0].marketing_opt_in, true);
  assert.equal((await call(b, 'GET', '/api/contacts')).json().contacts.some((row: { id: string }) => row.id === ana), false);
  assert.equal((await call(b, 'GET', `/api/contacts/${ana}`)).statusCode, 404);
  assert.equal((await call(b, 'PATCH', `/api/contacts/${ana}`, { displayName: 'X' })).statusCode, 404);
  assert.equal((await call(b, 'PUT', `/api/contacts/${ana}/tags`, { tagIds: [] })).statusCode, 404);
  assert.equal((await call(b, 'DELETE', `/api/contacts/${ana}`)).statusCode, 404);
  // Una etiqueta de otra empresa no se puede asignar.
  const tagB = (await call(b, 'GET', '/api/tags')).json().tags[0].id as string;
  assert.deepEqual((await call(a, 'PUT', `/api/contacts/${ana}/tags`, { tagIds: [tagB] })).json().tags, []);
  assert.equal((await call(a, 'GET', `/api/contacts?tag=${vipId}`)).json().total, 0);
  await call(a, 'PUT', `/api/contacts/${ana}/tags`, { tagIds: [vipId] });

  // Embudo: etapas por defecto, mover tarjeta, etapa ajena rechazada
  const pipelineA = (await call(a, 'GET', '/api/pipeline')).json();
  assert.equal(pipelineA.stages.length, 5);
  const [nuevo, contactado] = pipelineA.stages as Array<{ id: string }>;
  const pipelineB = (await call(b, 'GET', '/api/pipeline')).json();
  assert.equal((await call(a, 'PATCH', `/api/contacts/${ana}`, { stageId: pipelineB.stages[0].id })).statusCode, 400);
  assert.equal((await call(a, 'PATCH', `/api/contacts/${ana}`, { stageId: contactado!.id })).statusCode, 200);
  assert.equal((await call(a, 'GET', `/api/contacts?stage=${contactado!.id}`)).json().total, 1);
  assert.equal((await call(b, 'PATCH', `/api/pipeline/stages/${nuevo!.id}`, { name: 'X' })).statusCode, 404);
  assert.equal((await call(b, 'PUT', '/api/pipeline/stages/order', { ids: pipelineA.stages.map((stage: { id: string }) => stage.id) })).statusCode, 400);
  const reversed = [...pipelineA.stages].reverse().map((stage: { id: string }) => stage.id);
  assert.equal((await call(a, 'PUT', '/api/pipeline/stages/order', { ids: reversed })).statusCode, 204);
  assert.deepEqual((await call(a, 'GET', '/api/pipeline')).json().stages.map((stage: { id: string }) => stage.id), reversed);
  assert.equal((await call(a, 'DELETE', `/api/pipeline/stages/${contactado!.id}`)).statusCode, 204);
  assert.equal((await call(a, 'GET', `/api/contacts/${ana}`)).json().contact.stage_id, null);

  // Importación: deduplica, actualiza existentes, crea etiquetas por nombre y rechaza filas inválidas
  const imported = await call(a, 'POST', '/api/contacts/import', { marketingOptIn: false, rows: [
    { name: 'Beto', phone: '5491155550002', email: 'BETO@example.test', tags: ['Lista navidad'] },
    { name: 'Beto repetido', phone: '+54 9 11 5555 0002', tags: ['Mayorista'] },
    { name: 'Ana nueva', phone: '5491155550001', tags: ['Lista navidad'] },
    { name: 'Malo', phone: '123' },
  ] });
  assert.equal(imported.statusCode, 200);
  { const { created, updated, rejected } = imported.json() as { created: number; updated: number; rejected: number }; assert.deepEqual({ created, updated, rejected }, { created: 1, updated: 1, rejected: 1 }); }
  const ana2 = (await call(a, 'GET', `/api/contacts/${ana}`)).json().contact;
  assert.equal(ana2.display_name, 'Ana', 'la importación no pisa un nombre cargado');
  assert.equal(ana2.marketing_opt_in, true, 'la importación no quita el consentimiento');
  assert.deepEqual(ana2.tags.map((tag: { name: string }) => tag.name).sort(), ['Lista navidad', 'VIP']);
  const tagsA = (await call(a, 'GET', '/api/tags')).json().tags as Array<{ name: string; contacts: number }>;
  assert.deepEqual(tagsA.map((tag) => [tag.name, tag.contacts]), [['Lista navidad', 2], ['Mayorista', 1], ['VIP', 1]]);
  assert.equal((await call(b, 'GET', '/api/tags')).json().tags.length, 1, 'la importación no crea etiquetas en otra empresa');

  // Un chat entrante desde un número importado se une a ese contacto y lo hereda la bandeja
  const channel = randomUUID();
  await pool.query("INSERT INTO channel_accounts (id,organization_id,display_name,connection_type,connection_status) VALUES ($1,$2,'Línea A','whatsapp_web','connected')", [channel, orgA]);
  const errors: string[] = [];
  const ingestion = new WhatsAppIngestion(pool, (code) => errors.push(code));
  t.after(() => ingestion.stop());
  const settle = async () => {
    for (let i = 0; i < 80; i++) {
      await ingestion.drain();
      const pending = await pool.query<{ count: string }>("SELECT count(*) FROM whatsapp_message_events WHERE organization_id=$1 AND status <> 'processed'", [orgA]);
      if (pending.rows[0]?.count === '0') return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error('La cola no terminó de procesarse');
  };
  await ingestion.messages(channel, [{ key: { id: 'beto-1', remoteJid: '5491155550002@s.whatsapp.net', fromMe: false }, message: { conversation: 'Hola' }, messageTimestamp: Math.floor(Date.now() / 1000), pushName: 'Beto WA' }]);
  await settle();
  const beto = (await call(a, 'GET', '/api/contacts?search=Beto')).json();
  assert.equal(beto.total, 1, 'no se duplica el contacto importado');
  assert.equal(beto.contacts[0].display_name, 'Beto repetido', 'se conserva el nombre importado');
  assert.ok(beto.contacts[0].last_message_at);
  const inbox = (await call(a, 'GET', '/api/conversations')).json().conversations;
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].contact_phone, '+5491155550002');
  assert.deepEqual(inbox[0].tags.map((tag: { name: string }) => tag.name).sort(), ['Lista navidad', 'Mayorista']);
  const mayorista = tagsA.find((tag) => tag.name === 'Mayorista') as unknown as { id: string };
  assert.equal((await call(a, 'GET', `/api/conversations?tag=${mayorista.id}`)).json().conversations.length, 1);
  assert.equal((await call(a, 'GET', `/api/conversations?tag=${vipId}`)).json().conversations.length, 0);
  assert.equal((await call(a, 'DELETE', `/api/contacts/${beto.contacts[0].id}`)).statusCode, 409, 'no se borra un contacto con chats');

  // Chat nuevo de un número desconocido: guarda el número y usa el nombre de perfil
  await ingestion.messages(channel, [{ key: { id: 'nuevo-1', remoteJid: '5491155550003@s.whatsapp.net', fromMe: true }, message: { conversation: 'Hola, te escribo' }, messageTimestamp: Math.floor(Date.now() / 1000) }]);
  await settle();
  let nuevoContacto = (await call(a, 'GET', '/api/contacts?search=5491155550003')).json().contacts[0];
  assert.equal(nuevoContacto.display_name, '+5491155550003');
  await ingestion.messages(channel, [{ key: { id: 'nuevo-2', remoteJid: '5491155550003@s.whatsapp.net', fromMe: false }, message: { conversation: 'Hola!' }, messageTimestamp: Math.floor(Date.now() / 1000), pushName: 'Carla' }]);
  await settle();
  nuevoContacto = (await call(a, 'GET', `/api/contacts/${nuevoContacto.id}`)).json().contact;
  assert.equal(nuevoContacto.display_name, 'Carla');

  assert.deepEqual(errors, []);

  // La empresa B no ve nada de esto
  assert.equal((await call(b, 'GET', '/api/conversations')).json().conversations.length, 0);
  assert.equal((await call(b, 'GET', '/api/contacts')).json().total, 1);
  assert.equal((await app.inject({ method: 'GET', url: '/api/contacts' })).statusCode, 401);
  const masterToken = randomBytes(32).toString('hex');
  await pool.query("INSERT INTO users (id,email,display_name,role) VALUES ($1,$2,'Máster','platform_admin')", [master, `${master}@example.test`]);
  await pool.query("INSERT INTO auth_sessions (token_hash,user_id,expires_at) VALUES ($1,$2,now()+interval '1 hour')", [createHash('sha256').update(masterToken).digest('hex'), master]);
  assert.equal((await app.inject({ method: 'GET', url: '/api/contacts', headers: { authorization: `Bearer ${masterToken}` } })).statusCode, 403);
});

test('los permisos de despliegue permiten crear una empresa con sus etapas', async (t) => {
  const pool = new pg.Pool({ connectionTimeoutMillis: 3000 });
  const db = await pool.connect();
  const role = `crm_contacts_test_${randomUUID().replaceAll('-', '')}`;
  t.after(async () => {
    await db.query('ROLLBACK');
    db.release();
    await pool.end();
  });
  await db.query('BEGIN');
  await db.query(`CREATE ROLE ${role}`);
  for (const file of ['platform-grants.sql', 'contacts-grants.sql']) {
    const grants = await readFile(new URL(`../../../deploy/${file}`, import.meta.url), 'utf8');
    await db.query(grants.replace(/^BEGIN;\s*|\s*COMMIT;\s*$/g, '').replaceAll(':"runtime_role"', role));
  }
  await db.query(`SET LOCAL ROLE ${role}`);
  const { rows: [company] } = await db.query<{ id: string }>('INSERT INTO organizations(name,slug) VALUES ($1,$2) RETURNING id', ['Prueba de permisos', randomUUID()]);
  const result = await db.query('SELECT name FROM pipeline_stages WHERE organization_id=$1 ORDER BY position', [company!.id]);
  assert.deepEqual(result.rows.map(({ name }) => name), ['Nuevo', 'Contactado', 'Interesado', 'Cliente', 'Perdido']);
});
