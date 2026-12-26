import { readFile } from 'node:fs/promises';

export type AdapterKind = 'mock' | 'baileys';

export interface GatewayConfig {
  botName: string; ownerJids: string[]; groups: { name: string; jid: string }[];
  briefRecipient: string; briefGroupAllowlist: string[];
  // F5: groups where an owner mention may get a quoted reply (default empty = off).
  groupReplyAllowlist: string[]; groupReplyMaxPerWindow: number;
  // Orca bot that answers group requests (default = botName). A dedicated bot
  // without DM/private context is recommended (see docs/security.md).
  groupReplyBotName?: string;
  // Reply groups whose stored text also goes into the digest (default empty = none).
  digestReplyGroups?: { name: string; jid: string }[];
  briefMaxAgeHours: number; digestHours: number; outboxPollMs: number;
  timezone: string; rawRetentionDays: number; digestRetentionDays: number;
  outboxDir: string; dataDir: string; authDir: string; maxTextLength: number; dmRatePerMinute: number;
  orcaTimeoutMs: number; orcaReplyTimeoutMs: number; orcaCliPath: string; orcaPollIntervalMs: number; orcaReplySettleMs: number; orcaFollowUpTtlMs: number; adapter: AdapterKind;
  // `watch` only. Auto-start is off unless WATCHDOG_AUTO_START=on.
  watchdogAutoStart?: boolean; watchdogWorktree?: string;
}

// Numeric errors name the variable, never the value.
const nonNegative = (key: string, v: string | undefined, fallback: number): number => {
  const n = Number(v ?? fallback); if (!Number.isFinite(n) || n < 0) throw new Error(`${key} must be a non-negative number`); return n;
};
const number = (key: string, v: string | undefined, fallback: number): number => {
  const n = Number(v ?? fallback); if (!Number.isFinite(n) || n <= 0) throw new Error(`${key} must be a positive number`); return n;
};

const parseOnOff = (key: string, v: string): boolean => {
  const value = v.trim().toLowerCase();
  if (value !== 'on' && value !== 'off') throw new Error(`${key} must be on or off`);
  return value === 'on';
};

export function normalizeJid(jid: string): string { return jid.trim().toLowerCase().replace(/^\+/, '').replace(/[\s-]/g, ''); }

const OWNER_JID_PATTERN = /^[0-9]+(?::[0-9]+)?@s\.whatsapp\.net$/;
const GROUP_JID_PATTERN = /^[0-9-]+@g\.us$/;

export function validateOwnerJid(jid: string): string {
  const normalized = normalizeJid(jid);
  if (!OWNER_JID_PATTERN.test(normalized)) {
    throw new Error('OWNER_JIDS entries must be phone-number JIDs like 628xxxxxxxxxx@s.whatsapp.net (groups are not owners)');
  }
  return normalized;
}

export function validateGroupJid(jid: string, name = 'GROUP_ALLOWLIST'): string {
  const normalized = normalizeJid(jid);
  if (!GROUP_JID_PATTERN.test(normalized)) throw new Error(`${name} jid must look like 1203630000@g.us`);
  return normalized;
}

// A brief recipient may be an owner phone-number JID or a group JID; the group
// case is separately constrained by BRIEF_GROUP_ALLOWLIST at send time.
export function validateRecipientJid(jid: string): string {
  const normalized = normalizeJid(jid);
  if (OWNER_JID_PATTERN.test(normalized) || GROUP_JID_PATTERN.test(normalized)) return normalized;
  throw new Error('BRIEF_RECIPIENT must be a phone-number JID or a group JID like 1203630000@g.us');
}

// Bot names go to `orca orchestration send --to bot:<name>` as an argument:
// non-empty, no whitespace/control characters, no leading '-', bounded length.
// Error messages never include the value.
export function validateBotName(name: string, key = 'BOT_NAME'): string {
  if (typeof name !== 'string' || !/^[^\s\p{Cc}\p{Cf}-][^\s\p{Cc}\p{Cf}]{0,99}$/u.test(name)) {
    throw new Error(`${key} must be 1-100 characters without spaces or control characters, not starting with "-"`);
  }
  return name;
}

export function resolveAuthDir(dataDir: string, env: NodeJS.ProcessEnv = process.env): string {
  const override = env.AUTH_DIR?.trim();
  if (override) return override;
  return `${dataDir.replace(/\/+$/, '')}/auth`;
}

export function parseAdapter(value: string | undefined): AdapterKind {
  const raw = (value ?? 'mock').trim().toLowerCase();
  if (raw === '' || raw === 'mock') return 'mock';
  if (raw === 'baileys') return 'baileys';
  throw new Error('WHATSAPP_ADAPTER must be "mock" (default) or "baileys"');
}

// Empty string is allowed (= outbox sending disabled); a non-empty value must be a valid JID.
export function parseBriefRecipient(value: string | undefined): string {
  const raw = (value ?? '').trim();
  if (!raw) return '';
  return validateRecipientJid(raw);
}

// Shown when a JSON env value fails to parse. Never includes the value itself.
export const JSON_ENV_HINT = "wrap the whole value in single quotes in .env (e.g. NAME='[...]'); double quotes inside an unquoted value are not kept reliably";

// JSON array of group JID strings; entries are validated like GROUP_ALLOWLIST entries.
export function parseBriefGroupAllowlist(json: string | undefined): string[] {
  let parsed: unknown;
  try { parsed = JSON.parse(json ?? '[]'); } catch { throw new Error(`BRIEF_GROUP_ALLOWLIST must be a JSON array of group JIDs; ${JSON_ENV_HINT}`); }
  if (!Array.isArray(parsed) || !parsed.every((x) => typeof x === 'string')) {
    throw new Error('BRIEF_GROUP_ALLOWLIST must be a JSON array of group JID strings, e.g. ["1203630000001@g.us"] (not objects)');
  }
  return parsed.map((jid) => validateGroupJid(jid, 'BRIEF_GROUP_ALLOWLIST'));
}

// F5 mention-reply groups: same format and validation as BRIEF_GROUP_ALLOWLIST.
// Error messages never include the value.
export function parseGroupReplyAllowlist(json: string | undefined): string[] {
  let parsed: unknown;
  try { parsed = JSON.parse(json ?? '[]'); } catch { throw new Error(`GROUP_REPLY_ALLOWLIST must be a JSON array of group JIDs; ${JSON_ENV_HINT}`); }
  if (!Array.isArray(parsed) || !parsed.every((x) => typeof x === 'string')) {
    throw new Error('GROUP_REPLY_ALLOWLIST must be a JSON array of group JID strings, e.g. ["1203630000001@g.us"] (not objects)');
  }
  return parsed.map((jid) => validateGroupJid(jid, 'GROUP_REPLY_ALLOWLIST'));
}

// Reply groups to include in the digest: same shape as GROUP_ALLOWLIST. The name
// becomes a digest heading, so it must be one plain line. Errors never include the value.
export function parseDigestReplyGroups(json: string | undefined): { name: string; jid: string }[] {
  let parsed: unknown;
  try { parsed = JSON.parse(json ?? '[]'); } catch { throw new Error(`DIGEST_REPLY_GROUPS must be JSON; ${JSON_ENV_HINT}`); }
  const isGroup = (g: unknown): g is { name: string; jid: string } => typeof g === 'object' && g !== null
    && typeof (g as { name?: unknown }).name === 'string' && typeof (g as { jid?: unknown }).jid === 'string';
  if (!Array.isArray(parsed) || !parsed.every(isGroup)) {
    throw new Error('DIGEST_REPLY_GROUPS must be a JSON array of objects with name and jid, e.g. [{"name":"Project","jid":"1203630000001@g.us"}] (not plain JID strings)');
  }
  return parsed.map((g) => {
    const name = g.name.trim();
    if (!/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]{1,100}$/u.test(name)) throw new Error('DIGEST_REPLY_GROUPS names must be 1-100 characters on one line');
    return { name, jid: validateGroupJid(g.jid, 'DIGEST_REPLY_GROUPS') };
  });
}

// Per-group reply cap: at most N sends into one reply group per 10 minutes.
export const GROUP_REPLY_WINDOW_MS = 10 * 60 * 1000;
export const DEFAULT_GROUP_REPLY_MAX_PER_WINDOW = 3;
export const MAX_GROUP_REPLY_MAX_PER_WINDOW = 6;
// Keep the feature narrow: a handful of owner-designated groups at most.
export const MAX_GROUP_REPLY_GROUPS = 3;

export async function loadConfig(env: NodeJS.ProcessEnv = process.env, file?: string): Promise<GatewayConfig> {
  let fromFile: Record<string, unknown> = {};
  if (file) fromFile = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
  const camel = (key: string): string => key.toLowerCase().replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
  // An empty or whitespace-only value (`KEY=` in .env) counts as unset, so the default applies.
  const get = (key: string, fallback = ''): string => {
    const fromEnv = env[key];
    // Node's --env-file turns `A=<spaces>` followed by a line `B=2` into A="B=2" and drops B: fail closed.
    if (fromEnv !== undefined && /^[A-Za-z_][A-Za-z0-9_]*=/.test(fromEnv.trim())) throw new Error(`${key} looks like another variable assignment; a value made only of spaces in .env swallows the next line. Remove the trailing spaces after "${key}="`);
    if (fromEnv !== undefined && fromEnv.trim() !== '') return fromEnv;
    const fromJson = fromFile[camel(key)];
    if (fromJson === undefined || fromJson === null || String(fromJson).trim() === '') return fallback;
    return String(fromJson);
  };
  let groups: unknown;
  try { groups = JSON.parse(get('GROUP_ALLOWLIST', '[]')); } catch { throw new Error(`GROUP_ALLOWLIST must be JSON; ${JSON_ENV_HINT}`); }
  if (!Array.isArray(groups) || !groups.every((g) => typeof g === 'object' && g && 'jid' in g && 'name' in g)) throw new Error('GROUP_ALLOWLIST must be a JSON array of objects with name and jid, e.g. [{"name":"Team","jid":"1203630000000@g.us"}] (not plain JID strings)');
  const dataDir = get('DATA_DIR', './data');
  return {
    botName: get('BOT_NAME', 'orca'), ownerJids: get('OWNER_JIDS').split(',').map((x) => x.trim()).filter(Boolean),
    groups: groups as { name: string; jid: string }[],
    briefRecipient: parseBriefRecipient(get('BRIEF_RECIPIENT')),
    briefGroupAllowlist: parseBriefGroupAllowlist(get('BRIEF_GROUP_ALLOWLIST', '[]')),
    groupReplyAllowlist: parseGroupReplyAllowlist(get('GROUP_REPLY_ALLOWLIST', '[]')),
    digestReplyGroups: parseDigestReplyGroups(get('DIGEST_REPLY_GROUPS', '[]')),
    groupReplyBotName: get('GROUP_REPLY_BOT_NAME', '').trim() || get('BOT_NAME', 'orca'),
    groupReplyMaxPerWindow: number('GROUP_REPLY_MAX_PER_WINDOW', get('GROUP_REPLY_MAX_PER_WINDOW', String(DEFAULT_GROUP_REPLY_MAX_PER_WINDOW)), DEFAULT_GROUP_REPLY_MAX_PER_WINDOW),
    briefMaxAgeHours: number('BRIEF_MAX_AGE_HOURS', get('BRIEF_MAX_AGE_HOURS', '6'), 6),
    digestHours: number('DIGEST_HOURS', get('DIGEST_HOURS', '24'), 24),
    outboxPollMs: number('OUTBOX_POLL_MS', get('OUTBOX_POLL_MS', '60000'), 60000),
    timezone: get('TIMEZONE', 'Asia/Jakarta'),
    rawRetentionDays: number('RAW_RETENTION_DAYS', get('RAW_RETENTION_DAYS', '14'), 14), digestRetentionDays: number('DIGEST_RETENTION_DAYS', get('DIGEST_RETENTION_DAYS', '90'), 90),
    outboxDir: get('OUTBOX_DIR', './wa-outbox'), dataDir, authDir: resolveAuthDir(dataDir, env), maxTextLength: number('MAX_TEXT_LENGTH', get('MAX_TEXT_LENGTH', '4000'), 4000),
    dmRatePerMinute: number('DM_RATE_PER_MINUTE', get('DM_RATE_PER_MINUTE', '5'), 5), orcaTimeoutMs: number('ORCA_TIMEOUT_MS', get('ORCA_TIMEOUT_MS', '30000'), 30000), orcaReplyTimeoutMs: number('ORCA_REPLY_TIMEOUT_MS', get('ORCA_REPLY_TIMEOUT_MS', '180000'), 180000), orcaCliPath: get('ORCA_CLI_PATH', 'orca'),
    orcaPollIntervalMs: number('ORCA_POLL_INTERVAL_MS', get('ORCA_POLL_INTERVAL_MS', '2000'), 2000),
    orcaReplySettleMs: nonNegative('ORCA_REPLY_SETTLE_MS', get('ORCA_REPLY_SETTLE_MS', '10000'), 10000),
    orcaFollowUpTtlMs: nonNegative('ORCA_FOLLOW_UP_TTL_MS', get('ORCA_FOLLOW_UP_TTL_MS', '600000'), 600000),
    watchdogAutoStart: parseOnOff('WATCHDOG_AUTO_START', get('WATCHDOG_AUTO_START', 'off')), watchdogWorktree: get('WATCHDOG_WORKTREE').trim(),
    adapter: parseAdapter(get('WHATSAPP_ADAPTER', 'mock')),
  };
}

export function validateTimezone(timezone: string): void {
  try { new Intl.DateTimeFormat('en-CA', { timeZone: timezone }); } catch {
    throw new Error('TIMEZONE must be a valid IANA time zone name such as Asia/Jakarta or UTC');
  }
}

// Upper bound for the outgoing send rate; anything higher is not a personal assistant.
export const MAX_DM_RATE_PER_MINUTE = 20;

export function validateConfig(config: GatewayConfig): void {
  validateBotName(config.botName, 'BOT_NAME');
  if (config.groupReplyBotName !== undefined) validateBotName(config.groupReplyBotName, 'GROUP_REPLY_BOT_NAME');
  for (const jid of config.ownerJids) validateOwnerJid(jid);
  for (const group of config.groups) validateGroupJid(group.jid);
  if (config.briefRecipient) validateRecipientJid(config.briefRecipient);
  for (const jid of config.briefGroupAllowlist) validateGroupJid(jid, 'BRIEF_GROUP_ALLOWLIST');
  const monitored = new Set(config.groups.map((g) => normalizeJid(g.jid)));
  for (const jid of config.briefGroupAllowlist) {
    if (monitored.has(normalizeJid(jid))) throw new Error('GROUP_ALLOWLIST and BRIEF_GROUP_ALLOWLIST must not overlap: a monitored group is read-only and cannot receive the brief');
  }
  if (config.briefRecipient && monitored.has(normalizeJid(config.briefRecipient))) {
    throw new Error('BRIEF_RECIPIENT must not be a monitored group from GROUP_ALLOWLIST');
  }
  // A group recipient outside BRIEF_GROUP_ALLOWLIST would otherwise be refused at
  // send time and the brief silently never sent: fail at startup instead.
  if (config.briefRecipient && GROUP_JID_PATTERN.test(normalizeJid(config.briefRecipient))
    && !config.briefGroupAllowlist.some((jid) => normalizeJid(jid) === normalizeJid(config.briefRecipient))) {
    throw new Error('BRIEF_RECIPIENT is a group JID that is not listed in BRIEF_GROUP_ALLOWLIST; add it there or the brief would never be sent');
  }
  validateTimezone(config.timezone);
  // F5 overlap rule: a reply group must never be a monitored group. Monitored
  // groups stay read-only with no exception (their members are outsiders whose
  // content feeds the digest); only an owner-designated group may get replies.
  const replyGroups = config.groupReplyAllowlist ?? [];
  for (const jid of replyGroups) validateGroupJid(jid, 'GROUP_REPLY_ALLOWLIST');
  if (new Set(replyGroups.map((j) => normalizeJid(j))).size !== replyGroups.length) throw new Error('GROUP_REPLY_ALLOWLIST must not contain duplicates');
  if (replyGroups.length > MAX_GROUP_REPLY_GROUPS) throw new Error(`GROUP_REPLY_ALLOWLIST may list at most ${MAX_GROUP_REPLY_GROUPS} groups`);
  for (const jid of replyGroups) {
    if (monitored.has(normalizeJid(jid))) throw new Error('GROUP_ALLOWLIST and GROUP_REPLY_ALLOWLIST must not overlap: a monitored group is read-only and never gets replies');
  }
  if (replyGroups.length > 0 && config.ownerJids.length === 0) throw new Error('GROUP_REPLY_ALLOWLIST requires OWNER_JIDS: only owner mentions are answered');
  // Digest opt-in for reply groups: only a group that already stores context can be listed.
  const digestReplyJids = (config.digestReplyGroups ?? []).map((g) => validateGroupJid(g.jid, 'DIGEST_REPLY_GROUPS'));
  if (new Set(digestReplyJids).size !== digestReplyJids.length) throw new Error('DIGEST_REPLY_GROUPS must not contain duplicates');
  const replySet = new Set(replyGroups.map((j) => normalizeJid(j)));
  if (digestReplyJids.some((jid) => !replySet.has(jid))) {
    throw new Error('DIGEST_REPLY_GROUPS may only list groups that are also in GROUP_REPLY_ALLOWLIST; for a read-only group use GROUP_ALLOWLIST instead');
  }
  const cap = config.groupReplyMaxPerWindow ?? DEFAULT_GROUP_REPLY_MAX_PER_WINDOW;
  if (!Number.isInteger(cap) || cap < 1 || cap > MAX_GROUP_REPLY_MAX_PER_WINDOW) {
    throw new Error(`GROUP_REPLY_MAX_PER_WINDOW must be an integer between 1 and ${MAX_GROUP_REPLY_MAX_PER_WINDOW}`);
  }
  if (!Number.isInteger(config.dmRatePerMinute) || config.dmRatePerMinute < 1 || config.dmRatePerMinute > MAX_DM_RATE_PER_MINUTE) {
    throw new Error(`DM_RATE_PER_MINUTE must be an integer between 1 and ${MAX_DM_RATE_PER_MINUTE}`);
  }
  if (config.adapter === 'baileys' && config.ownerJids.length === 0) {
    throw new Error('WHATSAPP_ADAPTER=baileys requires OWNER_JIDS to be configured; refusing to start without an owner allowlist');
  }
}
