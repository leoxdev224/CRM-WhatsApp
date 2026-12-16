import { createDecipheriv, createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { getMediaKeys } from '@whiskeysockets/baileys';
import type { proto } from '@whiskeysockets/baileys';
import { closeProxyAgents, createProxyAgents, decryptProxy, verifiedSocks5Proxy } from './proxy.js';

const maxBytes = 8 * 1024 * 1024;

export type ImageReference = { url: string; key: string; hash: string };

function validMediaUrl(value: URL) {
  return value.protocol === 'https:' && !value.username && !value.password && !value.port &&
    (value.hostname === 'whatsapp.net' || value.hostname.endsWith('.whatsapp.net'));
}

export function imageReference(image: proto.Message.IImageMessage): ImageReference | undefined {
  if (!image.mediaKey || image.mediaKey.length !== 32 || !image.fileSha256 || image.fileSha256.length !== 32 ||
      Number(image.fileLength ?? 0) > maxBytes) return;
  try {
    const base = image.url ? new URL(image.url) : new URL('https://mmg.whatsapp.net/');
    if (!validMediaUrl(base)) return;
    const url = image.directPath ? new URL(image.directPath, base.origin) : base;
    if ((!image.directPath && !image.url) || url.origin !== base.origin || !validMediaUrl(url) || url.href.length > 2048) return;
    return { url: url.href, key: Buffer.from(image.mediaKey).toString('base64'), hash: Buffer.from(image.fileSha256).toString('base64') };
  } catch { return; }
}

export async function decodeChatImage(encrypted: Buffer, reference: ImageReference) {
  if (encrypted.length < 26 || encrypted.length > maxBytes + 32) throw new Error('Foto incompleta o demasiado grande');
  const { cipherKey, iv, macKey } = await getMediaKeys(Buffer.from(reference.key, 'base64'), 'image');
  if (!macKey) throw new Error('Falta la clave de la foto');
  const ciphertext = encrypted.subarray(0, -10);
  const tag = createHmac('sha256', macKey).update(iv).update(ciphertext).digest().subarray(0, 10);
  if (!timingSafeEqual(tag, encrypted.subarray(-10))) throw new Error('Foto inválida');
  const decipher = createDecipheriv('aes-256-cbc', cipherKey, iv);
  const data = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  if (data.length > maxBytes || createHash('sha256').update(data).digest('base64') !== reference.hash) throw new Error('Foto inválida');
  const type = data.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])) ? 'image/jpeg'
    : data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10])) ? 'image/png'
    : data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP' ? 'image/webp' : null;
  if (!type) throw new Error('Formato de foto no admitido');
  return { data, type };
}

export async function downloadChatImage(reference: ImageReference, encryptedProxy: string, channelId: string) {
  const url = new URL(reference.url);
  const proxy = verifiedSocks5Proxy(decryptProxy(encryptedProxy, channelId));
  if (!validMediaUrl(url) || !proxy) throw new Error('Foto sin ruta disponible');
  const agents = createProxyAgents(proxy);
  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(10_000), redirect: 'error', dispatcher: agents.dispatcher,
      headers: { Origin: 'https://web.whatsapp.com' },
    } as RequestInit);
    if (!response.ok || !response.body) throw new Error('WhatsApp no devolvió la foto');
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let length = 0;
    try {
      for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
        length += chunk.value.length;
        if (length > maxBytes + 32) throw new Error('Foto demasiado grande');
        chunks.push(Buffer.from(chunk.value));
      }
    } finally { void reader.cancel().catch(() => {}); reader.releaseLock(); }
    return await decodeChatImage(Buffer.concat(chunks, length), reference);
  } finally { await closeProxyAgents(agents); }
}
