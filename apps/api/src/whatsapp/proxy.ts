import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { Agent } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { SocksProxyAgent } from 'socks-proxy-agent';
import { ProxyAgent, Socks5ProxyAgent } from 'undici';
import type { Dispatcher } from 'undici';

/** Proxy de salida de un canal. Nunca se devuelve completo por la API ni se registra en logs. */
export type ProxyConfig = { protocol: 'socks5' | 'socks5h' | 'http' | 'https'; host: string; port: number; username: string; password: string };

/** Agentes para cada camino de red de Baileys: WebSocket, subida de media y fetch (media, app-state, historial). */
export type ProxyAgents = { agent: Agent; fetchAgent: Agent; dispatcher: Dispatcher };

const PROTOCOLS = new Set(['socks5:', 'socks5h:', 'http:', 'https:']);

/** Valida una URL tipo socks5h://usuario:clave@host:puerto. Devuelve null si no es válida. */
export function parseProxyUrl(value: string): ProxyConfig | null {
  if (typeof value !== 'string' || value.length > 500) return null;
  let url: URL;
  try { url = new URL(value.trim()); } catch { return null; }
  if (!PROTOCOLS.has(url.protocol) || !url.hostname || !url.port) return null;
  if ((url.pathname !== '' && url.pathname !== '/') || url.search || url.hash) return null;
  const port = Number(url.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  try {
    return {
      protocol: url.protocol.slice(0, -1) as ProxyConfig['protocol'],
      host: url.hostname, port,
      username: decodeURIComponent(url.username), password: decodeURIComponent(url.password),
    };
  } catch { return null; }
}

/** Los puertos persistentes de la pasarela DataImpulse usan su propio TTL. */
export function dataImpulseStickyProxy(config: ProxyConfig, port = config.port): ProxyConfig | null {
  if (!['socks5', 'socks5h'].includes(config.protocol) || !config.password ||
      config.host !== 'gw.dataimpulse.com' || !Number.isInteger(port) || port < 10_000 || port > 20_000) return null;
  const [login, ...suffix] = config.username.split('__');
  if (!login) return null;
  const options = suffix.join('__').split(';').filter((option) => option && !/^(?:sessid|sessttl)[.]/i.test(option));
  return { ...config, port, username: login + '__' + [...options, 'sessttl.120'].join(';') };
}

const nonPublicProxyIps = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) nonPublicProxyIps.addSubnet(network, prefix);

function customSocks5Proxy(config: ProxyConfig): ProxyConfig | null {
  return (config.protocol === 'socks5' || config.protocol === 'socks5h') &&
    isIP(config.host) === 4 && !nonPublicProxyIps.check(config.host) && config.port > 0 &&
    config.username && config.password ? config : null;
}

export function parseCustomSocks5Proxy(value: string): ProxyConfig | null {
  if (value.length > 500 || /[\x00-\x1f\x7f]/.test(value)) return null;
  if (value.trim().startsWith('socks5://') || value.trim().startsWith('socks5h://')) {
    const config = parseProxyUrl(value);
    return config ? customSocks5Proxy(config) : null;
  }
  const parts = /^([^:]+):([0-9]+):([^:]+):(.+)$/.exec(value.trim());
  if (!parts) return null;
  const [, host, portText, username, password] = parts;
  const port = Number(portText);
  if (!host || !username || !password || !Number.isInteger(port) || port > 65535) return null;
  return customSocks5Proxy({ protocol: 'socks5', host, port, username, password });
}

export function verifiedSocks5Proxy(config: ProxyConfig): ProxyConfig | null {
  return config.host === 'gw.dataimpulse.com' ? dataImpulseStickyProxy(config) : customSocks5Proxy(config);
}

/** $2 es la IP verificada. PostgreSQL evalúa todas las asignaciones sobre la fila anterior. */
export const proxyIpChangeAssignments = `
  proxy_previous_ip=CASE WHEN proxy_exit_ip IS NOT NULL AND proxy_exit_ip <> $2 THEN proxy_exit_ip ELSE proxy_previous_ip END,
  proxy_changed_ip=CASE WHEN proxy_exit_ip IS NOT NULL AND proxy_exit_ip <> $2 THEN $2 ELSE proxy_changed_ip END,
  proxy_ip_changed_at=CASE WHEN proxy_exit_ip IS NOT NULL AND proxy_exit_ip <> $2 THEN now() ELSE proxy_ip_changed_at END,
  proxy_exit_ip=$2, proxy_checked_at=now()`;

export function proxyUrl(config: ProxyConfig, withCredentials = true): string {
  const auth = withCredentials && config.username ? `${encodeURIComponent(config.username)}:${encodeURIComponent(config.password)}@` : '';
  return `${config.protocol}://${auth}${config.host}:${config.port}`;
}

/** Versión segura para mostrar: protocolo, host y puerto, sin usuario ni contraseña. */
export const maskProxy = (config: ProxyConfig) => proxyUrl(config, false);

function getKey(): Buffer {
  const key = process.env.WHATSAPP_SESSION_KEY;
  if (!key || !/^[0-9a-f]{64}$/i.test(key)) throw new Error('WHATSAPP_SESSION_KEY debe contener 64 caracteres hexadecimales.');
  return Buffer.from(key, 'hex');
}

const aad = (channelId: string) => Buffer.from(JSON.stringify(['proxy', channelId]));

/** Cifra el proxy con AES-256-GCM, ligado al canal para que no pueda copiarse a otro. */
export function encryptProxy(config: ProxyConfig, channelId: string): string {
  const iv = randomBytes(12); const cipher = createCipheriv('aes-256-gcm', getKey(), iv);
  cipher.setAAD(aad(channelId));
  const data = Buffer.concat([cipher.update(JSON.stringify(config), 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), data].map((part) => part.toString('base64')).join('.');
}

export function decryptProxy(value: string, channelId: string): ProxyConfig {
  const parts = value.split('.');
  if (parts.length !== 3 || parts.some((part) => !part)) throw new Error('Proxy cifrado inválido.');
  const decipher = createDecipheriv('aes-256-gcm', getKey(), Buffer.from(parts[0]!, 'base64'));
  decipher.setAAD(aad(channelId)); decipher.setAuthTag(Buffer.from(parts[1]!, 'base64'));
  const config = JSON.parse(Buffer.concat([decipher.update(Buffer.from(parts[2]!, 'base64')), decipher.final()]).toString('utf8')) as ProxyConfig;
  const parsed = parseProxyUrl(proxyUrl(config));
  if (!parsed) throw new Error('Proxy cifrado inválido.');
  return parsed;
}

/**
 * Crea los agentes de red. socks5 se trata como socks5h: el DNS también se resuelve
 * en el proxy, para que ninguna consulta salga desde la IP del servidor.
 */
export function createProxyAgents(config: ProxyConfig): ProxyAgents {
  if (config.protocol === 'socks5' || config.protocol === 'socks5h') {
    const url = proxyUrl({ ...config, protocol: 'socks5h' });
    const agent = new SocksProxyAgent(url) as unknown as Agent;
    const dispatcher = new Socks5ProxyAgent(`socks5://${config.host}:${config.port}`, config.username ? { username: config.username, password: config.password } : {});
    return { agent, fetchAgent: agent, dispatcher };
  }
  const url = proxyUrl(config);
  const agent = new HttpsProxyAgent(url) as unknown as Agent;
  return { agent, fetchAgent: agent, dispatcher: new ProxyAgent(url) };
}

export async function closeProxyAgents(agents: ProxyAgents | undefined) {
  if (!agents) return;
  agents.agent.destroy();
  await agents.dispatcher.close().catch(() => {});
}

export type ProxyLocation = { exitIp: string; countryCode: string };

/** Usa el dispatcher de la línea para comprobar la salida real sin conexión directa. */
export async function checkProxyLocation(
  agents: ProxyAgents, timeoutMs = 10000, url = 'https://www.cloudflare.com/cdn-cgi/trace',
): Promise<ProxyLocation> {
  const response = await fetch(url, {
    dispatcher: agents.dispatcher, redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
  } as RequestInit);
  if (!response.ok) throw new Error('No se pudo comprobar el proxy.');
  const trace = await response.text();
  const ip = trace.match(/^ip=([^\r\n]+)$/m)?.[1] ?? '';
  const countryCode = trace.match(/^loc=([A-Z]{2})$/m)?.[1];
  if (!isIP(ip) || !countryCode || countryCode === 'XX') throw new Error('No se pudo identificar la IP y el país del proxy.');
  const exitIp = isIP(ip) === 6 ? new URL('http://[' + ip + ']').hostname.slice(1, -1) : ip;
  return { exitIp, countryCode };
}

export async function probeChannelProxy(config: ProxyConfig): Promise<ProxyLocation> {
  const agents = createProxyAgents(config);
  try { return await checkProxyLocation(agents); }
  finally { await closeProxyAgents(agents); }
}
