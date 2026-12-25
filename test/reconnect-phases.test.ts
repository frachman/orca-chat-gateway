import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { BaileysAdapter, isTransientDisconnect, slowReconnectDelay, type SocketLike } from '../src/whatsapp/baileys.js';
import { loadConfig } from '../src/config.js';
import type { DiagEvent } from '../src/diagLog.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const creds = { me: { id: '6280000000000@s.whatsapp.net' }, account: {} };
const flush = async (): Promise<void> => { for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r)); };

// A fake WhatsApp on a fake clock. `closeCode(t)` says what a connection attempt at
// minute-resolution time t gets: a close code, or null for a successful open.
async function simulate(t: TestContext, closeCode: (now: number) => number | null) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const config = { ...(await loadConfig({ OWNER_JIDS: '6280000001234@s.whatsapp.net' })), adapter: 'baileys' as const };
  const attempts: number[] = [];
  const events: (DiagEvent & { t: number })[] = [];
  let current: EventEmitter | null = null;
  const close = (code: number): void => { current!.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: code } } } }); };
  const adapter = new BaileysAdapter({
    config,
    diag: { record: (e) => { events.push({ ...e, t: Date.now() }); } },
    deps: {
      loadAuth: async () => ({ state: { creds } as never, saveCreds: async () => {} }),
      makeSocket: () => {
        const emitter = new EventEmitter();
        current = emitter;
        attempts.push(Date.now());
        const code = closeCode(Date.now());
        setImmediate(() => { if (current !== emitter) return; if (code === null) emitter.emit('connection.update', { connection: 'open' }); else close(code); });
        return { authState: { creds }, ev: { on: (e: string, h: (...a: never[]) => void) => { emitter.on(e, h as never); }, removeAllListeners: () => { emitter.removeAllListeners(); } }, sendMessage: async () => ({}), end: async () => {} } as unknown as SocketLike;
      },
    },
  });
  const run = async (ms: number, step = 1000): Promise<void> => {
    for (let done = 0; done < ms && !adapter.haltReason(); done += step) { t.mock.timers.tick(step); await flush(); }
  };
  void adapter.connect().catch(() => {});
  await flush();
  return { adapter, attempts, events, close, run };
}

test('a 40 minute outage is survived: 8 quick attempts, then 5, 10, 15 minute waits', async (t) => {
  let down = false;
  const s = await simulate(t, () => (down ? 408 : null));
  await s.run(2 * MIN);
  down = true;
  const outageStart = Date.now();
  s.close(408);
  await s.run(40 * MIN);
  assert.equal(s.adapter.haltReason(), null);
  assert.equal(s.adapter.isConnected(), false);
  down = false;
  await s.run(20 * MIN);
  assert.equal(s.adapter.isConnected(), true, 'reconnected without a restart');
  const phases = s.events.filter((e) => e.stage === 'reconnect_scheduled').map((e) => e.phase);
  assert.deepEqual(phases.slice(0, 8), Array(8).fill('quick'));
  assert.ok(phases.slice(8).every((p) => p === 'slow'));
  const slow = s.attempts.filter((a) => a > outageStart).slice(8);
  const gaps = slow.map((a, i) => a - (i === 0 ? s.attempts.filter((x) => x > outageStart)[7]! : slow[i - 1]!));
  [5, 10, 15].forEach((m, i) => { if (gaps[i] !== undefined) assert.ok(gaps[i]! >= m * MIN && gaps[i]! <= m * MIN * 1.25 + 2000, `slow wait ${i + 1}: ${gaps[i]}`); });
  assert.ok(gaps.length >= 3);
  await s.adapter.disconnect();
});

test('an outage longer than 24 hours halts, within 24 hours and at a bounded rate', async (t) => {
  const s = await simulate(t, () => 408);
  await s.run(26 * HOUR, 5000);
  assert.equal(s.adapter.haltReason(), 'reconnect_limit');
  const halted = s.events.find((e) => e.stage === 'halted')!.t;
  assert.ok(halted <= 24 * HOUR && halted > 23 * HOUR, `halted after ${halted / HOUR} h`);
  assert.ok(s.attempts.length <= 1 + 8 + 97, `${s.attempts.length} attempts`);
  const count = s.attempts.length;
  t.mock.timers.tick(HOUR);
  await flush();
  assert.equal(s.attempts.length, count, 'no attempt after the halt');
});

for (const code of [401, 403, 411, 440]) {
  test(`close ${code} during the slow phase halts at once`, async (t) => {
    let answer = 408;
    const s = await simulate(t, () => answer);
    await s.run(10 * MIN);
    assert.equal(s.adapter.haltReason(), null);
    answer = code;
    await s.run(30 * MIN);
    assert.equal(s.adapter.haltReason(), `fatal_${code}`);
  });
}

test('a non-transient close in the slow phase halts instead of retrying for hours', async (t) => {
  let answer = 408;
  const s = await simulate(t, () => answer);
  await s.run(10 * MIN);
  answer = 500;
  await s.run(30 * MIN);
  assert.equal(s.adapter.haltReason(), 'reconnect_limit');
});

test('routine drops never use up a lifetime budget: 60 recovered drops over 20 days', async (t) => {
  const s = await simulate(t, () => null);
  for (let i = 0; i < 60; i++) {
    t.mock.timers.tick(8 * HOUR);
    s.close(428);
    await flush();
    await s.run(5000);
    assert.equal(s.adapter.isConnected(), true, `drop ${i + 1}`);
  }
  assert.equal(s.adapter.haltReason(), null);
  assert.ok(s.events.every((e) => e.phase !== 'slow'));
  await s.adapter.disconnect();
});

test('more than 50 quick attempts in 24 hours continue slowly, then quick again a day later', async (t) => {
  const s = await simulate(t, () => null);
  const drop = async (): Promise<void> => { t.mock.timers.tick(2 * MIN); s.close(503); await flush(); };
  for (let i = 0; i < 50; i++) { await drop(); await s.run(3000); }
  await drop();
  assert.equal(s.events.filter((e) => e.stage === 'reconnect_scheduled').at(-1)!.phase, 'slow');
  assert.equal(s.adapter.haltReason(), null);
  await s.run(7 * MIN);
  assert.equal(s.adapter.isConnected(), true);
  t.mock.timers.tick(24 * HOUR);
  await drop();
  assert.equal(s.events.filter((e) => e.stage === 'reconnect_scheduled').at(-1)!.phase, 'quick');
  await s.adapter.disconnect();
});

test('transient codes and slow delays', () => {
  assert.deepEqual([408, 428, 503].map(isTransientDisconnect), [true, true, true]);
  assert.deepEqual([401, 403, 411, 440, 500, 515, undefined].map(isTransientDisconnect), Array(7).fill(false));
  assert.deepEqual([0, 1, 2, 3, 50].map((n) => slowReconnectDelay(n, undefined, () => 0) / MIN), [5, 10, 15, 15, 15]);
  assert.equal(slowReconnectDelay(2, undefined, () => 1) / MIN, 18.75);
});
