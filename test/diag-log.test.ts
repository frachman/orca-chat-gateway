import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { symlink, mkdtemp, readFile, readdir, rm, stat, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { DiagLog, DIAG_FILE, diagDirFor, sanitizeDiagEvent } from '../src/diagLog.js';
import { buildDiagnosis } from '../src/diagnose.js';
import { BaileysAdapter, type SocketLike } from '../src/whatsapp/baileys.js';
import { SendRateLimiter } from '../src/whatsapp/rateLimit.js';
import { runPairing } from '../src/whatsapp/pair.js';
import { LINK_ATTEMPTS_FILE, linkQuota } from '../src/whatsapp/linkAttempts.js';
import { main } from '../src/cli.js';
import type { GatewayConfig } from '../src/config.js';

const tempDir = (): Promise<string> => mkdtemp(join(tmpdir(), 'wa-gw-diag-'));

// Distinct sentinels for everything that must never reach the log.
const JID = '6280000001234@s.whatsapp.net';
const BODY = 'SENTINEL_BODY_TEXT';
const QR = 'SENTINEL_QR_2@abc,def';
const STDERR = 'raw stderr: boom at /home/user';
const SENTINELS: string[] = [JID, '6280000001234', BODY, QR, 'ABCD-1234', 'SENTINEL_CREDS_KEY', STDERR];

test('log path is always DATA_DIR/logs; escaping is impossible', async () => {
  const dir = await tempDir();
  try {
    assert.equal(diagDirFor(dir), join(resolve(dir), 'logs'));
    assert.ok(new DiagLog(dir).dir.startsWith(resolve(dir) + sep));
    // A relative or traversal-looking DATA_DIR still resolves the log dir beneath itself.
    const traversal = `${dir}/sub/../sub2`;
    assert.equal(diagDirFor(traversal), join(resolve(traversal), 'logs'));
    const log = new DiagLog(dir);
    log.record({ stage: 'halted', haltReason: 'fatal_401' });
    assert.deepEqual(await readdir(dir), ['logs']);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('gitignore keeps data/ and logs/ out of the repo', async () => {
  const ignore = await readFile(new URL('../../.gitignore', import.meta.url), 'utf8');
  assert.match(ignore, /^data\/$/m);
  assert.match(ignore, /^logs\/$/m);
});

test('forbidden values are never written, whatever field they are put in', async () => {
  const dir = await tempDir();
  try {
    const log = new DiagLog(dir);
    const hostile: Record<string, unknown> = { stage: 'link_outcome' };
    for (const key of ['outcome', 'haltReason', 'mode', 'rateLimit', 'waVersion', 'waVersionSource']) hostile[key] = JID;
    for (const [i, s] of SENTINELS.entries()) hostile[`extra${i}`] = s;
    Object.assign(hostile, { text: BODY, body: BODY, jid: JID, qr: QR, pairingCode: SENTINELS[4], creds: { k: SENTINELS[5] }, stderr: STDERR, code: '401', restarts: 'x' });
    log.record(hostile as never);
    log.record({ stage: JID } as never); // invalid stage: whole event dropped
    log.record({ stage: 'halted', outcome: 'ok', message: BODY } as never);
    const raw = await readFile(join(dir, 'logs', DIAG_FILE), 'utf8');
    for (const s of SENTINELS) assert.ok(!raw.includes(s), `leaked ${s}`);
    for (const line of raw.trim().split('\n')) {
      const keys = Object.keys(JSON.parse(line) as object);
      assert.ok(keys.every((k) => ['at', 'stage', 'mode', 'code', 'restarts', 'reconnects', 'waVersion', 'waVersionSource', 'rateLimit', 'outcome', 'haltReason'].includes(k)), keys.join());
    }
    assert.equal(raw.trim().split('\n').length, 2);
    // digit-bearing look-alikes are rejected too
    assert.equal(sanitizeDiagEvent({ stage: 'halted', haltReason: 'x6280000001234' })?.haltReason, undefined);
    assert.equal(sanitizeDiagEvent({ stage: 'halted', haltReason: 'abcd1234' })?.haltReason, undefined);
    assert.equal(sanitizeDiagEvent({ stage: 'x6280000001234' }), null);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('sanitize accepts the intended metadata', () => {
  assert.deepEqual(sanitizeDiagEvent({ stage: 'connection_close', code: 515, reconnects: 2, waVersion: '2.3000.1059834868', outcome: 'linked', haltReason: 'fatal_401', rateLimit: 'limited', mode: 'qr' }),
    { stage: 'connection_close', code: 515, reconnects: 2, waVersion: '2.3000.1059834868', outcome: 'linked', haltReason: 'fatal_401', rateLimit: 'limited', mode: 'qr' });
  assert.equal(sanitizeDiagEvent({ outcome: 'linked' }), null);
});

test('permissions: dir 0700, files 0600', async () => {
  const dir = await tempDir();
  try {
    const log = new DiagLog(dir, { maxBytes: 200 });
    for (let i = 0; i < 6; i++) log.record({ stage: 'reconnect_scheduled', reconnects: i });
    assert.equal((await stat(join(dir, 'logs'))).mode & 0o777, 0o700);
    const names = await readdir(join(dir, 'logs'));
    assert.ok(names.length > 1);
    for (const n of names) assert.equal((await stat(join(dir, 'logs', n))).mode & 0o777, 0o600, n);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('rotation by size keeps the file count bounded and the newest events', async () => {
  const dir = await tempDir();
  try {
    let t = 1_700_000_000_000;
    const log = new DiagLog(dir, { maxBytes: 300, maxFiles: 2, now: () => (t += 1000) });
    for (let i = 0; i < 40; i++) log.record({ stage: 'reconnect_scheduled', reconnects: i });
    const names = await readdir(join(dir, 'logs'));
    assert.ok(names.length <= 3, names.join());
    for (const n of names) assert.ok((await stat(join(dir, 'logs', n))).size <= 300 + 100);
    assert.equal(log.read().at(-1)?.reconnects, 39);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('rotation by age rotates an idle active file and prunes expired rotated files', async () => {
  const dir = await tempDir();
  try {
    let t = Date.now();
    const log = new DiagLog(dir, { rotateAgeMs: 1000, retainMs: 60_000, now: () => t });
    log.record({ stage: 'halted', haltReason: 'fatal_401' });
    // Age is measured against file mtime (real clock), so move the logical clock forward.
    t += 5_000;
    log.record({ stage: 'halted', haltReason: 'fatal_403' });
    let names = await readdir(join(dir, 'logs'));
    assert.equal(names.length, 2);
    t += 120_000;
    log.record({ stage: 'halted', haltReason: 'reconnect_limit' });
    names = await readdir(join(dir, 'logs'));
    assert.ok(!names.some((n) => n !== DIAG_FILE && !/^diag\.\d+-\d+\.jsonl$/.test(n)));
    assert.deepEqual(log.read().map((e) => e.haltReason).slice(-1), ['reconnect_limit']);
    assert.deepEqual(names, [DIAG_FILE]); // the rotated 'one' and 'two' were older than retainMs and pruned
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('symlinked logs dir or log file is never written or chmodded through', async () => {
  const dir = await tempDir();
  const target = await tempDir();
  try {
    // symlinked logs directory
    await symlink(target, join(dir, 'logs'));
    new DiagLog(dir).record({ stage: 'halted', haltReason: 'fatal_401' });
    assert.deepEqual(await readdir(target), []);
    assert.deepEqual(new DiagLog(dir).read(), []);
    await rm(join(dir, 'logs'));
    // symlinked active file
    await mkdir(join(dir, 'logs'), { mode: 0o700 });
    const victim = join(target, 'victim.txt');
    await writeFile(victim, 'keep', { mode: 0o644 });
    await symlink(victim, join(dir, 'logs', DIAG_FILE));
    new DiagLog(dir).record({ stage: 'halted', haltReason: 'fatal_401' });
    assert.equal(await readFile(victim, 'utf8'), 'keep');
    assert.equal((await stat(victim)).mode & 0o777, 0o644);
    assert.deepEqual(new DiagLog(dir).read(), []);
  } finally { await rm(dir, { recursive: true, force: true }); await rm(target, { recursive: true, force: true }); }
});

test('rotated names never collide within one millisecond', async () => {
  const dir = await tempDir();
  try {
    const log = new DiagLog(dir, { maxBytes: 1, maxFiles: 50, now: () => 1_700_000_000_000 });
    for (let i = 0; i < 6; i++) log.record({ stage: 'reconnect_scheduled', reconnects: i });
    assert.equal((await readdir(join(dir, 'logs'))).length, 6);
    assert.equal(log.read().length, 2); // active + newest rotated
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('read ignores tampered lines and extra fields', async () => {
  const dir = await tempDir();
  try {
    await mkdir(join(dir, 'logs'));
    await writeFile(join(dir, 'logs', DIAG_FILE), [
      JSON.stringify({ at: '2026-01-01T00:00:00.000Z', stage: 'halted', haltReason: 'fatal_401', jid: JID }),
      'not json', JSON.stringify({ at: 'nope', stage: 'halted' }),
    ].join('\n'));
    const events = new DiagLog(dir).read();
    assert.equal(events.length, 1);
    assert.ok(!JSON.stringify(events).includes(JID));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

function cfg(dataDir: string): GatewayConfig {
  return {
    botName: 'orca', ownerJids: ['6280000001234@s.whatsapp.net'], groups: [], timezone: 'UTC', rawRetentionDays: 14, digestRetentionDays: 90,
    outboxDir: './wa-outbox', dataDir, authDir: join(dataDir, 'auth'), briefRecipient: '', briefGroupAllowlist: [], groupReplyAllowlist: [], groupReplyMaxPerWindow: 3, briefMaxAgeHours: 6, digestHours: 24, outboxPollMs: 60000,
    maxTextLength: 4000, dmRatePerMinute: 1, orcaTimeoutMs: 1, orcaReplyTimeoutMs: 1, orcaCliPath: 'orca', orcaPollIntervalMs: 2000, orcaReplySettleMs: 10000, orcaFollowUpTtlMs: 600000, adapter: 'baileys',
  };
}

test('adapter records connection, close code, reconnect, halt and rate-limit metadata only', async () => {
  const dir = await tempDir();
  try {
    const emitter = new EventEmitter();
    const socket = {
      ev: { on: (e: string, h: (...args: unknown[]) => void) => { emitter.on(e, h); }, removeAllListeners: () => { emitter.removeAllListeners(); } },
      sendMessage: async () => ({}), end: async () => {},
      authState: { creds: { me: { id: JID }, account: {} } },
    } as unknown as SocketLike;
    const diag = new DiagLog(dir);
    const adapter = new BaileysAdapter({
      config: cfg(dir), diag, reconnectBaseMs: 1000, connectSettleMs: 5,
      rateLimiter: new SendRateLimiter({ perMinute: 1, minGapMs: 0, maxWaitMs: 0 }),
      deps: {
        makeSocket: () => socket,
        loadAuth: async () => ({ state: { creds: { me: { id: JID }, account: {} } } as never, saveCreds: async () => {} }),
        resolveVersion: async () => ({ version: [2, 3000, 1059834868], source: 'latest' }),
      },
    });
    await adapter.connect();
    emitter.emit('connection.update', { connection: 'open' });
    await adapter.sendText('6280000001234@s.whatsapp.net', BODY);
    await assert.rejects(adapter.sendText('6280000001234@s.whatsapp.net', BODY));
    emitter.emit('connection.update', { connection: 'close', lastDisconnect: { error: Object.assign(new Error(STDERR), { output: { statusCode: 401 } }) } });
    await new Promise((r) => setTimeout(r, 10));
    const raw = await readFile(join(dir, 'logs', DIAG_FILE), 'utf8');
    for (const s of SENTINELS) assert.ok(!raw.includes(s), `leaked ${s}`);
    const events = diag.read();
    assert.deepEqual(events.map((e) => e.stage), ['connection_open', 'send_rate_limited', 'connection_close', 'halted']);
    assert.equal(events[0]?.waVersion, '2.3000.1059834868');
    assert.equal(events[2]?.code, 401);
    assert.equal(events[3]?.haltReason, 'fatal_401');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('pairing emits restart/outcome stages without QR or code payloads', async () => {
  const stages: Record<string, unknown>[] = [];
  const emitter = new EventEmitter();
  const socket = {
    ev: { on: (e: string, h: (...args: unknown[]) => void) => { emitter.on(e, h); }, removeAllListeners: () => {} },
    sendMessage: async () => ({}), end: async () => {},
  } as unknown as SocketLike;
  const outcome = runPairing({ createSocket: async () => socket, saveCreds: async () => {}, timeoutMs: 30, renderQR: () => {}, notify: () => {}, diag: (e) => stages.push({ ...e }) });
  await new Promise((r) => setTimeout(r, 5));
  emitter.emit('connection.update', { qr: QR });
  emitter.emit('connection.update', { connection: 'close', lastDisconnect: { error: Object.assign(new Error(STDERR), { output: { statusCode: 428 } }) } });
  await outcome;
  assert.deepEqual(stages.map((s) => s.stage), ['qr_shown', 'pairing_close']);
  assert.ok(!JSON.stringify(stages).includes('SENTINEL'));
});

test('diagnose summary is metadata only and handles tampered attempt files', async () => {
  const text = buildDiagnosis({
    now: new Date('2026-01-02T00:00:00Z'), adapter: 'baileys', sessionState: 'none',
    attempts: [{ at: '2026-01-01T12:00:00.000Z', mode: 'qr' as const, outcome: JID }],
    policy: { maxPerDay: 2, cooldownMs: 15 * 60 * 1000 },
    events: [{ at: '2026-01-01T12:01:00.000Z', stage: 'halted', haltReason: 'fatal_401', waVersion: '2.3000.1' }],
  });
  assert.match(text, /Halt reason: fatal_401/);
  assert.match(text, /1 of 2 left/);
  assert.ok(!text.includes('6280000001234'));
});

test('diagnose never echoes raw text from a tampered link-attempts file', () => {
  const base = { now: new Date('2026-01-02T00:00:00Z'), adapter: 'baileys', sessionState: 'none' as const, policy: { maxPerDay: 2, cooldownMs: 900000 }, events: [] };
  for (const at of [`1 January 2026 (${JID})`, `2026-01-01T12:00:00Z (${JID})`]) {
    const text = buildDiagnosis({ ...base, attempts: [{ at, mode: `qr ${JID}` as never, outcome: 'timeout' }] });
    assert.ok(!text.includes('6280000001234'), text);
    assert.match(text, /Last link attempt: (?:none recorded$|(?:\d{4}-\d\d-\d\dT\d\d:\d\d:00\.000Z \(invalid, outcome: timeout\)))/m);
  }
});

test('linkQuota counts the rolling 24h window and reports the next allowed time', () => {
  const now = new Date('2026-01-02T00:00:00Z');
  const policy = { maxPerDay: 2, cooldownMs: 15 * 60 * 1000 };
  assert.equal(linkQuota([], policy, now).remaining, 2);
  const q = linkQuota([{ at: '2026-01-01T06:00:00.000Z', mode: 'qr' }, { at: '2026-01-01T07:00:00.000Z', mode: 'code' }, { at: '2025-12-30T00:00:00.000Z', mode: 'qr' }], policy, now);
  assert.equal(q.remaining, 0);
  assert.equal(q.nextAllowedAt?.toISOString(), '2026-01-02T06:00:00.000Z');
});

// --- CLI level ---

async function runCli(env: Record<string, string>, argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const saved = { ...process.env };
  const outWrite = process.stdout.write.bind(process.stdout);
  const errWrite = process.stderr.write.bind(process.stderr);
  let out = ''; let err = '';
  Object.assign(process.env, env);
  process.stdout.write = ((c: string | Uint8Array) => { out += String(c); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((c: string | Uint8Array) => { err += String(c); return true; }) as typeof process.stderr.write;
  try {
    const code = await main(argv);
    return { code, out, err };
  } finally {
    process.stdout.write = outWrite; process.stderr.write = errWrite;
    for (const k of Object.keys(env)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
}

test('cli: run/groups/send-brief refuse without a completed pairing and never take the lock or connect', async () => {
  const dir = await tempDir();
  try {
    const env = { DATA_DIR: dir, WHATSAPP_ADAPTER: 'baileys', OWNER_JIDS: '6280000001234@s.whatsapp.net' };
    for (const command of ['run', 'groups', 'send-brief']) {
      const none = await runCli(env, [command]);
      assert.equal(none.code, 1, command);
      assert.match(none.err, new RegExp(`${command} requires a linked session`));
    }
    await mkdir(join(dir, 'auth'), { recursive: true });
    await writeFile(join(dir, 'auth', 'creds.json'), JSON.stringify({ me: { id: '6280000000000:1@s.whatsapp.net' } }));
    const half = await runCli(env, ['run']);
    assert.equal(half.code, 1);
    assert.match(half.err, /interrupted pairing/);
    assert.ok(!(await readdir(join(dir, 'auth'))).includes('gateway.lock'), 'no lock left behind');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('cli: diagnose and doctor show last link attempt and quota, nothing sensitive', async () => {
  const dir = await tempDir();
  try {
    await writeFile(join(dir, LINK_ATTEMPTS_FILE), JSON.stringify({ attempts: [{ at: new Date().toISOString(), mode: 'qr', outcome: 'timeout' }] }));
    new DiagLog(dir).record({ stage: 'halted', haltReason: 'reconnect_limit' });
    const env = { DATA_DIR: dir, WHATSAPP_ADAPTER: 'mock', OWNER_JIDS: '6280000001234@s.whatsapp.net' };
    const diag = await runCli(env, ['diagnose']);
    assert.equal(diag.code, 0);
    assert.match(diag.out, /Last link attempt: .*\(qr, outcome: timeout\)/);
    assert.match(diag.out, /1 of 2 left/);
    assert.match(diag.out, /Halt reason: reconnect_limit/);
    assert.ok(!diag.out.includes(dir) && !diag.out.includes('6280000001234'));
    const doc = await runCli(env, ['doctor']);
    assert.match(doc.out, /Last link attempt: .*timeout/);
    assert.match(doc.out, /Link attempts: 1 of 2 left/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
