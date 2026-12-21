import { createRequire } from 'node:module';
import type { DiagEvent } from '../diagLog.js';
import { disconnectStatus, isFatalDisconnect, type SocketLike } from './baileys.js';

const require = createRequire(import.meta.url);
interface QrTerminal { generate(input: string, opts: { small?: boolean }, cb: (qr: string) => void): void }
function loadQrTerminal(): QrTerminal {
  return require('qrcode-terminal') as QrTerminal;
}

export function renderQr(qr: string, write: (chunk: string) => void = (c) => process.stdout.write(c), small = true): void {
  const qrTerminal = loadQrTerminal();
  qrTerminal.generate(qr, { small }, (out) => { write(out); });
}

export type PairingOutcome =
  | { kind: 'linked'; linked: true }
  | { kind: 'timeout' }
  | { kind: 'error'; message: string }
  | { kind: 'cancelled' };

export interface PairingInstruction {
  message: string;
}

export interface PairingEventSink {
  write(chunk: string): void;
}

// Subset of Baileys' AuthenticationCreds that the pairing flow inspects. Never logged.
export interface PairingCreds {
  me?: { id?: string } | undefined;
  account?: unknown;
  registered?: boolean;
  pairingCode?: string | undefined;
}

export const RESTART_REQUIRED = 515; // DisconnectReason.restartRequired
export const DEFAULT_MAX_PAIRING_RESTARTS = 3;

export interface PairingOptions {
  // Creates a fresh socket from the current (saved) auth state. Called once at
  // start and again after each restartRequired close.
  createSocket: () => Promise<SocketLike>;
  saveCreds: () => Promise<void>;
  // Live view of the auth creds (state.creds); defaults to socket.authState.creds.
  getCreds?: () => PairingCreds | undefined;
  timeoutMs?: number;
  maxRestarts?: number;
  pairingCode?: string;
  signal?: AbortSignal;
  renderQR?: (qr: string) => void;
  // Max wait for the socket to become ready before requesting a pairing code.
  readyTimeoutMs?: number;
  // Delay before the single retry after a 'Connection Closed' failure.
  retryDelayMs?: number;
  // Stage status lines for the terminal. Never receives secrets.
  notify?: (message: string) => void;
  // Metadata-only stage events for the local diagnostic log.
  diag?: (event: DiagEvent) => void;
}

// Waits for the device to be linked, following Baileys' pairing flow:
//  1. The first socket shows a QR (or requests a pairing code).
//  2. Once the phone accepts, Baileys emits `creds.update` (persisted right away)
//     and WhatsApp closes the connection with DisconnectReason.restartRequired (515).
//     With autoConnect (the default) that socket is destroyed.
//  3. A new socket is created from the saved creds; linked = `connection: 'open'`
//     on it with completed pairing creds.
// Restarts are bounded by `maxRestarts`, and the whole flow by `timeoutMs`.
// Stage messages go through `notify` and never include the QR, code payloads, or creds.
export async function runPairing(options: PairingOptions): Promise<PairingOutcome> {
  const renderQR = options.renderQR ?? ((qr: string) => renderQr(qr));
  const notify = options.notify ?? ((m: string) => { process.stdout.write(`${m}\n`); });
  const timeoutMs = options.timeoutMs ?? 120_000;
  const readyTimeoutMs = options.readyTimeoutMs ?? 15_000;
  const diag = options.diag ?? ((): void => {});
  const retryDelayMs = options.retryDelayMs ?? 1_000;
  const maxRestarts = options.maxRestarts ?? DEFAULT_MAX_PAIRING_RESTARTS;
  const getCreds = options.getCreds ?? ((): PairingCreds | undefined => lastSocket?.authState?.creds as PairingCreds | undefined);
  let current: SocketLike | null = null;
  let lastSocket: SocketLike | null = null;
  let generation = 0;
  let restarts = 0;
  let settled = false;
  let codeRequested = false;
  let qrCount = 0;
  let ready = false;
  let onReady: (() => void) | null = null;
  let saveChain: Promise<void> = Promise.resolve();
  let saveFailed = false;
  let resolveOutcome!: (outcome: PairingOutcome) => void;
  const outcomePromise = new Promise<PairingOutcome>((res) => { resolveOutcome = res; });

  const persist = (): Promise<void> => {
    saveChain = saveChain.then(() => options.saveCreds()).catch(() => { saveFailed = true; });
    return saveChain;
  };

  const endSocket = async (socket: SocketLike | null): Promise<void> => {
    if (!socket) return;
    try { await socket.end?.(); } catch { /* already closed */ }
  };

  const finish = (outcome: PairingOutcome): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onSignal);
    const socket = current;
    current = null;
    void (async () => {
      await saveChain;
      if (outcome.kind !== 'linked') await rollbackIncomplete();
      await endSocket(socket);
      resolveOutcome(outcome);
    })();
  };

  // A pairing code request writes creds.me before the phone confirms. If the flow
  // ends without completing, clear it again so the next `link` starts a fresh
  // registration instead of logging in with credentials that were never accepted.
  // A completed pairing (creds.account present) is never touched.
  const rollbackIncomplete = async (): Promise<void> => {
    const creds = getCreds();
    if (!creds || creds.account || (!creds.me && !creds.pairingCode)) return;
    creds.me = undefined;
    creds.pairingCode = undefined;
    await persist();
  };

  const isLinked = (): boolean => {
    const creds = getCreds();
    if (!creds?.me?.id || !creds.account) return false;
    // `registered` is only set by Baileys in the pairing-code flow.
    return options.pairingCode ? creds.registered === true : true;
  };

  const requestCode = async (socket: SocketLike, phone: string): Promise<void> => {
    const requestPairingCode = socket.requestPairingCode;
    if (!requestPairingCode) {
      finish({ kind: 'error', message: 'This Baileys socket does not support pairing codes.' });
      return;
    }
    const isReady = await new Promise<boolean>((res) => {
      if (ready) { res(true); return; }
      const t = setTimeout(() => { onReady = null; res(false); }, readyTimeoutMs);
      onReady = () => { clearTimeout(t); onReady = null; res(true); };
    });
    if (!isReady) {
      finish({ kind: 'error', message: `Failed to request a pairing code: the WhatsApp connection was not ready after ${Math.round(readyTimeoutMs / 1000)}s.` });
      return;
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      if (settled || socket !== current) return;
      try {
        const code = await requestPairingCode.call(socket, phone);
        if (settled || socket !== current) return;
        notify('[pairing] Pairing code received.');
        diag({ stage: 'code_issued', restarts });
        process.stdout.write(`Pairing code: ${code}\nEnter this code in WhatsApp > Linked Devices > Link with phone number.\n`);
        return;
      } catch (error) {
        const message = error instanceof Error ? error.message : 'unknown error';
        if (attempt === 0 && /connection closed/i.test(message)) {
          notify('[pairing] Connection closed while requesting the pairing code; retrying once...');
          await new Promise((r) => setTimeout(r, retryDelayMs));
          continue;
        }
        finish({ kind: 'error', message: `Failed to request a pairing code: ${message}${attempt > 0 ? ' (after one retry)' : ''}` });
        return;
      }
    }
  };

  const restart = async (): Promise<void> => {
    restarts++;
    diag({ stage: 'pairing_restart', code: RESTART_REQUIRED, restarts });
    if (restarts > maxRestarts) {
      finish({ kind: 'error', message: `WhatsApp asked to restart the connection more than ${maxRestarts} times; giving up. Wait before trying again.` });
      return;
    }
    notify(`[pairing] Restart required by WhatsApp (status 515); reconnecting with the saved session (${restarts}/${maxRestarts})...`);
    await saveChain;
    if (saveFailed) {
      finish({ kind: 'error', message: 'Could not save the session to the auth directory; the pairing was not completed.' });
      return;
    }
    if (settled) return;
    try {
      attach(await options.createSocket());
    } catch (error) {
      finish({ kind: 'error', message: `Could not reconnect after the restart request: ${error instanceof Error ? error.message : 'unknown error'}` });
    }
  };

  const attach = (socket: SocketLike): void => {
    if (settled) { void endSocket(socket); return; }
    current = socket;
    lastSocket = socket;
    const gen = ++generation;
    const live = (): boolean => !settled && gen === generation;
    socket.ev.on('creds.update', () => { if (live()) void persist(); });
    socket.ev.on('connection.update', (update) => {
      if (!live()) return;
      if (!ready && (update.connection === 'connecting' || update.qr)) {
        ready = true;
        onReady?.();
      }
      if (update.isNewLogin) notify('[pairing] Pairing accepted by the phone; saving the session.');
      if (update.connection === 'open') {
        void (async () => {
          await persist();
          if (!live()) return;
          if (saveFailed) { finish({ kind: 'error', message: 'Could not save the session to the auth directory.' }); return; }
          if (!isLinked()) { finish({ kind: 'error', message: 'WhatsApp opened the connection but the session is not registered; the pairing was not completed.' }); return; }
          notify('[pairing] Linked.');
          finish({ kind: 'linked', linked: true });
        })();
        return;
      }
      if (update.connection === 'close') {
        const code = disconnectStatus(update.lastDisconnect?.error);
        diag({ stage: 'pairing_close', restarts, ...(code === undefined ? {} : { code }) });
        if (code === RESTART_REQUIRED) { void restart(); return; }
        if (isFatalDisconnect(code)) {
          finish({ kind: 'error', message: `WhatsApp closed the connection (status ${code}); the pairing was rejected. Do not retry right away.` });
          return;
        }
        finish({ kind: 'error', message: `WhatsApp closed the connection${code === undefined ? '' : ` (status ${code})`} before pairing completed.` });
        return;
      }
      if (update.qr && !options.pairingCode) {
        qrCount++;
        diag({ stage: 'qr_shown', restarts });
        notify(`[pairing] QR code received (${qrCount}); scan it now.`);
        renderQR(update.qr);
      }
    });
    if (options.pairingCode && !codeRequested) {
      codeRequested = true;
      void requestCode(socket, options.pairingCode);
    }
  };

  const onSignal = (): void => { finish({ kind: 'cancelled' }); };
  const timer = setTimeout(() => { finish({ kind: 'timeout' }); }, timeoutMs);
  options.signal?.addEventListener('abort', onSignal, { once: true });
  if (options.signal?.aborted) onSignal();

  try {
    attach(await options.createSocket());
  } catch (error) {
    finish({ kind: 'error', message: `Could not open the WhatsApp connection: ${error instanceof Error ? error.message : 'unknown error'}` });
  }
  return await outcomePromise;
}

export function validatePairingCode(phone: string | undefined): string | undefined {
  if (phone === undefined) return undefined;
  const digits = phone.replace(/[\s+-]/g, '');
  if (!/^[0-9]{8,15}$/.test(digits)) throw new Error('--pairing-code expects a phone number in international format without the plus sign, e.g. 628xxxxxxxxxx');
  return digits;
}

export const MAX_LINK_TIMEOUT_MS = 10 * 60 * 1000;

export function pairingTimeoutFrom(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.LINK_TIMEOUT_MS?.trim();
  if (!raw) return 120_000;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new Error('LINK_TIMEOUT_MS must be a positive number');
  if (n > MAX_LINK_TIMEOUT_MS) throw new Error(`LINK_TIMEOUT_MS must be at most ${MAX_LINK_TIMEOUT_MS} (10 min)`);
  return n;
}
