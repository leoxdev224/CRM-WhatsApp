import assert from 'node:assert/strict';
import { createCipheriv, createHash, createHmac } from 'node:crypto';
import { test } from 'node:test';
import { getMediaKeys } from '@whiskeysockets/baileys';
import { normalizeMessage } from '../src/whatsapp/normalize-message.js';
import { decodeChatImage, imageReference } from '../src/whatsapp/chat-images.js';

test('distingue mensajes individuales y grupos sin atribuir grupos a contactos', () => {
  const individual = normalizeMessage({ key: { id: 'id-1', remoteJid: '1234567@s.whatsapp.net', fromMe: false }, messageTimestamp: 1700000000, message: { conversation: 'Hola' } });
  assert.equal(individual?.kind, 'individual');
  assert.equal(individual?.body, 'Hola');
  const group = normalizeMessage({ key: { id: 'id-2', remoteJid: '123@g.us', participant: '456@s.whatsapp.net', fromMe: false }, messageTimestamp: 1700000000, message: { conversation: 'Hola grupo' } });
  assert.equal(group?.kind, 'group');
  assert.equal(group?.senderId, '456@s.whatsapp.net');
  assert.equal(normalizeMessage({ key: { id: 'id-3', remoteJid: '123@g.us', fromMe: false }, messageTimestamp: 1700000000, message: { conversation: 'sin autor' } }), null);
  assert.equal(normalizeMessage({ key: { id: 'id-4', remoteJid: 'status@broadcast', fromMe: false }, messageTimestamp: 1700000000, message: { conversation: 'estado' } }), null);
});

test('las fotos exigen una URL de WhatsApp y se verifica su contenido al descifrarlas', async () => {
  const mediaKey = Buffer.alloc(32, 1);
  const photo = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  const fileSha256 = createHash('sha256').update(photo).digest();
  const url = 'https://mmg.whatsapp.net/test.enc';
  const reference = imageReference({ url, mediaKey, fileSha256 });
  assert.ok(reference);
  assert.equal(imageReference({ url, directPath: '//attacker.test/image', mediaKey, fileSha256 }), undefined);
  const { cipherKey, iv, macKey } = await getMediaKeys(mediaKey, 'image');
  assert.ok(macKey);
  const cipher = createCipheriv('aes-256-cbc', cipherKey, iv);
  const data = Buffer.concat([cipher.update(photo), cipher.final()]);
  const tag = createHmac('sha256', macKey).update(iv).update(data).digest().subarray(0, 10);
  const encrypted = Buffer.concat([data, tag]);
  assert.deepEqual(await decodeChatImage(encrypted, reference), { data: photo, type: 'image/jpeg' });
  encrypted[0] = encrypted[0]! ^ 1;
  await assert.rejects(decodeChatImage(encrypted, reference), /Foto inválida/);
});

test('el número de un LID se toma del identificador telefónico alternativo', () => {
  const normalized = normalizeMessage({ key: { id: 'phone', fromMe: false, remoteJid: '123456789@lid',
    remoteJidAlt: '5491100012346@s.whatsapp.net' }, messageTimestamp: 1700000000, message: { conversation: 'Hola' } });
  assert.equal(normalized?.contactPhone, '+5491100012346');
});
