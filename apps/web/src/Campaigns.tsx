import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { api } from './api.js';
import type { Stage, Tag } from './api.js';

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
  id: string; name: string; channel_account_id: string; channel_name: string; body: string; tag_ids: string[]; stage_id: string | null;
  status: string; pause_reason: string | null; scheduled_at: string | null; rate_per_minute: number; daily_limit: number;
  send_window_start: string; send_window_end: string; total: number; sent: number; failed: number; skipped: number; unknown: number;
};
type Recipient = { phone: string; display_name: string | null; status: string; error_code: string | null; sent_at: string | null };
type Draft = {
  name: string; channelAccountId: string; tagIds: string[]; stageId: string; body: string; scheduledAt: string;
  ratePerMinute: number; dailyLimit: number; sendWindowStart: string; sendWindowEnd: string;
};
const steps = ['Línea', 'Audiencia', 'Mensaje y horario'];

function initialDraft(campaign: Campaign | null): Draft {
  return {
    name: campaign?.name ?? '', channelAccountId: campaign?.channel_account_id ?? '', tagIds: campaign?.tag_ids ?? [], stageId: campaign?.stage_id ?? '',
    body: campaign?.body ?? '', scheduledAt: campaign?.scheduled_at ? localDate.format(new Date(campaign.scheduled_at)).replace(' ', 'T') : '',
    ratePerMinute: campaign?.rate_per_minute ?? 6, dailyLimit: campaign?.daily_limit ?? 200,
    sendWindowStart: campaign?.send_window_start.slice(0, 5) ?? '09:00', sendWindowEnd: campaign?.send_window_end.slice(0, 5) ?? '21:00',
  };
}

function CampaignWizard({ token, campaign, close, saved }: { token: string; campaign: Campaign | null; close: () => void; saved: (id: string) => void }) {
  const [draft, setDraft] = useState(() => initialDraft(campaign));
  const [step, setStep] = useState(0);
  const [tags, setTags] = useState<Tag[]>([]);
  const [stages, setStages] = useState<Stage[]>([]);
  const [channels, setChannels] = useState<Channel[]>([]);
  const [total, setTotal] = useState<number | null>(null);
  const [previewError, setPreviewError] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => setDraft(current => ({ ...current, [key]: value }));

  useEffect(() => {
    const controller = new AbortController();
    const options = { signal: controller.signal };
    void Promise.all([
      api<{ tags: Tag[] }>(token, '/api/tags', options), api<{ stages: Stage[] }>(token, '/api/pipeline/stages', options),
      api<{ channels: Channel[] }>(token, '/api/channels', options),
    ]).then(([tagData, stageData, channelData]) => {
      if (controller.signal.aborted) return;
      setTags(tagData.tags); setStages(stageData.stages);
      setChannels(channelData.channels.filter(line => line.connection_type === 'whatsapp_web'));
    }).catch(() => { if (!controller.signal.aborted) setError('No se pudieron cargar las líneas y los filtros.'); });
    return () => controller.abort();
  }, [token]);

  useEffect(() => {
    setTotal(null); setPreviewError('');
    if (!draft.tagIds.length && !draft.stageId) return;
    const controller = new AbortController();
    const params = new URLSearchParams();
    if (draft.tagIds.length) params.set('tags', draft.tagIds.join(','));
    if (draft.stageId) params.set('stage', draft.stageId);
    const timer = window.setTimeout(() => {
      void api<{ total: number }>(token, `/api/campaigns/audience-preview?${params}`, { signal: controller.signal })
        .then(result => { if (!controller.signal.aborted) setTotal(result.total); })
        .catch(failure => { if (!controller.signal.aborted) setPreviewError(failure.message); });
    }, 250);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [token, draft.tagIds, draft.stageId]);

  const preview = draft.body.replaceAll('{nombre}', 'Ana');
  const hasAudience = draft.tagIds.length > 0 || Boolean(draft.stageId);
  async function advance(event: FormEvent) {
    event.preventDefault();
    setError('');
    if (step < 2) { setStep(value => value + 1); return; }
    if (/[{}]/.test(draft.body.replaceAll('{nombre}', ''))) { setError('La única variable disponible es {nombre}.'); return; }
    if (draft.sendWindowStart >= draft.sendWindowEnd) { setError('La hora de fin debe ser posterior a la de inicio.'); return; }
    setBusy(true);
    try {
      const result = await api<{ id: string } | undefined>(token, campaign ? `/api/campaigns/${campaign.id}` : '/api/campaigns', {
        method: campaign ? 'PATCH' : 'POST', body: { ...draft, stageId: draft.stageId || null,
          scheduledAt: draft.scheduledAt ? `${draft.scheduledAt}:00-03:00` : null },
      });
      saved(campaign?.id ?? result!.id);
    } catch (failure) { setError(failure instanceof Error ? failure.message : 'No se pudo guardar.'); }
    finally { setBusy(false); }
  }

  return <section className="crm-card campaign-form-card" aria-labelledby="campaign-editor-title">
    <header><h2 id="campaign-editor-title">{campaign ? 'Editar campaña' : 'Nueva campaña'}</h2>
      <ol className="campaign-steps">{steps.map((label, index) => <li key={label} aria-current={index === step ? 'step' : undefined}>{label}</li>)}</ol>
    </header>
    <form className="crm-form" onSubmit={advance}>
      {step === 0 && <>
        <label>Nombre de la campaña<input required maxLength={100} value={draft.name} onChange={event => set('name', event.target.value)} /></label>
        <label>Línea de WhatsApp<select required value={draft.channelAccountId} onChange={event => set('channelAccountId', event.target.value)}>
          <option value="">Elegí una línea conectada</option>{channels.map(line => <option key={line.id} value={line.id} disabled={line.connection_status !== 'connected' && line.id !== draft.channelAccountId}>{line.display_name}{line.phone_number ? ` · ${line.phone_number}` : ''}{line.connection_status !== 'connected' ? ' (desconectada)' : ''}</option>)}
        </select></label>
        {!channels.some(line => line.connection_status === 'connected') && <p className="details-hint">Conectá una línea en Canales para lanzar una campaña.</p>}
      </>}
      {step === 1 && <>
        <fieldset className="campaign-tags"><legend>Etiquetas</legend>
          {tags.length ? tags.map(tag => <label key={tag.id}><input type="checkbox" checked={draft.tagIds.includes(tag.id)} onChange={event => set('tagIds', event.target.checked ? [...draft.tagIds, tag.id] : draft.tagIds.filter(id => id !== tag.id))} />{tag.name}</label>) : <p className="details-hint">Todavía no hay etiquetas.</p>}
        </fieldset>
        <label>Etapa del embudo<select value={draft.stageId} onChange={event => set('stageId', event.target.value)}><option value="">Elegir etapa (opcional)</option>{stages.map(stage => <option key={stage.id} value={stage.id}>{stage.name}</option>)}</select></label>
        <p role="status" className="campaign-audience">{total !== null ? `${total} ${total === 1 ? 'destinatario habilitado' : 'destinatarios habilitados'}` : hasAudience && !previewError ? 'Calculando destinatarios…' : 'Elegí una etiqueta o una etapa.'}</p>
        <p className="details-hint">Se incluye a quien coincida con alguna etiqueta o con la etapa y tenga teléfono y consentimiento vigente.</p>
        {previewError && <p role="alert" className="channel-error">{previewError}</p>}
      </>}
      {step === 2 && <>
        <label>Mensaje<textarea required maxLength={1000} rows={5} value={draft.body} onChange={event => set('body', event.target.value)} /></label>
        <div><button type="button" className="channel-secondary" disabled={draft.body.length > 992} onClick={() => set('body', `${draft.body}{nombre}`)}>Insertar {'{nombre}'}</button><small className="details-hint"> {draft.body.length}/1000</small></div>
        <div className="campaign-preview"><h3>Vista previa</h3><p>{preview || 'Tu mensaje aparecerá acá.'}{'\n\n'}{footer}</p></div>
        <div className="campaign-fields">
          <label>Mensajes por minuto<input type="number" min={1} max={15} required value={draft.ratePerMinute} onChange={event => set('ratePerMinute', Number(event.target.value))} /></label>
          <label>Límite diario por línea<input type="number" min={1} max={500} required value={draft.dailyLimit} onChange={event => set('dailyLimit', Number(event.target.value))} /></label>
          <label>Desde (hora argentina)<input type="time" required value={draft.sendWindowStart} onChange={event => set('sendWindowStart', event.target.value)} /></label>
          <label>Hasta (hora argentina)<input type="time" required value={draft.sendWindowEnd} onChange={event => set('sendWindowEnd', event.target.value)} /></label>
          <label>Programar inicio (opcional, hora argentina)<input type="datetime-local" value={draft.scheduledAt} onChange={event => set('scheduledAt', event.target.value)} /></label>
        </div>
      </>}
      {error && <p role="alert" className="channel-error">{error}</p>}
      <footer><button type="button" className="channel-secondary" disabled={busy} onClick={() => step ? setStep(value => value - 1) : close()}>{step ? 'Atrás' : 'Cancelar'}</button>
        <button type="submit" className="button-primary" disabled={busy || (step === 1 && total === null)}>{busy ? 'Guardando…' : step === 2 ? 'Guardar borrador' : 'Continuar'}</button></footer>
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
      <section className="crm-card campaign-summary">
        <div className="campaign-summary-heading"><h2>{campaign.name}</h2><span className="campaign-state" data-state={campaign.status}>{labels[campaign.status]}</span></div>
        <p>Línea {campaign.channel_name}{campaign.scheduled_at ? ` · Programada para ${formatter.format(new Date(campaign.scheduled_at))}` : ''}</p>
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
      {campaign.status !== 'draft' && <section className="crm-card campaign-recipients"><header><h3>Destinatarios</h3>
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

  return <section className="crm-page" aria-labelledby="campaigns-title">
    <header className="crm-header"><h1 id="campaigns-title">Campañas</h1>
      {!selected && !editing && <button type="button" className="button-primary" onClick={() => setEditing({ campaign: null })}>Nueva campaña</button>}
    </header>
    <p className="campaign-warning">WhatsApp Web no es oficial: los envíos masivos pueden provocar el bloqueo de la línea.</p>
    {editing ? <CampaignWizard key={editing.campaign?.id ?? 'new'} token={token} campaign={editing.campaign} close={() => setEditing(null)} saved={id => { setEditing(null); setSelected(id); }} />
      : selected ? <CampaignDetail key={selected} token={token} id={selected} close={() => setSelected(null)} edit={campaign => setEditing({ campaign })} />
        : <>
          {error && <p role="alert" className="channel-error">{error}</p>}
          {campaigns?.length ? <ul className="crm-card campaign-list">{campaigns.map(campaign => <li key={campaign.id}>
            <button type="button" onClick={() => setSelected(campaign.id)}><span><strong>{campaign.name}</strong><small>{campaign.channel_name}</small></span>
              <span className="campaign-state" data-state={campaign.status}>{labels[campaign.status]}</span><span>{campaign.sent} de {campaign.total} enviados</span></button>
          </li>)}</ul> : <p className="inbox-empty">{campaigns ? 'Todavía no hay campañas.' : !error ? 'Cargando campañas…' : ''}</p>}
        </>}
  </section>;
}
