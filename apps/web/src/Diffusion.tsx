import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { Icon } from './Icon.js';

type Line = { id: string; display_name: string; phone_number: string | null; linked_account: boolean; connection_type: string; connection_status: string };
type Schedule = { channel_ids: string[]; message: string; interval_minutes: number; next_send_at: string | null; last_attempt_at: string | null; last_result: string | null };
const outcomes: Record<string, string> = {
  waiting: 'Esperando lÃ­neas conectadas', sending: 'Enviando', submitted: 'EnvÃ­o aceptado por WhatsApp', unknown: 'EnvÃ­o sin confirmar',
};
const date = new Intl.DateTimeFormat('es-AR', { dateStyle: 'short', timeStyle: 'short', timeZone: 'America/Argentina/Buenos_Aires' });

async function request<T>(token: string, path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set('Authorization', 'Bearer ' + token);
  const response = await fetch('/api/' + path, { ...init, headers });
  if (response.status === 204) return undefined as T;
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? 'No se pudo cargar la difusiÃ³n.');
  return data as T;
}

export function Diffusion({ token }: { token: string }) {
  const [lines, setLines] = useState<Line[]>();
  const [saved, setSaved] = useState<Schedule | null>();
  const [selected, setSelected] = useState<string[]>([]);
  const [message, setMessage] = useState('');
  const [minutes, setMinutes] = useState('60');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const options = { signal: controller.signal };
    async function load(initial = false) {
      try {
        const [schedule, channels] = await Promise.all([
          request<{ diffusion: Schedule | null }>(token, 'diffusion', options),
          request<{ channels: Line[] }>(token, 'channels', options),
        ]);
        if (controller.signal.aborted) return;
        setSaved(schedule.diffusion);
        setLines(channels.channels.filter(line => line.connection_type === 'whatsapp_web' && line.linked_account &&
          !['revoked', 'needs_new_qr'].includes(line.connection_status)));
        if (initial && schedule.diffusion) {
          setSelected(schedule.diffusion.channel_ids);
          setMessage(schedule.diffusion.message);
          setMinutes(String(schedule.diffusion.interval_minutes));
        }
      } catch (failure) {
        if (initial && !controller.signal.aborted) setError(failure instanceof Error ? failure.message : 'No se pudo cargar la difusiÃ³n.');
      }
    }
    void load(true);
    const timer = window.setInterval(() => { void load(); }, 10000);
    return () => { controller.abort(); clearInterval(timer); };
  }, [token, retry]);

  const available = new Set(lines?.map(line => line.id));
  const channelIds = selected.filter(id => available.has(id));
  const dirty = !saved || message !== saved.message || Number(minutes) !== saved.interval_minutes ||
    channelIds.join() !== saved.channel_ids.join();
  const active = !!saved?.next_send_at;

  async function change(action: 'save' | 'start' | 'pause') {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      if (action === 'save') {
        await request(token, 'diffusion', { method: 'PUT', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ channelIds, message, intervalMinutes: Number(minutes) }) });
        setSelected(channelIds);
      } else {
        await request(token, 'diffusion/' + action, { method: 'POST' });
      }
      const { diffusion } = await request<{ diffusion: Schedule | null }>(token, 'diffusion');
      setSaved(diffusion);
      setNotice(action === 'save' ? 'ProgramaciÃ³n guardada.' : action === 'start' ? 'DifusiÃ³n iniciada.' : 'DifusiÃ³n pausada.');
    } catch (failure) { setError(failure instanceof Error ? failure.message : 'No se pudo actualizar la difusiÃ³n.'); }
    finally { setBusy(false); }
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void change('save');
  }

  return <div className="platform-workspace"><div className="platform diffusion-page">
    <header className="inbox-header"><h1>DifusiÃ³n</h1>
      <p>ProgramÃ¡ mensajes entre las lÃ­neas de WhatsApp de tu empresa.</p>
    </header>
    {error && <p className="global-error" role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {!lines ? (error ? <button type="button" className="platform-action" onClick={() => {
      setError(''); setRetry(value => value + 1);
    }}>Reintentar</button> : <p role="status">Cargando lÃ­neasâ€¦</p>) : <div className="diffusion-layout">
      <section className="platform-section">
        <h2>ProgramaciÃ³n</h2>
        <form className="quick-form" onSubmit={save}>
          <fieldset className="diffusion-lines">
            <legend>LÃ­neas vinculadas</legend>
            {lines.length === 0 && <p>VinculÃ¡ una lÃ­nea desde Canales para empezar.</p>}
            {lines.map(line => <label key={line.id}>
              <input type="checkbox" checked={selected.includes(line.id)} disabled={busy} onChange={event => {
                const checked = event.target.checked;
                setSelected(current => checked ? [...current, line.id] : current.filter(id => id !== line.id));
              }} />
              <span><strong>{line.display_name}</strong>{line.phone_number && <small>{line.phone_number}</small>}</span>
              <span className="diffusion-line-state">{line.connection_status === 'connected' ? 'Conectada' : 'Sin conexiÃ³n'}</span>
            </label>)}
            {selected.length !== channelIds.length && <p>Hay lÃ­neas guardadas que ya no estÃ¡n vinculadas. ActualizÃ¡ la selecciÃ³n.</p>}
          </fieldset>
          {channelIds.length > 0 && <p className="diffusion-hint">{channelIds.length === 1
            ? 'El mensaje va al chat de esa lÃ­nea consigo misma.'
            : 'Las lÃ­neas se turnan como remitente y destinatario. Cada intervalo envÃ­a un mensaje entre dos lÃ­neas conectadas.'}</p>}
          <label>Mensaje<textarea value={message} onChange={event => setMessage(event.target.value)} rows={4} maxLength={4096} required placeholder="EscribÃ­ el mensaje que querÃ©s programar" /></label>
          <label className="diffusion-interval">Intervalo en minutos<input type="number" min={1} max={1440} required value={minutes} onChange={event => setMinutes(event.target.value)} /></label>
          <button className="button-primary" disabled={busy || !dirty || !channelIds.length || !message.trim()}>Guardar programaciÃ³n</button>
          {active && dirty && <small>Guardar cambios pausa la programaciÃ³n actual.</small>}
        </form>
      </section>
      <section className="platform-section diffusion-status">
        <h2><Icon name="campaigns" /> Estado</h2>
        <p className="diffusion-status-value">{active ? 'Activa' : saved ? 'Pausada' : 'Sin programaciÃ³n'}</p>
        {saved?.next_send_at && <p>PrÃ³xima ejecuciÃ³n <strong>{date.format(new Date(saved.next_send_at))}</strong> (Argentina)</p>}
        {saved?.last_result && <p>{outcomes[saved.last_result]}{saved.last_attempt_at && <> Â· {date.format(new Date(saved.last_attempt_at))}</>}</p>}
        {saved && (active ? <button type="button" className="platform-action" disabled={busy} onClick={() => void change('pause')}>Pausar</button>
          : <button type="button" className="button-primary" disabled={busy || dirty} onClick={() => void change('start')}>Iniciar difusiÃ³n</button>)}
        {!active && <p className="diffusion-hint">El primer envÃ­o se programa al iniciar, despuÃ©s del intervalo elegido.</p>}
      </section>
    </div>}
  </div></div>;
}
