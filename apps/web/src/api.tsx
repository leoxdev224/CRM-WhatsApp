import type { CSSProperties } from 'react';
export type Tag = { id: string; name: string; color: string; contacts?: number };
export type Stage = { id: string; name: string; color: string; position: number; total?: number };
export type Contact = {
  id: string; display_name: string; phone_number: string | null; email: string | null; notes: string | null;
  source: 'whatsapp' | 'manual' | 'import'; marketing_opt_in: boolean; opt_in_at: string | null;
  stage_id: string | null; created_at: string; last_message_at: string | null; tags: Tag[]; opted_out_at?: string | null;
};

/** Llama a la API con el token de sesión y devuelve el JSON, o lanza el mensaje de error del servidor. */
export async function api<Data = unknown>(token: string, url: string, init: { method?: string; body?: unknown; signal?: AbortSignal } = {}): Promise<Data> {
  const response = await fetch(url, {
    method: init.method ?? 'GET',
    signal: init.signal,
    headers: { Authorization: `Bearer ${token}`, ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  const data = response.status === 204 ? undefined : await response.json().catch(() => undefined);
  if (!response.ok) throw new Error((data as { error?: string } | undefined)?.error ?? 'No se pudo completar la operación.');
  return data as Data;
}

export const TAG_COLORS = ['#22c55e', '#3b82f6', '#f59e0b', '#ef4444', '#a855f7', '#ec4899', '#14b8a6', '#64748b'];

export function TagChip({ tag, onRemove }: { tag: Pick<Tag, 'name' | 'color'>; onRemove?: () => void }) {
  return <span className="tag-chip" style={{ '--tag': tag.color } as CSSProperties}>
    <span aria-hidden="true" className="tag-dot" />{tag.name}
    {onRemove && <button type="button" aria-label={`Quitar ${tag.name}`} onClick={onRemove}>×</button>}
  </span>;
}
