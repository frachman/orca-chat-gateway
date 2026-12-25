import { chmodSync, closeSync, constants, fchmodSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { ORCA_FAILURE_CLASSES } from './orca/orchestrator.js';

// Local, metadata-only diagnostic log (JSON lines) under DATA_DIR/logs. It exists so the
// owner can paste a short summary when a link/connection problem happens. Nothing is
// ever sent anywhere. The writer accepts ONLY the fixed fields below, and each value
// must match a strict pattern; anything else is dropped. Message content, numbers/JIDs,
// QR/pairing codes, credentials and raw error text have no field and cannot be written.

export const DIAG_DIR_NAME = 'logs';
export const DIAG_FILE = 'diag.jsonl';
export const DIAG_MAX_BYTES = 256 * 1024;
export const DIAG_MAX_FILES = 5; // rotated files kept besides the active one
export const DIAG_ROTATE_AGE_MS = 24 * 60 * 60 * 1000;
export const DIAG_RETAIN_MS = 14 * 24 * 60 * 60 * 1000;

export interface DiagEvent {
  stage: string; // e.g. link_started, link_outcome, connection_open, connection_close, reconnect_scheduled, halted, send_rate_limited
  mode?: string; // qr | code
  code?: number; // WhatsApp disconnect status code
  restarts?: number; // pairing restarts (515)
  reconnects?: number; // reconnects scheduled so far in this process
  waVersion?: string; // WhatsApp Web version, e.g. 2.3000.1059834868 or bundled-default
  waVersionSource?: string;
  rateLimit?: string; // ok | limited
  outcome?: string; // linked | timeout | error | cancelled | refused ...
  phase?: string; // reconnect_scheduled: quick | slow
  haltReason?: string; // fatal_401, not_linked, reconnect_limit ...
  orcaError?: string; // safe Orca CLI failure class (ORCA_FAILURE_CLASSES), never CLI output
  groupReply?: string; // F5 outcome (GROUP_REPLY_OUTCOMES), never a JID or text
  command?: string; // F5 command: summary | action_items | help
  errorClass?: string; // closed set (ERROR_CLASSES), never the error message
  errorFrame?: string; // sanitized top stack frame: "<function> <basename>:<line>" (safeTopFrame)
}

export type StoredDiagEvent = DiagEvent & { at: string };

// Every string field is a closed set (or a fixed shape): a JID, number, code or free text
// cannot match any of them, so it cannot be logged.
const STAGES = ['link_started', 'link_outcome', 'qr_shown', 'code_issued', 'pairing_restart', 'pairing_close', 'connection_open', 'connection_close', 'reconnect_scheduled', 'send_rate_limited', 'halted', 'orca_send_failed', 'orca_check_failed', 'group_reply'];
const oneOf = (values: string[]): RegExp => new RegExp(`^(?:${values.join('|')})$`);
const VERSION = /^(?:\d{1,10}\.\d{1,10}\.\d{1,12}|bundled-default)$/;
export const GROUP_REPLY_OUTCOMES = ['asked', 'sent', 'help', 'help_limited', 'empty_window', 'capped', 'ignored', 'failed'];
export const LINK_OUTCOMES = ['linked', 'timeout', 'error', 'cancelled', 'refused_by_guard', 'unknown'];
// Error classes the gateway can name; anything else is recorded as `other`.
export const ERROR_CLASSES = ['Error', 'TypeError', 'RangeError', 'ReferenceError', 'SyntaxError', 'NotSentError', 'RateLimitedError', 'Boom', 'AbortError', 'other', 'non_error'];
// "<function> <basename>:<line>": an identifier-like function name (dots, <>, $
// allowed: `Object.<anonymous>`), a file basename with a code extension, a line
// number. No spaces beyond the separator, no '@', '/', ':' in the name, no
// digit run longer than 6 anywhere (so no phone number or JID user part fits).
const FRAME = /^(?!.*\d{7})[A-Za-z_$][\w$.<>]{0,79} [\w.-]{1,79}\.(?:js|mjs|cjs|ts):\d{1,6}$/;
const STRING_FIELDS: Record<string, RegExp> = {
  stage: oneOf(STAGES), mode: oneOf(['qr', 'code']), waVersionSource: oneOf(['override', 'latest', 'bundled']), rateLimit: oneOf(['ok', 'limited']), phase: oneOf(['quick', 'slow']),
  outcome: oneOf(LINK_OUTCOMES), haltReason: /^(?:not_linked|reconnect_limit|fatal_\d{3})$/, waVersion: VERSION,
  orcaError: oneOf([...ORCA_FAILURE_CLASSES]),
  groupReply: oneOf(GROUP_REPLY_OUTCOMES), command: oneOf(['summary', 'action_items', 'help']),
  errorClass: oneOf(ERROR_CLASSES), errorFrame: FRAME,
};
const NUMBER_FIELDS = new Set(['code', 'restarts', 'reconnects']);

// Pure: returns a sanitized copy containing only allowed fields with valid values.
// An invalid `stage` makes the whole event unwritable (returns null).
export function sanitizeDiagEvent(input: unknown): DiagEvent | null {
  if (!input || typeof input !== 'object') return null;
  const src = input as Record<string, unknown>;
  const out: Record<string, string | number> = {};
  for (const [key, pattern] of Object.entries(STRING_FIELDS)) {
    const v = src[key];
    if (typeof v === 'string' && pattern.test(v)) out[key] = v;
  }
  for (const key of NUMBER_FIELDS) {
    const v = src[key];
    if (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 1_000_000) out[key] = v;
  }
  if (typeof out.stage !== 'string') return null;
  return out as unknown as DiagEvent;
}

// The log directory is always DATA_DIR/logs. Throws if it would resolve anywhere else.
export function diagDirFor(dataDir: string): string {
  const root = resolve(dataDir);
  const dir = resolve(root, DIAG_DIR_NAME);
  const rel = relative(root, dir);
  if (rel !== DIAG_DIR_NAME || isAbsolute(rel)) throw new Error('diagnostic log directory must be inside DATA_DIR');
  return dir;
}

// Refuse symlinks: a link at DATA_DIR/logs or at a log file must never redirect writes or chmods.
function isRegularOrMissing(path: string, kind: 'file' | 'dir'): boolean {
  try {
    const info = lstatSync(path);
    return kind === 'dir' ? info.isDirectory() : info.isFile();
  } catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT'; }
}

export interface DiagLogOptions {
  maxBytes?: number;
  maxFiles?: number;
  rotateAgeMs?: number;
  retainMs?: number;
  now?: () => number;
}

export interface DiagSink { record(event: DiagEvent): void }

export class DiagLog implements DiagSink {
  readonly dir: string;
  private readonly maxBytes: number;
  private readonly maxFiles: number;
  private readonly rotateAgeMs: number;
  private readonly retainMs: number;
  private readonly now: () => number;

  constructor(dataDir: string, options: DiagLogOptions = {}) {
    this.dir = diagDirFor(dataDir);
    this.maxBytes = options.maxBytes ?? DIAG_MAX_BYTES;
    this.maxFiles = options.maxFiles ?? DIAG_MAX_FILES;
    this.rotateAgeMs = options.rotateAgeMs ?? DIAG_ROTATE_AGE_MS;
    this.retainMs = options.retainMs ?? DIAG_RETAIN_MS;
    this.now = options.now ?? Date.now;
  }

  get activePath(): string { return `${this.dir}/${DIAG_FILE}`; }

  // Best effort: a diagnostic log must never break the gateway.
  record(event: DiagEvent): void {
    try {
      const clean = sanitizeDiagEvent(event);
      if (!clean) return;
      const line = `${JSON.stringify({ at: new Date(this.now()).toISOString(), ...clean })}\n`;
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      if (!isRegularOrMissing(this.dir, 'dir')) return;
      chmodSync(this.dir, 0o700);
      if (!isRegularOrMissing(this.activePath, 'file')) return;
      this.rotateIfNeeded(Buffer.byteLength(line));
      const fd = openSync(this.activePath, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
      try { fchmodSync(fd, 0o600); writeSync(fd, line); } finally { closeSync(fd); }
    } catch { /* ignore */ }
  }

  private rotateIfNeeded(incoming: number): void {
    let info;
    try { info = lstatSync(this.activePath); } catch { this.prune(); return; }
    const tooBig = info.size + incoming > this.maxBytes;
    const tooOld = this.now() - info.mtimeMs > this.rotateAgeMs;
    if (info.size > 0 && (tooBig || tooOld)) {
      renameSync(this.activePath, this.freshRotatedName());
    }
    this.prune();
  }

  private rotateSeq = 0;
  private freshRotatedName(): string {
    for (;;) {
      const name = `${this.dir}/diag.${this.now()}-${process.pid}${this.rotateSeq++ ? `-${this.rotateSeq}` : ''}.jsonl`;
      if (pathMissing(name)) return name;
    }
  }

  private rotatedFiles(): { name: string; mtime: number }[] {
    const out: { name: string; mtime: number }[] = [];
    for (const name of readdirSync(this.dir)) {
      if (!/^diag\.\d+-\d+(?:-\d+)?\.jsonl$/.test(name)) continue;
      try {
        const info = lstatSync(`${this.dir}/${name}`);
        if (info.isFile()) out.push({ name, mtime: info.mtimeMs }); // vanished files and symlinks are skipped
      } catch { /* file vanished */ }
    }
    return out.sort((a, b) => b.mtime - a.mtime || b.name.localeCompare(a.name));
  }

  private prune(): void {
    const files = this.rotatedFiles();
    files.forEach((f, i) => {
      if (i >= this.maxFiles || this.now() - f.mtime > this.retainMs) { try { unlinkSync(`${this.dir}/${f.name}`); } catch { /* ignore */ } }
    });
  }

  // Newest events last, across the active file and the most recent rotated file. Lines
  // that do not re-validate are ignored, so a tampered file cannot inject other fields.
  read(limit = 200): StoredDiagEvent[] {
    const names: string[] = [];
    try {
      const rotated = this.rotatedFiles();
      if (rotated[0]) names.push(rotated[0].name);
      names.push(DIAG_FILE);
    } catch { return []; }
    const events: StoredDiagEvent[] = [];
    for (const name of names) {
      let text: string;
      try { text = readNoFollow(`${this.dir}/${name}`); } catch { continue; }
      for (const line of text.split('\n')) {
        if (!line) continue;
        try {
          const raw = JSON.parse(line) as Record<string, unknown>;
          const clean = sanitizeDiagEvent(raw);
          if (clean && typeof raw.at === 'string' && !Number.isNaN(Date.parse(raw.at))) events.push({ at: new Date(raw.at).toISOString(), ...clean });
        } catch { /* skip */ }
      }
    }
    return events.slice(-limit);
  }
}

function pathMissing(path: string): boolean {
  try { lstatSync(path); return false; } catch { return true; }
}

function readNoFollow(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { return readFileSync(fd, 'utf8'); } finally { closeSync(fd); }
}

export function safeErrorClass(error: unknown): string {
  if (!(error instanceof Error)) return 'non_error';
  const name = error.constructor?.name;
  return typeof name === 'string' && ERROR_CLASSES.includes(name) && name !== 'other' && name !== 'non_error' ? name : 'other';
}

// Top V8 stack frame reduced to "<function> <basename>:<line>". The header
// lines (`Name: message`, possibly multi-line) are skipped by counting the
// message's own lines, so message text never reaches the frame parser; the
// result is then re-validated against the diag allow-list pattern. Returns
// undefined when no frame can be safely extracted.
export function safeTopFrame(error: unknown): string | undefined {
  if (!(error instanceof Error) || typeof error.stack !== 'string') return undefined;
  const message = typeof error.message === 'string' ? error.message : '';
  const header = message ? `${error.name}: ${message}` : error.name;
  if (!error.stack.startsWith(header)) return undefined;
  // First frame that reduces to a valid shape (node: internals without a
  // file extension are skipped), looking at most 10 frames deep.
  const lines = error.stack.slice(header.length).split('\n').filter((l) => /^\s+at /.test(l)).slice(0, 10);
  for (const line of lines) {
    const at = line.trim().slice(3);
    const withFn = /^(?:async )?(?:new )?([^\s()]+)(?: \[as [^\]]+\])? \((.+)\)$/.exec(at);
    const fn = withFn ? withFn[1]! : 'anonymous';
    const loc = /([^/\\]+?):(\d+)(?::\d+)?$/.exec(withFn ? withFn[2]! : at);
    if (!loc) continue;
    const frame = `${fn} ${loc[1]!}:${loc[2]!}`;
    if (FRAME.test(frame)) return frame;
  }
  return undefined;
}

// Used where no data dir is available (tests, mock adapter).
export const NULL_DIAG: DiagSink = { record: () => {} };
