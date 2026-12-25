import { spawn } from 'node:child_process';
import { existsSync, unlinkSync } from 'node:fs';
import type { GatewayConfig } from './config.js';
import { readGatewayStatus, type GatewayStatus } from './gatewayStatus.js';
import { readLocalFile, writeLocalFile } from './localFile.js';
import { readSessionState } from './whatsapp/baileysClient.js';
import { acquireSessionLock, inspectSessionLock, SessionLockedError, type SessionLockState } from './whatsapp/sessionLock.js';
import { mkdir } from 'node:fs/promises';

// One check per call, run by an external scheduler. It never opens a WhatsApp
// connection. It reads local files, reports changes, and (only when
// WATCHDOG_AUTO_START=on) opens an Orca terminal that runs `pnpm start`.

export const WATCHDOG_DIR = 'watchdog';
export const PAUSE_FILE = 'gateway.paused';
export const DISCONNECTED_ALERT_MS = 15 * 60_000;
export const STATUS_STALE_MS = 5 * 60_000;
export const REMINDER_MS = 6 * 60 * 60_000;
export const MAX_AUTO_STARTS = 3;
export const AUTO_START_WINDOW_MS = 6 * 60 * 60_000;
// Time for a started gateway to build and connect before another start is considered.
export const AUTO_START_GAP_MS = 10 * 60_000;
export const START_COMMAND = 'corepack pnpm start';

export const EXIT_WATCH_MESSAGE = 0;
export const EXIT_WATCH_QUIET = 10;

const CONDITIONS = ['ok', 'paused', 'not_linked', 'halted', 'stopped_by_hand', 'not_running', 'start_limit', 'lock_unreadable', 'status_stale', 'disconnected'] as const;
export type Condition = (typeof CONDITIONS)[number];

export interface WatchdogState { condition: Condition; alertedAt: string; starts: string[] }
export const INITIAL_STATE: WatchdogState = { condition: 'ok', alertedAt: new Date(0).toISOString(), starts: [] };

export interface WatchdogInput {
  now: Date;
  status: GatewayStatus | null;
  lock: SessionLockState;
  paused: boolean;
  paired: boolean;
  autoStart: boolean;
  state: WatchdogState;
}

export interface WatchdogDecision {
  /** null = nothing to conclude yet; the stored condition is kept. */
  condition: Condition | null;
  start: boolean;
}

export function startsInWindow(starts: string[], now: Date): string[] {
  return starts.filter((s) => now.getTime() - Date.parse(s) < AUTO_START_WINDOW_MS);
}

// Pure. A start needs positive evidence: nobody holds the session, the session is
// paired, and the last run ended by neither a halt nor a person.
export function decide(input: WatchdogInput): WatchdogDecision {
  const { now, status, lock } = input;
  const age = (iso: string): number => now.getTime() - Date.parse(iso);
  const only = (condition: Condition | null): WatchdogDecision => ({ condition, start: false });
  const running = lock.state === 'held' && lock.command === 'run';

  if (running) {
    if (!status || status.pid !== lock.pid || age(status.at) > STATUS_STALE_MS) return only(input.paused ? 'paused' : 'status_stale');
    if (status.state === 'connected') return only('ok');
    if (input.paused) return only('paused');
    return only(age(status.since) >= DISCONNECTED_ALERT_MS ? 'disconnected' : null);
  }
  if (input.paused) return only('paused');
  if (lock.state === 'unreadable') return only('lock_unreadable');
  if (!input.paired) return only('not_linked');
  if (status?.state === 'halted') return only('halted');
  if (status?.state === 'stopped' && status.stopCause === 'interrupt') return only('stopped_by_hand');
  // Without a status file nothing shows how the last run ended, so never start.
  // The same while `link`, `groups` or `send-brief` holds the session.
  if (!input.autoStart || !status || lock.state === 'held') return only('not_running');
  const recent = startsInWindow(input.state.starts, now);
  const last = recent.at(-1);
  if (last && age(last) >= 0 && age(last) < AUTO_START_GAP_MS) return only(null);
  if (recent.length >= MAX_AUTO_STARTS) return only('start_limit');
  return { condition: 'not_running', start: true };
}

function minutes(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000));
  return m < 120 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

// Fixed sentences plus times, counts and the halt reason. Safe to forward.
export function describe(condition: Condition, input: WatchdogInput): string {
  const { status, now } = input;
  const since = status ? ` Since ${status.since} (${minutes(now.getTime() - Date.parse(status.since))}).` : '';
  switch (condition) {
    case 'ok': return `The gateway is running and connected.${since}`;
    case 'paused': return 'The watchdog is paused and the gateway is not connected. Run `watch --resume` when maintenance is done.';
    case 'not_linked': return 'The WhatsApp session is not linked. It will not be started; run `link` by hand.';
    case 'halted': return `The gateway halted (${status?.haltReason ?? 'unknown'}) and will not be started again automatically.${since} ${haltAdvice(status?.haltReason)}`;
    case 'stopped_by_hand': return `The gateway was stopped with Ctrl-C and is not running.${since} It will not be started automatically.`;
    case 'not_running': return `The gateway is not running.${status ? ` Last sign of life ${status.at}.` : ' There is no status file, so it will not be started automatically.'}`;
    case 'start_limit': return `The gateway is not running, and ${MAX_AUTO_STARTS} automatic starts in ${minutes(AUTO_START_WINDOW_MS)} did not keep it up. Check the gateway terminal.`;
    case 'lock_unreadable': return 'The session lock is unreadable, so it is unclear whether a gateway is running. Nothing was started.';
    case 'status_stale': return `The gateway process exists but has not updated its status${status ? ` since ${status.at}` : ''}. It may be hung; nothing was started.`;
    case 'disconnected': return `The gateway is running but not connected to WhatsApp.${since} It keeps retrying by itself.`;
  }
}

function haltAdvice(reason: string | undefined): string {
  if (reason === 'reconnect_limit') return 'Check the network and `diagnose`, then start it by hand.';
  if (reason === 'fatal_401' || reason === 'not_linked') return 'The device was logged out: check the phone, then link again.';
  if (reason === 'fatal_440') return 'Another connection took the session: make sure only one gateway uses it.';
  return 'Check the phone for a warning before doing anything else.';
}

export function parseWatchdogState(raw: string | undefined, now: Date): WatchdogState {
  if (raw === undefined) return INITIAL_STATE;
  try {
    const p = JSON.parse(raw) as WatchdogState;
    const isTime = (v: unknown): boolean => typeof v === 'string' && !Number.isNaN(Date.parse(v));
    if (CONDITIONS.includes(p.condition) && isTime(p.alertedAt) && Array.isArray(p.starts) && p.starts.every(isTime)) {
      return { condition: p.condition, alertedAt: p.alertedAt, starts: p.starts };
    }
  } catch { /* handled below */ }
  // Unknown history: assume the start budget is used up rather than risk a loop.
  return { ...INITIAL_STATE, starts: Array.from({ length: MAX_AUTO_STARTS }, () => now.toISOString()) };
}

export interface WatchdogDeps {
  now?: () => Date;
  start?: (config: GatewayConfig) => Promise<boolean>;
  inspectLock?: () => Promise<SessionLockState>;
}

// Opens a visible Orca terminal: the gateway needs a terminal's Orca mailbox, so it
// cannot be a child of the watchdog. No shell here; every argument is separate.
export function startInOrcaTerminal(config: GatewayConfig): Promise<boolean> {
  const args = ['terminal', 'create', '--worktree', config.watchdogWorktree || `path:${process.cwd()}`, '--title', 'WhatsApp gateway', '--command', START_COMMAND, '--json'];
  return new Promise((resolve) => {
    let out = '';
    const child = spawn(config.orcaCliPath, args, { stdio: ['ignore', 'pipe', 'ignore'], timeout: config.orcaTimeoutMs });
    child.stdout.on('data', (chunk: Buffer) => { if (out.length < 100_000) out += chunk.toString(); });
    child.on('error', () => resolve(false));
    child.on('close', (code) => {
      try { resolve(code === 0 && (JSON.parse(out) as { ok?: unknown }).ok === true); } catch { resolve(false); }
    });
  });
}

const messagePath = (config: GatewayConfig): string => `${config.dataDir}/${WATCHDOG_DIR}/message.txt`;
const statePath = (config: GatewayConfig): string => `${config.dataDir}/${WATCHDOG_DIR}/state.json`;

// `--message` may be read later, so the text carries the time it was written.
function saveMessage(config: GatewayConfig, now: Date, text: string): void {
  writeLocalFile(messagePath(config), `${text}\nChecked ${now.toISOString()}.\n`);
}

async function collect(config: GatewayConfig, now: Date, deps: WatchdogDeps): Promise<WatchdogInput> {
  // The lock first: a gateway that starts in between then looks newer, not missing.
  const lock = await (deps.inspectLock ?? (() => inspectSessionLock(config.authDir)))();
  return {
    now, lock,
    status: readGatewayStatus(config.dataDir),
    paused: existsSync(`${config.dataDir}/${PAUSE_FILE}`),
    paired: (await readSessionState(config.authDir)) === 'paired',
    autoStart: config.watchdogAutoStart === true,
    state: parseWatchdogState(readLocalFile(statePath(config)), now),
  };
}

// Returns the message to deliver, or null when there is nothing new.
export async function runWatchdogOnce(config: GatewayConfig, deps: WatchdogDeps = {}): Promise<string | null> {
  const dir = `${config.dataDir}/${WATCHDOG_DIR}`;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  // Overlapping checks must not both start a gateway.
  const lock = await acquireSessionLock(dir, 'watch');
  try {
    const now = (deps.now ?? (() => new Date()))();
    const input = await collect(config, now, deps);
    const previous = input.state;
    const { condition, start } = decide(input);
    const starts = startsInWindow(previous.starts, now);
    if (condition === null) return null;

    let text: string | null = null;
    if (start) {
      starts.push(now.toISOString());
      // Counted before the attempt: a crash here can never lead to a start loop.
      writeLocalFile(statePath(config), `${JSON.stringify({ ...previous, starts })}\n`);
      const started = await (deps.start ?? startInOrcaTerminal)(config);
      text = `${describe(condition, input)} ${started ? 'A new Orca terminal was opened to start it' : 'Opening an Orca terminal to start it FAILED'} (automatic start ${starts.length} of ${MAX_AUTO_STARTS} in ${minutes(AUTO_START_WINDOW_MS)}).`;
    } else if (condition !== previous.condition) {
      text = condition === 'ok' ? `Recovered. ${describe(condition, input)}` : describe(condition, input);
    } else if (condition !== 'ok' && now.getTime() - Date.parse(previous.alertedAt) >= REMINDER_MS) {
      text = `Reminder. ${describe(condition, input)}`;
    }
    // Message first: if the state write fails, the next check reports again.
    if (text !== null) saveMessage(config, now, text);
    writeLocalFile(statePath(config), `${JSON.stringify({ condition, alertedAt: text === null ? previous.alertedAt : now.toISOString(), starts })}\n`);
    return text;
  } finally { await lock.release(); }
}

export async function runWatch(config: GatewayConfig, argv: string[], deps: WatchdogDeps = {}): Promise<number> {
  const flag = argv[0];
  const pausePath = `${config.dataDir}/${PAUSE_FILE}`;
  if (argv.length > 1 || (flag !== undefined && !['--message', '--pause', '--resume'].includes(flag))) {
    process.stderr.write('Usage: watch [--message|--pause|--resume]\n');
    return 2;
  }
  if (flag === '--pause') {
    writeLocalFile(pausePath, `${new Date().toISOString()}\n`);
    process.stdout.write('Watchdog paused: it will not start the gateway. A running gateway is not stopped.\n');
    return 0;
  }
  if (flag === '--resume') {
    if (existsSync(pausePath)) unlinkSync(pausePath);
    process.stdout.write('Watchdog resumed.\n');
    return 0;
  }
  if (flag === '--message') {
    process.stdout.write(readLocalFile(messagePath(config)) ?? 'The watchdog has not reported anything yet.\n');
    return 0;
  }
  if (config.adapter !== 'baileys') { process.stderr.write('watch requires WHATSAPP_ADAPTER=baileys\n'); return 2; }
  try {
    const text = await runWatchdogOnce(config, deps);
    if (text === null) return EXIT_WATCH_QUIET;
    process.stdout.write(`${text}\n`);
    return EXIT_WATCH_MESSAGE;
  } catch (error) {
    // Another check is running right now; it will report.
    if (error instanceof SessionLockedError && error.heldByLiveProcess) return EXIT_WATCH_QUIET;
    process.stderr.write(`watch failed: ${error instanceof Error ? error.message : 'unknown error'}\n`);
    // Never let `--message` answer a failed check with an older report.
    try { saveMessage(config, new Date(), 'The watchdog check itself failed, so the state of the gateway is unknown. Run `watch` by hand to see the error.'); } catch { /* the exit code still says so */ }
    return 1;
  }
}
