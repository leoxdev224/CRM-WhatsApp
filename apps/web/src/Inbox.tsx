import { useEffect, useRef, useState } from 'react';
import { Icon } from './Icon.js';
import { summarizeConversations } from './conversation-summary.js';
import { Chat } from './Chat.js';
import { avatarTone, contactTitle, inboxDayKey, inboxTime, initials } from './chat-display.js';

type Conversation = {
  id: string; kind: string; contact_name: string; contact_phone: string | null;
  channel_name: string; channel_phone: string | null; status: string; operator_name: string | null;
  assigned_user_id?: string | null;
  last_message: string | null; last_message_type: string | null; last_message_direction: string | null; last_message_at: string | null;
};
type Option = { id: string; display_name: string; phone_number?: string | null };
const statuses: Record<string, string> = { open: 'Abierta', pending: 'En espera', resolved: 'Resuelta', spam: 'Spam' };
const messageTypes: Record<string, string> = { image: 'Foto', video: 'Video', document: 'Documento', audio: 'Audio', sticker: 'Sticker', location: 'Ubicación', contact: 'Contacto', system: 'Mensaje del sistema' };

export function ConversationList({ conversations, onSelect, selected }: { conversations: Conversation[]; onSelect?: (id: string) => void; selected?: string | null }) {
  if (!conversations.length) return <p className="inbox-empty">No hay conversaciones para mostrar con estos filtros.</p>;
  return <ul className="conversation-list">{conversations.map((item) => {
    const title = contactTitle(item.contact_name, item.kind, item.contact_phone);
    const state = statuses[item.status] ?? item.status;
    return <li key={item.id}>
      <button type="button" className="conversation-row" aria-pressed={item.id === selected} onClick={() => onSelect?.(item.id)}
        aria-label={`Abrir conversación con ${title}`} title={[item.contact_phone, item.channel_name, item.channel_phone, item.operator_name ?? 'Sin asignar', state].filter(Boolean).join(' · ')}>
        <span className="conversation-avatar" data-avatar={avatarTone(title)} aria-hidden="true">{item.kind === 'group' ? <svg viewBox="0 0 24 24" fill="none"><circle cx="9" cy="8" r="3" stroke="currentColor" strokeWidth="1.7"/><path d="M3.5 19v-1a5.5 5.5 0 0 1 11 0v1M16 5.5a3 3 0 0 1 0 5.8M16.5 13a5 5 0 0 1 4 5v1" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round"/></svg> : initials(title)}</span>
        <span className="conversation-content">
          <span className="conversation-primary"><strong>{title}</strong>{item.last_message_at && <time className="conversation-time" dateTime={item.last_message_at}>{inboxTime(item.last_message_at)}</time>}</span>
          <span className="conversation-preview">{item.last_message_direction === 'outgoing' ? 'Vos: ' : ''}{item.last_message || (item.last_message_type ? messageTypes[item.last_message_type] ?? 'Mensaje' : 'Sin mensajes')}</span>
          <span className="conversation-meta"><span className="conversation-line">{item.channel_name}</span>
            {(item.assigned_user_id === null || (!item.assigned_user_id && !item.operator_name)) && <span className="unassigned-chip">Sin asignar</span>}
            <span className="conversation-status" data-status={item.status}>{state}</span></span>
        </span>
      </button>
    </li>;
  })}</ul>;
}

export function Inbox({ token, userId }: { token: string; userId?: string }) {
  const [search, setSearch] = useState('');
  const [debounced, setDebounced] = useState('');
  const [channel, setChannel] = useState('');
  const [status, setStatus] = useState('');
  const [operator, setOperator] = useState('');
  const [page, setPage] = useState(0);
  const [items, setItems] = useState<Conversation[] | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [options, setOptions] = useState<{ channels: Option[]; operators: Option[] } | null>(null);
  const [error, setError] = useState('');
  const [optionsError, setOptionsError] = useState(false);
  const [retry, setRetry] = useState(0);
  const [selected, setSelected] = useState<string | null>(null);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const filterControl = useRef<HTMLDivElement>(null);
  const filterButton = useRef<HTMLButtonElement>(null);
  const [counts, setCounts] = useState<{ all: number; unassigned: number; mine: number; todayOpen: number; todayUnassigned: number }>();
  useEffect(() => {
    if (!filtersOpen) return;
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !filterControl.current?.contains(event.target)) setFiltersOpen(false);
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape') return;
      setFiltersOpen(false);
      filterButton.current?.focus();
    }
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [filtersOpen]);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function count() {
      const totals = { all: 0, unassigned: 0, mine: 0, todayOpen: 0, todayUnassigned: 0 };
      const today = inboxDayKey(new Date());
      try {
        await summarizeConversations(token, new URLSearchParams({ search: debounced, channel, status }), controller.signal, item => {
          totals.all++;
          if (item.last_message_at && inboxDayKey(item.last_message_at) === today) {
            if (item.status === 'open') totals.todayOpen++;
            if (!item.assigned_user_id) totals.todayUnassigned++;
          }
          if (!item.assigned_user_id) totals.unassigned++;
          else if (item.assigned_user_id === userId) totals.mine++;
          return true;
        });
        if (!controller.signal.aborted) setCounts(totals);
      } catch { if (!controller.signal.aborted) setCounts(undefined); }
      finally { if (!controller.signal.aborted) timer = setTimeout(() => void count(), 30_000); }
    }
    setCounts(undefined);
    void count();
    return () => { clearTimeout(timer); controller.abort(); };
  }, [token, debounced, channel, status, userId, retry]);
  useEffect(() => { const timer = window.setTimeout(() => { setDebounced(search); setPage(0); }, 300); return () => window.clearTimeout(timer); }, [search]);
  useEffect(() => {
    const controller = new AbortController();
    void fetch('/api/inbox/options', { headers: { Authorization: `Bearer ${token}` }, signal: controller.signal })
      .then((response) => { if (!response.ok) throw new Error(); return response.json() as Promise<{ channels: Option[]; operators: Option[] }>; })
      .then((data) => { setOptions(data); setOptionsError(false); })
      .catch(() => { if (!controller.signal.aborted) setOptionsError(true); });
    return () => controller.abort();
  }, [token, retry]);
  useEffect(() => {
    const controller = new AbortController();
    let sequence = 0;
    setItems(null); setError('');
    const params = new URLSearchParams({ search: debounced, channel, status, operator, limit: '20', offset: String(page * 20) });
    async function load() {
      const current = ++sequence;
      try {
        const response = await fetch(`/api/conversations?${params}`, { headers: { Authorization: `Bearer ${token}` }, signal: controller.signal });
        if (!response.ok) throw new Error();
        const data = await response.json() as { conversations: Conversation[]; hasMore: boolean };
        if (!controller.signal.aborted && current === sequence) { setItems(data.conversations); setHasMore(data.hasMore); setError(''); }
      } catch { if (!controller.signal.aborted && current === sequence) setError('No se pudo actualizar la bandeja. Revisá la conexión e intentá nuevamente.'); }
    }
    void load();
    const timer = window.setInterval(() => { void load(); }, 5000);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [token, debounced, channel, status, operator, page, retry]);

  return <section className={`inbox${selected ? ' inbox-has-selection' : ''}`} aria-label="Bandeja de conversaciones">
    <section className="inbox-queue" aria-labelledby="inbox-title">
      <header className="inbox-header inbox-title-row"><h1 id="inbox-title">Bandeja</h1>
        <button className="platform-action" type="button" disabled title="El inicio de chats todavía no está disponible"><Icon name="plus" /> Nuevo chat</button>
      </header>
      <div className="inbox-filters">
        <label className="inbox-search"><span className="sr-only">Buscar contacto</span><svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4 4"/></svg><input type="search" placeholder="Buscar por nombre o número" maxLength={100} value={search} onChange={(event) => setSearch(event.target.value)} /></label>
        <div className="inbox-chips">
          {[{ label: 'Todos', value: '', count: counts?.all }, { label: 'Sin asignar', value: 'unassigned', count: counts?.unassigned },
            ...(userId ? [{ label: 'Míos', value: userId, count: counts?.mine }] : [])].map(chip =>
            <button key={chip.label} type="button" aria-pressed={operator === chip.value} onClick={() => { setOperator(chip.value); setPage(0); }}>
              {chip.label}{chip.count !== undefined && <small>{chip.count}</small>}
            </button>)}
        </div>
        <div className="inbox-filter-control" ref={filterControl}>
          <button type="button" className="filter-toggle platform-action" aria-controls="inbox-filter-popover" aria-expanded={filtersOpen}
            data-active={Boolean(channel || status || (operator && operator !== 'unassigned' && operator !== userId))}
            ref={filterButton} onClick={() => setFiltersOpen(open => !open)}>
            <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M3 7h8m4 0h6M3 17h4m4 0h10"/><circle cx="13" cy="7" r="2"/><circle cx="9" cy="17" r="2"/></svg>
            Filtros
          </button>
          <div id="inbox-filter-popover" className="inbox-filter-popover" hidden={!filtersOpen}>
            <label>Línea<select aria-label="Línea" value={channel} onChange={event => { setChannel(event.target.value); setPage(0); }}><option value="">Todas las líneas</option>{options?.channels.map(item => <option key={item.id} value={item.id}>{item.display_name}{item.phone_number ? ` · ${item.phone_number}` : ''}</option>)}</select></label>
            <label>Estado<select aria-label="Estado" value={status} onChange={event => { setStatus(event.target.value); setPage(0); }}><option value="">Todos los estados</option>{Object.entries(statuses).map(([value, name]) => <option key={value} value={value}>{name}</option>)}</select></label>
            <label>Responsable<select aria-label="Responsable" value={operator} onChange={event => { setOperator(event.target.value); setPage(0); }}><option value="">Todos</option><option value="unassigned">Sin asignar</option>{options?.operators.map(item => <option key={item.id} value={item.id}>{item.display_name}</option>)}</select></label>
          </div>
        </div>
      </div>
      <div className="inbox-results">
        {optionsError && <p role="alert" className="inbox-error">No se pudieron cargar los filtros. <button type="button" onClick={() => setRetry((value) => value + 1)}>Reintentar</button></p>}
        {error && <p role="alert" className="inbox-error">{error} <button type="button" onClick={() => setRetry((value) => value + 1)}>Reintentar</button></p>}
        {items ? <ConversationList conversations={items} onSelect={setSelected} selected={selected} /> : !error && <p role="status" className="inbox-empty">Cargando conversaciones…</p>}
      </div>
      {(page > 0 || hasMore) && <nav className="inbox-pagination" aria-label="Páginas de conversaciones"><button type="button" disabled={page === 0} onClick={() => setPage((value) => value - 1)}>Anterior</button><span>Página {page + 1}</span><button type="button" disabled={!items || !hasMore} onClick={() => setPage((value) => value + 1)}>Siguiente</button></nav>}
    </section>
    {selected ? <Chat key={selected} token={token} id={selected} onBack={() => setSelected(null)} /> : <div className="inbox-placeholder">
      <div className="inbox-placeholder-content">
        <span className="inbox-placeholder-icon"><Icon name="inbox" /></span>
        <h2>Elegí una conversación</h2><p>Abrí un chat de la bandeja para leer y responder.</p>
        {counts && <div className="inbox-today">
          <h3>Actividad de hoy</h3>
          <dl><div><dt>Chats abiertos</dt><dd>{counts.todayOpen}</dd></div>
            <div><dt>Sin asignar</dt><dd>{counts.todayUnassigned}</dd></div></dl>
        </div>}
      </div>
    </div>}
  </section>;
}
