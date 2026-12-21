import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';

// Safe failure classes. Only these names are ever logged, persisted, or shown
// to the owner; raw CLI stdout/stderr may echo the subject/body back and is
// never kept.
export type OrcaFailureClass =
  | 'no_bound_run'
  | 'terminal_handle_missing'
  | 'consumer_fenced'
  | 'bot_not_found'
  | 'bot_busy'
  | 'refused'
  | 'runtime_unavailable'
  | 'timeout'
  | 'parse_error'
  | 'cli_unavailable'
  | 'unknown';
/** @deprecated alias kept for callers that still name the old type. */
export type OrcaErrorKind = OrcaFailureClass;

export const ORCA_FAILURE_CLASSES: readonly OrcaFailureClass[] = [
  'no_bound_run', 'terminal_handle_missing', 'consumer_fenced', 'bot_not_found', 'bot_busy', 'refused',
  'runtime_unavailable', 'timeout', 'parse_error', 'cli_unavailable', 'unknown',
];

// Orca 1.4.310 `check --peek` returns at most the OLDEST 100 unread rows; a
// consuming check takes at most the oldest 50 as one Delivery.
export const PEEK_ROW_LIMIT = 100;

export class OrcaError extends Error {
  readonly kind: OrcaFailureClass;
  constructor(kind: OrcaFailureClass, message: string) { super(message); this.kind = kind; this.name = 'OrcaError'; }
}

// Normalized view of one mailbox row. Built from the raw `--full --json`
// record (id, type, from_handle, subject, body, thread_id, payload as a JSON
// string); the concise `--json` view (from, payload object) is accepted too.
export interface Receipt { messageId?: string; thread_id?: string; payload?: { requestId?: string; botAnswer?: true }; type?: string; body?: string; subject?: string; from?: string }

// A bot reply to `orchestration send --type question` (Orca 1.4.310
// `orchestration reply`) is a type=status row with thread_id = <question id>
// and a server-built payload {requestId: <question id>, botAnswer: ...}.
// Correlation requires payload.requestId plus the server's botAnswer key (as
// Orca's own isBotAnswerTo does; thread_id, when present, must agree) and a
// status type, so plain mail that merely names our thread (server notices, a
// stray --thread-id) is never delivered as an answer. This is hardening, not
// authentication: any same-user local agent could forge such a payload with
// `send --payload`, but the text can only ever reach the owner's own chat. The sender is
// not checked: a bot answers from its session/terminal handle, not
// `bot:<name>`, and the gateway has no CLI-free way to map one to the other.
export function correlate(receipts: Receipt[], requestId: string): Receipt[] {
  return receipts.filter((r) => r.payload?.requestId === requestId && r.payload.botAnswer === true
    && (r.thread_id === undefined || r.thread_id === requestId)
    && (r.type === undefined || r.type === 'status'));
}

// Maps an Orca CLI/runtime error code (the `error.code` of a `--json`
// failure, never its message) to a safe class.
export function classifyOrcaCode(code: string | undefined | null): OrcaFailureClass {
  if (!code) return 'unknown';
  const c = code.toLowerCase();
  if (c === 'consumer_fenced') return 'consumer_fenced';
  if (c === 'no_bound_run' || c === 'run_not_found' || c === 'run_required' || c === 'run_home_unreachable' || c === 'unbound_run') return 'no_bound_run';
  if (c === 'no_active_sender_terminal' || c === 'terminal_not_found' || c === 'terminal_handle_missing' || c === 'dispatch_inactive' || c === 'terminal_not_ready') return 'terminal_handle_missing';
  if (c === 'bot_not_found' || c === 'recipient_unreachable' || c === 'not_a_bot_session') return 'bot_not_found';
  if (c.includes('busy')) return 'bot_busy';
  if (c.includes('refused')) return 'refused';
  if (c.includes('timeout') || c.includes('timed_out')) return 'timeout';
  if (c === 'runtime_unavailable' || c === 'remote_runtime_unavailable' || c === 'runtime_manually_disconnected' || c === 'incompatible_runtime' || c === 'unsupported_runtime') return 'runtime_unavailable';
  if (c === 'invalid_runtime_response') return 'parse_error';
  return 'unknown';
}

export function failureClassOf(error: unknown): OrcaFailureClass {
  const kind = (error as { kind?: unknown } | null)?.kind;
  return typeof kind === 'string' && (ORCA_FAILURE_CLASSES as readonly string[]).includes(kind) ? kind as OrcaFailureClass : 'unknown';
}

export interface RunResult { code: number | null; stdout: string; stderr: string; timedOut?: boolean; spawnError?: boolean }
export type OrcaRunner = (argv: string[]) => Promise<RunResult>;

export interface OrchestratorOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  // Injected in tests so no real CLI (and no real mailbox) is ever touched.
  runner?: OrcaRunner;
}

function spawnRunner(cliPath: string, timeoutMs: number, options: OrchestratorOptions): OrcaRunner {
  return (argv) => new Promise((resolve) => {
    const spawnOptions: { env: NodeJS.ProcessEnv; stdio: ['ignore', 'pipe', 'pipe']; cwd?: string } = { env: options.env ?? process.env, stdio: ['ignore', 'pipe', 'pipe'] };
    if (options.cwd) spawnOptions.cwd = options.cwd;
    let settled = false;
    const done = (r: RunResult): void => { if (!settled) { settled = true; clearTimeout(timer); resolve(r); } };
    const child = spawn(cliPath, argv, spawnOptions);
    let out = ''; let err = '';
    const timer = setTimeout(() => { child.kill('SIGTERM'); done({ code: null, stdout: '', stderr: '', timedOut: true }); }, timeoutMs);
    child.stdout.on('data', (c: Buffer) => { out += c.toString(); });
    child.stderr.on('data', (c: Buffer) => { err += c.toString(); });
    child.on('error', () => { done({ code: null, stdout: '', stderr: '', spawnError: true }); });
    child.on('close', (code) => { done({ code, stdout: out, stderr: err }); });
  });
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function str(value: unknown): string | undefined { return typeof value === 'string' ? value : undefined; }

// `--json` writes exactly one JSON document to stdout (pretty-printed with
// --full). Anything else (e.g. the text "No messages." that `--format json`
// produced) is a parse_error.
export function parseCliJson(stdout: string): Record<string, unknown> | null {
  const trimmed = stdout.trim();
  if (!trimmed.startsWith('{')) return null;
  try { return asRecord(JSON.parse(trimmed)); } catch { return null; }
}

// Pulls only the `error: <code>:` token from text stderr; the message is dropped.
function stderrCode(stderr: string): string | undefined {
  return /^error: ([a-z][a-z0-9_]{1,63}):/m.exec(stderr)?.[1];
}

export function toReceipt(row: unknown): Receipt | null {
  const r = asRecord(row);
  if (!r) return null;
  const receipt: Receipt = {};
  const id = str(r.id) ?? str(r.messageId);
  if (id) receipt.messageId = id;
  const thread = str(r.thread_id) ?? str(r.threadId);
  if (thread) receipt.thread_id = thread;
  const type = str(r.type);
  if (type) receipt.type = type;
  const body = str(r.body);
  if (body !== undefined) receipt.body = body;
  const subject = str(r.subject);
  if (subject !== undefined) receipt.subject = subject;
  const from = str(r.from_handle) ?? str(r.from);
  if (from) receipt.from = from;
  let payload: unknown = r.payload;
  if (typeof payload === 'string') { try { payload = JSON.parse(payload); } catch { payload = null; } }
  const payloadRecord = asRecord(payload);
  const requestId = str(payloadRecord?.requestId);
  if (requestId) receipt.payload = payloadRecord && 'botAnswer' in payloadRecord ? { requestId, botAnswer: true } : { requestId };
  return receipt;
}

function receiptsOf(doc: Record<string, unknown>): Receipt[] {
  const messages = asRecord(doc.result)?.messages;
  if (!Array.isArray(messages)) throw new OrcaError('parse_error', 'Orca check result has no messages array');
  return messages.map(toReceipt).filter((r): r is Receipt => r !== null);
}

export function parseCheckOutput(stdout: string): Receipt[] {
  const doc = parseCliJson(stdout);
  if (!doc || doc.ok !== true) throw new OrcaError('parse_error', 'Orca check returned no JSON result');
  return receiptsOf(doc);
}

export class OrcaOrchestrator {
  private readonly runner: OrcaRunner;
  constructor(cliPath = 'orca', timeoutMs = 30000, options: OrchestratorOptions = {}) {
    this.runner = options.runner ?? spawnRunner(cliPath, timeoutMs, options);
  }

  private async call(args: string[], retryRequest?: string): Promise<Record<string, unknown>> {
    const argv = retryRequest ? [...args, '--retry-request', retryRequest] : args;
    const res = await this.runner(argv);
    if (res.spawnError) throw new OrcaError('cli_unavailable', 'Unable to start Orca CLI');
    if (res.timedOut) throw new OrcaError('timeout', 'Orca CLI timed out');
    const doc = parseCliJson(res.stdout);
    if (doc?.ok === false) {
      const kind = classifyOrcaCode(str(asRecord(doc.error)?.code));
      throw new OrcaError(kind, `Orca CLI failed (${kind})`);
    }
    if (res.code !== 0) {
      const kind = classifyOrcaCode(stderrCode(res.stderr));
      throw new OrcaError(kind, `Orca CLI failed (${kind})`);
    }
    if (!doc || doc.ok !== true) throw new OrcaError('parse_error', 'Orca CLI returned non-JSON output');
    return doc;
  }

  async sendQuestion(bot: string, subject: string, body: string, retryRequest?: string): Promise<string> {
    // Payload is passed only as CLI arguments; stdout/stderr never reach logs.
    const doc = await this.call(['orchestration', 'send', '--to', `bot:${bot}`, '--type', 'question', '--subject', subject, '--body', body, '--json'], retryRequest);
    const id = str(asRecord(doc.result)?.messageId);
    if (!id) throw new OrcaError('parse_error', 'Orca send returned no messageId');
    return id;
  }

  // Non-consuming read of every unread row (`--peek`). `--full` is required:
  // the concise view drops thread_id, which is what correlates a reply.
  async peek(): Promise<Receipt[]> {
    return receiptsOf(await this.call(['orchestration', 'check', '--peek', '--full', '--json']));
  }

  // Consuming check: marks the oldest unread FIFO batch handled and returns it.
  // Orca has no per-message ack, so this is only called after a peek already
  // returned (and the loop delivered) the correlated reply.
  // Current runtimes mark the batch handled themselves (deliveryAcknowledged:
  // true). An older runtime returns a deliveryId without that flag and needs
  // an explicit `--ack <deliveryId>`; acking a handled delivery is a no-op.
  async consume(): Promise<Receipt[]> {
    const doc = await this.call(['orchestration', 'check', '--full', '--json']);
    const receipts = receiptsOf(doc);
    const result = asRecord(doc.result);
    const deliveryId = str(result?.deliveryId);
    if (deliveryId && result?.deliveryAcknowledged !== true) {
      await this.call(['orchestration', 'check', '--ack', deliveryId, '--json']);
    }
    return receipts;
  }

  // Read-only `orca bot list --json`: only names, the paused flag and the
  // number of unreachable hosts are kept. Sends nothing and never touches the mailbox.
  async listBots(): Promise<{ bots: { name: string; paused: boolean }[]; unreachable: number }> {
    const doc = await this.call(['bot', 'list', '--json']);
    const result = asRecord(doc.result);
    const raw = result?.bots;
    if (!Array.isArray(raw)) throw new OrcaError('parse_error', 'Orca bot list has no bots array');
    const bots: { name: string; paused: boolean }[] = [];
    for (const b of raw) {
      const rec = asRecord(b);
      const name = str(rec?.name);
      if (name !== undefined) bots.push({ name, paused: rec?.paused === true });
    }
    return { bots, unreachable: Array.isArray(result?.unreachable) ? result.unreachable.length : 0 };
  }

  newRequestId(): string { return randomUUID(); }
}
