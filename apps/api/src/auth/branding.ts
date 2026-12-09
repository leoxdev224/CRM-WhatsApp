import { SaxesParser } from 'saxes';
import type { FastifyInstance, preHandlerAsyncHookHandler } from 'fastify';
import type { Pool } from 'pg';
import { audit, transaction } from './platform.js';

const svgNamespace = 'http://www.w3.org/2000/svg';
const elements = new Set('svg g path rect circle ellipse line polyline polygon defs linearGradient radialGradient stop clipPath title desc text tspan'.split(' '));
const attributes = new Set('xmlns id viewBox version width height x y x1 x2 y1 y2 cx cy r rx ry fx fy fr d points transform fill fill-opacity fill-rule stroke stroke-width stroke-opacity stroke-linecap stroke-linejoin stroke-miterlimit stroke-dasharray stroke-dashoffset opacity offset stop-color stop-opacity gradientUnits gradientTransform preserveAspectRatio clip-path clip-rule font-size font-family font-weight text-anchor dominant-baseline'.split(' '));
const maxLogo = 1_048_576;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const fields = 'slug, name, brand_name AS "displayName", brand_color AS color, brand_logo AS logo';

function escapeXml(value: string) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

/** Rebuild SVG from static elements and attributes, dropping unsupported subtrees. */
function sanitizeSvg(bytes: Buffer) {
  const xml = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const parser = new SaxesParser({ xmlns: true });
  const output: string[] = [];
  const stack: { render: boolean; text: boolean }[] = [];
  const textElements = new Set(['title', 'desc', 'text', 'tspan']);
  let hasArtwork = false;
  const reject = () => { throw new Error('SVG no admitido'); };
  parser.on('doctype', reject);
  parser.on('opentag', node => {
    const root = stack.length === 0;
    const isStatic = node.uri === svgNamespace && !node.prefix && elements.has(node.local);
    if (root && (!isStatic || node.local !== 'svg')) reject();
    const render = isStatic && stack.at(-1)?.render !== false;
    stack.push({ render, text: render && textElements.has(node.local) });
    if (!render) return;
    if (!root && !['title', 'desc', 'defs'].includes(node.local)) hasArtwork = true;
    const safe = Object.values(node.attributes).filter(attr => !attr.prefix && !attr.uri &&
      attr.name !== 'xmlns' && attributes.has(attr.name) && !attr.value.includes('\\') &&
      (!/url\s*\(/i.test(attr.value) || /^url\(#[\w.-]+\)$/.test(attr.value)));
    const serialized = safe.map(attr => ` ${attr.name}="${escapeXml(attr.value)}"`).join('');
    output.push(`<${node.local}${root ? ' xmlns="' + svgNamespace + '"' : ''}${serialized}${node.isSelfClosing ? '/>' : '>'}`);
  });
  parser.on('text', value => { if (stack.at(-1)?.text) output.push(escapeXml(value)); });
  parser.on('closetag', node => { if (stack.pop()?.render && !node.isSelfClosing) output.push(`</${node.local}>`); });
  parser.write(xml).close();
  const result = Buffer.from(output.join(''), 'utf-8');
  return hasArtwork && result.length <= maxLogo ? result : null;
}

function sanitizeLogo(value: string): string | null {
  const match = /^data:image\/(png|svg\+xml);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (!match || value.length > 1_398_130) return null;
  const bytes = Buffer.from(match[2]!, 'base64');
  if (bytes.length > maxLogo || bytes.toString('base64') !== match[2]) return null;
  if (match[1] === 'png') {
    const valid = bytes.length >= 45 && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) &&
      bytes.toString('ascii', 12, 16) === 'IHDR' && bytes.readUInt32BE(8) === 13 &&
      [bytes.readUInt32BE(16), bytes.readUInt32BE(20)].every(size => size > 0 && size <= 4096) &&
      bytes.subarray(-12).equals(Buffer.from('0000000049454e44ae426082', 'hex'));
    return valid ? value : null;
  }
  try {
    const clean = sanitizeSvg(bytes);
    return clean ? 'data:image/svg+xml;base64,' + clean.toString('base64') : null;
  } catch { return null; }
}

export function registerBranding(app: FastifyInstance, pool: Pool, operator: preHandlerAsyncHookHandler, master: preHandlerAsyncHookHandler) {
  app.get<{ Params: { slug: string } }>('/api/public/brand/:slug', async ({ params }, reply) => {
    if (!/^[a-z0-9-]{1,64}$/.test(params.slug)) return reply.code(404).send();
    const { rows: [brand] } = await pool.query(`SELECT ${fields} FROM organizations
      WHERE slug=$1 AND status='active' AND archived_at IS NULL`, [params.slug]);
    return brand ? { brand } : reply.code(404).send();
  });

  for (const [path, guard] of [
    ['/api/organization/brand', operator],
    ['/api/platform/organizations/:organizationId/brand', master],
  ] as const) {
    app.get<{ Params: { organizationId?: string } }>(path, { preHandler: guard }, async (request, reply) => {
      const id = request.principal?.organization_id ?? request.params.organizationId ?? '';
      if (!uuid.test(id)) return reply.code(404).send();
      const { rows: [brand] } = await pool.query(`SELECT ${fields} FROM organizations WHERE id=$1 AND archived_at IS NULL`, [id]);
      return brand ? { brand } : reply.code(404).send();
    });
    app.put<{ Params: { organizationId?: string } }>(path, { preHandler: guard, bodyLimit: 1_450_000 }, async (request, reply) => {
      const id = request.principal?.organization_id ?? request.params.organizationId ?? '';
      if (!uuid.test(id)) return reply.code(404).send();
      const body = request.body as Record<string, unknown> | null;
      const name = typeof body?.displayName === 'string' ? body.displayName.trim() || null : body?.displayName;
      const color = body?.color;
      const logo = body?.logo;
      const sanitized = typeof logo === 'string' ? sanitizeLogo(logo) : null;
      if (!(name === null || (typeof name === 'string' && name.length <= 100 && !name.includes('\0'))) ||
          !(color === null || (typeof color === 'string' && /^#[0-9a-fA-F]{6}$/.test(color))) ||
          !(logo === undefined || logo === null || sanitized !== null)) {
        return reply.code(400).send({ error: 'Revisá el nombre, el color y el logo. Usá PNG o SVG sin contenido activo, de hasta 1 MB.' });
      }
      const brand = await transaction(pool, async (db) => {
        const { rows: [updated] } = await db.query(`UPDATE organizations SET brand_name=$2,brand_color=$3,
          brand_logo=CASE WHEN $4::boolean THEN $5 ELSE brand_logo END
          WHERE id=$1 AND archived_at IS NULL RETURNING ${fields}`, [id, name, color, logo !== undefined, sanitized]);
        if (updated) await audit(db, id, request.principal!.id, 'platform.brand.update', id, 200);
        return updated;
      });
      return brand ? { brand } : reply.code(404).send();
    });
  }
}
