const shortTime = new Intl.DateTimeFormat('es-AR', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const shortDate = new Intl.DateTimeFormat('es-AR', { day: 'numeric', month: 'short' });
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

export function inboxTime(value: string) {
  const date = new Date(value);
  const now = new Date();
  if (date.toDateString() === now.toDateString()) return shortTime.format(date);
  return date.getFullYear() === now.getFullYear() ? shortDate.format(date) : date.toLocaleDateString('es-AR');
}
