import type { DiffusionMedia } from './diffusion-content.js';
import makeWASocket, { DisconnectReason, jidNormalizedUser } from '@whiskeysockets/baileys';
import type { WASocket } from '@whiskeysockets/baileys';
import type { Pool, PoolClient } from 'pg';
import pino from 'pino';
import { createAuthStore } from './store.js';
import { claimAccount } from './claim.js';
import type { WhatsAppIngestion } from './ingestion.js';
import type { AnyMessageContent, WAMessage, WAMessageUpdate } from '@whiskeysockets/baileys';
import { checkProxyLocation, closeProxyAgents, createProxyAgents, decryptProxy, proxyIpChangeAssignments, verifiedSocks5Proxy } from './proxy.js';
import type { ProxyAgents } from './proxy.js';
import { resolveWhatsAppWebVersion } from './version.js';

type Entry = { socket?: WASocket; qr: string | null; qrAt: number; state: 'starting' | 'qr' | 'connected' | 'disconnected' | 'duplicate' | 'duplicate_cleanup_failed'; saving: Promise<void>; claiming?: Promise<void>; proxy?: ProxyAgents; qrTimer?: NodeJS.Timeout; proxyTimer?: NodeJS.Timeout; closeRecorded?: boolean };

/** Estado de red de un canal que sobrevive entre reconexiones. Sin credenciales. */
type Health = { exitIp: string | null; countryCode?: string; reconnects: number; attempt: number; lastError: string | null; lastConnectedAt: number | null; nextRetryAt: number | null; terminalState?: 'qr_expired' | 'needs_new_qr'; timer?: NodeJS.Timeout };

/** Cortes de red que justifican reintentar solos. Se excluyen cierre de sesión, sesión reemplazada y bloqueo. */
const RETRYABLE = new Set<number>([DisconnectReason.connectionClosed, DisconnectReason.connectionLost, DisconnectReason.unavailableService]);
const RETRY_DELAYS_MS = [5_000, 30_000, 120_000, 600_000];
const PAIRING_TIMEOUT_MS = 180_000;
const PROXY_CHECK_INTERVAL_MS = 300_000;
const SESSION_LOCK_KEY = 842024005;

export class StoredSessionRequired extends Error {}

export class WhatsAppManager {
  private entries = new Map<string, Entry>();
  private closingEntries = new Map<string, Promise<void>>();
  private health = new Map<string, Health>();
  private closing = false;
  private lock: PoolClient | null = null;
  private locking: Promise<void> | null = null;
  private startupSync?: Promise<boolean>;

  synchronizeOnStartup(): Promise<boolean> {
    // Another API process may still own live sockets during a restart.
    this.startupSync ??= this.pool.query<{ locked: boolean }>(`
      WITH ownership AS MATERIALIZED (SELECT pg_try_advisory_xact_lock($1) AS locked),
      reset AS (
        UPDATE channel_accounts SET connection_status='disconnected'
        FROM ownership WHERE ownership.locked AND connection_type='whatsapp_web'
          AND connection_status IN ('connected','awaiting_qr')
      )
      SELECT locked FROM ownership
    `, [SESSION_LOCK_KEY]).then(({ rows }) => {
      const locked = rows[0]?.locked === true;
      if (!locked) this.startupSync = undefined;
      return locked;
    }).catch(error => {
      this.startupSync = undefined;
      throw error;
    });
    return this.startupSync;
  }
  constructor(
    private pool: Pool,
    private ingestion?: WhatsAppIngestion,
    private reportError: (code: string) => void = () => {},
    private network: { makeSocket: typeof makeWASocket; resolveVersion: typeof resolveWhatsAppWebVersion; checkLocation?: typeof checkProxyLocation } =
      { makeSocket: makeWASocket, resolveVersion: resolveWhatsAppWebVersion },
  ) {}

  get(id: string) {
    const entry = this.entries.get(id);
    const health = this.health.get(id);
    return {
      state: entry?.state ?? health?.terminalState ?? 'disconnected',
      qr: entry && Date.now() - entry.qrAt < 60000 ? entry.qr : null,
      exitIp: health?.exitIp ?? null,
      countryCode: health?.countryCode,
      reconnects: health?.reconnects ?? 0,
      lastError: health?.lastError ?? null,
      nextRetryAt: health?.nextRetryAt ?? null,
    };
  }

  private healthOf(id: string): Health {
    let health = this.health.get(id);
    if (!health) { health = { exitIp: null, reconnects: 0, attempt: 0, lastError: null, lastConnectedAt: null, nextRetryAt: null }; this.health.set(id, health); }
    return health;
  }

  private cancelRetry(id: string) {
    const health = this.health.get(id);
    if (health?.timer) clearTimeout(health.timer);
    if (health) { health.timer = undefined; health.nextRetryAt = null; }
  }

  /** Reintenta con espera creciente. Si el proxy sigue caído, vuelve a programarse (nunca sale sin proxy). */
  private scheduleRetry(id: string, maxAttempts = Infinity, resumeOnly = false) {
    if (this.closing) return;
    const health = this.healthOf(id);
    if (health.timer || health.attempt >= maxAttempts) return;
    const delay = RETRY_DELAYS_MS[Math.min(health.attempt, RETRY_DELAYS_MS.length - 1)]!;
    health.attempt += 1;
    health.nextRetryAt = Date.now() + delay;
    health.timer = setTimeout(() => {
      health.timer = undefined; health.nextRetryAt = null;
      if (this.closing || this.entries.has(id)) return;
      health.reconnects += 1;
      void this.start(id, resumeOnly).catch(() => {
        if (this.health.get(id) === health && !health.terminalState) this.scheduleRetry(id, maxAttempts, resumeOnly);
      });
    }, delay);
    health.timer.unref();
  }

  private stopTimers(entry: Entry) {
    clearTimeout(entry.qrTimer);
    clearInterval(entry.proxyTimer);
  }

  private async recordClose(id: string, entry: Entry, reason: string, code?: number) {
    if (entry.closeRecorded) return;
    entry.closeRecorded = true;
    try {
      await this.pool.query(`INSERT INTO whatsapp_connection_closes (channel_account_id,organization_id,reason,provider_code)
        SELECT id,organization_id,$2,$3 FROM channel_accounts WHERE id=$1`, [id, reason, code ?? null]);
    } catch {
      this.reportError('whatsapp_connection_close_write_failed');
    }
  }

  async sendBetweenLines(sender: string, senderJid: string, recipient: string, recipientJid: string, text: string, messageId: string, media?: DiffusionMedia) {
    const owns = (id: string, jid: string) => {
      const entry = this.entries.get(id);
      return entry?.state === 'connected' && entry.socket?.user?.id && jidNormalizedUser(entry.socket.user.id) === jid;
    };
    if (!owns(sender, senderJid) || !owns(recipient, recipientJid)) throw new Error('Las líneas de difusión cambiaron de estado.');
    if (!media) return this.sendText(sender, recipientJid, text, messageId);
    const { data, mimeType, fileName } = media;
    const content: Record<DiffusionMedia['kind'], () => AnyMessageContent> = {
      image: () => ({ image: data, mimetype: mimeType, caption: text }),
      video: () => ({ video: data, mimetype: mimeType, caption: text }),
      document: () => ({ document: data, mimetype: mimeType, fileName }),
      audio: () => ({ audio: data, mimetype: mimeType }),
    };
    await this.entries.get(sender)!.socket!.sendMessage(recipientJid, content[media.kind](), { messageId });
  }

  async sendText(id: string, jid: string, text: string, messageId: string) {
    const entry = this.entries.get(id);
    if (!entry?.socket || entry.state !== 'connected') throw new Error('Canal desconectado');
    await entry.socket.sendMessage(jid, { text }, { messageId });
  }

  private persistSocketClosed(id: string, entry: Entry, revoked = false) {
    const persist = () => revoked
      ? this.pool.query("UPDATE channel_accounts SET connection_status='revoked', needs_new_qr=true WHERE id=$1", [id])
      : this.pool.query("UPDATE channel_accounts SET connection_status='disconnected' WHERE id=$1 AND connection_status IN ('connected','awaiting_qr')", [id]);
    // An open event may still be committing its claim. Write the closure after it,
    // independently of auditing, credential saves and proxy teardown.
    const writing = entry.claiming ? entry.claiming.then(persist, persist) : persist();
    return writing.catch(() => this.reportError('whatsapp_disconnect_state_write_failed'));
  }

  private async ensureLock() {
    if (this.lock) return;
    if (!this.locking) this.locking = (async () => {
      const client = await this.pool.connect();
      try {
        const result = await client.query<{ locked: boolean }>('SELECT pg_try_advisory_lock($1) AS locked', [SESSION_LOCK_KEY]);
        if (!result.rows[0]?.locked) throw new Error('Otro proceso administra las sesiones.');
        this.lock = client;
        client.on('error', () => {
          if (this.lock !== client) return;
          this.lock = null;
          const active = [...this.entries];
          this.entries.clear();
          for (const [id, entry] of active) {
            this.stopTimers(entry);
            if (entry.socket) void this.recordClose(id, entry, 'coordination_lost');
            void entry.socket?.end(new Error('Se perdió la coordinación de sesiones')).catch(() => {});
            void closeProxyAgents(entry.proxy);
          }
          client.release(true);
          this.startupSync = undefined;
          void Promise.allSettled(active.map(([, entry]) => entry.claiming))
            .then(() => this.synchronizeOnStartup())
            .catch(() => this.reportError('whatsapp_disconnect_state_write_failed'));
        });
      } catch (error) { client.release(); throw error; }
    })().finally(() => { this.locking = null; });
    await this.locking;
  }

  /**
   * Carga el proxy del canal y verifica la IP de salida antes de conectar.
   * Falla cerrado: si el canal tiene proxy y no responde, no se conecta por la IP del servidor.
   */
  private async prepareProxy(id: string, entry: Entry): Promise<ProxyAgents> {
    const health = this.healthOf(id);
    const row = await this.pool.query<{
      proxy_encrypted: string | null; proxy_exit_ip: string | null; proxy_checked_at: Date | null;
    }>('SELECT proxy_encrypted, proxy_exit_ip, proxy_checked_at FROM channel_accounts WHERE id=$1', [id]);
    const verified = row.rows[0];
    const encrypted = verified?.proxy_encrypted;
    if (!encrypted || !verified.proxy_exit_ip || !verified.proxy_checked_at) {
      health.lastError = 'proxy_required';
      throw new Error('La línea requiere un proxy SOCKS5 probado.');
    }
    const previousIp = verified.proxy_exit_ip;
    let agents: ProxyAgents | undefined;
    try {
      const config = verifiedSocks5Proxy(decryptProxy(encrypted, id));
      if (!config) throw new Error('La línea requiere un proxy SOCKS5 válido.');
      const assigned = createProxyAgents(config);
      agents = assigned;
      const check = async () => {
        const { exitIp: ip, countryCode } = await (this.network.checkLocation ?? checkProxyLocation)(assigned);
        if (this.entries.get(id) !== entry) return;
        const previous = health.exitIp ?? previousIp;
        await this.pool.query(`UPDATE channel_accounts SET ${proxyIpChangeAssignments}, proxy_country_code=$4
          WHERE id=$1 AND proxy_encrypted=$3`, [id, ip, encrypted, countryCode]);
        if (previous && previous !== ip) this.reportError('whatsapp_proxy_ip_changed');
        health.exitIp = ip;
        health.countryCode = countryCode;
        if (health.lastError === 'proxy_unavailable' || health.lastError === 'proxy_required') health.lastError = null;
      };
      await check();
      if (this.entries.get(id) === entry) {
        entry.proxyTimer = setInterval(() => {
          if (entry.state !== 'connected') return;
          void check().catch(() => {
            if (this.entries.get(id) !== entry) return;
            health.lastError = 'proxy_unavailable';
            this.reportError('whatsapp_proxy_unavailable');
          });
        }, PROXY_CHECK_INTERVAL_MS);
        entry.proxyTimer.unref();
      }
      return agents;
    } catch (error) {
      await closeProxyAgents(agents);
      if (this.entries.get(id) === entry) {
        health.lastError = 'proxy_unavailable';
        this.reportError('whatsapp_proxy_unavailable');
      }
      throw error;
    }
  }

  async start(id: string, resumeOnly = false) {
    if (this.closing) return;
    const previous = this.entries.get(id);
    if (previous?.state === 'duplicate_cleanup_failed') throw new Error('La sesión duplicada necesita revisión.');
    if (previous?.state === 'duplicate') this.entries.delete(id);
    else if (previous && !previous.socket) throw new Error('El canal está procesando otra operación.');
    else if (previous) return;
    this.cancelRetry(id);
    const entry: Entry = { qr: null, qrAt: 0, state: 'starting', saving: Promise.resolve() };
    this.entries.set(id, entry);
    const health = this.healthOf(id);
    health.terminalState = undefined;
    let linked = false;
    entry.qrTimer = setTimeout(() => {
      if (this.entries.get(id) !== entry) return;
      this.entries.delete(id);
      this.stopTimers(entry);
      if (!linked || entry.state === 'qr') health.terminalState = 'qr_expired';
      health.lastError = health.terminalState ?? 'connection_timeout';
      const settling = (async () => {
        await this.persistSocketClosed(id, entry);
        await this.recordClose(id, entry, health.lastError!);
        await entry.socket?.end(undefined).catch(() => {});
        await entry.saving.catch(() => {});
        await closeProxyAgents(entry.proxy);
      })().catch(() => this.reportError('whatsapp_disconnect_state_write_failed')).finally(() => {
        this.closingEntries.delete(id);
        if (!resumeOnly && !health.terminalState && this.health.get(id) === health) this.scheduleRetry(id);
      });
      this.closingEntries.set(id, settling);
    }, PAIRING_TIMEOUT_MS);
    entry.qrTimer.unref();
    try {
      await this.closingEntries.get(id);
      if (this.entries.get(id) !== entry) return;
      await this.ensureLock();
      entry.proxy = await this.prepareProxy(id, entry);
      if (this.entries.get(id) !== entry) { await closeProxyAgents(entry.proxy); return; }
      const auth = await createAuthStore(this.pool, id);
      linked = Boolean(auth.state.creds.me);
      if (resumeOnly && !linked) {
        health.terminalState = 'needs_new_qr';
        await this.persistSocketClosed(id, entry, true);
        throw new StoredSessionRequired();
      }
      const version = await this.network.resolveVersion(entry.proxy.dispatcher);
      if (this.entries.get(id) !== entry) return;
      // Baileys puede incluir números o material de sesión en sus argumentos.
      // Se conserva el nivel y el canal sin reenviar el contenido ni bindings del proveedor.
      const channelLogger = pino({ level: 'warn' }).child({ channelId: id });
      const logger = pino({ level: 'warn', hooks: { logMethod(_args, _method, level) {
        channelLogger[level >= 50 ? 'error' : 'warn']('Evento de Baileys');
      } } });
      const socket = this.network.makeSocket({
        auth: auth.state, logger, syncFullHistory: false, qrTimeout: 60_000,
        ...(version ? { version } : {}),
        // Con proxy, los tres caminos de red salen por él: WebSocket, subida de media y fetch (media, app-state, historial).
        agent: entry.proxy.agent, fetchAgent: entry.proxy.fetchAgent,
        options: { dispatcher: entry.proxy.dispatcher } as RequestInit,
      });
      entry.socket = socket;
      const pending: Array<{ type: 'messages'; data: WAMessage[] } | { type: 'statuses'; data: WAMessageUpdate[] }> = [];
      const deliver = (event: (typeof pending)[number]) => {
        if (!this.ingestion) return;
        const promise = event.type === 'messages' ? this.ingestion.messages(id, event.data) : this.ingestion.statuses(id, event.data);
        void promise.catch(() => this.reportError('whatsapp_event_enqueue_failed'));
      };
      const receive = (event: (typeof pending)[number]) => {
        if (this.entries.get(id) !== entry) return;
        if (entry.state === 'connected') deliver(event);
        else if (entry.state === 'starting' || entry.state === 'qr') {
          if (pending.length < 500) pending.push(event);
          else this.reportError('whatsapp_event_buffer_full');
        }
      };
      socket.ev.on('messages.upsert', ({ messages }) => receive({ type: 'messages', data: messages }));
      socket.ev.on('messages.update', (updates) => receive({ type: 'statuses', data: updates }));
      socket.ev.on('creds.update', () => {
        if (this.entries.get(id) !== entry) return;
        entry.saving = entry.saving.then(auth.saveCreds).catch(() => { entry.state = 'disconnected'; entry.qr = null; void socket.end(new Error('No se pudo guardar la sesión')).catch(() => {}); });
      });
      socket.ev.on('connection.update', (update) => {
        if (this.entries.get(id) !== entry) return;
        const resumeAskedForQr = Boolean(update.qr && resumeOnly);
        if (update.qr && !resumeOnly) { entry.qr = update.qr; entry.qrAt = Date.now(); entry.state = 'qr'; }
        if (update.connection === 'open' && !entry.claiming) {
          clearTimeout(entry.qrTimer);
          entry.qr = null; entry.state = 'starting';
          const jid = socket.user?.id ? jidNormalizedUser(socket.user.id) : '';
          const digits = jid.endsWith('@s.whatsapp.net') ? jid.split('@')[0] : '';
          const phone = digits && /^[1-9][0-9]{6,14}$/.test(digits) ? `+${digits}` : null;
          entry.claiming = claimAccount(this.pool, id, jid, phone, async () => {
            entry.state = 'duplicate';
            await socket.logout();
            await entry.saving;
          }).then((result) => {
            if (this.entries.get(id) !== entry) return;
            entry.state = result;
            if (result === 'connected') {
              const health = this.healthOf(id); health.attempt = 0; health.lastError = null; health.lastConnectedAt = Date.now();
              for (const event of pending.splice(0)) deliver(event);
            } else pending.length = 0;
          }).catch(() => {
            entry.state = 'disconnected';
            void socket.end(new Error('No se pudo guardar el estado')).catch(() => {});
          });
        }
        if (update.connection === 'close' || resumeAskedForQr) {
          const rawCode = (update.lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode;
          const code = Number.isInteger(rawCode) ? rawCode : undefined;
          const revoked = code === DisconnectReason.loggedOut;
          const needsQr = revoked || resumeAskedForQr;
          const reason = revoked ? 'session_revoked' : resumeAskedForQr ? 'resume_requires_qr' : code === undefined ? 'disconnect_unknown' : `disconnect_${code}`;
          if (entry.state === 'duplicate' || entry.state === 'duplicate_cleanup_failed') {
            this.stopTimers(entry);
            void this.persistSocketClosed(id, entry);
            void this.recordClose(id, entry, reason, code);
            return;
          }
          const wasLinked = Boolean(auth.state.creds.me);
          this.stopTimers(entry);
          entry.qr = null; entry.state = 'disconnected';
          this.entries.delete(id);
          const health = this.healthOf(id);
          health.lastError = reason;
          if (needsQr) health.terminalState = 'needs_new_qr';
          const settling = Promise.all([
            this.persistSocketClosed(id, entry, needsQr),
            this.recordClose(id, entry, reason, code), entry.saving, closeProxyAgents(entry.proxy),
            resumeAskedForQr ? socket.end(undefined) : undefined,
          ]).then(async () => {
            if (needsQr) await this.pool.query('DELETE FROM whatsapp_auth_state WHERE channel_account_id=$1', [id]);
          }).catch(() => this.reportError('whatsapp_disconnect_state_write_failed')).finally(() => {
            this.closingEntries.delete(id);
            if (this.closing || this.entries.has(id) || this.health.get(id) !== health) return;
            if (needsQr) return;
            if (code === DisconnectReason.restartRequired) {
              void this.start(id, resumeOnly).catch(() => {
                if (this.health.get(id) === health && !health.terminalState) this.scheduleRetry(id, resumeOnly ? 1 : Infinity, resumeOnly);
              });
              return;
            }
            if (wasLinked && (code === undefined || RETRYABLE.has(code))) this.scheduleRetry(id, resumeOnly ? 1 : Infinity, resumeOnly);
            // Baileys also uses 500 as a fallback for unclassified stream errors.
            if (wasLinked && code === DisconnectReason.badSession) this.scheduleRetry(id, 1, true);
          });
          this.closingEntries.set(id, settling);
        }
      });
    } catch (error) {
      this.stopTimers(entry);
      if (this.entries.get(id) === entry) this.entries.delete(id);
      await closeProxyAgents(entry.proxy);
      throw error;
    }
  }

  async disconnect(id: string) {
    const entry = this.entries.get(id);
    if (entry && !entry.socket) throw new Error('El canal está procesando otra operación.');
    this.cancelRetry(id);
    const guard: Entry = { qr: null, qrAt: 0, state: 'disconnected', saving: Promise.resolve() };
    this.entries.set(id, guard);
    try {
      await this.closingEntries.get(id);
      let remoteRequested = false;
      if (entry?.socket) {
        this.stopTimers(entry);
        await this.recordClose(id, entry, 'operator_unlink');
        try {
          await entry.socket.logout();
          remoteRequested = true;
        } catch {
          this.reportError('whatsapp_remote_unlink_unconfirmed');
          await entry.socket.end(undefined).catch(() => {});
        }
        await this.persistSocketClosed(id, entry);
        await entry.saving;
        await closeProxyAgents(entry.proxy);
      }
      await this.locking;
      // Una baja sin sockets propios toma el mismo bloqueo solo durante esta consulta.
      const lock = this.lock ? 'SELECT 1' : `SELECT pg_advisory_xact_lock(${SESSION_LOCK_KEY})`;
      const result = await this.pool.query(`WITH ownership AS MATERIALIZED (${lock}), revoked AS (
        UPDATE channel_accounts SET connection_status='revoked', needs_new_qr=false, phone_number=NULL, provider_account_id=NULL, connected_at=NULL
        FROM ownership WHERE id=$1 AND connection_type='whatsapp_web' RETURNING id
      ), cleared AS (
        DELETE FROM whatsapp_auth_state USING revoked WHERE channel_account_id=revoked.id
      ) SELECT id FROM revoked`, [id]);
      if (result.rowCount !== 1) throw new Error('Canal no encontrado.');
      this.health.delete(id);
      return remoteRequested ? 'remote-requested' : 'local-only';
    } finally {
      if (this.entries.get(id) === guard) this.entries.delete(id);
    }
  }

  /** true si el canal está activo o iniciándose; en ese caso no se permite cambiar su proxy. */
  isActive(id: string) { return this.entries.has(id); }

  async close() {
    this.closing = true;
    for (const id of this.health.keys()) this.cancelRetry(id);
    const entries = [...this.entries];
    this.entries.clear();
    for (const [id, entry] of entries) {
      this.stopTimers(entry);
      await Promise.all([
        this.persistSocketClosed(id, entry),
        entry.socket && this.recordClose(id, entry, 'service_shutdown'),
        entry.socket?.end(undefined).catch(() => this.reportError('whatsapp_shutdown_socket_failed')),
        entry.saving,
        closeProxyAgents(entry.proxy),
      ]);
    }
    await Promise.all(this.closingEntries.values());
    if (this.lock) { await this.lock.query('SELECT pg_advisory_unlock($1)', [SESSION_LOCK_KEY]); this.lock.release(); this.lock = null; }
  }
}
