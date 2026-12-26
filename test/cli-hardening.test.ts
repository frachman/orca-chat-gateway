import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../src/cli.js';

const OWNER = '6280000001234@s.whatsapp.net';
const root = join(import.meta.dirname, '..', '..');

async function runCli(env: Record<string, string>, argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const saved = { ...process.env };
  const outWrite = process.stdout.write.bind(process.stdout);
  const errWrite = process.stderr.write.bind(process.stderr);
  let out = ''; let err = '';
  // Isolate from the developer's shell: no real orca, no exported gateway config.
  const CONFIG_KEYS = ['BOT_NAME', 'GROUP_ALLOWLIST', 'BRIEF_GROUP_ALLOWLIST', 'GROUP_REPLY_ALLOWLIST', 'BRIEF_RECIPIENT', 'TIMEZONE', 'DM_RATE_PER_MINUTE', 'AUTH_DIR', 'OUTBOX_DIR', 'GROUP_REPLY_BOT_NAME', 'GROUP_REPLY_MAX_PER_WINDOW', 'DIGEST_REPLY_GROUPS'];
  for (const k of CONFIG_KEYS) delete process.env[k];
  Object.assign(process.env, { ORCA_CLI_PATH: '/nonexistent/orca' }, env);
  process.stdout.write = ((c: string | Uint8Array) => { out += String(c); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((c: string | Uint8Array) => { err += String(c); return true; }) as typeof process.stderr.write;
  try { return { code: await main(argv), out, err }; } finally {
    process.stdout.write = outWrite; process.stderr.write = errWrite;
    for (const k of [...Object.keys(env), ...CONFIG_KEYS, 'ORCA_CLI_PATH']) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
}

test('doctor on an unusable database: clear message, no stack trace, exit 1', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wa-doctor-'));
  try {
    await writeFile(join(dir, 'gateway.db'), 'this is not a sqlite database, fake content '.repeat(40));
    const r = await runCli({ DATA_DIR: dir, WHATSAPP_ADAPTER: 'mock', OWNER_JIDS: OWNER }, ['doctor']);
    assert.equal(r.code, 1);
    assert.match(r.err, /Database: FAILED/);
    assert.match(r.out, /Auth dir:/, 'doctor still reports the rest');
    assert.ok(!/\n\s+at /.test(r.err), 'no stack trace');
    // DATA_DIR that is a plain file: also a clean failure.
    const file = join(dir, 'plainfile');
    await writeFile(file, 'x');
    const r2 = await runCli({ DATA_DIR: file, WHATSAPP_ADAPTER: 'mock', OWNER_JIDS: OWNER }, ['doctor']);
    assert.equal(r2.code, 1);
    assert.match(r2.err, /Database: FAILED/);
    assert.ok(!/\n\s+at /.test(r2.err));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('startup rejects an invalid TIMEZONE and an unlisted brief group (exit 2, names the variable)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wa-cfg-'));
  try {
    const base = { DATA_DIR: dir, WHATSAPP_ADAPTER: 'mock', OWNER_JIDS: OWNER };
    const tz = await runCli({ ...base, TIMEZONE: 'Not/AZone' }, ['doctor']);
    assert.equal(tz.code, 2);
    assert.match(tz.err, /TIMEZONE/);
    const grp = await runCli({ ...base, BRIEF_RECIPIENT: '1203630000001@g.us' }, ['doctor']);
    assert.equal(grp.code, 2);
    assert.match(grp.err, /BRIEF_GROUP_ALLOWLIST/);
    const num = await runCli({ ...base, DM_RATE_PER_MINUTE: 'lots' }, ['doctor']);
    assert.equal(num.code, 2);
    assert.match(num.err, /DM_RATE_PER_MINUTE/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

// A real-format .env (fake values): single-quoted JSON, empty values, comments, export-less keys.
const ENV_FIXTURE = `# fake fixture, not a real configuration
WHATSAPP_ADAPTER=mock
BOT_NAME=fake-bot
OWNER_JIDS=6280000001234@s.whatsapp.net
GROUP_ALLOWLIST='[{"name":"Fake Team","jid":"1203630000000@g.us"}]'
BRIEF_GROUP_ALLOWLIST='["1203630000001@g.us"]'
BRIEF_RECIPIENT=
GROUP_REPLY_ALLOWLIST=
ORCA_REPLY_SETTLE_MS=
ORCA_FOLLOW_UP_TTL_MS=
TIMEZONE=
`;

test('Node --env-file loads a real-format .env: single-quoted JSON works and empty values are unset', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wa-env-'));
  try {
    const envFile = join(dir, '.env');
    await writeFile(envFile, ENV_FIXTURE + `DATA_DIR=${join(dir, 'data')}\n`);
    const script = `
      const { loadConfig, validateConfig } = await import(${JSON.stringify(new URL('../src/config.js', import.meta.url).href)});
      const c = await loadConfig(); validateConfig(c);
      console.log(JSON.stringify({ groups: c.groups, brief: c.briefGroupAllowlist, reply: c.groupReplyAllowlist, settle: c.orcaReplySettleMs, ttl: c.orcaFollowUpTtlMs, tz: c.timezone, rec: c.briefRecipient }));`;
    const cleanEnv = { PATH: process.env.PATH ?? '', HOME: dir };
    const r = spawnSync(process.execPath, [`--env-file=${envFile}`, '--input-type=module', '-e', script], { env: cleanEnv, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), { groups: [{ name: 'Fake Team', jid: '1203630000000@g.us' }], brief: ['1203630000001@g.us'], reply: [], settle: 10000, ttl: 600000, tz: 'Asia/Jakarta', rec: '' });
    // The real CLI path: doctor via --env-file prints no secret-looking values and exits 0.
    const d = spawnSync(process.execPath, [`--env-file=${envFile}`, join(root, 'dist', 'src', 'cli.js'), 'doctor'], { env: { ...cleanEnv, PATH: '/nonexistent', ORCA_CLI_PATH: '/nonexistent/orca' }, encoding: 'utf8' });
    assert.equal(d.status, 0, d.stderr);
    assert.match(d.stdout, /Group allowlist: 1 configured/);
    assert.match(d.stdout, /^Reply groups in the digest: none$/m);
    await writeFile(envFile, ENV_FIXTURE.replace('GROUP_REPLY_ALLOWLIST=\n', `GROUP_REPLY_ALLOWLIST='["1203630000002@g.us"]'\nDIGEST_REPLY_GROUPS='[{"name":"Fake Project","jid":"1203630000002@g.us"}]'\n`) + `DATA_DIR=${join(dir, 'data')}\n`);
    const on = spawnSync(process.execPath, [`--env-file=${envFile}`, join(root, 'dist', 'src', 'cli.js'), 'doctor'], { env: { ...cleanEnv, PATH: '/nonexistent', ORCA_CLI_PATH: '/nonexistent/orca' }, encoding: 'utf8' });
    assert.equal(on.status, 0, on.stderr);
    assert.match(on.stdout, /^Reply groups in the digest: 1 \(their text reaches the brief\)$/m);
    assert.ok(!on.stdout.includes('Fake Project') && !on.stdout.includes('1203630000002'));
    assert.ok(!d.stdout.includes('1203630000000') && !d.stdout.includes('6280000001234'));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a whitespace-only value that swallowed the next .env line fails closed, naming the key', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wa-env2-'));
  try {
    const envFile = join(dir, '.env');
    await writeFile(envFile, 'BOT_NAME=   \nGROUP_REPLY_BOT_NAME=fake-group-bot\nWHATSAPP_ADAPTER=mock\n');
    const r = spawnSync(process.execPath, [`--env-file=${envFile}`, join(root, 'dist', 'src', 'cli.js'), 'doctor'], { env: { PATH: '/nonexistent', ORCA_CLI_PATH: '/nonexistent/orca', DATA_DIR: join(dir, 'd') }, encoding: 'utf8' });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /BOT_NAME looks like another variable assignment/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
