import test from 'node:test';
import assert from 'node:assert/strict';
import { SendRateLimiter, RateLimitedError } from '../src/whatsapp/rateLimit.js';
import { BaileysAdapter, type SocketLike } from '../src/whatsapp/baileys.js';
import { validateConfig } from '../src/config.js';
import { testConfig } from './fakes.js';

// Virtual clock: sleep advances time instantly.
function clock(): { now: () => number; sleep: (ms: number) => Promise<void>; slept: number[] } {
  let t = 1_000_000;
  const slept: number[] = [];
  return { now: () => t, sleep: async (ms) => { slept.push(ms); t += ms; }, slept };
}

test('limiter allows perMinute sends per 60s window and enforces a minimum gap', async () => {
  const c = clock();
  const limiter = new SendRateLimiter({ perMinute: 3, minGapMs: 1000, maxWaitMs: 120_000, now: c.now, sleep: c.sleep });
  const start = c.now();
  const times: number[] = [];
  for (let i = 0; i < 5; i++) { await limiter.acquire(); times.push(c.now() - start); }
  assert.deepEqual(times.slice(0, 3), [0, 1000, 2000], 'min gap between sends');
  assert.equal(times[3], 60_000, '4th send waits for the window');
  assert.equal(times[4], 61_000);
  for (let i = 1; i < times.length; i++) assert.ok(times[i]! - times[i - 1]! >= 1000);
});

test('limiter never exceeds perMinute in any 60s window under concurrent callers', async () => {
  const c = clock();
  const limiter = new SendRateLimiter({ perMinute: 5, minGapMs: 0, maxWaitMs: 10 * 60_000, now: c.now, sleep: c.sleep });
  const times: number[] = [];
  await Promise.all(Array.from({ length: 12 }, async () => { await limiter.acquire(); times.push(c.now()); }));
  times.sort((a, b) => a - b);
  for (const t of times) assert.ok(times.filter((x) => x >= t && x < t + 60_000).length <= 5);
});

test('limiter refuses instead of queueing past maxWaitMs', async () => {
  const c = clock();
  const limiter = new SendRateLimiter({ perMinute: 1, minGapMs: 0, maxWaitMs: 5_000, now: c.now, sleep: c.sleep });
  await limiter.acquire();
  await assert.rejects(limiter.acquire(), (e: unknown) => e instanceof RateLimitedError && e.kind === 'rate_limited');
  assert.deepEqual(c.slept, [], 'no waiting when the wait would exceed maxWaitMs');
});

test('limiter rejects a rate below 1/min', () => {
  assert.throws(() => new SendRateLimiter({ perMinute: 0 }), /at least 1/);
});

test('DM_RATE_PER_MINUTE is validated', () => {
  assert.doesNotThrow(() => validateConfig(testConfig()));
  assert.throws(() => validateConfig({ ...testConfig(), dmRatePerMinute: 0.5 }), /DM_RATE_PER_MINUTE/);
  assert.throws(() => validateConfig({ ...testConfig(), dmRatePerMinute: 100 }), /DM_RATE_PER_MINUTE/);
});

// Fake sockets never emit connection 'open'; mark the adapter connected for send tests.
function markOpen(adapter: BaileysAdapter): void { (adapter as unknown as { socketOpen: boolean }).socketOpen = true; }

function adapterWithSent(overrides: Partial<ReturnType<typeof testConfig>> = {}, limiter?: SendRateLimiter): { adapter: BaileysAdapter; sent: string[] } {
  const sent: string[] = [];
  const socket: SocketLike = {
    ev: { on: () => {} },
    sendMessage: async (jid) => { sent.push(jid); return {}; },
    authState: { creds: { me: { id: '1000000000000@s.whatsapp.net' }, account: {} } as never },
  };
  const adapter = new BaileysAdapter({
    config: { ...testConfig(), adapter: 'baileys', ...overrides },
    connectSettleMs: 1,
    ...(limiter ? { rateLimiter: limiter } : {}),
    deps: { makeSocket: () => socket, loadAuth: async () => ({ state: { creds: { me: { id: '6280000000000@s.whatsapp.net' }, account: {} } } as never, saveCreds: async () => {} }) },
  });
  return { adapter, sent };
}

test('adapter sends go through the shared limiter (replies and briefs)', async () => {
  const c = clock();
  const limiter = new SendRateLimiter({ perMinute: 2, minGapMs: 0, maxWaitMs: 1000, now: c.now, sleep: c.sleep });
  const cfg = testConfig();
  const { adapter, sent } = adapterWithSent({ briefRecipient: cfg.ownerJids[0]! }, limiter);
  await adapter.connect(); markOpen(adapter);
  await adapter.sendText(cfg.ownerJids[0]!, 'a');
  await adapter.sendBrief(cfg.ownerJids[0]!, 'b');
  await assert.rejects(adapter.sendText(cfg.ownerJids[0]!, 'c'), /rate limit/);
  assert.equal(sent.length, 2);
  await adapter.disconnect();
});

test('adapter refuses DMs to non-owners and briefs to DMs other than BRIEF_RECIPIENT/owners', async () => {
  const cfg = testConfig();
  const { adapter, sent } = adapterWithSent({ briefRecipient: '1000000000003@s.whatsapp.net' });
  await adapter.connect(); markOpen(adapter);
  await assert.rejects(adapter.sendText('1000000000099@s.whatsapp.net', 'x'), /not in OWNER_JIDS/);
  await assert.rejects(adapter.sendBrief('1000000000099@s.whatsapp.net', 'x'), /neither BRIEF_RECIPIENT nor an owner/);
  await adapter.sendText(cfg.ownerJids[0]!.replace('@', ':7@'), 'device-suffixed owner JID is still the owner');
  await adapter.sendBrief('1000000000003@s.whatsapp.net', 'brief');
  assert.equal(sent.length, 2);
  await adapter.disconnect();
});
