import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Agent } from 'undici';
import { resolveWhatsAppWebVersion } from '../src/whatsapp/version.js';

test('consulta la versión vigente por el mismo proxy que usa el canal', async (t) => {
  const dispatcher = new Agent();
  t.after(() => dispatcher.close());
  const fetch = t.mock.method(globalThis, 'fetch', async () =>
    new Response('{"client_revision":1056953967}'),
  );

  assert.deepEqual(await resolveWhatsAppWebVersion(dispatcher), [2, 3000, 1056953967]);
  const { arguments: [url, options] } = fetch.mock.calls[0]!;
  const request = options as RequestInit & { dispatcher?: Agent };
  assert.equal(url, 'https://web.whatsapp.com/sw.js');
  assert.equal(request.dispatcher, dispatcher);
  assert.ok(request.signal instanceof AbortSignal);
  assert.equal(fetch.mock.callCount(), 1);
});

test('conserva la versión incluida cuando WhatsApp no entrega una versión vigente', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('Consulta no disponible');
  });

  assert.equal(await resolveWhatsAppWebVersion(), undefined);
  assert.equal(fetch.mock.callCount(), 1);
});
