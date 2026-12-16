import { Icon } from './Icon.js';
import { summarizeConversations } from './conversation-summary.js';
import { useCallback, useEffect, useState } from 'react';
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
  proxy_country_code?: string | null;
  proxy_ready?: boolean;
  can_resume?: boolean;
  linked_account?: boolean;
  proxy_previous_ip?: string | null;
  proxy_changed_ip?: string | null;
  proxy_ip_changed_at?: string | null;
  reconnects?: number;
  last_error?: string | null;
  next_retry_at?: number | null;
};
type ProxyProof = { exitIp: string; countryCode?: string; sharedIp?: boolean };
type Line = { id: string; name: string; proxy?: ProxyProof; linked?: boolean; resume?: boolean; port?: number };
type Connection = { status: string; qr: string | null; exitIp?: string | null; countryCode?: string; nextRetryAt?: number | null; lastError?: string | null };
const regions = new Intl.DisplayNames(['es-AR'], { type: 'region' });
const channelProxyPort = (channel: Channel) => channel.proxy_sticky_port ?? channel.proxy_label?.match(/:([0-9]+)$/)?.[1];

const statusLabels: Record<string, string> = {
  connected: 'Conectada', disconnected: 'Desconectado', revoked: 'Desvinculado',
  awaiting_qr: 'Pendiente de vincular', starting: 'Conectando', qr: 'Esperando escaneo',
  qr_expired: 'QR vencido', needs_new_qr: 'Necesita nuevo QR',
  duplicate: 'Número duplicado', duplicate_cleanup_failed: 'Revisión necesaria',
};

function PhoneIcon() {
  return <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><rect x="6.5" y="2.75" width="11" height="18.5" rx="2.5"/><path d="M10 5.75h4m-3 12.5h2"/></svg>;
}

function AdvancedSettings({ channel }: { channel: Channel }) {
  return <details className="channel-advanced">
    <summary>Configuración avanzada</summary>
    <div className="channel-advanced-content">
      {channel.proxy_label ? <>
        <p>Proxy: {channel.proxy_label}</p>
        <p>{channel.proxy_sticky_port ? 'Puerto sticky' : 'Puerto SOCKS5'}: {channelProxyPort(channel) ?? 'Sin configurar'}</p>
        <p>IP actual: {channel.proxy_exit_ip ?? 'Sin verificar'}{channel.proxy_country_code && <> · {regions.of(channel.proxy_country_code)}</>}</p>
      </> : <p>Sin proxy configurado.</p>}
      {!!channel.reconnects && <p>Reconexiones: {channel.reconnects}</p>}
      {channel.last_error === 'proxy_unavailable' && <p className="channel-error">El proxy no responde.</p>}
      {channel.next_retry_at && <p>Próximo intento: {new Date(channel.next_retry_at).toLocaleTimeString('es-AR')}</p>}
    </div>
  </details>;
}

function ChannelActions({ channel, onPair, token, refresh }: {
  channel: Channel; onPair: (line: Line) => void; token: string; refresh: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean } | null>(null);
  const status = channel.connection_status;
  const linked = channel.linked_account ?? Boolean(channel.phone_number);
  const proxy = channel.proxy_ready && channel.proxy_exit_ip
    ? { exitIp: channel.proxy_exit_ip, countryCode: channel.proxy_country_code ?? undefined } : undefined;
  const resume = ['starting', 'qr'].includes(status);
  const canReconnect = Boolean(proxy && linked && channel.can_resume && status === 'disconnected');

  async function reconnect() {
    setBusy(true);
    setFeedback(null);
    try {
      const response = await fetch(`/api/channels/${channel.id}/connect`, {
        method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ resumeOnly: true }),
      });
      if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || 'No se pudo reconectar la sesión.');
    } catch (failure) {
      setFeedback({ text: failure instanceof Error ? failure.message : 'No se pudo reconectar la sesión.', error: true });
    } finally { refresh(); setBusy(false); }
  }

  async function changeLine() {
    const confirmation = linked
      ? `¿Desvincular ${channel.display_name} del CRM? Los chats guardados se conservan.`
      : `¿Quitar ${channel.display_name} de Canales? Si tiene chats, seguirán disponibles en la Bandeja.`;
    if (!window.confirm(confirmation)) return;
    setBusy(true);
    setFeedback(null);
    try {
      const base = `/api/channels/${channel.id}`;
      const response = await fetch(linked ? base + '/disconnect' : base, {
        method: linked ? 'POST' : 'DELETE', headers: { Authorization: `Bearer ${token}` },
      });
      if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || 'No se pudo actualizar la línea.');
      if (linked) setFeedback({
        text: response.headers.get('X-WhatsApp-Unlink') === 'remote-requested'
          ? 'WhatsApp desvinculado.'
          : 'Desvinculado del CRM. Si la sesión sigue en WhatsApp, quitála desde Dispositivos vinculados en tu teléfono.',
      });
      refresh();
    } catch (failure) {
      setFeedback({ text: failure instanceof Error ? failure.message : 'No se pudo actualizar la línea.', error: true });
    } finally { setBusy(false); }
  }

  return <div className="channel-card-actions channel-actions">
    {canReconnect ? <button type="button" className="channel-secondary" disabled={busy} onClick={() => void reconnect()}>
      {busy ? 'Reconectando…' : 'Reconectar sesión'}
    </button> : status !== 'connected' && !(status === 'starting' && linked && channel.can_resume) && (!linked || proxy) && <button type="button" className="channel-secondary" disabled={busy}
      onClick={() => onPair({ id: channel.id, name: channel.display_name, proxy, linked, resume, port: channel.proxy_sticky_port ?? undefined })}>
      {resume ? 'Ver QR' : 'Vincular por QR'}
    </button>}
    <button type="button" className="channel-danger" disabled={busy || (!linked && resume)} onClick={() => void changeLine()}>
      {linked ? 'Desvincular WhatsApp' : 'Quitar línea'}
    </button>
    {linked && !proxy && status !== 'connected' && <p className="channel-error">Desvinculá la línea para configurar un proxy probado y volver a vincularla.</p>}
    {feedback && <p className={feedback.error ? 'channel-error' : ''} role={feedback.error ? 'alert' : 'status'}>{feedback.text}</p>}
  </div>;
}

export function ChannelList({ channels, onPair, settings, counts }: {
  channels: Channel[];
  onPair: (line: Line) => void;
  settings: { token: string; refresh: () => void };
  counts?: Record<string, number>;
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
        <dl className="channel-metrics">
          <div><dt>Puerto</dt><dd>{channelProxyPort(channel) ?? '—'}</dd></div>
          <div><dt>IP actual</dt><dd>{channel.proxy_exit_ip ?? '—'}</dd></div>
          <div><dt>Chats hoy</dt><dd>{counts?.[channel.id] ?? (counts ? 0 : '—')}</dd></div>
        </dl>
        {channel.proxy_ip_changed_at && channel.proxy_previous_ip && channel.proxy_changed_ip && <p className="channel-ip-alert" role="status">
          Cambió la IP del proxy de <strong>{channel.proxy_previous_ip}</strong> a <strong>{channel.proxy_changed_ip}</strong>
          {' · '}<time dateTime={channel.proxy_ip_changed_at}>{new Date(channel.proxy_ip_changed_at).toLocaleString('es-AR')}</time>
        </p>}
        <ChannelActions channel={channel} onPair={onPair} {...settings} />
        <AdvancedSettings channel={channel} />
      </>}
    </li>;
  })}</ul>;
}

function PairingDialog({ initialLine, token, close, refresh }: { initialLine: Line | null; token: string; close: () => void; refresh: () => void }) {
  const [line, setLine] = useState(initialLine);
  const [step, setStep] = useState(initialLine?.proxy ? 3 : initialLine ? 2 : 1);
  const [name, setName] = useState(initialLine?.name ?? '');
  const [proxyUrl, setProxyUrl] = useState('');
  const [port, setPort] = useState(initialLine?.port?.toString() ?? '');
  const [proxyType, setProxyType] = useState('dataimpulse');
  const [proof, setProof] = useState(initialLine?.proxy);
  const [busy, setBusy] = useState(false);
  const [pollId, setPollId] = useState(initialLine?.resume && initialLine.proxy ? initialLine.id : null);
  const [connection, setConnection] = useState<Connection | null>(null);
  const [error, setError] = useState('');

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
        if (['connected', 'duplicate', 'duplicate_cleanup_failed', 'qr_expired', 'needs_new_qr'].includes(data.status) ||
            (data.status === 'disconnected' && !data.nextRetryAt)) {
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

  const sticky = proxyType === 'dataimpulse';
  const canTestProxy = !busy && Boolean(proxyUrl.trim()) && (!sticky || Boolean(port));

  async function testProxy(event: FormEvent) {
    event.preventDefault();
    if (!canTestProxy) return;
    setBusy(true);
    setError('');
    try {
      const response = await fetch(line ? `/api/channels/${line.id}/proxy` : '/api/channels', {
        method: line ? 'PUT' : 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ displayName: name.trim(), proxyUrl: proxyUrl.trim(), stickyPort: sticky ? Number(port) : undefined }),
      });
      const data = await response.json().catch(() => ({})) as { id?: string; proxy?: ProxyProof; error?: string };
      if (!response.ok || !data.proxy) throw new Error(data.error || 'No se pudo probar el proxy.');
      if (!line && !data.id) throw new Error('No se pudo crear la línea.');
      setLine({ id: line?.id ?? data.id!, name: name.trim(), port: sticky ? Number(port) : undefined, proxy: data.proxy });
      setProof(data.proxy);
      setProxyUrl('');
      setStep(3);
      refresh();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'No se pudo probar el proxy.');
    } finally { setBusy(false); }
  }

  async function start() {
    if (!line || !proof || busy) return;
    setBusy(true);
    setError('');
    setConnection(null);
    try {
      const response = await fetch(`/api/channels/${line.id}/connect`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
      if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || 'No se pudo iniciar la conexión.');
      setPollId(line.id);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'No se pudo iniciar la conexión.');
    } finally { setBusy(false); }
  }

  const connected = connection?.status === 'connected';
  const scanning = Boolean(pollId);
  const qr = scanning ? connection?.qr : null;
  const country = connection?.countryCode ?? proof?.countryCode;
  return <section className="platform-section channel-wizard" aria-labelledby="pair-title">
    <header className="channel-dialog-header">
      <span className="channel-icon" data-online={connected}><PhoneIcon /></span>
      <div><h2 id="pair-title">{connected ? 'WhatsApp vinculado' : 'Vincular WhatsApp'}</h2>{line && <p>{line.name}</p>}</div>
      <button type="button" className="channel-dialog-close" aria-label="Cerrar" disabled={busy} onClick={close}><Icon name="close" /></button>
    </header>
    {connected ? <div className="channel-pair-success">
      <p role="status">La línea ya está conectada. Los mensajes nuevos aparecerán en la bandeja de tu empresa.</p>
      <button type="button" className="button-primary" onClick={close}>Listo</button>
    </div> : <>
      <ol className="channel-steps" aria-label="Pasos de vinculación">
        {['Nombre', 'Proxy', 'Código QR'].map((label, index) => <li key={label} data-complete={step > index + 1} aria-current={step === index + 1 ? 'step' : undefined}>
          <span>{step > index + 1 ? <Icon name="check" /> : index + 1}</span>{label}</li>)}
      </ol>
      {step === 1 && <form className="channel-pair-form" onSubmit={event => {
        event.preventDefault();
        if (name.trim()) { setError(''); setStep(2); }
      }}>
        <label>Nombre de la línea<input required maxLength={100} placeholder="Ej. Ventas" value={name} onChange={event => setName(event.target.value)} /></label>
        <button type="submit" className="button-primary" disabled={!name.trim()}>Continuar</button>
      </form>}
      {step === 2 && <form className="channel-pair-form channel-proxy-step" onSubmit={testProxy}>
        <label>Tipo de proxy<select value={proxyType} disabled={busy} onChange={event => {
          setProxyType(event.target.value);
          setProxyUrl('');
          setError('');
        }}>
          <option value="dataimpulse">DataImpulse sticky</option>
          <option value="custom">SOCKS5 personalizado</option>
        </select></label>
        <label>{sticky ? 'Proxy SOCKS5 de DataImpulse' : 'IP:puerto:usuario:contraseña'}<input type="password" autoComplete="off" required maxLength={500}
          placeholder={sticky ? 'socks5://usuario:clave@gw.dataimpulse.com:824' : 'IP:5542:usuario:contraseña'} value={proxyUrl} onChange={event => setProxyUrl(event.target.value)} /></label>
        {sticky && <label>Puerto sticky<input type="number" required min={10000} max={20000} step={1}
          value={port} onChange={event => setPort(event.target.value)} /></label>}
        <div className="channel-step-actions">
          <button type="button" className="channel-secondary" disabled={busy} onClick={() => {
            setError('');
            if (line?.proxy) { setProof(line.proxy); setStep(3); }
            else if (line) close();
            else setStep(1);
          }}>Atrás</button>
          <button type="submit" className="button-primary" disabled={!canTestProxy}>{busy ? 'Probando…' : 'Probar proxy'}</button>
        </div>
      </form>}
      {step === 3 && proof && <>
        <p className="channel-proxy-result" role="status">
          {busy || scanning ? 'Conectando por IP ' : 'Proxy funcionando · IP de salida '}<strong>{connection?.exitIp ?? proof.exitIp}</strong>
          {country && <> · {regions.of(country)}</>}{proof.sharedIp === false && <> · No la usa otra línea</>}
        </p>
        {proof.sharedIp && <p className="channel-ip-alert" role="alert">La IP probada coincide con la de otra línea. Podés probar otro proxy.</p>}
        {scanning ? <div className="channel-pair-grid">
          <div><h3>Escaneá el código desde tu teléfono</h3><ol>
            <li>Abrí WhatsApp o WhatsApp Business.</li>
            <li>Entrá a <strong>Dispositivos vinculados</strong>.</li>
            <li>Tocá <strong>Vincular un dispositivo</strong> y escaneá el QR.</li>
          </ol></div>
          <div className="channel-qr">{qr ? <img src={qr} alt="Código QR para vincular WhatsApp" /> : <p role="status">{connection?.nextRetryAt ? 'Reintentando la conexión…' : 'Preparando código QR…'}</p>}</div>
        </div> : <div className="channel-step-actions">
          {!line?.linked && <button type="button" className="channel-secondary" disabled={busy} onClick={() => {
            setProof(undefined);
            setError('');
            setStep(2);
          }}>Cambiar proxy</button>}
          <button type="button" className="button-primary" disabled={busy} onClick={() => void start()}>
            {busy ? 'Conectando…' : connection || error ? 'Reintentar' : 'Generar QR'}
          </button>
        </div>}
      </>}
      {connection?.status === 'qr_expired' && <p className="channel-error" role="alert">QR vencido. Generá uno nuevo para vincular la línea.</p>}
      {connection?.status === 'needs_new_qr' && <p className="channel-error" role="alert">WhatsApp revocó la sesión. Generá un nuevo QR.</p>}
      {connection?.status === 'disconnected' && !scanning && <p className="channel-error" role="alert">La conexión se interrumpió. Podés generar otro QR.</p>}
      {connection?.status === 'duplicate' && <p className="channel-error" role="alert">Este número ya está vinculado a otra línea de tu empresa.</p>}
      {connection?.status === 'duplicate_cleanup_failed' && <p className="channel-error" role="alert">Revisá y desvinculá el dispositivo desde WhatsApp antes de volver a intentar.</p>}
      {error && <p className="channel-error" role="alert">{error}</p>}
    </>}
  </section>;
}

export function Channels({ token }: { token: string }) {
  const [channels, setChannels] = useState<Channel[] | null>(null);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const [pairing, setPairing] = useState<{ line: Line | null } | null>(null);
  const [today, setToday] = useState<Record<string, number>>();
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const dayKey = (date: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' }).format(date);
    async function load() {
      const counts: Record<string, number> = {};
      const current = dayKey(new Date());
      try {
        await summarizeConversations(token, new URLSearchParams(), controller.signal, chat => {
          if (!chat.last_message_at || dayKey(new Date(chat.last_message_at)) !== current) return false;
          counts[chat.channel_account_id] = (counts[chat.channel_account_id] ?? 0) + 1;
          return true;
        });
        if (!controller.signal.aborted) setToday(counts);
      } catch { if (!controller.signal.aborted) setToday(undefined); }
      finally { if (!controller.signal.aborted) timer = setTimeout(() => void load(), 30_000); }
    }
    void load();
    return () => { clearTimeout(timer); controller.abort(); };
  }, [token]);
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
        <div><h1 id="channel-settings-title">Canales</h1><p>Cada línea se conecta por su propio proxy antes de escanear el QR.</p></div>
        <button type="button" className="button-primary" disabled={!channels} onClick={() => setPairing({ line: null })}><Icon name="plus" /> Vincular WhatsApp</button>
      </header>
      <div className="channel-columns">
      {pairing ? <PairingDialog key={pairing.line?.id ?? 'new'} initialLine={pairing.line} token={token} close={() => setPairing(null)} refresh={refresh} />
        : <section className="platform-section channel-wizard pending-feature">
          <span className="channel-icon"><Icon name="channels" /></span>
          <h2>Vincular una línea</h2>
          <p>Prepará el nombre, el proxy y el teléfono para escanear el QR.</p>
        </section>}
      <div>
      <div className="channel-list-heading"><h2>Tus líneas</h2>{lines.length > 0 && <p>{connected} de {lines.length} {lines.length === 1 ? 'conectada' : 'conectadas'}</p>}</div>
      {error && <p className="channel-error" role="alert">{error} <button type="button" className="channel-secondary" onClick={refresh}>Reintentar</button></p>}
      {!channels && !error && <p role="status">Cargando líneas…</p>}
      {channels?.length === 0 && <div className="channel-empty"><span className="channel-icon"><PhoneIcon /></span><h3>Vinculá tu primera línea</h3><p>Usá el teléfono del negocio para escanear el código QR.</p></div>}
      {!!channels?.length && <ChannelList channels={channels} counts={today} settings={{ token, refresh }} onPair={(line) => setPairing({ line })} />}
      </div>
      </div>
    </div>
  </section>;
}
