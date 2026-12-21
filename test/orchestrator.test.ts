import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OrcaOrchestrator, OrcaError, classifyOrcaCode, correlate, parseCheckOutput, type RunResult } from '../src/orca/orchestrator.js';
import {
  CHECK_CONCISE_WITH_PAYLOAD, CHECK_EMPTY_CONCISE, CHECK_EMPTY_FULL, CHECK_TEXT_NO_MESSAGES, QUESTION_ID, REPLY_ID,
  SEND_OK, checkFull, errorJson, errorStderr, fullRow,
} from './fixtures/orca-cli.js';

function fakeRunner(results: RunResult[]) {
  const calls: string[][] = [];
  const runner = async (argv: string[]): Promise<RunResult> => {
    calls.push(argv);
    const next = results.shift();
    if (!next) throw new Error('unexpected CLI call');
    return next;
  };
  return { calls, runner };
}
const ok = (stdout: string): RunResult => ({ code: 0, stdout, stderr: '' });

async function rejectsWith(p: Promise<unknown>, kind: string): Promise<OrcaError> {
  try { await p; } catch (error) {
    assert.ok(error instanceof OrcaError, 'expected OrcaError');
    assert.equal(error.kind, kind);
    assert.ok(!error.message.includes('SECRET-ECHO'), 'raw CLI output must not leak into errors');
    return error;
  }
  assert.fail(`expected rejection with ${kind}`);
}

test('peek uses --peek --full --json (never --format) and unwraps result.messages', async () => {
  const { calls, runner } = fakeRunner([ok(CHECK_EMPTY_FULL), ok(CHECK_EMPTY_CONCISE)]);
  const o = new OrcaOrchestrator('orca', 1000, { runner });
  assert.deepEqual(await o.peek(), []);
  assert.deepEqual(calls[0], ['orchestration', 'check', '--peek', '--full', '--json']);
  assert.ok(!calls[0]!.includes('--format'));
  assert.deepEqual(await o.peek(), []);
});

test('consume is a plain consuming check with --full --json', async () => {
  const { calls, runner } = fakeRunner([ok(checkFull([fullRow()]))]);
  const o = new OrcaOrchestrator('orca', 1000, { runner });
  const got = await o.consume();
  assert.deepEqual(calls[0], ['orchestration', 'check', '--full', '--json']);
  assert.equal(got[0]?.messageId, REPLY_ID);
});

test('full row of the real shape is normalized; correlation needs payload.requestId and a status type', async () => {
  const rows = [
    fullRow({ id: 'msg_other', thread_id: 'msg_unrelated', payload: JSON.stringify({ requestId: 'msg_unrelated' }), body: 'other' }),
    fullRow(),
    fullRow({ id: 'msg_threadonly', payload: null, body: 'server notice' }),
    fullRow({ id: 'msg_badpayload', thread_id: null, payload: '{not json' }),
    fullRow({ id: 'msg_question', type: 'question' }),
  ];
  const receipts = parseCheckOutput(checkFull(rows));
  assert.equal(receipts.length, 5);
  assert.deepEqual(receipts[1], {
    messageId: REPLY_ID, thread_id: QUESTION_ID, type: 'status', body: 'synthetic reply body',
    subject: 'Re: WhatsApp DM synthetic', from: 'bot:testbot', payload: { requestId: QUESTION_ID, botAnswer: true },
  });
  assert.equal(receipts[3]?.payload, undefined);
  assert.deepEqual(correlate(receipts, QUESTION_ID).map((r) => r.messageId), [REPLY_ID]);
  // A forged/legacy row with requestId but no server botAnswer key is not an answer.
  const noBotAnswer = parseCheckOutput(checkFull([fullRow({ id: 'msg_forged', payload: JSON.stringify({ requestId: QUESTION_ID }) })]));
  assert.equal(noBotAnswer[0]?.payload?.botAnswer, undefined);
  assert.deepEqual(correlate(noBotAnswer, QUESTION_ID), []);
  // Our own question id as a message id is not a reply.
  assert.deepEqual(correlate([{ messageId: QUESTION_ID }], QUESTION_ID), []);
});

test('consume acks explicitly only for an older runtime that left the delivery unacknowledged', async () => {
  const legacy = checkFull([fullRow()], { deliveryAcknowledged: undefined, deliveryId: 'dlv_legacy' });
  const { calls, runner } = fakeRunner([ok(legacy), ok('{"ok":true,"result":{"acknowledged":"dlv_legacy"}}'), ok(checkFull([fullRow()])), ok(CHECK_EMPTY_FULL)]);
  const o = new OrcaOrchestrator('orca', 1000, { runner });
  assert.equal((await o.consume()).length, 1);
  assert.deepEqual(calls[1], ['orchestration', 'check', '--ack', 'dlv_legacy', '--json']);
  await o.consume();
  await o.consume();
  assert.equal(calls.length, 4, 'no --ack for an acknowledged or empty delivery');
});

test('concise --json rows (from, payload object) are accepted', () => {
  const receipts = parseCheckOutput(CHECK_CONCISE_WITH_PAYLOAD);
  assert.equal(receipts[0]?.from, 'bot:testbot');
  assert.equal(correlate(receipts, QUESTION_ID).length, 1);
});

test('non-JSON text output (the old --format json bug) is a parse_error, not a crash', async () => {
  const { runner } = fakeRunner([ok(CHECK_TEXT_NO_MESSAGES), ok('{"ok":true,"result":{}}'), ok('{"ok":true,"result":{"messages":{}}}'), ok('')]);
  const o = new OrcaOrchestrator('orca', 1000, { runner });
  await rejectsWith(o.peek(), 'parse_error');
  await rejectsWith(o.peek(), 'parse_error');
  await rejectsWith(o.peek(), 'parse_error');
  await rejectsWith(o.peek(), 'parse_error');
});

test('nonzero exit is classified from the JSON error code; message is dropped', async () => {
  const cases: [string, string][] = [
    ['consumer_fenced', 'consumer_fenced'], ['run_not_found', 'no_bound_run'], ['no_active_sender_terminal', 'terminal_handle_missing'],
    ['dispatch_inactive', 'terminal_handle_missing'], ['bot_not_found', 'bot_not_found'], ['runtime_timeout', 'timeout'],
    ['runtime_unavailable', 'runtime_unavailable'], ['terminal_busy', 'bot_busy'], ['something_new', 'unknown'],
  ];
  for (const [code, kind] of cases) {
    const { runner } = fakeRunner([{ code: 1, stdout: errorJson(code), stderr: errorStderr(code) }]);
    await rejectsWith(new OrcaOrchestrator('orca', 1000, { runner }).peek(), kind);
  }
});

test('nonzero exit without JSON falls back to the stderr code token, else unknown', async () => {
  const { runner } = fakeRunner([
    { code: 1, stdout: '', stderr: errorStderr('consumer_fenced') },
    { code: 2, stdout: 'garbage', stderr: 'Segmentation fault SECRET-ECHO' },
  ]);
  const o = new OrcaOrchestrator('orca', 1000, { runner });
  await rejectsWith(o.peek(), 'consumer_fenced');
  await rejectsWith(o.peek(), 'unknown');
});

test('timeout and spawn failure have their own classes', async () => {
  const { runner } = fakeRunner([{ code: null, stdout: '', stderr: '', timedOut: true }, { code: null, stdout: '', stderr: '', spawnError: true }]);
  const o = new OrcaOrchestrator('orca', 1000, { runner });
  await rejectsWith(o.peek(), 'timeout');
  await rejectsWith(o.peek(), 'cli_unavailable');
});

test('sendQuestion uses --json, returns result.messageId, and forwards --retry-request', async () => {
  const { calls, runner } = fakeRunner([ok(SEND_OK), ok(SEND_OK), ok('Sent msg_x'), { code: 1, stdout: errorJson('bot_not_found'), stderr: '' }]);
  const o = new OrcaOrchestrator('orca', 1000, { runner });
  assert.equal(await o.sendQuestion('testbot', 'subj', 'body'), QUESTION_ID);
  assert.deepEqual(calls[0], ['orchestration', 'send', '--to', 'bot:testbot', '--type', 'question', '--subject', 'subj', '--body', 'body', '--json']);
  assert.equal(await o.sendQuestion('testbot', 'subj', 'body', 'retry-1'), QUESTION_ID);
  assert.deepEqual(calls[1]!.slice(-2), ['--retry-request', 'retry-1']);
  await rejectsWith(o.sendQuestion('testbot', 's', 'b'), 'parse_error');
  await rejectsWith(o.sendQuestion('testbot', 's', 'b'), 'bot_not_found');
});

test('classifyOrcaCode handles empty input', () => {
  assert.equal(classifyOrcaCode(undefined), 'unknown');
  assert.equal(classifyOrcaCode(''), 'unknown');
});

test('default spawn runner talks to a fake CLI script (no real Orca)', async () => {
  const d = mkdtempSync(join(tmpdir(), 'fake-orca-'));
  const p = join(d, 'orca');
  const reply = JSON.stringify({ ok: true, result: { messages: [fullRow()] } });
  writeFileSync(p, `#!/bin/sh\nif [ "$2" = send ]; then echo '${SEND_OK.trim()}'; elif [ "$3" = --peek ]; then echo '${reply}'; else echo 'No messages.'; fi\n`);
  chmodSync(p, 0o755);
  try {
    const o = new OrcaOrchestrator(p, 5000);
    assert.equal(await o.sendQuestion('bot', 'subject', 'body'), QUESTION_ID);
    assert.equal(correlate(await o.peek(), QUESTION_ID)[0]?.messageId, REPLY_ID);
    await rejectsWith(o.consume(), 'parse_error');
    await rejectsWith(new OrcaOrchestrator(join(d, 'missing'), 5000).peek(), 'cli_unavailable');
  } finally { rmSync(d, { recursive: true }); }
});
