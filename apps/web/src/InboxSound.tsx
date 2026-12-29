import { useEffect, useRef, useState } from 'react';
import { Icon } from './Icon.js';

function chime(audio: AudioContext) {
  const start = audio.currentTime;
  for (const [frequency, delay] of [[660, 0], [880, .095]] as const) {
    const note = audio.createOscillator();
    const volume = audio.createGain();
    const time = start + delay;
    note.frequency.value = frequency;
    volume.gain.setValueAtTime(0, time);
    volume.gain.linearRampToValueAtTime(.11, time + .018);
    volume.gain.linearRampToValueAtTime(0, time + .14);
    note.connect(volume).connect(audio.destination);
    note.onended = () => { note.disconnect(); volume.disconnect(); };
    note.start(time);
    note.stop(time + .14);
  }
}

export function InboxSound({ token }: { token: string }) {
  const context = useRef<AudioContext>(null);
  const [enabled, setEnabled] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => () => {
    const audio = context.current;
    context.current = null;
    if (audio && audio.state !== 'closed') void audio.close().catch(() => {});
  }, []);

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    let cursor: string | null | undefined;
    let timer: ReturnType<typeof setTimeout>;
    async function check() {
      try {
        const response = await fetch('/api/inbox/arrivals', {
          headers: { Authorization: `Bearer ${token}` }, signal: controller.signal,
        });
        if (!response.ok) return;
        const { cursor: latest } = await response.json() as { cursor: string | null };
        if (controller.signal.aborted) return;
        if (cursor !== undefined && latest && (!cursor || latest > cursor)) {
          const audio = context.current;
          if (audio?.state === 'running') chime(audio);
          else setEnabled(false);
        }
        if (cursor === undefined || (latest && (!cursor || latest > cursor))) cursor = latest;
      } catch { /* Keep the last arrival so a temporary network error doesn't reset the baseline. */ }
      finally { if (!controller.signal.aborted) timer = setTimeout(() => void check(), 4000); }
    }
    void check();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [enabled, token]);

  async function toggle() {
    setError('');
    if (enabled) { setEnabled(false); return; }
    try {
      const audio = context.current ?? new AudioContext();
      context.current = audio;
      await audio.resume();
      if (context.current === audio) setEnabled(audio.state === 'running');
    } catch { setError('No se pudo activar el sonido.'); }
  }

  return <div className="inbox-sound">
    <button type="button" className="theme-toggle platform-action" aria-pressed={enabled} onClick={() => void toggle()}>
      <Icon name="bell" /><span>{enabled ? 'Sonido activado' : 'Activar sonido'}</span>
    </button>
    {error && <small role="status">{error}</small>}
  </div>;
}
