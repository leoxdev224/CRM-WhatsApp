import { useEffect, useRef, useState } from 'react';
import type { CSSProperties, FormEvent, ReactNode } from 'react';
import { api, TagChip } from './api.js';
import type { Contact, Stage, Tag } from './api.js';
import { guessColumns, parseCsv, toImportRows } from './csv.js';
import type { ColumnMap } from './csv.js';
import { Pipeline } from './Pipeline.js';
import { TagsManager } from './Tags.js';

export type ContactsView = 'database' | 'pipeline' | 'tags';
const PAGE = 50;
const sources: Record<Contact['source'], string> = { whatsapp: 'WhatsApp', manual: 'Manual', import: 'Importado' };

export function Dialog({ title, onClose, children, wide }: { title: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { const element = ref.current!; element.showModal(); return () => element.close(); }, []);
  return <dialog ref={ref} className={`crm-dialog${wide ? ' crm-dialog-wide' : ''}`} aria-label={title} onCancel={(event) => { event.preventDefault(); onClose(); }}>
    <header><h2>{title}</h2><button type="button" className="dialog-close" aria-label="Cerrar" onClick={onClose}>×</button></header>
    {children}
  </dialog>;
}

/** Selector de etiquetas con chips: muestra las elegidas y permite sumar del resto. */
export function TagPicker({ tags, selected, onChange, disabled }: { tags: Tag[]; selected: string[]; onChange: (ids: string[]) => void; disabled?: boolean }) {
  const chosen = tags.filter((tag) => selected.includes(tag.id));
  const rest = tags.filter((tag) => !selected.includes(tag.id));
  return <div className="tag-picker">
    {chosen.map((tag) => <TagChip key={tag.id} tag={tag} onRemove={disabled ? undefined : () => onChange(selected.filter((id) => id !== tag.id))} />)}
    {rest.length > 0 && <label><span className="sr-only">Agregar etiqueta</span>
      <select value="" disabled={disabled} onChange={(event) => event.target.value && onChange([...selected, event.target.value])}>
        <option value="">+ Etiqueta</option>{rest.map((tag) => <option key={tag.id} value={tag.id}>{tag.name}</option>)}
      </select></label>}
    {!tags.length && <small className="details-hint">Creá etiquetas en la pestaña Etiquetas.</small>}
  </div>;
}

export function ContactForm({ token, contact, tags, stages, onDone, onClose }: {
  token: string; contact: Contact | null; tags: Tag[]; stages: Stage[]; onDone: () => void; onClose: () => void;
}) {
  const [name, setName] = useState(contact?.display_name ?? '');
  const [phone, setPhone] = useState(contact?.phone_number ?? '');
  const [email, setEmail] = useState(contact?.email ?? '');
  const [notes, setNotes] = useState(contact?.notes ?? '');
  const [stageId, setStageId] = useState(contact?.stage_id ?? '');
  const [optIn, setOptIn] = useState(contact?.marketing_opt_in ?? false);
  const [tagIds, setTagIds] = useState(contact?.tags.map((tag) => tag.id) ?? []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function save(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError('');
    const fields = { displayName: name, phone, email: email || null, notes: notes || null, stageId: stageId || null, marketingOptIn: optIn };
    try {
      if (contact) {
        await api(token, `/api/contacts/${contact.id}`, { method: 'PATCH', body: fields });
        await api(token, `/api/contacts/${contact.id}/tags`, { method: 'PUT', body: { tagIds } });
      } else await api(token, '/api/contacts', { method: 'POST', body: { ...fields, tagIds } });
      onDone();
    } catch (err) { setError(err instanceof Error ? err.message : 'No se pudo guardar.'); } finally { setBusy(false); }
  }
  async function remove() {
    if (!contact || !window.confirm(`¿Eliminar a ${contact.display_name}? Esta acción no se puede deshacer.`)) return;
    setBusy(true); setError('');
    try { await api(token, `/api/contacts/${contact.id}`, { method: 'DELETE' }); onDone(); }
    catch (err) { setError(err instanceof Error ? err.message : 'No se pudo eliminar.'); } finally { setBusy(false); }
  }

  return <Dialog title={contact ? 'Editar contacto' : 'Nuevo contacto'} onClose={onClose}>
    <form className="crm-form" onSubmit={save}>
      <label>Nombre<input required maxLength={100} value={name} onChange={(event) => setName(event.target.value)} /></label>
      <label>Teléfono (con código de país)<input required inputMode="tel" placeholder="+54 9 11 2233 4455" maxLength={30} value={phone} onChange={(event) => setPhone(event.target.value)} /></label>
      <label>Correo<input type="email" maxLength={254} value={email} onChange={(event) => setEmail(event.target.value)} /></label>
      <label>Etapa del embudo<select value={stageId} onChange={(event) => setStageId(event.target.value)}><option value="">Sin etapa</option>{stages.map((stage) => <option key={stage.id} value={stage.id}>{stage.name}</option>)}</select></label>
      <div className="crm-field"><span>Etiquetas</span><TagPicker tags={tags} selected={tagIds} onChange={setTagIds} /></div>
      <label>Notas<textarea rows={3} maxLength={4000} value={notes} onChange={(event) => setNotes(event.target.value)} /></label>
      <label className="crm-check"><input type="checkbox" checked={optIn} disabled={Boolean(contact?.opted_out_at)} onChange={(event) => setOptIn(event.target.checked)} />Aceptó recibir mensajes de campañas</label>
      {contact?.opted_out_at && <small className="details-hint">Pidió la baja de campañas el {new Date(contact.opted_out_at).toLocaleDateString('es-AR')}.</small>}
      {contact?.opt_in_at && optIn && <small className="details-hint">Consentimiento registrado el {new Date(contact.opt_in_at).toLocaleDateString('es-AR')}.</small>}
      {error && <p role="alert" className="channel-error">{error}</p>}
      <footer>
        {contact && <button type="button" className="channel-danger" disabled={busy} onClick={() => void remove()}>Eliminar</button>}
        <button type="button" className="channel-secondary" onClick={onClose}>Cancelar</button>
        <button type="submit" className="button-primary" disabled={busy}>{busy ? 'Guardando…' : 'Guardar'}</button>
      </footer>
    </form>
  </Dialog>;
}

function ImportDialog({ token, tags, onDone, onClose }: { token: string; tags: Tag[]; onDone: () => void; onClose: () => void }) {
  const [rows, setRows] = useState<string[][] | null>(null);
  const [fileName, setFileName] = useState('');
  const [map, setMap] = useState<ColumnMap>({ name: -1, phone: -1, email: -1, tags: -1 });
  const [extraTags, setExtraTags] = useState<string[]>([]);
  const [optIn, setOptIn] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<{ created: number; updated: number; rejected: number; errors: Array<{ row: number; reason: string }> } | null>(null);
  const header = rows?.[0] ?? [];
  const data = rows?.slice(1) ?? [];

  async function read(file: File | undefined) {
    setError(''); setResult(null);
    if (!file) return;
    if (!/\.(csv|txt)$/i.test(file.name)) { setError('Subí un archivo .csv. En Excel: Archivo → Guardar como → CSV.'); return; }
    if (file.size > 3 * 1024 * 1024) { setError('El archivo supera 3 MB. Dividilo en partes.'); return; }
    const parsed = parseCsv(await file.text());
    if (parsed.length < 2) { setError('El archivo no tiene filas para importar.'); return; }
    if (parsed.length > 5001) { setError('Máximo 5000 contactos por archivo. Dividilo en partes.'); return; }
    setRows(parsed); setFileName(file.name); setMap(guessColumns(parsed[0]!));
  }
  async function submit() {
    if (map.phone < 0) { setError('Elegí la columna del teléfono.'); return; }
    setBusy(true); setError('');
    try {
      setResult(await api(token, '/api/contacts/import', { method: 'POST', body: { rows: toImportRows(data, map), tagIds: extraTags, marketingOptIn: optIn } }));
      onDone();
    } catch (err) { setError(err instanceof Error ? err.message : 'No se pudo importar.'); } finally { setBusy(false); }
  }
  const column = (key: keyof ColumnMap, label: string) => <label>{label}<select value={map[key]} onChange={(event) => setMap({ ...map, [key]: Number(event.target.value) })}>
    <option value={-1}>— No usar —</option>{header.map((name, index) => <option key={index} value={index}>{name || `Columna ${index + 1}`}</option>)}
  </select></label>;

  return <Dialog title="Importar contactos" onClose={onClose} wide>
    {result ? <div className="crm-form">
      <p className="import-result"><strong>{result.created}</strong> nuevos · <strong>{result.updated}</strong> actualizados · <strong>{result.rejected}</strong> descartados</p>
      {result.errors.length > 0 && <details><summary>Ver filas descartadas</summary><ul className="detail-list">{result.errors.map((item) => <li key={item.row}>Fila {item.row + 1}: {item.reason}</li>)}</ul></details>}
      <p className="details-hint">Los contactos que ya existían conservan su nombre y suman las etiquetas nuevas.</p>
      <footer><button type="button" className="button-primary" onClick={onClose}>Listo</button></footer>
    </div> : <div className="crm-form">
      <label className="import-drop">
        <input type="file" accept=".csv,text/csv" onChange={(event) => void read(event.target.files?.[0])} />
        <strong>{fileName || 'Elegí un archivo CSV'}</strong>
        <small>Exportalo desde Excel o Google Sheets. Primera fila con encabezados. El teléfono tiene que incluir el código de país.</small>
      </label>
      {rows && <>
        <p className="details-hint">{data.length} filas encontradas. Indicá qué columna es cada dato:</p>
        <div className="import-map">{column('phone', 'Teléfono')}{column('name', 'Nombre')}{column('email', 'Correo')}{column('tags', 'Etiquetas (separadas por coma)')}</div>
        <div className="import-preview"><table><thead><tr><th>Nombre</th><th>Teléfono</th><th>Correo</th><th>Etiquetas</th></tr></thead>
          <tbody>{toImportRows(data.slice(0, 5), map).map((row, index) => <tr key={index}><td>{row.name}</td><td>{row.phone}</td><td>{row.email}</td><td>{row.tags.join(', ')}</td></tr>)}</tbody></table></div>
        <div className="crm-field"><span>Agregar a todos estas etiquetas</span><TagPicker tags={tags} selected={extraTags} onChange={setExtraTags} /></div>
        <label className="crm-check"><input type="checkbox" checked={optIn} onChange={(event) => setOptIn(event.target.checked)} />Estos contactos aceptaron recibir mensajes de campañas</label>
      </>}
      {error && <p role="alert" className="channel-error">{error}</p>}
      <footer><button type="button" className="channel-secondary" onClick={onClose}>Cancelar</button>
        <button type="button" className="button-primary" disabled={!rows || busy} onClick={() => void submit()}>{busy ? 'Importando…' : `Importar ${data.length || ''}`}</button></footer>
    </div>}
  </Dialog>;
}

export function ContactTable({ contacts, stages, onOpen }: { contacts: Contact[]; stages: Stage[]; onOpen: (contact: Contact) => void }) {
  if (!contacts.length) return <p className="inbox-empty">No hay contactos con estos filtros.</p>;
  const stageOf = (id: string | null) => stages.find((stage) => stage.id === id);
  return <div className="crm-table-wrap"><table className="crm-table">
    <thead><tr><th>Contacto</th><th>Etiquetas</th><th>Etapa</th><th>Origen</th><th>Último mensaje</th></tr></thead>
    <tbody>{contacts.map((contact) => {
      const stage = stageOf(contact.stage_id);
      return <tr key={contact.id} tabIndex={0} onClick={() => onOpen(contact)} onKeyDown={(event) => { if (event.key === 'Enter') onOpen(contact); }}>
        <td><strong>{contact.display_name}</strong><small>{[contact.phone_number, contact.email].filter(Boolean).join(' · ')}</small></td>
        <td><span className="tag-list">{contact.tags.map((tag) => <TagChip key={tag.id} tag={tag} />)}</span></td>
        <td>{stage ? <span className="stage-pill" style={{ '--tag': stage.color } as CSSProperties}>{stage.name}</span> : <span className="details-hint">—</span>}</td>
        <td>{sources[contact.source]}{contact.marketing_opt_in && <span className="optin-badge" title="Aceptó campañas">✓ Campañas</span>}</td>
        <td>{contact.last_message_at ? new Date(contact.last_message_at).toLocaleDateString('es-AR') : <span className="details-hint">—</span>}</td>
      </tr>;
    })}</tbody>
  </table></div>;
}

function Database({ token, tags, stages, refreshMeta }: { token: string; tags: Tag[]; stages: Stage[]; refreshMeta: () => void }) {
  const [search, setSearch] = useState('');
  const [debounced, setDebounced] = useState('');
  const [tag, setTag] = useState('');
  const [stage, setStage] = useState('');
  const [optIn, setOptIn] = useState('');
  const [page, setPage] = useState(0);
  const [data, setData] = useState<{ contacts: Contact[]; total: number } | null>(null);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const [editing, setEditing] = useState<Contact | 'new' | null>(null);
  const [importing, setImporting] = useState(false);
  useEffect(() => { const timer = window.setTimeout(() => { setDebounced(search); setPage(0); }, 300); return () => window.clearTimeout(timer); }, [search]);
  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams({ search: debounced, tag, stage, optIn, limit: String(PAGE), offset: String(page * PAGE) });
    api<{ contacts: Contact[]; total: number }>(token, `/api/contacts?${params}`, { signal: controller.signal })
      .then((result) => { setData(result); setError(''); })
      .catch(() => { if (!controller.signal.aborted) setError('No se pudieron cargar los contactos.'); });
    return () => controller.abort();
  }, [token, debounced, tag, stage, optIn, page, revision]);
  const done = () => { setEditing(null); setRevision((value) => value + 1); refreshMeta(); };
  const pages = data ? Math.max(1, Math.ceil(data.total / PAGE)) : 1;

  return <section className="crm-panel">
    <div className="crm-toolbar">
      <label className="inbox-search"><span className="sr-only">Buscar contacto</span><svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4 4"/></svg><input type="search" placeholder="Buscar por nombre, número o correo" maxLength={100} value={search} onChange={(event) => setSearch(event.target.value)} /></label>
      <label><span className="sr-only">Etiqueta</span><select value={tag} onChange={(event) => { setTag(event.target.value); setPage(0); }}><option value="">Todas las etiquetas</option>{tags.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
      <label><span className="sr-only">Etapa</span><select value={stage} onChange={(event) => { setStage(event.target.value); setPage(0); }}><option value="">Todas las etapas</option><option value="none">Sin etapa</option>{stages.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
      <label><span className="sr-only">Campañas</span><select value={optIn} onChange={(event) => { setOptIn(event.target.value); setPage(0); }}><option value="">Campañas: todos</option><option value="yes">Aceptaron campañas</option><option value="no">Sin consentimiento</option></select></label>
      <div className="crm-toolbar-actions">
        <button type="button" className="channel-secondary" onClick={() => setImporting(true)}>Importar CSV</button>
        <button type="button" className="button-primary" onClick={() => setEditing('new')}>+ Nuevo contacto</button>
      </div>
    </div>
    {error && <p role="alert" className="inbox-error">{error} <button type="button" onClick={() => setRevision((value) => value + 1)}>Reintentar</button></p>}
    {data ? <>
      <p className="crm-count">{data.total} {data.total === 1 ? 'contacto' : 'contactos'}</p>
      <ContactTable contacts={data.contacts} stages={stages} onOpen={setEditing} />
      {pages > 1 && <nav className="inbox-pagination" aria-label="Páginas de contactos"><button type="button" disabled={page === 0} onClick={() => setPage((value) => value - 1)}>Anterior</button><span>Página {page + 1} de {pages}</span><button type="button" disabled={page + 1 >= pages} onClick={() => setPage((value) => value + 1)}>Siguiente</button></nav>}
    </> : !error && <p role="status" className="inbox-empty">Cargando contactos…</p>}
    {editing && <ContactForm token={token} contact={editing === 'new' ? null : editing} tags={tags} stages={stages} onDone={done} onClose={() => setEditing(null)} />}
    {importing && <ImportDialog token={token} tags={tags} onDone={() => { setRevision((value) => value + 1); refreshMeta(); }} onClose={() => setImporting(false)} />}
  </section>;
}

export function Contacts({ token, view, onView }: { token: string; view: ContactsView; onView: (view: ContactsView) => void }) {
  const [tags, setTags] = useState<Tag[]>([]);
  const [stages, setStages] = useState<Stage[]>([]);
  const [meta, setMeta] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    Promise.all([
      api<{ tags: Tag[] }>(token, '/api/tags', { signal: controller.signal }),
      api<{ stages: Stage[] }>(token, '/api/pipeline/stages', { signal: controller.signal }),
    ]).then(([tagData, stageData]) => { setTags(tagData.tags); setStages(stageData.stages); }).catch(() => {});
    return () => controller.abort();
  }, [token, meta]);
  const refreshMeta = () => setMeta((value) => value + 1);
  const tabs: Array<[ContactsView, string]> = [['database', 'Base de datos'], ['pipeline', 'Embudos'], ['tags', 'Etiquetas']];

  return <section className="crm-page" aria-labelledby="contacts-title">
    <header className="crm-header">
      <div><h1 id="contacts-title">Contactos</h1><p>Tu base de clientes con etiquetas y etapas de venta.</p></div>
      <nav className="crm-tabs" aria-label="Secciones de contactos">{tabs.map(([id, label]) => <button key={id} type="button" aria-current={view === id ? 'page' : undefined} onClick={() => onView(id)}>{label}</button>)}</nav>
    </header>
    {view === 'database' && <Database token={token} tags={tags} stages={stages} refreshMeta={refreshMeta} />}
    {view === 'pipeline' && <Pipeline token={token} tags={tags} stages={stages} refreshMeta={refreshMeta} />}
    {view === 'tags' && <TagsManager token={token} tags={tags} refresh={refreshMeta} />}
  </section>;
}
