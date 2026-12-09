import { randomUUID } from 'node:crypto';
import { generateMessageIDV2 } from '@whiskeysockets/baileys';
import type { Pool, PoolClient } from 'pg';
import type { WhatsAppManager } from './manager.js';

type Line = { id: string; jid: string; name: string; matches: boolean };
type Job = { organization_id: string; message: string; cursor: number; allow_self: boolean };
type Send = { org: string; sender: Line; recipient: Line; text: string; id: string; providerId: string };
const workerLock = 842025005;

export class ChannelDiffusions {
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;

  constructor(private pool: Pool, private whatsapp: Pick<WhatsAppManager, 'get' | 'sendBetweenLines'>, private reportError: (code: string) => void) {}

  start() {
    this.timer = setInterval(() => { void this.tick(); }, 5000);
    this.timer.unref();
    void this.tick();
  }

  async stop() {
    clearInterval(this.timer);
    await this.running;
  }

  tick() {
    return this.running ??= this.run().catch(() => this.reportError('whatsapp_diffusion_processing_failed'))
      .finally(() => { this.running = undefined; });
  }

  private async run() {
    const db = await this.pool.connect();
    let locked = false;
    let failed = false;
    try {
      const { rows: [ownership] } = await db.query<{ locked: boolean }>('SELECT pg_try_advisory_lock($1) AS locked', [workerLock]);
      locked = ownership?.locked === true;
      if (!locked) return;

      // Only the worker holding this lock can send. Any unfinished attempt belonged to a previous run.
      await db.query(`
        WITH interrupted AS (
          UPDATE channel_diffusions SET last_result='unknown' WHERE last_result='sending'
          RETURNING organization_id,last_message_id
        )
        UPDATE messages m SET send_state='unknown' FROM interrupted i
        WHERE m.id=i.last_message_id AND m.organization_id=i.organization_id AND m.send_state='sending'
      `);

      for (let i = 0; i < 20; i++) {
        const next = await this.reserve(db);
        if (next === undefined) break;
        if (next) await this.deliver(db, next);
      }
    } finally {
      if (locked) {
        try { await db.query('SELECT pg_advisory_unlock($1)', [workerLock]); }
        catch { failed = true; }
      }
      db.release(failed);
    }
  }

  private async reserve(db: PoolClient): Promise<Send | null | undefined> {
    await db.query('BEGIN');
    try {
      const { rows: [job] } = await db.query<Job>(`
        SELECT d.organization_id,d.message,d.cursor,d.allow_self FROM channel_diffusions d
        JOIN organizations o ON o.id=d.organization_id AND o.status='active' AND o.archived_at IS NULL
        WHERE d.next_send_at<=now() ORDER BY d.next_send_at FOR UPDATE OF d SKIP LOCKED LIMIT 1
      `);
      const send = job ? await this.reserveForCompany(db, job) : undefined;
      await db.query('COMMIT');
      return send;
    } catch (error) {
      await db.query('ROLLBACK');
      throw error;
    }
  }

  private async reserveForCompany(db: PoolClient, job: Job): Promise<Send | null> {
    const org = job.organization_id;
    const { rows: lines } = await db.query<Line>(`
      SELECT l.channel_account_id AS id,l.account_jid AS jid,a.display_name AS name,
        COALESCE(a.provider_account_id=l.account_jid AND a.connection_status='connected' AND NOT a.needs_new_qr, false) AS matches
      FROM channel_diffusion_lines l
      JOIN channel_accounts a ON a.id=l.channel_account_id AND a.organization_id=l.organization_id
      WHERE l.organization_id=$1 AND a.connection_type='whatsapp_web' ORDER BY l.position
    `, [org]);
    const connected = new Set(lines.filter(line => line.matches && this.whatsapp.get(line.id).state === 'connected').map(line => line.id));
    const total = lines.length === 1 && job.allow_self ? 1 : lines.length * (lines.length - 1);
    for (let offset = 0; offset < total; offset++) {
      const index = (job.cursor + offset) % total;
      const width = lines.length - 1;
      const from = width > 0 ? Math.floor(index / width) : 0;
      const column = width > 0 ? index % width : 0;
      const to = width > 0 && column >= from ? column + 1 : column;
      const sender = lines[from]!, recipient = lines[to]!;
      if (!connected.has(sender.id) || !connected.has(recipient.id)) continue;
      const send = await this.saveMessage(db, org, sender, recipient, job.message);
      await db.query(`
        UPDATE channel_diffusions SET next_send_at=now()+make_interval(mins=>interval_minutes),
          cursor=$2,last_result='sending',last_message_id=$3,last_attempt_at=now() WHERE organization_id=$1
      `, [org, (index + 1) % total, send.id]);
      return send;
    }
    await db.query(`
      UPDATE channel_diffusions SET next_send_at=now()+make_interval(mins=>interval_minutes),
        last_result='waiting',last_attempt_at=now() WHERE organization_id=$1
    `, [org]);
    return null;
  }

  private async saveMessage(db: PoolClient, org: string, sender: Line, recipient: Line, text: string): Promise<Send> {
    const channel = sender.id;
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['chat:' + channel + ':' + recipient.jid]);
    const { rows: [existing] } = await db.query<{ id: string }>(`
      SELECT id FROM conversations WHERE organization_id=$1 AND channel_account_id=$2 AND external_id=$3
    `, [org, channel, recipient.jid]);
    let conversation = existing?.id;
    if (!conversation) {
      const { rows: [contact] } = await db.query<{ id: string }>(`
        SELECT contact_id AS id FROM contact_identities WHERE organization_id=$1 AND channel_account_id=$2 AND external_id=$3
      `, [org, channel, recipient.jid]);
      const contactId = contact?.id ?? randomUUID();
      if (!contact) {
        await db.query('INSERT INTO contacts (id,organization_id,display_name) VALUES ($1,$2,$3)', [contactId, org, recipient.name]);
        await db.query('INSERT INTO contact_identities (organization_id,channel_account_id,contact_id,external_id) VALUES ($1,$2,$3,$4)',
          [org, channel, contactId, recipient.jid]);
      }
      const { rows: [created] } = await db.query<{ id: string }>(`
        INSERT INTO conversations (organization_id,channel_account_id,contact_id,external_id)
        VALUES ($1,$2,$3,$4) RETURNING id
      `, [org, channel, contactId, recipient.jid]);
      conversation = created!.id;
    }
    const id = randomUUID(), providerId = generateMessageIDV2();
    await db.query(`
      INSERT INTO messages(id,organization_id,channel_account_id,conversation_id,provider_message_id,direction,message_type,body,occurred_at,send_state)
      VALUES ($1,$2,$3,$4,$5,'outgoing','text',$6,now(),'sending')
    `, [id, org, channel, conversation, providerId, text]);
    await db.query('UPDATE conversations SET last_message_at=GREATEST(last_message_at,now()) WHERE id=$1 AND organization_id=$2', [conversation, org]);
    return { org, sender, recipient, text, id, providerId };
  }

  private async deliver(db: PoolClient, send: Send) {
    let state: 'submitted' | 'unknown' = 'submitted';
    try { await this.whatsapp.sendBetweenLines(send.sender.id, send.sender.jid, send.recipient.id, send.recipient.jid, send.text, send.providerId); }
    catch { state = 'unknown'; this.reportError('whatsapp_diffusion_send_unconfirmed'); }
    await db.query(`
      WITH saved AS (
        UPDATE messages SET send_state=$3 WHERE id=$1 AND organization_id=$2 RETURNING id
      )
      UPDATE channel_diffusions SET last_result=$3 FROM saved WHERE organization_id=$2 AND last_message_id=saved.id
    `, [send.id, send.org, state]);
  }
}
