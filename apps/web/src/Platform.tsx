import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';

type Organization = { id: string; name: string; slug: string; status: string };
type Operator = { id: string; email: string; display_name: string; status: 'active' | 'disabled' };
type Invitation = { id: string; email: string; status: 'pending' | 'accepted' | 'expired' | 'revoked'; expires_at: string };
const base = '/api/platform/organizations';
const statuses = { pending: 'Pendiente', accepted: 'Aceptada', expired: 'Vencida', revoked: 'Revocada' };

async function request<Data>(token: string, url: string, init: RequestInit = {}): Promise<Data> {
  const response = await fetch(url, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, ...(init.body ? { 'Content-Type': 'application/json' } : {}) },
  });
  const data = response.status === 204 ? undefined : await response.json();
  if (!response.ok) throw new Error(data?.error ?? 'No se pudo completar la operación.');
  return data as Data;
}

export function Platform({ token }: { token: string }) {
  const [organizations, setOrganizations] = useState<Organization[] | null>(null);
  const [selected, setSelected] = useState('');
  const [team, setTeam] = useState<{ operators: Operator[]; invitations: Invitation[] } | null>(null);
  const [link, setLink] = useState('');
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
    if (!selected) return;
    const controller = new AbortController();
    const options = { signal: controller.signal };
    void Promise.all([
      request<{ operators: Operator[] }>(token, `${orgPath}/operators`, options),
      request<{ invitations: Invitation[] }>(token, `${orgPath}/invitations`, options),
    ]).then(([users, invitations]) => {
      if (!controller.signal.aborted) setTeam({ ...users, ...invitations });
    }).catch(failure => { if (!controller.signal.aborted) report(failure); });
    return () => controller.abort();
  }, [token, selected, orgPath, revision]);

  function select(id: string) { setSelected(id); setTeam(null); setLink(''); setNotice(''); setError(''); }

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

  function invite(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const email = new FormData(form).get('email');
    setLink('');
    void mutate(async () => {
      const issued = await request<{ token: string }>(token, `${orgPath}/invitations`, { method: 'POST', body: JSON.stringify({ email }) });
      setLink(new URL(`/#invite=${encodeURIComponent(issued.token)}`, window.location.origin).href);
      form.reset();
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
    <header className="inbox-header"><h1 id="platform-title">Empresas</h1></header>
    <section className="platform-section" aria-labelledby="company-create">
      <h2 id="company-create">Crear empresa</h2>
      <form className="channel-form" onSubmit={create}>
        <label>Nombre<input name="name" required maxLength={100} /></label>
        <label>Identificador<input name="slug" required maxLength={64} pattern="[a-z0-9]+(-[a-z0-9]+)*" placeholder="ej. ventas-norte" /></label>
        <button className="button-primary" disabled={busy}>Crear empresa</button>
      </form>
    </section>
    <section className="platform-section" aria-labelledby="company-users">
      <h2 id="company-users">Usuarios por empresa</h2>
      {organizations === null && !error && <p role="status">Cargando empresas…</p>}
      {organizations?.length === 0 && <p>No hay empresas registradas.</p>}
      {!!organizations?.length && <div className="platform-company-controls">
        <label className="platform-select">Empresa
          <select value={selected} disabled={busy} onChange={event => select(event.target.value)}>
            {organizations.map(org => <option key={org.id} value={org.id}>{org.name}</option>)}
          </select>
        </label>
        {active && <button type="button" className="platform-action platform-action-danger" disabled={busy} onClick={() => removeCompany(active)}>Eliminar empresa</button>}
      </div>}
      {active?.status === 'active' && <form className="channel-form" onSubmit={invite}>
        <label>Correo del operador<input name="email" type="email" required maxLength={254} /></label>
        <button className="button-primary" disabled={busy}>Generar invitación</button>
      </form>}
      {link && <div className="channel-form">
        <label>Enlace de un solo uso, válido por 24 horas<input readOnly value={link} onFocus={event => event.currentTarget.select()} /></label>
        <button type="button" className="button-primary" onClick={() => {
          if (!navigator.clipboard) { setNotice('Seleccioná el enlace para copiarlo.'); return; }
          void navigator.clipboard.writeText(link).then(() => setNotice('Enlace copiado.'))
            .catch(() => setNotice('Seleccioná el enlace para copiarlo.'));
        }}>Copiar enlace</button>
      </div>}
      {selected && !team && !error && <p role="status">Cargando equipo…</p>}
      {team && <>
        <h3>Operadores</h3>
        {team.operators.length === 0 ? <p>Todavía no hay operadores.</p> : <ul className="platform-list">
          {team.operators.map(user => <li key={user.id}>
            <div><strong>{user.display_name}</strong><small>{user.email} · {user.status === 'active' ? 'Activo' : 'Desactivado'}</small></div>
            <div className="platform-row-actions">
              <button type="button" className="platform-action" disabled={busy} onClick={() => void mutate(async () => {
                const status = user.status === 'active' ? 'disabled' : 'active';
                await request(token, `${orgPath}/operators/${user.id}`, { method: 'PATCH', body: JSON.stringify({ status }) });
                setNotice(status === 'disabled' ? 'Cuenta desactivada.' : 'Cuenta reactivada.');
              })}>{user.status === 'active' ? 'Desactivar' : 'Reactivar'}</button>
              {user.status === 'disabled' && <button type="button" className="platform-action platform-action-danger" aria-label={`Eliminar a ${user.display_name}`} disabled={busy} onClick={() => removeOperator(user)}>Eliminar</button>}
            </div>
          </li>)}
        </ul>}
        <h3>Invitaciones</h3>
        {team.invitations.length === 0 ? <p>Todavía no hay invitaciones.</p> : <ul className="platform-list">
          {team.invitations.map(invitation => <li key={invitation.id}>
            <div><strong>{invitation.email}</strong><small>{statuses[invitation.status]} · Vence {new Date(invitation.expires_at).toLocaleString()}</small></div>
            {invitation.status === 'pending' && <button type="button" className="platform-action" disabled={busy}
              onClick={() => void mutate(async () => {
                await request(token, `${orgPath}/invitations/${invitation.id}/revoke`, { method: 'POST' });
                setLink(''); setNotice('Invitación revocada.');
              })}>Revocar</button>}
          </li>)}
        </ul>}
      </>}
      {notice && <p role="status">{notice}</p>}
      {error && <p role="alert" className="global-error">{error}</p>}
    </section>
  </section>;
}
