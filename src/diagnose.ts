import type { StoredDiagEvent } from './diagLog.js';
import { describeLastLinkAttempt, describeLinkQuota, linkQuota, type LinkAttempt, type LinkPolicy } from './whatsapp/linkAttempts.js';
import type { SessionState } from './whatsapp/baileysClient.js';

export interface DiagnoseInput {
  now: Date;
  adapter: string;
  sessionState: SessionState;
  attempts: LinkAttempt[];
  policy: LinkPolicy;
  events: StoredDiagEvent[];
}

// Counts of safe failure classes only (closed set from the diag allow-list).
function describeOrcaFailures(events: StoredDiagEvent[]): string {
  const failed = events.filter((e) => (e.stage === 'orca_send_failed' || e.stage === 'orca_check_failed') && e.orcaError);
  if (failed.length === 0) return 'none recorded';
  const counts = new Map<string, number>();
  for (const e of failed) { const key = `${e.stage === 'orca_send_failed' ? 'send' : 'check'}:${e.orcaError}`; counts.set(key, (counts.get(key) ?? 0) + 1); }
  const last = failed.at(-1)!;
  return `${[...counts].map(([k, n]) => `${k} x${n}`).join(', ')}; last ${last.orcaError} at ${last.at}`;
}

// F5 group-reply outcome counts (closed set).
function describeGroupReplies(events: StoredDiagEvent[]): string {
  const rows = events.filter((e) => e.stage === 'group_reply' && e.groupReply);
  if (rows.length === 0) return 'none recorded';
  const counts = new Map<string, number>();
  for (const e of rows) counts.set(e.groupReply!, (counts.get(e.groupReply!) ?? 0) + 1);
  const failed = rows.filter((e) => e.groupReply === 'failed').at(-1);
  const lastFailure = failed ? `; last failure ${failed.errorClass ?? 'unknown'}${failed.errorFrame ? ` in ${failed.errorFrame}` : ''} at ${failed.at}` : '';
  return `${[...counts].map(([k, n]) => `${k} x${n}`).join(', ')}${lastFailure}`;
}

// Owner-pasteable summary. Only metadata that already passed the diag-log allow-list
// plus the session state; no paths, numbers/JIDs, codes or credentials.
export function buildDiagnosis(input: DiagnoseInput): string {
  const { events } = input;
  const last = <K extends keyof StoredDiagEvent>(pick: (e: StoredDiagEvent) => boolean, key: K): StoredDiagEvent[K] | undefined => events.filter(pick).at(-1)?.[key];
  const halt = events.filter((e) => e.stage === 'halted').at(-1);
  const close = events.filter((e) => e.stage === 'connection_close').at(-1);
  const wa = events.filter((e) => e.waVersion).at(-1);
  const reconnects = last((e) => e.reconnects !== undefined, 'reconnects');
  const restarts = last((e) => e.restarts !== undefined, 'restarts');
  const rate = events.filter((e) => e.rateLimit).at(-1);
  const lines = [
    'wa-orca-gateway diagnosis (metadata only; safe to share)',
    `Generated: ${input.now.toISOString()}`,
    `Adapter: ${input.adapter}`,
    `Session: ${input.sessionState === 'paired' ? 'paired' : input.sessionState === 'half_paired' ? 'interrupted pairing (not linked)' : 'not linked'}`,
    `Last link attempt: ${describeLastLinkAttempt(input.attempts)}`,
    `Link attempts: ${describeLinkQuota(linkQuota(input.attempts, input.policy, input.now))}`,
    `Halt reason: ${halt ? `${halt.haltReason ?? 'unknown'} at ${halt.at}` : 'none recorded'}`,
    `Last disconnect: ${close ? `${close.code === undefined ? 'no status code' : `status ${close.code}`} at ${close.at}` : 'none recorded'}`,
    `Reconnects (last seen): ${reconnects ?? 'n/a'}; pairing restarts (last seen): ${restarts ?? 'n/a'}`,
    `WhatsApp Web version: ${wa ? `${wa.waVersion}${wa.waVersionSource ? ` (${wa.waVersionSource})` : ''}` : 'n/a'}`,
    `Send rate limit: ${rate ? `${rate.rateLimit} at ${rate.at}` : 'no events'}`,
    `Orca CLI failures: ${describeOrcaFailures(events)}`,
    `Group replies: ${describeGroupReplies(events)}`,
    `Diagnostic events read: ${events.length}`,
  ];
  const recent = events.slice(-8).map((e) => `  ${e.at} ${e.stage}${e.code !== undefined ? ` code=${e.code}` : ''}${e.phase ? ` phase=${e.phase}` : ''}${e.outcome ? ` outcome=${e.outcome}` : ''}${e.haltReason ? ` halt=${e.haltReason}` : ''}${e.orcaError ? ` orca=${e.orcaError}` : ''}${e.groupReply ? ` group=${e.groupReply}` : ''}${e.command ? ` command=${e.command}` : ''}${e.errorClass ? ` error=${e.errorClass}` : ''}${e.errorFrame ? ` frame="${e.errorFrame}"` : ''}`);
  if (recent.length) lines.push('Recent events:', ...recent);
  return `${lines.join('\n')}\n`;
}
