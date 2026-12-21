import type { GatewayConfig } from '../config.js';
import { normalizeJid } from '../config.js';
import type { IncomingText, QuoteKey } from './adapter.js';

export type SkipReason =
  | 'from_self'
  | 'not_notify'
  | 'status_broadcast'
  | 'newsletter'
  | 'broadcast'
  | 'group_not_allowlisted'
  | 'dm_not_allowlisted'
  | 'empty_text'
  | 'unsupported_content'
  | 'missing_key'
  | 'mention_not_owner'
  | 'mention_not_trigger';

export type GateResult =
  | { kind: 'dm'; message: IncomingText }
  | { kind: 'group'; message: IncomingText }
  // F5: an owner mentioned the bot in a GROUP_REPLY_ALLOWLIST group. quoteKey
  // is the mention message itself (the reply quotes it).
  | { kind: 'group_mention'; message: IncomingText }
  // F5: any other text in a reply group: stored as context data only, never answered.
  | { kind: 'reply_context'; message: IncomingText }
  | { kind: 'skip'; reason: SkipReason };

// Minimal structural shape of a WAMessage. Kept local so gating can be unit-tested
// without importing a Baileys socket or the protobuf runtime.
export interface RawMessageLike {
  key?: {
    id?: string | null; remoteJid?: string | null; fromMe?: boolean | null;
    participant?: string | null; participantAlt?: string | null;
    remoteJidAlt?: string | null; addressingMode?: string | null;
  };
  message?: Record<string, unknown> | null;
  messageTimestamp?: number | string | object | null;
  pushName?: string | null;
}

export interface UpsertLike {
  type?: string;
  messages?: RawMessageLike[];
}

export interface GateConfig { ownerJids: string[]; groups: { jid: string }[]; replyGroups?: string[] }

export function gateConfigFrom(config: GatewayConfig): GateConfig {
  return { ownerJids: config.ownerJids, groups: config.groups, replyGroups: config.groupReplyAllowlist ?? [] };
}

// The linked bot account's own identities (PN and LID forms), from creds.me.
export interface SelfIdentity { id?: string | null; lid?: string | null; phoneNumber?: string | null }

export interface GateContext {
  self?: SelfIdentity | null;
  // PN of a LID-only group participant, resolved by the adapter (Baileys LID mapping).
  participantPn?: string | null;
}

// --- JID classification (no Baileys dependency) ---

export function jidServer(jid: string): string {
  const at = jid.lastIndexOf('@');
  return at === -1 ? '' : jid.slice(at + 1).toLowerCase();
}

export function isGroupJid(jid: string): boolean { return jidServer(jid) === 'g.us'; }

export function normalizeJidForMatch(jid: string): string {
  // Baileys JIDs may carry a device suffix (`628123:4@s.whatsapp.net`); allowlists never do.
  const normalized = normalizeJid(jid);
  const at = normalized.indexOf('@');
  if (at === -1) return normalized;
  const local = normalized.slice(0, at);
  const user = local.split(':')[0] ?? local;
  return `${user}${normalized.slice(at)}`;
}

export function directUserJid(jid: string | null | undefined): string | null {
  if (!jid) return null;
  const norm = normalizeJidForMatch(jid);
  return jidServer(norm) === 's.whatsapp.net' ? norm : null;
}

function isAllowlistedDm(jid: string | null | undefined, cfg: GateConfig): boolean {
  const candidate = directUserJid(jid);
  if (!candidate) return false;
  return cfg.ownerJids.some((allowed) => normalizeJidForMatch(allowed) === candidate);
}

function isAllowlistedGroup(jid: string, cfg: GateConfig): boolean {
  return cfg.groups.some((g) => normalizeJidForMatch(g.jid) === normalizeJidForMatch(jid));
}

function isReplyGroup(jid: string, cfg: GateConfig): boolean {
  return (cfg.replyGroups ?? []).some((g) => normalizeJidForMatch(g) === normalizeJidForMatch(jid));
}

// Bot identities to match mentions against: PN and LID, device suffix removed.
export function selfMentionJids(self: SelfIdentity | null | undefined): Set<string> {
  const out = new Set<string>();
  for (const jid of [self?.id, self?.lid, self?.phoneNumber]) {
    if (typeof jid !== 'string' || !jid.includes('@')) continue;
    const server = jidServer(normalizeJidForMatch(jid));
    if (server === 's.whatsapp.net' || server === 'lid') out.add(normalizeJidForMatch(jid));
  }
  return out;
}

export function mentionsSelf(mentions: string[] | undefined, self: SelfIdentity | null | undefined): boolean {
  if (!mentions || mentions.length === 0) return false;
  const mine = selfMentionJids(self);
  if (mine.size === 0) return false;
  return mentions.some((m) => typeof m === 'string' && mine.has(normalizeJidForMatch(m)));
}

// Same normalization as the DM gate: the owner must match in PN form, taken
// from participantAlt / participant (whichever is a PN JID) or the adapter's
// LID->PN resolution. A LID-only participant with no known PN is not an owner.
export function ownerParticipant(candidates: (string | null | undefined)[], cfg: GateConfig): string | null {
  for (const candidate of candidates) {
    const pn = directUserJid(candidate);
    if (pn && cfg.ownerJids.some((owner) => normalizeJidForMatch(owner) === pn)) return pn;
  }
  return null;
}

// --- Text extraction ---

export function unwrapMessage(message: Record<string, unknown> | null | undefined): Record<string, unknown> | null {
  return unwrapWithFlags(message).content;
}

// Same as unwrapMessage, but reports whether an (old-style) editedMessage wrapper was crossed.
function unwrapWithFlags(message: Record<string, unknown> | null | undefined): { content: Record<string, unknown> | null; edited: boolean } {
  let current = message ?? null;
  let edited = false;
  for (let depth = 0; depth < 5 && current; depth++) {
    if (current.editedMessage && typeof current.editedMessage === 'object') edited = true;
    const wrapper = current.ephemeralMessage ?? current.viewOnceMessage ?? current.documentWithCaptionMessage
      ?? current.viewOnceMessageV2 ?? current.viewOnceMessageV2Extension ?? current.editedMessage
      ?? current.associatedChildMessage ?? current.pollCreationOptionImageMessage
      ?? current.groupStatusMessage ?? current.groupStatusMessageV2;
    if (!wrapper || typeof wrapper !== 'object') break;
    const next = (wrapper as { message?: unknown }).message;
    if (!next || typeof next !== 'object') break;
    current = next as Record<string, unknown>;
  }
  return { content: current, edited };
}

export interface ExtractedText { text: string; quoteKey?: QuoteKey; mentions?: string[]; forwarded?: boolean; edited?: boolean }

// Text-only extraction: returns null for media, stickers, reactions, polls, protocol messages,
// location, contacts, buttons, etc. Only `conversation` and `extendedTextMessage` carry text.
export function extractText(message: Record<string, unknown> | null | undefined): ExtractedText | null {
  const { content, edited } = unwrapWithFlags(message);
  if (!content) return null;
  let text: string | undefined;
  let contextInfo: { stanzaId?: string; participant?: string; remoteJid?: string; mentionedJid?: unknown; isForwarded?: unknown } | undefined;
  if (typeof content.conversation === 'string') {
    text = content.conversation;
  } else if (content.extendedTextMessage && typeof content.extendedTextMessage === 'object') {
    const ext = content.extendedTextMessage as { text?: unknown; contextInfo?: unknown };
    if (typeof ext.text === 'string') text = ext.text;
    if (ext.contextInfo && typeof ext.contextInfo === 'object') contextInfo = ext.contextInfo as typeof contextInfo;
  } else {
    return null;
  }
  if (text === undefined || text.length === 0) return null;
  const extracted: ExtractedText = { text };
  if (edited) extracted.edited = true;
  if (contextInfo?.isForwarded === true) extracted.forwarded = true;
  if (Array.isArray(contextInfo?.mentionedJid)) {
    const mentions = contextInfo.mentionedJid.filter((m): m is string => typeof m === 'string' && m.length > 0).slice(0, 50);
    if (mentions.length > 0) extracted.mentions = mentions;
  }
  if (contextInfo?.stanzaId) {
    extracted.quoteKey = {
      id: contextInfo.stanzaId,
      remoteJid: contextInfo.remoteJid ?? '',
      ...(contextInfo.participant ? { participant: contextInfo.participant } : {}),
    };
  }
  return extracted;
}

// --- Timestamp normalization ---

export function timestampToIso(value: RawMessageLike['messageTimestamp']): string {
  if (value === null || value === undefined) return new Date().toISOString();
  if (typeof value === 'number') return new Date(value * 1000).toISOString();
  if (typeof value === 'string') {
    const n = Number(value);
    if (Number.isFinite(n)) return new Date(n * 1000).toISOString();
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : new Date().toISOString();
  }
  if (typeof value === 'object') {
    const maybe = value as { low?: number; high?: number };
    if (typeof maybe.low === 'number') return new Date(maybe.low * 1000).toISOString();
  }
  return new Date().toISOString();
}

// --- Gating ---

export function gateMessage(raw: RawMessageLike, cfg: GateConfig, ctx: GateContext = {}): GateResult {
  const key = raw.key;
  if (!key || !key.id || !key.remoteJid) return { kind: 'skip', reason: 'missing_key' };
  if (key.fromMe) return { kind: 'skip', reason: 'from_self' };

  const remoteJid = normalizeJid(key.remoteJid);
  const server = jidServer(remoteJid);

  if (server === 'broadcast') return { kind: 'skip', reason: 'status_broadcast' };
  if (server === 'newsletter') return { kind: 'skip', reason: 'newsletter' };
  if (server !== 'g.us' && server !== 's.whatsapp.net' && server !== 'lid') return { kind: 'skip', reason: 'broadcast' };

  const extracted = extractText(raw.message);
  const msgId = key.id;
  const ts = timestampToIso(raw.messageTimestamp);

  if (server === 'g.us' && isReplyGroup(remoteJid, cfg)) {
    // F5 reply group (never also a monitored group: validateConfig forbids overlap).
    if (!extracted) return { kind: 'skip', reason: 'unsupported_content' };
    const rawParticipant = key.participant ?? key.participantAlt ?? '';
    if (!rawParticipant) return { kind: 'skip', reason: 'missing_key' };
    // The bot itself (another device of the linked account) is never a sender.
    const self = selfMentionJids(ctx.self);
    if ([key.participant, key.participantAlt].some((j) => j && self.has(normalizeJidForMatch(j)))) return { kind: 'skip', reason: 'from_self' };
    if (mentionsSelf(extracted.mentions, ctx.self)) {
      // A forwarded or edited message is never a command trigger (an owner
      // could forward a stranger's mention, or edit an old message).
      if (extracted.forwarded || extracted.edited) return { kind: 'skip', reason: 'mention_not_trigger' };
      const owner = ownerParticipant([key.participantAlt, key.participant, ctx.participantPn], cfg);
      if (!owner) return { kind: 'skip', reason: 'mention_not_owner' };
      const message: IncomingText = { msgId, chatJid: remoteJid, senderJid: owner, text: extracted.text, timestamp: ts };
      // Quote the mention itself, with the participant exactly as WhatsApp addressed it.
      message.quoteKey = { id: msgId, remoteJid, participant: rawParticipant };
      return { kind: 'group_mention', message };
    }
    const sender = directUserJid(key.participantAlt) ?? directUserJid(key.participant) ?? directUserJid(ctx.participantPn) ?? normalizeJidForMatch(rawParticipant);
    return { kind: 'reply_context', message: { msgId, chatJid: remoteJid, senderJid: sender, text: extracted.text, timestamp: ts } };
  }

  if (server === 'g.us') {
    if (!isAllowlistedGroup(remoteJid, cfg)) return { kind: 'skip', reason: 'group_not_allowlisted' };
    if (!extracted) return { kind: 'skip', reason: 'unsupported_content' };
    const participant = normalizeJidForMatch(key.participant ?? key.participantAlt ?? '');
    if (!participant) return { kind: 'skip', reason: 'missing_key' };
    return { kind: 'group', message: buildIncoming(msgId, remoteJid, participant, extracted, ts) };
  }

  // DM path: match the sender against the owner allowlist, preferring the PN form when Baileys provides it.
  const senderCandidate = key.remoteJidAlt ?? key.remoteJid;
  if (!isAllowlistedDm(senderCandidate, cfg) && !isAllowlistedDm(key.remoteJid, cfg)) {
    return { kind: 'skip', reason: 'dm_not_allowlisted' };
  }
  if (!extracted) return { kind: 'skip', reason: 'unsupported_content' };
  const sender = directUserJid(senderCandidate) ?? directUserJid(key.remoteJid) ?? normalizeJidForMatch(key.remoteJid);
  const chat = directUserJid(key.remoteJid) ?? sender;
  return { kind: 'dm', message: buildIncoming(msgId, chat, sender, extracted, ts) };
}

function buildIncoming(msgId: string, chatJid: string, senderJid: string, extracted: ExtractedText, timestamp: string): IncomingText {
  const message: IncomingText = { msgId, chatJid, senderJid, text: extracted.text, timestamp };
  if (extracted.quoteKey) {
    const quote: QuoteKey = {
      id: extracted.quoteKey.id,
      remoteJid: extracted.quoteKey.remoteJid || chatJid,
      ...(extracted.quoteKey.participant ? { participant: extracted.quoteKey.participant } : {}),
    };
    message.quoteKey = quote;
  }
  return message;
}

// Upsert events: only `notify` is a new live message; `append` covers offline catch-up
// and history backfill, which we intentionally ignore in the DM pilot.
export function isLiveUpsert(type: string | undefined): boolean { return type === 'notify'; }
