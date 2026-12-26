import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { buildDigest, buildReplySections, isNoise, type DigestSection, type GroupMessage } from './digest/builder.js';
import { log } from './logger.js';
import { normalizeJid } from './config.js';
import type { GatewayConfig } from './config.js';
import { sanitizeContextText } from './groupReply.js';
import type { GatewayStore, GroupMessageRow } from './store.js';
import type { IncomingText } from './whatsapp/adapter.js';
import { jidServer, normalizeJidForMatch } from './whatsapp/gate.js';

// --- Read-only group capture ---

export function isMonitoredGroupAllowed(groupJid: string, config: GatewayConfig): boolean {
  const normalized = normalizeJidForMatch(groupJid);
  if (jidServer(normalized) !== 'g.us') return false;
  return config.groups.some((group) => normalizeJidForMatch(group.jid) === normalized);
}

export class GroupIngest {
  private readonly config: GatewayConfig;
  private readonly store: GatewayStore;
  readonly stats = { stored: 0, duplicates: 0, unauthorized: 0, handlerErrors: 0 };

  constructor(config: GatewayConfig, store: GatewayStore) {
    this.config = config;
    this.store = store;
  }

  // Entry point for adapter group text events. There is no send path here:
  // this only stores allowlisted text for the digest.
  handle(message: IncomingText): void {
    try {
      if (jidServer(message.chatJid) !== 'g.us' || !isMonitoredGroupAllowed(message.chatJid, this.config)) {
        this.stats.unauthorized++;
        log('group_dropped', { reason: 'group_not_allowlisted' });
        return;
      }
      const stored = this.store.saveGroup({
        msgId: message.msgId, groupJid: normalizeJidForMatch(message.chatJid),
        senderJid: normalizeJidForMatch(message.senderJid), text: message.text, ts: message.timestamp,
      });
      if (stored) { this.stats.stored++; log('group_text_stored', { msgId: message.msgId, chatJid: message.chatJid }); }
      else { this.stats.duplicates++; log('group_duplicate_ignored', { msgId: message.msgId }); }
    } catch (error) {
      this.stats.handlerErrors++;
      log('group_handler_error', { errorKind: error instanceof Error ? error.name : 'unknown', msgId: message.msgId });
    }
  }
}

// --- Digest builder feeding the existing digest module ---

export interface DigestWindow { start: Date; end: Date }
export interface DigestRecord {
  filePath: string; date: string; start: string; end: string; messageCount: number; gapDetected: boolean; truncated: boolean; full: string;
}

export const DIGEST_WATERMARK_KEY = 'digest_watermark';
export const LAST_STATUS_KEY = 'last_status_state';
export const LAST_STATUS_AT_KEY = 'last_status_at';
export const LAST_UP_KEY = 'gateway_last_up_at';
export const GAP_MARKER = '> Gateway uptime gap detected; this digest may be incomplete.';

export function recordAdapterStatus(store: GatewayStore, status: string, now = new Date()): void {
  store.setMeta(LAST_STATUS_AT_KEY, now.toISOString());
  if (status === 'open') {
    store.setMeta(LAST_STATUS_KEY, 'up');
    store.setMeta(LAST_UP_KEY, now.toISOString());
  } else {
    store.setMeta(LAST_STATUS_KEY, 'down');
  }
}

// A window counts as having an uptime gap when the last recorded status was not
// 'open' (the adapter was down, reconnecting, or the process was stopped mid-run),
// or when the latest 'open' happened inside the window after a recorded down state.
export function uptimeGapInWindow(store: GatewayStore, start: Date): boolean {
  const last = store.getMeta(LAST_STATUS_KEY);
  if (last === undefined) return false;
  if (last !== 'up') return true;
  const at = store.getMeta(LAST_STATUS_AT_KEY);
  if (!at) return false;
  // 'up' recorded before the window start means the adapter came back mid-window
  // (it was down at the window boundary), so the window contains a gap.
  const atMs = Date.parse(at);
  return Number.isFinite(atMs) && atMs > start.getTime();
}

export function windowFromWatermark(watermark: string | undefined, now: Date, digestHours: number): DigestWindow {
  const end = now;
  if (watermark) {
    const parsed = Date.parse(watermark);
    if (Number.isFinite(parsed)) return { start: new Date(parsed), end };
  }
  return { start: new Date(now.getTime() - digestHours * 60 * 60 * 1000), end };
}

export function localDateStamp(date: Date, timezone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date);
  const values = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function capBytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return { text, truncated: false };
  let out = text;
  while (out.length > 0 && Buffer.byteLength(out, 'utf8') > maxBytes) out = out.slice(0, -1);
  return { text: out + '\n[Digest truncated at configured byte cap.]\n', truncated: true };
}

export interface BuildDigestOptions {
  now?: Date;
  digestHours?: number;
  timezone?: string;
  dataDir?: string;
  maxBytes?: number;
  /** True when the gateway was down during the window (based on recorded adapter status). */
  gapDetected?: boolean;
  persist?: boolean;
  /** Use the rolling DIGEST_HOURS window even when a watermark exists. */
  ignoreWatermark?: boolean;
  watermarkKey?: string;
  /** Optional cap on the number of rows read; newest rows win beyond the cap. */
  scanLimit?: number;
}

// One section per DIGEST_REPLY_GROUPS entry that has messages in the window. Rows a
// group left in inbound_group while it was monitored are merged in by message id, so
// a group that changed lists appears once. Text is hardened like F5 context.
function replyDigestSections(store: GatewayStore, groups: { name: string; jid: string }[], monitoredRows: GroupMessageRow[], window: DigestWindow, limit: number): DigestSection[] {
  // The store reads ts < until; the digest window includes its end.
  const until = new Date(window.end.getTime() + 1).toISOString();
  return groups.map(({ name, jid }) => {
    const groupJid = normalizeJidForMatch(jid);
    const byId = new Map([
      ...monitoredRows.filter((row) => normalizeJidForMatch(row.groupJid) === groupJid),
      ...store.listReplyGroupMessages(groupJid, window.start.toISOString(), until, limit),
    ].map((row) => [row.msgId, row]));
    const messages = [...byId.values()]
      .map((row) => ({ group: name, sender: row.senderJid, text: sanitizeContextText(row.text), timestamp: row.ts }))
      .filter((m) => !isNoise(m.text))
      .sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    return { group: name, messages };
  }).filter((section) => section.messages.length > 0);
}

export function buildDigestForWindow(store: GatewayStore, config: Pick<GatewayConfig, 'digestHours' | 'timezone' | 'dataDir'> & { groups?: { name: string; jid: string }[]; digestReplyGroups?: { name: string; jid: string }[] }, opts: BuildDigestOptions = {}): DigestRecord {
  const now = opts.now ?? new Date();
  const digestHours = opts.digestHours ?? config.digestHours;
  const timezone = opts.timezone ?? config.timezone;
  const dataDir = opts.dataDir ?? config.dataDir;
  const key = opts.watermarkKey ?? DIGEST_WATERMARK_KEY;
  const watermark = opts.ignoreWatermark ? undefined : store.getMeta(key);
  const window = windowFromWatermark(watermark, now, digestHours);
  const scanLimit = opts.scanLimit ?? 5000;
  const allRows = store.listGroupsInWindow(window.start.toISOString(), window.end.toISOString(), scanLimit);
  const replyGroups = config.digestReplyGroups ?? [];
  const replyJids = new Set(replyGroups.map((g) => normalizeJidForMatch(g.jid)));
  const rows = allRows.filter((row) => !replyJids.has(normalizeJidForMatch(row.groupJid)));
  const replySections = replyDigestSections(store, replyGroups, allRows, window, scanLimit);
  const replyMessages = replySections.flatMap((s) => s.messages);
  const groupNames = new Map((config.groups ?? []).map((g) => [normalizeJid(g.jid), g.name]));
  const messages: GroupMessage[] = rows.map((row) => ({
    group: groupNames.get(normalizeJid(row.groupJid)) ?? row.groupJid,
    sender: row.senderJid,
    text: row.text,
    timestamp: row.ts,
  }));
  const digest = buildDigest(messages, window.start, window.end, undefined, replyMessages.map((m) => m.timestamp));
  const messageCount = messages.length + replyMessages.length;
  // Uptime gap markers: builder detects gaps between messages; the caller also passes
  // a downtime signal from recorded adapter status. Both surface as a marker unless the
  // builder already emitted one.
  const gapDetected = Boolean(opts.gapDetected) || digest.gapDetected;
  let text = digest.text;
  if (opts.gapDetected && !text.includes('Collection gap detected')) {
    const markerLine = `${GAP_MARKER}\n`;
    const firstSection = text.indexOf('\n## ');
    text = firstSection === -1 ? `${text}\n${markerLine}` : `${text.slice(0, firstSection)}\n${markerLine}${text.slice(firstSection)}`;
  }
  const footer = `\n---\nWindow: ${window.start.toISOString()} to ${window.end.toISOString()}\nMessages: ${messageCount}\n`;
  const maxBytes = opts.maxBytes ?? 20000;
  const reply = buildReplySections(replySections, maxBytes - Buffer.byteLength(text + footer, 'utf8'));
  const capped = capBytes(text + reply.text + footer, maxBytes);
  const truncated = capped.truncated || reply.omitted > 0;
  const date = localDateStamp(now, timezone);
  const filePath = join(dataDir, `digest-${date}.md`);
  if (opts.persist !== false) {
    store.setMeta(key, window.end.toISOString());
    log('digest_built', { rows: messageCount, gapDetected, truncated, date });
  }
  return {
    filePath, date, start: window.start.toISOString(), end: window.end.toISOString(),
    messageCount, gapDetected, truncated, full: capped.text,
  };
}

export async function writeDigest(record: DigestRecord): Promise<void> {
  await mkdir(dirname(record.filePath), { recursive: true, mode: 0o700 });
  await writeFile(record.filePath, record.full, { encoding: 'utf8', mode: 0o600 });
  await chmod(record.filePath, 0o600);
}
