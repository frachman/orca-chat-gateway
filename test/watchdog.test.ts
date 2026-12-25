import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, type GatewayConfig } from '../src/config.js';
import { GatewayStatusFile, parseGatewayStatus, readGatewayStatus, STATUS_FILE, type GatewayStatus } from '../src/gatewayStatus.js';
import { processOutbox } from '../src/outbox.js';
import { isSameProcess, readProcessIdentity } from '../src/processIdentity.js';
import { GatewayStore } from '../src/store.js';
import { decide, EXIT_WATCH_MESSAGE, EXIT_WATCH_QUIET, INITIAL_STATE, parseWatchdogState, runWatch, runWatchdogOnce, startInOrcaTerminal, type WatchdogInput } from '../src/watchdog.js';
import { acquireSessionLock, inspectSessionLock, LOCK_FILE, SessionLockedError, type SessionLockState } from '../src/whatsapp/sessionLock.js';

const MIN = 60_000;
const T0 = Date.parse('2026-01-02T12:00:00Z');
const iso = (t: number): string => new Date(t).toISOString();
const RUN: SessionLockState = { state: 'held', pid: 42, command: 'run' };
const FREE: SessionLockState = { state: 'free' };
const status = (over: Partial<GatewayStatus> = {}): GatewayStatus => ({ at: iso(T0 - 30_000), pid: 42, startedAt: iso(T0 - 600 * MIN), state: 'connected', since: iso(T0 - 500 * MIN), ...over });
const input = (over: Partial<WatchdogInput> = {}): WatchdogInput => ({ now: new Date(T0), status: status(), lock: RUN, paused: false, paired: true, autoStart: true, state: INITIAL_STATE, ...over });

async function withConfig(fn: (config: GatewayConfig) => Promise<void>, env: NodeJS.ProcessEnv = {}): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'wa-gw-watch-'));
  try {
    const config = await loadConfig({ WHATSAPP_ADAPTER: 'baileys', OWNER_JIDS: '6280000001234@s.whatsapp.net', DATA_DIR: dir, ...env });
    await mkdir(config.authDir, { recursive: true });
    await writeFile(join(config.authDir, 'creds.json'), JSON.stringify({ me: { id: '1000000000001@s.whatsapp.net' }, account: {} }));
    await fn(config);
  } finally { await rm(dir, { recursive: true, force: true }); }
}
const saveStatus = (config: GatewayConfig, s: GatewayStatus): Promise<void> => writeFile(join(config.dataDir, STATUS_FILE), JSON.stringify(s));

test('decide: a start needs a dead gateway, a normal end, a paired session, no pause and the switch on', () => {
  const dead = status({ state: 'connected' });
  assert.deepEqual(decide(input({ lock: FREE, status: dead })), { condition: 'not_running', start: true }, 'killed or power loss');
  assert.deepEqual(decide(input({ lock: FREE, status: status({ state: 'stopped', stopCause: 'terminate' }) })), { condition: 'not_running', start: true }, 'system shutdown');
  const never: [string, Partial<WatchdogInput>, string | null][] = [
    ['switch off', { autoStart: false }, 'not_running'],
    ['paused', { paused: true }, 'paused'],
    ['not paired', { paired: false }, 'not_linked'],
    ['no status file', { status: null }, 'not_running'],
    ['Ctrl-C', { status: status({ state: 'stopped', stopCause: 'interrupt' }) }, 'stopped_by_hand'],
    ['unreadable lock', { lock: { state: 'unreadable' } }, 'lock_unreadable'],
    ['another command holds the session', { lock: { state: 'held', pid: 7, command: 'link' } }, 'not_running'],
    ...['fatal_401', 'fatal_403', 'fatal_411', 'fatal_440', 'not_linked', 'reconnect_limit'].map((haltReason): [string, Partial<WatchdogInput>, string] => [haltReason, { status: status({ state: 'halted', haltReason }) }, 'halted']),
  ];
  for (const [name, over, condition] of never) assert.deepEqual(decide(input({ lock: FREE, status: dead, ...over })), { condition, start: false }, name);
});

test('decide: a live gateway is never started again, whatever its status says', () => {
  const cases: [Partial<WatchdogInput>, string | null][] = [
    [{}, 'ok'],
    [{ paused: true }, 'ok'],
    [{ status: status({ state: 'disconnected', since: iso(T0 - 14 * MIN) }) }, null],
    [{ status: status({ state: 'disconnected', since: iso(T0 - 15 * MIN) }) }, 'disconnected'],
    [{ status: status({ at: iso(T0 - 6 * MIN) }) }, 'status_stale'],
    [{ status: status({ pid: 41 }) }, 'status_stale'],
    [{ status: null }, 'status_stale'],
    [{ status: status({ state: 'halted', haltReason: 'fatal_401' }) }, 'disconnected'],
  ];
  for (const [over, condition] of cases) assert.deepEqual(decide(input(over)), { condition, start: false });
});

test('decide: at most 3 starts per 6 hours, at least 10 minutes apart', () => {
  const at = (...ago: number[]): WatchdogInput => input({ lock: FREE, state: { ...INITIAL_STATE, starts: ago.map((m) => iso(T0 - m * MIN)) } });
  assert.deepEqual(decide(at(5)), { condition: null, start: false });
  assert.equal(decide(at(15)).start, true);
  assert.deepEqual(decide(at(200, 100, 15)), { condition: 'start_limit', start: false });
  assert.equal(decide(at(361, 100, 15)).start, true, 'the oldest start left the window');
});

test('watch: starts, counts, gives up after 3, then reports recovery once', async () => {
  await withConfig(async (config) => {
    await saveStatus(config, status());
    let t = T0; let lock: SessionLockState = FREE; let started = 0;
    const tick = (): Promise<string | null> => runWatchdogOnce(config, { now: () => new Date(t), inspectLock: async () => lock, start: async () => { started++; return started !== 2; } });
    assert.match((await tick())!, /opened to start it \(automatic start 1 of 3/);
    t += 15 * MIN; assert.match((await tick())!, /FAILED \(automatic start 2 of 3/);
    t += 15 * MIN; assert.match((await tick())!, /automatic start 3 of 3/);
    t += 15 * MIN; assert.match((await tick())!, /3 automatic starts/);
    t += 15 * MIN; assert.equal(await tick(), null, 'no repeat');
    assert.equal(started, 3);
    lock = RUN; await saveStatus(config, status({ at: iso(t), since: iso(t) }));
    assert.match((await tick())!, /^Recovered\./);
    assert.equal(await tick(), null);
  }, { WATCHDOG_AUTO_START: 'on' });
});

test('watch: off by default, alerts once, reminds after 6 hours', async () => {
  await withConfig(async (config) => {
    assert.equal(config.watchdogAutoStart, false);
    await saveStatus(config, status());
    let t = T0;
    const tick = (): Promise<string | null> => runWatchdogOnce(config, { now: () => new Date(t), inspectLock: async () => FREE, start: async () => { throw new Error('must not start'); } });
    assert.match((await tick())!, /not running/);
    t += 15 * MIN; assert.equal(await tick(), null);
    t += 360 * MIN; assert.match((await tick())!, /^Reminder\./);
    t += 15 * MIN; assert.equal(await tick(), null);
  });
});

test('watch: the start is counted before the attempt, so a crash cannot loop', async () => {
  await withConfig(async (config) => {
    await saveStatus(config, status());
    await assert.rejects(runWatchdogOnce(config, { now: () => new Date(T0), inspectLock: async () => FREE, start: async () => { throw new Error('crash'); } }));
    assert.equal(JSON.parse(await readFile(join(config.dataDir, 'watchdog/state.json'), 'utf8')).starts.length, 1);
  }, { WATCHDOG_AUTO_START: 'on' });
});

test('watch: overlapping checks start the gateway once', async () => {
  await withConfig(async (config) => {
    await saveStatus(config, status());
    let started = 0;
    const deps = { now: () => new Date(T0), inspectLock: async () => FREE, start: async () => { started++; await new Promise((r) => setTimeout(r, 50)); return true; } };
    const results = await Promise.allSettled([1, 2, 3].map(() => runWatchdogOnce(config, deps)));
    assert.equal(started, 1);
    assert.ok(results.some((r) => r.status === 'fulfilled'));
  }, { WATCHDOG_AUTO_START: 'on' });
});

test('watch: corrupt history blocks starts instead of resetting the budget', () => {
  const state = parseWatchdogState('{broken', new Date(T0));
  assert.equal(decide(input({ lock: FREE, state, now: new Date(T0 + 11 * MIN) })).start, false);
  assert.equal(decide(input({ lock: FREE, state, now: new Date(T0 + 11 * MIN) })).condition, 'start_limit');
});

test('watch command: exit codes, pause, resume, and a failed check never shows an old report', async () => {
  await withConfig(async (config) => {
    await saveStatus(config, status());
    const deps = { now: () => new Date(T0), inspectLock: async () => FREE };
    assert.equal(await runWatch(config, [], deps), EXIT_WATCH_MESSAGE);
    assert.equal(await runWatch(config, [], deps), EXIT_WATCH_QUIET);
    assert.equal(await runWatch(config, ['--pause']), 0);
    assert.ok(existsSync(join(config.dataDir, 'gateway.paused')));
    assert.equal(await runWatch(config, ['--resume']), 0);
    assert.equal(existsSync(join(config.dataDir, 'gateway.paused')), false);
    assert.equal(await runWatch(config, ['--bogus']), 2);
    assert.equal(await runWatch(config, [], { inspectLock: async () => { throw new Error('boom'); } }), 1);
    const message = await readFile(join(config.dataDir, 'watchdog/message.txt'), 'utf8');
    assert.match(message, /check itself failed/);
    assert.equal(await runWatch({ ...config, adapter: 'mock' }, []), 2);
  });
});

test('auto start opens an Orca terminal with separate arguments and trusts only an ok result', async () => {
  await withConfig(async (config) => {
    const cli = join(config.dataDir, 'fake-orca');
    const args = join(config.dataDir, 'args');
    const fake = async (body: string): Promise<void> => { await writeFile(cli, `#!/bin/sh\nprintf '%s\\n' "$@" > '${args}'\n${body}\n`); await chmod(cli, 0o700); };
    await fake(`echo '{"ok":true}'`);
    assert.equal(await startInOrcaTerminal({ ...config, orcaCliPath: cli }), true);
    assert.deepEqual((await readFile(args, 'utf8')).trim().split('\n'), ['terminal', 'create', '--worktree', 'id:example', '--title', 'WhatsApp gateway', '--command', 'corepack pnpm start', '--json']);
    await fake(`echo '{"ok":false}'`);
    assert.equal(await startInOrcaTerminal({ ...config, orcaCliPath: cli }), false);
    await fake('exit 1');
    assert.equal(await startInOrcaTerminal({ ...config, orcaCliPath: cli }), false);
    assert.equal(await startInOrcaTerminal({ ...config, orcaCliPath: join(config.dataDir, 'missing') }), false);
  }, { WATCHDOG_WORKTREE: 'id:example' });
});

test('WATCHDOG_AUTO_START accepts only on or off', async () => {
  assert.equal((await loadConfig({ WATCHDOG_AUTO_START: 'on' })).watchdogAutoStart, true);
  assert.equal((await loadConfig({ WATCHDOG_AUTO_START: '' })).watchdogAutoStart, false);
  await assert.rejects(loadConfig({ WATCHDOG_AUTO_START: 'yes' }), /must be on or off/);
});

test('status file: closed fields, owner-only, and a final state is never overwritten', async () => {
  await withConfig(async (config) => {
    const file = new GatewayStatusFile(config.dataDir);
    assert.equal(readGatewayStatus(config.dataDir)!.state, 'disconnected');
    file.onAdapterStatus('open');
    assert.equal(readGatewayStatus(config.dataDir)!.state, 'connected');
    const since = readGatewayStatus(config.dataDir)!.since;
    file.heartbeat();
    assert.equal(readGatewayStatus(config.dataDir)!.since, since);
    file.onAdapterStatus('halted', 'fatal_401');
    file.onAdapterStatus('closed'); file.stopped('error');
    const last = readGatewayStatus(config.dataDir)!;
    assert.equal(last.state, 'halted');
    assert.equal(last.haltReason, 'fatal_401');
    const raw = JSON.parse(await readFile(join(config.dataDir, STATUS_FILE), 'utf8')) as object;
    assert.deepEqual(Object.keys(raw).sort(), ['at', 'haltReason', 'pid', 'since', 'startedAt', 'state']);
    assert.equal((await stat(join(config.dataDir, STATUS_FILE))).mode & 0o777, 0o600);
    assert.equal(parseGatewayStatus('{"state":"connected"}'), null);
    assert.equal('haltReason' in parseGatewayStatus(JSON.stringify({ ...last, haltReason: '6280000001234@s.whatsapp.net' }))!, false);
  });
});

test('session lock: a pid reused after a reboot or crash does not block; an old lock without identity still does', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wa-gw-lock-'));
  try {
    const now = { bootId: 'boot-b', processStart: '100' };
    const deps = { pid: 9, isAlive: () => true, identify: () => now };
    const write = (extra: object): Promise<void> => writeFile(join(dir, LOCK_FILE), JSON.stringify({ pid: 8, command: 'run', ...extra }));
    for (const old of [{ bootId: 'boot-a', processStart: '100' }, { bootId: 'boot-b', processStart: '99' }]) {
      await write(old);
      assert.deepEqual(await inspectSessionLock(dir, deps), { state: 'free' });
      const lock = await acquireSessionLock(dir, 'run', deps);
      const saved = JSON.parse(await readFile(join(dir, LOCK_FILE), 'utf8'));
      assert.deepEqual([saved.pid, saved.bootId, saved.processStart], [9, 'boot-b', '100']);
      await lock.release();
    }
    for (const same of [now, {}]) {
      await write(same);
      assert.deepEqual(await inspectSessionLock(dir, deps), { state: 'held', pid: 8, command: 'run' });
      await assert.rejects(acquireSessionLock(dir, 'run', deps), (e: unknown) => e instanceof SessionLockedError && e.heldByLiveProcess);
    }
    await writeFile(join(dir, LOCK_FILE), 'garbage');
    assert.deepEqual(await inspectSessionLock(dir, deps), { state: 'unreadable' });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('process identity is stable for a live process (Linux)', { skip: process.platform !== 'linux' }, () => {
  const me = readProcessIdentity(process.pid);
  assert.ok(me);
  assert.deepEqual(readProcessIdentity(process.pid), me);
  assert.equal(isSameProcess(me, readProcessIdentity(1)), false);
  assert.equal(readProcessIdentity(2 ** 30), null);
});

test('a brief that falls due while offline is not claimed and goes out after the reconnect', async () => {
  await withConfig(async (config) => {
    const store = new GatewayStore(join(config.dataDir, 'gateway.db'));
    try {
      const dir = join(config.dataDir, 'outbox');
      await mkdir(dir);
      await writeFile(join(dir, 'brief-2026-01-02.md'), 'hello');
      let online = false; const sent: string[] = [];
      const adapter = { isConnected: () => online, sendBrief: async (_jid: string, text: string) => { sent.push(text); } };
      const pass = () => processOutbox({ dir, recipient: '6280000001234@s.whatsapp.net', adapter, store, timezone: 'UTC', now: new Date('2026-01-02T08:00:00Z') });
      assert.deepEqual(await pass(), { sent: 0, missed: 0, skipped: 1, failed: 0, disabled: false });
      online = true;
      assert.equal((await pass()).sent, 1);
      assert.equal((await pass()).sent, 0);
      assert.deepEqual(sent, ['hello']);
    } finally { store.close(); }
  });
});
