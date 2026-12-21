import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { LINK_OUTCOMES } from '../diagLog.js';

// Local record of `link` attempts, so repeated QR/code requests can't hammer
// WhatsApp (rapid re-pairing is a classic ban signal). Stores only a timestamp,
// the mode and the outcome kind: no numbers, codes, QR payloads or creds.

export const LINK_ATTEMPTS_FILE = 'link-attempts.json';
export const DEFAULT_LINK_MAX_ATTEMPTS_PER_DAY = 2;
export const DEFAULT_LINK_COOLDOWN_MS = 15 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
export const MAX_LINK_ATTEMPTS_PER_DAY = 3;
export const MIN_LINK_COOLDOWN_MS = 5 * 60 * 1000;

export interface LinkAttempt { at: string; mode: 'qr' | 'code'; outcome?: string }
export interface LinkPolicy { maxPerDay: number; cooldownMs: number }

export type LinkGate = { allowed: true } | { allowed: false; reason: string; retryAt: Date };

export function linkPolicyFrom(env: NodeJS.ProcessEnv = process.env): LinkPolicy {
  const read = (name: string, fallback: number, min: number, max: number): number => {
    const raw = env[name]?.trim();
    if (raw === undefined || raw === '') return fallback;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} must be an integer between ${min} and ${max}`);
    return n;
  };
  // Bounded on purpose: the env can tighten the guard but never switch it off.
  return {
    maxPerDay: read('LINK_MAX_ATTEMPTS_PER_DAY', DEFAULT_LINK_MAX_ATTEMPTS_PER_DAY, 1, MAX_LINK_ATTEMPTS_PER_DAY),
    cooldownMs: read('LINK_COOLDOWN_MS', DEFAULT_LINK_COOLDOWN_MS, MIN_LINK_COOLDOWN_MS, DAY_MS),
  };
}

export function checkLinkGate(attempts: LinkAttempt[], policy: LinkPolicy, now: Date): LinkGate {
  const times = attempts.map((a) => Date.parse(a.at)).filter((t) => Number.isFinite(t) && t <= now.getTime()).sort((a, b) => a - b);
  const last = times.at(-1);
  if (last !== undefined && now.getTime() - last < policy.cooldownMs) {
    const retryAt = new Date(last + policy.cooldownMs);
    return { allowed: false, reason: `the last link attempt was less than ${Math.round(policy.cooldownMs / 60000)} min ago`, retryAt };
  }
  const recent = times.filter((t) => now.getTime() - t < DAY_MS);
  if (recent.length >= policy.maxPerDay) {
    const retryAt = new Date(recent[recent.length - policy.maxPerDay]! + DAY_MS);
    return { allowed: false, reason: `${recent.length} link attempts in the last 24h (limit ${policy.maxPerDay})`, retryAt };
  }
  return { allowed: true };
}

export async function readLinkAttempts(dataDir: string): Promise<LinkAttempt[]> {
  try {
    const parsed = JSON.parse(await readFile(`${dataDir}/${LINK_ATTEMPTS_FILE}`, 'utf8')) as { attempts?: unknown };
    if (!Array.isArray(parsed.attempts)) return [];
    return parsed.attempts.filter((a): a is LinkAttempt => !!a && typeof (a as LinkAttempt).at === 'string');
  } catch { return []; }
}

export async function writeLinkAttempts(dataDir: string, attempts: LinkAttempt[], now: Date = new Date()): Promise<void> {
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  // Keep a week of history; older entries never affect the gate.
  const kept = attempts.filter((a) => now.getTime() - Date.parse(a.at) < 7 * DAY_MS).slice(-50);
  const path = `${dataDir}/${LINK_ATTEMPTS_FILE}`;
  const tmp = `${path}.tmp`;
  await writeFile(tmp, `${JSON.stringify({ attempts: kept }, null, 2)}\n`, { mode: 0o600 });
  await rename(tmp, path);
}

export interface LinkQuota { maxPerDay: number; usedLast24h: number; remaining: number; nextAllowedAt: Date | null }

// Remaining link attempts in the rolling 24h window, and when the next one is allowed
// (null = now). Mirrors checkLinkGate.
export function linkQuota(attempts: LinkAttempt[], policy: LinkPolicy, now: Date): LinkQuota {
  const gate = checkLinkGate(attempts, policy, now);
  const used = attempts.map((a) => Date.parse(a.at)).filter((t) => Number.isFinite(t) && t <= now.getTime() && now.getTime() - t < DAY_MS).length;
  return { maxPerDay: policy.maxPerDay, usedLast24h: used, remaining: Math.max(0, policy.maxPerDay - used), nextAllowedAt: gate.allowed ? null : gate.retryAt };
}

export function lastLinkAttempt(attempts: LinkAttempt[]): LinkAttempt | undefined {
  return [...attempts].filter((a) => Number.isFinite(Date.parse(a.at))).sort((a, b) => Date.parse(a.at) - Date.parse(b.at)).at(-1);
}

// Output is rebuilt from validated pieces only (ISO time, qr|code, known outcome), never
// from raw file text: link-attempts.json is user-writable and the summary is pasted around.
export function describeLastLinkAttempt(attempts: LinkAttempt[]): string {
  const last = lastLinkAttempt(attempts);
  if (!last) return 'none recorded';
  const mode = last.mode === 'qr' || last.mode === 'code' ? last.mode : 'invalid';
  const outcome = last.outcome === undefined ? 'unknown/interrupted' : LINK_OUTCOMES.includes(last.outcome) ? last.outcome : 'invalid';
  return `${new Date(Date.parse(last.at)).toISOString()} (${mode}, outcome: ${outcome})`;
}

export function describeLinkQuota(q: LinkQuota): string {
  return `${q.remaining} of ${q.maxPerDay} left in the last 24h${q.nextAllowedAt ? `; next attempt allowed after ${q.nextAllowedAt.toISOString()}` : ''}`;
}
