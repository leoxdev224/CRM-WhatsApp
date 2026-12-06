import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { restoreSession, sessionKey } from './session.js';
import { Inbox } from './Inbox.js';
import { Channels } from './Channels.js';
import { Contacts } from './Contacts.js';
import { Campaigns } from './Campaigns.js';
import type { ContactsView } from './Contacts.js';
import { Platform } from './Platform.js';
import { AcceptInvitation } from './AcceptInvitation.js';
import { initials } from './chat-display.js';

function sessionStorageOrNull(): Storage | null {
  try { return typeof window === 'undefined' ? null : window.sessionStorage; } catch { return null; }
}

function hasSavedSession() {
  try { return !!sessionStorageOrNull()?.getItem(sessionKey); } catch { return false; }
}

function readInvitation(): string | null {
  return typeof window === 'undefined' ? null : new URLSearchParams(window.location.hash.slice(1)).get('invite');
}

type View = 'inbox' | 'contacts' | 'campaigns' | 'channels';

function OperatorWorkspace({ token, view }: { token: string; view: View }) {
  const [contactsView, setContactsView] = useState<ContactsView>('database');
  return <>
    <div className="workspace-content" hidden={view !== 'inbox'}><Inbox token={token} visible={view === 'inbox'} /></div>
    {view === 'contacts' && <div className="workspace-scroll"><Contacts token={token} view={contactsView} onView={setContactsView} /></div>}
    {view === 'campaigns' && <div className="workspace-scroll"><Campaigns token={token} /></div>}
    {view === 'channels' && <Channels token={token} />}
  </>;
}

export function Workspace({ token, name, role, error, onLogout }: {
  token: string; name: string; role: string; error?: string; onLogout: () => void;
}) {
  const [view, setView] = useState<View>('inbox');
  const isMaster = role === 'platform_admin';
  return <div className="app-shell">
    <aside className="sidebar">
      <nav className="side-nav" aria-label="Navegación principal">
        {isMaster ? <a href="#platform-title" aria-current="page"><svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M4 20h16M6 20V8l6-4v16M12 10h6v10M8.5 11h1m-1 4h1m5-2h1m-1 4h1"/></svg>Empresas</a> : <>
          <button type="button" aria-current={view === 'inbox' ? 'page' : undefined} onClick={() => setView('inbox')}><svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M3 13 7 5h10l4 8v6H3z"/><path d="M3 13h5l2 3h4l2-3h5"/></svg>Bandeja</button>
          <button type="button" aria-current={view === 'contacts' ? 'page' : undefined} onClick={() => setView('contacts')}><svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="9" cy="8" r="3.2"/><path d="M3.5 19a5.5 5.5 0 0 1 11 0M16 5.2a3 3 0 0 1 0 5.6M17 13.5a5 5 0 0 1 3.5 5"/></svg>Contactos</button>
          <button type="button" aria-current={view === 'campaigns' ? 'page' : undefined} onClick={() => setView('campaigns')}><svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M5 10v5h4l9 4V5l-9 5H5Zm2 5 2 5m11-9h1m-1 4h1"/></svg>Campañas</button>
          <button type="button" aria-current={view === 'channels' ? 'page' : undefined} onClick={() => setView('channels')}><svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M8 3v5m8-5v5M6 8h12v3a6 6 0 0 1-12 0V8Zm6 9v4"/></svg>Canales</button>
        </>}
      </nav>
    </aside>
    <main className="workspace">
      <header className="workspace-top">
        <strong className="top-context">CRM WhatsApp</strong>
        <details className="profile-menu"><summary aria-label={`Menú de ${name}`}><span className="user-avatar" aria-hidden="true">{initials(name)}</span><strong>{name}</strong><span aria-hidden="true">⌄</span></summary>
          <div className="profile-popover"><p>{isMaster ? 'Máster' : 'Operador'}</p><button type="button" onClick={onLogout}>Cerrar sesión</button></div>
        </details>
      </header>
      {error && <p role="alert" className="global-error workspace-error">{error}</p>}
      {isMaster ? <div className="platform-workspace"><Platform token={token} /></div> : <OperatorWorkspace token={token} view={view} />}
    </main>
  </div>;
}

export function App() {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [token, setToken] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [role, setRole] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [restoring, setRestoring] = useState(hasSavedSession);
  const [restoreError, setRestoreError] = useState(false);
  const [restoreAttempt, setRestoreAttempt] = useState(0);
  const [invitation, setInvitation] = useState(readInvitation);

  useEffect(() => {
    if (invitation !== null) window.history.replaceState(null, '', window.location.pathname + window.location.search);
  }, [invitation]);
  useEffect(() => {
    function acceptLink() {
      const next = readInvitation();
      if (next !== null) setInvitation(next);
    }
    window.addEventListener('hashchange', acceptLink);
    return () => window.removeEventListener('hashchange', acceptLink);
  }, []);

  useEffect(() => {
    if (!restoring || invitation !== null) return;
    const storage = sessionStorageOrNull();
    if (!storage) { setRestoring(false); return; }
    let cancelled = false;
    void restoreSession(storage).then((session) => {
      if (cancelled) return;
      if (session) { setToken(session.token); setName(session.name); setRole(session.role); }
      setRestoring(false);
    }).catch(() => { if (!cancelled) { setRestoreError(true); setRestoring(false); } });
    return () => { cancelled = true; };
  }, [restoring, restoreAttempt, invitation]);

  async function login(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const response = await fetch('/api/auth/login', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }),
      });
      if (!response.ok) throw new Error(response.status === 429 ? 'Demasiados intentos. Intentalo más tarde.' : 'No se pudo iniciar sesión. Revisá tus datos.');
      const data = await response.json() as { token: string; user: { displayName: string; role: string } };
      try {
        const storage = sessionStorageOrNull();
        if (!storage) throw new Error();
        storage.setItem(sessionKey, data.token);
      }
      catch { setError('No se pudo guardar la sesión en esta pestaña; deberás ingresar de nuevo al recargar.'); }
      setToken(data.token);
      setName(data.user.displayName);
      setRole(data.user.role);
      setPassword('');
      setNotice('');
    } catch (err) { setError(err instanceof Error ? err.message : 'No se pudo conectar.'); }
    finally { setBusy(false); }
  }

  async function logout() {
    try {
      const response = await fetch('/api/auth/logout', { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
      if (!response.ok && response.status !== 401) throw new Error();
      try { sessionStorageOrNull()?.removeItem(sessionKey); } catch { /* El servidor ya revocó la sesión. */ }
      setToken(null);
      setName('');
      setRole('');
    } catch { setError('No se pudo cerrar la sesión. Intentá nuevamente.'); }
  }

  if (invitation !== null) return <AcceptInvitation key={invitation} token={invitation} onCancel={() => setInvitation(null)} onComplete={() => {
    try {
      const storage = sessionStorageOrNull();
      const previous = token ?? storage?.getItem(sessionKey);
      storage?.removeItem(sessionKey);
      if (previous) void fetch('/api/auth/logout', { method: 'POST', headers: { Authorization: `Bearer ${previous}` } }).catch(() => {});
    } catch { /* La cuenta ya está activada. */ }
    setToken(null);
    setRole('');
    setName('');
    setRestoring(false);
    setInvitation(null);
    setNotice('Cuenta activada. Ingresá con tu correo y contraseña.');
  }} />;
  if (token) return <Workspace token={token} name={name} role={role} onLogout={() => void logout()} error={error} />;

  return <main className="login-page"><div className="login-card"><div className="login-brand"><span className="brand-mark" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none"><path d="M5 5.5h14v10H11l-4.5 3v-3H5z" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round"/><path d="M8 9h8M8 12h5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"/></svg></span><span>CRM WhatsApp</span></div>
    {restoring ? <p role="status">Recuperando sesión…</p> : restoreError ? <><p role="alert">No se pudo comprobar la sesión. Revisá la conexión.</p><button type="button" className="button-primary" onClick={() => { setRestoreError(false); setRestoring(true); setRestoreAttempt((value) => value + 1); }}>Reintentar</button></> : <><h1>Bienvenido de nuevo</h1><p className="login-intro">Ingresá para acceder a tu espacio de trabajo.</p>
        <form className="login-form" onSubmit={login}>
          <label>Correo electrónico <input type="email" autoComplete="username" required value={email} onChange={(event) => setEmail(event.target.value)} /></label>
          <label>Contraseña <input type="password" autoComplete="current-password" required value={password} onChange={(event) => setPassword(event.target.value)} /></label>
          <button type="submit" className="button-primary" disabled={busy}>{busy ? 'Ingresando…' : 'Ingresar'}</button>
        </form>
      </>}
      {notice && <p role="status">{notice}</p>}
      {error && <p role="alert" className="global-error">{error}</p>}
      </div><p className="login-footer">Tu espacio para atender conversaciones</p></main>;
}
