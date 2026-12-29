import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { api } from './api.js';

const footer = 'Respondé BAJA para no recibir más mensajes.';
const timezone = 'America/Argentina/Buenos_Aires';
const labels: Record<string, string> = {
  draft: 'Borrador', scheduled: 'Programada', running: 'En curso', paused: 'Pausada', completed: 'Finalizada', cancelled: 'Cancelada',
  pending: 'Pendiente', sending: 'Enviando', sent: 'Enviado', failed: 'Fallido', skipped: 'Omitido', unknown: 'Sin confirmar',
};
const reasons: Record<string, string> = {
  manual: 'Pausada por un operador', channel_disconnected: 'La línea de WhatsApp está desconectada',
  daily_limit: 'Se alcanzó el límite diario de la línea', consecutive_failures: 'Se produjeron tres fallos seguidos',
  opted_out: 'Pidió la baja', not_eligible: 'Sin consentimiento o número cambiado', interrupted: 'Envío interrumpido por un reinicio',
  send_unconfirmed: 'WhatsApp no confirmó el envío', cancelled: 'Campaña cancelada',
};
const recipientStates = ['pending', 'sending', 'sent', 'failed', 'skipped', 'unknown'];
const formatter = new Intl.DateTimeFormat('es-AR', { dateStyle: 'short', timeStyle: 'short', timeZone: timezone });
const localDate = new Intl.DateTimeFormat('sv-SE', { dateStyle: 'short', timeStyle: 'short', timeZone: timezone });
const pageSize = 50;

type Channel = { id: string; display_name: string; phone_number: string | null; connection_type: string; connection_status: string };
type Campaign = {
  id: string; name: string; channel_account_id: string; channel_name: string; body: string; audience_size: number;
  status: string; pause_reason: string | null; scheduled_at: string | null; min_seconds: number; max_seconds: number; daily_limit: number;
  send_window_start: string; send_window_end: string; total: number; sent: number; failed: number; skipped: number; unknown: number;
};
type Recipient = { phone: string; display_name: string | null; status: string; error_code: string | null; sent_at: string | null };
type Draft = {
  name: string; channelAccountId: string; body: string; scheduledAt: string;
  minSeconds: number; maxSeconds: number; dailyLimit: number; sendWindowStart: string; sendWindowEnd: string;
};
const steps = ['Línea', 'Audiencia', 'Mensaje y horario'];

function initialDraft(campaign: Campaign | null): Draft {
  return {
    name: campaign?.name ?? '', channelAccountId: campaign?.channel_account_id ?? '',
    body: campaign?.body ?? '', scheduledAt: campaign?.scheduled_at ? localDate.format(new Date(campaign.scheduled_at)).replace(' ', 'T') : '',
    minSeconds: campaign?.min_seconds ?? 60, maxSeconds: campaign?.max_seconds ?? 160, dailyLimit: campaign?.daily_limit ?? 200,
    sendWindowStart: campaign?.send_window_start.slice(0, 5) ?? '09:00', sendWindowEnd: campaign?.send_window_end.slice(0, 5) ?? '21:00',
  };
}

function CampaignWizard({ token, campaign, close, saved }: { token: string; campaign: Campaign | null; close: () => void; saved: (id: string) => void }) {
  const [draft, setDraft] = useState(() => initialDraft(campaign));
  const [step, setStep] = useState(0);
  const [channels, setChannels] = useState<Channel[]>([]);
  const [csv, setCsv] = useState<string>();
  const [inputMode, setInputMode] = useState<'file' | 'text'>('file');
  const [fileName, setFileName] = useState('');
  const fileRevision = useRef(0);
  const [confirmed, setConfirmed] = useState(false);
  const [previewResult, setSummary] = useState<{ source: string; total: number; excluded: number }>();
  const summary = previewResult?.source === csv ? previewResult : undefined;
  const [previewError, setPreviewError] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => setDraft(current => ({ ...current, [key]: value }));

  useEffect(() => {
    const controller = new AbortController();
    void api<{ channels: Channel[] }>(token, '/api/channels', { signal: controller.signal }).then(channelData => {
      if (controller.signal.aborted) return;
      setChannels(channelData.channels.filter(line => line.connection_type === 'whatsapp_web'));
    }).catch(() => { if (!controller.signal.aborted) setError('No se pudieron cargar las líneas.'); });
    return () => controller.abort();
  }, [token]);

  useEffect(() => {
    if (!csv) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void api<{ total: number; excluded: number }>(token, '/api/campaigns/audience-preview', { method: 'POST', body: { csv }, signal: controller.signal })
        .then(result => { if (!controller.signal.aborted) setSummary({ ...result, source: csv }); })
        .catch(failure => { if (!controller.signal.aborted) setPreviewError(failure.message); });
    }, 250);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [token, csv]);

  async function readFile(file: File | undefined) {
    const revision = ++fileRevision.current;
    setSummary(undefined); setCsv(undefined); setConfirmed(false); setPreviewError(''); setFileName(file?.name ?? '');
    if (!file) return;
    if (file.size > 200_000) { setPreviewError('El CSV puede pesar hasta 200 kB.'); return; }
    try {
      const text = await file.text();
      if (revision !== fileRevision.current) return;
      if (text.trim()) setCsv(text);
      else setPreviewError('El archivo está vacío.');
    } catch { if (revision === fileRevision.current) setPreviewError('No se pudo leer el archivo.'); }
  }

  const preview = draft.body.replaceAll('{nombre}', 'Ana');
  const hasNewAudience = Boolean(fileName || csv?.trim());
  const hasAudience = hasNewAudience ? Boolean(summary?.total && confirmed) : Boolean(campaign?.audience_size);
  async function advance(event: FormEvent) {
    event.preventDefault();
    setError('');
    if (step < 2) { if (step !== 1 || hasAudience) setStep(value => value + 1); return; }
    if (!hasAudience) return;
    if (/[{}]/.test(draft.body.replaceAll('{nombre}', ''))) { setError('La única variable disponible es {nombre}.'); return; }
    if (draft.sendWindowStart >= draft.sendWindowEnd) { setError('La hora de fin debe ser posterior a la de inicio.'); return; }
    if (draft.minSeconds > draft.maxSeconds) { setError('El intervalo máximo debe ser igual o mayor al mínimo.'); return; }
    setBusy(true);
    try {
      const result = await api<{ id: string } | undefined>(token, campaign ? `/api/campaigns/${campaign.id}` : '/api/campaigns', {
        method: campaign ? 'PATCH' : 'POST', body: { ...draft, ...(hasNewAudience ? { csv, confirmed } : {}),
          scheduledAt: draft.scheduledAt ? `${draft.scheduledAt}:00-03:00` : null },
      });
      saved(campaign?.id ?? result!.id);
    } catch (failure) { setError(failure instanceof Error ? failure.message : 'No se pudo guardar.'); }
    finally { setBusy(false); }
  }

  return <section className="platform-section campaign-form-card" aria-labelledby="campaign-editor-title">
    <header><h2 id="campaign-editor-title">{campaign ? 'Editar campaña' : 'Nueva campaña'}</h2>
      <ol className="campaign-steps">{steps.map((label, index) => <li key={label} aria-current={index === step ? 'step' : undefined}>{label}</li>)}</ol>
    </header>
    <form className="quick-form" onSubmit={advance}>
      {step === 0 && <>
        <label>Nombre de la campaña<input required maxLength={100} value={draft.name} onChange={event => set('name', event.target.value)} /></label>
        <label>Línea de WhatsApp<select required value={draft.channelAccountId} onChange={event => set('channelAccountId', event.target.value)}>
          <option value="">Elegí una línea</option>{channels.map(line => <option key={line.id} value={line.id}>{line.display_name}{line.phone_number ? ` · ${line.phone_number}` : ''}{line.connection_status !== 'connected' ? ' (desconectada)' : ''}</option>)}
        </select></label>
        {!channels.some(line => line.connection_status === 'connected') && <p className="details-hint">Conectá una línea en Canales para lanzar una campaña.</p>}
      </>}
      {step === 1 && <>
        <div className="campaign-actions" aria-label="Fuente de destinatarios">
          <button type="button" className="channel-secondary" aria-pressed={inputMode === 'file'} onClick={() => {
            if (inputMode !== 'file') { setInputMode('file'); void readFile(undefined); }
          }}>Subir CSV</button>
          <button type="button" className="channel-secondary" aria-pressed={inputMode === 'text'} onClick={() => {
            if (inputMode !== 'text') { setInputMode('text'); void readFile(undefined); }
          }}>Pegar lista</button>
        </div>
        {inputMode === 'file' ? <>
          <label>Base de destinatarios<input type="file" accept=".csv,text/csv" onChange={event => void readFile(event.target.files?.[0])} /></label>
          <p className="details-hint">El CSV requiere la columna <strong>Teléfono</strong>. Podés incluir <strong>Nombre</strong> o <strong>Usuario</strong>.</p>
          <a className="channel-secondary" href="data:text/csv;charset=utf-8,nombre%2Ctelefono%0A" download="plantilla-campana.csv">Descargar plantilla CSV</a>
        </> : <label>Números de teléfono<textarea rows={6} maxLength={200000} placeholder="Un número por línea, con código de país" value={csv ?? ''}
          onChange={event => { setCsv(event.target.value); setSummary(undefined); setConfirmed(false); setPreviewError(''); }} /></label>}
        <p className="details-hint">Usá el código de país. Los números argentinos que empiezan con 54 pueden pegarse sin +. Hasta 2.000 filas.</p>
        {summary && <p role="status" className="campaign-audience">{summary.total} habilitados · {summary.excluded} excluidos</p>}
        {!hasNewAudience && campaign && <p role="status">{campaign.audience_size} destinatarios guardados.</p>}
        {hasNewAudience && !summary && !previewError && <p role="status">Revisando destinatarios…</p>}
        {hasNewAudience && <label className="campaign-checkbox"><input type="checkbox" checked={confirmed} onChange={event => setConfirmed(event.target.checked)} />
          Confirmo que los destinatarios habilitados aceptaron recibir campañas por WhatsApp.</label>}
        {previewError && <p role="alert" className="channel-error">{previewError}</p>}
      </>}
      {step === 2 && <>
        <label>Mensaje<textarea required maxLength={1000} rows={5} value={draft.body} onChange={event => set('body', event.target.value)} /></label>
        <div><button type="button" className="channel-secondary" disabled={draft.body.length > 992} onClick={() => set('body', `${draft.body}{nombre}`)}>Insertar {'{nombre}'}</button><small className="details-hint"> {draft.body.length}/1000</small></div>
        <div className="campaign-preview"><h3>Vista previa</h3><p>{preview || 'Tu mensaje aparecerá acá.'}{'\n\n'}{footer}</p></div>
        <div className="campaign-fields">
          <label>Intervalo mínimo (segundos)<input type="number" min={4} max={86400} required value={draft.minSeconds} onChange={event => set('minSeconds', Number(event.target.value))} /></label>
          <label>Intervalo máximo (segundos)<input type="number" min={draft.minSeconds} max={86400} required value={draft.maxSeconds} onChange={event => set('maxSeconds', Number(event.target.value))} /></label>
          <label>Límite diario por línea<input type="number" min={1} max={500} required value={draft.dailyLimit} onChange={event => set('dailyLimit', Number(event.target.value))} /></label>
          <label>Desde (hora argentina)<input type="time" required value={draft.sendWindowStart} onChange={event => set('sendWindowStart', event.target.value)} /></label>
          <label>Hasta (hora argentina)<input type="time" required value={draft.sendWindowEnd} onChange={event => set('sendWindowEnd', event.target.value)} /></label>
          <label>Programar inicio (opcional, hora argentina)<input type="datetime-local" value={draft.scheduledAt} onChange={event => set('scheduledAt', event.target.value)} /></label>
        </div>
      </>}
      {error && <p role="alert" className="channel-error">{error}</p>}
      <footer><button type="button" className="channel-secondary" disabled={busy} onClick={() => step ? setStep(value => value - 1) : close()}>{step ? 'Atrás' : 'Cancelar'}</button>
        <button type="submit" className="button-primary" disabled={busy || (step === 1 && !hasAudience)}>{busy ? 'Guardando…' : step === 2 ? 'Guardar borrador' : 'Continuar'}</button></footer>
    </form>
  </section>;
}

function CampaignDetail({ token, id, close, edit }: { token: string; id: string; close: () => void; edit: (campaign: Campaign) => void }) {
  const [campaign, setCampaign] = useState<Campaign | null>(null);
  const [recipients, setRecipients] = useState<Recipient[]>([]);
  const [status, setStatus] = useState('');
  const [page, setPage] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const path = `/api/campaigns/${id}`;
        const params = new URLSearchParams({ status, offset: String(page * pageSize), limit: String(pageSize) });
        const [record, result] = await Promise.all([
          api<{ campaign: Campaign }>(token, path, { signal: controller.signal }),
          api<{ recipients: Recipient[]; hasMore: boolean }>(token, `${path}/recipients?${params}`, { signal: controller.signal }),
        ]);
        if (controller.signal.aborted) return;
        setCampaign(record.campaign); setRecipients(result.recipients); setHasMore(result.hasMore);
      } catch (failure) { if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : 'No se pudo cargar la campaña.'); }
      if (!controller.signal.aborted) timer = setTimeout(() => void load(), 3000);
    }
    void load();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [token, id, status, page, revision]);

  async function action(command: string) {
    if (command === 'launch' && !window.confirm('¿Confirmás el lanzamiento? Se usará la audiencia habilitada al momento de lanzar.')) return;
    if (command === 'cancel' && !window.confirm('¿Cancelar la campaña y omitir los envíos pendientes?')) return;
    if (command === 'delete' && !window.confirm('¿Eliminar este borrador?')) return;
    setBusy(true); setError('');
    try {
      const path = `/api/campaigns/${id}`;
      if (command === 'delete') { await api(token, path, { method: 'DELETE' }); close(); }
      else {
        const result = await api<{ status: string }>(token, `${path}/${command}`, { method: 'POST' });
        setCampaign(current => current && { ...current, status: result.status });
        setRevision(n => n + 1);
      }
    } catch (failure) { setError(failure instanceof Error ? failure.message : 'No se pudo completar la acción.'); }
    finally { setBusy(false); }
  }

  return <div className="campaign-detail">
    <button type="button" className="channel-secondary" onClick={close}>← Volver a campañas</button>
    {error && <p role="alert" className="channel-error">{error}</p>}
    {campaign ? <>
      <section className="platform-section campaign-summary">
        <div className="campaign-summary-heading"><h2>{campaign.name}</h2><span className="campaign-state" data-state={campaign.status}>{labels[campaign.status]}</span></div>
        <p>Línea {campaign.channel_name}{campaign.scheduled_at ? ` · Programada para ${formatter.format(new Date(campaign.scheduled_at))}` : ''}</p>
        <p>Intervalo de {campaign.min_seconds} a {campaign.max_seconds} segundos</p>
        {campaign.pause_reason && campaign.status === 'paused' && <p role="status" className="campaign-pause">{reasons[campaign.pause_reason]}</p>}
        <progress max={campaign.total || 1} value={campaign.sent} aria-label="Progreso de envíos" />
        <p>{campaign.sent} de {campaign.total} enviados · {campaign.failed} fallidos · {campaign.skipped} omitidos · {campaign.unknown} sin confirmar</p>
        <div className="campaign-actions">
          {campaign.status === 'draft' && <><button type="button" className="button-primary" disabled={busy} onClick={() => void action('launch')}>{campaign.scheduled_at ? 'Programar campaña' : 'Lanzar campaña'}</button>
            <button type="button" className="channel-secondary" disabled={busy} onClick={() => edit(campaign)}>Editar</button><button type="button" className="channel-danger" disabled={busy} onClick={() => void action('delete')}>Eliminar borrador</button></>}
          {['running', 'scheduled'].includes(campaign.status) && <button type="button" className="channel-secondary" disabled={busy} onClick={() => void action('pause')}>Pausar</button>}
          {campaign.status === 'paused' && <button type="button" className="button-primary" disabled={busy} onClick={() => void action('resume')}>Reanudar</button>}
          {['running', 'scheduled', 'paused'].includes(campaign.status) && <button type="button" className="channel-danger" disabled={busy} onClick={() => void action('cancel')}>Cancelar campaña</button>}
        </div>
      </section>
      {campaign.status !== 'draft' && <section className="platform-section campaign-recipients"><header><h3>Destinatarios</h3>
        <label>Estado <select value={status} onChange={event => { setStatus(event.target.value); setPage(0); }}><option value="">Todos</option>{recipientStates.map(value => <option key={value} value={value}>{labels[value]}</option>)}</select></label></header>
        {recipients.length ? <div className="campaign-table"><table><thead><tr><th>Contacto</th><th>Teléfono</th><th>Estado</th><th>Detalle</th></tr></thead><tbody>
          {recipients.map(row => <tr key={row.phone}><td>{row.display_name ?? '—'}</td><td>{row.phone}</td><td>{labels[row.status]}</td><td>{row.error_code ? reasons[row.error_code] ?? row.error_code : row.sent_at ? formatter.format(new Date(row.sent_at)) : '—'}</td></tr>)}
        </tbody></table></div> : <p className="details-hint">No hay destinatarios con este filtro.</p>}
        {(page > 0 || hasMore) && <nav className="inbox-pagination" aria-label="Páginas de destinatarios"><button type="button" disabled={!page} onClick={() => setPage(value => value - 1)}>Anterior</button><span>Página {page + 1}</span><button type="button" disabled={!hasMore} onClick={() => setPage(value => value + 1)}>Siguiente</button></nav>}
      </section>}
    </> : !error && <p role="status">Cargando campaña…</p>}
  </div>;
}

export function Campaigns({ token }: { token: string }) {
  const [campaigns, setCampaigns] = useState<Campaign[] | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ campaign: Campaign | null } | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    if (selected || editing) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const result = await api<{ campaigns: Campaign[] }>(token, '/api/campaigns', { signal: controller.signal });
        if (!controller.signal.aborted) { setCampaigns(result.campaigns); setError(''); }
      } catch { if (!controller.signal.aborted) setError('No se pudieron cargar las campañas.'); }
      if (!controller.signal.aborted) timer = setTimeout(() => void load(), 4000);
    }
    void load();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [token, editing, selected]);

  return <div className="platform-workspace"><section className="platform campaigns-page" aria-labelledby="campaigns-title">
    <header className="inbox-header campaign-summary-heading"><h1 id="campaigns-title">Campañas</h1>
      {!selected && !editing && <button type="button" className="button-primary" onClick={() => setEditing({ campaign: null })}>Nueva campaña</button>}
    </header>
    {editing ? <CampaignWizard key={editing.campaign?.id ?? 'new'} token={token} campaign={editing.campaign} close={() => setEditing(null)} saved={id => { setEditing(null); setSelected(id); }} />
      : selected ? <CampaignDetail key={selected} token={token} id={selected} close={() => setSelected(null)} edit={campaign => setEditing({ campaign })} />
        : <>
          {error && <p role="alert" className="channel-error">{error}</p>}
          {campaigns?.length ? <ul className="platform-section campaign-list">{campaigns.map(campaign => <li key={campaign.id}>
            <button type="button" onClick={() => setSelected(campaign.id)}><span><strong>{campaign.name}</strong><small>{campaign.channel_name}</small></span>
              <span className="campaign-state" data-state={campaign.status}>{labels[campaign.status]}</span><span>{campaign.sent} de {campaign.total} enviados</span></button>
          </li>)}</ul> : <p className="inbox-empty">{campaigns ? 'Todavía no hay campañas.' : !error ? 'Cargando campañas…' : ''}</p>}
        </>}
  </section></div>;
}
