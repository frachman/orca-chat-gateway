import { log } from '../logger.js';
import { normalizeJid } from '../config.js';
import { NotSentError, isGroupJid as looksLikeGroupJid, type GroupInfo, type GroupReplyOptions, type IncomingText, type QuoteKey, type SendTextOptions, type WhatsAppAdapter } from './adapter.js';
import {
  gateConfigFrom, gateMessage, isLiveUpsert, normalizeJidForMatch,
  type GateConfig, type RawMessageLike, type UpsertLike,
} from './gate.js';
import { DEFAULT_GROUP_REPLY_MAX_PER_WINDOW, GROUP_REPLY_WINDOW_MS, MAX_GROUP_REPLY_MAX_PER_WINDOW, type GatewayConfig } from '../config.js';
import type { AuthenticationState, ConnectionState } from 'baileys';
import { RateLimitedError, SendRateLimiter } from './rateLimit.js';
import { NULL_DIAG, type DiagSink } from '../diagLog.js';

// --- Narrow structural types over the Baileys socket so unit tests can inject a fake ---

export interface SocketEventMap {
  'connection.update': ConnectionState;
  'creds.update': Record<string, unknown>;
  'messages.upsert': UpsertLike;
}

export interface SocketLike {
  ev: { on<K extends keyof SocketEventMap>(event: K, handler: (payload: SocketEventMap[K]) => void): void; removeAllListeners?(): void };
  sendMessage(jid: string, content: { text: string }, options?: { quoted?: unknown }): Promise<unknown>;
  requestPairingCode?(phoneNumber: string): Promise<string>;
  logout?(): Promise<void>;
  end?(error?: Error): Promise<void>;
  disconnect?(): Promise<void>;
  authState?: { creds?: { me?: { id?: string; lid?: string; phoneNumber?: string } } };
  signalRepository?: { lidMapping?: { getPNForLID?(lid: string): Promise<string | null> } };
  // Read-only group listing via the existing socket abstraction (no pairing, no live test).
  groupFetchAllParticipating?(): Promise<Record<string, { id?: string; subject?: string | null }>>;
}

// Structural subset of Baileys' ILogger: every level is a no-op sink.
export interface NotificationLogger {
  level: string;
  child(obj: Record<string, unknown>): NotificationLogger;
  trace(obj: unknown, msg?: string): void; debug(obj: unknown, msg?: string): void;
  info(obj: unknown, msg?: string): void; warn(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
}
import { formatWaVersion, type WaVersionResult } from './waVersion.js';

export interface SocketDeps {
  makeSocket(config: { auth: AuthenticationState; logger: NotificationLogger; [key: string]: unknown }): SocketLike;
  loadAuth: (dir: string) => Promise<{ state: AuthenticationState; saveCreds: () => Promise<void> }>;
  // Optional: resolves the WhatsApp Web version to pass to the socket. Must not throw.
  resolveVersion?: () => Promise<WaVersionResult>;
}

export const BACKOFF_BASE_MS = 1000;
export const BACKOFF_MAX_MS = 30000;

export function createSilentLogger(): NotificationLogger {
  const noop = (): void => {};
  const logger: NotificationLogger = { level: 'silent', child: () => logger, trace: noop, debug: noop, info: noop, warn: noop, error: noop };
  return logger;
}

// Hard caps so `run` can never spin in a reconnect loop. The quick phase allows
// this many consecutive attempts (reset after a stable connection) and this many
// quick attempts in any rolling 24 hours.
export const MAX_CONSECUTIVE_RECONNECTS = 8;
export const MAX_QUICK_RECONNECTS_PER_WINDOW = 50;
export const QUICK_RECONNECT_WINDOW_MS = 24 * 60 * 60 * 1000;
// Slow phase, for transient closes only: long waits (the last one repeats) until
// the outage has lasted MAX_OUTAGE_MS, then the adapter halts.
export const SLOW_RECONNECT_DELAYS_MS: readonly number[] = [5 * 60_000, 10 * 60_000, 15 * 60_000];
export const MAX_OUTAGE_MS = 24 * 60 * 60 * 1000;
// The consecutive-failure counter (and so the backoff) only resets after a
// connection stayed open this long. An open/close flap keeps backing off.
export const STABLE_OPEN_MS = 60_000;

// A completed pairing has both `me` and `account` (written by Baileys on
// pair-success). Without them Baileys sends a registration node on connect
// (`!creds.me || pendingPairing`), i.e. starts pairing. Only `link` may do that.
export function isPairedCreds(creds: unknown): boolean {
  const c = creds as { me?: { id?: unknown }; account?: unknown } | null | undefined;
  return typeof c?.me?.id === 'string' && c.me.id.length > 0 && c.account !== undefined && c.account !== null;
}

// Exponential backoff (base * 2^attempt, capped at BACKOFF_MAX_MS) plus up to 25%
// random jitter so restarts never reconnect in lockstep.
export function backoffDelay(attempt: number, baseMs = BACKOFF_BASE_MS, random: () => number = Math.random): number {
  const clamped = Math.max(0, Math.min(attempt, 6));
  const delay = Math.min(BACKOFF_MAX_MS, baseMs * 2 ** clamped);
  return withJitter(delay, random);
}

export function disconnectStatus(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const output = (error as { output?: { statusCode?: unknown } }).output;
  return typeof output?.statusCode === 'number' ? output.statusCode : undefined;
}

// Never reconnect after a terminal session state (401 loggedOut, 403 forbidden,
// 440 connectionReplaced, 411 multideviceMismatch); reconnecting would just spin
// and looks like abuse. Same set as Baileys 7.2.4's defaultReconnectPolicy.
export function isFatalDisconnect(statusCode: number | undefined): boolean {
  return statusCode === 401 || statusCode === 403 || statusCode === 440 || statusCode === 411;
}

// Closes that mean "the network or the server went away": 408 connection lost or
// timed out, 428 connection closed, 503 service unavailable. Only these may enter
// the slow phase; every other non-fatal close halts once the quick phase is used up.
export function isTransientDisconnect(statusCode: number | undefined): boolean {
  return statusCode === 408 || statusCode === 428 || statusCode === 503;
}

function withJitter(delay: number, random: () => number = Math.random): number {
  return delay + Math.floor(delay * 0.25 * Math.min(Math.max(random(), 0), 1));
}

// The nth slow wait (0-based) plus up to 25% random jitter.
export function slowReconnectDelay(attempt: number, delays: readonly number[] = SLOW_RECONNECT_DELAYS_MS, random: () => number = Math.random): number {
  return withJitter(delays[Math.min(Math.max(0, attempt), delays.length - 1)]!, random);
}

interface HandlerSets {
  dm: ((message: IncomingText) => void)[];
  group: ((message: IncomingText) => void)[];
  mention: ((message: IncomingText) => void)[];
  replyContext: ((message: IncomingText) => void)[];
  status: ((status: string) => void)[];
  disconnect: ((reason?: string) => void)[];
}

export interface BaileysAdapterOptions {
  config: GatewayConfig;
  deps?: Partial<SocketDeps>;
  reconnectBaseMs?: number;
  autoReconnect?: boolean;
  /** Max wait in connect() for the socket to open or close (default 15000ms). */
  connectSettleMs?: number;
  maxConsecutiveReconnects?: number;
  maxQuickReconnectsPerWindow?: number;
  slowReconnectDelaysMs?: readonly number[];
  maxOutageMs?: number;
  stableOpenMs?: number;
  now?: () => number;
  /** Override the send limiter (tests). Defaults to DM_RATE_PER_MINUTE. */
  rateLimiter?: SendRateLimiter;
  /** Local metadata-only diagnostic sink (default: none). */
  diag?: DiagSink;
}

export class BaileysAdapter implements WhatsAppAdapter {
  private readonly cfg: GatewayConfig;
  private readonly deps: Partial<SocketDeps>;
  private readonly gate: GateConfig;
  private readonly handlers: HandlerSets = { dm: [], group: [], mention: [], replyContext: [], status: [], disconnect: [] };
  private socket: SocketLike | null = null;
  // True only between connection 'open' and the next close: a socket exists
  // during (re)connect too, but sends would fail there.
  private socketOpen = false;
  private saveCreds: (() => Promise<void>) | null = null;
  private stopped = false;
  private reconnectAttempt = 0;
  private slowAttempt = 0;
  private quickReconnectTimes: number[] = [];
  // First close since the last stable connection; bounds the slow phase.
  private outageStartedAt: number | null = null;
  private totalReconnects = 0;
  private openedAt: number | null = null;
  private readonly stableOpenMs: number;
  private readonly now: () => number;
  private halted: string | null = null;
  private readonly maxConsecutiveReconnects: number;
  private readonly maxQuickReconnectsPerWindow: number;
  private readonly slowReconnectDelaysMs: readonly number[];
  private readonly maxOutageMs: number;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly reconnectBaseMs: number;
  private readonly autoReconnect: boolean;
  private readonly connectSettleMs: number;
  // Groups explicitly allowed as brief destinations (BRIEF_GROUP_ALLOWLIST), never monitored groups.
  private briefGroupJids: Set<string>;
  // F5 reply groups (GROUP_REPLY_ALLOWLIST); never a monitored group.
  private readonly replyGroupJids: Set<string>;
  private readonly monitoredGroupJids: Set<string>;
  private readonly groupReplyCap: number;
  // In-memory per-group send times (defence in depth next to the loop's persisted cap).
  private readonly groupReplySends = new Map<string, number[]>();
  private readonly ownerJids: Set<string>;
  private readonly rateLimiter: SendRateLimiter;
  private readonly diag: DiagSink;
  private wa: { waVersion: string; waVersionSource: string } | null = null;
  readonly stats = { dropped: 0, dmDelivered: 0, groupDelivered: 0, skipped: 0, mentionsDelivered: 0, mentionsIgnored: 0, replyContextDelivered: 0 };

  constructor(options: BaileysAdapterOptions) {
    this.cfg = options.config;
    this.briefGroupJids = new Set(briefGroupsFromConfig(options.config).map((j) => normalizeJid(j)));
    this.deps = options.deps ?? {};
    this.gate = gateConfigFrom(options.config);
    this.reconnectBaseMs = options.reconnectBaseMs ?? BACKOFF_BASE_MS;
    this.autoReconnect = options.autoReconnect ?? true;
    this.connectSettleMs = options.connectSettleMs ?? 15000;
    this.maxConsecutiveReconnects = options.maxConsecutiveReconnects ?? MAX_CONSECUTIVE_RECONNECTS;
    this.maxQuickReconnectsPerWindow = options.maxQuickReconnectsPerWindow ?? MAX_QUICK_RECONNECTS_PER_WINDOW;
    this.slowReconnectDelaysMs = options.slowReconnectDelaysMs?.length ? options.slowReconnectDelaysMs : SLOW_RECONNECT_DELAYS_MS;
    this.maxOutageMs = options.maxOutageMs ?? MAX_OUTAGE_MS;
    this.stableOpenMs = options.stableOpenMs ?? STABLE_OPEN_MS;
    this.now = options.now ?? Date.now;
    this.ownerJids = new Set(options.config.ownerJids.map((j) => normalizeJidForMatch(j)));
    this.monitoredGroupJids = new Set(options.config.groups.map((g) => normalizeJidForMatch(g.jid)));
    this.replyGroupJids = new Set((options.config.groupReplyAllowlist ?? []).map((j) => normalizeJidForMatch(j)).filter((j) => !this.monitoredGroupJids.has(j)));
    this.groupReplyCap = Math.min(Math.max(1, Math.floor(options.config.groupReplyMaxPerWindow ?? DEFAULT_GROUP_REPLY_MAX_PER_WINDOW)), MAX_GROUP_REPLY_MAX_PER_WINDOW);
    this.diag = options.diag ?? NULL_DIAG;
    this.rateLimiter = options.rateLimiter ?? new SendRateLimiter({ perMinute: options.config.dmRatePerMinute });
  }

  /** Why the adapter stopped reconnecting for good (fatal close, not linked, cap reached), or null. */
  haltReason(): string | null { return this.halted; }

  private halt(reason: string): void {
    this.halted = reason;
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    this.detachSocket();
    log('whatsapp_halted', { adapter: 'baileys', haltReason: reason });
    this.diag.record({ stage: 'halted', haltReason: reason, reconnects: this.totalReconnects });
    this.emitStatus('halted');
  }

  configureBriefSends(groupJids: string[]): void {
    this.briefGroupJids = new Set(groupJids.map((j) => normalizeJid(j)));
  }

  onDmText(cb: (message: IncomingText) => void): void { this.handlers.dm.push(cb); }
  onGroupText(cb: (message: IncomingText) => void): void { this.handlers.group.push(cb); }
  onGroupMention(cb: (message: IncomingText) => void): void { this.handlers.mention.push(cb); }
  onReplyGroupText(cb: (message: IncomingText) => void): void { this.handlers.replyContext.push(cb); }
  onStatus(cb: (status: string) => void): void { this.handlers.status.push(cb); }
  onDisconnect(cb: (reason?: string) => void): void { this.handlers.disconnect.push(cb); }

  private emitStatus(status: string): void {
    log('whatsapp_status', { adapter: 'baileys', adapterStatus: status });
    for (const cb of this.handlers.status) cb(status);
  }

  private emitDisconnect(reason?: string): void {
    log('whatsapp_disconnected', { adapter: 'baileys', disconnectReason: reason });
    for (const cb of this.handlers.disconnect) cb(reason);
  }

  private resolveDeps(): SocketDeps {
    if (!this.deps.makeSocket || !this.deps.loadAuth) {
      throw new Error('Baileys adapter requires makeSocket and loadAuth dependencies');
    }
    return { makeSocket: this.deps.makeSocket, loadAuth: this.deps.loadAuth, ...(this.deps.resolveVersion ? { resolveVersion: this.deps.resolveVersion } : {}) };
  }

  async connect(): Promise<void> {
    if (this.halted) throw new Error(`WhatsApp adapter halted (${this.halted}); restart the process after fixing the cause`);
    this.stopped = false;
    this.emitStatus('connecting');
    await this.openSocket();
  }

  private async openSocket(notifyPending = true): Promise<void> {
    if (this.stopped || this.halted) return;
    if (this.socket) this.detachSocket();
    const deps = this.resolveDeps();
    const { state, saveCreds } = await deps.loadAuth(this.cfg.authDir);
    if (!isPairedCreds(state?.creds)) {
      // Missing or half-paired creds (e.g. a pairing-code link that was killed):
      // connecting would register/pair. Refuse before any socket exists.
      this.halt('not_linked');
      throw new Error('No completed WhatsApp pairing in the auth directory; run `link` first');
    }
    this.saveCreds = saveCreds;
    const logger = createSilentLogger();
    const wa = deps.resolveVersion ? await deps.resolveVersion() : undefined;
    if (wa) this.wa = { waVersion: formatWaVersion(wa.version), waVersionSource: wa.source };
    const socket = deps.makeSocket({ auth: state, logger, ...(wa?.version ? { version: wa.version } : {}) });
    this.socket = socket;
    this.attach(socket);
    if (!notifyPending) return;
    if (typeof socket.ev.on !== 'function') return;
    // Wait for the socket to settle (open or a close that triggers reconnect) before
    // resolving connect(), so a one-shot command can safely read/list or send after it.
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = (): void => { if (!done) { done = true; clearTimeout(timer); resolve(); } };
      const timer = setTimeout(finish, this.connectSettleMs);
      socket.ev.on('connection.update', (update) => {
        if (update.connection === 'open' || update.connection === 'close') finish();
      });
    });
  }

  private attach(socket: SocketLike): void {
    socket.ev.on('connection.update', (update) => { void this.onConnectionUpdate(socket, update); });
    socket.ev.on('creds.update', () => { void this.persistCreds(); });
    socket.ev.on('messages.upsert', (upsert) => { void this.onUpsert(socket, upsert); });
  }

  private detachSocket(): void {
    try { this.socket?.ev.removeAllListeners?.(); } catch { /* fake sockets may not implement this */ }
    this.socket = null;
    this.socketOpen = false;
  }

  private async persistCreds(): Promise<void> {
    try { await this.saveCreds?.(); } catch { log('whatsapp_creds_save_failed', { adapter: 'baileys' }); }
  }

  private async onConnectionUpdate(socket: SocketLike, update: ConnectionState): Promise<void> {
    if (this.stopped || socket !== this.socket) return;
    if (update.connection === 'open') {
      this.socketOpen = true;
      this.openedAt = this.now();
      this.emitStatus('open');
      this.diag.record({ stage: 'connection_open', reconnects: this.totalReconnects, ...this.wa });
      log('whatsapp_connected', { adapter: 'baileys', selfJid: socket.authState?.creds?.me?.id ?? undefined });
      return;
    }
    if (update.connection === 'close') {
      this.socketOpen = false;
      const code = disconnectStatus(update.lastDisconnect?.error);
      const reasonText = code === undefined ? 'connection_closed' : `code_${code}`;
      log('whatsapp_connection_closed', { adapter: 'baileys', disconnectReason: reasonText });
      this.diag.record({ stage: 'connection_close', reconnects: this.totalReconnects, ...(code === undefined ? {} : { code }) });
      this.emitDisconnect(reasonText);
      if (this.openedAt !== null && this.now() - this.openedAt >= this.stableOpenMs) {
        this.reconnectAttempt = 0;
        this.slowAttempt = 0;
        this.outageStartedAt = null;
      }
      this.openedAt = null;
      this.outageStartedAt ??= this.now();
      if (isFatalDisconnect(code)) { this.halt(`fatal_${code}`); return; }
      // An unlinked or half-paired session would start a registration on every
      // reconnect. Never do that from run/groups/send-brief: pairing is `link` only.
      if (!isPairedCreds(socket.authState?.creds)) { this.halt('not_linked'); return; }
      if (this.autoReconnect) this.scheduleReconnect(isTransientDisconnect(code));
    }
  }

  // Quick phase first. Once it is used up (8 in a row, or 50 in 24 hours), a
  // transient close continues with long waits; anything else halts.
  private nextReconnect(transient: boolean): { phase: 'quick' | 'slow'; delay: number } | null {
    const now = this.now();
    this.quickReconnectTimes = this.quickReconnectTimes.filter((t) => now - t < QUICK_RECONNECT_WINDOW_MS);
    if (this.reconnectAttempt < this.maxConsecutiveReconnects && this.quickReconnectTimes.length < this.maxQuickReconnectsPerWindow) {
      this.quickReconnectTimes.push(now);
      return { phase: 'quick', delay: backoffDelay(this.reconnectAttempt++, this.reconnectBaseMs) };
    }
    if (!transient) return null;
    const delay = slowReconnectDelay(this.slowAttempt, this.slowReconnectDelaysMs);
    if (now + delay - (this.outageStartedAt ?? now) > this.maxOutageMs) return null;
    this.slowAttempt++;
    return { phase: 'slow', delay };
  }

  private scheduleReconnect(transient: boolean): void {
    if (this.stopped || this.halted || this.reconnectTimer) return;
    const next = this.nextReconnect(transient);
    if (!next) {
      this.halt('reconnect_limit');
      return;
    }
    const { phase, delay } = next;
    const attempt = ++this.totalReconnects;
    this.emitStatus('reconnecting');
    this.diag.record({ stage: 'reconnect_scheduled', reconnects: this.totalReconnects, phase });
    log('whatsapp_reconnect_scheduled', { adapter: 'baileys', phase, reconnects: attempt, delayMs: delay });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.stopped) return;
      void this.openSocket().catch(() => {
        // A local error (for example an unreadable auth directory), not a network close.
        log('whatsapp_reconnect_failed', { adapter: 'baileys', reconnects: attempt });
        this.scheduleReconnect(false);
      });
    }, delay);
  }

  private async onUpsert(socket: SocketLike, upsert: UpsertLike): Promise<void> {
    if (this.stopped || !isLiveUpsert(upsert.type)) {
      // Offline append/history backfill is intentionally ignored in the DM pilot.
      if (upsert.type !== undefined && upsert.type !== 'notify') log('whatsapp_upsert_ignored', { adapter: 'baileys', upsertType: upsert.type });
      return;
    }
    for (const raw of upsert.messages ?? []) {
      await this.handleRawMessage(socket, raw);
    }
  }

  private async handleRawMessage(socket: SocketLike, raw: RawMessageLike): Promise<void> {
    const result = gateMessage(raw, this.gate, { self: socket.authState?.creds?.me ?? null, participantPn: await this.resolveReplyGroupParticipant(socket, raw) });
    if (result.kind === 'skip') {
      if (result.reason === 'mention_not_owner') {
        // Someone other than an owner mentioned the bot: ignored, nothing logged but the count.
        this.stats.mentionsIgnored++;
        log('whatsapp_dropped', { adapter: 'baileys', dropReason: result.reason });
      } else if (result.reason === 'dm_not_allowlisted' || result.reason === 'group_not_allowlisted') {
        this.stats.dropped++;
        log('whatsapp_dropped', { adapter: 'baileys', dropReason: result.reason });
      } else this.stats.skipped++;
      return;
    }
    if (result.kind === 'group_mention') {
      this.stats.mentionsDelivered++;
      log('whatsapp_group_mention', { adapter: 'baileys', msgId: result.message.msgId });
      for (const cb of this.handlers.mention) cb(result.message);
      return;
    }
    if (result.kind === 'reply_context') {
      // Context data for later owner commands; never answered.
      this.stats.replyContextDelivered++;
      for (const cb of this.handlers.replyContext) cb(result.message);
      return;
    }
    if (result.kind === 'group') {
      // Read-only path: store/digest only. No reply can ever originate here.
      this.stats.groupDelivered++;
      log('whatsapp_group_text', { adapter: 'baileys', msgId: result.message.msgId, chatJid: result.message.chatJid });
      for (const cb of this.handlers.group) cb(result.message);
      return;
    }
    this.stats.dmDelivered++;
    const resolvedSender = await this.resolveSenderJid(socket, raw);
    const message: IncomingText = resolvedSender ? { ...result.message, senderJid: resolvedSender, chatJid: resolvedSender } : result.message;
    log('whatsapp_dm_text', { adapter: 'baileys', msgId: message.msgId, chatJid: message.chatJid });
    for (const cb of this.handlers.dm) cb(message);
  }

  // LID-addressed DMs are keyed by `@lid`; resolve them to the PN JID when Baileys can,
  // so the allowlist comparison and outbox sends use the owner PN form.
  private async resolveSenderJid(socket: SocketLike, raw: RawMessageLike): Promise<string | null> {
    const key = raw.key;
    const remote = key?.remoteJid ?? '';
    const remoteServer = remote.slice(remote.lastIndexOf('@') + 1).toLowerCase();
    if (remoteServer !== 'lid') return null;
    const alt = key?.remoteJidAlt ?? null;
    if (alt) return alt;
    try {
      const pn = await socket.signalRepository?.lidMapping?.getPNForLID?.(remote);
      return pn ?? null;
    } catch { return null; }
  }

  // F5: a LID-only participant in a reply group is resolved to its PN (Baileys
  // LID mapping) so owner matching uses the same PN form as the DM gate.
  private async resolveReplyGroupParticipant(socket: SocketLike, raw: RawMessageLike): Promise<string | null> {
    const key = raw.key;
    if (!key?.remoteJid || key.fromMe || this.replyGroupJids.size === 0) return null;
    if (!this.replyGroupJids.has(normalizeJidForMatch(key.remoteJid))) return null;
    const participant = key.participant ?? '';
    if (!participant.toLowerCase().endsWith('@lid') || key.participantAlt) return null;
    try {
      return (await socket.signalRepository?.lidMapping?.getPNForLID?.(participant)) ?? null;
    } catch { return null; }
  }

  // Lists joined WhatsApp groups (JID + subject) read-only. Needs an open socket;
  // it never pairs and never starts a connection of its own.
  async listGroups(): Promise<GroupInfo[]> {
    if (!this.socket) throw new NotSentError('WhatsApp socket is not connected');
    const fetchAll = this.socket.groupFetchAllParticipating;
    if (typeof fetchAll !== 'function') throw new Error('This socket does not support group listing');
    const metadata = await fetchAll.call(this.socket);
    const groups: GroupInfo[] = [];
    for (const [jid, meta] of Object.entries(metadata ?? {})) {
      const id = normalizeJid(meta?.id ?? jid);
      if (!id) continue;
      groups.push({ jid: id, subject: typeof meta?.subject === 'string' ? meta.subject : '' });
    }
    return groups.sort((a, b) => a.jid.localeCompare(b.jid));
  }

  supportsQuotes(): boolean { return true; }
  isConnected(): boolean { return this.socket !== null && this.socketOpen; }

  // Replies. Refuses EVERY group JID (monitored groups and brief groups alike) and
  // any DM that is not an OWNER_JIDS chat: the gateway never messages strangers.
  async sendText(jid: string, text: string, options?: SendTextOptions): Promise<void> {
    const target = jid.trim();
    if (!target) throw new Error('sendText requires a recipient JID');
    if (looksLikeGroupJid(target)) throw new Error('Refusing to send to a group JID; use sendBrief for the brief group');
    assertNotBroadcast(target);
    if (!this.ownerJids.has(normalizeJidForMatch(target))) throw new Error('Refusing to send a DM to a JID that is not in OWNER_JIDS');
    await this.deliver(target, text, options);
  }

  // Brief path: a DM JID, or a group JID only when it is in BRIEF_GROUP_ALLOWLIST.
  async sendBrief(jid: string, text: string): Promise<void> {
    const target = jid.trim();
    if (!target) throw new Error('sendBrief requires a recipient JID');
    assertNotBroadcast(target);
    if (looksLikeGroupJid(target)) {
      if (!this.briefGroupJids.has(normalizeJid(target))) throw new Error('Refusing to send to a group JID that is not in BRIEF_GROUP_ALLOWLIST');
    } else {
      const match = normalizeJidForMatch(target);
      const recipient = this.cfg.briefRecipient ? normalizeJidForMatch(this.cfg.briefRecipient) : '';
      if (match !== recipient && !this.ownerJids.has(match)) throw new Error('Refusing to send a brief to a DM that is neither BRIEF_RECIPIENT nor an owner');
    }
    await this.deliver(target, text);
  }

  // F5 only: a quoted reply to an owner's mention in a GROUP_REPLY_ALLOWLIST
  // group. Own guards (like sendBrief): reply group only (never monitored),
  // owner only, must quote a message of that same group, per-group cap, then
  // the shared send rate limiter. sendText keeps refusing every group.
  async sendGroupReply(groupJid: string, text: string, options: GroupReplyOptions): Promise<void> {
    const target = groupJid.trim();
    assertNotBroadcast(target);
    if (!looksLikeGroupJid(target)) throw new Error('sendGroupReply only sends to a group JID');
    const group = normalizeJidForMatch(target);
    if (!this.replyGroupJids.has(group) || this.monitoredGroupJids.has(group)) throw new Error('Refusing a group reply to a group that is not in GROUP_REPLY_ALLOWLIST');
    if (!options || !this.ownerJids.has(normalizeJidForMatch(options.ownerJid ?? ''))) throw new Error('Refusing a group reply that does not answer an owner');
    const quote = options.quoteKey;
    if (!quote?.id || normalizeJidForMatch(quote.remoteJid ?? '') !== group) throw new Error('Refusing a group reply that does not quote a message of that group');
    if (typeof text !== 'string' || text.trim().length === 0) throw new Error('Refusing an empty group reply');
    const now = this.now();
    const recent = (this.groupReplySends.get(group) ?? []).filter((t) => now - t < GROUP_REPLY_WINDOW_MS);
    if (recent.length >= this.groupReplyCap) {
      this.groupReplySends.set(group, recent);
      this.diag.record({ stage: 'group_reply', groupReply: 'capped' });
      throw new NotSentError('Group reply cap reached; message not sent');
    }
    // Reserve the slot synchronously (no await between check and increment),
    // so concurrent calls can never exceed the cap.
    const slot = now;
    recent.push(slot);
    this.groupReplySends.set(group, recent);
    try {
      await this.deliver(target, text, { quoteKey: quote, ...(typeof options.quotedText === 'string' ? { quotedText: options.quotedText } : {}) });
    } catch (error) {
      // Only a provable refusal (socket down, rate limited) gives the slot back.
      if ((error as { notSent?: unknown } | null)?.notSent) {
        const list = this.groupReplySends.get(group) ?? [];
        const i = list.indexOf(slot);
        if (i !== -1) list.splice(i, 1);
      }
      throw error;
    }
  }

  private async deliver(target: string, text: string, options?: SendTextOptions): Promise<void> {
    assertNotBroadcast(target);
    if (!this.isConnected() || !this.socket) throw new NotSentError('WhatsApp socket is not connected');
    try { await this.rateLimiter.acquire(); } catch (error) {
      if (error instanceof RateLimitedError) this.diag.record({ stage: 'send_rate_limited', rateLimit: 'limited' });
      throw error;
    }
    if (!this.isConnected() || !this.socket) throw new NotSentError('WhatsApp socket is not connected');
    const sendOptions: { quoted?: unknown } | undefined = options?.quoteKey ? { quoted: quotedFrom(options.quoteKey, options.quotedText) } : undefined;
    await this.socket.sendMessage(target, { text }, sendOptions);
  }

  async disconnect(): Promise<void> {
    this.stopped = true;
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    const socket = this.socket;
    this.detachSocket();
    if (socket) {
      try { await socket.end?.(); } catch { /* best effort */ }
      try { await socket.disconnect?.(); } catch { /* best effort */ }
    }
    this.emitStatus('closed');
  }
}

function assertNotBroadcast(target: string): void {
  if (target.includes('@newsletter') || target.includes('@broadcast')) throw new Error('Refusing to send to a broadcast/newsletter JID');
}

function briefGroupsFromConfig(config: GatewayConfig): string[] {
  return Array.isArray(config.briefGroupAllowlist) ? config.briefGroupAllowlist : [];
}

// Baileys 7.2.4 (Utils/messages.js generateWAMessageFromContent) reads
// `quoted.message` to build contextInfo.quotedMessage and throws a TypeError
// when it is missing, so a quote is always a full { key, message } pair. The
// quoted text is the mention's own text, re-sent only into the same chat.
export const MAX_QUOTED_TEXT_CHARS = 1000;
export interface QuotedMessage { key: { id: string; remoteJid: string; fromMe?: boolean; participant?: string }; message: { conversation: string } }
export function quotedFrom(quoteKey: QuoteKey, quotedText?: string): QuotedMessage {
  const key: QuotedMessage['key'] = { id: quoteKey.id, remoteJid: quoteKey.remoteJid };
  if (quoteKey.fromMe !== undefined) key.fromMe = quoteKey.fromMe;
  if (quoteKey.participant) key.participant = quoteKey.participant;
  const text = typeof quotedText === 'string' ? [...quotedText].slice(0, MAX_QUOTED_TEXT_CHARS).join('') : '';
  return { key, message: { conversation: text } };
}
