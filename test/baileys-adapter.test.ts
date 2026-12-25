import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { BaileysAdapter, backoffDelay, createSilentLogger, disconnectStatus, isFatalDisconnect, type SocketLike } from '../src/whatsapp/baileys.js';
import type { GatewayConfig } from '../src/config.js';

const config: GatewayConfig = {
  botName: 'orca', ownerJids: ['6280000001234@s.whatsapp.net'], groups: [{ name: 'Team', jid: '1203630000000@g.us' }],
  timezone: 'Asia/Jakarta', rawRetentionDays: 14, digestRetentionDays: 90,
  outboxDir: './wa-outbox', dataDir: '/tmp/wa-test-data', authDir: '/tmp/wa-test-data/auth',
  briefRecipient: '', briefGroupAllowlist: [], groupReplyAllowlist: [], groupReplyMaxPerWindow: 3, briefMaxAgeHours: 6, digestHours: 24, outboxPollMs: 60000,
  maxTextLength: 4000, dmRatePerMinute: 5, orcaTimeoutMs: 30000, orcaReplyTimeoutMs: 180000, orcaCliPath: 'orca', orcaPollIntervalMs: 2000, orcaReplySettleMs: 10000, orcaFollowUpTtlMs: 600000, adapter: 'baileys',
};

interface FakeSocket extends SocketLike {
  emitter: EventEmitter;
  sent: { jid: string; content: { text: string }; options?: { quoted?: unknown } }[];
  emitConnection(update: Record<string, unknown>): void;
  emitUpsert(upsert: Record<string, unknown>): void;
  authState: { creds: { me: { id: string }; account?: unknown } };
}

function makeFakeSocket(): FakeSocket {
  const emitter = new EventEmitter();
  const sent: FakeSocket['sent'] = [];
  const socket: FakeSocket = {
    emitter,
    sent,
    authState: { creds: { me: { id: '6280000000000@s.whatsapp.net' }, account: {} } },
    ev: {
      on: (event, handler) => { emitter.on(event, handler); },
      removeAllListeners: () => { emitter.removeAllListeners(); },
    },
    sendMessage: async (jid, content, options) => { sent.push({ jid, content, ...(options ? { options } : {}) }); return { key: { id: 'sent' } }; },
    requestPairingCode: async () => 'ABCD-1234',
    end: async () => {},
    emitConnection: (update) => { emitter.emit('connection.update', update); },
    emitUpsert: (upsert) => { emitter.emit('messages.upsert', upsert); },
  };
  return socket;
}

function adapterWithSocket(): { adapter: BaileysAdapter; socket: FakeSocket; saved: () => number } {
  const socket = makeFakeSocket();
  let saveCount = 0;
  const adapter = new BaileysAdapter({
    config,
    reconnectBaseMs: 5,
    connectSettleMs: 5,
    deps: {
      makeSocket: () => socket,
      loadAuth: async () => ({ state: { creds: { me: { id: '6280000000000@s.whatsapp.net' }, account: {} } } as never, saveCreds: async () => { saveCount++; } }),
    },
  });
  return { adapter, socket, saved: () => saveCount };
}

// Fake sockets never emit connection 'open'; mark the adapter connected for send tests.
function markOpen(adapter: BaileysAdapter): void { (adapter as unknown as { socketOpen: boolean }).socketOpen = true; }
const flush = () => new Promise((resolve) => setTimeout(resolve, 15));

test('DM from owner is delivered; DM from stranger is dropped before handler; duplicate message ids still reach the handler for store idempotency', async () => {
  const { adapter, socket } = adapterWithSocket();
  const dm: unknown[] = [];
  const group: unknown[] = [];
  adapter.onDmText((m) => dm.push(m));
  adapter.onGroupText((m) => group.push(m));
  await adapter.connect();
  socket.emitUpsert({ type: 'notify', messages: [
    { key: { id: 'A', remoteJid: '6280000001234@s.whatsapp.net', fromMe: false }, message: { conversation: 'hi' }, messageTimestamp: 1700000000 },
    { key: { id: 'B', remoteJid: '6289999999999@s.whatsapp.net', fromMe: false }, message: { conversation: 'stranger' }, messageTimestamp: 1700000000 },
    { key: { id: 'A', remoteJid: '6280000001234@s.whatsapp.net', fromMe: false }, message: { conversation: 'hi duplicate' }, messageTimestamp: 1700000000 },
  ] });
  await flush();
  assert.equal(dm.length, 2);
  assert.deepEqual(dm.map((m) => (m as { msgId: string }).msgId), ['A', 'A']);
  assert.equal(adapter.stats.dropped, 1);
  assert.equal(group.length, 0);
});

test('allowlisted group text is delivered to group handler only; non-allowlisted group dropped', async () => {
  const { adapter, socket } = adapterWithSocket();
  const dm: unknown[] = [];
  const group: unknown[] = [];
  adapter.onDmText((m) => dm.push(m));
  adapter.onGroupText((m) => group.push(m));
  await adapter.connect(); markOpen(adapter);
  socket.emitUpsert({ type: 'notify', messages: [
    { key: { id: 'G1', remoteJid: '1203630000000@g.us', fromMe: false, participant: '6280000001234@s.whatsapp.net' }, message: { conversation: 'allowed group' } },
    { key: { id: 'G2', remoteJid: '9999999999@g.us', fromMe: false, participant: '6280000001234@s.whatsapp.net' }, message: { conversation: 'other group' } },
  ] });
  await flush();
  assert.equal(group.length, 1);
  assert.equal(dm.length, 0);
  assert.equal(adapter.stats.dropped, 1);
});

test('sendText refuses any group JID, broadcast or newsletter JID (defensive)', async () => {
  const { adapter, socket } = adapterWithSocket();
  await adapter.connect();
  await assert.rejects(() => adapter.sendText('1203630000000@g.us', 'no'), /group JID/i);
  await assert.rejects(() => adapter.sendText('123@newsletter', 'no'), /newsletter|broadcast/i);
  await assert.rejects(() => adapter.sendText('status@broadcast', 'no'), /newsletter|broadcast/i);
  assert.equal(socket.sent.length, 0);
});

test('sendText with the socket present but not open throws NotSentError and never reaches sendMessage', async () => {
  const { adapter, socket } = adapterWithSocket();
  await adapter.connect();
  assert.equal(adapter.isConnected(), false);
  await assert.rejects(adapter.sendText('6280000001234@s.whatsapp.net', 'x'), (e: unknown) => (e as { name?: string }).name === 'NotSentError');
  assert.equal(socket.sent.length, 0);
});

test('sendText quotes the stored original message via quoteKey and only messages the given JID', async () => {
  const { adapter, socket } = adapterWithSocket();
  await adapter.connect(); markOpen(adapter);
  await adapter.sendText('6280000001234@s.whatsapp.net', 'reply text', { quoteKey: { id: 'ORIG', remoteJid: '6280000001234@s.whatsapp.net', participant: '6280000001234@s.whatsapp.net' } });
  assert.equal(socket.sent.length, 1);
  assert.equal(socket.sent[0]?.content.text, 'reply text');
  assert.deepEqual(socket.sent[0]?.options?.quoted, { key: { id: 'ORIG', remoteJid: '6280000001234@s.whatsapp.net', participant: '6280000001234@s.whatsapp.net' }, message: { conversation: '' } });
});

test('creds.update triggers saveCreds; connection open emits status and close with fatal code does not reconnect', async () => {
  const { adapter, socket, saved } = adapterWithSocket();
  const statuses: string[] = [];
  adapter.onStatus((s) => statuses.push(s));
  await adapter.connect();
  socket.emitter.emit('creds.update', {});
  await flush();
  assert.equal(saved(), 1);
  socket.emitConnection({ connection: 'open' });
  await flush();
  assert.ok(statuses.includes('open'));
  socket.emitConnection({ connection: 'close', lastDisconnect: { error: { output: { statusCode: 401 } } } });
  await flush();
  assert.ok(statuses.includes('closed') === false); // closed comes from disconnect(), not a fatal error
  assert.equal(isFatalDisconnect(401), true);
});

test('non-fatal close schedules reconnect with backoff and makes a new socket', async () => {
  let made = 0;
  const sockets: FakeSocket[] = [];
  const adapter = new BaileysAdapter({
    config, reconnectBaseMs: 1, connectSettleMs: 5,
    deps: {
      makeSocket: () => { made++; const s = makeFakeSocket(); sockets.push(s); return s; },
      loadAuth: async () => ({ state: { creds: { me: { id: '6280000000000@s.whatsapp.net' }, account: {} } } as never, saveCreds: async () => {} }),
    },
  });
  await adapter.connect();
  sockets[0]?.emitConnection({ connection: 'close', lastDisconnect: { error: { output: { statusCode: 428 } } } });
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.ok(made >= 2, `expected a reconnect socket, made=${made}`);
  await adapter.disconnect();
});

test('disconnect stops reconnects and is idempotent', async () => {
  const { adapter } = adapterWithSocket();
  await adapter.connect(); markOpen(adapter);
  await adapter.disconnect();
  await adapter.disconnect();
});

test('silent logger never forwards any argument', () => {
  const logger = createSilentLogger();
  assert.equal(logger.level, 'silent');
  const child = logger.child({ foo: 'bar' });
  child.info('PRIVATE BODY');
  child.error('secret');
});

test('backoff and disconnect helpers', () => {
  assert.equal(backoffDelay(0, 1000, () => 0), 1000);
  assert.equal(backoffDelay(1, 1000, () => 0), 2000);
  assert.equal(backoffDelay(1, 1000, () => 1), 2500);
  assert.ok(backoffDelay(10, 1000) <= 30000 * 1.25);
  for (let i = 0; i < 20; i++) { const d = backoffDelay(2, 1000); assert.ok(d >= 4000 && d <= 5000); }
  assert.equal(disconnectStatus({ output: { statusCode: 401 } }), 401);
  assert.equal(disconnectStatus(undefined), undefined);
  assert.equal(isFatalDisconnect(440), true);
  assert.equal(isFatalDisconnect(428), false);
});

test('sendText allows a group JID only when it is in the brief group allowlist', async () => {
  const { adapter, socket } = adapterWithSocket();
  await adapter.connect(); markOpen(adapter);
  adapter.configureBriefSends(['1203630000009@g.us']);
  await assert.rejects(() => adapter.sendText('1203630000009@g.us', 'brief'), /group JID/i);
  assert.equal(socket.sent.length, 0);
  await adapter.sendBrief('1203630000009@g.us', 'brief');
  assert.equal(socket.sent.length, 1);
  await assert.rejects(() => adapter.sendBrief('1203630000000@g.us', 'monitored group'), /BRIEF_GROUP_ALLOWLIST/i);
  assert.equal(socket.sent.length, 1);
});

test('listGroups is read-only, sorted and needs an open socket', async () => {
  const { adapter, socket } = adapterWithSocket();
  await assert.rejects(() => adapter.listGroups(), /not connected/i);
  await adapter.connect();
  socket.groupFetchAllParticipating = async () => ({
    '1203630000002@g.us': { id: '1203630000002@g.us', subject: 'Second' },
    '1203630000001@g.us': { id: '1203630000001@g.us', subject: 'First' },
  });
  assert.deepEqual(await adapter.listGroups(), [
    { jid: '1203630000001@g.us', subject: 'First' }, { jid: '1203630000002@g.us', subject: 'Second' },
  ]);
  assert.equal(socket.sent.length, 0);
});

function reconnectingAdapter(options: { maxConsecutiveReconnects?: number; maxQuickReconnectsPerWindow?: number; unlinked?: boolean } = {}): { adapter: BaileysAdapter; sockets: FakeSocket[]; statuses: string[] } {
  const sockets: FakeSocket[] = [];
  const statuses: string[] = [];
  const adapter = new BaileysAdapter({
    config, reconnectBaseMs: 1, connectSettleMs: 5,
    ...(options.maxConsecutiveReconnects !== undefined ? { maxConsecutiveReconnects: options.maxConsecutiveReconnects } : {}),
    ...(options.maxQuickReconnectsPerWindow !== undefined ? { maxQuickReconnectsPerWindow: options.maxQuickReconnectsPerWindow } : {}),
    deps: {
      makeSocket: () => { const s = makeFakeSocket(); if (options.unlinked) s.authState = { creds: {} } as never; sockets.push(s); return s; },
      loadAuth: async () => ({ state: { creds: { me: { id: '6280000000000@s.whatsapp.net' }, account: {} } } as never, saveCreds: async () => {} }),
    },
  });
  adapter.onStatus((s) => statuses.push(s));
  return { adapter, sockets, statuses };
}

for (const code of [401, 403, 440, 411]) {
  test(`fatal close ${code} halts the adapter permanently (no reconnect, connect refuses)`, async () => {
    const { adapter, sockets, statuses } = reconnectingAdapter();
    await adapter.connect();
    sockets[0]!.emitConnection({ connection: 'close', lastDisconnect: { error: { output: { statusCode: code } } } });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(sockets.length, 1);
    assert.equal(adapter.haltReason(), `fatal_${code}`);
    assert.ok(statuses.includes('halted'));
    await assert.rejects(adapter.connect(), /halted/);
    assert.equal(sockets.length, 1);
  });
}

test('an unlinked session never reconnects (no registration loop outside link)', async () => {
  const { adapter, sockets } = reconnectingAdapter({ unlinked: true });
  await adapter.connect();
  sockets[0]!.emitConnection({ connection: 'close', lastDisconnect: { error: { output: { statusCode: 408 } } } });
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(sockets.length, 1);
  assert.equal(adapter.haltReason(), 'not_linked');
});

test('a non-transient close halts after the quick phase', async () => {
  const { adapter, sockets } = reconnectingAdapter({ maxConsecutiveReconnects: 3 });
  await adapter.connect();
  for (let i = 0; i < 10; i++) {
    sockets.at(-1)!.emitConnection({ connection: 'close', lastDisconnect: { error: { output: { statusCode: 500 } } } });
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.equal(sockets.length, 4, 'initial socket + 3 reconnects');
  assert.equal(adapter.haltReason(), 'reconnect_limit');
});

test('quick reconnects are capped per 24 hours even when connections open in between', async () => {
  const { adapter, sockets } = reconnectingAdapter({ maxConsecutiveReconnects: 100, maxQuickReconnectsPerWindow: 2 });
  await adapter.connect();
  for (let i = 0; i < 5; i++) {
    sockets.at(-1)!.emitConnection({ connection: 'open' });
    sockets.at(-1)!.emitConnection({ connection: 'close', lastDisconnect: { error: { output: { statusCode: 515 } } } });
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.equal(sockets.length, 3);
  assert.equal(adapter.haltReason(), 'reconnect_limit');
});

test('open/close flapping with a non-transient code halts at the consecutive cap', async () => {
  const sockets: FakeSocket[] = [];
  const adapter = new BaileysAdapter({
    config, reconnectBaseMs: 1, connectSettleMs: 5, stableOpenMs: 60_000,
    deps: {
      makeSocket: () => { const s = makeFakeSocket(); sockets.push(s); return s; },
      loadAuth: async () => ({ state: { creds: { me: { id: '6280000000000@s.whatsapp.net' }, account: {} } } as never, saveCreds: async () => {} }),
    },
  });
  await adapter.connect();
  for (let i = 0; i < 30 && !adapter.haltReason(); i++) {
    const s = sockets.at(-1)!;
    s.emitConnection({ connection: 'open' });
    s.emitConnection({ connection: 'close', lastDisconnect: { error: { output: { statusCode: 500 } } } });
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.equal(adapter.haltReason(), 'reconnect_limit');
  assert.equal(sockets.length, 9, 'initial socket + 8 consecutive reconnects, not ~50');
});

test('a connection that stayed open for stableOpenMs resets the backoff', async () => {
  let t = 0;
  const sockets: FakeSocket[] = [];
  const adapter = new BaileysAdapter({
    config, reconnectBaseMs: 1, connectSettleMs: 5, stableOpenMs: 60_000, maxConsecutiveReconnects: 2, now: () => t,
    deps: {
      makeSocket: () => { const s = makeFakeSocket(); sockets.push(s); return s; },
      loadAuth: async () => ({ state: { creds: { me: { id: '6280000000000@s.whatsapp.net' }, account: {} } } as never, saveCreds: async () => {} }),
    },
  });
  await adapter.connect();
  for (let i = 0; i < 4; i++) {
    const s = sockets.at(-1)!;
    s.emitConnection({ connection: 'open' });
    t += 61_000; // stayed open long enough
    s.emitConnection({ connection: 'close', lastDisconnect: { error: { output: { statusCode: 428 } } } });
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.equal(adapter.haltReason(), null);
  assert.equal(sockets.length, 5);
  await adapter.disconnect();
});

for (const [name, creds] of [
  ['missing creds', undefined],
  ['no me', {}],
  ['half-paired (me without account, killed pairing-code link)', { me: { id: '6280000000000@s.whatsapp.net' }, pairingCode: 'ABCD1234' }],
] as const) {
  test(`connect refuses and never creates a socket with ${name}`, async () => {
    let made = 0;
    const adapter = new BaileysAdapter({
      config, reconnectBaseMs: 1, connectSettleMs: 5,
      deps: {
        makeSocket: () => { made++; return makeFakeSocket(); },
        loadAuth: async () => ({ state: (creds === undefined ? {} : { creds }) as never, saveCreds: async () => {} }),
      },
    });
    await assert.rejects(adapter.connect(), /run `link` first/);
    assert.equal(made, 0);
    assert.equal(adapter.haltReason(), 'not_linked');
    await assert.rejects(adapter.connect(), /halted/);
    assert.equal(made, 0);
  });
}

test('isConnected is true only between connection open and close (not while a socket is still connecting)', async () => {
  const { adapter, socket } = adapterWithSocket();
  await adapter.connect();
  assert.equal(adapter.isConnected(), false, 'socket created but not open yet');
  socket.emitConnection({ connection: 'open' });
  await flush();
  assert.equal(adapter.isConnected(), true);
  socket.emitConnection({ connection: 'close', lastDisconnect: { error: { output: { statusCode: 428 } } } });
  await flush();
  assert.equal(adapter.isConnected(), false);
  await adapter.disconnect();
});
