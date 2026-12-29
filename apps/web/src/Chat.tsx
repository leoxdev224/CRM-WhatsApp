import { Icon } from './Icon.js';
import { ConversationDetails } from './ConversationDetails.js';
import { useChatQuickReplies } from './ChatQuickReplies.js';
import { Fragment, useEffect, useId, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { avatarTone, contactTitle, initials, messageDay, messageTime } from './chat-display.js';
import type { LeadStage } from './leads.js';

export type InboxLine = { id: string; connection_type: string; connection_status: string };

type Message = { id: string; direction: string; message_type: string; body: string | null; occurred_at: string; sender_external_id: string | null; delivery_status: number | null; send_state: string | null; has_image?: boolean };
type ChatData = { conversation: { id: string; kind: string; contact_name: string; contact_phone: string | null; lead_stage: LeadStage; channel_name: string; channel_phone: string | null; channel_account_id: string; assigned_user_id: string | null; connection_type: string }; messages: Message[]; hasMore: boolean };
const types: Record<string, string> = { image: 'Foto', video: 'Video', document: 'Documento', audio: 'Audio', sticker: 'Sticker', location: 'Ubicación', contact: 'Contacto', system: 'Mensaje del sistema' };
const delivery: Record<number, string> = { 1: 'Pendiente', 2: 'Recibido por WhatsApp', 3: 'Entregado', 4: 'Leído', 5: 'Reproducido' };

function ChatPhoto({ path, token }: { path: string; token: string }) {
  const [source, setSource] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const active = useRef<{ controller?: AbortController; url?: string }>({});
  useEffect(() => () => {
    active.current.controller?.abort();
    if (active.current.url) URL.revokeObjectURL(active.current.url);
  }, []);

  async function load() {
    if (active.current.controller) return;
    const controller = new AbortController();
    active.current.controller = controller;
    setBusy(true);
    setError('');
    try {
      const response = await fetch(path, { headers: { Authorization: `Bearer ${token}` }, signal: controller.signal });
      if (!response.ok) throw new Error((await response.json()).error);
      const blob = await response.blob();
      if (controller.signal.aborted) return;
      active.current.url = URL.createObjectURL(blob);
      setSource(active.current.url);
    } catch (failure) {
      if (!controller.signal.aborted) setError(failure instanceof Error && failure.message ? failure.message : 'No se pudo cargar la foto.');
    } finally {
      active.current.controller = undefined;
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  return source ? <a className="chat-photo" href={source} target="_blank" rel="noreferrer" aria-label="Abrir foto en tamaño completo">
    <img src={source} alt="Foto del chat" />
  </a> : <div className="chat-photo-action">
    <button type="button" className="platform-action" disabled={busy} onClick={() => void load()}>{busy ? 'Cargando foto…' : 'Ver foto'}</button>
    {error && <p role="alert">{error}</p>}
  </div>;
}

export function MessageList({ messages, group = false, photos }: {
  messages: Message[]; group?: boolean; photos?: { token: string; path: string };
}) {
  if (!messages.length) return <p className="chat-empty">No hay mensajes guardados en esta conversación.</p>;
  return <ol className="chat-messages">{messages.map((message, index) => {
    const state = message.delivery_status && message.delivery_status >= 2 ? delivery[message.delivery_status] : message.send_state === 'unknown' || message.send_state === 'sending' ? 'Sin confirmar' : message.send_state === 'submitted' ? 'Enviado, pendiente de confirmación' : message.delivery_status ? delivery[message.delivery_status] : '';
    const day = messageDay(message.occurred_at);
    return <Fragment key={message.id}>
      {(index === 0 || day !== messageDay(messages[index - 1]!.occurred_at)) && <li className="chat-day"><span>{day}</span></li>}
      <li className={`chat-message ${message.direction === 'outgoing' ? 'outgoing' : 'incoming'}`}>
        <div className="chat-bubble">{group && message.direction === 'incoming' && message.sender_external_id && <span className="chat-sender">{message.sender_external_id}</span>}
          {message.message_type === 'image' && message.has_image && photos && <ChatPhoto path={`${photos.path}/${message.id}`} token={photos.token} />}
          {(message.body || !message.has_image || !photos) && <p>{message.body || types[message.message_type] || 'Mensaje'}</p>}
          <div className="chat-message-meta"><time dateTime={message.occurred_at}>{messageTime(message.occurred_at)}</time>{state && <span>{state}</span>}</div>
        </div>
      </li>
    </Fragment>;
  })}</ol>;
}

export function Chat({ token, id, onBack, onStageChange, onReplySent, onHidden, lines, operators, inboxDetails }: {
  lines?: InboxLine[]; operators?: { id: string; display_name: string }[];
  inboxDetails?: { assigned_user_id?: string | null; operator_name?: string | null; channel_disconnected?: boolean; needs_reply?: boolean };
  token: string; id: string; onBack: () => void; onStageChange?: () => void; onReplySent: () => void; onHidden: () => void;
}) {
  const instanceId = useId();
  const replyId = `${instanceId}-reply`;
  const detailsId = `${instanceId}-details`;
  const [data, setData] = useState<ChatData | null>(null);
  const [older, setOlder] = useState<Message[]>([]);
  const [hasOlder, setHasOlder] = useState<boolean | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [text, setText] = useState('');
  const quickReplies = useChatQuickReplies(token, text, setText);
  const [busy, setBusy] = useState(false);
  const [hiding, setHiding] = useState(false);
  const sending = useRef(false);
  const [error, setError] = useState('');
  const [sendError, setSendError] = useState('');
  const [uncertain, setUncertain] = useState(false);
  const [retry, setRetry] = useState(0);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const historyRef = useRef<HTMLDivElement>(null);
  const followNewest = useRef(true);
  const path = `/api/conversations/${id}/messages`;
  const headers = { Authorization: `Bearer ${token}` };
  useEffect(() => {
    const controller = new AbortController(); let sequence = 0;
    async function load() {
      const current = ++sequence;
      try {
        const response = await fetch(path, { headers: { Authorization: `Bearer ${token}` }, signal: controller.signal });
        if (!response.ok) throw new Error();
        const result = await response.json() as ChatData;
        if (!controller.signal.aborted && sequence === current) { setData(result); setError(''); }
      } catch { if (!controller.signal.aborted && sequence === current) setError('No se pudo actualizar la conversación. Revisá la conexión.'); }
    }
    void load();
    const interval = window.setInterval(() => { void load(); }, 5000);
    return () => { controller.abort(); window.clearInterval(interval); };
  }, [token, path, retry]);
  useEffect(() => {
    const history = historyRef.current;
    if (history && followNewest.current) history.scrollTop = history.scrollHeight;
  }, [data]);
  async function loadOlder() {
    if (!data || loadingOlder) return;
    setLoadingOlder(true);
    try {
      const oldest = older[0] ?? data.messages[0];
      if (!oldest) return;
      const response = await fetch(`${path}?before=${oldest.id}`, { headers });
      if (!response.ok) throw new Error();
      const result = await response.json() as ChatData;
      setOlder((current) => [...result.messages, ...current]); setHasOlder(result.hasMore); setError('');
    } catch { setError('No se pudieron cargar los mensajes anteriores.'); }
    finally { setLoadingOlder(false); }
  }
  async function send(event: FormEvent) {
    event.preventDefault(); if (hiding || sending.current || uncertain || !text.trim()) return;
    const content = text; const requestId = crypto.randomUUID();
    sending.current = true;
    setBusy(true); setSendError('');
    try {
      const response = await fetch(path, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ id: requestId, text: content }) });
      if (response.status === 400 || response.status === 401 || response.status === 404 || response.status === 409) {
        const result = await response.json() as { error?: string };
        setSendError(result.error || 'No se pudo enviar el mensaje.'); return;
      }
      if (!response.ok) throw new Error();
      const result = await response.json() as { send_state: string };
      setText(draft => draft === content ? '' : draft); setRetry((value) => value + 1);
      if (result.send_state === 'submitted') onReplySent();
      if (result.send_state !== 'submitted') { setUncertain(true); setSendError('No se pudo confirmar el envío. Revisá WhatsApp antes de volver a enviar.'); }
    } catch { setUncertain(true); setSendError('No se pudo confirmar el envío. Revisá WhatsApp antes de volver a enviar.'); setRetry((value) => value + 1); }
    finally { sending.current = false; setBusy(false); }
  }
  const merged = new Map<string, Message>();
  for (const message of [...older, ...(data?.messages ?? [])]) merged.set(message.id, message);
  const messages = [...merged.values()].sort((a, b) => a.occurred_at.localeCompare(b.occurred_at) || a.id.localeCompare(b.id));
  const conversation = data?.conversation;
  const hasMore = hasOlder ?? data?.hasMore ?? false;
  const lastIncoming = messages.findLast(message => message.direction === 'incoming');
  const line = lines?.find(line => line.id === conversation?.channel_account_id);
  const listedConnection = inboxDetails?.channel_disconnected;
  const channelConnected = conversation?.connection_type === 'whatsapp_web'
    ? line ? line.connection_status === 'connected' : listedConnection === undefined ? undefined : !listedConnection
    : undefined;
  // If the selected chat leaves the filtered inbox, use the same qualifying message types as the inbox.
  const lastReplyCandidate = messages.findLast(message => message.direction === 'incoming' ||
    message.send_state === null || message.send_state === 'submitted' || (message.delivery_status ?? 0) >= 2);
  const needsReply = inboxDetails?.needs_reply ?? Boolean(onStageChange && conversation?.kind === 'individual' &&
    conversation.connection_type === 'whatsapp_web' && lastReplyCandidate?.direction === 'incoming');
  const operatorName = conversation?.assigned_user_id
    ? (inboxDetails?.assigned_user_id === conversation.assigned_user_id ? inboxDetails.operator_name : null)
      ?? operators?.find(operator => operator.id === conversation.assigned_user_id)?.display_name
    : undefined;
  const title = conversation ? contactTitle(conversation.contact_name, conversation.kind, conversation.contact_phone) : '';
  async function hide() {
    if (hiding || sending.current || !window.confirm(`¿Quitar el chat de ${title} de la Bandeja? Si llega otro mensaje, volverá a aparecer.`)) return;
    setHiding(true);
    try {
      const response = await fetch(`/api/conversations/${id}/hide`, { method: 'POST', headers });
      if (!response.ok) throw new Error();
      onHidden();
    } catch {
      setSendError('No se pudo quitar el chat de la Bandeja. Intentá nuevamente.');
      setHiding(false);
    }
  }
  return <div className={`chat-workspace${detailsOpen ? ' chat-details-open' : ''}`}>
    <section className="chat-panel" aria-label="Conversación">
      <header className="chat-header">
        <button type="button" className="chat-back" aria-label="Volver a la bandeja" onClick={onBack}><Icon name="back" /></button>
        {conversation && <>
          <span className="conversation-avatar chat-avatar" data-avatar={avatarTone(title)} aria-hidden="true">{initials(title)}</span>
          <div className="chat-heading"><div className="chat-contact-name"><h2>{title}</h2>{conversation.contact_phone && conversation.contact_phone !== title && <span aria-label={`Número del cliente ${conversation.contact_phone}`}>{conversation.contact_phone}</span>}</div><p>vía <strong>{conversation.channel_name}</strong></p></div>
          <button type="button" className="platform-action chat-hide" aria-label="Quitar chat de la Bandeja" title="Quitar chat de la Bandeja"
            disabled={hiding || busy} onClick={() => void hide()}><Icon name="trash" /></button>
          <button type="button" className="chat-details-toggle" aria-expanded={detailsOpen} aria-controls={detailsId} onClick={() => setDetailsOpen((open) => !open)}>{detailsOpen ? 'Cerrar detalles' : 'Detalles'}</button>
        </>}
      </header>
      {error && <p className="chat-alert" role="alert">{error} <button type="button" onClick={() => setRetry((value) => value + 1)}>Reintentar</button></p>}
      {!data && !error && <p className="chat-empty" role="status">Cargando conversación…</p>}
      {data && <>
        <div className="chat-history" ref={historyRef} onScroll={(event) => { const el = event.currentTarget; followNewest.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60; }}>
          {hasMore && <button type="button" className="chat-older" disabled={loadingOlder} onClick={() => void loadOlder()}>{loadingOlder ? 'Cargando…' : 'Cargar mensajes anteriores'}</button>}
          <MessageList messages={messages} group={data.conversation.kind === 'group'} photos={{ token, path: `/api/conversations/${id}/images` }} />
        </div>
        <div className="chat-reply-area" {...quickReplies.handlers} onKeyDown={event => {
          quickReplies.handlers.onKeyDown(event);
          if (event.defaultPrevented || event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing ||
              event.nativeEvent.keyCode === 229 || !(event.target instanceof HTMLTextAreaElement)) return;
          event.preventDefault();
          if (!event.repeat) event.target.form?.requestSubmit();
        }}>
        {quickReplies.suggestions}
        {sendError && <p className="chat-alert" role="alert">{sendError} {uncertain && <button type="button" onClick={() => { setUncertain(false); setSendError(''); }}>Ya revisé el estado</button>}</p>}
        {data.conversation.connection_type === 'whatsapp_web' ? <form className="chat-compose" onSubmit={send}>
          <label className="sr-only" htmlFor={replyId}>Tu respuesta</label>
          <div><button type="button" className="platform-action attach-button" aria-label="Adjuntar" disabled title="Adjuntar archivos todavía no está disponible"><svg className="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><path d="m8 12 6-6a3 3 0 0 1 4 4l-8 8a5 5 0 0 1-7-7l9-9" /></svg></button><textarea id={replyId} placeholder="Escribí una respuesta…" maxLength={4096} rows={2} value={text} onChange={(event) => setText(event.target.value)} /><button className="button-primary" aria-label="Enviar" disabled={busy || uncertain || !text.trim()}>{busy ? 'Enviando…' : <><span>Enviar</span><Icon name="send" /></>}</button></div>
        </form> : <p className="chat-empty">Este canal de ejemplo no permite enviar mensajes.</p>}
        </div>
      </>}
    </section>
    {data && <ConversationDetails token={token} id={id} detailsId={detailsId} conversation={data.conversation}
      channelConnected={channelConnected} operatorName={operatorName} needsReply={needsReply}
      messageCount={messages.length} hasOlder={hasMore} firstMessageAt={hasMore ? undefined : messages[0]?.occurred_at}
      lastIncoming={lastIncoming && { text: lastIncoming.body || types[lastIncoming.message_type] || 'Mensaje', at: lastIncoming.occurred_at }}
      onStageChange={onStageChange && (lead_stage => {
      setData(current => current && { ...current, conversation: { ...current.conversation, lead_stage } });
      setRetry(value => value + 1);
      onStageChange();
    })} />}
  </div>;
}
