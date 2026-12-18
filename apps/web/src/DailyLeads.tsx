import { useEffect, useState } from 'react';
import { inboxDayKey } from './chat-display.js';
import type { LeadStage } from './leads.js';

const metrics: [LeadStage, string][] = [
  ['incoming', 'Leads entrantes'], ['converted', 'Convertidos'], ['lost', 'Leads perdidos'],
];

const demoLeads = [
  ['marioctw123', '00:14', 1500],
  ['lucia123421', '00:27', 4500],
  ['martincitywin123', '00:38', 0],
  ['sofiactw7821', '01:06', 3000],
  ['nico48392', '01:23', 0],
  ['camilawin921', '02:15', 0],
  ['diegoctw834', '03:42', 11500],
  ['florencia321', '05:18', 0],
  ['lucaswin567', '07:24', 0],
  ['julieta12893', '08:13', 2000],
  ['agusctw453', '09:32', 0],
  ['federico5831', '10:17', 7500],
  ['belenwin234', '11:08', 0],
  ['matiasctw987', '12:35', 0],
  ['valentina483', '13:42', 5500],
  ['pabloctw621', '14:16', 0],
  ['rociowin753', '15:28', 0],
] as const;
const currency = new Intl.NumberFormat('es-AR', { style: 'currency', currency: 'ARS', maximumFractionDigits: 0 });

export function DemoLeadsReport() {
  const converted = demoLeads.filter(([, , amount]) => amount > 0).length;
  const total = demoLeads.reduce((sum, [, , amount]) => sum + amount, 0 as number);
  return <section className="platform-section demo-leads-report">
    <h2>Demostración · Datos ficticios</h2>
    <p>17/12/2026 · Todos los registros, conversiones y cargas de este listado son simulados.</p>
    <dl className="lead-metrics">
      <div><dt>Leads entrantes simulados</dt><dd>{demoLeads.length}</dd></div>
      <div><dt>Convertidos simulados</dt><dd>{converted}</dd></div>
      <div><dt>Pendientes simulados</dt><dd>{demoLeads.length - converted}</dd></div>
      <div><dt>Cargas simuladas</dt><dd>{currency.format(total)}</dd></div>
    </dl>
    <div className="demo-leads-table-wrap"><table className="demo-leads-table">
      <caption>Clientes ficticios y cargas de demostración (ARS)</caption>
      <thead><tr><th scope="col">Usuario ficticio</th><th scope="col">Hora</th><th scope="col">Estado simulado</th><th scope="col">Carga simulada</th></tr></thead>
      <tbody>{demoLeads.map(([name, hour, amount]) => <tr key={name}><td>{name}</td><td>{hour}</td>
        <td><span className="conversation-status" data-status={amount ? 'incoming' : 'pending'}>{amount ? 'Convertido' : 'Pendiente'}</span></td>
        <td>{amount ? currency.format(amount) : '—'}</td></tr>)}</tbody>
    </table></div>
  </section>;
}

export function DailyLeads({ token }: { token: string }) {
  const [demo, setDemo] = useState(false);
  const [day, setDay] = useState(() => inboxDayKey(new Date()));
  const [result, setResult] = useState<{ day: string; totals: Record<LeadStage, number> }>();
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const response = await fetch(`/api/leads/daily?day=${encodeURIComponent(day)}`, {
          headers: { Authorization: `Bearer ${token}` }, signal: controller.signal,
        });
        if (!response.ok) throw new Error();
        const totals = await response.json() as Record<LeadStage, number>;
        if (!controller.signal.aborted) { setResult({ day, totals }); setError(''); }
      } catch { if (!controller.signal.aborted) setError('No se pudo actualizar el resumen de leads.'); }
    }
    void load();
    const timer = window.setInterval(() => void load(), 15_000);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [token, day]);
  return <div className="platform-workspace"><div className="platform lead-report">
    <header className="inbox-header"><h1>Leads por día</h1><p>De 00:00 a 23:59, hora argentina.</p>
      <div className="lead-report-tabs" aria-label="Tipo de informe"><button type="button" className="platform-action" aria-pressed={!demo} onClick={() => setDemo(false)}>Resultados reales</button>
        <button type="button" className="platform-action" aria-pressed={demo} onClick={() => setDemo(true)}>Demostración</button></div>
    </header>
    {demo ? <DemoLeadsReport /> : <section className="platform-section">
      <label>Fecha <input type="date" value={day} max={inboxDayKey(new Date())} onChange={event => {
        if (event.target.value) { setError(''); setDay(event.target.value); }
      }} /></label>
      {error && <p role="alert">{error}</p>}
      <dl className="lead-metrics" aria-live="polite">
        {metrics.map(([stage, label]) => <div key={stage}><dt>{label}</dt><dd>{result?.day === day ? result.totals[stage] : '—'}</dd></div>)}
      </dl>
      <p>Los entrantes se cuentan por su primer mensaje. Los convertidos y perdidos se cuentan por la última etapa marcada en la fecha elegida.</p>
    </section>}
  </div></div>;
}
