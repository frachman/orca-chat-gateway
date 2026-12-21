import test from 'node:test';
import assert from 'node:assert/strict';
import { formatWaVersion, parseWaVersion, resolveWaVersion, waVersionLogMeta } from '../src/whatsapp/waVersion.js';
import { makePairingSocket } from '../src/whatsapp/baileysClient.js';

test('uses the fetched latest version', async () => {
  const r = await resolveWaVersion({ env: {}, fetchLatest: async () => ({ version: [2, 3000, 1059834868] }) });
  assert.deepEqual(r, { version: [2, 3000, 1059834868], source: 'latest' });
  assert.equal(formatWaVersion(r.version), '2.3000.1059834868');
});

test('falls back to bundled default when the fetch fails', async () => {
  const r = await resolveWaVersion({ env: {}, fetchLatest: async () => { throw new Error('net down https://secret'); } });
  assert.deepEqual(r, { source: 'bundled', reason: 'fetch_failed' });
  assert.ok(!JSON.stringify(waVersionLogMeta(r)).includes('secret'));
});

test('falls back on timeout without waiting for the fetch', async () => {
  let aborted = false;
  const started = Date.now();
  const r = await resolveWaVersion({
    env: {}, timeoutMs: 30,
    fetchLatest: (o) => new Promise(() => { o?.signal?.addEventListener('abort', () => { aborted = true; }); }),
  });
  assert.deepEqual(r, { source: 'bundled', reason: 'timeout' });
  assert.ok(Date.now() - started < 2000);
  assert.ok(aborted);
});

test('falls back on malformed response', async () => {
  const r = await resolveWaVersion({ env: {}, fetchLatest: async () => ({ version: 'x' }) });
  assert.deepEqual(r, { source: 'bundled', reason: 'invalid_response' });
});

test('WA_WEB_VERSION override wins and skips the network', async () => {
  const r = await resolveWaVersion({ env: { WA_WEB_VERSION: '2.3000.1' }, fetchLatest: async () => { throw new Error('must not be called'); } });
  assert.deepEqual(r, { version: [2, 3000, 1], source: 'override' });
  assert.deepEqual(parseWaVersion('2,3000,5'), [2, 3000, 5]);
});

test('invalid WA_WEB_VERSION never throws and is reported', async () => {
  assert.throws(() => parseWaVersion('abc'));
  const r = await resolveWaVersion({ env: { WA_WEB_VERSION: '2.3000' }, fetchLatest: async () => { throw new Error('x'); } });
  assert.deepEqual(r, { source: 'bundled', reason: 'invalid_override' });
  const ok = await resolveWaVersion({ env: { WA_WEB_VERSION: 'nope' }, fetchLatest: async () => ({ version: [2, 3000, 9] }) });
  assert.equal(ok.source, 'latest');
  assert.equal(ok.reason, 'invalid_override');
});

test('pairing socket receives the resolved version, and none when bundled', async () => {
  const seen: Array<Record<string, unknown>> = [];
  const mk = (v: [number, number, number] | undefined) => makePairingSocket({} as never, {
    makeSocket: (c) => { seen.push(c); return {} as never; },
    loadAuth: async () => { throw new Error('unused'); },
    resolveVersion: async () => (v ? { version: v, source: 'latest' } : { source: 'bundled', reason: 'timeout' }),
  });
  await mk([2, 3000, 7]);
  await mk(undefined);
  assert.deepEqual(seen[0]?.version, [2, 3000, 7]);
  assert.ok(!('version' in (seen[1] ?? {})));
});

test('buildSocketOptions forwards a resolved version and keeps the fixed, quiet socket profile', async () => {
  const { buildSocketOptions, GATEWAY_BROWSER } = await import('../src/whatsapp/baileysClient.js');
  const { createSilentLogger } = await import('../src/whatsapp/baileys.js');
  const base = { auth: {} as never, logger: createSilentLogger() };
  const withVersion = buildSocketOptions({ ...base, version: [2, 3000, 1234567] });
  assert.deepEqual(withVersion.version, [2, 3000, 1234567]);
  assert.deepEqual(withVersion.browser, GATEWAY_BROWSER);
  assert.equal(withVersion.markOnlineOnConnect, false);
  assert.equal(withVersion.syncFullHistory, false);
  assert.equal('version' in buildSocketOptions(base), false, 'no version -> Baileys default');
  assert.equal('version' in buildSocketOptions({ ...base, version: 'bad' }), false);
  assert.deepEqual(buildSocketOptions(base).browser, buildSocketOptions({ ...base, version: [2, 3000, 1] }).browser);
});
