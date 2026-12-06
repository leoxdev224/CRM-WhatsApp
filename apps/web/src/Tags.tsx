import { useState } from 'react';
import type { CSSProperties, FormEvent } from 'react';
import { api, TAG_COLORS, TagChip } from './api.js';
import type { Tag } from './api.js';

function ColorChoices({ name, value, onChange }: { name: string; value: string; onChange: (color: string) => void }) {
  return <fieldset className="color-picker"><legend className="sr-only">Color</legend>{TAG_COLORS.map((color) => <label key={color} style={{ '--tag': color } as CSSProperties}>
    <input type="radio" name={name} checked={value === color} onChange={() => onChange(color)} /><span className="sr-only">{color}</span>
  </label>)}</fieldset>;
}

function TagRow({ token, tag, refresh }: { token: string; tag: Tag; refresh: () => void }) {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(tag.name);
  const [color, setColor] = useState(tag.color);
  const [error, setError] = useState('');
  async function save(event: FormEvent) {
    event.preventDefault(); setError('');
    try { await api(token, `/api/tags/${tag.id}`, { method: 'PATCH', body: { name, color } }); setEditing(false); refresh(); }
    catch (err) { setError(err instanceof Error ? err.message : 'No se pudo guardar.'); }
  }
  async function remove() {
    if (!window.confirm(`¿Eliminar la etiqueta "${tag.name}"? Se quitará de ${tag.contacts ?? 0} contactos.`)) return;
    try { await api(token, `/api/tags/${tag.id}`, { method: 'DELETE' }); refresh(); }
    catch (err) { setError(err instanceof Error ? err.message : 'No se pudo eliminar.'); }
  }
  return <li className="tag-row">
    {editing ? <form className="tag-edit" onSubmit={save}>
      <label><span className="sr-only">Nombre</span><input required maxLength={40} value={name} onChange={(event) => setName(event.target.value)} /></label>
      <ColorChoices name={`color-${tag.id}`} value={color} onChange={setColor} />
      <button type="submit" className="button-primary">Guardar</button>
      <button type="button" className="channel-secondary" onClick={() => { setEditing(false); setName(tag.name); setColor(tag.color); }}>Cancelar</button>
    </form> : <>
      <TagChip tag={tag} />
      <span className="details-hint">{tag.contacts ?? 0} {tag.contacts === 1 ? 'contacto' : 'contactos'}</span>
      <span className="tag-row-actions">
        <button type="button" className="channel-secondary" onClick={() => setEditing(true)}>Editar</button>
        <button type="button" className="channel-danger" onClick={() => void remove()}>Eliminar</button>
      </span>
    </>}
    {error && <p role="alert" className="channel-error">{error}</p>}
  </li>;
}

export function TagsManager({ token, tags, refresh }: { token: string; tags: Tag[]; refresh: () => void }) {
  const [name, setName] = useState('');
  const [color, setColor] = useState(TAG_COLORS[0]!);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function create(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError('');
    try { await api(token, '/api/tags', { method: 'POST', body: { name, color } }); setName(''); refresh(); }
    catch (err) { setError(err instanceof Error ? err.message : 'No se pudo crear.'); } finally { setBusy(false); }
  }
  return <section className="crm-panel">
    <form className="crm-card tag-create" onSubmit={create}>
      <h2>Nueva etiqueta</h2>
      <label><span className="sr-only">Nombre de la etiqueta</span><input required maxLength={40} placeholder="Ej.: VIP, Mayorista, Lista navidad" value={name} onChange={(event) => setName(event.target.value)} /></label>
      <ColorChoices name="new-tag-color" value={color} onChange={setColor} />
      <button type="submit" className="button-primary" disabled={busy || !name.trim()}>Crear etiqueta</button>
      {error && <p role="alert" className="channel-error">{error}</p>}
    </form>
    {tags.length ? <ul className="crm-card tag-rows">{tags.map((tag) => <TagRow key={`${tag.id}-${tag.name}-${tag.color}`} token={token} tag={tag} refresh={refresh} />)}</ul>
      : <p className="inbox-empty">Todavía no hay etiquetas. Usalas para segmentar contactos y filtrar la bandeja.</p>}
  </section>;
}
