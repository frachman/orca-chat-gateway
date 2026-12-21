import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireSessionLock, LOCK_FILE, SessionLockedError } from '../src/whatsapp/sessionLock.js';
import { checkLinkGate, linkPolicyFrom, readLinkAttempts, writeLinkAttempts, LINK_ATTEMPTS_FILE } from '../src/whatsapp/linkAttempts.js';

async function tempDir(): Promise<string> { return mkdtemp(join(tmpdir(), 'wa-gw-test-')); }

test('session lock: second holder is refused while the first is alive; released lock can be retaken', async () => {
  const dir = await tempDir();
  try {
    const first = await acquireSessionLock(dir, 'run', { pid: 1111, isAlive: () => true });
    assert.equal((await stat(join(dir, LOCK_FILE))).mode & 0o777, 0o600);
    await assert.rejects(acquireSessionLock(dir, 'link', { pid: 2222, isAlive: () => true }), (e: unknown) => e instanceof SessionLockedError && /pid 1111/.test(e.message));
    await first.release();
    const second = await acquireSessionLock(dir, 'link', { pid: 2222, isAlive: () => true });
    await second.release();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('session lock: a stale lock from a dead process is replaced', async () => {
  const dir = await tempDir();
  try {
    await writeFile(join(dir, LOCK_FILE), JSON.stringify({ pid: 999999, command: 'run' }));
    const lock = await acquireSessionLock(dir, 'run', { pid: 3333, isAlive: () => false });
    assert.equal(JSON.parse(await readFile(join(dir, LOCK_FILE), 'utf8')).pid, 3333);
    await lock.release();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('session lock: release never removes a lock that another process took over', async () => {
  const dir = await tempDir();
  try {
    const lock = await acquireSessionLock(dir, 'run', { pid: 4444 });
    await writeFile(join(dir, LOCK_FILE), JSON.stringify({ pid: 5555 }));
    await lock.release();
    assert.equal(JSON.parse(await readFile(join(dir, LOCK_FILE), 'utf8')).pid, 5555);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('session lock: an unreadable lock is treated as held', async () => {
  const dir = await tempDir();
  try {
    await writeFile(join(dir, LOCK_FILE), 'garbage');
    await assert.rejects(acquireSessionLock(dir, 'run', { pid: 6666 }), /unreadable/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('link gate: cooldown between attempts and a rolling daily limit', () => {
  const policy = { maxPerDay: 2, cooldownMs: 15 * 60 * 1000 };
  const now = new Date('2026-01-02T12:00:00Z');
  assert.deepEqual(checkLinkGate([], policy, now), { allowed: true });
  const recent = checkLinkGate([{ at: '2026-01-02T11:50:00Z', mode: 'qr' }], policy, now);
  assert.equal(recent.allowed, false);
  assert.equal((recent as { retryAt: Date }).retryAt.toISOString(), '2026-01-02T12:05:00.000Z');
  assert.deepEqual(checkLinkGate([{ at: '2026-01-02T11:00:00Z', mode: 'qr' }], policy, now), { allowed: true });
  const daily = checkLinkGate([{ at: '2026-01-02T08:00:00Z', mode: 'qr' }, { at: '2026-01-02T10:00:00Z', mode: 'code' }], policy, now);
  assert.equal(daily.allowed, false);
  assert.match((daily as { reason: string }).reason, /limit 2/);
  assert.equal((daily as { retryAt: Date }).retryAt.toISOString(), '2026-01-03T08:00:00.000Z');
  assert.deepEqual(checkLinkGate([{ at: '2026-01-01T08:00:00Z', mode: 'qr' }, { at: '2026-01-02T10:00:00Z', mode: 'qr' }], policy, now), { allowed: true });
});

test('link policy env parsing', () => {
  assert.deepEqual(linkPolicyFrom({}), { maxPerDay: 2, cooldownMs: 900000 });
  assert.deepEqual(linkPolicyFrom({ LINK_MAX_ATTEMPTS_PER_DAY: '3', LINK_COOLDOWN_MS: '300000' }), { maxPerDay: 3, cooldownMs: 300000 });
  assert.throws(() => linkPolicyFrom({ LINK_MAX_ATTEMPTS_PER_DAY: '0' }), /between 1 and 3/);
  assert.throws(() => linkPolicyFrom({ LINK_MAX_ATTEMPTS_PER_DAY: '10' }), /between 1 and 3/, 'the guard cannot be raised past 3/day');
  assert.throws(() => linkPolicyFrom({ LINK_COOLDOWN_MS: '0' }), /between 300000/, 'the cooldown cannot be switched off');
  assert.throws(() => linkPolicyFrom({ LINK_COOLDOWN_MS: 'x' }), /integer/);
});

test('link attempts file round-trips, is owner-only and stores no secrets', async () => {
  const dir = await tempDir();
  try {
    assert.deepEqual(await readLinkAttempts(dir), []);
    const now = new Date();
    await writeLinkAttempts(dir, [{ at: now.toISOString(), mode: 'code', outcome: 'timeout' }, { at: '2000-01-01T00:00:00Z', mode: 'qr' }], now);
    const back = await readLinkAttempts(dir);
    assert.equal(back.length, 1, 'entries older than a week are pruned');
    assert.deepEqual(Object.keys(back[0]!).sort(), ['at', 'mode', 'outcome']);
    assert.equal((await stat(join(dir, LINK_ATTEMPTS_FILE))).mode & 0o777, 0o600);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('readSessionState: paired, interrupted pairing, none (presence only)', async () => {
  const { readSessionState, sessionStateRefusal } = await import('../src/whatsapp/baileysClient.js');
  const dir = await tempDir();
  try {
    assert.equal(await readSessionState(dir), 'none');
    await writeFile(join(dir, 'creds.json'), JSON.stringify({ noiseKey: {}, registered: false }));
    assert.equal(await readSessionState(dir), 'none');
    await writeFile(join(dir, 'creds.json'), JSON.stringify({ me: { id: '1000000000001@s.whatsapp.net' }, pairingCode: 'ABCD1234' }));
    assert.equal(await readSessionState(dir), 'half_paired');
    assert.match(sessionStateRefusal('half_paired', 'run') ?? '', /interrupted pairing/);
    await writeFile(join(dir, 'creds.json'), JSON.stringify({ me: { id: '1000000000001:3@s.whatsapp.net' }, account: { details: 'x' } }));
    assert.equal(await readSessionState(dir), 'paired');
    assert.equal(sessionStateRefusal('paired', 'run'), null);
    await writeFile(join(dir, 'creds.json'), '{not json');
    assert.equal(await readSessionState(dir), 'none');
    assert.equal((sessionStateRefusal('none', 'groups') ?? '').includes('1000000000001'), false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('session lock: concurrent takeover of the same stale lock yields exactly one holder', async () => {
  for (let round = 0; round < 20; round++) {
    const dir = await tempDir();
    try {
      await writeFile(join(dir, LOCK_FILE), JSON.stringify({ pid: 999999, command: 'run' }));
      const alive = (p: number): boolean => p !== 999999;
      const results = await Promise.allSettled([7001, 7002, 7003].map((pid) => acquireSessionLock(dir, 'run', { pid, isAlive: alive })));
      const winners = results.filter((r) => r.status === 'fulfilled');
      assert.equal(winners.length, 1, `round ${round}: exactly one process may hold the lock`);
      for (const r of results) if (r.status === 'rejected') assert.ok(r.reason instanceof SessionLockedError);
      const holder = JSON.parse(await readFile(join(dir, LOCK_FILE), 'utf8')).pid as number;
      assert.ok([7001, 7002, 7003].includes(holder));
      await assert.rejects(stat(join(dir, `${LOCK_FILE}.takeover`)), 'takeover mutex is cleaned up');
    } finally { await rm(dir, { recursive: true, force: true }); }
  }
});

test('session lock: a leftover takeover mutex blocks takeover instead of racing', async () => {
  const dir = await tempDir();
  try {
    await writeFile(join(dir, LOCK_FILE), JSON.stringify({ pid: 999999 }));
    await writeFile(join(dir, `${LOCK_FILE}.takeover`), JSON.stringify({ pid: 888888 }));
    await assert.rejects(acquireSessionLock(dir, 'run', { pid: 7004, isAlive: () => false }), /taking over/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
