import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GatewayStore } from '../src/store.js';
import { DmLoop, HANDLER_FAILED_NOTICE, checkFailedNotice, sendFailedNotice } from '../src/dmLoop.js';
import { DiagLog, sanitizeDiagEvent } from '../src/diagLog.js';
import { buildDiagnosis } from '../src/diagnose.js';
import { describeBotCheck } from '../src/doctorBot.js';
import { OrcaOrchestrator, OrcaError, type RunResult } from '../src/orca/orchestrator.js';
import { FakeAdapter, FakeOrchestrator, dmFrom, testConfig } from './fakes.js';
import { errorJson, errorStderr } from './fixtures/orca-cli.js';

const ECHO = 'SECRET-ECHO';

function ctx() {
  const dir = mkdtempSync(join(tmpdir(), 'wa-orcaerr-'));
  const store = new GatewayStore(join(dir, 'gateway.db'));
  const config = testConfig({ dataDir: dir, orcaTimeoutMs: 1000 });
  const adapter = new FakeAdapter();
  const orchestrator = new FakeOrchestrator();
  const diag = new DiagLog(dir);
  const loop = new DmLoop({ config, store, adapter, orchestrator, diag, pollIntervalMs: config.orcaPollIntervalMs });
  adapter.onDmText(loop.callback());
  return { dir, store, adapter, orchestrator, diag, loop, cleanup: () => { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test('send failure records only the safe class in the diag log and the notice names it', async () => {
  const c = ctx();
  try {
    c.orchestrator.sendHandler = async () => { throw new OrcaError('bot_not_found', `${ECHO} raw stderr`); };
    c.adapter.emitDm(dmFrom({ msgId: 'M1' }));
    await c.loop.idle();
    assert.equal(c.adapter.sent[0]!.text, sendFailedNotice('bot_not_found'));
    assert.ok(!c.adapter.sent[0]!.text.includes(ECHO));
    const events = c.diag.read();
    assert.deepEqual(events.map((e) => [e.stage, e.orcaError]), [['orca_send_failed', 'bot_not_found']]);
    assert.ok(!readFileSync(c.diag.activePath, 'utf8').includes(ECHO));
    const text = buildDiagnosis({ now: new Date(), adapter: 'baileys', sessionState: 'none', attempts: [], policy: { maxPerDay: 2, cooldownMs: 1 }, events });
    assert.match(text, /Orca CLI failures: send:bot_not_found x1; last bot_not_found at /);
    assert.match(text, / orca=bot_not_found/);
  } finally { c.cleanup(); }
});

test('check circuit open records check_failed class; unknown error kinds collapse to unknown', async () => {
  const c = ctx();
  try {
    c.orchestrator.peekFailures.push('consumer_fenced');
    c.adapter.emitDm(dmFrom({ msgId: 'M2' }));
    await c.loop.idle();
    assert.equal(c.adapter.sent.at(-1)!.text, checkFailedNotice('consumer_fenced'));
    assert.deepEqual(c.diag.read().map((e) => [e.stage, e.orcaError]), [['orca_check_failed', 'consumer_fenced']]);
  } finally { c.cleanup(); }
  const d = ctx();
  try {
    d.orchestrator.sendHandler = async () => { throw Object.assign(new Error(ECHO), { kind: ECHO }); };
    d.adapter.emitDm(dmFrom({ msgId: 'M3' }));
    await d.loop.idle();
    assert.deepEqual(d.diag.read().map((e) => e.orcaError), ['unknown']);
    assert.ok(!d.adapter.sent[0]!.text.includes(ECHO));
  } finally { d.cleanup(); }
});

test('diag allow-list rejects free-text or off-set orcaError values', () => {
  assert.equal(sanitizeDiagEvent({ stage: 'orca_send_failed', orcaError: `${ECHO} boom` })?.orcaError, undefined);
  assert.equal(sanitizeDiagEvent({ stage: 'orca_send_failed', orcaError: 'timeout' })?.orcaError, 'timeout');
  assert.equal(sanitizeDiagEvent({ stage: 'orca_send_failed', stderr: ECHO } as never)?.hasOwnProperty('stderr'), false);
});

test('a live DM whose handler throws before anything was sent is settled failed and the owner is told once', async () => {
  const c = ctx();
  try {
    // Internal throw after the question went out (outbound row exists) but before any reply.
    c.orchestrator.sendHandler = async () => 'req-1';
    (c.loop as unknown as { waitForReply: () => Promise<void> }).waitForReply = async () => { throw new Error(`${ECHO} internal`); };
    c.adapter.emitDm(dmFrom({ msgId: 'H0' }));
    await c.loop.idle();
    assert.equal(c.store.getDm('H0')?.status, 'failed');
    assert.deepEqual(c.adapter.sent.map((m) => m.text), [HANDLER_FAILED_NOTICE]);
    assert.ok(!HANDLER_FAILED_NOTICE.includes(ECHO));
    // A second notice for the same DM is refused by the persisted claim.
    await (c.loop as unknown as { notifyOnce(id: string, t: string, r: string): Promise<void> }).notifyOnce('H0', HANDLER_FAILED_NOTICE, 'handler_failed');
    assert.equal(c.adapter.sent.length, 1);
  } finally { c.cleanup(); }
});

test('a handler throw after the reply was delivered settles replied and sends no "not answered" notice', async () => {
  const c = ctx();
  try {
    const realRecord = c.store.recordReply.bind(c.store);
    c.store.recordReply = (id, rid, at) => { if (id === 'H1') throw new Error(`${ECHO} disk`); realRecord(id, rid, at); };
    c.orchestrator.autoReply('req-1', { messageId: 'r1', payload: { requestId: 'req-1', botAnswer: true }, body: 'hi' });
    c.adapter.emitDm(dmFrom({ msgId: 'H1' }));
    await c.loop.idle();
    assert.equal(c.store.getDm('H1')?.status, 'replied');
    assert.deepEqual(c.adapter.sent.map((m) => m.text), ['hi']);
  } finally { c.cleanup(); }
});

function runnerOf(result: RunResult | Error) {
  const calls: string[][] = [];
  return { calls, orca: new OrcaOrchestrator('orca', 1000, { runner: async (argv) => { calls.push(argv); if (result instanceof Error) throw result; return result; } }) };
}
const botList = (names: string[], extra: Record<string, unknown> = {}, paused: string[] = []): RunResult => ({ code: 0, stdout: JSON.stringify({ ok: true, result: { bots: names.map((name) => ({ name, paused: paused.includes(name), specialty: ECHO })), ...extra } }), stderr: '' });

test('doctor bot check: found, not found (warning, no other names), read-only argv', async () => {
  const found = runnerOf(botList(['Other', 'TestBot']));
  assert.equal(await describeBotCheck(found.orca, 'TestBot'), 'found');
  assert.deepEqual(found.calls, [['bot', 'list', '--json']]);
  const missing = runnerOf(botList(['Other']));
  const line = await describeBotCheck(missing.orca, 'orca');
  assert.match(line, /^WARNING: BOT_NAME "orca" is not in `orca bot list`/);
  assert.ok(!line.includes('Other') && !line.includes(ECHO));
  assert.ok(missing.calls.every((a) => a[0] === 'bot' && !a.includes('send') && !a.includes('check')));
});

test('doctor bot check: paused, case-only difference and unreachable hosts are reported distinctly', async () => {
  assert.match(await describeBotCheck(runnerOf(botList(['Bot'], {}, ['Bot'])).orca, 'Bot'), /^WARNING: bot "Bot" is paused/);
  const caseLine = await describeBotCheck(runnerOf(botList(['TestBot'])).orca, 'testbot');
  assert.match(caseLine, /differs from a listed bot only by case/);
  assert.ok(!caseLine.includes('TestBot'));
  const away = await describeBotCheck(runnerOf(botList(['Other'], { unreachable: [{ host: ECHO }] })).orca, 'orca');
  assert.match(away, /1 paired host\(s\) unreachable/);
  assert.ok(!away.includes(ECHO));
});

test('doctor bot check degrades gracefully with safe classes only', async () => {
  assert.equal(await describeBotCheck(null, 'orca'), 'skipped (Orca CLI unavailable)');
  const cases: [RunResult, string][] = [
    [{ code: null, stdout: '', stderr: '', spawnError: true }, 'cli_unavailable'],
    [{ code: null, stdout: '', stderr: '', timedOut: true }, 'timeout'],
    [{ code: 0, stdout: `not json ${ECHO}`, stderr: '' }, 'parse_error'],
    [{ code: 0, stdout: '{"ok":true,"result":{}}', stderr: '' }, 'parse_error'],
    [{ code: 1, stdout: errorJson('runtime_unavailable'), stderr: errorStderr('runtime_unavailable') }, 'runtime_unavailable'],
    [{ code: 1, stdout: '', stderr: `weird ${ECHO}` }, 'unknown'],
  ];
  for (const [result, kind] of cases) {
    const line = await describeBotCheck(runnerOf(result).orca, 'orca');
    assert.equal(line, `could not check (${kind})`);
    assert.ok(!line.includes(ECHO));
  }
  assert.equal(await describeBotCheck(runnerOf(new Error(ECHO)).orca, 'orca'), 'could not check (unknown)');
});
