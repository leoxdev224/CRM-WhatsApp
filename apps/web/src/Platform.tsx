import { BrandEditor } from './Branding.js';
import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';

type Organization = { id: string; name: string; slug: string; status: string };
type Operator = { id: string; email: string; display_name: string; status: 'active' | 'disabled' };
const base = '/api/platform/organizations';

export function OperatorPassword({ label = 'Contraseña', disabled }: { label?: string; disabled: boolean }) {
  const input = useRef<HTMLInputElement>(null);
  const [feedback, setFeedback] = useState('');
  function generate() {
    if (!input.current) return;
    input.current.value = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
    input.current.type = 'text';
    setFeedback('Contraseña generada.');
  }
  async function copy() {
    const field = input.current;
    if (!field?.value) { setFeedback('Escribí o generá una contraseña.'); return; }
    try {
      await navigator.clipboard.writeText(field.value);
      setFeedback('Contraseña copiada.');
    } catch {
      field.type = 'text';
      field.focus();
      field.select();
      setFeedback('La contraseña está seleccionada. Copiala con el teclado.');
    }
  }
  return <div className="platform-password">
    <label>{label}<input ref={input} type="password" name="password" required minLength={8} maxLength={1024}
      autoComplete="new-password" disabled={disabled} onInput={() => setFeedback('')} /></label>
    <div className="platform-row-actions">
      <button type="button" className="platform-action" disabled={disabled} onClick={generate}>Generar contraseña</button>
      <button type="button" className="platform-action" disabled={disabled} onClick={() => void copy()}>Copiar contraseña</button>
    </div>
    {feedback && <small role="status">{feedback}</small>}
  </div>;
}

export function CreateOperatorForm({ busy, onSubmit }: { busy: boolean; onSubmit: (event: FormEvent<HTMLFormElement>) => void }) {
  return <form className="channel-form platform-operator-form" onSubmit={onSubmit}>
    <label>Nombre del operador<input name="displayName" required maxLength={100} /></label>
    <label>Correo del operador<input name="email" type="email" required maxLength={254} /></label>
    <OperatorPassword disabled={busy} />
    <button className="button-primary" disabled={busy}>Crear operador</button>
  </form>;
}

async function request<Data>(token: string, url: string, init: RequestInit = {}): Promise<Data> {
  const response = await fetch(url, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, ...(init.body ? { 'Content-Type': 'application/json' } : {}) },
  });
  const data = response.status === 204 ? undefined : await response.json();
  if (!response.ok) throw new Error(data?.error ?? 'No se pudo completar la operación.');
  return data as Data;
}

export function Platform({ token, section = 'companies' }: { token: string; section?: 'companies' | 'operators' | 'settings' }) {
  const [organizations, setOrganizations] = useState<Organization[] | null>(null);
  const [selected, setSelected] = useState('');
  const [team, setTeam] = useState<{ operators: Operator[] } | null>(null);
  const [resetting, setResetting] = useState('');
  const [formVersion, setFormVersion] = useState(0);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const orgPath = `${base}/${selected}`;
  const active = organizations?.find(org => org.id === selected);
  const report = (failure: unknown) => setError(failure instanceof Error ? failure.message : 'No se pudo completar la operación.');

  useEffect(() => {
    const controller = new AbortController();
    void request<{ organizations: Organization[] }>(token, base, { signal: controller.signal })
      .then(data => {
        if (controller.signal.aborted) return;
        setOrganizations(data.organizations);
        setSelected(current => data.organizations.some(org => org.id === current) ? current : data.organizations[0]?.id ?? '');
      }).catch(failure => { if (!controller.signal.aborted) report(failure); });
    return () => controller.abort();
  }, [token, revision]);

  useEffect(() => {
    if (!selected || section !== 'operators') return;
    const controller = new AbortController();
    void request<{ operators: Operator[] }>(token, `${orgPath}/operators`, { signal: controller.signal })
      .then(data => { if (!controller.signal.aborted) setTeam(data); })
      .catch(failure => { if (!controller.signal.aborted) report(failure); });
    return () => controller.abort();
  }, [token, selected, orgPath, revision, section]);

  function select(id: string) { setSelected(id); setTeam(null); setResetting(''); setNotice(''); setError(''); }

  async function mutate(action: () => Promise<void>) {
    setBusy(true); setError(''); setNotice('');
    try { await action(); setRevision(value => value + 1); }
    catch (failure) { report(failure); }
    finally { setBusy(false); }
  }

  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const { name, slug } = Object.fromEntries(new FormData(form));
    void mutate(async () => {
      const created = await request<Organization>(token, base, { method: 'POST', body: JSON.stringify({ name, slug }) });
      select(created.id);
      form.reset();
      setNotice('Empresa creada.');
    });
  }

  function createOperator(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const payload = Object.fromEntries(new FormData(event.currentTarget));
    void mutate(async () => {
      await request(token, `${orgPath}/operators`, { method: 'POST', body: JSON.stringify(payload) });
      setFormVersion(version => version + 1);
      setNotice('Operador activo. Ya puede iniciar sesión.');
    });
  }

  function resetPassword(event: FormEvent<HTMLFormElement>, operator: Operator) {
    event.preventDefault();
    const password = new FormData(event.currentTarget).get('password');
    void mutate(async () => {
      await request(token, `${orgPath}/operators/${operator.id}/password`, { method: 'PUT', body: JSON.stringify({ password }) });
      setResetting('');
      setNotice('Contraseña restablecida. Se cerraron las sesiones del operador.');
    });
  }

  function removeCompany(company: Organization) {
    if (!window.confirm(`¿Eliminar ${company.name} del panel? Sus operadores perderán el acceso. Los chats y el historial se conservan.`)) return;
    void mutate(async () => {
      await request(token, `${base}/${company.id}`, { method: 'DELETE' });
      setOrganizations(current => current?.filter(org => org.id !== company.id) ?? []);
      select('');
      setNotice('Empresa eliminada del panel.');
    });
  }

  function removeOperator(operator: Operator) {
    if (!window.confirm(`¿Eliminar a ${operator.display_name} del panel? Sus acciones anteriores seguirán en el historial.`)) return;
    void mutate(async () => {
      await request(token, `${orgPath}/operators/${operator.id}`, { method: 'DELETE' });
      setTeam(current => current && { ...current, operators: current.operators.filter(user => user.id !== operator.id) });
      setNotice('Operador eliminado del panel.');
    });
  }

  return <section className="platform" aria-labelledby="platform-title">
    <header className="inbox-header"><h1 id="platform-title">{section === 'companies' ? 'Empresas' : section === 'operators' ? 'Operadores' : 'Ajustes'}</h1>
      <p>{section === 'companies' ? 'Administrá tus espacios de trabajo y su identidad visual.' : section === 'operators' ? 'Gestioná el acceso y las contraseñas por empresa.' : 'Personalizá la identidad visual de una empresa.'}</p></header>
    {section === 'companies' && <section className="platform-section" aria-labelledby="company-create">
      <h2 id="company-create">Crear empresa</h2>
      <form className="channel-form" onSubmit={create}>
        <label>Nombre<input name="name" required maxLength={100} /></label>
        <label>Identificador<input name="slug" required maxLength={64} pattern="[a-z0-9]+(-[a-z0-9]+)*" placeholder="ej. ventas-norte" /></label>
        <button className="button-primary" disabled={busy}>Crear empresa</button>
      </form>
    </section>}
    <section className="platform-section" aria-labelledby="company-users">
      <h2 id="company-users">{section === 'operators' ? 'Usuarios por empresa' : 'Seleccionar empresa'}</h2>
      {organizations === null && !error && <p role="status">Cargando empresas…</p>}
      {organizations?.length === 0 && <p>No hay empresas registradas.</p>}
      {!!organizations?.length && <div className="platform-company-controls">
        <label className="platform-select">Empresa
          <select value={selected} disabled={busy} onChange={event => select(event.target.value)}>
            {organizations.map(org => <option key={org.id} value={org.id}>{org.name}</option>)}
          </select>
        </label>
        {section === 'companies' && active && <button type="button" className="platform-action platform-action-danger" disabled={busy} onClick={() => removeCompany(active)}>Eliminar empresa</button>}
      </div>}
      {section === 'operators' && active?.status === 'active' && <CreateOperatorForm key={`${selected}-${formVersion}`} busy={busy} onSubmit={createOperator} />}
      {section === 'operators' && selected && !team && !error && <p role="status">Cargando equipo…</p>}
      {section === 'operators' && team && <>
        <h3>Operadores</h3>
        {team.operators.length === 0 ? <p>Todavía no hay operadores.</p> : <ul className="platform-list">
          {team.operators.map(user => <li key={user.id}>
            <div><strong>{user.display_name}</strong><small>{user.email} · {user.status === 'active' ? 'Activo' : 'Desactivado'}</small></div>
            <div className="platform-row-actions">
              <button type="button" className="platform-action" aria-expanded={resetting === user.id} disabled={busy}
                onClick={() => setResetting(current => current === user.id ? '' : user.id)}>Restablecer contraseña</button>
              <button type="button" className="platform-action" disabled={busy} onClick={() => void mutate(async () => {
                const status = user.status === 'active' ? 'disabled' : 'active';
                await request(token, `${orgPath}/operators/${user.id}`, { method: 'PATCH', body: JSON.stringify({ status }) });
                setNotice(status === 'disabled' ? 'Cuenta desactivada.' : 'Cuenta reactivada.');
              })}>{user.status === 'active' ? 'Desactivar' : 'Activar'}</button>
              {user.status === 'disabled' && <button type="button" className="platform-action platform-action-danger" aria-label={`Eliminar a ${user.display_name}`} disabled={busy} onClick={() => removeOperator(user)}>Eliminar</button>}
            </div>
            {resetting === user.id && <form className="platform-reset-form" onSubmit={event => resetPassword(event, user)}>
              <OperatorPassword label="Nueva contraseña" disabled={busy} />
              <button className="button-primary" disabled={busy}>Guardar contraseña</button>
              <button type="button" className="platform-action" disabled={busy} onClick={() => setResetting('')}>Cancelar</button>
            </form>}
          </li>)}
        </ul>}
      </>}
      {notice && <p role="status">{notice}</p>}
      {error && <p role="alert" className="global-error">{error}</p>}
    </section>
    {section !== 'operators' && active && <BrandEditor key={active.id} path={`${orgPath}/brand`} token={token} />}
  </section>;
}
