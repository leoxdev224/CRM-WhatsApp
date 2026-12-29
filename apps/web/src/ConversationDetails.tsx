import { createPortal } from 'react-dom';
import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { avatarTone, contactTitle, initials } from './chat-display.js';
import { leadStages } from './leads.js';
import type { LeadStage } from './leads.js';

type Conversation = { lead_stage: LeadStage; contact_name: string; contact_phone: string | null; kind: string; channel_name: string; channel_phone: string | null };
type Note = { id: string; body: string; author: string; created_at: string };
export function ConversationDetails({ token, id, detailsId, conversation, onStageChange, toolbar }: { token: string; id: string; detailsId: string; conversation: Conversation; onStageChange?: (stage: LeadStage) => void; toolbar?: HTMLElement | null }) {
  const [notes, setNotes] = useState<Note[]>([]);
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const path = `/api/conversations/${id}`;
  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const headers = { Authorization: `Bearer ${token}` };
        const response = await fetch(`${path}/notes`, { headers, signal: controller.signal });
        if (!response.ok) throw new Error();
        const { notes: loaded } = await response.json() as { notes: Note[] };
        if (!controller.signal.aborted) setNotes(loaded);
      } catch { if (!controller.signal.aborted) setError('No se pudo cargar la ficha. Revisá la conexión.'); }
    }
    void load(); const timer = window.setInterval(() => void load(), 5000);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [token, path, revision]);
  async function update(leadStage: LeadStage) {
    setBusy(true); setError('');
    try {
      const response = await fetch(path, { method: 'PATCH', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ leadStage }) });
      if (!response.ok) throw new Error();
      onStageChange?.(leadStage);
    } catch { setError('No se pudo guardar el cambio. Intentá nuevamente.'); } finally { setBusy(false); }
  }
  async function addNote(event: FormEvent) {
    event.preventDefault(); if (!note.trim() || busy) return;
    setBusy(true); setError('');
    try {
      const response = await fetch(`${path}/notes`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ body: note }) });
      if (!response.ok) throw new Error();
      setNote(''); setRevision((value) => value + 1);
    } catch { setError('No se pudo guardar la nota. Intentá nuevamente.'); } finally { setBusy(false); }
  }
  const title = contactTitle(conversation.contact_name, conversation.kind, conversation.contact_phone);
  return <aside id={detailsId} className="conversation-details" aria-labelledby={`${detailsId}-title`}>
    {toolbar && onStageChange && createPortal(<label>Etapa<select value={conversation.lead_stage} disabled={busy} onChange={event => void update(event.target.value as LeadStage)}>
      {Object.entries(leadStages).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
    </select></label>, toolbar)}
    <h3 id={`${detailsId}-title`}>Detalles</h3>
    <div className="details-contact"><span className="conversation-avatar chat-avatar" data-avatar={avatarTone(title)} aria-hidden="true">{initials(title)}</span><div className="chat-contact-name"><strong>{title}</strong>{conversation.contact_phone && conversation.contact_phone !== title && <span aria-label={`Número del cliente ${conversation.contact_phone}`}>{conversation.contact_phone}</span>}</div></div>
    <div className="details-controls">
      <div className="details-line"><span>Línea</span><span><strong>{conversation.channel_name}</strong>{conversation.channel_phone && <small>{conversation.channel_phone}</small>}</span></div>
      {conversation.kind === 'individual' && !conversation.contact_phone && <div className="details-line"><span>Número del cliente</span><span>No disponible</span></div>}
      {onStageChange && <div className="details-line"><span>Etapa</span><strong>{leadStages[conversation.lead_stage]}</strong></div>}
    </div>
    {error && <p role="alert" className="chat-alert">{error}</p>}
    <section className="details-notes" aria-labelledby={`${detailsId}-notes`}><h4 id={`${detailsId}-notes`}>Notas internas</h4>
      {notes.length === 0 ? <p className="details-hint">Todavía no hay notas.</p> : <ul className="detail-list">{notes.map((item) => <li key={item.id}><p>{item.body}</p><small>{item.author} · {new Date(item.created_at).toLocaleString('es-AR')}</small></li>)}</ul>}
      <details className="note-entry"><summary>Agregar nota</summary><form onSubmit={addNote} className="note-form"><label htmlFor={`${detailsId}-note`}>Nueva nota</label><textarea id={`${detailsId}-note`} maxLength={4000} rows={2} value={note} onChange={(event) => setNote(event.target.value)} /><button type="submit" disabled={busy || !note.trim()}>Guardar nota</button></form></details>
    </section>
  </aside>;
}
