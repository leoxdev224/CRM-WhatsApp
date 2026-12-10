const shortTime = new Intl.DateTimeFormat('es-AR', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const inboxZone = 'America/Argentina/Buenos_Aires';
const inboxClock = new Intl.DateTimeFormat('es-AR', { timeZone: inboxZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const inboxDate = new Intl.DateTimeFormat('es-AR', { timeZone: inboxZone, day: 'numeric', month: 'short' });
const dayKey = new Intl.DateTimeFormat('sv-SE', { timeZone: inboxZone, year: 'numeric', month: '2-digit', day: '2-digit' });
const fullDate = new Intl.DateTimeFormat('es-AR', { dateStyle: 'long' });

export function contactTitle(name: string, kind: string, phone?: string | null) {
  if (kind === 'group') return `Grupo · ${name.replace(/@g\.us$/, '')}`;
  if (name.endsWith('@lid')) return phone || 'Contacto de WhatsApp';
  return name;
}

export function initials(name: string) {
  return name.trim().split(/\s+/).slice(0, 2).map((part) => Array.from(part)[0] ?? '').join('').toUpperCase() || '?';
}

export function messageTime(value: string) {
  return shortTime.format(new Date(value));
}

export function messageDay(value: string) {
  const date = new Date(value);
  return date.toDateString() === new Date().toDateString() ? 'Hoy' : fullDate.format(date);
}

export function inboxDayKey(value: string | number | Date) {
  return dayKey.format(new Date(value));
}

export function avatarTone(name: string) {
  let hash = 0;
  for (const character of name.trim().toLowerCase()) hash = (Math.imul(hash, 31) + character.codePointAt(0)!) >>> 0;
  return hash % 8;
}

export function inboxTime(value: string, now = new Date()) {
  const date = new Date(value);
  const today = inboxDayKey(now);
  const day = inboxDayKey(date);
  if (day === today) return inboxClock.format(date);
  const yesterday = new Date(Date.parse(today) - 86_400_000).toISOString().slice(0, 10);
  return day === yesterday ? 'Ayer' : inboxDate.format(date).replace('.', '');
}
