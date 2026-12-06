import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerAsyncHookHandler } from 'fastify';
import type { Pool, PoolClient } from 'pg';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const color = /^#[0-9a-f]{6}$/;
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_IMPORT_ROWS = 5000;

/** Normaliza un teléfono a +E.164. Devuelve null si está vacío y undefined si no es válido. */
export function normalizePhone(value: unknown): string | null | undefined {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  let text = String(value).trim();
  if (!text) return null;
  text = text.replace(/[\s().\-]/g, '');
  if (text.startsWith('00')) text = text.slice(2);
  else if (text.startsWith('+')) text = text.slice(1);
  return /^[1-9][0-9]{6,14}$/.test(text) ? `+${text}` : undefined;
}

function normalizeEmail(value: unknown): string | null | undefined {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') return undefined;
  const text = value.trim().toLowerCase();
  if (!text) return null;
  return text.length <= 254 && emailPattern.test(text) ? text : undefined;
}

const text = (value: unknown, max: number) => typeof value === 'string' && value.trim().length > 0 && value.trim().length <= max;
const org = (request: FastifyRequest) => request.principal!.organization_id as string;
const uuidList = (value: unknown, max = 50): string[] | null =>
  Array.isArray(value) && value.length <= max && value.every((item) => typeof item === 'string' && uuid.test(item)) ? [...new Set(value as string[])] : null;

async function transaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}

function pgCode(error: unknown) { return (error as { code?: string; constraint?: string }) ?? {}; }

const tagsJson = `COALESCE((SELECT json_agg(json_build_object('id',t.id,'name',t.name,'color',t.color) ORDER BY lower(t.name))
  FROM contact_tags ct JOIN tags t ON t.id=ct.tag_id AND t.organization_id=ct.organization_id
  WHERE ct.contact_id=c.id AND ct.organization_id=c.organization_id), '[]'::json)`;
const contactColumns = `c.id,c.display_name,c.phone_number,c.email,c.notes,c.source,c.marketing_opt_in,c.opt_in_at,c.opted_out_at,c.stage_id,c.created_at,
  ${tagsJson} AS tags,
  (SELECT max(conv.last_message_at) FROM conversations conv WHERE conv.contact_id=c.id AND conv.organization_id=c.organization_id) AS last_message_at`;

async function setContactTags(db: PoolClient, organization: string, contact: string, tagIds: string[]) {
  await db.query('DELETE FROM contact_tags WHERE contact_id=$1 AND organization_id=$2', [contact, organization]);
  if (tagIds.length) await db.query(`INSERT INTO contact_tags (organization_id,contact_id,tag_id)
    SELECT $1,$2,t.id FROM tags t WHERE t.organization_id=$1 AND t.id = ANY($3::uuid[]) ON CONFLICT DO NOTHING`, [organization, contact, tagIds]);
}

export function registerContactRoutes(app: FastifyInstance, pool: Pool, requireOperator: preHandlerAsyncHookHandler) {
  const guarded = { preHandler: requireOperator };
  const notFound = (reply: FastifyReply, what = 'Contacto') => reply.code(404).send({ error: `${what} no encontrado` });

  // ---------- Contactos ----------
  app.get('/api/contacts', guarded, async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    const { search = '', tag = '', stage = '', optIn = '', limit = '50', offset = '0' } = query;
    if ([search, tag, stage, optIn, limit, offset].some((value) => typeof value !== 'string') ||
      (search as string).length > 100 || (tag !== '' && !uuid.test(tag as string)) ||
      (stage !== '' && stage !== 'none' && !uuid.test(stage as string)) || !['', 'yes', 'no'].includes(optIn as string) ||
      !/^\d+$/.test(limit as string) || Number(limit) < 1 || Number(limit) > 200 ||
      !/^\d+$/.test(offset as string) || Number(offset) > 100000) return reply.code(400).send({ error: 'Filtros inválidos' });
    const result = await pool.query(`SELECT ${contactColumns}, count(*) OVER() AS total FROM contacts c
      WHERE c.organization_id=$1
        AND ($2='' OR position(lower($2) in lower(concat_ws(' ',c.display_name,c.phone_number,c.email)))>0)
        AND ($3='' OR EXISTS (SELECT 1 FROM contact_tags ct WHERE ct.contact_id=c.id AND ct.organization_id=c.organization_id AND ct.tag_id::text=$3))
        AND ($4='' OR ($4='none' AND c.stage_id IS NULL) OR c.stage_id::text=$4)
        AND ($5='' OR c.marketing_opt_in = ($5='yes'))
      ORDER BY c.created_at DESC, c.id DESC LIMIT $6 OFFSET $7`,
    [org(request), (search as string).trim(), tag, stage, optIn, Number(limit), Number(offset)]);
    const total = Number(result.rows[0]?.total ?? 0);
    return { contacts: result.rows.map(({ total: _total, ...row }) => row), total };
  });

  app.get('/api/contacts/:id', guarded, async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!uuid.test(id)) return notFound(reply);
    const result = await pool.query(`SELECT ${contactColumns} FROM contacts c WHERE c.id=$1 AND c.organization_id=$2`, [id, org(request)]);
    return result.rows[0] ? { contact: result.rows[0] } : notFound(reply);
  });

  app.post('/api/contacts', guarded, async (request, reply) => {
    const body = request.body as Record<string, unknown> | null;
    const phone = normalizePhone(body?.phone);
    const email = normalizeEmail(body?.email);
    const tagIds = body?.tagIds === undefined ? [] : uuidList(body.tagIds);
    const stageId = body?.stageId ?? null;
    if (!body || !text(body.displayName, 100) || phone === undefined || email === undefined || tagIds === null ||
      (stageId !== null && (typeof stageId !== 'string' || !uuid.test(stageId))) ||
      (body.notes !== undefined && body.notes !== null && (typeof body.notes !== 'string' || body.notes.length > 4000)) ||
      (body.marketingOptIn !== undefined && typeof body.marketingOptIn !== 'boolean')) return reply.code(400).send({ error: 'Datos inválidos' });
    if (!phone) return reply.code(400).send({ error: 'Ingresá un número con código de país, por ejemplo +5491122334455.' });
    const organization = org(request);
    try {
      const id = await transaction(pool, async (db) => {
        if (stageId && !(await db.query('SELECT 1 FROM pipeline_stages WHERE id=$1 AND organization_id=$2', [stageId, organization])).rowCount) return null;
        const optIn = body.marketingOptIn === true;
        const { rows: [created] } = await db.query<{ id: string }>(`INSERT INTO contacts
          (organization_id,display_name,phone_number,email,notes,source,marketing_opt_in,opt_in_at,stage_id,stage_changed_at)
          VALUES ($1,$2,$3,$4,$5,'manual',$6,CASE WHEN $6 THEN now() END,$7,CASE WHEN $7::uuid IS NOT NULL THEN now() END) RETURNING id`,
        [organization, (body.displayName as string).trim(), phone, email, typeof body.notes === 'string' ? body.notes.trim() || null : null, optIn, stageId]);
        await setContactTags(db, organization, created!.id, tagIds);
        return created!.id;
      });
      if (!id) return reply.code(400).send({ error: 'Etapa inválida' });
      return reply.code(201).send({ id });
    } catch (error) {
      if (pgCode(error).code === '23505') return reply.code(409).send({ error: 'Ya existe un contacto con ese número.' });
      throw error;
    }
  });

  app.patch('/api/contacts/:id', guarded, async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = request.body as Record<string, unknown> | null;
    if (!uuid.test(id)) return notFound(reply);
    if (!body || typeof body !== 'object') return reply.code(400).send({ error: 'Datos inválidos' });
    const sets: string[] = []; const values: unknown[] = [id, org(request)];
    const add = (sql: string, value: unknown) => { values.push(value); sets.push(sql.replaceAll('?', `$${values.length}`)); };
    if (body.displayName !== undefined) { if (!text(body.displayName, 100)) return reply.code(400).send({ error: 'Nombre inválido' }); add('display_name=?', (body.displayName as string).trim()); }
    if (body.phone !== undefined) {
      const phone = normalizePhone(body.phone);
      if (phone === undefined) return reply.code(400).send({ error: 'Número inválido. Usá el código de país, por ejemplo +5491122334455.' });
      add('phone_number=?', phone);
    }
    if (body.email !== undefined) { const email = normalizeEmail(body.email); if (email === undefined) return reply.code(400).send({ error: 'Correo inválido' }); add('email=?', email); }
    if (body.notes !== undefined) {
      if (body.notes !== null && (typeof body.notes !== 'string' || body.notes.length > 4000)) return reply.code(400).send({ error: 'Notas inválidas' });
      add('notes=?', typeof body.notes === 'string' ? body.notes.trim() || null : null);
    }
    if (body.marketingOptIn !== undefined) {
      if (typeof body.marketingOptIn !== 'boolean') return reply.code(400).send({ error: 'Datos inválidos' });
      add('opt_in_at=CASE WHEN ?::boolean THEN COALESCE(c.opt_in_at, now()) END', body.marketingOptIn);
      add('marketing_opt_in=?', body.marketingOptIn);
    }
    if (body.stageId !== undefined) {
      if (body.stageId !== null && (typeof body.stageId !== 'string' || !uuid.test(body.stageId))) return reply.code(400).send({ error: 'Etapa inválida' });
      add('stage_changed_at=CASE WHEN c.stage_id IS DISTINCT FROM ?::uuid THEN now() ELSE c.stage_changed_at END', body.stageId);
      add('stage_id=?', body.stageId);
    }
    if (!sets.length) return reply.code(400).send({ error: 'Sin cambios' });
    try {
      const result = await pool.query(`UPDATE contacts c SET ${sets.join(',')} WHERE c.id=$1 AND c.organization_id=$2 RETURNING c.id`, values);
      return result.rowCount ? { id } : notFound(reply);
    } catch (error) {
      const { code, constraint } = pgCode(error);
      if (constraint === 'contacts_campaign_consent_check') return reply.code(409).send({ error: 'Este contacto pidió la baja de campañas.' });
      if (code === '23505') return reply.code(409).send({ error: 'Ya existe un contacto con ese número.' });
      if (code === '23503') return reply.code(400).send({ error: 'Etapa inválida' });
      throw error;
    }
  });

  app.put('/api/contacts/:id/tags', guarded, async (request, reply) => {
    const { id } = request.params as { id: string };
    const tagIds = uuidList((request.body as { tagIds?: unknown } | null)?.tagIds);
    if (!uuid.test(id)) return notFound(reply);
    if (!tagIds) return reply.code(400).send({ error: 'Etiquetas inválidas' });
    const organization = org(request);
    const found = await transaction(pool, async (db) => {
      if (!(await db.query('SELECT 1 FROM contacts WHERE id=$1 AND organization_id=$2 FOR UPDATE', [id, organization])).rowCount) return false;
      await setContactTags(db, organization, id, tagIds);
      return true;
    });
    if (!found) return notFound(reply);
    const result = await pool.query(`SELECT ${tagsJson} AS tags FROM contacts c WHERE c.id=$1 AND c.organization_id=$2`, [id, organization]);
    return { tags: result.rows[0]?.tags ?? [] };
  });

  app.delete('/api/contacts/:id', guarded, async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!uuid.test(id)) return notFound(reply);
    const organization = org(request);
    const result = await transaction(pool, async (db) => {
      if (!(await db.query('SELECT 1 FROM contacts WHERE id=$1 AND organization_id=$2 FOR UPDATE', [id, organization])).rowCount) return 404;
      if ((await db.query('SELECT 1 FROM conversations WHERE contact_id=$1 AND organization_id=$2 LIMIT 1', [id, organization])).rowCount) return 409;
      await db.query('DELETE FROM contacts WHERE id=$1 AND organization_id=$2', [id, organization]);
      return 204;
    });
    if (result === 409) return reply.code(409).send({ error: 'Este contacto tiene conversaciones guardadas y no se puede eliminar.' });
    return result === 204 ? reply.code(204).send() : notFound(reply);
  });

  // Importación desde CSV/Excel: el navegador convierte el archivo en filas.
  app.post('/api/contacts/import', { ...guarded, bodyLimit: 3 * 1024 * 1024 }, async (request, reply) => {
    const body = request.body as { rows?: unknown; tagIds?: unknown; marketingOptIn?: unknown } | null;
    const tagIds = body?.tagIds === undefined ? [] : uuidList(body.tagIds);
    if (!body || !Array.isArray(body.rows) || body.rows.length === 0 || body.rows.length > MAX_IMPORT_ROWS || tagIds === null ||
      (body.marketingOptIn !== undefined && typeof body.marketingOptIn !== 'boolean')) {
      return reply.code(400).send({ error: `Enviá entre 1 y ${MAX_IMPORT_ROWS} filas.` });
    }
    const optIn = body.marketingOptIn === true;
    const rejected: Array<{ row: number; reason: string }> = [];
    const byPhone = new Map<string, { name: string; email: string | null; tags: string[] }>();
    body.rows.forEach((raw, index) => {
      const row = (raw ?? {}) as Record<string, unknown>;
      const phone = normalizePhone(row.phone);
      if (!phone) { rejected.push({ row: index + 1, reason: 'Número inválido o vacío' }); return; }
      const email = normalizeEmail(row.email);
      const name = typeof row.name === 'string' && row.name.trim() ? row.name.trim().slice(0, 100) : phone;
      const tags = Array.isArray(row.tags) ? row.tags.filter((tag): tag is string => typeof tag === 'string' && tag.trim().length > 0 && tag.trim().length <= 40).map((tag) => tag.trim()).slice(0, 20) : [];
      const previous = byPhone.get(phone);
      byPhone.set(phone, { name: previous && name === phone ? previous.name : name, email: email ?? previous?.email ?? null, tags: [...new Set([...(previous?.tags ?? []), ...tags])] });
    });
    const organization = org(request);
    const entries = [...byPhone.entries()];
    const outcome = await transaction(pool, async (db) => {
      if (!entries.length) return { created: 0, updated: 0 };
      const { rows } = await db.query<{ id: string; phone_number: string; inserted: boolean }>(`INSERT INTO contacts
        (organization_id,display_name,phone_number,email,source,marketing_opt_in,opt_in_at)
        SELECT $1, r.name, r.phone, r.email, 'import', $5, CASE WHEN $5 THEN now() END
        FROM unnest($2::text[], $3::text[], $4::text[]) AS r(name, phone, email)
        ON CONFLICT (organization_id, phone_number) WHERE phone_number IS NOT NULL DO UPDATE SET
          email = COALESCE(contacts.email, EXCLUDED.email)
        RETURNING id, phone_number, (xmax = 0) AS inserted`,
      [organization, entries.map(([, row]) => row.name), entries.map(([phone]) => phone), entries.map(([, row]) => row.email), optIn]);
      const idByPhone = new Map(rows.map((row) => [row.phone_number, row.id]));
      const tagNames = [...new Set(entries.flatMap(([, row]) => row.tags))];
      if (tagNames.length) {
        await db.query(`INSERT INTO tags (organization_id,name) SELECT $1, n FROM unnest($2::text[]) AS n
          ON CONFLICT (organization_id, lower(name)) DO NOTHING`, [organization, tagNames]);
      }
      const pairs = entries.flatMap(([phone, row]) => row.tags.map((tag) => [idByPhone.get(phone)!, tag.toLowerCase()] as const));
      if (pairs.length) await db.query(`INSERT INTO contact_tags (organization_id,contact_id,tag_id)
        SELECT $1, p.contact, t.id FROM unnest($2::uuid[], $3::text[]) AS p(contact, tag)
        JOIN tags t ON t.organization_id=$1 AND lower(t.name)=p.tag ON CONFLICT DO NOTHING`,
      [organization, pairs.map(([contact]) => contact), pairs.map(([, tag]) => tag)]);
      if (tagIds.length) await db.query(`INSERT INTO contact_tags (organization_id,contact_id,tag_id)
        SELECT $1, c, t.id FROM unnest($2::uuid[]) AS c JOIN tags t ON t.organization_id=$1 AND t.id = ANY($3::uuid[]) ON CONFLICT DO NOTHING`,
      [organization, rows.map((row) => row.id), tagIds]);
      const created = rows.filter((row) => row.inserted).length;
      return { created, updated: rows.length - created };
    });
    return reply.code(200).send({ ...outcome, rejected: rejected.length, errors: rejected.slice(0, 50) });
  });

  // ---------- Etiquetas ----------
  app.get('/api/tags', guarded, async (request) => {
    const result = await pool.query(`SELECT t.id,t.name,t.color,
      (SELECT count(*)::int FROM contact_tags ct WHERE ct.tag_id=t.id AND ct.organization_id=t.organization_id) AS contacts
      FROM tags t WHERE t.organization_id=$1 ORDER BY lower(t.name), t.id`, [org(request)]);
    return { tags: result.rows };
  });
  app.post('/api/tags', guarded, async (request, reply) => {
    const body = request.body as { name?: unknown; color?: unknown } | null;
    if (!text(body?.name, 40) || (body!.color !== undefined && (typeof body!.color !== 'string' || !color.test(body!.color)))) return reply.code(400).send({ error: 'Etiqueta inválida' });
    const result = await pool.query(`INSERT INTO tags (organization_id,name,color) VALUES ($1,$2,COALESCE($3,'#22c55e'))
      ON CONFLICT (organization_id, lower(name)) DO NOTHING RETURNING id,name,color`, [org(request), (body!.name as string).trim(), body!.color ?? null]);
    return result.rows[0] ? reply.code(201).send(result.rows[0]) : reply.code(409).send({ error: 'Ya existe una etiqueta con ese nombre.' });
  });
  app.patch('/api/tags/:id', guarded, async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = request.body as { name?: unknown; color?: unknown } | null;
    if (!uuid.test(id)) return notFound(reply, 'Etiqueta');
    if (!body || (body.name === undefined && body.color === undefined) || (body.name !== undefined && !text(body.name, 40)) ||
      (body.color !== undefined && (typeof body.color !== 'string' || !color.test(body.color)))) return reply.code(400).send({ error: 'Etiqueta inválida' });
    try {
      const result = await pool.query(`UPDATE tags SET name=COALESCE($3,name), color=COALESCE($4,color) WHERE id=$1 AND organization_id=$2 RETURNING id,name,color`,
        [id, org(request), typeof body.name === 'string' ? body.name.trim() : null, body.color ?? null]);
      return result.rows[0] ?? notFound(reply, 'Etiqueta');
    } catch (error) {
      if (pgCode(error).code === '23505') return reply.code(409).send({ error: 'Ya existe una etiqueta con ese nombre.' });
      throw error;
    }
  });
  app.delete('/api/tags/:id', guarded, async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!uuid.test(id)) return notFound(reply, 'Etiqueta');
    const result = await pool.query('DELETE FROM tags WHERE id=$1 AND organization_id=$2', [id, org(request)]);
    return result.rowCount ? reply.code(204).send() : notFound(reply, 'Etiqueta');
  });

  // ---------- Embudo ----------
  app.get('/api/pipeline', guarded, async (request, reply) => {
    const { search = '', tag = '' } = request.query as Record<string, unknown>;
    if (typeof search !== 'string' || search.length > 100 || typeof tag !== 'string' || (tag !== '' && !uuid.test(tag))) return reply.code(400).send({ error: 'Filtros inválidos' });
    const organization = org(request);
    const [stages, contacts] = await Promise.all([
      pool.query(`SELECT s.id,s.name,s.color,s.position,
        (SELECT count(*)::int FROM contacts c WHERE c.stage_id=s.id AND c.organization_id=s.organization_id) AS total
        FROM pipeline_stages s WHERE s.organization_id=$1 ORDER BY s.position, s.id`, [organization]),
      pool.query(`SELECT * FROM (SELECT ${contactColumns}, c.stage_changed_at,
          row_number() OVER (PARTITION BY c.stage_id ORDER BY COALESCE(c.stage_changed_at, c.created_at) DESC, c.id DESC) AS rank
        FROM contacts c WHERE c.organization_id=$1
          AND ($2='' OR position(lower($2) in lower(concat_ws(' ',c.display_name,c.phone_number,c.email)))>0)
          AND ($3='' OR EXISTS (SELECT 1 FROM contact_tags ct WHERE ct.contact_id=c.id AND ct.organization_id=c.organization_id AND ct.tag_id::text=$3))
        ) ranked WHERE rank <= 100`, [organization, search.trim(), tag]),
    ]);
    const unstaged = await pool.query('SELECT count(*)::int AS total FROM contacts WHERE organization_id=$1 AND stage_id IS NULL', [organization]);
    return { stages: stages.rows, unstagedTotal: unstaged.rows[0]!.total, contacts: contacts.rows.map(({ rank: _rank, ...row }) => row) };
  });
  app.get('/api/pipeline/stages', guarded, async (request) => {
    const organization = org(request);
    const result = await pool.query('SELECT id,name,color,position FROM pipeline_stages WHERE organization_id=$1 ORDER BY position, id', [organization]);
    return { stages: result.rows };
  });
  app.post('/api/pipeline/stages', guarded, async (request, reply) => {
    const body = request.body as { name?: unknown; color?: unknown } | null;
    if (!text(body?.name, 40) || (body!.color !== undefined && (typeof body!.color !== 'string' || !color.test(body!.color)))) return reply.code(400).send({ error: 'Etapa inválida' });
    const organization = org(request);
    const created = await transaction(pool, async (db) => {
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 160))', [organization]);
      if (((await db.query<{ total: number }>('SELECT count(*)::int AS total FROM pipeline_stages WHERE organization_id=$1', [organization])).rows[0]!.total) >= 20) return null;
      const { rows: [stage] } = await db.query(`INSERT INTO pipeline_stages (organization_id,name,color,position)
        SELECT $1,$2,COALESCE($3,'#64748b'),COALESCE(max(position)+1,0) FROM pipeline_stages WHERE organization_id=$1 RETURNING id,name,color,position`,
      [organization, (body!.name as string).trim(), body!.color ?? null]);
      return stage;
    });
    return created ? reply.code(201).send(created) : reply.code(409).send({ error: 'Máximo 20 etapas por embudo.' });
  });
  app.put('/api/pipeline/stages/order', guarded, async (request, reply) => {
    const ids = uuidList((request.body as { ids?: unknown } | null)?.ids, 20);
    if (!ids || !ids.length) return reply.code(400).send({ error: 'Orden inválido' });
    const organization = org(request);
    const ok = await transaction(pool, async (db) => {
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 160))', [organization]);
      const { rows } = await db.query<{ id: string }>('SELECT id FROM pipeline_stages WHERE organization_id=$1', [organization]);
      if (rows.length !== ids.length || !rows.every((row) => ids.includes(row.id))) return false;
      await db.query(`UPDATE pipeline_stages s SET position=o.position - 1 FROM unnest($2::uuid[]) WITH ORDINALITY AS o(id, position)
        WHERE s.id=o.id AND s.organization_id=$1`, [organization, ids]);
      return true;
    });
    return ok ? reply.code(204).send() : reply.code(400).send({ error: 'El orden debe incluir todas las etapas del embudo.' });
  });
  app.patch('/api/pipeline/stages/:id', guarded, async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = request.body as { name?: unknown; color?: unknown } | null;
    if (!uuid.test(id)) return notFound(reply, 'Etapa');
    if (!body || (body.name === undefined && body.color === undefined) || (body.name !== undefined && !text(body.name, 40)) ||
      (body.color !== undefined && (typeof body.color !== 'string' || !color.test(body.color)))) return reply.code(400).send({ error: 'Etapa inválida' });
    const result = await pool.query(`UPDATE pipeline_stages SET name=COALESCE($3,name), color=COALESCE($4,color) WHERE id=$1 AND organization_id=$2 RETURNING id,name,color,position`,
      [id, org(request), typeof body.name === 'string' ? body.name.trim() : null, body.color ?? null]);
    return result.rows[0] ?? notFound(reply, 'Etapa');
  });
  app.delete('/api/pipeline/stages/:id', guarded, async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!uuid.test(id)) return notFound(reply, 'Etapa');
    // Los contactos de la etapa quedan "Sin etapa" (ON DELETE SET NULL).
    const result = await pool.query('DELETE FROM pipeline_stages WHERE id=$1 AND organization_id=$2', [id, org(request)]);
    return result.rowCount ? reply.code(204).send() : notFound(reply, 'Etapa');
  });
}
