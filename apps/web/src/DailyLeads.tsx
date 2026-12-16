import { useEffect, useState } from 'react';
import { inboxDayKey } from './chat-display.js';
import type { LeadStage } from './leads.js';

const metrics: [LeadStage, string][] = [
  ['incoming', 'Leads entrantes'], ['converted', 'Convertidos'], ['lost', 'Leads perdidos'],
];

export function DailyLeads({ token }: { token: string }) {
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
    <header className="inbox-header"><h1>Leads por día</h1><p>De 00:00 a 23:59, hora argentina.</p></header>
    <section className="platform-section">
      <label>Fecha <input type="date" value={day} max={inboxDayKey(new Date())} onChange={event => {
        if (event.target.value) { setError(''); setDay(event.target.value); }
      }} /></label>
      {error && <p role="alert">{error}</p>}
      <dl className="lead-metrics" aria-live="polite">
        {metrics.map(([stage, label]) => <div key={stage}><dt>{label}</dt><dd>{result?.day === day ? result.totals[stage] : '—'}</dd></div>)}
      </dl>
      <p>Los entrantes se cuentan por su primer mensaje. Los convertidos y perdidos se cuentan por la última etapa marcada en la fecha elegida.</p>
    </section>
  </div></div>;
}
