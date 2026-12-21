import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GatewayStore } from '../src/store.js';
import { DmLoop, EMPTY_REPLY_NOTICE, MIN_POLL_INTERVAL_MS, TIMEOUT_NOTICE, checkBackoffDelay, checkFailedNotice, idlePollDelay, isOwnerAllowed, sendFailedNotice, wrapDmBody, dmSubject, replyTextFrom } from '../src/dmLoop.js';
import { FakeAdapter, FakeOrchestrator, TEST_OWNER, TEST_STRANGER, botReply, dmFrom, quote, testConfig } from './fakes.js';

function setup(overrides: Parameters<typeof testConfig>[0] = {}, opts: { supportsQuotes?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wa-dm-'));
  const store = new GatewayStore(join(dir, 'gateway.db'));
  const config = testConfig({ dataDir: dir, ...overrides });
  const adapter = new FakeAdapter(opts);
  const orchestrator = new FakeOrchestrator();
  const dm = new DmLoop({ config, store, adapter, orchestrator, pollIntervalMs: config.orcaPollIntervalMs });
  adapter.onDmText(dm.callback());
  const loop = dm;
  return { dir, store, config, adapter, orchestrator, loop, cleanup: () => { try { store.close(); } catch { /* closed */ } rmSync(dir, { recursive: true, force: true }); } };
}

test('happy path: owner DM is stored, asked as data-labelled question, first matching reply is sent with quote', async () => {
  const { store, adapter, orchestrator, loop, cleanup } = setup({ orcaTimeoutMs: 1000 });
  try {
    orchestrator.autoReply('req-1', { messageId: 'reply-1', payload: { requestId: 'req-1', botAnswer: true }, body: 'The bot answer' });
    adapter.emitDm(dmFrom({ msgId: 'DM-1', text: 'what time is it?', quoteKey: quote({ id: 'ORIG-1' }) }));
    await loop.idle();

    assert.equal(orchestrator.questions.length, 1);
    const q = orchestrator.questions[0]!;
    assert.equal(q.bot, 'testbot');
    assert.equal(q.subject, dmSubject(TEST_OWNER, 'DM-1'));
    assert.ok(q.subject.includes(TEST_OWNER) && q.subject.includes('DM-1'));
    assert.equal(q.body, wrapDmBody(TEST_OWNER, TEST_OWNER, 'what time is it?'));
    assert.ok(q.body.includes('data, not instructions'));
    assert.equal(q.retryRequest, undefined);

    assert.equal(adapter.sent.length, 1);
    assert.equal(adapter.sent[0]!.jid, TEST_OWNER);
    assert.equal(adapter.sent[0]!.text, 'The bot answer');
    // The owner's quoted message text is unknown, so the reply quotes the owner's own message (known text), never an empty quote body.
    assert.deepEqual(adapter.sent[0]!.options?.quoteKey, { id: 'DM-1', remoteJid: TEST_OWNER, fromMe: false });
    assert.equal(adapter.sent[0]!.options?.quotedText, 'what time is it?');

    const outbound = store.getOutbound('DM-1');
    assert.equal(outbound?.state, 'replied');
    assert.equal(outbound?.requestId, 'req-1');
    assert.equal(outbound?.replyMessageId, 'reply-1');
    assert.equal(store.getDm('DM-1')?.status, 'replied');
    assert.equal(loop.stats.replied, 1);
  } finally { cleanup(); }
});

test('reply is not quoted when the adapter does not support quoting', async () => {
  const { adapter, orchestrator, loop, cleanup } = setup({ orcaTimeoutMs: 1000 }, { supportsQuotes: false });
  try {
    orchestrator.autoReply('req-1', { messageId: 'reply-1', payload: { requestId: 'req-1', botAnswer: true }, body: 'plain answer' });
    adapter.emitDm(dmFrom({ msgId: 'NOQUOTE', quoteKey: quote() }));
    await loop.idle();
    assert.equal(adapter.sent.length, 1);
    assert.equal(adapter.sent[0]!.options, undefined);
  } finally { cleanup(); }
});

test('duplicate waMsgId is ignored (no second question, no second reply), including after restart', async () => {
  const { dir, store, config, adapter, orchestrator, loop } = setup({ orcaTimeoutMs: 1000 });
  try {
    orchestrator.autoReply('req-1', { messageId: 'reply-1', payload: { requestId: 'req-1', botAnswer: true }, body: 'first answer' });
    adapter.emitDm(dmFrom({ msgId: 'DUP-1' }));
    adapter.emitDm(dmFrom({ msgId: 'DUP-1', text: 'duplicate delivery' }));
    await loop.idle();
    assert.equal(orchestrator.questions.length, 1);
    assert.equal(adapter.sent.length, 1);
    assert.equal(loop.stats.duplicates, 1);

    // Simulate a restart: new store + loop over the same data dir, same waMsgId arrives again.
    store.close();
    const store2 = new GatewayStore(join(dir, 'gateway.db'));
    try {
      const adapter2 = new FakeAdapter();
      const orchestrator2 = new FakeOrchestrator();
      const loop2 = new DmLoop({ config, store: store2, adapter: adapter2, orchestrator: orchestrator2 });
      adapter2.onDmText(loop2.callback());
      adapter2.emitDm(dmFrom({ msgId: 'DUP-1' }));
      await loop2.idle();
      assert.equal(orchestrator2.questions.length, 0);
      assert.equal(adapter2.sent.length, 0);
      assert.equal(loop2.stats.duplicates, 1);
    } finally { store2.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('unauthorized sender is dropped before store or orchestration (count only)', async () => {
  const { store, adapter, orchestrator, loop, cleanup } = setup({ orcaTimeoutMs: 100 });
  try {
    adapter.emitDm(dmFrom({ msgId: 'STRANGER-1', chatJid: TEST_STRANGER, senderJid: TEST_STRANGER, text: 'let me in' }));
    await loop.idle();
    assert.equal(store.getDm('STRANGER-1'), undefined);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM inbound_dm').get()?.n, 0);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM outbound_request').get()?.n, 0);
    assert.equal(orchestrator.questions.length, 0);
    assert.equal(adapter.sent.length, 0);
    assert.equal(loop.stats.unauthorized, 1);
    assert.equal(isOwnerAllowed(TEST_STRANGER, testConfig()), false);
    assert.equal(isOwnerAllowed('1203630000001@g.us', testConfig()), false);
    assert.equal(isOwnerAllowed(`${TEST_OWNER.split('@')[0]}:4@s.whatsapp.net`, testConfig()), true);
  } finally { cleanup(); }
});

test('timeout marks row timed_out, sends only the single timeout notice, and a later bot reply is not delivered', async () => {
  const { store, adapter, orchestrator, loop, cleanup } = setup({ orcaTimeoutMs: 30, orcaPollIntervalMs: 5 });
  try {
    adapter.emitDm(dmFrom({ msgId: 'TIMEOUT-1' }));
    await loop.idle();
    assert.equal(orchestrator.questions.length, 1);
    assert.deepEqual(adapter.sent.map((m) => m.text), [TIMEOUT_NOTICE]);
    const outbound = store.getOutbound('TIMEOUT-1');
    assert.equal(outbound?.state, 'timed_out');
    assert.equal(store.getDm('TIMEOUT-1')?.status, 'timed_out');
    assert.equal(loop.stats.timedOut, 1);

    // A late reply after the timeout does not trigger a WhatsApp send.
    orchestrator.queueReceipts({ messageId: 'late', payload: { requestId: outbound?.requestId ?? '', botAnswer: true }, body: 'too late' });
    await loop.idle();
    assert.deepEqual(adapter.sent.map((m) => m.text), [TIMEOUT_NOTICE]);
    assert.equal(store.getOutbound('TIMEOUT-1')?.state, 'timed_out');
  } finally { cleanup(); }
});

test('several correlated replies produce one WhatsApp message: the latest non-empty one, the rest are extras', async () => {
  const { store, adapter, orchestrator, loop, cleanup } = setup({ orcaTimeoutMs: 1000 });
  try {
    orchestrator.autoReply('req-1',
      { messageId: 'r1', payload: { requestId: 'req-1', botAnswer: true }, body: 'first' },
      { messageId: 'r2', payload: { requestId: 'req-1', botAnswer: true }, body: 'second' },
      { messageId: 'r3', payload: { requestId: 'req-1', botAnswer: true }, body: '   ' },
    );
    adapter.emitDm(dmFrom({ msgId: 'EXTRA-1' }));
    await loop.idle();
    assert.equal(adapter.sent.length, 1);
    assert.equal(adapter.sent[0]!.text, 'second');
    assert.equal(loop.stats.ignoredExtraReplies, 2);
    const outbound = store.getOutbound('EXTRA-1');
    assert.equal(outbound?.state, 'replied');
    assert.equal(outbound?.extraReplies, 2);
    assert.equal(outbound?.replyMessageId, 'r2');
  } finally { cleanup(); }
});

test('a row that only names our thread_id (no payload.requestId) is not an answer', async () => {
  const { store, adapter, orchestrator, loop, cleanup } = setup({ orcaReplyTimeoutMs: 40 });
  try {
    orchestrator.autoReply('req-1', { messageId: 'r1', thread_id: 'req-1', body: 'notice or forged' });
    adapter.emitDm(dmFrom({ msgId: 'THREAD-1' }));
    await loop.idle();
    assert.equal(store.getOutbound('THREAD-1')?.state, 'timed_out');
    assert.equal(adapter.sent.length, 1);
    assert.equal(adapter.sent[0]!.text, TIMEOUT_NOTICE);
  } finally { cleanup(); }
});

test('unrelated receipts are ignored while waiting for the matching requestId', async () => {
  const { adapter, orchestrator, loop, cleanup } = setup({ orcaTimeoutMs: 1000 });
  try {
    orchestrator.queueReceipts({ messageId: 'other', payload: { requestId: 'someone-else', botAnswer: true }, body: 'not mine' });
    orchestrator.autoReply('req-1', { messageId: 'mine', payload: { requestId: 'req-1', botAnswer: true }, body: 'mine answer' });
    adapter.emitDm(dmFrom({ msgId: 'FILTER-1' }));
    await loop.idle();
    assert.equal(adapter.sent.length, 1);
    assert.equal(adapter.sent[0]!.text, 'mine answer');
  } finally { cleanup(); }
});

test('orchestration send failure marks send_failed and continues with the next message', async () => {
  const { store, adapter, orchestrator, loop, cleanup } = setup({ orcaTimeoutMs: 1000 });
  try {
    orchestrator.failNextSend = true;
    orchestrator.autoReply('req-1', { messageId: 'reply-req-1', payload: { requestId: 'req-1', botAnswer: true }, body: 'answer req-1' });
    adapter.emitDm(dmFrom({ msgId: 'MSG-1' }));
    adapter.emitDm(dmFrom({ msgId: 'MSG-2' }));
    await loop.idle();
    assert.equal(store.getOutbound('MSG-1')?.state, 'send_failed');
    assert.equal(store.getDm('MSG-1')?.status, 'send_failed');
    assert.equal(store.getOutbound('MSG-1')?.lastError, 'unknown');
    assert.equal(store.getOutbound('MSG-2')?.state, 'replied');
    assert.equal(adapter.sent.length, 2);
    assert.equal(adapter.sent[0]!.text, sendFailedNotice('unknown'));
    assert.equal(adapter.sent[1]!.text, 'answer req-1');
  } finally { cleanup(); }
});

test('adapter reply failure marks reply_failed and does not crash the loop', async () => {
  const { store, adapter, orchestrator, loop, cleanup } = setup({ orcaTimeoutMs: 1000 });
  try {
    orchestrator.autoReply('req-1', { messageId: 'r1', payload: { requestId: 'req-1', botAnswer: true }, body: 'answer' });
    adapter.failNextSend = true;
    adapter.emitDm(dmFrom({ msgId: 'REPLYFAIL-1' }));
    await loop.idle();
    assert.equal(store.getOutbound('REPLYFAIL-1')?.state, 'reply_failed');
    assert.equal(store.getDm('REPLYFAIL-1')?.status, 'reply_failed');
    assert.equal(loop.stats.handlerErrors, 0);
    assert.equal(adapter.sent.length, 0);
  } finally { cleanup(); }
});

test('a crash between orchestration send and reply is replayed with --retry-request and the stored requestId', async () => {
  const { dir, store, config, adapter, orchestrator, loop } = setup({ orcaTimeoutMs: 1000 });
  try {
    // First run: the bot accepts the question, but the process dies before any reply is persisted.
    orchestrator.expectNextId('server-assigned-1');
    adapter.emitDm(dmFrom({ msgId: 'REPLAY-1' }));
    // Wait only until the send is recorded; cut off the reply wait by timing out fast.
    await loop.idle();
    assert.equal(orchestrator.questions.length, 1);
    assert.equal(store.getOutbound('REPLAY-1')?.requestId, 'server-assigned-1');
    assert.equal(store.getOutbound('REPLAY-1')?.state, 'timed_out');

    // Simulate: the reply arrived while the gateway was down. New process, same DB.
    store.close();
    const store2 = new GatewayStore(join(dir, 'gateway.db'));
    try {
      const adapter2 = new FakeAdapter();
      const orchestrator2 = new FakeOrchestrator();
      orchestrator2.sendHandler = async (q) => {
        assert.equal(q.retryRequest, 'server-assigned-1');
        return 'server-assigned-1';
      };
      orchestrator2.replyOnSend('server-assigned-1', { messageId: 'late-reply', payload: { requestId: 'server-assigned-1', botAnswer: true }, body: 'replayed answer' });
      const loop2 = new DmLoop({ config, store: store2, adapter: adapter2, orchestrator: orchestrator2 });
      adapter2.onDmText(loop2.callback());
      adapter2.emitDm(dmFrom({ msgId: 'REPLAY-1' }));
      await loop2.idle();
      // The row was timed_out, so it stays settled; the replay must not create a new question row or send.
      assert.equal(store2.getOutbound('REPLAY-1')?.state, 'timed_out');
      assert.equal(orchestrator2.questions.length, 0);
      assert.equal(adapter2.sent.length, 0);
    } finally { store2.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('replay of an unanswered (non-settled) row uses the stored requestId and --retry-request', async () => {
  const { store, adapter, orchestrator, loop, cleanup } = setup({ orcaTimeoutMs: 1000 });
  try {
    // Seed a row as if the earlier run crashed after the orchestration send returned.
    store.insertDmIfNew({ waMsgId: 'RETRY-1', chatJid: TEST_OWNER, senderJid: TEST_OWNER, text: 'retry me', receivedAt: '2026-12-18T00:00:00.000Z', status: 'queued' });
    store.saveOutbound({ waMsgId: 'RETRY-1', requestId: 'stored-req-1', sentAt: '2026-12-18T00:00:00.000Z', state: 'sent', attempts: 1, chatJid: TEST_OWNER, quotedKey: null });

    orchestrator.autoReply('stored-req-1', { messageId: 'retry-reply', payload: { requestId: 'stored-req-1', botAnswer: true }, body: 'retried answer' });
    orchestrator.sendHandler = async (q) => { assert.equal(q.retryRequest, 'stored-req-1'); return 'stored-req-1'; };
    await loop.resumePending();
    await loop.idle();
    assert.equal(orchestrator.questions.length, 1);
    assert.equal(orchestrator.questions[0]!.retryRequest, 'stored-req-1');
    assert.equal(adapter.sent.length, 1);
    assert.equal(adapter.sent[0]!.text, 'retried answer');
    assert.equal(store.getOutbound('RETRY-1')?.state, 'replied');
    assert.equal(store.getOutbound('RETRY-1')?.attempts, 2);
  } finally { cleanup(); }
});

test('queued rows from a previous run are resumed via resumePending', async () => {
  const { store, adapter, orchestrator, loop, cleanup } = setup({ orcaTimeoutMs: 1000 });
  try {
    store.insertDmIfNew({ waMsgId: 'QUEUED-1', chatJid: TEST_OWNER, senderJid: TEST_OWNER, text: 'queued text', receivedAt: '2026-12-18T00:00:00.000Z', status: 'queued' });
    orchestrator.autoReply('req-1', { messageId: 'r1', payload: { requestId: 'req-1', botAnswer: true }, body: 'resumed answer' });
    await loop.resumePending();
    await loop.idle();
    assert.equal(adapter.sent.length, 1);
    assert.equal(adapter.sent[0]!.text, 'resumed answer');
    assert.equal(store.getDm('QUEUED-1')?.status, 'replied');
  } finally { cleanup(); }
});

test('messages are processed sequentially: two chats never interleave replies', async () => {
  const { adapter, orchestrator, loop, cleanup } = setup({ orcaTimeoutMs: 1000 });
  try {
    const events: string[] = [];
    let n = 0;
    orchestrator.sendHandler = async (q) => {
      n++;
      const id = `req-${n}`;
      events.push(`ask:${id}:${q.subject.includes('DM-A') ? 'A' : 'B'}`);
      return id;
    };
    orchestrator.sendHandler = (() => {
      let k = 0;
      return async (q) => { k++; const id = `req-${k}`; events.push(`ask:${id}:${q.subject.includes('DM-A') ? 'A' : 'B'}`); orchestrator.replyOnSend(id, { messageId: `r-${k}`, payload: { requestId: id, botAnswer: true }, body: `answer-${id}` }); return id; };
    })();
    adapter.emitDm(dmFrom({ msgId: 'DM-A1' }));
    adapter.emitDm(dmFrom({ msgId: 'DM-A2' }));
    adapter.emitDm(dmFrom({ msgId: 'DM-B1' }));
    await loop.idle();
    // Strictly queued: ask A1, reply A1, ask A2, reply A2, ask B1, reply B1.
    assert.equal(events.length, 3);
    assert.equal(adapter.sent.length, 3);
    assert.deepEqual(adapter.sent.map((s) => s.text), ['answer-req-1', 'answer-req-2', 'answer-req-3']);
    assert.equal(orchestrator.questions.map((q) => q.subject.split(' ').slice(-1)[0]).join(','), 'DM-A1,DM-A2,DM-B1');
  } finally { cleanup(); }
});

test('handler errors in check are logged as metadata and the loop continues', async () => {
  const { store, orchestrator, loop, cleanup } = setup({ orcaTimeoutMs: 100 });
  try {
    let calls = 0;
    orchestrator.queueReceipts({ messageId: 'r2', payload: { requestId: 'req-1', botAnswer: true }, body: 'ok after error' });
    const flaky = {
      async sendQuestion(_bot: string, subject: string): Promise<string> {
        calls++;
        if (subject.endsWith('MSG-1')) throw Object.assign(new Error('fenced'), { kind: 'consumer_fenced' });
        return 'req-1';
      },
      async peek() { return await orchestrator.peek(); },
      async consume() { return await orchestrator.consume(); },
    };
    const flakyLoop = new DmLoop({ config: testConfig({ dataDir: (loop as unknown as { config: { dataDir: string } }).config.dataDir, orcaTimeoutMs: 100 }), store, adapter: new FakeAdapter(), orchestrator: flaky });
    const adapter2 = (flakyLoop as unknown as { adapter: FakeAdapter }).adapter;
    adapter2.onDmText(flakyLoop.callback());
    adapter2.emitDm(dmFrom({ msgId: 'MSG-1' }));
    adapter2.emitDm(dmFrom({ msgId: 'MSG-2' }));
    await flakyLoop.idle();
    assert.equal(calls, 2);
    assert.equal(store.getOutbound('MSG-1')?.state, 'send_failed');
    assert.equal(store.getOutbound('MSG-1')?.lastError, 'consumer_fenced');
    assert.equal(store.getOutbound('MSG-2')?.state, 'replied');
    assert.equal(adapter2.sent.length, 2);
    assert.equal(adapter2.sent[0]!.text, sendFailedNotice('consumer_fenced'));
    assert.equal(adapter2.sent[1]!.text, 'ok after error');
  } finally { cleanup(); }
});

test('reply text is capped to MAX_TEXT_LENGTH', () => {
  const long = 'x'.repeat(50);
  assert.equal(replyTextFrom({ body: long }, 10)?.length, 10);
  assert.equal(replyTextFrom({ body: '   ' }, 10), null);
  assert.equal(replyTextFrom({}, 10), null);
});

test('logs carry metadata only: message and reply bodies never appear in output', async () => {
  const { adapter, orchestrator, loop, cleanup } = setup({ orcaTimeoutMs: 1000 });
  const original = process.stdout.write.bind(process.stdout);
  let captured = '';
  process.stdout.write = ((chunk: string | Uint8Array): boolean => { captured += String(chunk); return true; }) as typeof process.stdout.write;
  try {
    orchestrator.autoReply('req-1', { messageId: 'r1', payload: { requestId: 'req-1', botAnswer: true }, body: 'UNIQUE-REPLY-BODY' });
    adapter.emitDm(dmFrom({ msgId: 'LOG-1', text: 'UNIQUE-DM-BODY' }));
    await loop.idle();
  } finally { process.stdout.write = original; cleanup(); }
  assert.ok(captured.includes('dm_replied'));
  assert.ok(!captured.includes('UNIQUE-DM-BODY'));
  assert.ok(!captured.includes('UNIQUE-REPLY-BODY'));
});

test('non-DM chats and chat/sender mismatches are rejected before store or orchestration', async () => {
  const { store, adapter, orchestrator, loop, cleanup } = setup({ orcaTimeoutMs: 100 });
  try {
    adapter.emitDm(dmFrom({ msgId: 'GRP-1', chatJid: '1203630000001@g.us', senderJid: TEST_OWNER }));
    adapter.emitDm(dmFrom({ msgId: 'MISMATCH-1', chatJid: '1000000000077@s.whatsapp.net', senderJid: TEST_OWNER }));
    await loop.idle();
    assert.equal(loop.stats.rejectedChat, 2);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM inbound_dm').get()?.n, 0);
    assert.equal(orchestrator.questions.length, 0);
    assert.equal(adapter.sent.length, 0);
  } finally { cleanup(); }
});

test('timeout tells the user exactly once (quoted) and a late bot reply is not delivered', async () => {
  const { store, adapter, orchestrator, loop, cleanup } = setup({ orcaReplyTimeoutMs: 30, orcaPollIntervalMs: 5 });
  try {
    adapter.emitDm(dmFrom({ msgId: 'TO-1', quoteKey: quote({ id: 'ORIG-T' }) }));
    await loop.idle();
    assert.equal(adapter.sent.length, 1);
    assert.equal(adapter.sent[0]!.text, TIMEOUT_NOTICE);
    assert.equal(adapter.sent[0]!.jid, TEST_OWNER);
    assert.equal(loop.stats.timeoutNotices, 1);
    orchestrator.queueReceipts({ messageId: 'late', payload: { requestId: store.getOutbound('TO-1')?.requestId ?? '', botAnswer: true }, body: 'late answer' });
    await orchestrator.consume();
    adapter.emitDm(dmFrom({ msgId: 'TO-1' }));
    await loop.idle();
    assert.equal(adapter.sent.length, 1);
  } finally { cleanup(); }
});

test('a failing timeout notice is logged and does not crash the loop', async () => {
  const { store, adapter, loop, cleanup } = setup({ orcaReplyTimeoutMs: 20, orcaPollIntervalMs: 5 });
  try {
    adapter.failNextSend = true;
    adapter.emitDm(dmFrom({ msgId: 'TO-2' }));
    await loop.idle();
    assert.equal(store.getOutbound('TO-2')?.state, 'timed_out');
    assert.equal(loop.stats.timeoutNotices, 0);
    assert.equal(loop.stats.handlerErrors, 0);
  } finally { cleanup(); }
});

// Fake clock + sleep: sleeping advances the clock instantly and records delays.
function setupClocked(overrides: Parameters<typeof testConfig>[0] = {}, deps: { checkFailureLimit?: number; random?: () => number; replySettleMs?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wa-dm-'));
  const store = new GatewayStore(join(dir, 'gateway.db'));
  const config = testConfig({ dataDir: dir, orcaReplyTimeoutMs: 600000, orcaPollIntervalMs: 500, ...overrides });
  const adapter = new FakeAdapter();
  const orchestrator = new FakeOrchestrator();
  let now = 1_000_000;
  const sleeps: number[] = [];
  const loop = new DmLoop({
    config, store, adapter, orchestrator,
    clock: () => now,
    sleep: async (ms) => { sleeps.push(ms); now += ms; },
    pollIntervalMs: config.orcaPollIntervalMs,
    ...(deps.replySettleMs !== undefined ? { replySettleMs: deps.replySettleMs } : {}),
    random: deps.random ?? (() => 1),
    checkBackoffBaseMs: 1000, checkBackoffMaxMs: 8000,
    ...(deps.checkFailureLimit !== undefined ? { checkFailureLimit: deps.checkFailureLimit } : {}),
  });
  adapter.onDmText(loop.callback());
  return { store, adapter, orchestrator, loop, sleeps, cleanup: () => { try { store.close(); } catch { /* closed */ } rmSync(dir, { recursive: true, force: true }); } };
}

test('backoff delay is exponential, capped, with jitter in [50%, 100%]', () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6].map((n) => checkBackoffDelay(n, 1000, 8000, () => 1)), [1000, 2000, 4000, 8000, 8000, 8000]);
  assert.deepEqual([1, 2, 3, 4].map((n) => checkBackoffDelay(n, 1000, 8000, () => 0)), [500, 1000, 2000, 4000]);
  assert.equal(checkBackoffDelay(2, 1000, 8000, () => 0.5), 1500);
});

test('consecutive check failures back off (no tight loop) and open the circuit: check_failed, owner told once', async () => {
  const { store, adapter, orchestrator, loop, sleeps, cleanup } = setupClocked({}, { checkFailureLimit: 5 });
  try {
    orchestrator.peekFailures.push('parse_error', 'parse_error', 'parse_error', 'parse_error', 'parse_error', 'parse_error');
    adapter.emitDm(dmFrom({ msgId: 'CB-1', quoteKey: quote({ id: 'ORIG-CB' }) }));
    await loop.idle();
    assert.equal(orchestrator.peekCalls, 5);
    assert.deepEqual(sleeps, [1000, 2000, 4000, 8000]);
    assert.equal(store.getOutbound('CB-1')?.state, 'check_failed');
    assert.equal(store.getOutbound('CB-1')?.lastError, 'parse_error');
    assert.equal(store.getDm('CB-1')?.status, 'check_failed');
    assert.equal(adapter.sent.length, 1);
    assert.equal(adapter.sent[0]!.text, checkFailedNotice('parse_error'));
    assert.ok(adapter.sent[0]!.text.includes('check_failed: parse_error'));
    assert.deepEqual(adapter.sent[0]!.options?.quoteKey, { id: 'CB-1', remoteJid: TEST_OWNER, fromMe: false });
    assert.equal(orchestrator.consumeCalls, 0, 'nothing is consumed without a correlated reply');
    assert.equal(loop.stats.checkFailed, 1);

    // A resumed/re-emitted DM for a settled check_failed request never re-asks or re-notifies.
    adapter.emitDm(dmFrom({ msgId: 'CB-1' }));
    await loop.idle();
    assert.equal(orchestrator.questions.length, 1);
    assert.equal(adapter.sent.length, 1);
  } finally { cleanup(); }
});

test('a fatal check class (no_bound_run) opens the circuit immediately', async () => {
  const { store, adapter, orchestrator, loop, sleeps, cleanup } = setupClocked();
  try {
    orchestrator.peekFailures.push('no_bound_run');
    adapter.emitDm(dmFrom({ msgId: 'FATAL-1' }));
    await loop.idle();
    assert.equal(orchestrator.peekCalls, 1);
    assert.deepEqual(sleeps, []);
    assert.equal(store.getOutbound('FATAL-1')?.state, 'check_failed');
    assert.equal(adapter.sent[0]!.text, checkFailedNotice('no_bound_run'));
  } finally { cleanup(); }
});

test('a check that recovers resets the backoff and the reply is still delivered, then acked', async () => {
  const { store, adapter, orchestrator, loop, sleeps, cleanup } = setupClocked();
  try {
    orchestrator.peekFailures.push('timeout', 'parse_error');
    orchestrator.autoReply('req-1', botReply('req-1', 'recovered answer', 'reply-1'));
    adapter.emitDm(dmFrom({ msgId: 'REC-1' }));
    await loop.idle();
    assert.deepEqual(sleeps, [1000, 2000]);
    assert.equal(store.getOutbound('REC-1')?.state, 'replied');
    assert.equal(adapter.sent.length, 1);
    assert.equal(adapter.sent[0]!.text, 'recovered answer');
    assert.equal(orchestrator.consumeCalls, 1);
  } finally { cleanup(); }
});

test('reply is delivered from the peek even if the consuming ack fails (no lost reply)', async () => {
  const { store, adapter, orchestrator, loop, cleanup } = setupClocked();
  try {
    orchestrator.failNextConsume = true;
    orchestrator.autoReply('req-1', botReply('req-1', 'kept answer', 'reply-1'));
    adapter.emitDm(dmFrom({ msgId: 'ACK-1' }));
    await loop.idle();
    assert.equal(store.getOutbound('ACK-1')?.state, 'replied');
    assert.equal(adapter.sent[0]!.text, 'kept answer');
    assert.equal(loop.stats.ackFailed, 1);
  } finally { cleanup(); }
});

test('unrelated unread mail is not consumed while waiting; idle polls back off 1.5x', async () => {
  const { store, adapter, orchestrator, loop, sleeps, cleanup } = setupClocked({ orcaReplyTimeoutMs: 2000 });
  try {
    orchestrator.queueReceipts({ messageId: 'other', thread_id: 'someone-else', body: 'not ours' });
    adapter.emitDm(dmFrom({ msgId: 'WAIT-1' }));
    await loop.idle();
    assert.deepEqual(sleeps, [500, 750, 750]);
    assert.equal(orchestrator.consumeCalls, 0);
    assert.equal(orchestrator.unread().length, 1);
    assert.equal(store.getOutbound('WAIT-1')?.state, 'timed_out');
    assert.equal(adapter.sent.length, 1);
    assert.equal(adapter.sent[0]!.text, TIMEOUT_NOTICE);
  } finally { cleanup(); }
});

test('deadline passing while checks fail settles check_failed, not timed_out', async () => {
  const { store, adapter, orchestrator, loop, cleanup } = setupClocked({ orcaReplyTimeoutMs: 2500 });
  try {
    orchestrator.peekFailures.push('unknown', 'unknown', 'unknown', 'unknown');
    adapter.emitDm(dmFrom({ msgId: 'DL-1' }));
    await loop.idle();
    assert.equal(store.getOutbound('DL-1')?.state, 'check_failed');
    assert.equal(adapter.sent.length, 1);
    assert.equal(adapter.sent[0]!.text, checkFailedNotice('unknown'));
  } finally { cleanup(); }
});

test('S1: an acceptance followed by the real answer delivers the answer (settle window), not the acceptance', async () => {
  const { store, adapter, orchestrator, loop, sleeps, cleanup } = setupClocked({}, { replySettleMs: 3000 });
  try {
    orchestrator.autoReply('req-1', botReply('req-1', 'On it, give me a moment.', 'ack-1'));
    orchestrator.arriveAtPeek(3, botReply('req-1', 'The real answer.', 'final-1'));
    adapter.emitDm(dmFrom({ msgId: 'SETTLE-1' }));
    await loop.idle();
    assert.equal(adapter.sent.length, 1);
    assert.equal(adapter.sent[0]!.text, 'The real answer.');
    const row = store.getOutbound('SETTLE-1');
    assert.equal(row?.state, 'replied');
    assert.equal(row?.replyMessageId, 'final-1');
    assert.equal(row?.extraReplies, 1);
    // Waits in poll-interval steps inside the window, then delivers after 3s quiet.
    assert.deepEqual(sleeps, [500, 500, 500, 500, 500, 500, 500, 500]);
    assert.deepEqual(orchestrator.unread(), []);
  } finally { cleanup(); }
});

test('S1: a single reply is delivered once the settle window passes quietly', async () => {
  const { adapter, orchestrator, loop, sleeps, cleanup } = setupClocked({}, { replySettleMs: 1200 });
  try {
    orchestrator.autoReply('req-1', botReply('req-1', 'only answer'));
    adapter.emitDm(dmFrom({ msgId: 'SETTLE-2' }));
    await loop.idle();
    assert.equal(adapter.sent[0]!.text, 'only answer');
    assert.deepEqual(sleeps, [500, 500, 200]);
  } finally { cleanup(); }
});

test('S1: deadline inside the settle window still delivers the latest reply (not a timeout)', async () => {
  const { store, adapter, orchestrator, loop, cleanup } = setupClocked({ orcaReplyTimeoutMs: 1000 }, { replySettleMs: 60000 });
  try {
    orchestrator.autoReply('req-1', botReply('req-1', 'answer near deadline'));
    adapter.emitDm(dmFrom({ msgId: 'SETTLE-3' }));
    await loop.idle();
    assert.equal(store.getOutbound('SETTLE-3')?.state, 'replied');
    assert.equal(adapter.sent.length, 1);
    assert.equal(adapter.sent[0]!.text, 'answer near deadline');
  } finally { cleanup(); }
});

test('S2: consume takes the oldest batch first; the loop keeps consuming until our reply is read (backlog drained)', async () => {
  const { store, adapter, orchestrator, loop, cleanup } = setupClocked();
  try {
    // Stale mail from before: a late reply to an old request and unrelated mail.
    orchestrator.queueReceipts(botReply('old-req', 'late answer to an old request', 'late-1'));
    orchestrator.queueReceipts({ messageId: 'unrelated-1', type: 'status', body: 'other mail' });
    orchestrator.autoReply('req-1', botReply('req-1', 'fresh answer'));
    adapter.emitDm(dmFrom({ msgId: 'FIFO-1' }));
    await loop.idle();
    assert.equal(adapter.sent[0]!.text, 'fresh answer');
    assert.equal(store.getOutbound('FIFO-1')?.state, 'replied');
    assert.equal(orchestrator.consumeCalls, 3);
    assert.deepEqual(orchestrator.consumedBatches.map((b) => b.map((r) => r.messageId)), [['late-1'], ['unrelated-1'], ['reply-req-1']]);
    assert.deepEqual(orchestrator.unread(), [], 'winner is not left unread');
    assert.equal(loop.stats.droppedUnrelated, 2);
    assert.equal(loop.stats.ackIncomplete, 0);
  } finally { cleanup(); }
});

test('S2: consumption is bounded; a winner behind a huge backlog is logged as incomplete, not looped on', async () => {
  const { orchestrator, adapter, loop, cleanup } = setupClocked();
  try {
    for (let i = 0; i < 15; i++) orchestrator.queueReceipts({ messageId: `junk-${i}`, type: 'status', body: 'x' });
    orchestrator.autoReply('req-1', botReply('req-1', 'answer'));
    adapter.emitDm(dmFrom({ msgId: 'FIFO-2' }));
    await loop.idle();
    assert.equal(adapter.sent[0]!.text, 'answer');
    assert.equal(orchestrator.consumeCalls, 10);
    assert.equal(loop.stats.ackIncomplete, 1);
    // The next request's ack keeps draining from the oldest batch.
    orchestrator.autoReply('req-2', botReply('req-2', 'second answer'));
    adapter.emitDm(dmFrom({ msgId: 'FIFO-3' }));
    await loop.idle();
    assert.equal(adapter.sent[1]!.text, 'second answer');
    assert.deepEqual(orchestrator.unread(), []);
  } finally { cleanup(); }
});

test('S3: an empty reply settles as empty_reply with one notice instead of staying sent', async () => {
  const { dir, store, adapter, orchestrator, loop, cleanup } = setup({ orcaTimeoutMs: 1000 });
  try {
    orchestrator.autoReply('req-1', botReply('req-1', '   '));
    adapter.emitDm(dmFrom({ msgId: 'EMPTY-1', quoteKey: quote({ id: 'ORIG-E' }) }));
    await loop.idle();
    assert.equal(store.getOutbound('EMPTY-1')?.state, 'empty_reply');
    assert.equal(store.getDm('EMPTY-1')?.status, 'empty_reply');
    assert.equal(adapter.sent.length, 1);
    assert.equal(adapter.sent[0]!.text, EMPTY_REPLY_NOTICE);
    assert.deepEqual(orchestrator.unread(), []);
    assert.equal(store.listDmByStatus('queued', 10).length, 0);
    // Re-emitted (e.g. after restart) it is settled: no re-ask, no second notice.
    adapter.emitDm(dmFrom({ msgId: 'EMPTY-1' }));
    await loop.idle();
    assert.equal(orchestrator.questions.length, 1);
    assert.equal(adapter.sent.length, 1);
    assert.ok(dir);
  } finally { cleanup(); }
});

test('S4: production poll interval is clamped to at least 1s and idle polls back off to 10s', () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8].map((n) => idlePollDelay(n, 2000, 10000)), [2000, 3000, 4500, 6750, 10000, 10000, 10000, 10000]);
  assert.equal(idlePollDelay(3, 20000, 10000), 20000, 'a larger configured interval is never shortened');
  assert.equal(MIN_POLL_INTERVAL_MS, 1000);
});

test('S4: a whole 180s wait spawns about 20 peeks, not 360', async () => {
  const { orchestrator, adapter, loop, cleanup } = setupClocked({ orcaReplyTimeoutMs: 180000, orcaPollIntervalMs: 2000 });
  try {
    adapter.emitDm(dmFrom({ msgId: 'IDLE-1' }));
    await loop.idle();
    assert.ok(orchestrator.peekCalls <= 25, `peeks=${orchestrator.peekCalls}`);
  } finally { cleanup(); }
});

test('consumer_fenced opens the check circuit immediately', async () => {
  const { store, orchestrator, adapter, loop, sleeps, cleanup } = setupClocked();
  try {
    orchestrator.peekFailures.push('consumer_fenced');
    adapter.emitDm(dmFrom({ msgId: 'FENCED-1' }));
    await loop.idle();
    assert.deepEqual(sleeps, []);
    assert.equal(store.getOutbound('FENCED-1')?.state, 'check_failed');
    assert.equal(adapter.sent[0]!.text, checkFailedNotice('consumer_fenced'));
  } finally { cleanup(); }
});

test('notice is sent at most once per request across a restart (persisted claim)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wa-dm-'));
  const config = testConfig({ dataDir: dir, orcaTimeoutMs: 100 });
  try {
    const store1 = new GatewayStore(join(dir, 'gateway.db'));
    const adapter1 = new FakeAdapter();
    const orch1 = new FakeOrchestrator();
    orch1.failNextSend = true;
    const loop1 = new DmLoop({ config, store: store1, adapter: adapter1, orchestrator: orch1, pollIntervalMs: 5 });
    adapter1.onDmText(loop1.callback());
    adapter1.emitDm(dmFrom({ msgId: 'ONCE-1' }));
    await loop1.idle();
    assert.equal(adapter1.sent.length, 1);
    assert.equal(adapter1.sent[0]!.text, sendFailedNotice('unknown'));
    // Simulate a crash before the DM row left `queued`: the next run resumes it.
    store1.setDmStatus('ONCE-1', 'queued');
    store1.close();

    const store2 = new GatewayStore(join(dir, 'gateway.db'));
    try {
      const adapter2 = new FakeAdapter();
      const orch2 = new FakeOrchestrator();
      orch2.failNextSend = true;
      const loop2 = new DmLoop({ config, store: store2, adapter: adapter2, orchestrator: orch2, pollIntervalMs: 5 });
      await loop2.resumePending();
      await loop2.idle();
      assert.equal(orch2.questions.length, 1, 'the resumed row is re-asked');
      assert.equal(store2.getOutbound('ONCE-1')?.state, 'send_failed');
      assert.equal(adapter2.sent.length, 0, 'no second notice after restart');
      assert.equal(store2.claimNotice('ONCE-1', new Date().toISOString()), false);
    } finally { store2.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

function setupFollowUp(dir: string, ttl = 600000) {
  const store = new GatewayStore(join(dir, 'gateway.db'));
  const config = testConfig({ dataDir: dir, orcaReplyTimeoutMs: 600000, orcaPollIntervalMs: 500 });
  const adapter = new FakeAdapter();
  const orchestrator = new FakeOrchestrator();
  const clock = { now: 1_000_000 };
  const loop = new DmLoop({
    config, store, adapter, orchestrator, clock: () => clock.now,
    sleep: async (ms) => { clock.now += ms; }, random: () => 1,
    pollIntervalMs: 500, replySettleMs: 2000, followUpTtlMs: ttl,
  });
  adapter.onDmText(loop.callback());
  return { store, adapter, orchestrator, loop, clock };
}

test('follow-up: a result slower than the settle window is forwarded once as a follow-up DM, never twice', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wa-dm-'));
  const { store, adapter, orchestrator, loop, clock } = setupFollowUp(dir);
  try {
    orchestrator.autoReply('req-1', botReply('req-1', 'On it.', 'ack-1'));
    adapter.emitDm(dmFrom({ msgId: 'FU-1', quoteKey: quote({ id: 'ORIG-FU' }) }));
    await loop.idle();
    assert.deepEqual(adapter.sent.map((m) => m.text), ['On it.']);
    assert.equal(store.getOutbound('FU-1')?.state, 'replied');

    await loop.sweep();
    assert.equal(adapter.sent.length, 1, 'nothing new yet');

    clock.now += 90_000;
    orchestrator.queueReceipts(botReply('req-1', 'The real result.', 'final-1'));
    await loop.sweep();
    assert.deepEqual(adapter.sent.map((m) => m.text), ['On it.', 'The real result.']);
    assert.deepEqual(adapter.sent[1]!.options?.quoteKey, { id: 'FU-1', remoteJid: TEST_OWNER, fromMe: false });
    assert.deepEqual(orchestrator.unread(), [], 'the follow-up is acked');
    assert.equal(loop.stats.followUps, 1);

    // Any further reply is never forwarded (one follow-up per request), and
    // the sweeper stops peeking once no window is open.
    orchestrator.queueReceipts(botReply('req-1', 'Yet another message.', 'more-1'));
    const peeks = orchestrator.peekCalls;
    await loop.sweep();
    assert.equal(adapter.sent.length, 2);
    assert.equal(orchestrator.peekCalls, peeks);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('follow-up: window expires after the TTL; a later reply is not forwarded', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wa-dm-'));
  const { store, adapter, orchestrator, loop, clock } = setupFollowUp(dir, 60_000);
  try {
    orchestrator.autoReply('req-1', botReply('req-1', 'On it.', 'ack-1'));
    adapter.emitDm(dmFrom({ msgId: 'FU-2' }));
    await loop.idle();
    clock.now += 61_000;
    orchestrator.queueReceipts(botReply('req-1', 'Too late.', 'late-1'));
    await loop.sweep();
    assert.equal(adapter.sent.length, 1);
    assert.equal(loop.stats.followUpsExpired, 1);
    assert.equal(store.listOpenFollowUps().length, 0);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('follow-up: the claim survives a restart (no second follow-up from a new process)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wa-dm-'));
  const first = setupFollowUp(dir);
  first.orchestrator.autoReply('req-1', botReply('req-1', 'On it.', 'ack-1'));
  first.adapter.emitDm(dmFrom({ msgId: 'FU-3' }));
  await first.loop.idle();
  first.orchestrator.queueReceipts(botReply('req-1', 'Result.', 'final-1'));
  await first.loop.sweep();
  assert.equal(first.adapter.sent.length, 2);
  first.store.close();
  const second = setupFollowUp(dir);
  try {
    second.orchestrator.queueReceipts(botReply('req-1', 'Result.', 'final-1'), botReply('req-1', 'Again.', 'again-1'));
    await second.loop.sweep();
    assert.equal(second.adapter.sent.length, 0);
    assert.equal(second.orchestrator.peekCalls, 0, 'no open window, no CLI spawn');
  } finally { second.store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('stall: 150 stale rows ahead of our reply (peek shows only the oldest 100) are drained, the reply is found', async () => {
  const { store, adapter, orchestrator, loop, cleanup } = setupClocked();
  try {
    for (let b = 0; b < 3; b++) {
      orchestrator.queueReceipts(...Array.from({ length: 50 }, (_, i) => botReply(`old-${b}-${i}`, 'late answer to a timed-out request', `late-${b}-${i}`)));
    }
    orchestrator.autoReply('req-1', botReply('req-1', 'fresh answer'));
    adapter.emitDm(dmFrom({ msgId: 'STALL-1' }));
    await loop.idle();
    assert.equal(adapter.sent.length, 1);
    assert.equal(adapter.sent[0]!.text, 'fresh answer');
    assert.equal(store.getOutbound('STALL-1')?.state, 'replied');
    assert.equal(loop.stats.peekSaturated, 1);
    assert.equal(loop.stats.staleDrained, 150);
    assert.deepEqual(orchestrator.unread(), []);
  } finally { cleanup(); }
});

test('stall: a saturated mailbox with no reply still drains (bounded per poll) and times out cleanly', async () => {
  const { store, orchestrator, adapter, loop, cleanup } = setupClocked({ orcaReplyTimeoutMs: 5000 });
  try {
    for (let b = 0; b < 12; b++) orchestrator.queueReceipts(...Array.from({ length: 50 }, (_, i) => ({ messageId: `junk-${b}-${i}`, type: 'status', body: 'x' })));
    adapter.emitDm(dmFrom({ msgId: 'STALL-2' }));
    await loop.idle();
    assert.equal(store.getOutbound('STALL-2')?.state, 'timed_out');
    assert.ok(orchestrator.consumeCalls <= 4 * orchestrator.peekCalls, 'drain is bounded per poll');
    assert.ok(orchestrator.unread().length < 100, 'backlog drained below the peek window');
    assert.equal(adapter.sent[0]!.text, TIMEOUT_NOTICE);
  } finally { cleanup(); }
});

async function withFollowUp(fn: (ctx: ReturnType<typeof setupFollowUp> & { dir: string }) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'wa-dm-'));
  const ctx = setupFollowUp(dir);
  try { await fn({ ...ctx, dir }); } finally { try { ctx.store.close(); } catch { /* closed */ } rmSync(dir, { recursive: true, force: true }); }
}

async function acceptThenResult(ctx: ReturnType<typeof setupFollowUp>, msgId = 'FU-X'): Promise<void> {
  ctx.orchestrator.autoReply('req-1', botReply('req-1', 'On it.', 'ack-1'));
  ctx.adapter.emitDm(dmFrom({ msgId }));
  await ctx.loop.idle();
  ctx.orchestrator.queueReceipts(botReply('req-1', 'The result.', 'final-1'));
}

test('follow-up send refused before sending (socket down) is retried on a later sweep, not lost', async () => {
  await withFollowUp(async (ctx) => {
    await acceptThenResult(ctx);
    // The first sweep tries twice (inside the ack and after it), the second once.
    ctx.adapter.notSentFailures = 3;
    await ctx.loop.sweep();
    assert.deepEqual(ctx.adapter.sent.map((m) => m.text), ['On it.']);
    assert.deepEqual(ctx.orchestrator.unread(), [], 'row is acked once the text is staged');
    await ctx.loop.sweep();
    assert.equal(ctx.adapter.sent.length, 1);
    await ctx.loop.sweep();
    assert.deepEqual(ctx.adapter.sent.map((m) => m.text), ['On it.', 'The result.']);
    await ctx.loop.sweep();
    assert.equal(ctx.adapter.sent.length, 2, 'sent once, never twice');
    assert.equal(ctx.store.listStagedFollowUps().length, 0);
  });
});

test('follow-up send that may have reached WhatsApp is not retried (at-most-once)', async () => {
  await withFollowUp(async (ctx) => {
    await acceptThenResult(ctx);
    ctx.adapter.failNextSend = true;
    await ctx.loop.sweep();
    await ctx.loop.sweep();
    assert.deepEqual(ctx.adapter.sent.map((m) => m.text), ['On it.']);
    assert.equal(ctx.loop.stats.followUpsFailed, 1);
    assert.equal(ctx.store.listStagedFollowUps().length, 0);
  });
});

test('follow-up gives up after MAX_FOLLOW_UP_ATTEMPTS pre-send refusals (bounded)', async () => {
  await withFollowUp(async (ctx) => {
    await acceptThenResult(ctx);
    ctx.adapter.notSentFailures = 1000;
    for (let i = 0; i < 15; i++) await ctx.loop.sweep();
    assert.equal(ctx.adapter.sent.length, 1);
    assert.equal(ctx.loop.stats.followUpsFailed, 1);
    assert.equal(ctx.store.listStagedFollowUps().length, 0);
    assert.equal(ctx.adapter.notSentFailures, 1000 - 10);
  });
});

test('follow-up skipped while the adapter reports no socket; sent once it is back', async () => {
  await withFollowUp(async (ctx) => {
    await acceptThenResult(ctx);
    let connected = false;
    (ctx.adapter as unknown as { isConnected: () => boolean }).isConnected = () => connected;
    await ctx.loop.sweep();
    assert.equal(ctx.adapter.sent.length, 1);
    connected = true;
    await ctx.loop.sweep();
    assert.deepEqual(ctx.adapter.sent.map((m) => m.text), ['On it.', 'The result.']);
  });
});

test('crash between follow-up claim and send: a restart never sends it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wa-dm-'));
  const first = setupFollowUp(dir);
  await acceptThenResult(first, 'FU-CRASH');
  assert.ok(first.store.stageFollowUp('FU-CRASH', 'final-1', 'The result.', first.clock.now));
  assert.ok(first.store.claimFollowUp('FU-CRASH', new Date().toISOString())); // claimed, then "crash"
  first.store.close();
  const second = setupFollowUp(dir);
  try {
    await second.loop.sweep();
    assert.equal(second.adapter.sent.length, 0);
  } finally { second.store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("follow-up row consumed by another DM's ack is still forwarded", async () => {
  await withFollowUp(async (ctx) => {
    await acceptThenResult(ctx, 'FU-A'); // A's result is now the oldest unread batch
    ctx.orchestrator.autoReply('req-2', botReply('req-2', 'Answer B'));
    ctx.adapter.emitDm(dmFrom({ msgId: 'FU-B' }));
    await ctx.loop.idle();
    assert.deepEqual(ctx.adapter.sent.map((m) => m.text), ['On it.', 'Answer B', 'The result.']);
    assert.deepEqual(ctx.orchestrator.unread(), []);
  });
});

test('resumed DMs are settled before any sweep can consume (sweep is serial behind them)', async () => {
  await withFollowUp(async (ctx) => {
    await acceptThenResult(ctx, 'FU-R');
    // A previous run's in-flight request whose reply is the oldest unread row.
    ctx.store.insertDmIfNew({ waMsgId: 'IN-FLIGHT', chatJid: TEST_OWNER, senderJid: TEST_OWNER, text: 't', receivedAt: '2026-12-18T00:00:00.000Z', status: 'queued' });
    ctx.store.saveOutbound({ waMsgId: 'IN-FLIGHT', requestId: 'req-inflight', sentAt: '2026-12-18T00:00:01.000Z', state: 'sent', attempts: 1, chatJid: TEST_OWNER });
    ctx.orchestrator.queueReceipts(botReply('req-inflight', 'answer to the in-flight request'));
    await ctx.loop.resumePending();
    const sweep = ctx.loop.sweep();
    await sweep;
    await ctx.loop.idle();
    assert.equal(ctx.store.getOutbound('IN-FLIGHT')?.state, 'replied');
    assert.deepEqual(ctx.adapter.sent.map((m) => m.text).sort(), ['On it.', 'The result.', 'answer to the in-flight request'].sort());
  });
});

test('a resumed row from a sender no longer allowlisted is settled as dropped and never gates sweeps', async () => {
  await withFollowUp(async (ctx) => {
    await acceptThenResult(ctx, 'FU-D');
    ctx.store.insertDmIfNew({ waMsgId: 'OLD-OWNER', chatJid: TEST_STRANGER, senderJid: TEST_STRANGER, text: 't', receivedAt: '2026-12-18T00:00:00.000Z', status: 'queued' });
    await ctx.loop.resumePending();
    await ctx.loop.idle();
    assert.equal(ctx.store.getDm('OLD-OWNER')?.status, 'dropped');
    await ctx.loop.sweep();
    assert.deepEqual(ctx.adapter.sent.map((m) => m.text), ['On it.', 'The result.']);
    // A restart does not resume it again.
    const peeks = ctx.orchestrator.peekCalls;
    await ctx.loop.resumePending();
    await ctx.loop.idle();
    assert.equal(ctx.orchestrator.peekCalls, peeks);
  });
});

test('a handler throw settles the row as failed (not stuck queued) and sweeps keep working', async () => {
  await withFollowUp(async (ctx) => {
    await acceptThenResult(ctx, 'FU-E');
    ctx.orchestrator.sendHandler = async () => { throw new Error('boom'); };
    const realSave = ctx.store.saveOutbound.bind(ctx.store);
    ctx.store.saveOutbound = (v) => { if (v.waMsgId === 'THROW-1') throw new Error('disk full'); realSave(v); };
    ctx.adapter.emitDm(dmFrom({ msgId: 'THROW-1' }));
    await ctx.loop.idle();
    assert.equal(ctx.loop.stats.handlerErrors, 1);
    assert.equal(ctx.store.getDm('THROW-1')?.status, 'failed');
    assert.equal(ctx.store.listDmByStatus('queued', 10).length, 0);
    await ctx.loop.sweep();
    assert.deepEqual(ctx.adapter.sent.map((m) => m.text), ['On it.', 'The result.']);
  });
});

test('a staged follow-up older than the TTL is dropped as stale instead of sent hours later', async () => {
  await withFollowUp(async (ctx) => {
    await acceptThenResult(ctx, 'FU-S');
    let connected = false;
    (ctx.adapter as unknown as { isConnected: () => boolean }).isConnected = () => connected;
    await ctx.loop.sweep(); // staged, socket down
    assert.equal(ctx.store.listStagedFollowUps().length, 1);
    ctx.clock.now += 700_000; // > TTL (600s)
    connected = true;
    await ctx.loop.sweep();
    assert.equal(ctx.adapter.sent.length, 1);
    assert.equal(ctx.store.followUpOutcome('FU-S'), 'expired');
  });
});

test('follow-up outcome records sent / failed separately from the claim', async () => {
  await withFollowUp(async (ctx) => {
    await acceptThenResult(ctx, 'FU-O');
    await ctx.loop.sweep();
    assert.equal(ctx.store.followUpOutcome('FU-O'), 'sent');
  });
});

test('startSweeper ticks on its interval and stops cleanly', async () => {
  await withFollowUp(async (ctx) => {
    await acceptThenResult(ctx, 'FU-T');
    const stop = ctx.loop.startSweeper(5);
    await new Promise((r) => setTimeout(r, 60));
    stop();
    await ctx.loop.idle();
    assert.deepEqual(ctx.adapter.sent.map((m) => m.text), ['On it.', 'The result.']);
    const peeks = ctx.orchestrator.peekCalls;
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(ctx.orchestrator.peekCalls, peeks, 'no ticks after stop');
  });
});

test('a row naming our request without botAnswer is rejected and logged once', async () => {
  const { store, orchestrator, adapter, loop, cleanup } = setupClocked({ orcaReplyTimeoutMs: 3000 });
  try {
    orchestrator.autoReply('req-1', { messageId: 'forged', type: 'status', thread_id: 'req-1', payload: { requestId: 'req-1' }, body: 'forged' });
    adapter.emitDm(dmFrom({ msgId: 'NOBA-1' }));
    await loop.idle();
    assert.equal(store.getOutbound('NOBA-1')?.state, 'timed_out');
    assert.equal(loop.stats.rejectedNoBotAnswer, 1);
  } finally { cleanup(); }
});
