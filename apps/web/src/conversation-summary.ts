type SummaryChat = { assigned_user_id: string | null; channel_account_id: string; status: string; last_message_at: string | null };

export async function summarizeConversations(token: string, filters: URLSearchParams, signal: AbortSignal,
  add: (conversation: SummaryChat) => boolean) {
  const params = new URLSearchParams(filters);
  params.set('limit', '100');
  for (let offset = 0; offset <= 100000; offset += 100) {
    params.set('offset', String(offset));
    const response = await fetch(`/api/conversations?${params}`, { headers: { Authorization: `Bearer ${token}` }, signal });
    if (!response.ok) throw new Error('No se pudo contar conversaciones.');
    const data = await response.json() as { conversations: SummaryChat[]; hasMore: boolean };
    for (const conversation of data.conversations) if (!add(conversation)) return;
    if (!data.hasMore) return;
  }
  throw new Error('El listado excede el rango de paginación.');
}
