import type { GatewayConfig } from '../src/config.js';
import { NotSentError, type GroupReplyOptions, type IncomingText, type QuoteKey, type SendTextOptions, type WhatsAppAdapter } from '../src/whatsapp/adapter.js';
import type { OrcaOrchestrator, Receipt } from '../src/orca/orchestrator.js';

export const TEST_OWNER = '1000000000001@s.whatsapp.net';
export const TEST_OWNER_2 = '1000000000002@s.whatsapp.net';
export const TEST_STRANGER = '1000000000099@s.whatsapp.net';
export const TEST_GROUP = '1203630000001@g.us';
export const TEST_GROUP_OTHER = '1203630000002@g.us';
export const TEST_BRIEF_GROUP = '1203630000009@g.us';
export const TEST_BRIEF_RECIPIENT = '1000000000003@s.whatsapp.net';

export interface FakeConfigOverrides {
  botName?: string;
  ownerJids?: string[];
  groups?: { name: string; jid: string }[];
  briefRecipient?: string;
  briefGroupAllowlist?: string[];
  groupReplyAllowlist?: string[];
  groupReplyMaxPerWindow?: number;
  digestReplyGroups?: { name: string; jid: string }[];
  groupReplyBotName?: string;
  briefMaxAgeHours?: number;
  digestHours?: number;
  outboxPollMs?: number;
  timezone?: string;
  outboxDir?: string;
  dataDir?: string;
  orcaTimeoutMs?: number;
  orcaReplyTimeoutMs?: number;
  orcaPollIntervalMs?: number;
  orcaReplySettleMs?: number;
  orcaFollowUpTtlMs?: number;
  maxTextLength?: number;
}

export function testConfig(overrides: FakeConfigOverrides = {}): GatewayConfig {
  const dataDir = overrides.dataDir ?? '/tmp/wa-test-data';
  return {
    botName: overrides.botName ?? 'testbot',
    ownerJids: overrides.ownerJids ?? [TEST_OWNER],
    groups: overrides.groups ?? [{ name: 'Team', jid: TEST_GROUP }],
    briefRecipient: overrides.briefRecipient ?? '',
    briefGroupAllowlist: overrides.briefGroupAllowlist ?? [],
    groupReplyAllowlist: overrides.groupReplyAllowlist ?? [],
    groupReplyMaxPerWindow: overrides.groupReplyMaxPerWindow ?? 3,
    ...(overrides.digestReplyGroups !== undefined ? { digestReplyGroups: overrides.digestReplyGroups } : {}),
    ...(overrides.groupReplyBotName !== undefined ? { groupReplyBotName: overrides.groupReplyBotName } : {}),
    briefMaxAgeHours: overrides.briefMaxAgeHours ?? 6,
    digestHours: overrides.digestHours ?? 24,
    outboxPollMs: overrides.outboxPollMs ?? 60000,
    timezone: overrides.timezone ?? 'Asia/Jakarta',
    rawRetentionDays: 14, digestRetentionDays: 90,
    outboxDir: overrides.outboxDir ?? './wa-outbox', dataDir, authDir: `${dataDir}/auth`,
    maxTextLength: overrides.maxTextLength ?? 4000, dmRatePerMinute: 5,
    orcaTimeoutMs: 200, orcaReplyTimeoutMs: overrides.orcaReplyTimeoutMs ?? overrides.orcaTimeoutMs ?? 200, orcaCliPath: 'orca',
    orcaPollIntervalMs: overrides.orcaPollIntervalMs ?? 5, orcaReplySettleMs: overrides.orcaReplySettleMs ?? 0, orcaFollowUpTtlMs: overrides.orcaFollowUpTtlMs ?? 0, adapter: 'mock',
  };
}

export interface SentMessage { jid: string; text: string; options?: SendTextOptions; ownerJid?: string; via?: 'text' | 'brief' | 'group_reply' }

export class FakeAdapter implements WhatsAppAdapter {
  readonly sent: SentMessage[] = [];
  readonly dmHandlers: ((message: IncomingText) => void)[] = [];
  readonly groupHandlers: ((message: IncomingText) => void)[] = [];
  readonly statusHandlers: ((status: string) => void)[] = [];
  readonly disconnectHandlers: ((reason?: string) => void)[] = [];
  connected = false;
  failNextSend = false;
  // Next N sendText calls are refused before sending (socket down / rate limited).
  notSentFailures = 0;
  private briefGroupJids: string[] = [];
  private groups: { jid: string; subject: string }[] = [];
  private readonly supportsQuotesFlag: boolean;

  constructor(opts: { supportsQuotes?: boolean; groups?: { jid: string; subject: string }[] } = {}) {
    this.supportsQuotesFlag = opts.supportsQuotes ?? true;
    this.groups = opts.groups ?? [];
  }

  async connect(): Promise<void> { this.connected = true; this.statusHandlers.forEach((cb) => cb('open')); }
  onDmText(cb: (message: IncomingText) => void): void { this.dmHandlers.push(cb); }
  onGroupText(cb: (message: IncomingText) => void): void { this.groupHandlers.push(cb); }
  onStatus(cb: (status: string) => void): void { this.statusHandlers.push(cb); }
  onDisconnect(cb: (reason?: string) => void): void { this.disconnectHandlers.push(cb); }

  async sendText(jid: string, text: string, options?: SendTextOptions): Promise<void> {
    if (jid.endsWith('@g.us')) throw new Error('Refusing to send to a group JID');
    if (this.failNextSend) { this.failNextSend = false; throw new Error('send boom'); }
    if (this.notSentFailures > 0) { this.notSentFailures--; throw new NotSentError('WhatsApp socket is not connected'); }
    const entry: SentMessage = { jid, text };
    if (options) entry.options = options;
    this.sent.push(entry);
  }
  async sendBrief(jid: string, text: string): Promise<void> {
    if (jid.endsWith('@g.us') && !this.briefGroupJids.includes(jid)) throw new Error('Refusing to send to a group JID unless allowlisted for briefs');
    if (this.failNextSend) { this.failNextSend = false; throw new Error('send boom'); }
    this.sent.push({ jid, text });
  }
  // Mirrors BaileysAdapter.sendGroupReply's config guards (reply groups only, owner, quote of that group).
  replyGroupJids: string[] = [];
  readonly groupReplyCalls: { jid: string; text: string; options: GroupReplyOptions }[] = [];
  async sendGroupReply(jid: string, text: string, options: GroupReplyOptions): Promise<void> {
    this.groupReplyCalls.push({ jid, text, options });
    if (!jid.endsWith('@g.us') || !this.replyGroupJids.includes(jid)) throw new Error('Refusing a group reply to a group that is not in GROUP_REPLY_ALLOWLIST');
    if (options.quoteKey.remoteJid !== jid) throw new Error('Refusing a group reply that does not quote a message of that group');
    if (this.failNextSend) { this.failNextSend = false; throw new Error('send boom'); }
    if (this.notSentFailures > 0) { this.notSentFailures--; throw new NotSentError('WhatsApp socket is not connected'); }
    this.sent.push({ jid, text, options: { quoteKey: options.quoteKey }, ownerJid: options.ownerJid, via: 'group_reply' });
  }
  async disconnect(): Promise<void> { this.connected = false; }

  configureBriefSends(groupJids: string[]): void { this.briefGroupJids = [...groupJids]; }
  async listGroups(): Promise<{ jid: string; subject: string }[]> { return this.groups; }
  supportsQuotes(): boolean { return this.supportsQuotesFlag; }

  emitDm(message: IncomingText): void { this.dmHandlers.forEach((cb) => cb(message)); }
  emitGroup(message: IncomingText): void { this.groupHandlers.forEach((cb) => cb(message)); }
  readonly mentionHandlers: ((message: IncomingText) => void)[] = [];
  onGroupMention(cb: (message: IncomingText) => void): void { this.mentionHandlers.push(cb); }
  emitMention(message: IncomingText): void { this.mentionHandlers.forEach((cb) => cb(message)); }
}

export interface FakeQuestion { bot: string; subject: string; body: string; retryRequest?: string }

// Models the Orca 1.4.310 mailbox faithfully: unread mail is a FIFO of
// batches in arrival order; peek() returns every unread row without marking
// anything; consume() marks and returns only the OLDEST unread batch (not the
// one a caller is interested in).
export class FakeOrchestrator implements Pick<OrcaOrchestrator, 'sendQuestion' | 'peek' | 'consume'> {
  readonly questions: FakeQuestion[] = [];
  readonly batches: Receipt[][] = [];
  readonly consumedBatches: Receipt[][] = [];
  private counter = 0;
  failNextSend = false;
  sendHandler?: (q: FakeQuestion, generatedId: string) => Promise<string>;
  // Map of request id -> replies that arrive (one batch each) once it is sent.
  private readonly autoReplies = new Map<string, Receipt[]>();
  // Replies that arrive (one batch each) right before the Nth peek.
  private readonly scheduled: { atPeek: number; receipts: Receipt[] }[] = [];
  private nextId: string | null = null;
  // Failure classes thrown by the next peek() calls, in order.
  readonly peekFailures: string[] = [];
  peekCalls = 0;
  consumeCalls = 0;
  failNextConsume = false;

  async sendQuestion(bot: string, subject: string, body: string, retryRequest?: string): Promise<string> {
    const q: FakeQuestion = { bot, subject, body };
    if (retryRequest !== undefined) q.retryRequest = retryRequest;
    this.questions.push(q);
    if (this.failNextSend) { this.failNextSend = false; throw Object.assign(new Error('send failed'), { kind: 'unknown' }); }
    const id = retryRequest ?? this.nextId ?? `req-${++this.counter}`;
    if (retryRequest === undefined) this.nextId = null;
    const queued = this.autoReplies.get(id);
    if (queued) { this.autoReplies.delete(id); for (const r of queued) this.batches.push([r]); }
    if (this.sendHandler) return await this.sendHandler(q, id);
    return id;
  }

  // Replies (each its own arriving batch) delivered as soon as `id` is sent.
  autoReply(id: string, ...receipts: Receipt[]): void { this.autoReplies.set(id, receipts); }
  // Forces the next sendQuestion to return this id.
  expectNextId(id: string): void { this.nextId = id; }
  // A batch that arrives right before peek number `atPeek` (1-based).
  arriveAtPeek(atPeek: number, ...receipts: Receipt[]): void { this.scheduled.push({ atPeek, receipts }); }

  async peek(): Promise<Receipt[]> {
    this.peekCalls++;
    for (let i = 0; i < this.scheduled.length;) {
      const item = this.scheduled[i]!;
      if (item.atPeek <= this.peekCalls) { this.batches.push(item.receipts); this.scheduled.splice(i, 1); } else i++;
    }
    const failure = this.peekFailures.shift();
    if (failure) throw Object.assign(new Error('check failed'), { kind: failure });
    // Orca 1.4.310 peek returns only the OLDEST 100 unread rows.
    return this.batches.flat().slice(0, 100);
  }

  async consume(): Promise<Receipt[]> {
    this.consumeCalls++;
    if (this.failNextConsume) { this.failNextConsume = false; throw Object.assign(new Error('check failed'), { kind: 'parse_error' }); }
    const batch = this.batches.shift() ?? [];
    if (batch.length) this.consumedBatches.push(batch);
    return batch;
  }

  unread(): Receipt[] { return this.batches.flat(); }
  // Queues one already-unread batch regardless of request id.
  queueReceipts(...receipts: Receipt[]): void { this.batches.push(receipts); }
  // Makes replies unread now (one batch each).
  replyOnSend(_requestId: string, ...receipts: Receipt[]): void { for (const r of receipts) this.batches.push([r]); }
}

// A real-shape bot reply to question `requestId` (see test/fixtures/orca-cli.ts).
export function botReply(requestId: string, body: string, id = `reply-${requestId}`): Receipt {
  return { messageId: id, thread_id: requestId, type: 'status', from: 'orca_session_id:bot-session', body, payload: { requestId, botAnswer: true } };
}

export function dmFrom(overrides: Partial<IncomingText> = {}): IncomingText {
  return {
    msgId: 'MSG-1', chatJid: TEST_OWNER, senderJid: TEST_OWNER, text: 'hello there', timestamp: '2026-12-18T00:00:00.000Z', ...overrides,
  };
}

export function quote(overrides: Partial<QuoteKey> = {}): QuoteKey {
  return { id: 'QUOTED-1', remoteJid: TEST_OWNER, ...overrides };
}

export function groupFrom(overrides: Partial<IncomingText> = {}): IncomingText {
  return {
    msgId: 'G-1', chatJid: TEST_GROUP, senderJid: TEST_OWNER, text: 'group message body', timestamp: '2026-12-18T00:00:00.000Z', ...overrides,
  };
}
