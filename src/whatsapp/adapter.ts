export interface QuoteKey { id: string; remoteJid: string; fromMe?: boolean; participant?: string }
export interface IncomingText {
  msgId: string; chatJid: string; senderJid: string; text: string; timestamp: string;
  quoteKey?: QuoteKey;
}
// quotedText: the quoted message's own text. Baileys builds the quote preview
// (contextInfo.quotedMessage) from it and throws a TypeError without it.
export interface SendTextOptions { quoteKey?: QuoteKey; quotedText?: string }
export interface GroupInfo { jid: string; subject: string }
// F5: a reply into a GROUP_REPLY_ALLOWLIST group must quote the owner's mention.
export interface GroupReplyOptions { quoteKey: QuoteKey; ownerJid: string; quotedText?: string }

// Thrown when a send was refused before anything reached WhatsApp (socket
// not connected, rate limiter refused). Callers may safely retry it.
export class NotSentError extends Error {
  readonly notSent = true;
  constructor(message: string) { super(message); this.name = 'NotSentError'; }
}
export function isNotSentError(error: unknown): boolean {
  return (error as { notSent?: unknown } | null)?.notSent === true;
}

export interface WhatsAppAdapter {
  connect(): Promise<void>; onDmText(cb: (message: IncomingText) => void): void; onGroupText(cb: (message: IncomingText) => void): void;
  // Replies to DMs. Implementations must refuse every group JID.
  sendText(jid: string, text: string, options?: SendTextOptions): Promise<void>;
  // Daily brief only: DM JID, or a group JID listed in BRIEF_GROUP_ALLOWLIST.
  sendBrief(jid: string, text: string): Promise<void>;
  // F5 only: quoted reply to an owner's mention in a GROUP_REPLY_ALLOWLIST group.
  // Implementations must refuse anything else (see BaileysAdapter.sendGroupReply).
  sendGroupReply?(groupJid: string, text: string, options: GroupReplyOptions): Promise<void>;
  // F5: owner mentions of the bot in reply groups, and other reply-group text (context data only).
  onGroupMention?(cb: (message: IncomingText) => void): void;
  onReplyGroupText?(cb: (message: IncomingText) => void): void;
  onStatus(cb: (status: string) => void): void; onDisconnect(cb: (reason?: string) => void): void; disconnect(): Promise<void>;
  // Optional: adapters may expose the explicit brief-to-group send exception and a read-only group listing.
  configureBriefSends?(groupJids: string[]): void;
  /** Why the adapter stopped reconnecting for good, or null. */
  haltReason?(): string | null;
  listGroups?(): Promise<GroupInfo[]>;
  supportsQuotes?(): boolean;
  // Optional: false while no socket is available (sends would be refused).
  isConnected?(): boolean;
}

export class NullAdapter implements WhatsAppAdapter {
  async connect(): Promise<void> { process.stdout.write('WhatsApp adapter is disabled (mock).\n'); }
  onDmText(cb: (message: IncomingText) => void): void { void cb; } onGroupText(cb: (message: IncomingText) => void): void { void cb; }
  async sendText(jid: string, text: string, options?: SendTextOptions): Promise<void> { void jid; void text; void options; throw new Error('WhatsApp adapter is disabled (mock)'); }
  async sendBrief(jid: string, text: string): Promise<void> { void jid; void text; throw new Error('WhatsApp adapter is disabled (mock)'); }
  async sendGroupReply(groupJid: string, text: string, options: GroupReplyOptions): Promise<void> { void groupJid; void text; void options; throw new Error('WhatsApp adapter is disabled (mock)'); }
  onStatus(cb: (status: string) => void): void { void cb; } onDisconnect(cb: (reason?: string) => void): void { void cb; }
  async disconnect(): Promise<void> {}
  configureBriefSends(groupJids: string[]): void { void groupJids; }
  async listGroups(): Promise<GroupInfo[]> { return []; }
  supportsQuotes(): boolean { return false; }
}

export function isGroupJid(jid: string): boolean {
  const trimmed = jid.trim().toLowerCase();
  return trimmed.endsWith('@g.us');
}
