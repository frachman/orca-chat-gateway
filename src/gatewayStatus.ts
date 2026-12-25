import { readLocalFile, writeLocalFile } from './localFile.js';
import { log } from './logger.js';

// Local status of `run`, read by the watchdog. Closed set of fields: never a
// phone number, JID, group name, message or path.
export const STATUS_FILE = 'gateway-status.json';
export const STATUS_INTERVAL_MS = 60_000;

const STATES = ['connected', 'disconnected', 'halted', 'stopped'] as const;
const STOP_CAUSES = ['interrupt', 'terminate', 'error'] as const;
const HALT_REASON = /^(?:not_linked|reconnect_limit|fatal_\d{3})$/;
export type GatewayState = (typeof STATES)[number];
// interrupt = Ctrl-C (a person stopped it); terminate = SIGTERM (often a shutdown).
export type StopCause = (typeof STOP_CAUSES)[number];

export interface GatewayStatus {
  at: string;
  pid: number;
  startedAt: string;
  state: GatewayState;
  /** When the current state began. */
  since: string;
  haltReason?: string;
  stopCause?: StopCause;
}

export function parseGatewayStatus(raw: string | undefined): GatewayStatus | null {
  if (raw === undefined) return null;
  try {
    const p = JSON.parse(raw) as Record<string, unknown>;
    const isTime = (v: unknown): v is string => typeof v === 'string' && !Number.isNaN(Date.parse(v));
    if (!isTime(p.at) || !isTime(p.startedAt) || !isTime(p.since)) return null;
    if (typeof p.pid !== 'number' || !STATES.includes(p.state as GatewayState)) return null;
    return {
      at: p.at, pid: p.pid, startedAt: p.startedAt, state: p.state as GatewayState, since: p.since,
      ...(typeof p.haltReason === 'string' && HALT_REASON.test(p.haltReason) ? { haltReason: p.haltReason } : {}),
      ...(STOP_CAUSES.includes(p.stopCause as StopCause) ? { stopCause: p.stopCause as StopCause } : {}),
    };
  } catch { return null; }
}

export function readGatewayStatus(dataDir: string): GatewayStatus | null {
  return parseGatewayStatus(readLocalFile(`${dataDir}/${STATUS_FILE}`));
}

export class GatewayStatusFile {
  private readonly path: string;
  private readonly now: () => Date;
  private status: GatewayStatus;

  constructor(dataDir: string, now: () => Date = () => new Date()) {
    this.path = `${dataDir}/${STATUS_FILE}`;
    this.now = now;
    const at = now().toISOString();
    this.status = { at, pid: process.pid, startedAt: at, state: 'disconnected', since: at };
    this.write();
  }

  onAdapterStatus(status: string, haltReason?: string | null): void {
    if (status === 'open') this.set('connected');
    else if (status === 'halted') this.set('halted', haltReason ? { haltReason } : {});
    else this.set('disconnected');
  }

  stopped(stopCause: StopCause): void { this.set('stopped', { stopCause }); }

  /** Refreshes `at`, so a reader can tell a live process from a hung one. */
  heartbeat(): void { this.write(); }

  private set(state: GatewayState, extra: Pick<GatewayStatus, 'haltReason' | 'stopCause'> = {}): void {
    // Final states: the shutdown that follows must not overwrite why it happened.
    if (this.status.state === 'halted' || this.status.state === 'stopped') return;
    if (state !== this.status.state) this.status = { ...this.status, state, since: this.now().toISOString(), ...extra };
    this.write();
  }

  // Best effort: a full disk must not stop the gateway. The watchdog reports a stale file.
  private write(): void {
    this.status.at = this.now().toISOString();
    try { writeLocalFile(this.path, `${JSON.stringify(this.status)}\n`); } catch { log('status_write_failed'); }
  }
}
