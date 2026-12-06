import { generateMessageIDV2 } from '@whiskeysockets/baileys';
import type { Pool, PoolClient } from 'pg';
import { argentinaTimeZone, campaignConsent, campaignTransaction, unsubscribeFooter, unsubscribeReply } from './campaign-policy.js';
import type { CampaignTransport } from './campaign-policy.js';

const workerLock = 842024017;
type Delivery = { id: string; organization: string; channel: string; jid: string; body: string; providerId: string };
type Job = Delivery & ({ campaign: string; phone: string } | { confirmationFor: string });
type Running = { id: string; organization_id: string; channel_account_id: string; body: string; rate_per_minute: number; daily_limit: number; in_window: boolean };

async function saveOutgoing(db: PoolClient, destination: Omit<Delivery, 'id' | 'providerId'>, conversation: string, now: Date): Promise<Delivery> {
  const providerId = generateMessageIDV2();
  const { organization, channel, body } = destination;
  const saved = await db.query<{ id: string }>(`INSERT INTO messages (organization_id,channel_account_id,conversation_id,provider_message_id,direction,message_type,body,occurred_at,send_state)
    VALUES ($1,$2,$3,$4,'outgoing','text',$5,$6,'sending') RETURNING id`, [organization, channel, conversation, providerId, body, now]);
  await db.query('UPDATE conversations SET last_message_at=GREATEST(last_message_at,$3) WHERE id=$1 AND organization_id=$2', [conversation, organization, now]);
  return { ...destination, id: saved.rows[0]!.id, providerId };
}

async function finishWhenEmpty(db: PoolClient, campaign: string, organization: string, now: Date) {
  await db.query(`UPDATE campaigns c SET status='completed',finished_at=$3,pause_reason=NULL
    WHERE c.id=$1 AND c.organization_id=$2 AND c.status='running' AND NOT EXISTS (
      SELECT 1 FROM campaign_recipients r WHERE r.campaign_id=c.id AND r.organization_id=c.organization_id AND r.status IN ('pending','sending')
    )`, [campaign, organization, now]);
}

export class CampaignWorker {
  private timer: ReturnType<typeof setInterval> | undefined;
  private job: Promise<void> | undefined;

  constructor(private pool: Pool, private whatsapp: CampaignTransport, private reportError: (code: string) => void = () => {}) {}

  start() {
    if (this.timer) return;
    const poll = () => { if (!this.job) void this.tick().catch(() => this.reportError('campaign_worker_failed')); };
    this.timer = setInterval(poll, 2000);
    this.timer.unref();
    poll();
  }

  async stop() {
    clearInterval(this.timer);
    this.timer = undefined;
    await this.job?.catch(() => {});
  }

  tick(now = new Date()) {
    if (!this.job) this.job = this.process(now).finally(() => { this.job = undefined; });
    return this.job;
  }

  private async process(now: Date) {
    const db = await this.pool.connect();
    let locked = false, discard = false;
    try {
      const lock = await db.query<{ acquired: boolean }>('SELECT pg_try_advisory_lock($1) AS acquired', [workerLock]);
      locked = Boolean(lock.rows[0]?.acquired);
      if (!locked) return;
      await db.query(`WITH recipients AS (
        UPDATE campaign_recipients SET status='unknown',error_code='interrupted' WHERE status='sending' RETURNING message_id,organization_id
      ), confirmations AS (
        UPDATE campaign_opt_out_replies SET status='unknown' WHERE status='sending' RETURNING message_id,organization_id
      ) UPDATE messages m SET send_state='unknown' FROM (
        SELECT * FROM recipients UNION ALL SELECT * FROM confirmations
      ) recovered WHERE m.id=recovered.message_id AND m.organization_id=recovered.organization_id AND m.send_state='sending'`);

      const confirmation = await this.claimConfirmation(db, now);
      if (confirmation) { await this.send(db, confirmation, now); return; }

      await db.query(`UPDATE campaigns c SET status='running',started_at=COALESCE(started_at,$1) FROM organizations o
        WHERE o.id=c.organization_id AND o.status='active' AND c.status='scheduled' AND c.scheduled_at<=$1
          AND ($1::timestamptz AT TIME ZONE $2)::time >= c.send_window_start
          AND ($1::timestamptz AT TIME ZONE $2)::time < c.send_window_end`, [now, argentinaTimeZone]);
      const candidates = await db.query<{ id: string; organization_id: string }>(`SELECT c.id,c.organization_id FROM campaigns c
        JOIN organizations o ON o.id=c.organization_id WHERE o.status='active' AND c.status='running'
        ORDER BY c.started_at,c.created_at,c.id`);
      for (const candidate of candidates.rows) {
        const delivery = await this.claimRecipient(db, candidate.id, candidate.organization_id, now);
        if (delivery) { await this.send(db, delivery, now); return; }
      }
    } finally {
      if (locked) {
        try { await db.query('SELECT pg_advisory_unlock($1)', [workerLock]); }
        catch { discard = true; }
      }
      db.release(discard);
    }
  }

  private async claimRecipient(db: PoolClient, id: string, organization: string, now: Date): Promise<Job | null> {
    return campaignTransaction(db, async client => {
      const { rows: [campaign] } = await client.query<Running>(`SELECT c.id,c.organization_id,c.channel_account_id,c.body,c.rate_per_minute,c.daily_limit,
        (local.time >= c.send_window_start AND local.time < c.send_window_end) AS in_window
        FROM campaigns c JOIN organizations o ON o.id=c.organization_id AND o.status='active'
        CROSS JOIN LATERAL (SELECT ($3::timestamptz AT TIME ZONE $4)::time AS time) local
        WHERE c.id=$1 AND c.organization_id=$2 AND c.status='running' FOR UPDATE OF c`, [id, organization, now, argentinaTimeZone]);
      if (!campaign?.in_window) return null;

      await client.query(`UPDATE campaign_recipients r SET status='skipped',error_code='not_eligible'
        WHERE r.campaign_id=$1 AND r.organization_id=$2 AND r.status='pending' AND NOT EXISTS (
          SELECT 1 FROM contacts c WHERE c.id=r.contact_id AND c.organization_id=r.organization_id
          AND ${campaignConsent} AND c.phone_number=r.phone
        )`, [id, organization]);
      const { rows: [recipient] } = await client.query<{ phone: string; contact_id: string }>(`SELECT phone,contact_id FROM campaign_recipients
        WHERE campaign_id=$1 AND organization_id=$2 AND status='pending' ORDER BY phone LIMIT 1`, [id, organization]);
      if (!recipient) { await finishWhenEmpty(client, id, organization, now); return null; }
      const channel = campaign.channel_account_id;
      if (this.whatsapp.get(channel).state !== 'connected') {
        await client.query("UPDATE campaigns SET status='paused',pause_reason='channel_disconnected' WHERE id=$1 AND organization_id=$2", [id, organization]);
        return null;
      }

      const { rows: [usage] } = await client.query<{ today: number; cap: number | null; latest: Date | null; prior_rate: number | null }>(`WITH limits AS (
        SELECT (date_trunc('day',$3::timestamptz AT TIME ZONE $4) AT TIME ZONE $4) AS day_start
      ), attempts AS (
        SELECT r.attempted_at,c.daily_limit,c.rate_per_minute FROM campaign_recipients r
        JOIN campaigns c ON c.id=r.campaign_id AND c.organization_id=r.organization_id CROSS JOIN limits
        WHERE c.channel_account_id=$1 AND c.organization_id=$2
          AND r.attempted_at >= LEAST(limits.day_start,$3::timestamptz - interval '1 minute')
      ) SELECT count(*) FILTER (WHERE attempted_at>=limits.day_start)::int AS today,
        min(daily_limit) FILTER (WHERE attempted_at>=limits.day_start) AS cap, max(attempted_at) AS latest,
        (SELECT rate_per_minute FROM attempts ORDER BY attempted_at DESC LIMIT 1) AS prior_rate
        FROM attempts CROSS JOIN limits`, [channel, organization, now, argentinaTimeZone]);
      if (usage!.today >= Math.min(campaign.daily_limit, usage!.cap ?? campaign.daily_limit)) {
        await client.query("UPDATE campaigns SET status='paused',pause_reason='daily_limit' WHERE id=$1 AND organization_id=$2", [id, organization]);
        return null;
      }
      const spacing = 60_000 / Math.min(campaign.rate_per_minute, usage!.prior_rate ?? campaign.rate_per_minute);
      if (usage!.latest && now.getTime() - usage!.latest.getTime() < spacing) return null;

      const jid = `${recipient.phone.slice(1)}@s.whatsapp.net`;
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`chat:${channel}:${jid}`]);
      const { rows: [contact] } = await client.query<{ display_name: string }>(`SELECT c.display_name FROM contacts c
        WHERE c.id=$1 AND c.organization_id=$2 AND ${campaignConsent} AND c.phone_number=$3 FOR UPDATE OF c`,
      [recipient.contact_id, organization, recipient.phone]);
      if (!contact) return null;
      let { rows: [conversation] } = await client.query<{ id: string }>(`SELECT id FROM conversations
        WHERE organization_id=$1 AND channel_account_id=$2 AND external_id=$3`, [organization, channel, jid]);
      if (!conversation) {
        await client.query(`INSERT INTO contact_identities (organization_id,channel_account_id,contact_id,external_id)
          VALUES ($1,$2,$3,$4) ON CONFLICT (organization_id,channel_account_id,external_id) DO NOTHING`, [organization, channel, recipient.contact_id, jid]);
        const inserted = await client.query<{ id: string }>(`INSERT INTO conversations (organization_id,channel_account_id,contact_id,external_id,kind)
          VALUES ($1,$2,$3,$4,'individual') RETURNING id`, [organization, channel, recipient.contact_id, jid]);
        conversation = inserted.rows[0];
      }
      const body = `${campaign.body.replaceAll('{nombre}', () => contact.display_name.slice(0, 100))}\n\n${unsubscribeFooter}`;
      const delivery = await saveOutgoing(client, { organization, channel, jid, body }, conversation!.id, now);
      await client.query(`UPDATE campaign_recipients SET status='sending',message_id=$4,attempted_at=$5
        WHERE campaign_id=$1 AND organization_id=$2 AND phone=$3`, [id, organization, recipient.phone, delivery.id, now]);
      return { ...delivery, campaign: id, phone: recipient.phone };
    });
  }

  private async claimConfirmation(db: PoolClient, now: Date): Promise<Job | null> {
    const pending = await db.query<{ contact_id: string; organization_id: string; channel_account_id: string; conversation_id: string; external_id: string }>(`SELECT r.contact_id,r.organization_id,r.channel_account_id,r.conversation_id,c.external_id
      FROM campaign_opt_out_replies r JOIN conversations c ON c.id=r.conversation_id AND c.organization_id=r.organization_id
      JOIN organizations o ON o.id=r.organization_id AND o.status='active'
      WHERE r.status='pending' ORDER BY r.created_at,r.contact_id`);
    const target = pending.rows.find(row => this.whatsapp.get(row.channel_account_id).state === 'connected');
    if (!target) return null;
    return campaignTransaction(db, async client => {
      const delivery = await saveOutgoing(client, { organization: target.organization_id, channel: target.channel_account_id, jid: target.external_id, body: unsubscribeReply }, target.conversation_id, now);
      await client.query(`UPDATE campaign_opt_out_replies SET status='sending',message_id=$3 WHERE contact_id=$1 AND organization_id=$2`,
      [target.contact_id, target.organization_id, delivery.id]);
      return { ...delivery, confirmationFor: target.contact_id };
    });
  }

  private async send(db: PoolClient, job: Job, now: Date) {
    let success = false;
    try {
      await this.whatsapp.sendText(job.channel, job.jid, job.body, job.providerId);
      success = true;
    } catch { this.reportError('campaign_send_unconfirmed'); }

    await campaignTransaction(db, async client => {
      // Mismo orden de bloqueo que la cancelación: campaña, mensajes, destinatario.
      if ('campaign' in job) await client.query('SELECT 1 FROM campaigns WHERE id=$1 AND organization_id=$2 FOR UPDATE', [job.campaign, job.organization]);
      await client.query('UPDATE messages SET send_state=$3 WHERE id=$1 AND organization_id=$2', [job.id, job.organization, success ? 'submitted' : 'unknown']);
      if ('confirmationFor' in job) {
        await client.query('UPDATE campaign_opt_out_replies SET status=$3 WHERE contact_id=$1 AND organization_id=$2',
        [job.confirmationFor, job.organization, success ? 'sent' : 'failed']);
        return;
      }
      await client.query(`UPDATE campaign_recipients SET status=$4,error_code=CASE WHEN $4='failed' THEN 'send_unconfirmed' END,
        sent_at=CASE WHEN $4='sent' THEN $5::timestamptz END WHERE campaign_id=$1 AND organization_id=$2 AND phone=$3`,
      [job.campaign, job.organization, job.phone, success ? 'sent' : 'failed', now]);
      await client.query(`UPDATE campaigns SET consecutive_failures=CASE WHEN $3 THEN 0 ELSE consecutive_failures+1 END,
        status=CASE WHEN NOT $3 AND consecutive_failures>=2 AND status='running' THEN 'paused' ELSE status END,
        pause_reason=CASE WHEN NOT $3 AND consecutive_failures>=2 AND status='running' THEN 'consecutive_failures' ELSE pause_reason END
        WHERE id=$1 AND organization_id=$2`, [job.campaign, job.organization, success]);
      await finishWhenEmpty(client, job.campaign, job.organization, now);
    });
  }
}
