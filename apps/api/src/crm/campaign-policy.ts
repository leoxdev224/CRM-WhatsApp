import type { Pool, PoolClient } from 'pg';

export const unsubscribeFooter = 'Respondé BAJA para no recibir más mensajes.';
export const unsubscribeReply = 'Listo, no vas a recibir más mensajes de campañas.';
export const argentinaTimeZone = 'America/Argentina/Buenos_Aires';

export type CampaignTransport = {
  get(id: string): { state: string };
  sendText(channel: string, jid: string, text: string, providerId: string): Promise<void>;
};

export const campaignConsent = `c.marketing_opt_in AND c.opted_out_at IS NULL AND c.phone_number IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM campaign_opt_out_replies b WHERE b.organization_id=c.organization_id AND b.phone=c.phone_number)`;

export const campaignAudience = `FROM contacts c
  WHERE c.organization_id=$1 AND ${campaignConsent}
    AND (c.stage_id=$3::uuid OR EXISTS (
      SELECT 1 FROM contact_tags ct WHERE ct.organization_id=c.organization_id AND ct.contact_id=c.id AND ct.tag_id=ANY($2::uuid[])
    ))`;

export async function campaignTransaction<T>(connection: Pool | PoolClient, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const pool = 'release' in connection ? null : connection;
  const client = pool ? await pool.connect() : connection as PoolClient;
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    if (pool) client.release();
  }
}

export function isUnsubscribe(text: string) {
  const input = text.normalize('NFD').replace(/\p{M}/gu, '').trim().toUpperCase().replace(/\s+/g, ' ');
  return input === 'BAJA' || input === 'STOP' || input === 'NO MOLESTAR';
}
