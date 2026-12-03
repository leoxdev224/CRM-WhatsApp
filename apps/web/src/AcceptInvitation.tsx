import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';

type InvitationDetails = { organization: string; email: string };
const unavailable = 'La invitación ya no está disponible. Pedí un enlace nuevo.';

export function InvitationForm({ details, busy, onSubmit }: {
  details: InvitationDetails; busy: boolean; onSubmit: (event: FormEvent<HTMLFormElement>) => void;
}) {
  return <>
    <h1>Activá tu cuenta</h1>
    <p className="login-intro">{details.organization} · {details.email}</p>
    <form className="login-form" onSubmit={onSubmit}>
      <label>Nombre<input name="displayName" autoComplete="name" maxLength={100} required /></label>
      <label>Contraseña<input name="password" type="password" autoComplete="new-password" minLength={12} maxLength={1024} required aria-describedby="invitation-password" /></label>
      <small id="invitation-password">Mínimo 12 caracteres.</small>
      <button type="submit" className="button-primary" disabled={busy}>{busy ? 'Activando…' : 'Activar cuenta'}</button>
    </form>
  </>;
}

export function AcceptInvitation({ token, onComplete, onCancel }: {
  token: string; onComplete: () => void; onCancel: () => void;
}) {
  const [details, setDetails] = useState<InvitationDetails | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    void fetch('/api/invitations/start', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }), signal: controller.signal,
    }).then(async response => {
      if (!response.ok) throw new Error(response.status === 410 ? unavailable : 'No se pudo cargar la invitación.');
      const data = await response.json() as InvitationDetails;
      if (!controller.signal.aborted) setDetails(data);
    }).catch(failure => { if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : 'No se pudo cargar la invitación.'); });
    return () => controller.abort();
  }, [token]);

  async function activate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = Object.fromEntries(new FormData(event.currentTarget));
    setBusy(true); setError('');
    try {
      const response = await fetch('/api/invitations/accept', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...fields, token }),
      });
      if (response.status === 410) { setDetails(null); throw new Error(unavailable); }
      if (!response.ok) throw new Error((await response.json()).error ?? 'No se pudo activar la cuenta.');
      onComplete();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'No se pudo activar la cuenta.');
    } finally { setBusy(false); }
  }

  return <main className="login-page"><div className="login-card">
    {details ? <InvitationForm details={details} busy={busy} onSubmit={activate} />
      : <><h1>Invitación al CRM</h1>{!error && <p role="status">Cargando invitación…</p>}</>}
    {error && <p role="alert" className="global-error">{error}</p>}
    {!details && error && <button type="button" className="platform-action" onClick={onCancel}>Volver al inicio de sesión</button>}
  </div></main>;
}
