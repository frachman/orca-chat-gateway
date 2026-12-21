import { open, readFile, unlink } from 'node:fs/promises';

// Single-process lock per WhatsApp session (auth dir). Two processes using the
// same creds at once make WhatsApp replace one connection with the other (440)
// in a loop, which looks like abuse. `link`, `run`, `groups` and `send-brief`
// take this lock; a second process refuses to start instead of connecting.
// The file holds only a pid and a start time.

export const LOCK_FILE = '.gateway.lock';

export interface SessionLock { path: string; release(): Promise<void> }

export interface LockDeps {
  pid?: number;
  isAlive?: (pid: number) => boolean;
  now?: () => Date;
}

function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export class SessionLockedError extends Error {
  constructor(readonly holderPid: number | undefined, readonly lockPath: string, reason?: 'takeover') {
    super(reason === 'takeover'
      ? `Another process is taking over the stale session lock ${lockPath}. If none is running, delete ${lockPath}.takeover and retry.`
      : holderPid
      ? `Another wa-orca-gateway process (pid ${holderPid}) is already using this WhatsApp session (${lockPath}). Stop it first; two connections on one account get disconnected by WhatsApp.`
      : `The session lock ${lockPath} exists but is unreadable. If no other wa-orca-gateway process is running, delete that file and retry.`);
    this.name = 'SessionLockedError';
  }
}

export async function acquireSessionLock(authDir: string, command: string, deps: LockDeps = {}): Promise<SessionLock> {
  const path = `${authDir}/${LOCK_FILE}`;
  const pid = deps.pid ?? process.pid;
  const isAlive = deps.isAlive ?? processAlive;
  const now = deps.now ?? (() => new Date());
  const content = `${JSON.stringify({ pid, command, startedAt: now().toISOString() })}\n`;

  if (!(await createExclusive(path, content))) {
    let raw = await readRaw(path);
    // Released between our wx and the read: one more plain attempt.
    if (raw === undefined && (await createExclusive(path, content))) raw = content;
    else if (raw === undefined) raw = await readRaw(path);
    if (raw === content) return lockHandle(path, pid);
    const holder = parseHolder(raw);
    if (holder === undefined) throw new SessionLockedError(undefined, path);
    if (holder !== pid && isAlive(holder)) throw new SessionLockedError(holder, path);
    // Stale lock (dead pid). Take it over under an exclusive takeover mutex so two
    // processes that both saw the same stale lock can never both end up holding it.
    await takeOver(path, raw!, content, pid);
  }

  return lockHandle(path, pid);
}

function lockHandle(path: string, pid: number): SessionLock {
  let released = false;
  return {
    path,
    release: async () => {
      if (released) return;
      released = true;
      // Only remove the lock if it is still ours.
      if (parseHolder(await readRaw(path)) === pid) await unlink(path).catch(() => {});
    },
  };
}

async function takeOver(path: string, staleRaw: string, content: string, pid: number): Promise<void> {
  const mutex = `${path}.takeover`;
  if (!(await createExclusive(mutex, `${JSON.stringify({ pid })}\n`))) {
    // Another process is taking over right now (or crashed mid-takeover): back off.
    throw new SessionLockedError(parseHolder(await readRaw(mutex)), path, 'takeover');
  }
  try {
    // Re-check under the mutex: only remove the exact stale file we inspected.
    const current = await readRaw(path);
    if (current !== undefined && current !== staleRaw) throw new SessionLockedError(parseHolder(current), path);
    if (current !== undefined) await unlink(path);
    // wx again: if someone created a fresh lock in between, they win and we refuse.
    if (!(await createExclusive(path, content))) throw new SessionLockedError(parseHolder(await readRaw(path)), path);
  } finally {
    if (parseHolder(await readRaw(mutex)) === pid) await unlink(mutex).catch(() => {});
  }
}

async function createExclusive(path: string, content: string): Promise<boolean> {
  let handle;
  try { handle = await open(path, 'wx', 0o600); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
  try { await handle.writeFile(content); } finally { await handle.close(); }
  return true;
}

async function readRaw(path: string): Promise<string | undefined> {
  try { return await readFile(path, 'utf8'); } catch { return undefined; }
}

function parseHolder(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  try {
    const parsed = JSON.parse(raw) as { pid?: unknown };
    return typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0 ? parsed.pid : undefined;
  } catch { return undefined; }
}
