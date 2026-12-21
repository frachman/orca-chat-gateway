import { DatabaseSync } from 'node:sqlite';
import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export type DmStatus = 'new' | 'queued' | 'sent' | 'replied' | 'timed_out' | 'send_failed' | 'check_failed' | 'reply_failed' | 'empty_reply' | 'dropped' | 'failed' | 'duplicate';
export type OutboundState = 'sent' | 'replied' | 'timed_out' | 'send_failed' | 'check_failed' | 'reply_failed' | 'empty_reply';
export type OutboxState = 'claimed' | 'sent' | 'missed' | 'failed';

// kind: 'dm' (owner DM) or 'group_mention' (F5 owner mention in a reply group).
export type InboundKind = 'dm' | 'group_mention';
export interface InboundDmRow {
  waMsgId: string; chatJid: string; senderJid: string; text: string; receivedAt: string; status: DmStatus; kind?: InboundKind;
}
export interface OutboundRow {
  waMsgId: string; requestId: string; sentAt: string; state: OutboundState; attempts: number;
  replyMessageId: string | null; repliedAt: string | null; chatJid: string | null; quotedKey: string | null; lastError: string | null;
  replies: number; extraReplies: number;
}
export interface OutboxRow {
  path: string; date: string; sentAt: string | null; state: OutboxState; attempts: number; sendTarget: string | null; claimedAt: string | null; lastError: string | null;
}
export interface ReplyGroupMessageRow { msgId: string; groupJid: string; senderJid: string; text: string; ts: string }
export type GroupReplySendKind = 'reply' | 'help' | 'notice' | 'follow_up';
export interface GroupMessageRow { msgId: string; groupJid: string; senderJid: string; text: string; ts: string; kind: string }

const SCHEMA_VERSION = '2';

export class GatewayStore {
  readonly db: DatabaseSync;
  constructor(path: string) {
    // The data directory holds message text: owner-only directory, owner-only DB files.
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    try { chmodSync(dirname(path), 0o700); } catch { /* best effort */ }
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
      INSERT OR IGNORE INTO meta VALUES('schema_version','1');
      CREATE TABLE IF NOT EXISTS inbound_dm(waMsgId TEXT PRIMARY KEY,chatJid TEXT NOT NULL,senderJid TEXT NOT NULL,text TEXT NOT NULL,receivedAt TEXT NOT NULL,status TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS inbound_group(msgId TEXT PRIMARY KEY,groupJid TEXT NOT NULL,senderJid TEXT NOT NULL,text TEXT NOT NULL,ts TEXT NOT NULL,kind TEXT NOT NULL CHECK(kind='text'));
      CREATE TABLE IF NOT EXISTS outbound_request(waMsgId TEXT PRIMARY KEY,requestId TEXT NOT NULL,sentAt TEXT NOT NULL,state TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,replyMessageId TEXT,repliedAt TEXT);
      CREATE TABLE IF NOT EXISTS outbox(path TEXT PRIMARY KEY,date TEXT NOT NULL,sentAt TEXT,state TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS reply_group_msg(groupJid TEXT NOT NULL,msgId TEXT NOT NULL,senderJid TEXT NOT NULL,text TEXT NOT NULL,ts TEXT NOT NULL,PRIMARY KEY(groupJid,msgId));
      CREATE TABLE IF NOT EXISTS group_reply_send(id INTEGER PRIMARY KEY AUTOINCREMENT,groupJid TEXT NOT NULL,atMs INTEGER NOT NULL,kind TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS group_reply_send_group_at ON group_reply_send(groupJid,atMs);`);
    this.migrate();
    for (const suffix of ['', '-wal', '-shm']) { try { chmodSync(path + suffix, 0o600); } catch { /* file may not exist */ } }
  }

  // Additive, backward-compatible migration for databases created by schema v1.
  private migrate(): void {
    const addColumn = (table: string, column: string, ddl: string): void => {
      const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
      if (!cols.some((c) => c.name === column)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
    };
    addColumn('outbound_request', 'chatJid', 'TEXT');
    addColumn('outbound_request', 'quotedKey', 'TEXT');
    addColumn('outbound_request', 'lastError', 'TEXT');
    addColumn('outbox', 'attempts', 'INTEGER NOT NULL DEFAULT 0');
    addColumn('outbox', 'sendTarget', 'TEXT');
    addColumn('outbox', 'claimedAt', 'TEXT');
    addColumn('outbox', 'lastError', 'TEXT');
    addColumn('outbound_request', 'replies', 'INTEGER NOT NULL DEFAULT 0');
    addColumn('outbound_request', 'extraReplies', 'INTEGER NOT NULL DEFAULT 0');
    addColumn('outbound_request', 'noticeSentAt', 'TEXT');
    addColumn('outbound_request', 'followUpUntil', 'INTEGER');
    addColumn('outbound_request', 'followUpSeen', 'TEXT');
    addColumn('outbound_request', 'followUpSentAt', 'TEXT');
    addColumn('outbound_request', 'followUpPendingId', 'TEXT');
    addColumn('outbound_request', 'followUpPendingBody', 'TEXT');
    addColumn('outbound_request', 'followUpAttempts', 'INTEGER NOT NULL DEFAULT 0');
    addColumn('outbound_request', 'followUpStagedAt', 'INTEGER');
    // followUpSentAt is the at-most-once claim (set for every settled follow-up);
    // followUpOutcome says what happened: sent | failed | gave_up | expired.
    addColumn('outbound_request', 'followUpOutcome', 'TEXT');
    addColumn('inbound_dm', 'kind', "TEXT NOT NULL DEFAULT 'dm'");
    // Pre-release F5 builds keyed reply_group_msg on msgId alone; re-key it by (groupJid, msgId).
    const pk = (this.db.prepare('PRAGMA table_info(reply_group_msg)').all() as { name: string; pk: number }[]).filter((c) => c.pk > 0).map((c) => c.name);
    if (pk.length === 1 && pk[0] === 'msgId') {
      this.db.exec(`BEGIN;
        CREATE TABLE reply_group_msg_v2(groupJid TEXT NOT NULL,msgId TEXT NOT NULL,senderJid TEXT NOT NULL,text TEXT NOT NULL,ts TEXT NOT NULL,PRIMARY KEY(groupJid,msgId));
        INSERT OR IGNORE INTO reply_group_msg_v2(groupJid,msgId,senderJid,text,ts) SELECT groupJid,msgId,senderJid,text,ts FROM reply_group_msg;
        DROP TABLE reply_group_msg;
        ALTER TABLE reply_group_msg_v2 RENAME TO reply_group_msg;
        COMMIT;`);
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS reply_group_msg_group_ts ON reply_group_msg(groupJid,ts)');
    const current = (this.db.prepare("SELECT value FROM meta WHERE key='schema_version'").get() as { value: string } | undefined)?.value;
    if (current !== SCHEMA_VERSION) this.db.prepare("UPDATE meta SET value=? WHERE key='schema_version'").run(SCHEMA_VERSION);
  }

  saveDm(v: { waMsgId:string; chatJid:string; senderJid:string; text:string; receivedAt:string; status:string }): void {
    this.db.prepare('INSERT INTO inbound_dm(waMsgId,chatJid,senderJid,text,receivedAt,status) VALUES(?,?,?,?,?,?) ON CONFLICT(waMsgId) DO NOTHING').run(v.waMsgId,v.chatJid,v.senderJid,v.text,v.receivedAt,v.status);
  }
  getDm(waMsgId: string): InboundDmRow | undefined {
    return this.db.prepare('SELECT waMsgId,chatJid,senderJid,text,receivedAt,status,kind FROM inbound_dm WHERE waMsgId=?').get(waMsgId) as unknown as InboundDmRow | undefined;
  }
  // Inserts a new inbound row; returns false when the waMsgId was already seen (dedupe across restart).
  insertDmIfNew(v: { waMsgId:string; chatJid:string; senderJid:string; text:string; receivedAt:string; status:string; kind?: InboundKind }): boolean {
    const result = this.db.prepare('INSERT INTO inbound_dm(waMsgId,chatJid,senderJid,text,receivedAt,status,kind) VALUES(?,?,?,?,?,?,?) ON CONFLICT(waMsgId) DO NOTHING').run(v.waMsgId,v.chatJid,v.senderJid,v.text,v.receivedAt,v.status,v.kind ?? 'dm');
    return Number(result.changes) > 0;
  }
  setDmStatus(waMsgId: string, status: DmStatus): void {
    this.db.prepare('UPDATE inbound_dm SET status=? WHERE waMsgId=?').run(status, waMsgId);
  }
  listDmByStatus(status: DmStatus, limit = 100): InboundDmRow[] {
    return this.db.prepare('SELECT waMsgId,chatJid,senderJid,text,receivedAt,status,kind FROM inbound_dm WHERE status=? ORDER BY receivedAt ASC LIMIT ?').all(status, limit) as unknown as InboundDmRow[];
  }

  saveGroup(v: { msgId:string; groupJid:string; senderJid:string; text:string; ts:string }): boolean {
    const result = this.db.prepare("INSERT INTO inbound_group VALUES(?,?,?,?,?,'text') ON CONFLICT(msgId) DO NOTHING").run(v.msgId,v.groupJid,v.senderJid,v.text,v.ts);
    return Number(result.changes) > 0;
  }
  listGroupsInWindow(start: string, end: string, limit = 5000): GroupMessageRow[] {
    // Fetch newest rows up to the cap, then return them in chronological order.
    const rows = this.db.prepare('SELECT * FROM (SELECT msgId,groupJid,senderJid,text,ts,kind FROM inbound_group WHERE ts>=? AND ts<=? ORDER BY ts DESC LIMIT ?) ORDER BY ts ASC').all(start, end, limit) as unknown as GroupMessageRow[];
    return rows;
  }

  // F5 reply-group context (text only). Keeps only the newest `keepPerGroup` rows per group.
  saveReplyGroupMessage(v: ReplyGroupMessageRow, keepPerGroup = 2000): boolean {
    const result = this.db.prepare('INSERT INTO reply_group_msg(msgId,groupJid,senderJid,text,ts) VALUES(?,?,?,?,?) ON CONFLICT(groupJid,msgId) DO NOTHING').run(v.msgId, v.groupJid, v.senderJid, v.text, v.ts);
    if (Number(result.changes) === 0) return false;
    this.db.prepare('DELETE FROM reply_group_msg WHERE groupJid=? AND msgId NOT IN (SELECT msgId FROM reply_group_msg WHERE groupJid=? ORDER BY ts DESC, msgId DESC LIMIT ?)').run(v.groupJid, v.groupJid, keepPerGroup);
    return true;
  }
  // Newest `limit` rows of ONE group with since <= ts < until, returned oldest first.
  listReplyGroupMessages(groupJid: string, sinceIso: string, untilIso: string, limit: number): ReplyGroupMessageRow[] {
    return this.db.prepare('SELECT * FROM (SELECT msgId,groupJid,senderJid,text,ts FROM reply_group_msg WHERE groupJid=? AND ts>=? AND ts<? ORDER BY ts DESC LIMIT ?) ORDER BY ts ASC').all(groupJid, sinceIso, untilIso, limit) as unknown as ReplyGroupMessageRow[];
  }
  // Persisted per-group send log for the F5 reply cap (survives restarts).
  recordGroupReplySend(groupJid: string, atMs: number, kind: GroupReplySendKind): void {
    this.db.prepare('INSERT INTO group_reply_send(groupJid,atMs,kind) VALUES(?,?,?)').run(groupJid, atMs, kind);
    this.db.prepare('DELETE FROM group_reply_send WHERE atMs < ?').run(atMs - 24 * 3600_000);
  }
  countGroupReplySends(groupJid: string, sinceMs: number, kind?: GroupReplySendKind): number {
    const row = kind
      ? this.db.prepare('SELECT count(*) AS n FROM group_reply_send WHERE groupJid=? AND atMs>=? AND kind=?').get(groupJid, sinceMs, kind)
      : this.db.prepare('SELECT count(*) AS n FROM group_reply_send WHERE groupJid=? AND atMs>=?').get(groupJid, sinceMs);
    return Number((row as { n: number } | undefined)?.n ?? 0);
  }

  // Outbound request correlation is keyed by waMsgId so a restart replays the same requestId.
  saveOutbound(v: { waMsgId: string; requestId: string; sentAt: string; state: OutboundState; attempts: number; chatJid?: string | null; quotedKey?: string | null }): void {
    this.db.prepare('INSERT INTO outbound_request(waMsgId,requestId,sentAt,state,attempts,chatJid,quotedKey) VALUES(?,?,?,?,?,?,?) ON CONFLICT(waMsgId) DO UPDATE SET requestId=excluded.requestId,state=excluded.state,attempts=excluded.attempts,chatJid=COALESCE(excluded.chatJid,outbound_request.chatJid),quotedKey=COALESCE(excluded.quotedKey,outbound_request.quotedKey)')
      .run(v.waMsgId, v.requestId, v.sentAt, v.state, v.attempts, v.chatJid ?? null, v.quotedKey ?? null);
  }
  getOutbound(waMsgId: string): OutboundRow | undefined {
    return this.db.prepare('SELECT waMsgId,requestId,sentAt,state,attempts,replyMessageId,repliedAt,chatJid,quotedKey,lastError,replies,extraReplies FROM outbound_request WHERE waMsgId=?').get(waMsgId) as unknown as OutboundRow | undefined;
  }
  setOutboundState(waMsgId: string, state: OutboundState, opts: { replyMessageId?: string | null; repliedAt?: string | null; lastError?: string | null; incrementAttempts?: boolean } = {}): void {
    const row = this.getOutbound(waMsgId);
    if (!row) return;
    const attempts = row.attempts + (opts.incrementAttempts ? 1 : 0);
    this.db.prepare('UPDATE outbound_request SET state=?, attempts=?, replyMessageId=COALESCE(?,replyMessageId), repliedAt=COALESCE(?,repliedAt), lastError=? WHERE waMsgId=?')
      .run(state, attempts, opts.replyMessageId ?? null, opts.repliedAt ?? null, opts.lastError ?? row.lastError ?? null, waMsgId);
  }
  recordReply(waMsgId: string, replyMessageId: string, repliedAt: string): void {
    const row = this.getOutbound(waMsgId);
    if (!row) return;
    this.db.prepare('UPDATE outbound_request SET state=?, replyMessageId=?, repliedAt=?, replies=replies+1 WHERE waMsgId=?').run('replied', replyMessageId, repliedAt, waMsgId);
  }
  // Claims the single owner notice for a request. Returns true only for the
  // first caller, so a failed/timed-out DM is announced at most once, also
  // across restarts.
  claimNotice(waMsgId: string, atIso: string): boolean {
    return Number(this.db.prepare('UPDATE outbound_request SET noticeSentAt=? WHERE waMsgId=? AND noticeSentAt IS NULL').run(atIso, waMsgId).changes) > 0;
  }
  // Follow-up window: after a reply is delivered the request stays open until
  // `untilMs` so one later bot reply (e.g. the result after an acceptance) can
  // be forwarded. `seenIds` are reply ids already handled at delivery time.
  openFollowUp(waMsgId: string, untilMs: number, seenIds: string[]): void {
    this.db.prepare('UPDATE outbound_request SET followUpUntil=?, followUpSeen=? WHERE waMsgId=? AND followUpSentAt IS NULL').run(untilMs, JSON.stringify(seenIds), waMsgId);
  }
  listOpenFollowUps(limit = 500): { waMsgId: string; requestId: string; followUpUntil: number; seen: string[] }[] {
    const rows = this.db.prepare("SELECT waMsgId,requestId,followUpUntil,followUpSeen FROM outbound_request WHERE followUpUntil IS NOT NULL AND followUpSentAt IS NULL AND followUpPendingBody IS NULL AND state='replied' ORDER BY followUpUntil ASC LIMIT ?").all(limit) as { waMsgId: string; requestId: string; followUpUntil: number; followUpSeen: string | null }[];
    return rows.map((r) => this.toFollowUp(r));
  }
  // Fresh read of one open window (avoids acting on a stale snapshot).
  getOpenFollowUp(waMsgId: string): { waMsgId: string; requestId: string; followUpUntil: number; seen: string[] } | undefined {
    const r = this.db.prepare("SELECT waMsgId,requestId,followUpUntil,followUpSeen FROM outbound_request WHERE waMsgId=? AND followUpUntil IS NOT NULL AND followUpSentAt IS NULL AND followUpPendingBody IS NULL AND state='replied'").get(waMsgId) as { waMsgId: string; requestId: string; followUpUntil: number; followUpSeen: string | null } | undefined;
    return r ? this.toFollowUp(r) : undefined;
  }
  private toFollowUp(r: { waMsgId: string; requestId: string; followUpUntil: number; followUpSeen: string | null }): { waMsgId: string; requestId: string; followUpUntil: number; seen: string[] } {
    let seen: string[] = [];
    try { const parsed: unknown = JSON.parse(r.followUpSeen ?? '[]'); if (Array.isArray(parsed)) seen = parsed.filter((x): x is string => typeof x === 'string'); } catch { /* treat as none */ }
    return { waMsgId: r.waMsgId, requestId: r.requestId, followUpUntil: Number(r.followUpUntil), seen };
  }
  // Records reply ids that were seen but not forwarded (e.g. empty ones).
  addFollowUpSeen(waMsgId: string, ids: string[]): void {
    const f = this.getOpenFollowUp(waMsgId);
    if (!f) return;
    this.db.prepare('UPDATE outbound_request SET followUpSeen=? WHERE waMsgId=? AND followUpUntil IS NOT NULL').run(JSON.stringify([...new Set([...f.seen, ...ids])]), waMsgId);
  }
  // Persists the chosen follow-up text (closing the window) BEFORE its mail
  // row is acked, so a send that never happened can be retried later.
  stageFollowUp(waMsgId: string, replyId: string, body: string, atMs: number): boolean {
    return Number(this.db.prepare('UPDATE outbound_request SET followUpPendingId=?, followUpPendingBody=?, followUpStagedAt=?, followUpUntil=NULL WHERE waMsgId=? AND followUpSentAt IS NULL AND followUpPendingBody IS NULL AND followUpUntil IS NOT NULL').run(replyId, body, atMs, waMsgId).changes) > 0;
  }
  listStagedFollowUps(limit = 50): { waMsgId: string; requestId: string; replyId: string; body: string; attempts: number; stagedAt: number | null }[] {
    return this.db.prepare('SELECT waMsgId,requestId,followUpPendingId AS replyId,followUpPendingBody AS body,followUpAttempts AS attempts,followUpStagedAt AS stagedAt FROM outbound_request WHERE followUpPendingBody IS NOT NULL AND followUpSentAt IS NULL LIMIT ?').all(limit) as unknown as { waMsgId: string; requestId: string; replyId: string; body: string; attempts: number; stagedAt: number | null }[];
  }
  // Undo a claim whose send was refused before anything was sent; returns the attempt count.
  releaseFollowUp(waMsgId: string): number {
    this.db.prepare('UPDATE outbound_request SET followUpSentAt=NULL, followUpAttempts=followUpAttempts+1 WHERE waMsgId=?').run(waMsgId);
    return Number((this.db.prepare('SELECT followUpAttempts AS n FROM outbound_request WHERE waMsgId=?').get(waMsgId) as { n: number } | undefined)?.n ?? 0);
  }
  // Drops the staged text once the follow-up is settled (sent, failed or given up).
  finishFollowUp(waMsgId: string, atIso: string, outcome: 'sent' | 'failed' | 'gave_up' | 'expired'): void {
    this.db.prepare('UPDATE outbound_request SET followUpPendingBody=NULL, followUpSentAt=COALESCE(followUpSentAt, ?), followUpOutcome=? WHERE waMsgId=?').run(atIso, outcome, waMsgId);
  }
  closeFollowUp(waMsgId: string): void {
    this.db.prepare('UPDATE outbound_request SET followUpUntil=NULL WHERE waMsgId=?').run(waMsgId);
  }
  // At-most-once claim for the single follow-up message of a request.
  claimFollowUp(waMsgId: string, atIso: string): boolean {
    return Number(this.db.prepare('UPDATE outbound_request SET followUpSentAt=?, followUpUntil=NULL WHERE waMsgId=? AND followUpSentAt IS NULL').run(atIso, waMsgId).changes) > 0;
  }
  followUpOutcome(waMsgId: string): string | null {
    return (this.db.prepare('SELECT followUpOutcome AS o FROM outbound_request WHERE waMsgId=?').get(waMsgId) as { o: string | null } | undefined)?.o ?? null;
  }
  recordExtraReply(waMsgId: string): void {
    this.db.prepare('UPDATE outbound_request SET replies=replies+1, extraReplies=extraReplies+1 WHERE waMsgId=?').run(waMsgId);
  }
  listUnansweredOutbound(limit = 50): OutboundRow[] {
    return this.db.prepare("SELECT waMsgId,requestId,sentAt,state,attempts,replyMessageId,repliedAt,chatJid,quotedKey,lastError,replies,extraReplies FROM outbound_request WHERE state IN ('sent','send_failed','check_failed','reply_failed','timed_out') ORDER BY sentAt ASC LIMIT ?").all(limit) as unknown as OutboundRow[];
  }

  // Outbox state is claimed before the adapter send so a crash or restart can never resend the same file.
  // An explicit 'missed' row is recorded as 'missed' without an adapter send.
  getOutbox(path: string): OutboxRow | undefined {
    return this.db.prepare('SELECT path,date,sentAt,state,attempts,sendTarget,claimedAt,lastError FROM outbox WHERE path=?').get(path) as unknown as OutboxRow | undefined;
  }
  claimOutbox(path: string, date: string, sendTarget: string, nowIso: string): boolean {
    const existing = this.getOutbox(path);
    if (existing) return false;
    const result = this.db.prepare('INSERT INTO outbox(path,date,state,attempts,sendTarget,claimedAt) VALUES(?,?,?,?,?,?)').run(path, date, 'claimed', 1, sendTarget, nowIso);
    return Number(result.changes) > 0;
  }
  insertMissedOutbox(path: string, date: string, sendTarget: string, nowIso: string): boolean {
    const existing = this.getOutbox(path);
    if (existing) return false;
    const result = this.db.prepare('INSERT INTO outbox(path,date,state,attempts,sendTarget,claimedAt,lastError) VALUES(?,?,?,?,?,?,?)').run(path, date, 'missed', 0, sendTarget, nowIso, 'stale');
    return Number(result.changes) > 0;
  }
  markOutbox(path: string, state: OutboxState, opts: { sentAt?: string | null; lastError?: string | null; sendTarget?: string | null } = {}): void {
    const existing = this.getOutbox(path);
    const attempts = (existing?.attempts ?? 1);
    this.db.prepare('UPDATE outbox SET state=?, sentAt=COALESCE(?,sentAt), lastError=?, sendTarget=COALESCE(?,sendTarget), attempts=? WHERE path=?')
      .run(state, opts.sentAt ?? null, opts.lastError ?? null, opts.sendTarget ?? null, attempts, path);
  }
  listOutboxByState(state: OutboxState): OutboxRow[] {
    return this.db.prepare('SELECT path,date,sentAt,state,attempts,sendTarget,claimedAt,lastError FROM outbox WHERE state=? ORDER BY date ASC').all(state) as unknown as OutboxRow[];
  }

  getMeta(key: string): string | undefined {
    return (this.db.prepare('SELECT value FROM meta WHERE key=?').get(key) as { value: string } | undefined)?.value;
  }
  setMeta(key: string, value: string): void {
    this.db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, value);
  }

  prune(rawBefore: string, digestBefore: string): void {
    this.db.prepare('DELETE FROM inbound_dm WHERE receivedAt < ?').run(rawBefore);
    this.db.prepare('DELETE FROM inbound_group WHERE ts < ?').run(rawBefore);
    this.db.prepare('DELETE FROM reply_group_msg WHERE ts < ?').run(rawBefore);
    this.db.prepare('DELETE FROM outbox WHERE date < ?').run(digestBefore);
  }
  close(): void { this.db.close(); }
}
