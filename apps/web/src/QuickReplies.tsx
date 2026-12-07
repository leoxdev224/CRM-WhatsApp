import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { quickReplyRequest } from './quick-replies.js';
import type { QuickReply, QuickReplyInput } from './quick-replies.js';

type Organization = { id: string; name: string };
const organizationsPath = '/api/platform/organizations';

function ReplyDialog({ reply, busy, error, onClose, onSave }: {
  reply: QuickReply | null; busy: boolean; error: string; onClose: () => void; onSave: (data: QuickReplyInput) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    onSave({ name: String(data.get('name')), command: String(data.get('command')), message: String(data.get('message')), active: data.get('active') === 'true' });
  }

  return <dialog ref={dialog} className="channel-dialog quick-dialog" aria-labelledby="quick-dialog-title"
    onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}>
    <h2 id="quick-dialog-title">{reply ? 'Editar comando' : 'Nuevo comando'}</h2>
    <form className="quick-form" onSubmit={submit}>
      <label>Nombre<input name="name" required maxLength={100} defaultValue={reply?.name} /></label>
      <label>Comando<input name="command" required maxLength={64} placeholder="/ejemplo" defaultValue={reply?.command} /></label>
      <label>Mensaje<textarea name="message" required maxLength={4096} rows={6} defaultValue={reply?.message} /></label>
      <label>Estado<select name="active" defaultValue={reply?.active === false ? 'false' : 'true'}>
        <option value="true">Activo</option><option value="false">Inactivo</option>
      </select></label>
      {error && <p className="global-error" role="alert">{error}</p>}
      <div className="platform-row-actions">
        <button className="button-primary" disabled={busy}>Guardar comando</button>
        <button type="button" className="platform-action" disabled={busy} onClick={onClose}>Cancelar</button>
      </div>
    </form>
  </dialog>;
}

export function QuickReplies({ token, master }: { token: string; master: boolean }) {
  const [organizations, setOrganizations] = useState<Organization[] | null>(null);
  const [selected, setSelected] = useState('');
  const [replies, setReplies] = useState<QuickReply[] | null>(null);
  const [editing, setEditing] = useState<{ reply: QuickReply | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [formError, setFormError] = useState('');
  const [revision, setRevision] = useState(0);
  const path = master ? selected && `${organizationsPath}/${selected}/quick-replies` : '/api/quick-replies';
  const describe = (failure: unknown) => failure instanceof Error ? failure.message : 'No se pudo completar la operación.';

  useEffect(() => {
    if (!master) return;
    const controller = new AbortController();
    void quickReplyRequest<{ organizations: Organization[] }>(token, organizationsPath, { signal: controller.signal })
      .then(data => {
        if (controller.signal.aborted) return;
        setOrganizations(data.organizations);
        setSelected(data.organizations[0]?.id ?? '');
      }).catch(failure => { if (!controller.signal.aborted) setError(describe(failure)); });
    return () => controller.abort();
  }, [master, token]);

  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    void quickReplyRequest<{ replies: QuickReply[] }>(token, path, { signal: controller.signal })
      .then(data => { if (!controller.signal.aborted) setReplies(data.replies); })
      .catch(failure => { if (!controller.signal.aborted) setError(describe(failure)); });
    return () => controller.abort();
  }, [path, token, revision]);

  async function save(data: QuickReplyInput) {
    if (!path || !editing || busy) return;
    setBusy(true);
    setFormError('');
    try {
      const id = editing.reply?.id;
      await quickReplyRequest(token, id ? `${path}/${id}` : path, { method: id ? 'PUT' : 'POST', body: JSON.stringify(data) });
      setEditing(null);
      setError('');
      setRevision(value => value + 1);
    } catch (failure) { setFormError(describe(failure)); }
    finally { setBusy(false); }
  }

  async function remove(reply: QuickReply) {
    if (busy || !path || !window.confirm(`¿Eliminar el comando ${reply.command}?`)) return;
    setBusy(true);
    setError('');
    try {
      await quickReplyRequest(token, `${path}/${reply.id}`, { method: 'DELETE' });
      setReplies(current => current?.filter(item => item.id !== reply.id) ?? []);
      setRevision(value => value + 1);
    } catch (failure) { setError(describe(failure)); }
    finally { setBusy(false); }
  }

  function edit(reply: QuickReply | null) {
    setFormError('');
    setEditing({ reply });
  }

  return <section className="platform-workspace">
    <div className="quick-replies">
      <header className="inbox-header quick-heading">
        <h1>Mensajes rápidos</h1>
        <button type="button" className="button-primary" onClick={() => edit(null)} disabled={busy || !path}>Nuevo comando</button>
      </header>
      <section className="platform-section">
        {master && !!organizations?.length && <label className="platform-select">Empresa
          <select value={selected} disabled={busy || Boolean(editing)} onChange={event => {
            setReplies(null);
            setError('');
            setSelected(event.target.value);
          }}>
            {organizations.map(org => <option key={org.id} value={org.id}>{org.name}</option>)}
          </select>
        </label>}
        {master && organizations?.length === 0 && <p>No hay empresas registradas.</p>}
        {error && <p className="global-error" role="alert">{error}</p>}
        {!error && replies === null && (path || (master && organizations === null)) && <p role="status">Cargando comandos…</p>}
        {replies?.length === 0 && <p>Todavía no hay comandos.</p>}
        {!!replies?.length && <div className="quick-table-wrap">
          <table className="quick-table">
            <thead><tr><th scope="col">#</th><th scope="col">Nombre</th><th scope="col">Comando</th><th scope="col">Mensaje</th><th scope="col">Estado</th><th scope="col">Acciones</th></tr></thead>
            <tbody>{replies.map((reply, index) => <tr key={reply.id}>
              <td>{index + 1}</td><th scope="row">{reply.name}</th><td><code>{reply.command}</code></td>
              <td><span className="quick-preview">{reply.message}</span></td>
              <td><span className="quick-status" data-active={reply.active}>{reply.active ? 'Activo' : 'Inactivo'}</span></td>
              <td><div className="platform-row-actions">
                <button type="button" className="platform-action" disabled={busy} onClick={() => edit(reply)} aria-label={`Editar ${reply.command}`}>Editar</button>
                <button type="button" className="platform-action platform-action-danger" disabled={busy} onClick={() => void remove(reply)} aria-label={`Eliminar ${reply.command}`}>Eliminar</button>
              </div></td>
            </tr>)}</tbody>
          </table>
        </div>}
      </section>
      {editing && <ReplyDialog reply={editing.reply} busy={busy} error={formError} onClose={() => setEditing(null)} onSave={data => void save(data)} />}
    </div>
  </section>;
}
