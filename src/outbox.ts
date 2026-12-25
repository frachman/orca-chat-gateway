import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { normalizeJid, validateRecipientJid } from './config.js';
import { isGroupJid, type WhatsAppAdapter } from './whatsapp/adapter.js';
import type { GatewayStore } from './store.js';
import { log } from './logger.js';

function errorKind(error: unknown): string {
  return error instanceof Error ? (error.constructor.name === 'Error' ? 'error' : error.constructor.name) : 'unknown';
}

export interface OutboxOptions {
  recipient: string;
  briefGroupAllowlist: string[];
  maxAgeHours: number;
  timezone: string;
  now?: Date;
}

export interface OutboxResult { sent: number; missed: number; skipped: number; failed: number; disabled: boolean }

export const DEFAULT_BRIEF_MAX_AGE_HOURS = 6;

export function localBriefTime(date: string, timezone: string): Date {
  const target = `${date}T07:00:00`;
  const desired = Date.parse(`${target}Z`);
  let guess = desired;
  for (let i = 0; i < 2; i++) {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(guess));
    const values = Object.fromEntries(parts.map((p) => [p.type, p.value]));
    const rendered = Date.parse(`${values.year}-${values.month}-${values.day}T${values.hour}:${values.minute}:${values.second}Z`);
    guess += desired - rendered;
  }
  return new Date(guess);
}

// The single send policy for the outbox. A group JID is a valid brief target
// ONLY when it is explicitly listed in BRIEF_GROUP_ALLOWLIST; monitored groups
// (GROUP_ALLOWLIST) are never send targets. A phone-number JID is allowed as
// the configured BRIEF_RECIPIENT.
export type BriefTargetResult = { ok: true; jid: string } | { ok: false; reason: 'empty' | 'invalid' | 'group_not_allowed' | 'broadcast' | 'monitored_group' | 'overlap' };

export function resolveBriefTarget(recipient: string, briefGroupAllowlist: string[], monitoredGroups: string[] = []): BriefTargetResult {
  const monitored = new Set(monitoredGroups.map((j) => normalizeJid(j)));
  // A group may not be both monitored (read-only) and a brief destination.
  if (briefGroupAllowlist.some((j) => monitored.has(normalizeJid(j)))) return { ok: false, reason: 'overlap' };
  const trimmed = (recipient ?? '').trim();
  if (!trimmed) return { ok: false, reason: 'empty' };
  let normalized: string;
  try { normalized = validateRecipientJid(trimmed); } catch { return { ok: false, reason: 'invalid' }; }
  if (normalized.includes('@newsletter') || normalized.includes('@broadcast')) return { ok: false, reason: 'broadcast' };
  if (isGroupJid(normalized)) {
    if (monitored.has(normalized)) return { ok: false, reason: 'monitored_group' };
    const allowed = new Set(briefGroupAllowlist.map((j) => normalizeJid(j)));
    return allowed.has(normalized) ? { ok: true, jid: normalized } : { ok: false, reason: 'group_not_allowed' };
  }
  return { ok: true, jid: normalized };
}

// True when the recipient is a group JID that must appear in BRIEF_GROUP_ALLOWLIST.
export function isAllowedBriefGroup(jid: string, briefGroupAllowlist: string[]): boolean {
  return isGroupJid(jid) && briefGroupAllowlist.some((allowed) => normalizeJid(allowed) === normalizeJid(jid));
}

export function briefFileNames(names: string[]): string[] {
  return names.filter((n) => /^brief-\d{4}-\d{2}-\d{2}\.md$/.test(n)).sort();
}

export interface ProcessOutboxDeps {
  dir: string;
  recipient: string;
  briefGroupAllowlist?: string[];
  monitoredGroups?: string[];
  maxAgeHours?: number;
  timezone?: string;
  adapter: Pick<WhatsAppAdapter, 'sendBrief' | 'isConnected'>;
  store: GatewayStore;
  now?: Date;
}

// Idempotent across restart: each brief file is claimed in SQLite before the
// adapter send, so a crash or a second run can never send the same file twice.
// Stale files are marked 'missed' and never sent.
export async function processOutbox(deps: ProcessOutboxDeps): Promise<OutboxResult> {
  const now = deps.now ?? new Date();
  const maxAgeHours = deps.maxAgeHours ?? DEFAULT_BRIEF_MAX_AGE_HOURS;
  const timezone = deps.timezone ?? 'Asia/Jakarta';
  const briefGroupAllowlist = deps.briefGroupAllowlist ?? [];
  const result: OutboxResult = { sent: 0, missed: 0, skipped: 0, failed: 0, disabled: false };
  const target = resolveBriefTarget(deps.recipient, briefGroupAllowlist, deps.monitoredGroups ?? []);
  if (!target.ok) {
    if (target.reason === 'empty' || target.reason === 'group_not_allowed') {
      result.disabled = true;
      log('outbox_disabled', { reason: target.reason });
      return result;
    }
    throw new Error(target.reason === 'overlap' || target.reason === 'monitored_group' ? `Invalid brief config (${target.reason}): a group cannot be both monitored and a brief destination` : `Invalid BRIEF_RECIPIENT (${target.reason})`);
  }
  const names = briefFileNames(await readdir(deps.dir).catch(() => []));
  for (const name of names) {
    const path = join(deps.dir, name);
    const date = name.slice(6, 16);
    const prior = deps.store.getOutbox(path);
    if (prior) { result.skipped++; continue; }
    const age = now.getTime() - localBriefTime(date, timezone).getTime();
    if (age > maxAgeHours * 60 * 60 * 1000) {
      const marked = deps.store.insertMissedOutbox(path, date, target.jid, now.toISOString());
      if (marked) { result.missed++; log('outbox_brief_missed', { date }); }
      else result.skipped++;
      continue;
    }
    // Never claim while offline: a claim is final, so the brief would be lost instead
    // of going out after the reconnect. It stays eligible until it is too old.
    if (deps.adapter.isConnected?.() === false) { result.skipped++; log('outbox_brief_waiting', { date, reason: 'not_connected' }); continue; }
    const text = await readFile(path, 'utf8').catch(() => null);
    if (text === null) { result.failed++; log('outbox_brief_unreadable', { date }); continue; }
    const claimed = deps.store.claimOutbox(path, date, target.jid, now.toISOString());
    if (!claimed) { result.skipped++; continue; }
    try {
      await deps.adapter.sendBrief(target.jid, text);
      deps.store.markOutbox(path, 'sent', { sentAt: now.toISOString() });
      result.sent++;
      log('outbox_brief_sent', { date });
    } catch (error) {
      // The claim stays in place so the same file is never resent; record metadata-only failure.
      deps.store.markOutbox(path, 'failed', { lastError: errorKind(error) });
      result.failed++;
      log('outbox_brief_failed', { date, errorKind: errorKind(error) });
    }
  }
  return result;
}
