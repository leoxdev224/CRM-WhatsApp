import { useEffect, useState } from 'react';
import type { CSSProperties, FormEvent } from 'react';
import { api, TAG_COLORS, TagChip } from './api.js';
import type { Contact, Stage, Tag } from './api.js';
import { ContactForm, Dialog } from './Contacts.js';

type Board = { stages: Stage[]; unstagedTotal: number; contacts: Contact[] };
const UNSTAGED = 'none';

function StageEditor({ token, stage, onDone, onClose }: { token: string; stage: Stage | null; onDone: () => void; onClose: () => void }) {
  const [name, setName] = useState(stage?.name ?? '');
  const [color, setColor] = useState(stage?.color ?? TAG_COLORS[1]!);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function save(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError('');
    try {
      await api(token, stage ? `/api/pipeline/stages/${stage.id}` : '/api/pipeline/stages', { method: stage ? 'PATCH' : 'POST', body: { name, color } });
      onDone();
    } catch (err) { setError(err instanceof Error ? err.message : 'No se pudo guardar.'); } finally { setBusy(false); }
  }
  async function remove() {
    if (!stage || !window.confirm(`¿Eliminar la etapa "${stage.name}"? Sus contactos quedarán sin etapa.`)) return;
    setBusy(true);
    try { await api(token, `/api/pipeline/stages/${stage.id}`, { method: 'DELETE' }); onDone(); }
    catch (err) { setError(err instanceof Error ? err.message : 'No se pudo eliminar.'); setBusy(false); }
  }
  return <Dialog title={stage ? 'Editar etapa' : 'Nueva etapa'} onClose={onClose}>
    <form className="crm-form" onSubmit={save}>
      <label>Nombre<input required maxLength={40} value={name} onChange={(event) => setName(event.target.value)} /></label>
      <fieldset className="color-picker"><legend>Color</legend>{TAG_COLORS.map((value) => <label key={value} style={{ '--tag': value } as CSSProperties}><input type="radio" name="stage-color" checked={color === value} onChange={() => setColor(value)} /><span className="sr-only">{value}</span></label>)}</fieldset>
      {error && <p role="alert" className="channel-error">{error}</p>}
      <footer>{stage && <button type="button" className="channel-danger" disabled={busy} onClick={() => void remove()}>Eliminar etapa</button>}
        <button type="button" className="channel-secondary" onClick={onClose}>Cancelar</button>
        <button type="submit" className="button-primary" disabled={busy}>Guardar</button></footer>
    </form>
  </Dialog>;
}

export function Pipeline({ token, tags, stages: knownStages, refreshMeta }: { token: string; tags: Tag[]; stages: Stage[]; refreshMeta: () => void }) {
  const [board, setBoard] = useState<Board | null>(null);
  const [search, setSearch] = useState('');
  const [debounced, setDebounced] = useState('');
  const [tag, setTag] = useState('');
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState('');
  const [dragging, setDragging] = useState<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const [editingStage, setEditingStage] = useState<Stage | 'new' | null>(null);
  const [editingContact, setEditingContact] = useState<Contact | null>(null);
  useEffect(() => { const timer = window.setTimeout(() => setDebounced(search), 300); return () => window.clearTimeout(timer); }, [search]);
  useEffect(() => {
    const controller = new AbortController();
    api<Board>(token, `/api/pipeline?${new URLSearchParams({ search: debounced, tag })}`, { signal: controller.signal })
      .then((data) => { setBoard(data); setError(''); })
      .catch(() => { if (!controller.signal.aborted) setError('No se pudo cargar el embudo.'); });
    return () => controller.abort();
  }, [token, debounced, tag, revision]);
  const reload = () => { setRevision((value) => value + 1); refreshMeta(); };

  async function move(contactId: string, stageId: string | null) {
    if (!board) return;
    const contact = board.contacts.find((item) => item.id === contactId);
    if (!contact || contact.stage_id === stageId) return;
    const previous = board;
    const count = (id: string | null, delta: number) => (stage: Stage) => (stage.id === id ? { ...stage, total: (stage.total ?? 0) + delta } : stage);
    setBoard({
      contacts: board.contacts.map((item) => (item.id === contactId ? { ...item, stage_id: stageId } : item)),
      stages: board.stages.map(count(contact.stage_id, -1)).map(count(stageId, 1)),
      unstagedTotal: board.unstagedTotal + (stageId === null ? 1 : 0) - (contact.stage_id === null ? 1 : 0),
    });
    try { await api(token, `/api/contacts/${contactId}`, { method: 'PATCH', body: { stageId } }); }
    catch { setBoard(previous); setError('No se pudo mover el contacto. Intentá nuevamente.'); }
  }
  async function shift(stage: Stage, direction: -1 | 1) {
    if (!board) return;
    const ids = board.stages.map((item) => item.id);
    const index = ids.indexOf(stage.id), target = index + direction;
    if (target < 0 || target >= ids.length) return;
    [ids[index], ids[target]] = [ids[target]!, ids[index]!];
    try { await api(token, '/api/pipeline/stages/order', { method: 'PUT', body: { ids } }); reload(); }
    catch (err) { setError(err instanceof Error ? err.message : 'No se pudo reordenar.'); }
  }

  const columns: Array<{ id: string | null; name: string; color: string; total: number; stage?: Stage }> = board ? [
    ...(board.unstagedTotal > 0 ? [{ id: null, name: 'Sin etapa', color: '#94a3b8', total: board.unstagedTotal }] : []),
    ...board.stages.map((stage) => ({ id: stage.id, name: stage.name, color: stage.color, total: stage.total ?? 0, stage })),
  ] : [];

  return <section className="crm-panel crm-panel-board">
    <div className="crm-toolbar">
      <label className="inbox-search"><span className="sr-only">Buscar en el embudo</span><svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4 4"/></svg><input type="search" placeholder="Buscar contacto" maxLength={100} value={search} onChange={(event) => setSearch(event.target.value)} /></label>
      <label><span className="sr-only">Etiqueta</span><select value={tag} onChange={(event) => setTag(event.target.value)}><option value="">Todas las etiquetas</option>{tags.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
      <div className="crm-toolbar-actions"><button type="button" className="button-primary" onClick={() => setEditingStage('new')}>+ Nueva etapa</button></div>
    </div>
    {error && <p role="alert" className="inbox-error">{error} <button type="button" onClick={() => setRevision((value) => value + 1)}>Reintentar</button></p>}
    {!board ? !error && <p role="status" className="inbox-empty">Cargando embudo…</p> : <div className="kanban" aria-label="Embudo de ventas">
      {columns.map((column) => {
        const key = column.id ?? UNSTAGED;
        const cards = board.contacts.filter((contact) => contact.stage_id === column.id);
        const index = column.stage ? board.stages.indexOf(column.stage) : -1;
        return <section key={key} className="kanban-column" data-over={over === key} style={{ '--tag': column.color } as CSSProperties}
          aria-label={`${column.name}: ${column.total} contactos`}
          onDragOver={(event) => { if (dragging) { event.preventDefault(); setOver(key); } }}
          onDragLeave={() => setOver((value) => (value === key ? null : value))}
          onDrop={(event) => { event.preventDefault(); setOver(null); if (dragging) void move(dragging, column.id); setDragging(null); }}>
          <header>
            <span className="tag-dot" aria-hidden="true" /><h3>{column.name}</h3><span className="kanban-count">{column.total}</span>
            {column.stage && <span className="kanban-tools">
              <button type="button" aria-label={`Mover ${column.name} a la izquierda`} disabled={index <= 0} onClick={() => void shift(column.stage!, -1)}>‹</button>
              <button type="button" aria-label={`Mover ${column.name} a la derecha`} disabled={index >= board.stages.length - 1} onClick={() => void shift(column.stage!, 1)}>›</button>
              <button type="button" aria-label={`Editar ${column.name}`} onClick={() => setEditingStage(column.stage!)}>⋯</button>
            </span>}
          </header>
          <ul>{cards.map((contact) => <li key={contact.id} className="kanban-card" draggable data-dragging={dragging === contact.id}
            onDragStart={(event) => { setDragging(contact.id); event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', contact.id); }}
            onDragEnd={() => { setDragging(null); setOver(null); }}>
            <button type="button" className="kanban-open" onClick={() => setEditingContact(contact)}><strong>{contact.display_name}</strong><small>{contact.phone_number ?? 'Sin número'}</small></button>
            {contact.tags.length > 0 && <span className="tag-list">{contact.tags.map((item) => <TagChip key={item.id} tag={item} />)}</span>}
            <label className="kanban-move"><span className="sr-only">Mover {contact.display_name} a</span>
              <select value={contact.stage_id ?? ''} onChange={(event) => void move(contact.id, event.target.value || null)}>
                <option value="">Sin etapa</option>{board.stages.map((stage) => <option key={stage.id} value={stage.id}>{stage.name}</option>)}
              </select></label>
          </li>)}</ul>
          {column.total > cards.length && <p className="details-hint kanban-more">Mostrando {cards.length} de {column.total}. Usá la búsqueda para encontrar el resto.</p>}
          {!cards.length && <p className="details-hint kanban-empty">Arrastrá contactos acá</p>}
        </section>;
      })}
    </div>}
    {editingStage && <StageEditor token={token} stage={editingStage === 'new' ? null : editingStage} onDone={() => { setEditingStage(null); reload(); }} onClose={() => setEditingStage(null)} />}
    {editingContact && <ContactForm token={token} contact={editingContact} tags={tags} stages={board?.stages ?? knownStages} onDone={() => { setEditingContact(null); reload(); }} onClose={() => setEditingContact(null)} />}
  </section>;
}
