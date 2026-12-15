import assert from 'node:assert/strict';
import { test } from 'node:test';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import Fastify from 'fastify';
import type pg from 'pg';
import { registerAuth } from '../src/auth/routes.js';
import type { WhatsAppManager } from '../src/whatsapp/manager.js';
import { checkProxyLocation, closeProxyAgents, createProxyAgents, dataImpulseStickyProxy, decryptProxy, encryptProxy, maskProxy, parseCustomSocks5Proxy, parseProxyUrl, verifiedSocks5Proxy } from '../src/whatsapp/proxy.js';

process.env.WHATSAPP_SESSION_KEY ??= 'ab'.repeat(32);
const channel = '33333333-3333-4333-8333-333333333333';

test('parseProxyUrl acepta socks5/http con credenciales y rechaza formatos inválidos', () => {
  assert.deepEqual(parseProxyUrl('socks5h://user:p%40ss@1.2.3.4:1080'), { protocol: 'socks5h', host: '1.2.3.4', port: 1080, username: 'user', password: 'p@ss' });
  assert.equal(parseProxyUrl('http://proxy.example.com:8080')?.protocol, 'http');
  for (const bad of ['', 'ftp://h:21', 'socks5://h', 'socks5://h:0', 'socks5://h:70000', 'http://h:80/path', 'http://h:80?x=1', 'no es url', 'x'.repeat(600)]) {
    assert.equal(parseProxyUrl(bad), null, bad);
  }
});

test('maskProxy nunca incluye usuario ni contraseña', () => {
  const config = parseProxyUrl('socks5://usuario:secreto@10.0.0.1:1080')!;
  assert.equal(maskProxy(config), 'socks5://10.0.0.1:1080');
  assert.doesNotMatch(maskProxy(config), /usuario|secreto/);
});

test('el proxy cifrado solo se descifra para el mismo canal', () => {
  const config = parseProxyUrl('socks5://usuario:secreto@10.0.0.1:1080')!;
  const encrypted = encryptProxy(config, channel);
  assert.doesNotMatch(encrypted, /secreto|usuario|10\.0\.0\.1/);
  assert.deepEqual(decryptProxy(encrypted, channel), config);
  assert.throws(() => decryptProxy(encrypted, '44444444-4444-4444-8444-444444444444'));
});

const sticky = { proxyUrl: 'socks5://usuario:clave@gw.dataimpulse.com:824', stickyPort: 10_003 };
const custom = { proxyUrl: '155.246.244.75:5542:usuario:cl@ve:con:separadores' };

test('el proxy personalizado admite IP pública, conserva la clave y rechaza destinos internos', () => {
  const config = { protocol: 'socks5', host: '155.246.244.75', port: 5542, username: 'usuario', password: 'cl@ve:con:separadores' };
  assert.deepEqual(parseCustomSocks5Proxy(custom.proxyUrl), config);
  assert.deepEqual(parseCustomSocks5Proxy('socks5://usuario:cl%40ve%3Acon%3Aseparadores@155.246.244.75:5542'), config);
  assert.deepEqual(verifiedSocks5Proxy(parseCustomSocks5Proxy(custom.proxyUrl)!), config);
  for (const host of ['localhost', '127.0.0.1', '10.0.0.1', '169.254.169.254', '100.100.100.200', '155.246.244.751']) {
    assert.equal(parseCustomSocks5Proxy(host + ':5542:usuario:clave'), null, host);
  }
});

function adminApp(t: { after: (fn: () => unknown) => void }, { active = false, linked = false, portInUse = false,
  race = false, unreachable = false, tested = false, sharedIp = false, customProxy = false } = {}) {
  const writes: unknown[][] = [];
  const principal = { id: '11111111-1111-4111-8111-111111111111', organization_id: '22222222-2222-4222-8222-222222222222', role: 'operator', display_name: 'Operador' };
  let attempts = 0;
  let probes = 0;
  const pool = { query: async (sql: string, params: unknown[] = []) => {
    if (sql.includes('FROM auth_sessions')) return { rows: [principal], rowCount: 1 };
    if (sql.includes('AND phone_number IS NULL AND provider_account_id IS NULL') && sql.startsWith('SELECT')) return { rows: [], rowCount: linked ? 0 : 1 };
    if (sql.includes('FROM channel_accounts WHERE id=$1 AND organization_id=$2')) return { rows: [{ id: channel }], rowCount: 1 };
    if (sql.includes('WHERE proxy_sticky_port=$1')) return { rows: [], rowCount: portInUse ? 1 : 0 };
    if (sql.includes('WHERE proxy_exit_ip=$1')) return { rows: [], rowCount: sharedIp ? 1 : 0 };
    if (sql.includes('FROM target) AS ready')) return { rows: [{ available: true, ready: tested, changed: false }], rowCount: 1 };
    if (sql.startsWith('UPDATE channel_accounts SET proxy') || sql.includes('INSERT INTO channel_accounts')) {
      if (race) throw Object.assign(new Error('Duplicado'), { code: '23505', constraint: 'channel_accounts_dataimpulse_sticky_port_unique' });
      writes.push(params);
      return { rows: [{ id: params[3] }], rowCount: 1 };
    }
    return { rows: [], rowCount: 1 };
  } } as unknown as pg.Pool;
  const app = Fastify();
  registerAuth(app, pool, { isActive: () => active, start: async () => { attempts++; } } as unknown as WhatsAppManager, async config => {
    probes++;
    assert.equal(config.protocol, 'socks5');
    assert.equal(config.port, customProxy ? 5542 : sticky.stickyPort);
    if (customProxy) assert.equal(config.username, 'usuario');
    else assert.match(config.username, /sessttl[.]120/);
    if (unreachable) throw new Error('Proxy caído');
    return { exitIp: '203.0.113.7', countryCode: 'AR' };
  });
  t.after(() => app.close());
  const headers = { authorization: `Bearer ${'a'.repeat(64)}` };
  const put = (payload: object) => app.inject({ method: 'PUT', url: `/api/channels/${channel}/proxy`, headers, payload });
  const create = (payload: object) => app.inject({ method: 'POST', url: '/api/channels', headers, payload: { displayName: 'Prueba', ...payload } });
  const connect = () => app.inject({ method: 'POST', url: `/api/channels/${channel}/connect`, headers });
  return { put, create, connect, writes, probes: () => probes, attempts: () => attempts };
}

test('el alta rechaza protocolos, puertos o proxies inválidos antes de abrir un socket', async (t) => {
  const idle = adminApp(t);
  for (const proxyUrl of ['http://usuario:clave@gw.dataimpulse.com:824', 'socks5://usuario:clave@otro.test:824', 'socks5://usuario@gw.dataimpulse.com:824', null]) {
    assert.equal((await idle.put({ ...sticky, proxyUrl })).statusCode, 400);
  }
  assert.equal((await idle.put({ ...sticky, stickyPort: 9999 })).statusCode, 400);
  assert.equal((await idle.connect()).statusCode, 409);
  assert.equal(idle.attempts(), 0);
  assert.equal(idle.probes(), 0);
  assert.equal(idle.writes.length, 0);
});

test('el proxy de una línea vinculada se cambia solo después de desvincularla', async (t) => {
  for (const options of [{ active: true }, { linked: true }]) {
    const line = adminApp(t, options);
    assert.equal((await line.put(sticky)).statusCode, 409);
    assert.equal(line.probes(), 0);
  }
});

test('rechaza un puerto duplicado antes de probarlo o en una carrera al guardar', async (t) => {
  const used = adminApp(t, { portInUse: true });
  assert.equal((await used.create(sticky)).statusCode, 409);
  assert.equal(used.probes(), 0);
  const race = adminApp(t, { race: true });
  assert.equal((await race.put(sticky)).statusCode, 409);
  assert.equal(race.writes.length, 0);
});

test('una prueba correcta devuelve IP y país, avisa IP compartida y habilita conectar', async (t) => {
  const line = adminApp(t, { tested: true, sharedIp: true });
  const result = await line.create(sticky);
  assert.equal(result.statusCode, 201);
  assert.deepEqual(result.json().proxy, {
    label: 'socks5://gw.dataimpulse.com:10003', exitIp: '203.0.113.7', countryCode: 'AR', sharedIp: true,
  });
  assert.notEqual(line.writes[0]![4], sticky.proxyUrl);
  assert.equal((await line.connect()).statusCode, 202);
  assert.equal(line.attempts(), 1);
});

test('un proxy que no responde no crea ni habilita una línea', async (t) => {
  const line = adminApp(t, { unreachable: true });
  assert.equal((await line.create(sticky)).statusCode, 422);
  assert.equal(line.writes.length, 0);
  assert.equal((await line.connect()).statusCode, 409);
  assert.equal(line.attempts(), 0);
});

test('el alta personalizada prueba antes de guardar y no usa el puerto sticky', async (t) => {
  const line = adminApp(t, { customProxy: true, portInUse: true });
  const created = await line.create(custom);
  assert.equal(created.statusCode, 201);
  assert.equal(created.json().proxy.label, 'socks5://155.246.244.75:5542');
  const [id, encrypted] = line.writes[0]!.slice(3, 5) as [string, string];
  assert.deepEqual(decryptProxy(encrypted, id), parseCustomSocks5Proxy(custom.proxyUrl));
  const unreachable = adminApp(t, { customProxy: true, unreachable: true });
  assert.equal((await unreachable.create(custom)).statusCode, 422);
  assert.equal((await unreachable.connect()).statusCode, 409);
  assert.equal(unreachable.writes.length, 0);
});

test('la IP y el país se identifican a través del dispatcher del proxy', async (t) => {
  const seen: string[] = [];
  const server = http.createServer((request, response) => {
    seen.push(request.url ?? '');
    response.end('ip=203.0.113.7\nloc=AR\ncolo=EZE\n');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const agents = createProxyAgents(parseProxyUrl(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)!);
  t.after(() => closeProxyAgents(agents));
  const target = 'http://destino.invalid/cdn-cgi/trace';
  assert.deepEqual(await checkProxyLocation(agents, 2000, target), { exitIp: '203.0.113.7', countryCode: 'AR' });
  assert.deepEqual(seen, [target]);
  const dead = createProxyAgents(parseProxyUrl('http://127.0.0.1:1')!);
  t.after(() => closeProxyAgents(dead));
  await assert.rejects(checkProxyLocation(dead, 2000, target));
});

test('DataImpulse valida el puerto sticky y normaliza la sesión a 120 minutos', () => {
  const config = parseProxyUrl('socks5://usuario__cr.ar;sessttl.30;sessid.temporal:clave@gw.dataimpulse.com:824')!;
  assert.equal(dataImpulseStickyProxy(config), null);
  assert.deepEqual(dataImpulseStickyProxy(config, 10_001), {
    ...config, port: 10_001, username: 'usuario__cr.ar;sessttl.120',
  });
  assert.equal(dataImpulseStickyProxy(config, 9_999), null);
  assert.equal(dataImpulseStickyProxy(config, 10_001.5), null);
  assert.equal(dataImpulseStickyProxy({ ...config, host: 'otro.example.test' }, 10_001), null);
  assert.equal(dataImpulseStickyProxy({ ...config, username: '' }, 10_001), null);
});
