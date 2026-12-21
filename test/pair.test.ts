import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { runPairing, validatePairingCode, pairingTimeoutFrom, renderQr, type PairingCreds, type PairingOptions } from '../src/whatsapp/pair.js';
import type { SocketLike } from '../src/whatsapp/baileys.js';

type FakeSocket = SocketLike & { emitter: EventEmitter; codesRequested: string[]; emit(update: Record<string, unknown>): void; creds(update: Record<string, unknown>): void; ends: number };

function fakePairSocket(creds: PairingCreds = {}): FakeSocket {
  const emitter = new EventEmitter();
  const codesRequested: string[] = [];
  const socket: FakeSocket = {
    emitter,
    codesRequested,
    ends: 0,
    ev: { on: (event, handler) => { emitter.on(event, handler); }, removeAllListeners: () => { emitter.removeAllListeners(); } },
    sendMessage: async () => ({}),
    requestPairingCode: async (phone: string) => { codesRequested.push(phone); return 'ABCD-1234'; },
    end: async () => { socket.ends++; },
    authState: { creds: creds as never },
    emit(update) { emitter.emit('connection.update', update); },
    creds(update) { Object.assign(creds, update); emitter.emit('creds.update', update); },
  };
  return socket;
}

// Factory that hands out a fresh fake socket per call, all sharing one creds object
// (as Baileys does with state.creds).
function fakeFactory(initial: PairingCreds = {}): { creds: PairingCreds; sockets: FakeSocket[]; createSocket: () => Promise<SocketLike> } {
  const creds = initial;
  const sockets: FakeSocket[] = [];
  return { creds, sockets, createSocket: async () => { const s = fakePairSocket(creds); sockets.push(s); return s; } };
}

const tick = (ms = 5): Promise<void> => new Promise((r) => setTimeout(r, ms));
const quiet: Pick<PairingOptions, 'notify' | 'renderQR'> = { notify: () => {}, renderQR: () => {} };
const PAIRED = { me: { id: '1000000000001:1@s.whatsapp.net' }, account: { details: 'x' } };
const close = (statusCode?: number): Record<string, unknown> => ({ connection: 'close', lastDisconnect: { error: statusCode === undefined ? new Error('closed') : { output: { statusCode } } } });

test('validatePairingCode normalizes spaces/+/dashes and rejects short or non-numeric input', () => {
  assert.equal(validatePairingCode(undefined), undefined);
  assert.equal(validatePairingCode('+62 800-0000-1234'), '6280000001234');
  assert.equal(validatePairingCode('6280000001234'), '6280000001234');
  assert.throws(() => validatePairingCode('123'), /international format/i);
  assert.throws(() => validatePairingCode('abcdefghij'), /international format/i);
});

test('pairingTimeoutFrom uses LINK_TIMEOUT_MS and validates it', () => {
  assert.equal(pairingTimeoutFrom({}), 120000);
  assert.equal(pairingTimeoutFrom({ LINK_TIMEOUT_MS: '5000' }), 5000);
  assert.throws(() => pairingTimeoutFrom({ LINK_TIMEOUT_MS: '-1' }), /positive/i);
  assert.throws(() => pairingTimeoutFrom({ LINK_TIMEOUT_MS: 'abc' }), /positive/i);
  assert.throws(() => pairingTimeoutFrom({ LINK_TIMEOUT_MS: '3600000' }), /at most/);
});

test('QR flow: creds.update is saved, 515 restart creates a new socket, open on it links', async () => {
  const f = fakeFactory();
  let saves = 0;
  const notes: string[] = [];
  const rendered: string[] = [];
  const pending = runPairing({ createSocket: f.createSocket, saveCreds: async () => { saves++; }, timeoutMs: 1000, notify: (m) => notes.push(m), renderQR: (q) => rendered.push(q) });
  await tick();
  const first = f.sockets[0]!;
  first.emit({ connection: 'connecting' });
  first.emit({ qr: 'QR-STRING' });
  // phone scanned: Baileys emits creds.update (pair-success), then isNewLogin, then close 515
  first.creds(PAIRED);
  first.emit({ isNewLogin: true, qr: undefined });
  await tick();
  assert.ok(saves >= 1, 'creds.update must be persisted before the restart');
  first.emit(close(515));
  await tick();
  assert.equal(f.sockets.length, 2, 'a new socket is created after restartRequired');
  // stale events from the old socket are ignored
  first.emit({ connection: 'open' });
  f.sockets[1]!.emit({ connection: 'open' });
  assert.deepEqual(await pending, { kind: 'linked', linked: true });
  assert.deepEqual(rendered, ['QR-STRING']);
  assert.equal(f.sockets[1]!.ends, 1, 'final socket is closed after linking');
  const joined = notes.join('\n');
  assert.match(joined, /QR code received/);
  assert.match(joined, /Pairing accepted/);
  assert.match(joined, /Restart required.*515/);
  assert.match(joined, /Linked/);
  assert.equal(joined.includes('QR-STRING'), false, 'stage messages never contain the QR payload');
  assert.equal(joined.includes('1000000000001'), false, 'stage messages never contain the account id');
});

test('pairing-code flow: linked only when registered after the restart', async () => {
  const f = fakeFactory();
  const pending = runPairing({ createSocket: f.createSocket, saveCreds: async () => {}, timeoutMs: 1000, readyTimeoutMs: 500, pairingCode: '1000000000001', ...quiet });
  await tick();
  const first = f.sockets[0]!;
  first.emit({ connection: 'connecting' });
  await tick();
  assert.deepEqual(first.codesRequested, ['1000000000001']);
  first.creds({ registered: true });
  first.creds(PAIRED);
  first.emit(close(515));
  await tick();
  f.sockets[1]!.emit({ connection: 'connecting' });
  await tick();
  assert.deepEqual(f.sockets[1]!.codesRequested, [], 'the code is never requested again after the restart');
  f.sockets[1]!.emit({ connection: 'open' });
  assert.deepEqual(await pending, { kind: 'linked', linked: true });
});

test('open without completed pairing creds is not reported as linked', async () => {
  const f = fakeFactory();
  const pending = runPairing({ createSocket: f.createSocket, saveCreds: async () => {}, timeoutMs: 1000, ...quiet });
  await tick();
  f.sockets[0]!.emit({ connection: 'open' });
  const outcome = await pending;
  assert.equal(outcome.kind, 'error');
  assert.match((outcome as { message: string }).message, /not registered/);
});

test('an already-paired session opening directly is linked', async () => {
  const f = fakeFactory({ ...PAIRED });
  const pending = runPairing({ createSocket: f.createSocket, saveCreds: async () => {}, timeoutMs: 1000, ...quiet });
  await tick();
  f.sockets[0]!.emit({ connection: 'open' });
  assert.deepEqual(await pending, { kind: 'linked', linked: true });
});

test('restarts are bounded by maxRestarts', async () => {
  const f = fakeFactory();
  const pending = runPairing({ createSocket: f.createSocket, saveCreds: async () => {}, timeoutMs: 1000, maxRestarts: 2, ...quiet });
  for (let i = 0; i < 3; i++) {
    await tick();
    f.sockets[i]!.emit(close(515));
  }
  const outcome = await pending;
  assert.equal(outcome.kind, 'error');
  assert.match((outcome as { message: string }).message, /more than 2 times/);
  assert.equal(f.sockets.length, 3);
});

test('a failed creds save stops the flow instead of restarting', async () => {
  const f = fakeFactory();
  const pending = runPairing({ createSocket: f.createSocket, saveCreds: async () => { throw new Error('EACCES'); }, timeoutMs: 1000, ...quiet });
  await tick();
  f.sockets[0]!.creds(PAIRED);
  f.sockets[0]!.emit(close(515));
  const outcome = await pending;
  assert.equal(outcome.kind, 'error');
  assert.match((outcome as { message: string }).message, /Could not save/);
  assert.equal(f.sockets.length, 1);
});

test('runPairing times out with a clear outcome and closes the socket', async () => {
  const f = fakeFactory();
  const outcome = await runPairing({ createSocket: f.createSocket, saveCreds: async () => {}, timeoutMs: 20, ...quiet });
  assert.deepEqual(outcome, { kind: 'timeout' });
  assert.equal(f.sockets[0]!.ends, 1);
});

test('timeout also applies across restarts (total time bound)', async () => {
  const f = fakeFactory();
  const pending = runPairing({ createSocket: f.createSocket, saveCreds: async () => {}, timeoutMs: 60, ...quiet });
  await tick();
  f.sockets[0]!.emit(close(515));
  assert.deepEqual(await pending, { kind: 'timeout' });
  assert.equal(f.sockets.length, 2);
});

test('runPairing can be cancelled via AbortSignal', async () => {
  const f = fakeFactory();
  const controller = new AbortController();
  const pending = runPairing({ createSocket: f.createSocket, saveCreds: async () => {}, timeoutMs: 5000, signal: controller.signal, ...quiet });
  await tick();
  controller.abort();
  assert.deepEqual(await pending, { kind: 'cancelled' });
});

for (const code of [401, 403, 440, 411]) {
  test(`fatal close ${code} stops without creating a new socket`, async () => {
    const f = fakeFactory();
    const pending = runPairing({ createSocket: f.createSocket, saveCreds: async () => {}, timeoutMs: 1000, ...quiet });
    await tick();
    f.sockets[0]!.emit(close(code));
    const outcome = await pending;
    assert.equal(outcome.kind, 'error');
    assert.match((outcome as { message: string }).message, new RegExp(`status ${code}.*rejected`));
    assert.equal(f.sockets.length, 1);
  });
}

test('other closes end the flow without reconnecting', async () => {
  const f = fakeFactory();
  const pending = runPairing({ createSocket: f.createSocket, saveCreds: async () => {}, timeoutMs: 1000, ...quiet });
  await tick();
  f.sockets[0]!.emit(close(408));
  const outcome = await pending;
  assert.equal(outcome.kind, 'error');
  assert.match((outcome as { message: string }).message, /status 408/);
  assert.equal(f.sockets.length, 1);
});

test('an incomplete pairing-code attempt is rolled back; a completed pairing is never touched', async () => {
  const f = fakeFactory();
  let saves = 0;
  const pending = runPairing({ createSocket: f.createSocket, saveCreds: async () => { saves++; }, timeoutMs: 40, readyTimeoutMs: 500, pairingCode: '1000000000001', ...quiet });
  await tick();
  f.sockets[0]!.emit({ connection: 'connecting' });
  await tick();
  f.sockets[0]!.creds({ me: { id: '1000000000001@s.whatsapp.net' }, pairingCode: 'ABCD1234' });
  assert.deepEqual(await pending, { kind: 'timeout' });
  assert.equal(f.creds.me, undefined);
  assert.equal(f.creds.pairingCode, undefined);
  assert.ok(saves >= 2);

  const g = fakeFactory({ ...PAIRED });
  const p2 = runPairing({ createSocket: g.createSocket, saveCreds: async () => {}, timeoutMs: 20, ...quiet });
  assert.deepEqual(await p2, { kind: 'timeout' });
  assert.deepEqual(g.creds.me, PAIRED.me);
});

test('runPairing requests a pairing code when requested and reports fatal close', async () => {
  const f = fakeFactory();
  const pending = runPairing({ createSocket: f.createSocket, saveCreds: async () => {}, timeoutMs: 1000, pairingCode: '6280000001234', ...quiet });
  await tick();
  f.sockets[0]!.emit({ connection: 'connecting' });
  await tick(10);
  f.sockets[0]!.emit(close(401));
  const outcome = await pending;
  assert.equal(outcome.kind, 'error');
  assert.deepEqual(f.sockets[0]!.codesRequested, ['6280000001234']);
});

test('renderQr writes a non-empty block to the given writer without touching stdout', () => {
  let out = '';
  renderQr('test-qr-payload', (chunk) => { out += chunk; }, true);
  assert.ok(out.length > 0);
  assert.equal(out.includes('test-qr-payload'), false);
});

test('pairing code is requested only after the socket is ready, and QR is not rendered', async () => {
  const f = fakeFactory({ ...PAIRED, registered: true });
  const rendered: string[] = [];
  const pending = runPairing({ createSocket: f.createSocket, saveCreds: async () => {}, timeoutMs: 1000, readyTimeoutMs: 500, pairingCode: '6280000001234', notify: () => {}, renderQR: (q) => rendered.push(q) });
  await tick(20);
  const socket = f.sockets[0]!;
  assert.deepEqual(socket.codesRequested, []);
  socket.emit({ connection: 'connecting' });
  await tick(20);
  assert.deepEqual(socket.codesRequested, ['6280000001234']);
  socket.emit({ qr: 'QR' });
  socket.emit({ connection: 'open' });
  assert.deepEqual(await pending, { kind: 'linked', linked: true });
  assert.deepEqual(rendered, []);
});

test('pairing code request also triggers on first qr event', async () => {
  const f = fakeFactory({ ...PAIRED, registered: true });
  const pending = runPairing({ createSocket: f.createSocket, saveCreds: async () => {}, timeoutMs: 1000, readyTimeoutMs: 500, pairingCode: '6280000001234', ...quiet });
  await tick();
  f.sockets[0]!.emit({ qr: 'QR' });
  await tick(20);
  assert.equal(f.sockets[0]!.codesRequested.length, 1);
  f.sockets[0]!.emit({ connection: 'open' });
  await pending;
});

test('pairing code ready timeout yields a clear error without requesting', async () => {
  const f = fakeFactory();
  const outcome = await runPairing({ createSocket: f.createSocket, saveCreds: async () => {}, timeoutMs: 1000, readyTimeoutMs: 30, pairingCode: '6280000001234', ...quiet });
  assert.equal(outcome.kind, 'error');
  assert.match((outcome as { message: string }).message, /not ready/);
  assert.deepEqual(f.sockets[0]!.codesRequested, []);
});

test('pairing code retries once on Connection Closed then succeeds', async () => {
  const f = fakeFactory({ ...PAIRED, registered: true });
  let calls = 0;
  const notes: string[] = [];
  const pending = runPairing({
    createSocket: async () => {
      const s = await f.createSocket() as FakeSocket;
      s.requestPairingCode = async (phone: string) => { calls++; if (calls === 1) throw new Error('Connection Closed'); s.codesRequested.push(phone); return 'ABCD-1234'; };
      return s;
    },
    saveCreds: async () => {}, timeoutMs: 1000, readyTimeoutMs: 500, retryDelayMs: 5, pairingCode: '6280000001234', notify: (m) => notes.push(m), renderQR: () => {},
  });
  await tick();
  f.sockets[0]!.emit({ connection: 'connecting' });
  await tick(50);
  assert.equal(calls, 2);
  assert.equal(notes.filter((n) => /retrying once/.test(n)).length, 1);
  f.sockets[0]!.emit({ connection: 'open' });
  assert.deepEqual(await pending, { kind: 'linked', linked: true });
});

test('pairing code gives up after one retry on Connection Closed', async () => {
  const f = fakeFactory();
  let calls = 0;
  const pending = runPairing({
    createSocket: async () => { const s = await f.createSocket(); s.requestPairingCode = async () => { calls++; throw new Error('Connection Closed'); }; return s; },
    saveCreds: async () => {}, timeoutMs: 1000, readyTimeoutMs: 500, retryDelayMs: 5, pairingCode: '6280000001234', ...quiet,
  });
  await tick();
  f.sockets[0]!.emit({ connection: 'connecting' });
  const outcome = await pending;
  assert.equal(calls, 2);
  assert.equal(outcome.kind, 'error');
  assert.match((outcome as { message: string }).message, /Connection Closed.*one retry/);
});
