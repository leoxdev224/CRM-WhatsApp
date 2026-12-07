import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { proxyIpChangeAssignments } from '../src/whatsapp/proxy.js';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { buildApp } from '../src/app.js';

test('la migración conserva credenciales y requisito de MFA de cuentas anteriores', async () => {
  const pool = new pg.Pool({ connectionTimeoutMillis: 3000 });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`CREATE TEMP TABLE users (
      role TEXT NOT NULL CHECK (role IN ('admin', 'operator')), organization_id UUID NOT NULL,
      password_hash TEXT, mfa_secret_encrypted TEXT, mfa_last_counter BIGINT
    )`);
    await client.query(`INSERT INTO users VALUES
      ('admin', gen_random_uuid(), 'hash anterior', 'secreto cifrado anterior', 15),
      ('operator', gen_random_uuid(), 'hash operador', NULL, NULL)`);
    await client.query(await readFile(new URL('../db/migrations/012_platform_roles.sql', import.meta.url), 'utf8'));
    const { rows } = await client.query('SELECT role,password_hash,mfa_secret_encrypted,mfa_last_counter,mfa_required FROM users ORDER BY password_hash');
    assert.deepEqual(rows, [
      { role: 'operator', password_hash: 'hash anterior', mfa_secret_encrypted: 'secreto cifrado anterior', mfa_last_counter: '15', mfa_required: true },
      { role: 'operator', password_hash: 'hash operador', mfa_secret_encrypted: null, mfa_last_counter: null, mfa_required: false },
    ]);
  } finally {
    await client.query('ROLLBACK');
    client.release();
    await pool.end();
  }
});

test('ready comprueba una conexión real con PostgreSQL y cierra el pool al apagar', async (t) => {
  const pool = new pg.Pool({ connectionTimeoutMillis: 3000, query_timeout: 3000 });
  const app = buildApp(pool);
  t.after(async () => { await app.close(); });

  const response = await app.inject({ method: 'GET', url: '/api/ready' });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), { status: 'ok', database: 'connected' });

  const organization = await pool.query<{ name: string; slug: string }>(`
    SELECT organizations.name, organizations.slug
    FROM conversations
    JOIN organizations ON organizations.id = conversations.organization_id
    WHERE conversations.id = '77777777-7777-4777-8777-777777777771'
  `);
  assert.deepEqual(organization.rows, [{ name: 'CityWin', slug: 'citywin' }]);

  await pool.query(
    "INSERT INTO organizations (id, name, slug) VALUES " +
    "('cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'Otra empresa', 'otra-empresa') " +
    "ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, slug = EXCLUDED.slug",
  );
  await pool.query(
    "INSERT INTO users (id, organization_id, email, display_name) VALUES " +
    "('dddddddd-dddd-4ddd-8ddd-dddddddddddd', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', " +
      "'operador-externo@example.test', 'Operador externo') " +
      "ON CONFLICT (id) DO UPDATE SET organization_id = EXCLUDED.organization_id",
  );
  await pool.query(
      "INSERT INTO contacts (id, organization_id, phone_number, display_name) VALUES " +
      "('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', " +
      "'+5491100001001', 'Contacto externo') ON CONFLICT (id) DO UPDATE SET " +
      "organization_id = EXCLUDED.organization_id, phone_number = EXCLUDED.phone_number",
  );
  const duplicatePhoneAcrossOrganizations = await pool.query<{ count: string }>(
    "SELECT count(*) FROM contacts WHERE phone_number = '+5491100001001'",
  );
  assert.deepEqual(duplicatePhoneAcrossOrganizations.rows, [{ count: '2' }]);

  await assert.rejects(
    pool.query(
      "UPDATE conversations SET assigned_user_id = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' " +
      "WHERE id = '77777777-7777-4777-8777-777777777771'",
    ),
    /foreign key constraint/,
  );

  await assert.rejects(
    pool.query(
      "INSERT INTO contact_identities (organization_id, contact_id, channel_account_id, external_id) VALUES " +
      "('cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', " +
      "'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '5491100001999@c.us')",
    ),
    /foreign key constraint/,
  );

  const seededConversation = await pool.query<{
    account: string;
    contact: string;
    provider_message_id: string;
  }>(`
    SELECT channel_accounts.phone_number AS account, contacts.phone_number AS contact, messages.provider_message_id
    FROM messages
    JOIN conversations ON conversations.id = messages.conversation_id
    JOIN channel_accounts ON channel_accounts.id = conversations.channel_account_id
    JOIN contacts ON contacts.id = conversations.contact_id
    WHERE messages.provider_message_id = 'wamid.seed.norte.2'
  `);
  assert.deepEqual(seededConversation.rows, [{
    account: '+5491100000001',
    contact: '+5491100001001',
    provider_message_id: 'wamid.seed.norte.2',
  }]);

  await assert.rejects(
    pool.query(`
      INSERT INTO messages (organization_id, conversation_id, channel_account_id, provider_message_id, direction, occurred_at)
      VALUES (
        'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        '77777777-7777-4777-8777-777777777771',
        'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        'wamid.test.cross-organization',
        'incoming',
        now()
      )
    `),
    /foreign key constraint/,
  );

  await assert.rejects(
    pool.query(`
      INSERT INTO messages (organization_id, conversation_id, channel_account_id, provider_message_id, direction, occurred_at)
      VALUES (
        '99999999-9999-4999-8999-999999999999',
        '77777777-7777-4777-8777-777777777771',
        'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        'wamid.test.cross-account',
        'incoming',
        now()
      )
    `),
    /foreign key constraint/,
  );

  await pool.query("DELETE FROM contacts WHERE id = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'");
  await pool.query("DELETE FROM users WHERE id = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'");
  await pool.query("DELETE FROM organizations WHERE id = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'");

  await app.close();
  await assert.rejects(pool.query('SELECT 1'), /after calling end/);
});

test('PostgreSQL reserva los puertos sticky y guarda los datos del cambio de IP', async () => {
  const pool = new pg.Pool({ connectionTimeoutMillis: 3000 });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const a = randomUUID(), b = randomUUID();
    await client.query('INSERT INTO organizations (id,name,slug) SELECT id,id::text,id::text FROM unnest($1::uuid[]) id', [[a,b]]);
    const insert = "INSERT INTO channel_accounts (organization_id,display_name,connection_type,proxy_encrypted,proxy_label) VALUES ($1,'Prueba','whatsapp_web','cifrado',$2) RETURNING id,proxy_sticky_port";
    const { rows: [line] } = await client.query(insert, [a, 'socks5://gw.dataimpulse.com:10001']);
    assert.equal(line.proxy_sticky_port, 10001);
    await client.query('SAVEPOINT duplicate_port');
    await assert.rejects(client.query(insert, [b, 'http://gw.dataimpulse.com:10001']),
      { code: '23505', constraint: 'channel_accounts_dataimpulse_sticky_port_unique' });
    await client.query('ROLLBACK TO SAVEPOINT duplicate_port');
    assert.equal((await client.query(insert, [b, 'socks5://gw.dataimpulse.com:10002'])).rowCount, 1);
    for (const ip of ['203.0.113.10', '203.0.113.20', '203.0.113.20']) {
      await client.query(`UPDATE channel_accounts SET ${proxyIpChangeAssignments} WHERE id=$1`, [line.id, ip]);
    }
    const { rows: [change] } = await client.query('SELECT proxy_previous_ip,proxy_changed_ip,proxy_ip_changed_at FROM channel_accounts WHERE id=$1', [line.id]);
    assert.equal(change.proxy_previous_ip, '203.0.113.10');
    assert.equal(change.proxy_changed_ip, '203.0.113.20');
    assert.ok(change.proxy_ip_changed_at instanceof Date);
  } finally {
    await client.query('ROLLBACK');
    client.release();
    await pool.end();
  }
});

test('la migración quita la asignación de Citycrm y conserva otros responsables', async () => {
  const pool = new pg.Pool({ connectionTimeoutMillis: 3000 });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('CREATE TEMP TABLE conversations (label text, assigned_user_id uuid)');
    await client.query(`INSERT INTO conversations VALUES
      ('primera de Citycrm','afa40b9e-adbb-4a29-aca4-a18dc4d0d66d'),
      ('segunda de Citycrm','afa40b9e-adbb-4a29-aca4-a18dc4d0d66d'),
      ('de otro operador','cccccccc-cccc-4ccc-8ccc-cccccccccccc')`);
    await client.query(await readFile(new URL('../db/migrations/020_clear_citycrm_chat_assignments.sql', import.meta.url), 'utf8'));
    const { rows } = await client.query('SELECT label,assigned_user_id FROM conversations ORDER BY label');
    assert.deepEqual(rows, [
      { label: 'de otro operador', assigned_user_id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' },
      { label: 'primera de Citycrm', assigned_user_id: null },
      { label: 'segunda de Citycrm', assigned_user_id: null },
    ]);
  } finally {
    await client.query('ROLLBACK');
    client.release();
    await pool.end();
  }
});
