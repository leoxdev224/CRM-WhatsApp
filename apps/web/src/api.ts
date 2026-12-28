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
