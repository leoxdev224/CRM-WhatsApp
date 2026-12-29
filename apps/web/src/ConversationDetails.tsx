import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { avatarTone, contactTitle, initials } from './chat-display.js';
import { Icon } from './Icon.js';
import { leadStages } from './leads.js';
import type { LeadStage } from './leads.js';

type Conversation = { lead_stage: LeadStage; contact_name: string; contact_phone: string | null; kind: string; channel_name: string; channel_phone: string | null };
type Note = { id: string; body: string; author: string; created_at: string };
type Activity = { id: string; field: string; old_value: string | null; new_value: string | null; old_name: string | null; new_name: string | null; actor: string; created_at: string };
type DetailsProps = {
  token: string; id: string; detailsId: string; conversation: Conversation;
  channelConnected?: boolean; operatorName?: string | null; needsReply?: boolean; messageCount: number; hasOlder: boolean;
  firstMessageAt?: string; lastIncoming?: { text: string; at: string };
  onStageChange?: (stage: LeadStage) => void;
};

const dateAndTime = new Intl.DateTimeFormat('es-AR', { dateStyle: 'short', timeStyle: 'short' });
const relative = new Intl.RelativeTimeFormat('es-AR', { numeric: 'auto' });

function ago(date: string) {
  const minutes = Math.max(0, Math.floor((Date.now() - Date.parse(date)) / 60_000));
  if (minutes < 1) return 'Recién';
  if (minutes < 60) return relative.format(-minutes, 'minute');
  if (minutes < 1440) return relative.format(-Math.floor(minutes / 60), 'hour');
  const days = Math.floor(minutes / 1440);
  return days < 30 ? relative.format(-days, 'day') : dateAndTime.format(new Date(date));
}

function dateLabel(date: string) {
  return <time dateTime={date}>{dateAndTime.format(new Date(date))}</time>;
}

function activityValue(field: string, value: string | null, name: string | null) {
  if (field === 'assigned_user_id') return name || (value ? 'Operador' : 'Sin asignar');
  return (value && Object.hasOwn(leadStages, value) ? leadStages[value as LeadStage] : null) ?? '—';
}

export function ConversationDetails({ token, id, detailsId, conversation, channelConnected, operatorName, needsReply,
  messageCount, hasOlder, firstMessageAt, lastIncoming, onStageChange }: DetailsProps) {
  const [notes, setNotes] = useState<Note[]>();
  const [activity, setActivity] = useState<Activity[]>();
  const [showActivity, setShowActivity] = useState(false);
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const [notesError, setNotesError] = useState(false);
  const [activityError, setActivityError] = useState(false);
  const [copyStatus, setCopyStatus] = useState({ phone: '', message: '' });
  const [busy, setBusy] = useState<'stage' | 'note'>();
  const [revision, setRevision] = useState(0);
  const path = `/api/conversations/${id}`;

  useEffect(() => {
    const controller = new AbortController();
    let sequence = 0;
    async function load() {
      const current = ++sequence;
      try {
        const headers = { Authorization: `Bearer ${token}` };
        const response = await fetch(`${path}/notes`, { headers, signal: controller.signal });
        if (!response.ok) throw new Error();
        const { notes: loaded } = await response.json() as { notes: Note[] };
        if (!controller.signal.aborted && sequence === current) { setNotes(loaded); setNotesError(false); }
      } catch {
        if (!controller.signal.aborted && sequence === current) setNotesError(true);
      }
    }
    void load();
    const timer = window.setInterval(() => void load(), 5000);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [token, path, revision]);

  useEffect(() => {
    if (!showActivity) return;
    const controller = new AbortController();
    let sequence = 0;
    async function load() {
      const current = ++sequence;
      try {
        const response = await fetch(`${path}/activity`, { headers: { Authorization: `Bearer ${token}` }, signal: controller.signal });
        if (!response.ok) throw new Error();
        const { activity: loaded } = await response.json() as { activity: Activity[] };
        if (!controller.signal.aborted && sequence === current) {
          setActivity(loaded.filter(({ field }) => field === 'lead_stage' || field === 'assigned_user_id'));
          setActivityError(false);
        }
      } catch {
        if (!controller.signal.aborted && sequence === current) setActivityError(true);
      }
    }
    void load();
    const timer = window.setInterval(() => void load(), 5000);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [token, path, revision, showActivity]);

  async function update(leadStage: LeadStage) {
    if (busy) return;
    setBusy('stage'); setError('');
    try {
      const response = await fetch(path, { method: 'PATCH', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ leadStage }) });
      if (!response.ok) throw new Error();
      onStageChange?.(leadStage);
      setRevision(value => value + 1);
    } catch { setError('No se pudo guardar el cambio. Intentá nuevamente.'); } finally { setBusy(undefined); }
  }

  async function addNote(event: FormEvent) {
    event.preventDefault();
    if (!note.trim() || busy) return;
    const body = note.trim();
    setBusy('note'); setError('');
    try {
      const response = await fetch(`${path}/notes`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ body }) });
      if (!response.ok) throw new Error();
      setNote(current => current.trim() === body ? '' : current);
      setRevision(value => value + 1);
    } catch { setError('No se pudo guardar la nota. Intentá nuevamente.'); } finally { setBusy(undefined); }
  }

  async function copyPhone(phone: string) {
    try {
      await navigator.clipboard.writeText(phone);
      setCopyStatus({ phone, message: 'Número copiado.' });
    } catch { setCopyStatus({ phone, message: 'No se pudo copiar el número.' }); }
  }

  const phone = conversation.contact_phone;
  const title = contactTitle(conversation.contact_name, conversation.kind, phone);
  const copied = copyStatus.phone === phone && copyStatus.message === 'Número copiado.';

  return <aside id={detailsId} className="conversation-details" aria-labelledby={`${detailsId}-title`}>
    <h3 id={`${detailsId}-title`}>Detalles</h3>
    <div className="details-card details-contact">
      <span className="conversation-avatar details-avatar" data-avatar={avatarTone(title)} aria-hidden="true">{initials(title)}</span>
      <div className="details-identity">
        <strong>{title}</strong>
        <span>{phone || 'Sin número'}</span>
        {phone && <span role="status" className={copied ? 'sr-only' : undefined}>{copyStatus.phone === phone && copyStatus.message}</span>}
      </div>
      {phone && <button type="button" className="platform-action details-copy" aria-label="Copiar número del cliente"
        title={copied ? 'Número copiado' : 'Copiar número'} onClick={() => void copyPhone(phone)}>
        <Icon name={copied ? 'check' : 'copy'} />
      </button>}
    </div>

    {error && <p role="alert" className="chat-alert">{error}</p>}
    <section className="details-card" aria-labelledby={`${detailsId}-data`}>
      <h4 id={`${detailsId}-data`}>Datos</h4>
      <dl className="details-data">
        <div><dt>Línea</dt><dd>
          <span className="details-channel">
            {channelConnected !== undefined && <span role="img" aria-label={channelConnected ? 'Conectada' : 'Desconectada'}
              title={channelConnected ? 'Conectada' : 'Desconectada'} className="details-line-dot" data-connected={channelConnected} />}
            <strong>{conversation.channel_name}</strong>
          </span>{conversation.channel_phone && <small>{conversation.channel_phone}</small>}
        </dd></div>
        {onStageChange && <div><dt><label htmlFor={`${detailsId}-stage`}>Etapa</label></dt><dd>
          <select id={`${detailsId}-stage`} className="details-stage" data-stage={conversation.lead_stage} value={conversation.lead_stage}
            disabled={Boolean(busy)} onChange={event => void update(event.target.value as LeadStage)}>
            {Object.entries(leadStages).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </dd></div>}
        {operatorName && <div><dt>Responsable</dt><dd>{operatorName}</dd></div>}
        {firstMessageAt && <div><dt>Primer mensaje</dt><dd>{dateLabel(firstMessageAt)}</dd></div>}
      </dl>
    </section>

    <section className="details-card details-summary" aria-labelledby={`${detailsId}-summary`}>
      <h4 id={`${detailsId}-summary`}>Resumen</h4>
      <div className="details-count"><span>{hasOlder ? 'Mensajes cargados' : 'Mensajes'}</span><strong>{messageCount}</strong></div>
      {lastIncoming && <div className="details-last">
        <div><strong>Último del cliente</strong><time dateTime={lastIncoming.at} title={dateAndTime.format(new Date(lastIncoming.at))}>{ago(lastIncoming.at)}</time></div>
        <p>{lastIncoming.text}</p>
      </div>}
      {needsReply && <span className="reply-pending"><Icon name="quick" />Sin responder</span>}
    </section>

    <section className="details-card details-notes" aria-labelledby={`${detailsId}-notes`}>
      <h4 id={`${detailsId}-notes`}>Notas internas</h4>
      <form onSubmit={addNote} className="note-form">
        <label className="sr-only" htmlFor={`${detailsId}-note`}>Nueva nota interna</label>
        <textarea id={`${detailsId}-note`} placeholder="Escribí una nota interna…" maxLength={4000} rows={3}
          value={note} onChange={event => setNote(event.target.value)} />
        <button type="submit" disabled={Boolean(busy) || !note.trim()}>{busy === 'note' ? 'Guardando…' : 'Guardar'}</button>
      </form>
      {notesError && <p className="details-hint" role="status">No se pudieron actualizar las notas.</p>}
      {notes?.length === 0 && !notesError && <p className="details-hint">Todavía no hay notas.</p>}
      {!!notes?.length && <ul className="details-note-list">{notes.map(item => <li key={item.id}>
        <div><strong>{item.author}</strong>{dateLabel(item.created_at)}</div><p>{item.body}</p>
      </li>)}</ul>}
    </section>

    <details className="details-card details-timeline" onToggle={event => setShowActivity(event.currentTarget.open)}>
      <summary>Historial de cambios</summary>
      {activityError && <p className="details-hint" role="status">No se pudo actualizar el historial.</p>}
      {!activityError && !activity && <p className="details-hint" role="status">Cargando historial…</p>}
      {!activityError && activity?.length === 0 && <p className="details-hint">Todavía no hay cambios registrados.</p>}
      {!!activity?.length && <ol>{activity.map(item => <li key={item.id}>
        <strong>{item.field === 'lead_stage' ? 'Etapa' : 'Responsable'}</strong>
        <p>{activityValue(item.field, item.old_value, item.old_name)} → {activityValue(item.field, item.new_value, item.new_name)}</p>
        <small>{item.actor} · {dateLabel(item.created_at)}</small>
      </li>)}</ol>}
    </details>
  </aside>;
}
