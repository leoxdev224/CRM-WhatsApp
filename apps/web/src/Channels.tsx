import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';

type Channel = {
  id: string;
  phone_number: string | null;
  display_name: string;
  connection_status: string;
  connection_type?: string;
  proxy_label?: string | null;
  proxy_exit_ip?: string | null;
  proxy_sticky_port?: number | null;
  proxy_previous_ip?: string | null;
  proxy_changed_ip?: string | null;
  proxy_ip_changed_at?: string | null;
  reconnects?: number;
  last_error?: string | null;
  next_retry_at?: number | null;
};
type Line = { id: string; name: string };
type Connection = { status: string; qr: string | null; nextRetryAt?: number | null; lastError?: string | null };

const statusLabels: Record<string, string> = {
  connected: 'Conectado', disconnected: 'Desconectado', revoked: 'Desvinculado',
  awaiting_qr: 'Pendiente de vincular', starting: 'Conectando', qr: 'Esperando escaneo',
  qr_expired: 'QR vencido', needs_new_qr: 'Necesita nuevo QR',
  duplicate: 'Número duplicado', duplicate_cleanup_failed: 'Revisión necesaria',
};

function PhoneIcon() {
  return <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><rect x="6.5" y="2.75" width="11" height="18.5" rx="2.5"/><path d="M10 5.75h4m-3 12.5h2"/></svg>;
}

function AdvancedSettings({ channel, token, refresh }: { channel: Channel; token: string; refresh: () => void }) {
  const [proxy, setProxy] = useState('');
  const [stickyPort, setStickyPort] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; error?: boolean } | null>(null);

  async function change(path: 'proxy' | 'disconnect', value: string | null) {
    setBusy(true);
    setMessage(null);
    try {
      const headers = { Authorization: `Bearer ${token}` };
      const options = path === 'proxy'
        ? { method: 'PUT', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ proxyUrl: value, stickyPort: value && stickyPort ? Number(stickyPort) : undefined }) }
        : { method: 'POST', headers };
      const response = await fetch(`/api/channels/${channel.id}/${path}`, options);
      const data = response.status === 204 ? {} : await response.json().catch(() => ({})) as { error?: string };
      if (!response.ok) throw new Error(data.error || 'No se pudo guardar el cambio.');
      if (path === 'proxy') {
        setProxy('');
        setStickyPort('');
      }
      const localOnly = path === 'disconnect' && response.headers.get('X-WhatsApp-Unlink') !== 'remote-requested';
      const text = path === 'disconnect'
        ? localOnly ? 'Desvinculado del CRM. Si todavía aparece en WhatsApp, quitá la sesión desde Dispositivos vinculados en tu teléfono.' : 'WhatsApp desvinculado.'
        : value ? 'Proxy guardado.' : 'Proxy quitado.';
      setMessage({ text });
      refresh();
    } catch (error) {
      setMessage({ text: error instanceof Error ? error.message : 'No se pudo guardar el cambio.', error: true });
    } finally {
      setBusy(false);
    }
  }

  return <details className="channel-advanced">
    <summary>Configuración avanzada</summary>
    <div className="channel-advanced-content">
      <p>{channel.proxy_label ? <>Proxy: {channel.proxy_label} · IP de salida: {channel.proxy_exit_ip ?? 'sin verificar'}</> : 'Sin proxy configurado.'}
        {!!channel.proxy_sticky_port && <> · Sticky de 120 min</>}
        {!!channel.reconnects && <> · Reconexiones: {channel.reconnects}</>}
        {channel.last_error === 'proxy_unavailable' && <> · Proxy sin respuesta</>}
        {channel.next_retry_at && <> · Próximo intento: {new Date(channel.next_retry_at).toLocaleTimeString('es-AR')}</>}
      </p>
      <form className="channel-form" onSubmit={(event) => { event.preventDefault(); if (proxy.trim() && !busy) void change('proxy', proxy.trim()); }}>
        <label>Proxy de la línea<input type="password" autoComplete="off" placeholder="socks5://usuario:clave@host:puerto" maxLength={500} value={proxy} onChange={(event) => setProxy(event.target.value)} /></label>
        <label>Puerto sticky de DataImpulse (opcional)<input
          type="number" min={10000} max={20000} step={1} placeholder={String(channel.proxy_sticky_port ?? 10001)}
          value={stickyPort} onChange={(event) => setStickyPort(event.target.value)} /></label>
        <button type="submit" className="channel-secondary" disabled={busy || !proxy.trim()}>Probar y guardar</button>
        {channel.proxy_label && <button type="button" className="channel-secondary" disabled={busy} onClick={() => { if (window.confirm('¿Quitar el proxy? Esta línea volverá a usar la IP del servidor.')) void change('proxy', null); }}>Quitar proxy</button>}
      </form>
      {channel.connection_status !== 'revoked' && <button type="button" className="channel-danger" disabled={busy} onClick={() => { if (window.confirm(`¿Desvincular ${channel.display_name} de este CRM? Los chats guardados se conservan.`)) void change('disconnect', null); }}>Desvincular WhatsApp</button>}
      {message && <p className={message.error ? 'channel-error' : ''} role={message.error ? 'alert' : 'status'}>{message.text}</p>}
    </div>
  </details>;
}

export function ChannelList({ channels, onPair, settings }: {
  channels: Channel[];
  onPair: (line: Line) => void;
  settings: { token: string; refresh: () => void };
}) {
  return <ul className="channel-cards" aria-label="Líneas de WhatsApp">{channels.map((channel) => {
    const status = channel.connection_status;
    const isExample = channel.connection_type === 'demo';
    const label = !channel.phone_number && status === 'disconnected' ? 'Pendiente de vincular' : statusLabels[status] ?? 'Estado desconocido';
    return <li className="channel-card" key={channel.id}>
      <div className="channel-card-main">
        <span className="channel-icon" data-online={status === 'connected'}><PhoneIcon /></span>
        <div className="channel-identity"><h3>{channel.display_name}</h3><p>{isExample ? 'Línea de ejemplo' : channel.phone_number ?? 'Sin número vinculado'}</p></div>
        <span className="channel-state" data-state={status}><span aria-hidden="true" />{label}</span>
      </div>
      {!isExample && <>
        {channel.proxy_ip_changed_at && channel.proxy_previous_ip && channel.proxy_changed_ip && <p className="channel-ip-alert" role="status">
          Cambió la IP del proxy de <strong>{channel.proxy_previous_ip}</strong> a <strong>{channel.proxy_changed_ip}</strong>
          {' · '}<time dateTime={channel.proxy_ip_changed_at}>{new Date(channel.proxy_ip_changed_at).toLocaleString('es-AR')}</time>
        </p>}
        {status !== 'connected' && <div className="channel-card-actions">
          <button type="button" className="channel-secondary" onClick={() => onPair({ id: channel.id, name: channel.display_name })}>{channel.phone_number && !['needs_new_qr', 'qr_expired'].includes(status) ? 'Reconectar' : 'Vincular por QR'}</button>
        </div>}
        <AdvancedSettings channel={channel} {...settings} />
      </>}
    </li>;
  })}</ul>;
}

function PairingDialog({ initialLine, token, close, refresh }: { initialLine: Line | null; token: string; close: () => void; refresh: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [line, setLine] = useState(initialLine);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [pollId, setPollId] = useState<string | null>(null);
  const [connection, setConnection] = useState<Connection | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  useEffect(() => {
    if (!pollId) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const response = await fetch(`/api/channels/${pollId}/connection`, { headers: { Authorization: `Bearer ${token}` }, signal: controller.signal });
        if (!response.ok) throw new Error();
        const data = await response.json() as Connection;
        if (controller.signal.aborted) return;
        setError('');
        setConnection(data);
        if (['connected', 'duplicate', 'duplicate_cleanup_failed', 'qr_expired', 'needs_new_qr'].includes(data.status) || (data.status === 'disconnected' && !data.nextRetryAt)) {
          setPollId(null);
          refresh();
          return;
        }
      } catch {
        if (controller.signal.aborted) return;
        setError('No pudimos actualizar la conexión. Volveremos a intentar.');
      }
      timer = setTimeout(() => void poll(), 3000);
    }
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [pollId, refresh, token]);

  async function start(event: FormEvent) {
    event.preventDefault();
    if (busy || (!line && !name.trim())) return;
    setBusy(true);
    setError('');
    setConnection(null);
    const headers = { Authorization: `Bearer ${token}` };
    try {
      let currentLine = line;
      if (!currentLine) {
        const displayName = name.trim();
        const response = await fetch('/api/channels', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ displayName }) });
        if (!response.ok) throw new Error('No se pudo crear la línea. Intentá nuevamente.');
        const { id } = await response.json() as { id: string };
        currentLine = { id, name: displayName };
        setLine(currentLine);
        refresh();
      }
      const response = await fetch(`/api/channels/${currentLine.id}/connect`, { method: 'POST', headers });
      if (!response.ok) throw new Error('No se pudo iniciar la conexión. Intentá nuevamente.');
      setPollId(currentLine.id);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'No se pudo iniciar la conexión.');
    } finally {
      setBusy(false);
    }
  }

  const connected = connection?.status === 'connected';
  const scanning = Boolean(pollId);
  const qr = scanning ? connection?.qr : null;
  return <dialog ref={dialog} className="channel-dialog" aria-labelledby="pair-title" onCancel={(event) => { event.preventDefault(); if (!busy) close(); }}>
    <header className="channel-dialog-header">
      <span className="channel-icon" data-online={connected}><PhoneIcon /></span>
      <div><h2 id="pair-title">{connected ? 'WhatsApp vinculado' : 'Vincular WhatsApp'}</h2>{line && <p>{line.name}</p>}</div>
      <button type="button" className="channel-dialog-close" aria-label="Cerrar" disabled={busy} onClick={close}>×</button>
    </header>
    {connected ? <div className="channel-pair-success">
      <p role="status">La línea ya está conectada. Los mensajes nuevos aparecerán en la bandeja de tu empresa.</p>
      <button type="button" className="button-primary" onClick={close}>Listo</button>
    </div> : <>
      {scanning ? <div className="channel-pair-grid">
        <div><h3>Escaneá el código desde tu teléfono</h3><ol>
          <li>Abrí WhatsApp o WhatsApp Business.</li>
          <li>Entrá a <strong>Dispositivos vinculados</strong>.</li>
          <li>Tocá <strong>Vincular un dispositivo</strong> y escaneá el QR.</li>
        </ol></div>
        <div className="channel-qr">{qr ? <img src={qr} alt="Código QR para vincular WhatsApp" /> : <p role="status">{connection?.nextRetryAt ? 'Reintentando la conexión…' : 'Preparando código QR…'}</p>}</div>
      </div> : <form className="channel-pair-form" onSubmit={start}>
        {!line && <label>Nombre de la línea<input required maxLength={100} placeholder="Ej. Ventas o Atención al cliente" value={name} onChange={(event) => setName(event.target.value)} /></label>}
        <button type="submit" className="button-primary" disabled={busy || (!line && !name.trim())}>{busy ? 'Preparando…' : connection || error ? 'Reintentar' : 'Generar QR'}</button>
      </form>}
      {connection?.status === 'qr_expired' && <p className="channel-error" role="alert">QR vencido. Generá uno nuevo para vincular la línea.</p>}
      {connection?.status === 'needs_new_qr' && <p className="channel-error" role="alert">WhatsApp revocó la sesión. Generá un nuevo QR.</p>}
      {connection?.status === 'disconnected' && !scanning && <p className="channel-error" role="alert">La conexión se interrumpió. Podés generar otro QR.</p>}
      {connection?.lastError === 'proxy_unavailable' && <p className="channel-error">La línea no puede conectarse a través del proxy. Revisá Configuración avanzada.</p>}
      {connection?.status === 'duplicate' && <p className="channel-error" role="alert">Este número ya está vinculado a otra línea de tu empresa. Revisá Dispositivos vinculados en WhatsApp.</p>}
      {connection?.status === 'duplicate_cleanup_failed' && <p className="channel-error" role="alert">Este número ya está vinculado. Revisá y desvinculá el dispositivo que se acaba de agregar desde WhatsApp antes de volver a intentar.</p>}
      {error && <p className="channel-error" role="alert">{error}</p>}
      {!scanning && !line && <p className="channel-pair-note">La conexión usa WhatsApp Web mediante una integración no oficial. Podés empezar con un número de prueba.</p>}
    </>}
  </dialog>;
}

export function Channels({ token }: { token: string }) {
  const [channels, setChannels] = useState<Channel[] | null>(null);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const [pairing, setPairing] = useState<{ line: Line | null } | null>(null);
  const refresh = useCallback(() => setRevision((value) => value + 1), []);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const response = await fetch('/api/channels', { headers: { Authorization: `Bearer ${token}` }, signal: controller.signal });
        if (!response.ok) throw new Error();
        const data = await response.json() as { channels: Channel[] };
        if (controller.signal.aborted) return;
        setChannels(data.channels);
        setError('');
      } catch {
        if (controller.signal.aborted) return;
        setError('No se pudo actualizar el estado de las líneas.');
      }
      timer = setTimeout(() => void load(), 10000);
    }
    void load();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [revision, token]);

  const lines = channels?.filter((channel) => channel.connection_type === 'whatsapp_web') ?? [];
  const connected = lines.filter((channel) => channel.connection_status === 'connected').length;
  return <section className="channel-settings" aria-labelledby="channel-settings-title">
    <div className="channel-settings-content">
      <header className="channel-overview">
        <span className="channel-overview-icon"><PhoneIcon /></span>
        <div><h1 id="channel-settings-title">WhatsApp de tu empresa</h1><p>Vinculá tus números por QR para recibir y responder mensajes en la bandeja.</p></div>
        <button type="button" className="button-primary" disabled={!channels} onClick={() => setPairing({ line: null })}><span aria-hidden="true">＋</span> Vincular WhatsApp</button>
      </header>
      <div className="channel-list-heading"><h2>Tus líneas</h2>{lines.length > 0 && <p>{connected} de {lines.length} {lines.length === 1 ? 'conectada' : 'conectadas'}</p>}</div>
      {error && <p className="channel-error" role="alert">{error} <button type="button" className="channel-secondary" onClick={refresh}>Reintentar</button></p>}
      {!channels && !error && <p role="status">Cargando líneas…</p>}
      {channels?.length === 0 && <div className="channel-empty"><span className="channel-icon"><PhoneIcon /></span><h3>Vinculá tu primera línea</h3><p>Usá el teléfono del negocio para escanear el código QR.</p></div>}
      {!!channels?.length && <ChannelList channels={channels} settings={{ token, refresh }} onPair={(line) => setPairing({ line })} />}
      {pairing && <PairingDialog initialLine={pairing.line} token={token} close={() => setPairing(null)} refresh={refresh} />}
    </div>
  </section>;
}
