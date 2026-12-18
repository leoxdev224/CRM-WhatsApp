import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { buildApp } from '../src/app.js';
import { createAuthStore } from '../src/whatsapp/store.js';

test('la bandeja filtra y pagina sin exponer conversaciones de otra organización', async (t) => {
  const pool = new pg.Pool({ connectionTimeoutMillis: 3000 });
  const app = buildApp(pool);
  const org = randomUUID(), other = randomUUID(), user = randomUUID(), channel = randomUUID(), contact = randomUUID(), conversation = randomUUID();
  const token = randomBytes(32).toString('hex');
  t.after(async () => {
    await pool.query('DELETE FROM messages WHERE organization_id = ANY($1::uuid[])', [[org, other]]);
    await pool.query('DELETE FROM conversations WHERE organization_id = ANY($1::uuid[])', [[org, other]]);
    await pool.query('DELETE FROM contacts WHERE organization_id = ANY($1::uuid[])', [[org, other]]);
    await pool.query('DELETE FROM channel_accounts WHERE organization_id = ANY($1::uuid[])', [[org, other]]);
    await pool.query('DELETE FROM users WHERE organization_id = ANY($1::uuid[])', [[org, other]]);
    await pool.query('DELETE FROM organizations WHERE id = ANY($1::uuid[])', [[org, other]]);
    await app.close();
  });
  await pool.query('INSERT INTO organizations (id,name,slug) VALUES ($1,$1::uuid::text,$1::uuid::text),($2,$2::uuid::text,$2::uuid::text)', [org, other]);
  await pool.query("INSERT INTO users (id,organization_id,email,display_name,role) VALUES ($1,$2,$3,'Operadora','operator')", [user, org, `${user}@example.test`]);
  await pool.query("INSERT INTO auth_sessions (token_hash,user_id,expires_at,mfa_verified) VALUES ($1,$2,now()+interval '1 hour',false)", [createHash('sha256').update(token).digest('hex'), user]);
  await pool.query("INSERT INTO channel_accounts (id,organization_id,display_name,phone_number,connection_type,connection_status) VALUES ($1,$2,'Línea A','+5491100012345','whatsapp_web','disconnected')", [channel, org]);
  await pool.query("INSERT INTO contacts (id,organization_id,display_name) VALUES ($1,$2,'Cliente prueba')", [contact, org]);
  await pool.query("INSERT INTO conversations (id,organization_id,channel_account_id,contact_id,external_id,assigned_user_id,last_message_at) VALUES ($1,$2,$3,$4,'5491100012346@s.whatsapp.net',$5,now())", [conversation, org, channel, contact, user]);
  await pool.query("INSERT INTO conversations (organization_id,channel_account_id,kind,external_id,last_message_at) VALUES ($1,$2,'group','grupo@g.us',now()-interval '1 minute')", [org, channel]);
  const foreignChannel = randomUUID();
  await pool.query("INSERT INTO channel_accounts (id,organization_id,display_name,phone_number) VALUES ($1,$2,'Otra organización','+5491100099999')", [foreignChannel, other]);
  await pool.query("INSERT INTO conversations (organization_id,channel_account_id,kind,external_id,last_message_at) VALUES ($1,$2,'group','privado@g.us',now())", [other, foreignChannel]);
  await pool.query("INSERT INTO messages (organization_id,channel_account_id,conversation_id,provider_message_id,direction,body,occurred_at) VALUES ($1,$2,$3,'test-1','incoming','Último mensaje',now())", [org, channel, conversation]);
  const headers = { authorization: `Bearer ${token}` };
  const response = await app.inject({ method: 'GET', url: `/api/conversations?search=cliente&channel=${channel}&status=open&operator=${user}&limit=1`, headers });
  assert.equal(response.statusCode, 200);
  const result = response.json();
  assert.equal(result.conversations.length, 1);
  assert.equal(result.conversations[0].contact_name, 'Cliente prueba');
  assert.equal(result.conversations[0].contact_phone, '+5491100012346');
  assert.equal(result.conversations[0].last_message, 'Último mensaje');
  assert.equal(result.conversations[0].channel_name, 'Línea A');
  assert.equal(result.conversations[0].channel_disconnected, true);
  assert.equal(result.hasMore, false);
  const firstPage = (await app.inject({ method: 'GET', url: '/api/conversations?limit=1', headers })).json();
  assert.equal(firstPage.hasMore, true);
  assert.equal(firstPage.conversations[0].id, conversation);
  const secondPage = (await app.inject({ method: 'GET', url: '/api/conversations?limit=1&offset=1', headers })).json();
  assert.equal(secondPage.conversations[0].kind, 'group');
  assert.equal(secondPage.hasMore, false);
  assert.equal((await app.inject({ method: 'GET', url: `/api/conversations?channel=${foreignChannel}`, headers })).json().conversations.length, 0);
  assert.equal((await app.inject({ method: 'GET', url: '/api/conversations?operator=unassigned', headers })).json().conversations.length, 1);
  assert.equal((await app.inject({ method: 'GET', url: '/api/conversations?status=resolved', headers })).json().conversations.length, 0);
  assert.equal((await app.inject({ method: 'GET', url: '/api/conversations?limit=0', headers })).statusCode, 400);
  const options = await app.inject({ method: 'GET', url: '/api/inbox/options', headers });
  assert.equal(options.statusCode, 200);
  assert.equal(options.json().channels.length, 1);
  assert.equal(options.json().channels[0].id, channel);
  assert.equal(options.json().operators[0].id, user);

  const firstInbound = '2026-02-04T02:59:59Z'; // 3 de febrero, 23:59:59, hora argentina.
  await pool.query('UPDATE messages SET occurred_at=$1 WHERE conversation_id=$2', [firstInbound, conversation]);
  const patch = (leadStage: string) => app.inject({ method: 'PATCH', url: `/api/conversations/${conversation}`, headers, payload: { leadStage } });
  assert.equal((await patch('invalid')).statusCode, 400);
  assert.equal((await patch('converted')).json().lead_stage, 'converted');
  assert.equal((await patch('lost')).json().lead_stage, 'lost');
  await pool.query('UPDATE conversation_activity SET created_at=$2 WHERE conversation_id=$1', [conversation, firstInbound]);
  const list = (await app.inject({ method: 'GET', url: '/api/conversations?stage=lost', headers })).json();
  assert.deepEqual(list.conversations.map((item: { id: string }) => item.id), [conversation]);
  const report = (day: string) => app.inject({ method: 'GET', url: `/api/leads/daily?day=${day}`, headers });
  assert.deepEqual((await report('2026-02-03')).json(), { incoming: 1, converted: 0, lost: 1 });
  assert.deepEqual((await report('2026-02-04')).json(), { incoming: 0, converted: 0, lost: 0 });
  assert.equal((await report('2026-02-30')).statusCode, 400);

  const peer = randomUUID(), outbound = randomUUID(), mirrored = randomUUID();
  await pool.query(`INSERT INTO channel_accounts (id,organization_id,display_name,connection_type,phone_number,provider_account_id)
    VALUES ($1,$2,'Otra línea','whatsapp_web','+5491100012347','5491100012347@s.whatsapp.net')`, [peer, org]);
  await pool.query(`INSERT INTO conversations (id,organization_id,channel_account_id,contact_id,external_id)
    VALUES ($1,$3,$4,$6,'5491100012347@s.whatsapp.net'),($2,$3,$5,$6,'1234567890@lid')`,
  [outbound, mirrored, org, channel, peer, contact]);
  await pool.query(`INSERT INTO messages (organization_id,channel_account_id,conversation_id,provider_message_id,direction,body,occurred_at)
    VALUES ($1,$2,$4,'test-internal','outgoing','Prueba interna',$6),($1,$3,$5,'test-internal','incoming','Prueba interna',$6)`,
  [org, channel, peer, outbound, mirrored, firstInbound]);
  const threads = async (scope: string) => {
    const result = await app.inject({ method: 'GET', url: `/api/conversations?scope=${scope}`, headers });
    assert.equal(result.statusCode, 200);
    return result.json().conversations.map((item: { id: string }) => item.id);
  };
  assert.deepEqual(new Set(await threads('internal')), new Set([outbound, mirrored]));
  const customers = await threads('customers');
  assert.ok(customers.includes(conversation));
  assert.ok(!customers.includes(outbound) && !customers.includes(mirrored));
  assert.deepEqual((await report('2026-02-03')).json(), { incoming: 1, converted: 0, lost: 1 });
  await pool.query('UPDATE conversations SET last_message_at=$2 WHERE id=$1', [conversation, firstInbound]);
  const ordered = async (query = 'order=unanswered') => {
    const response = await app.inject({ method: 'GET', url: '/api/conversations?' + query, headers });
    assert.equal(response.statusCode, 200);
    return response.json().conversations as { id: string; needs_reply: boolean }[];
  };
  assert.equal((await ordered('order=recent'))[0]?.id === conversation, false);
  assert.equal((await ordered())[0]?.id, conversation);
  assert.deepEqual((await ordered('unanswered=true')).map(chat => chat.id), [conversation]);
  const arrival = async () => {
    const response = await app.inject({ method: 'GET', url: '/api/inbox/arrivals', headers });
    assert.equal(response.statusCode, 200);
    return response.json().cursor as string | null;
  };
  const before = await arrival();
  assert.ok(before);
  await pool.query("UPDATE messages SET created_at=now()+interval '1 minute' WHERE organization_id=$1 AND provider_message_id='test-internal'", [org]);
  assert.equal(await arrival(), before);
  const attempted = randomUUID();
  await pool.query(`INSERT INTO messages (id,organization_id,channel_account_id,conversation_id,provider_message_id,direction,body,occurred_at,send_state)
    VALUES ($1,$2,$3,$4,'test-unconfirmed','outgoing','Respuesta',now(),'unknown')`, [attempted, org, channel, conversation]);
  assert.equal(await arrival(), before);
  assert.equal((await ordered())[0]?.needs_reply, true);
  await pool.query("UPDATE messages SET send_state='submitted' WHERE id=$1", [attempted]);
  assert.deepEqual(await ordered('unanswered=true'), []);
  const { rows: [reply] } = await pool.query(`INSERT INTO messages (organization_id,channel_account_id,conversation_id,provider_message_id,direction,body,occurred_at,created_at)
    VALUES ($1,$2,$3,'test-reply','incoming','Consulta nueva',now()+interval '1 second',now()+interval '1 second') RETURNING id`, [org, channel, conversation]);
  assert.deepEqual((await ordered('unanswered=true')).map(chat => chat.id), [conversation]);
  assert.ok((await arrival())?.endsWith('/' + reply.id));
  await pool.query("UPDATE messages SET occurred_at=now()-interval '2 seconds',created_at=now()-interval '2 seconds' WHERE id=$1", [reply.id]);
  const hidden = await app.inject({ method: 'POST', url: `/api/conversations/${conversation}/hide`, headers });
  assert.equal(hidden.statusCode, 204);
  assert.ok(!(await ordered()).some(chat => chat.id === conversation));
  const history = await app.inject({ method: 'GET', url: `/api/conversations/${conversation}/messages`, headers });
  assert.equal(history.statusCode, 200);
  assert.ok(history.json().messages.some((message: { id: string }) => message.id === reply.id));
  const photoEndpoint = `/api/conversations/${conversation}/images/${reply.id}`;
  assert.equal((await app.inject({ method: 'GET', url: photoEndpoint })).statusCode, 401);
  assert.equal((await app.inject({ method: 'GET', url: photoEndpoint, headers })).statusCode, 404);
  await pool.query(`INSERT INTO messages (organization_id,channel_account_id,conversation_id,provider_message_id,direction,body,occurred_at,created_at)
    VALUES ($1,$2,$3,'test-after-hide','incoming','Nuevo mensaje',clock_timestamp(),clock_timestamp())`, [org, channel, conversation]);
  assert.ok((await ordered()).some(chat => chat.id === conversation));
  process.env.WHATSAPP_SESSION_KEY ??= 'ab'.repeat(32);
  const auth = await createAuthStore(pool, channel);
  await auth.state.keys.set({ 'lid-mapping': { '987654321_reverse': '5491100012346' } });
  await pool.query("UPDATE conversations SET external_id='987654321@lid' WHERE id=$1", [conversation]);
  const phoneView = await app.inject({ method: 'GET', url: `/api/conversations/${conversation}/messages`, headers });
  assert.equal(phoneView.json().conversation.contact_phone, '+5491100012346');
  assert.equal(phoneView.json().conversation.phone_mapping_value, undefined);
  const dailyContacts = await app.inject({ method: 'GET', url: '/api/leads/daily/contacts?day=2026-02-03', headers });
  assert.equal(dailyContacts.statusCode, 200);
  assert.deepEqual(dailyContacts.json().contacts.map((entry: { contact_phone: string }) => entry.contact_phone), ['+5491100012346']);
  assert.equal(dailyContacts.json().contacts[0].phone_mapping_value, undefined);
});
