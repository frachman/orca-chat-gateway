import { chmod, mkdir, readFile, readdir, stat } from 'node:fs/promises';
import { makeWASocket, useMultiFileAuthState } from 'baileys';
import type { AuthenticationState } from 'baileys';
import { normalizeJid } from '../config.js';
import { BaileysAdapter, createSilentLogger, isPairedCreds, type SocketDeps, type SocketLike } from './baileys.js';
import type { GatewayConfig } from '../config.js';
import { resolveWaVersion, waVersionLogMeta, type WaVersionResult } from './waVersion.js';
import { log } from '../logger.js';
import { DiagLog } from '../diagLog.js';

// Auth directory must exist and be owner-only (0700). Secret files inside are
// chmodded 0600, since the Baileys file-per-key store writes with default umask.
export async function prepareAuthDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700).catch(() => {});
}

export async function listAuthFiles(dir: string): Promise<string[]> {
  return readdir(dir).catch(() => []);
}

export async function authDirSizeBytes(dir: string): Promise<number> {
  let total = 0;
  for (const name of await listAuthFiles(dir)) {
    if (!name.endsWith('.json')) continue;
    const info = await stat(`${dir}/${name}`).catch(() => null);
    if (info?.isFile()) total += info.size;
  }
  return total;
}

export async function chmodSecretFiles(dir: string): Promise<void> {
  for (const name of await listAuthFiles(dir)) {
    if (!name.endsWith('.json')) continue;
    await chmod(`${dir}/${name}`, 0o600).catch(() => {});
  }
}

// Presence-only check: does the auth directory look like a completed pairing
// for one of the configured owner JIDs? Never returns or logs file contents.
export async function hasCredsFor(dir: string, ownerJids: string[]): Promise<boolean> {
  const files = await listAuthFiles(dir);
  if (!files.includes('creds.json')) return false;
  const normalized = new Set(ownerJids.map((j) => normalizeJid(j)));
  for (const name of files) {
    const base = name.replace(/\.json(\.(tmp|bak))?$/, '');
    const m = /^(?:pre-key|session|app-state-sync-key|sender-key|sender-key-memory|identity-key|device-list|lid-mapping|tctoken|migration)-/.exec(base);
    if (!m) continue;
    const tail = base.slice(m[0].length);
    const user = tail.split('::')[0]?.split('.')[0] ?? '';
    if (user && normalized.has(`${user}@s.whatsapp.net`)) return true;
  }
  return false;
}

export type SessionState = 'paired' | 'half_paired' | 'none';

// Presence-only check of AUTH_DIR/creds.json: a completed pairing has `me` and
// `account`; `me` without `account` is an interrupted pairing-code link. Never
// returns or logs any creds content. Uses Baileys' BufferJSON-free JSON shape
// (only the two presence fields are inspected).
export async function readSessionState(dir: string): Promise<SessionState> {
  let parsed: unknown;
  try { parsed = JSON.parse(await readFile(`${dir}/creds.json`, 'utf8')); } catch { return 'none'; }
  if (isPairedCreds(parsed)) return 'paired';
  const me = (parsed as { me?: { id?: unknown } } | null)?.me;
  return typeof me?.id === 'string' ? 'half_paired' : 'none';
}

export function sessionStateRefusal(state: SessionState, command: string): string | null {
  if (state === 'paired') return null;
  if (state === 'half_paired') return `${command} refused: the auth directory holds an interrupted pairing (no completed link). Connecting would start a new registration. Run \`link\` (respecting the attempt limits).`;
  return `${command} requires a linked session. Run \`link\` first.`;
}

// Resolved once per process (reconnects reuse it) and logged as metadata only.
let versionPromise: Promise<WaVersionResult> | undefined;
export function resolveWaVersionOnce(): Promise<WaVersionResult> {
  versionPromise ??= resolveWaVersion().then((result) => { resolvedVersion = result; log('wa_web_version', waVersionLogMeta(result)); return result; });
  return versionPromise;
}
// The version already resolved in this process, if any. Never starts a network lookup.
let resolvedVersion: WaVersionResult | undefined;
export function peekWaVersion(): WaVersionResult | undefined { return resolvedVersion; }

// Fixed browser fingerprint: identical for `link`, `run` and every reconnect, so
// WhatsApp always sees the same companion. Do not make this dynamic.
export const GATEWAY_BROWSER: [string, string, string] = ['wa-orca-gateway', 'Chrome', '1.0'];

// Pure mapping from our socket config to Baileys' options (unit-tested). The
// resolved WhatsApp Web version must be forwarded, otherwise Baileys silently
// falls back to its bundled default.
export function buildSocketOptions(config: Parameters<SocketDeps['makeSocket']>[0]): Record<string, unknown> {
  const version = config.version;
  const validVersion = Array.isArray(version) && version.length === 3 && version.every((n) => Number.isInteger(n));
  return {
    auth: config.auth,
    logger: config.logger,
    browser: GATEWAY_BROWSER,
    syncFullHistory: false,
    markOnlineOnConnect: false,
    printQRInTerminal: false,
    ...(validVersion ? { version } : {}),
  };
}

export const realSocketDeps: SocketDeps = {
  makeSocket: (config) => {
    const sock = makeWASocket(buildSocketOptions(config) as unknown as Parameters<typeof makeWASocket>[0]);
    return sock as unknown as SocketLike;
  },
  resolveVersion: resolveWaVersionOnce,
  loadAuth: async (dir) => {
    await prepareAuthDir(dir);
    const result = await useMultiFileAuthState(dir);
    return result as unknown as { state: AuthenticationState; saveCreds: () => Promise<void> };
  },
};

export function createBaileysAdapter(config: GatewayConfig, deps: Partial<SocketDeps> = realSocketDeps): BaileysAdapter {
  return new BaileysAdapter({ config, deps, diag: new DiagLog(config.dataDir) });
}

export interface PairingDeps {
  makeSocket(config: { auth: AuthenticationState; logger: ReturnType<typeof createSilentLogger>; [key: string]: unknown }): SocketLike;
  loadAuth(dir: string): Promise<{ state: AuthenticationState; saveCreds: () => Promise<void> }>;
  resolveVersion?: () => Promise<WaVersionResult>;
}

export interface PairingSocket {
  state: AuthenticationState;
  saveCreds: () => Promise<void>;
  socket: SocketLike;
}

export async function loadPairingAuth(authDir: string, deps: PairingDeps = realSocketDeps): Promise<{ state: AuthenticationState; saveCreds: () => Promise<void> }> {
  await prepareAuthDir(authDir);
  return deps.loadAuth(authDir);
}

export async function makePairingSocket(state: AuthenticationState, deps: PairingDeps = realSocketDeps): Promise<SocketLike> {
  const wa = deps.resolveVersion ? await deps.resolveVersion() : undefined;
  return deps.makeSocket({ auth: state, logger: createSilentLogger(), ...(wa?.version ? { version: wa.version } : {}) });
}
