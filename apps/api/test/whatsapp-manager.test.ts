import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setImmediate as settle } from 'node:timers/promises';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type makeWASocket from '@whiskeysockets/baileys';
import { DisconnectReason } from '@whiskeysockets/baileys';
import type { Pool } from 'pg';
import { StoredSessionRequired, WhatsAppManager } from '../src/whatsapp/manager.js';
import { createAuthStore } from '../src/whatsapp/store.js';
import { encryptProxy, parseProxyUrl } from '../src/whatsapp/proxy.js';

const channel = '33333333-3333-4333-8333-333333333333';
process.env.WHATSAPP_SESSION_KEY ??= 'ab'.repeat(32);

function setup(t: TestContext, { linked = false, proxy = true, tested = true, unavailable = false } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const queries: { sql: string; params: unknown[] }[] = [];
  const events: EventEmitter[] = [];
  const errors: string[] = [];
  const encrypted = proxy ? encryptProxy(parseProxyUrl('socks5://usuario:clave@gw.dataimpulse.com:10001')!, channel) : null;
  const checks: string[] = [];
  let ip = '203.0.113.10';
  let savedCredentials: unknown;
  const query = async (sql: string, params: unknown[] = []) => {
    queries.push({ sql, params });
    if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
    if (sql.includes('SELECT proxy_encrypted')) return { rows: [{ proxy_encrypted: encrypted, proxy_exit_ip: '203.0.113.10', proxy_checked_at: tested ? new Date() : null }] };
    if (sql.includes('SELECT encrypted_value')) return { rows: savedCredentials ? [{ encrypted_value: savedCredentials }] : [] };
    if (sql.includes('INSERT INTO whatsapp_auth_state') && params[1] === 'credentials') savedCredentials = params[3];
    return { rows: [], rowCount: 1 };
  };
  const client = { query, on() {}, release() {} };
  const pool = { connect: async () => client, query } as unknown as Pool;
  const makeSocket = ((config: Parameters<typeof makeWASocket>[0]) => {
    assert.ok(config.agent, 'WebSocket por proxy');
    assert.equal(config.fetchAgent, config.agent, 'Subida de medios por proxy');
    assert.ok((config.options as { dispatcher?: unknown })?.dispatcher, 'Lecturas por proxy');
    const ev = new EventEmitter();
    events.push(ev);
    if (linked) config.auth.creds.me = { id: '5491100000000@s.whatsapp.net' };
    return { ev, user: { id: '5491100000000@s.whatsapp.net' }, end: async () => {} };
  }) as unknown as typeof makeWASocket;
  const manager = new WhatsAppManager(pool, undefined, (code) => errors.push(code), {
    makeSocket, resolveVersion: async (dispatcher) => { assert.ok(dispatcher, 'Versión de WhatsApp por proxy'); return undefined; },
    checkLocation: async () => {
      checks.push(ip);
      if (unavailable) throw new Error('Proxy caído');
      return { exitIp: ip, countryCode: 'AR' };
    },
  });
  t.after(() => manager.close());
  async function saveLinkedSession() {
    const auth = await createAuthStore(pool, channel);
    auth.state.creds.me = { id: '5491100000000@s.whatsapp.net' };
    await auth.saveCreds();
  }
  return { manager, queries, events, checks, errors, saveLinkedSession, setIp(value: string) { ip = value; } };
}

test('el QR vence a los tres minutos aunque se haya renovado y permite otro intento', async (t) => {
  const { manager, events, queries } = setup(t);
  await manager.start(channel);
  assert.equal(manager.get(channel).state, 'starting');
  t.mock.timers.tick(150_000);
  events[0]!.emit('connection.update', { qr: 'qr-nuevo' });
  t.mock.timers.tick(29_999);
  assert.equal(manager.get(channel).qr, 'qr-nuevo');
  t.mock.timers.tick(1);
  await settle();
  assert.equal(manager.get(channel).state, 'qr_expired');
  assert.equal(manager.get(channel).qr, null);
  assert.ok(queries.some(({ params }) => params[1] === 'qr_expired'));
  await manager.start(channel);
  assert.equal(manager.get(channel).state, 'starting');
});

test('un corte de red reintenta con el proxy de la línea y persiste los motivos', async (t) => {
  const { manager, events, checks, queries } = setup(t, { linked: true, proxy: true });
  await manager.start(channel);
  const close = { connection: 'close', lastDisconnect: { error: { output: { statusCode: DisconnectReason.connectionLost } } } };
  events[0]!.emit('connection.update', close);
  await settle();
  assert.equal(manager.get(channel).nextRetryAt, Date.now() + 5000);
  t.mock.timers.tick(5000);
  await settle();
  assert.equal(manager.get(channel).reconnects, 1);
  assert.equal(checks.length, 2);
  events[1]!.emit('connection.update', close);
  await settle();
  assert.equal(manager.get(channel).nextRetryAt, Date.now() + 30_000);
  assert.equal(queries.filter(({ params }) => params[2] === DisconnectReason.connectionLost).length, 2);
});

test('revocación de WhatsApp pide QR y cancela los reintentos', async (t) => {
  const { manager, events, queries } = setup(t, { linked: true });
  await manager.start(channel);
  events[0]!.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: DisconnectReason.loggedOut } } } });
  await settle();
  assert.equal(manager.get(channel).state, 'needs_new_qr');
  assert.equal(manager.get(channel).nextRetryAt, null);
  assert.ok(queries.some(({ sql }) => sql.includes('needs_new_qr=true')));
  assert.ok(queries.some(({ params }) => params[1] === 'session_revoked' && params[2] === 401));
  assert.ok(queries.some(({ sql }) => sql.startsWith('DELETE FROM whatsapp_auth_state')));
});

test('el error 500 conserva las credenciales y permite un reintento sin QR', async (t) => {
  const { manager, events, queries, saveLinkedSession } = setup(t);
  await saveLinkedSession();
  await manager.start(channel, true);
  const close = { connection: 'close', lastDisconnect: { error: { output: { statusCode: 500 } } } };
  events[0]!.emit('connection.update', close);
  await settle();
  assert.equal(manager.get(channel).state, 'disconnected');
  assert.equal(manager.get(channel).nextRetryAt, Date.now() + 5000);
  t.mock.timers.tick(5000);
  await settle();
  assert.equal(events.length, 2);
  events[1]!.emit('connection.update', close);
  await settle();
  assert.equal(manager.get(channel).nextRetryAt, null);
  assert.ok(queries.some(({ params }) => params[1] === 'disconnect_500'));
  assert.ok(!queries.some(({ sql }) => sql.startsWith('DELETE FROM whatsapp_auth_state')));
});

test('reconectar sin credenciales no abre un socket ni genera QR', async (t) => {
  const { manager, events } = setup(t);
  await assert.rejects(manager.start(channel, true), StoredSessionRequired);
  assert.equal(events.length, 0);
  assert.equal(manager.get(channel).state, 'needs_new_qr');
});

test('si WhatsApp pide un QR durante la reconexión se pasa a la vinculación manual', async (t) => {
  const { manager, events, saveLinkedSession } = setup(t);
  await saveLinkedSession();
  await manager.start(channel, true);
  events[0]!.emit('connection.update', { qr: 'nuevo-qr' });
  await settle();
  assert.equal(manager.get(channel).state, 'needs_new_qr');
  assert.equal(manager.get(channel).qr, null);
  assert.equal(manager.get(channel).nextRetryAt, null);
});

test('un cambio de IP queda registrado sin interrumpir un socket conectado', async (t) => {
  const { manager, events, queries, errors, setIp } = setup(t, { linked: true, proxy: true });
  await manager.start(channel);
  events[0]!.emit('connection.update', { connection: 'open' });
  await settle();
  setIp('203.0.113.20');
  t.mock.timers.tick(300_000);
  await settle();
  assert.equal(manager.get(channel).state, 'connected');
  assert.equal(manager.get(channel).exitIp, '203.0.113.20');
  assert.deepEqual(errors, ['whatsapp_proxy_ip_changed']);
  assert.ok(queries.some(({ sql, params }) => sql.includes('proxy_ip_changed_at') && params[1] === '203.0.113.20'));
});

test('un proxy ausente o nunca probado no puede armar el socket ni generar QR', async (t) => {
  for (const options of [{ proxy: false }, { tested: false }]) {
    await t.test(options.proxy === false ? 'sin proxy' : 'proxy sin prueba', async (subtest) => {
      const { manager, events, checks } = setup(subtest, options);
      await assert.rejects(manager.start(channel), /proxy SOCKS5 probado/);
      assert.equal(events.length, 0);
      assert.equal(checks.length, 0);
      assert.equal(manager.get(channel).qr, null);
      assert.equal(manager.get(channel).lastError, 'proxy_required');
    });
  }
});

test('si el proxy probado deja de responder, WhatsApp no intenta una conexión directa', async (t) => {
  const { manager, events, checks } = setup(t, { unavailable: true });
  await assert.rejects(manager.start(channel), /Proxy caído/);
  assert.equal(checks.length, 1);
  assert.equal(events.length, 0);
  assert.equal(manager.get(channel).qr, null);
  assert.equal(manager.get(channel).lastError, 'proxy_unavailable');
});

test('un sticky anterior probado por IP completa el país en la nueva verificación', async (t) => {
  const { manager, queries } = setup(t);
  await manager.start(channel);
  assert.equal(manager.get(channel).countryCode, 'AR');
  assert.ok(queries.some(({ sql, params }) => sql.includes('proxy_country_code') && params[3] === 'AR'));
});

test('un pedido de reinicio de Baileys persiste la desconexión antes de abrir otro socket', async (t) => {
  const { manager, events, queries } = setup(t, { linked: true });
  await manager.start(channel);
  events[0]!.emit('connection.update', { connection: 'open' });
  // The close can arrive while claimAccount is still saving the open.
  events[0]!.emit('connection.update', {
    connection: 'close', lastDisconnect: { error: { output: { statusCode: DisconnectReason.restartRequired } } },
  });
  await settle();
  const connected = queries.findIndex(({ sql }) => sql.includes("SET phone_number=$2") && sql.includes("connection_status='connected'"));
  const disconnected = queries.findIndex(({ sql }) => sql.includes("SET connection_status='disconnected'"));
  const nextProxy = queries.findLastIndex(({ sql }) => sql.includes('SELECT proxy_encrypted'));
  assert.ok(connected >= 0 && connected < disconnected && disconnected < nextProxy);
  assert.equal(events.length, 2);
  assert.equal(manager.get(channel).state, 'starting');
});

test('al apagar se persiste que el socket dejó de estar conectado', async (t) => {
  const { manager, events, queries } = setup(t, { linked: true });
  await manager.start(channel);
  events[0]!.emit('connection.update', { connection: 'open' });
  await settle();
  await manager.close();
  assert.equal(manager.get(channel).state, 'disconnected');
  assert.ok(queries.some(({ sql, params }) => sql.includes("SET connection_status='disconnected'") && params[0] === channel));
});
