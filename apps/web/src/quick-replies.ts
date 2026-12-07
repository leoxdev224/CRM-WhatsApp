export type QuickReply = { id: string; name: string; command: string; message: string; active: boolean };
export type QuickReplyInput = Omit<QuickReply, 'id'>;

export async function quickReplyRequest<T>(token: string, path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, ...(init.body ? { 'Content-Type': 'application/json' } : {}) },
  });
  const data = response.status === 204 ? undefined : await response.json();
  if (!response.ok) throw new Error(data?.error ?? 'No se pudo completar la operación.');
  return data as T;
}

export function quickReplyRange(text: string, start: number, end: number) {
  if (start !== end) return null;
  const match = text.slice(0, start).match(/(?:^|\s)(\/[\p{L}\p{M}\p{N}_-]*)$/u);
  if (!match?.[1]) return null;
  const tail = text.slice(end).match(/^[\p{L}\p{M}\p{N}_-]*/u)?.[0] ?? '';
  return { start: start - match[1].length, end: end + tail.length, query: match[1].slice(1) };
}

function normalizeCommand(text: string) {
  return text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

export function matchQuickReplies(replies: QuickReply[], query: string) {
  const needle = normalizeCommand(query);
  return replies.filter(reply => reply.active && normalizeCommand(reply.command.slice(1)).includes(needle));
}

export function insertQuickReply(text: string, range: { start: number; end: number }, message: string) {
  return text.slice(0, range.start) + message + text.slice(range.end);
}
