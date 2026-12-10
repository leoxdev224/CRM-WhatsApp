import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Icon } from './Icon.js';
import { inboxDayKey } from './chat-display.js';

type Line = { id: string; display_name: string; phone_number: string | null; linked_account: boolean; connection_type: string; connection_status: string };
type Kind = 'text' | 'image' | 'video' | 'document' | 'audio';
type Item = { id: string; kind: Kind; content: string; file_name: string | null };
type Rotation = 'sequential' | 'random';
type Settings = { name: string; minSeconds: number; maxSeconds: number; startMinute: number; endMinute: number; activeDays: number[]; rotation: Rotation; channelIds: string[] };
type Schedule = { name: string; min_seconds: number; max_seconds: number; start_minute: number; end_minute: number; active_days: number[]; rotation: Rotation;
  channel_ids: string[]; next_send_at: string | null; last_attempt_at: string | null; last_result: string | null };
type Data = { diffusion: Schedule | null; bank: Item[] };

const defaults: Settings = { name: '', minSeconds: 30, maxSeconds: 180, startMinute: 480, endMinute: 1320, activeDays: [1, 2, 3, 4, 5], rotation: 'sequential', channelIds: [] };
const weekdays = ['Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado', 'Domingo'];
const tabs: { id: Kind; label: string; accept?: string }[] = [
  { id: 'text', label: 'Texto' },
  { id: 'image', label: 'Imágenes', accept: 'image/jpeg,image/png,image/webp' },
  { id: 'video', label: 'Videos', accept: 'video/mp4,video/3gpp' },
  { id: 'document', label: 'Documentos', accept: '.pdf,.txt,.doc,.docx,.xlsx,.pptx' },
  { id: 'audio', label: 'Audio', accept: 'audio/mpeg,audio/mp4,audio/aac,audio/ogg' },
];
const outcomes: Record<string, string> = {
  waiting: 'Esperando líneas conectadas', sending: 'Enviando',
  submitted: 'Envío aceptado por WhatsApp', unknown: 'Envío sin confirmar',
};
const date = new Intl.DateTimeFormat('es-AR', { dateStyle: 'short', timeStyle: 'short', timeZone: 'America/Argentina/Buenos_Aires' });
function clock(minute: number) {
  return Math.floor(minute / 60).toString().padStart(2, '0') + ':' + (minute % 60).toString().padStart(2, '0');
}
const minuteFormat = new Intl.NumberFormat('es-AR', { maximumFractionDigits: 4, useGrouping: false });
const argentinaClock = new Intl.DateTimeFormat('es-AR', { timeZone: 'America/Argentina/Buenos_Aires', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

function MinuteField({ label, seconds, onChange }: { label: string; seconds: number; onChange: (seconds: number) => void }) {
  const [draft, setDraft] = useState<string | null>(null);
  return <label>{label}<span className="diffusion-minute-field">
    <input inputMode="decimal" required value={draft ?? (seconds ? minuteFormat.format(seconds / 60) : '')}
      onBlur={() => setDraft(null)} onChange={event => {
        const value = event.target.value;
        setDraft(value);
        onChange(/^\d+(?:[.,]\d*)?$/.test(value) ? Math.round(Number(value.replace(',', '.')) * 60) : 0);
      }} />
    <span aria-hidden="true">min</span>
  </span></label>;
}

function estimate(form: Settings) {
  const candidate = new Date(Date.now() + (form.minSeconds + form.maxSeconds) * 500);
  const [hours = 0, minutes = 0] = argentinaClock.format(candidate).split(':').map(Number);
  const minute = hours * 60 + minutes;
  const day = new Date(inboxDayKey(candidate)).getUTCDay() || 7;
  return form.activeDays.includes(day) && minute < form.endMinute
    ? clock(Math.max(form.startMinute, minute)) : clock(form.startMinute);
}

function savedSettings(d: Schedule): Settings {
  return { name: d.name, minSeconds: d.min_seconds, maxSeconds: d.max_seconds, startMinute: d.start_minute, endMinute: d.end_minute,
    activeDays: d.active_days, rotation: d.rotation, channelIds: d.channel_ids };
}

async function request<T>(token: string, path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set('Authorization', 'Bearer ' + token);
  if (init.body) headers.set('Content-Type', 'application/json');
  const response = await fetch('/api/' + path, { ...init, headers });
  if (response.status === 204) return undefined as T;
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error ?? 'No se pudo actualizar la difusión.');
  return data as T;
}

function encode(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
    reader.onerror = () => reject(new Error('No se pudo leer el archivo.'));
    reader.readAsDataURL(file);
  });
}

export function Diffusion({ token }: { token: string }) {
  const [lines, setLines] = useState<Line[]>();
  const [data, setData] = useState<Data>();
  const [form, setForm] = useState<Settings>(defaults);
  const [kind, setKind] = useState<Kind>('text');
  const [content, setContent] = useState('');
  const [file, setFile] = useState<File>();
  const [previewUrl, setPreviewUrl] = useState('');
  const [variables, setVariables] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [retry, setRetry] = useState(0);
  const editor = useRef<HTMLTextAreaElement>(null);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    async function load(initial = false) {
      try {
        const [next, channels] = await Promise.all([
          request<Data>(token, 'diffusion', { signal: controller.signal }),
          request<{ channels: Line[] }>(token, 'channels', { signal: controller.signal }),
        ]);
        if (controller.signal.aborted) return;
        setData(next);
        setLines(channels.channels.filter(line => line.connection_type === 'whatsapp_web' && line.linked_account &&
          !['revoked', 'needs_new_qr'].includes(line.connection_status)));
        if (initial && next.diffusion) setForm(savedSettings(next.diffusion));
      } catch (failure) {
        if (initial && !controller.signal.aborted) setError(failure instanceof Error ? failure.message : 'No se pudo cargar la difusión.');
      }
    }
    void load(true);
    const timer = window.setInterval(() => { void load(); }, 10000);
    return () => { controller.abort(); clearInterval(timer); };
  }, [token, retry]);

  useEffect(() => {
    if (!file) { setPreviewUrl(''); return; }
    const url = URL.createObjectURL(file);
    setPreviewUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);

  const available = new Set(lines?.map(line => line.id));
  const channelIds = form.channelIds.filter(id => available.has(id));
  const saved = data?.diffusion;
  const dirty = !saved || JSON.stringify({ ...form, channelIds }) !== JSON.stringify(savedSettings(saved));
  const active = !!saved?.next_send_at;
  const bank = data?.bank ?? [];
  const visible = bank.filter(item => item.kind === kind);
  const hasCaption = kind === 'text' || kind === 'image' || kind === 'video';
  const canAdd = (kind === 'text' ? !!content.trim() : !!file) && !busy;
  const selectedLines = channelIds.flatMap(id => lines?.find(line => line.id === id) ?? []);
  const connectedCount = selectedLines.filter(line => line.connection_status === 'connected').length;
  const validInterval = form.minSeconds >= 10 && form.maxSeconds <= 86400 && form.minSeconds <= form.maxSeconds;
  const saveReason = !dirty ? 'La programación ya está guardada.' :
    !form.name.trim() ? 'Ingresá un nombre para la difusión.' :
    !connectedCount ? 'Seleccioná al menos una línea conectada.' :
    !bank.length ? 'Agregá al menos un mensaje al banco.' :
    !validInterval ? 'Revisá los intervalos. El rango permitido va de 10 segundos a 24 horas.' :
    !form.activeDays.length ? 'Elegí al menos un día activo.' : '';
  const validSchedule = !saveReason;
  const intervalLabel = (form.minSeconds === form.maxSeconds ? minuteFormat.format(form.minSeconds / 60)
    : minuteFormat.format(form.minSeconds / 60) + '–' + minuteFormat.format(form.maxSeconds / 60)) + ' min';
  const estimatedTime = active && !dirty && saved?.next_send_at ? argentinaClock.format(new Date(saved.next_send_at))
    : validInterval && form.activeDays.length && connectedCount && bank.length ? estimate(form) : null;

  function set<K extends keyof Settings>(key: K, value: Settings[K]) {
    setForm(current => ({ ...current, [key]: value }));
  }

  async function mutate(action: () => Promise<unknown>, success: string) {
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await action();
      setData(await request<Data>(token, 'diffusion'));
      setNotice(success);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'No se pudo actualizar la difusión.');
    } finally { setBusy(false); }
  }

  function save(event: FormEvent) {
    event.preventDefault();
    if (!validSchedule) return;
    void mutate(async () => {
      await request(token, 'diffusion', { method: 'PUT', body: JSON.stringify({ ...form, name: form.name.trim(), channelIds }) });
      setForm(current => ({ ...current, channelIds, name: current.name.trim() }));
    }, 'Programación guardada.');
  }

  function add() {
    if (!canAdd) return;
    void mutate(async () => {
      if (file && file.size > 8 * 1024 * 1024) throw new Error('Elegí un archivo de hasta 8 MB.');
      await request(token, 'diffusion/messages', { method: 'POST', body: JSON.stringify({
        kind, content: hasCaption ? content : '', ...(file ? { mimeType: file.type, fileName: file.name, fileBase64: await encode(file) } : {}),
      }) });
      setContent('');
      setFile(undefined);
      if (input.current) input.current.value = '';
    }, 'Mensaje agregado.');
  }

  function insertVariable(value: string) {
    const node = editor.current;
    if (!node) return;
    const from = node.selectionStart, to = node.selectionEnd;
    const next = content.slice(0, from) + value + content.slice(to);
    if (next.length > 1000) return;
    setContent(next);
    requestAnimationFrame(() => { node.focus(); node.setSelectionRange(from + value.length, from + value.length); });
  }

  const previewItem = visible[0] ?? bank[0];
  const previewText = (content || (file ? '' : previewItem?.content) || '')
    .replaceAll('{remitente}', selectedLines[0]?.display_name ?? '{remitente}')
    .replaceAll('{destinatario}', selectedLines[1]?.display_name ?? selectedLines[0]?.display_name ?? '{destinatario}');
  const previewFile = file?.name ?? (!content ? previewItem?.file_name : undefined);

  return <div className="platform-workspace"><div className="platform diffusion-page">
    <header className="inbox-header"><h1>Difusión</h1><p>Programá mensajes entre las líneas de WhatsApp de tu empresa.</p></header>
    {error && <p className="global-error" role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {!lines ? (error ? <button type="button" className="platform-action" onClick={() => {
      setError(''); setRetry(value => value + 1);
    }}>Reintentar</button> : <p role="status">Cargando líneas…</p>) : <div className="diffusion-layout">
      <div className="diffusion-main">
        <form className="diffusion-config" onSubmit={save}>
          <section className="platform-section quick-form">
            <h2>Configuración general</h2>
            <label>Nombre de la difusión<input value={form.name} onChange={event => set('name', event.target.value)} maxLength={100} required placeholder="Ej. Mensajes entre líneas" /></label>
            <fieldset className="diffusion-lines">
              <legend>Líneas participantes <small>{channelIds.length} seleccionadas</small></legend>
              {lines.length === 0 && <p>Vinculá una línea desde Canales para empezar.</p>}
              {lines.map(line => {
                const online = line.connection_status === 'connected';
                return <label key={line.id} data-offline={!online}>
                  <span><strong>{line.display_name}</strong>{line.phone_number && <small>{line.phone_number}</small>}</span>
                  <span className="diffusion-line-state" data-online={online}>{online ? 'Conectada' : 'Sin conexión'}</span>
                  <input type="checkbox" checked={form.channelIds.includes(line.id)} disabled={busy || !online} onChange={event => {
                    const checked = event.target.checked;
                    set('channelIds', checked ? [...form.channelIds, line.id] : form.channelIds.filter(id => id !== line.id));
                  }} />
                </label>;
              })}
              {form.channelIds.length !== channelIds.length && <p>Hay líneas guardadas que ya no están vinculadas. Actualizá la selección.</p>}
              {channelIds.length === 1 && <p className="diffusion-hint">Con una sola línea, el envío va a su propio chat.</p>}
            </fieldset>
            <fieldset className="diffusion-choice">
              <legend>Modo de rotación</legend>
              <label><input type="radio" name="rotation" checked={form.rotation === 'sequential'} onChange={() => set('rotation', 'sequential')} /> Secuencial</label>
              <label><input type="radio" name="rotation" checked={form.rotation === 'random'} onChange={() => set('rotation', 'random')} /> Aleatorio</label>
            </fieldset>
          </section>
          <section className="platform-section quick-form">
            <h2>Programación</h2>
            <div className="diffusion-pair">
              <MinuteField label="Intervalo mínimo" seconds={form.minSeconds} onChange={seconds => set('minSeconds', seconds)} />
              <MinuteField label="Intervalo máximo" seconds={form.maxSeconds} onChange={seconds => set('maxSeconds', seconds)} />
            </div>
            <div className="diffusion-presets" aria-label="Atajos de intervalo">
              {[15, 30, 60, 120].map(minutes => <button type="button" className="platform-action" key={minutes}
                aria-pressed={form.minSeconds === minutes * 60 && form.maxSeconds === minutes * 60}
                onClick={() => setForm(current => ({ ...current, minSeconds: minutes * 60, maxSeconds: minutes * 60 }))}>{minutes} min</button>)}
            </div>
            <fieldset className="diffusion-hours">
              <legend>Horario activo <strong>{clock(form.startMinute)} – {clock(form.endMinute)}</strong> <small>Argentina</small></legend>
              <div className="diffusion-track" style={{ background: `linear-gradient(to right, var(--border) ${form.startMinute / 14.4}%, var(--brand) ${form.startMinute / 14.4}%, var(--brand) ${form.endMinute / 14.4}%, var(--border) ${form.endMinute / 14.4}%)` }}>
                <input aria-label="Inicio del horario activo" type="range" min={0} max={1440} value={form.startMinute}
                  aria-valuetext={clock(form.startMinute)} onChange={e => set('startMinute', Math.min(Number(e.target.value), form.endMinute - 1))} />
                <input aria-label="Fin del horario activo" type="range" min={0} max={1440} value={form.endMinute}
                  aria-valuetext={clock(form.endMinute)} onChange={e => set('endMinute', Math.max(Number(e.target.value), form.startMinute + 1))} />
              </div>
            </fieldset>
            <fieldset className="diffusion-days">
              <legend>Días activos</legend>
              {weekdays.map((label, index) => {
                const day = index + 1;
                const selected = form.activeDays.includes(day);
                return <button type="button" key={day} aria-label={label} aria-pressed={selected} title={label}
                  onClick={() => set('activeDays', selected ? form.activeDays.filter(item => item !== day) : [...form.activeDays, day].sort())}>{'LMXJVSD'[index]}</button>;
              })}
            </fieldset>
            <button className="button-primary" disabled={busy || !validSchedule} aria-describedby={saveReason ? "diffusion-save-reason" : undefined}>Guardar programación</button>
            {saveReason && <small id="diffusion-save-reason">{saveReason}</small>}
            {active && dirty && <small>Guardar cambios pausa la programación actual.</small>}
          </section>
        </form>
        <section className="platform-section diffusion-bank">
          <div className="diffusion-bank-heading"><h2>Banco de mensajes</h2><span>{bank.length} total</span></div>
          <div className="diffusion-tabs" aria-label="Tipo de mensaje">
            {tabs.map(tab => <button key={tab.id} type="button" aria-pressed={kind === tab.id} disabled={busy} onClick={() => {
              setKind(tab.id); setFile(undefined); setContent(''); setVariables(false);
            }}>{tab.label} <small>{bank.filter(item => item.kind === tab.id).length}</small></button>)}
          </div>
          <form className="quick-form diffusion-message-form" onSubmit={event => { event.preventDefault(); add(); }}>
            {kind !== 'text' && <label>Archivo (hasta 8 MB)<input key={kind} ref={input} type="file" accept={tabs.find(tab => tab.id === kind)?.accept}
              onChange={event => setFile(event.target.files?.[0])} /></label>}
            {hasCaption && <>
              <label>{kind === 'text' ? 'Mensaje' : 'Texto del archivo'}<textarea ref={editor} placeholder="Escribí un mensaje…" value={content}
                onChange={e => setContent(e.target.value)} maxLength={1000} rows={3}
                onKeyDown={event => { if (event.ctrlKey && event.key === 'Enter') { event.preventDefault(); add(); } }} /></label>
              <div className="diffusion-editor-footer"><small>Ctrl + Enter para agregar</small><small>{content.length}/1000</small>
                <button type="button" className="platform-action" aria-expanded={variables} onClick={() => setVariables(!variables)}>Variables</button></div>
              {variables && <div className="diffusion-variables">{['{remitente}', '{destinatario}'].map(variable =>
                <button type="button" className="platform-action" key={variable} onClick={() => insertVariable(variable)}>{variable}</button>)}</div>}
            </>}
            <button className="button-primary" disabled={!canAdd}>Agregar mensaje</button>
          </form>
          <h3>Mensajes guardados ({visible.length})</h3>
          {visible.length === 0 ? <p className="diffusion-hint">Todavía no hay mensajes en esta categoría.</p> : <ol className="diffusion-bank-list">
            {visible.map(item => <li key={item.id}><div>
              {item.file_name && <strong>{item.file_name}</strong>}
              {item.content && <p>{item.content}</p>}
            </div><button type="button" className="platform-action" disabled={busy} aria-label={`Eliminar ${item.file_name ?? item.content}`}
              onClick={() => { if (window.confirm('¿Eliminar este mensaje del banco?')) {
                void mutate(() => request(token, 'diffusion/messages/' + item.id, { method: 'DELETE' }), 'Mensaje eliminado.');
              } }}>Eliminar</button></li>)}
          </ol>}
        </section>
      </div>
      <section className="platform-section diffusion-status">
        <h2><Icon name="inbox" /> Vista previa</h2>
        <div className="diffusion-preview diffusion-status-preview">
          <div className="quick-bubble" data-empty={!previewText && !previewFile}>
            {previewUrl && kind === 'image' && <img src={previewUrl} alt="Archivo seleccionado" />}
            {previewUrl && kind === 'video' && <video src={previewUrl} controls />}
            {previewUrl && kind === 'audio' && <audio src={previewUrl} controls />}
            {previewFile && <strong>{previewFile}</strong>}
            {previewText || (!previewFile && 'El mensaje aparecerá acá.')}
          </div>
        </div>
        <dl className="diffusion-summary">
          <div><dt>Líneas seleccionadas</dt><dd>{selectedLines.length ? selectedLines.map(line => line.display_name).join(' · ') : '—'}</dd></div>
          <div><dt>Intervalo</dt><dd>{validInterval ? intervalLabel : '—'}</dd></div>
          <div><dt>{active && !dirty ? 'Próximo envío' : 'Próximo envío estimado'}</dt><dd>{estimatedTime ?? '—'}{estimatedTime && <small>Argentina</small>}</dd></div>
        </dl>
        <div className="diffusion-status-footer">
          <p className="diffusion-status-value">{active ? 'Activa' : saved ? 'Pausada' : 'Sin programación'}</p>
          {saved?.last_result && <p>{outcomes[saved.last_result]}{saved.last_attempt_at && <> · {date.format(new Date(saved.last_attempt_at))}</>}</p>}
          {saved && (active ? <button type="button" className="platform-action" disabled={busy}
            onClick={() => void mutate(() => request(token, 'diffusion/pause', { method: 'POST' }), 'Difusión pausada.')}>Pausar</button>
            : <button type="button" className="button-primary" disabled={busy || dirty || !bank.length}
                onClick={() => void mutate(() => request(token, 'diffusion/start', { method: 'POST' }), 'Difusión iniciada.')}>Iniciar difusión</button>)}
          {!bank.length && <p className="diffusion-hint">Agregá al menos un mensaje al banco para iniciar.</p>}
        </div>
      </section>
    </div>}
  </div></div>;
}
