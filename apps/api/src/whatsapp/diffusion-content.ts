export type MediaKind = 'image' | 'video' | 'document' | 'audio';
export type DiffusionMedia = { kind: MediaKind; data: Buffer; mimeType: string; fileName: string };
export const maxDiffusionMedia = 8 * 1024 * 1024;
export const mediaTypes: Record<MediaKind, readonly string[]> = {
  image: ['image/jpeg', 'image/png', 'image/webp'],
  video: ['video/mp4', 'video/3gpp'],
  document: ['application/pdf', 'text/plain', 'application/msword',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
  audio: ['audio/mpeg', 'audio/mp4', 'audio/aac', 'audio/ogg', 'audio/ogg; codecs=opus'],
};

export function isMediaKind(kind: unknown): kind is MediaKind {
  return typeof kind === 'string' && Object.hasOwn(mediaTypes, kind);
}

export function renderDiffusionText(template: string, sender: string, recipient: string) {
  return template.replaceAll(/\{(remitente|destinatario)\}/g, (_, key: string) => key === 'remitente' ? sender : recipient);
}

// Sample the interval first, then move a candidate outside the active window to its next opening.
export const scheduleDiffusion = `next_channel_diffusion_slot(
  now()+make_interval(secs=>min_seconds+floor(random()*(max_seconds-min_seconds+1))),
  start_minute,end_minute,active_days
)`;
