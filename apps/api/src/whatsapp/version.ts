import { fetchLatestWaWebVersion } from '@whiskeysockets/baileys';
import type { Dispatcher } from 'undici';

export async function resolveWhatsAppWebVersion(dispatcher?: Dispatcher) {
  const request = { signal: AbortSignal.timeout(5000), dispatcher };
  const { isLatest, version } = await fetchLatestWaWebVersion(request);
  return isLatest ? version : undefined;
}
