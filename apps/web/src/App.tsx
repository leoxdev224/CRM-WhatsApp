import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { restoreSession, sessionKey } from './session.js';
import { Inbox } from './Inbox.js';
import type { InboxLine } from './Chat.js';
import { InboxSound } from './InboxSound.js';
import { Channels } from './Channels.js';
import { Platform } from './Platform.js';
import { QuickReplies } from './QuickReplies.js';
import { BrandEditor, BrandMark } from './Branding.js';
import { brandStyle, defaultBrand, getBrand } from './brand.js';
import { Icon } from './Icon.js';
import { Diffusion } from './Diffusion.js';
import { Campaigns } from './Campaigns.js';
import { DailyLeads } from './DailyLeads.js';
import { initials } from './chat-display.js';

function sessionStorageOrNull(): Storage | null {
  try { return typeof window === 'undefined' ? null : window.sessionStorage; } catch { return null; }
}

function hasSavedSession() {
  try { return !!sessionStorageOrNull()?.getItem(sessionKey); } catch { return false; }
}

type View = 'inbox' | 'leads' | 'contacts' | 'channels' | 'quick-replies' | 'diffusion' | 'internal' | 'campaigns' | 'companies' | 'operators' | 'settings';
const operatorBrandPath = '/api/organization/brand';

function useTheme(userId: string) {
  const key = 'crm-theme:' + userId;
  const [mode, setMode] = useState<'dark' | 'light'>(() => {
    if (typeof window === 'undefined') return 'dark';
    try { return window.localStorage.getItem(key) === 'light' ? 'light' : 'dark'; } catch { return 'dark'; }
  });
  function toggle() {
    const next = mode === 'dark' ? 'light' : 'dark';
    setMode(next);
    try { window.localStorage.setItem(key, next); } catch { /* La preferencia queda en esta sesión. */ }
  }
  return { mode, toggle };
}

function ThemeButton({ theme }: { theme: ReturnType<typeof useTheme> }) {
  const title = theme.mode === 'dark' ? 'Activar modo claro' : 'Activar modo oscuro';
  return <button type="button" className="theme-toggle platform-action" title={title} aria-label={title} onClick={theme.toggle}>
    <Icon name={theme.mode === 'dark' ? 'sun' : 'moon'} /><span>{theme.mode === 'dark' ? 'Modo claro' : 'Modo oscuro'}</span>
  </button>;
}

export function Workspace({ token, name, role, userId = name, error, onLogout }: {
  token: string; name: string; role: string; userId?: string; error?: string; onLogout: () => void;
}) {
  const isMaster = role === 'platform_admin';
  const [view, setView] = useState<View>(isMaster ? 'companies' : 'inbox');
  const [brand, setBrand] = useState(defaultBrand);
  const [lines, setLines] = useState<InboxLine[]>();
  const online = lines?.filter(line => line.connection_type === 'whatsapp_web' && line.connection_status === 'connected').length;
  const theme = useTheme(userId);
  useEffect(() => {
    if (isMaster) return;
    const controller = new AbortController();
    void getBrand(operatorBrandPath, token, controller.signal).then(result => {
      if (!controller.signal.aborted) setBrand(result);
    }).catch(() => {});
    async function loadLines() {
      try {
        const res = await fetch('/api/channels', { headers: { Authorization: `Bearer ${token}` }, signal: controller.signal });
        if (!res.ok) throw new Error();
        const data = await res.json() as { channels: InboxLine[] };
        if (!controller.signal.aborted) setLines(data.channels);
      } catch { if (!controller.signal.aborted) setLines(undefined); }
    }
    void loadLines();
    const timer = setInterval(() => void loadLines(), 10_000);
    return () => { clearInterval(timer); controller.abort(); };
  }, [token, isMaster]);

  const navigation: { id: View; label: string; icon: Parameters<typeof Icon>[0]['name'] }[] = isMaster
    ? [{ id: 'companies', label: 'Empresas', icon: 'companies' }, { id: 'operators', label: 'Operadores', icon: 'contacts' },
      { id: 'quick-replies', label: 'Mensajes rápidos', icon: 'quick' }, { id: 'settings', label: 'Ajustes', icon: 'settings' }]
    : [{ id: 'inbox', label: 'Bandeja', icon: 'inbox' }, { id: 'leads', label: 'Leads por día', icon: 'campaigns' }, { id: 'contacts', label: 'Contactos', icon: 'contacts' },
      { id: 'channels', label: 'Canales', icon: 'channels' }, { id: 'quick-replies', label: 'Mensajes rápidos', icon: 'quick' },
      { id: 'diffusion', label: 'Difusión', icon: 'campaigns' }, { id: 'campaigns', label: 'Campañas', icon: 'campaigns' }, { id: 'settings', label: 'Ajustes', icon: 'settings' }];

  return <div className="theme-root app-shell" data-theme={theme.mode} style={brandStyle(brand.color)}>
    <aside className="sidebar">
      <BrandMark brand={brand} />
      <nav className="side-nav" aria-label="Navegación principal">
        {navigation.map(item => <button key={item.id} type="button" aria-current={view === item.id || (view === 'internal' && item.id === 'diffusion') ? 'page' : undefined} onClick={() => setView(item.id)}>
          <Icon name={item.icon} />{item.label}
        </button>)}
      </nav>
      <div className="sidebar-bottom">
        {!isMaster && online !== undefined && <p className="online-lines" data-online={online > 0}><span />{online} {online === 1 ? 'línea conectada' : 'líneas conectadas'}</p>}
        {!isMaster && <InboxSound token={token} />}
        <ThemeButton theme={theme} />
        <details className="profile-menu">
          <summary aria-label={`Menú de ${name}`}><span className="user-avatar" aria-hidden="true">{initials(name)}</span>
            <div><strong>{name}</strong><small>{isMaster ? 'Máster' : 'Operador'}</small></div></summary>
          <div className="profile-popover"><button type="button" onClick={onLogout}>Cerrar sesión</button></div>
        </details>
      </div>
    </aside>
    <main className="workspace">
      {error && <p role="alert" className="global-error workspace-error">{error}</p>}
      {!isMaster && <div className="workspace-content" hidden={view !== 'inbox'}><Inbox token={token} lines={lines} /></div>}
      {!isMaster && view === 'leads' && <DailyLeads token={token} />}
      {view === 'channels' && <Channels token={token} />}
      {view === 'diffusion' && !isMaster && <Diffusion token={token} onOpenInternal={() => setView('internal')} />}
      {view === 'internal' && !isMaster && <div className="workspace-content"><Inbox token={token} lines={lines} onBackToDiffusion={() => setView('diffusion')} /></div>}
      {view === 'quick-replies' && <QuickReplies token={token} master={isMaster} />}
      {isMaster && (view === 'companies' || view === 'operators' || view === 'settings') &&
        <div className="platform-workspace"><Platform key={view} token={token} section={view} /></div>}
      {!isMaster && view === 'settings' && <div className="platform-workspace"><div className="platform">
        <header className="inbox-header"><h1>Ajustes</h1><p>Personalizá la identidad visual de tu empresa.</p></header>
        <BrandEditor token={token} path={operatorBrandPath} onSave={setBrand} />
      </div></div>}
      {!isMaster && view === 'campaigns' && <Campaigns token={token} />}
      {view === 'contacts' && <div className="platform-workspace"><div className="platform">
        <header className="inbox-header"><h1>Contactos</h1></header>
        <section className="platform-section pending-feature">
          <span className="channel-icon"><Icon name="contacts" /></span>
          <h2>Agenda de la empresa</h2>
          <p>Disponible cuando se integre el módulo.</p>
        </section>
      </div></div>}
    </main>
  </div>;
}

export function App() {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [token, setToken] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [role, setRole] = useState('');
  const [userId, setUserId] = useState<string>();
  const loginTheme = useTheme('login');
  const [loginBrand, setLoginBrand] = useState(defaultBrand);
  useEffect(() => {
    const slug = new URLSearchParams(window.location.search).get('empresa');
    if (!slug || !/^[a-z0-9-]{1,64}$/.test(slug)) return;
    const controller = new AbortController();
    void getBrand(`/api/public/brand/${encodeURIComponent(slug)}`, undefined, controller.signal).then(brand => {
      if (!controller.signal.aborted) setLoginBrand(brand);
    }).catch(() => {});
    return () => controller.abort();
  }, []);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [restoring, setRestoring] = useState(hasSavedSession);
  const [restoreError, setRestoreError] = useState(false);
  const [restoreAttempt, setRestoreAttempt] = useState(0);
  useEffect(() => {
    if (new URLSearchParams(window.location.hash.slice(1)).has('invite')) {
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
    }
  }, []);

  useEffect(() => {
    if (!restoring) return;
    const storage = sessionStorageOrNull();
    if (!storage) { setRestoring(false); return; }
    let cancelled = false;
    void restoreSession(storage).then((session) => {
      if (cancelled) return;
      if (session) { setToken(session.token); setName(session.name); setRole(session.role); setUserId(session.userId); }
      setRestoring(false);
    }).catch(() => { if (!cancelled) { setRestoreError(true); setRestoring(false); } });
    return () => { cancelled = true; };
  }, [restoring, restoreAttempt]);

  async function login(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const response = await fetch('/api/auth/login', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }),
      });
      if (!response.ok) throw new Error(response.status === 429 ? 'Demasiados intentos. Intentalo más tarde.' : 'No se pudo iniciar sesión. Revisá tus datos.');
      const data = await response.json() as { token: string; user: { id: string; displayName: string; role: string } };
      try {
        const storage = sessionStorageOrNull();
        if (!storage) throw new Error();
        storage.setItem(sessionKey, data.token);
      }
      catch { setError('No se pudo guardar la sesión en esta pestaña; deberás ingresar de nuevo al recargar.'); }
      setToken(data.token);
      setName(data.user.displayName);
      setRole(data.user.role);
      setUserId(data.user.id);
      setPassword('');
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

  if (token) return <Workspace key={userId ?? name} token={token} name={name} role={role} userId={userId} onLogout={() => void logout()} error={error} />;

  return <main className="theme-root login-page" data-theme={loginTheme.mode} style={brandStyle(loginBrand.color)}>
    <div className="login-theme"><ThemeButton theme={loginTheme} /></div>
    <div className="login-card"><BrandMark brand={loginBrand} />
    {restoring ? <p role="status">Recuperando sesión…</p> : restoreError ? <><p role="alert">No se pudo comprobar la sesión. Revisá la conexión.</p><button type="button" className="button-primary" onClick={() => { setRestoreError(false); setRestoring(true); setRestoreAttempt((value) => value + 1); }}>Reintentar</button></> : <><h1>Bienvenido de nuevo</h1><p className="login-intro">Ingresá para acceder a tu espacio de trabajo.</p>
        <form className="login-form" onSubmit={login}>
          <label>Correo electrónico <input type="email" autoComplete="username" required value={email} onChange={(event) => setEmail(event.target.value)} /></label>
          <label>Contraseña <input type="password" autoComplete="current-password" required value={password} onChange={(event) => setPassword(event.target.value)} /></label>
          <button type="submit" className="button-primary" disabled={busy}>{busy ? 'Ingresando…' : 'Ingresar'}</button>
        </form>
      </>}
      {error && <p role="alert" className="global-error">{error}</p>}
      </div><p className="login-footer">Tu espacio para atender conversaciones</p></main>;
}
