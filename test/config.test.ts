import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, parseAdapter, resolveAuthDir, validateConfig, validateOwnerJid, validateGroupJid, normalizeJid } from '../src/config.js';
import { authDirSizeBytes, chmodSecretFiles, hasCredsFor, listAuthFiles, prepareAuthDir } from '../src/whatsapp/baileysClient.js';

let awaitedBase: Awaited<ReturnType<typeof loadConfig>>;
test.before(async () => { awaitedBase = await loadConfig({}); });

const baseEnv = (overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv => ({ ...overrides });

test('parseAdapter defaults to mock and accepts baileys only', () => {
  assert.equal(parseAdapter(undefined), 'mock');
  assert.equal(parseAdapter(''), 'mock');
  assert.equal(parseAdapter('mock'), 'mock');
  assert.equal(parseAdapter('baileys'), 'baileys');
  assert.throws(() => parseAdapter('signal'), /WHATSAPP_ADAPTER/);
});

test('resolveAuthDir places session under DATA_DIR/auth by default', () => {
  assert.equal(resolveAuthDir('./data', {}), './data/auth');
  assert.equal(resolveAuthDir('/var/lib/wa', {}), '/var/lib/wa/auth');
  assert.equal(resolveAuthDir('/var/lib/wa', { AUTH_DIR: '/run/secret-auth' }), '/run/secret-auth');
});

test('owner and group JID validation rejects groups as owners and malformed JIDs', () => {
  assert.equal(validateOwnerJid('+62 800-0000-1234@s.whatsapp.net'), '6280000001234@s.whatsapp.net');
  assert.equal(validateOwnerJid('6280000001234:4@s.whatsapp.net'), '6280000001234:4@s.whatsapp.net');
  assert.equal(validateGroupJid('1203630000000@g.us'), '1203630000000@g.us');
  assert.throws(() => validateOwnerJid('1203630000000@g.us'), /phone-number JIDs/i);
  assert.throws(() => validateGroupJid('6280000001234@s.whatsapp.net'), /g\.us/i);
  assert.throws(() => validateOwnerJid('not-a-jid'), /phone-number JIDs/i);
  assert.equal(normalizeJid(' +62 812 '), '62812');
});

test('loadConfig parses adapter, owner list and computes authDir', async () => {
  const config = await loadConfig(baseEnv({ WHATSAPP_ADAPTER: 'baileys', OWNER_JIDS: '6280000001234@s.whatsapp.net', DATA_DIR: '/tmp/wa-x' }));
  assert.equal(config.adapter, 'baileys');
  assert.deepEqual(config.ownerJids, ['6280000001234@s.whatsapp.net']);
  assert.equal(config.authDir, '/tmp/wa-x/auth');
});

test('baileys mode refuses to start without allowlist; mock mode allows empty', async () => {
  const mock = await loadConfig(baseEnv({}));
  validateConfig(mock);
  assert.equal(mock.adapter, 'mock');
  const baileys = await loadConfig(baseEnv({ WHATSAPP_ADAPTER: 'baileys' }));
  assert.throws(() => validateConfig(baileys), /requires OWNER_JIDS/i);
});

test('baileys mode rejects malformed owner JIDs at validation time', async () => {
  const config = await loadConfig(baseEnv({ WHATSAPP_ADAPTER: 'baileys', OWNER_JIDS: 'not-a-jid' }));
  assert.throws(() => validateConfig(config), /phone-number JIDs/i);
});

test('auth helpers create a 0700 dir, report presence without exposing contents, and hide on empty dir', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wa-auth-'));
  try {
    const authDir = join(dir, 'auth');
    await prepareAuthDir(authDir);
    assert.equal(readdirSync(authDir).length, 0);
    assert.equal(await hasCredsFor(authDir, ['6280000001234@s.whatsapp.net']), false);
    writeFileSync(join(authDir, 'creds.json'), '{"me":{"id":"6280000001234@s.whatsapp.net"}}');
    writeFileSync(join(authDir, 'pre-key-1.json'), '{}');
    writeFileSync(join(authDir, 'pre-key-6280000001234.1.json'), '{}');
    assert.equal(await hasCredsFor(authDir, ['6289999999999@s.whatsapp.net']), false);
    assert.equal(await hasCredsFor(authDir, ['6280000001234@s.whatsapp.net']), true);
    assert.deepEqual(await listAuthFiles(authDir), ['creds.json', 'pre-key-1.json', 'pre-key-6280000001234.1.json']);
    assert.ok(await authDirSizeBytes(authDir) > 0);
    await chmodSecretFiles(authDir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('auth presence only matches configured owner JIDs, not any creds.json', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wa-auth-'));
  try {
    writeFileSync(join(dir, 'creds.json'), '{}');
    assert.equal(await hasCredsFor(dir, ['6280000001234@s.whatsapp.net']), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

import { parseBriefGroupAllowlist, parseBriefRecipient } from '../src/config.js';

test('brief config: empty recipient disables, JIDs validated, group allowlist must be group JIDs', () => {
  assert.equal(parseBriefRecipient(undefined), '');
  assert.equal(parseBriefRecipient('1000000000003@s.whatsapp.net'), '1000000000003@s.whatsapp.net');
  assert.equal(parseBriefRecipient('1203630000009@g.us'), '1203630000009@g.us');
  assert.throws(() => parseBriefRecipient('hello'));
  assert.deepEqual(parseBriefGroupAllowlist(undefined), []);
  assert.deepEqual(parseBriefGroupAllowlist('["1203630000009@g.us"]'), ['1203630000009@g.us']);
  assert.throws(() => parseBriefGroupAllowlist('["1000000000003@s.whatsapp.net"]'));
  assert.throws(() => parseBriefGroupAllowlist('not json'));
});

test('invalid JSON env values give a single-quote hint and never echo the value', async () => {
  const stripped = '[{name:SENTINEL_GROUP,jid:1203630000000@g.us}]'; // what the shell leaves after stripping double quotes
  await assert.rejects(loadConfig(baseEnv({ GROUP_ALLOWLIST: stripped })), (e: unknown) => {
    const m = (e as Error).message;
    return /single quotes/.test(m) && !m.includes('SENTINEL_GROUP') && !m.includes('1203630000000');
  });
  await assert.rejects(loadConfig(baseEnv({ BRIEF_GROUP_ALLOWLIST: '[SENTINEL_BRIEF@g.us]' })), (e: unknown) => {
    const m = (e as Error).message;
    return /single quotes/.test(m) && !m.includes('SENTINEL_BRIEF');
  });
});

test('wrongly shaped allowlists state the expected format and never echo the value', async () => {
  // GROUP_ALLOWLIST given as plain strings (the BRIEF format)
  await assert.rejects(loadConfig(baseEnv({ GROUP_ALLOWLIST: '["1203630000009@g.us"]' })), (e: unknown) => {
    const m = (e as Error).message;
    return /array of objects with name and jid/.test(m) && /\{"name"/.test(m) && !m.includes('1203630000009');
  });
  // BRIEF_GROUP_ALLOWLIST given as objects (the GROUP format)
  await assert.rejects(loadConfig(baseEnv({ BRIEF_GROUP_ALLOWLIST: '[{"name":"SENTINEL_NAME","jid":"1203630000009@g.us"}]' })), (e: unknown) => {
    const m = (e as Error).message;
    return /array of group JID strings/.test(m) && !m.includes('SENTINEL_NAME') && !m.includes('1203630000009');
  });
});

test('empty or blank env values count as unset (defaults apply, JSON vars do not fail)', async () => {
  const cfg = await loadConfig(baseEnv({
    GROUP_ALLOWLIST: '', BRIEF_GROUP_ALLOWLIST: '  ', GROUP_REPLY_ALLOWLIST: '', ORCA_REPLY_SETTLE_MS: '', ORCA_FOLLOW_UP_TTL_MS: '',
    DM_RATE_PER_MINUTE: '', TIMEZONE: '', BOT_NAME: '', DATA_DIR: '',
  }));
  assert.deepEqual(cfg.groups, []);
  assert.deepEqual(cfg.briefGroupAllowlist, []);
  assert.deepEqual(cfg.groupReplyAllowlist, []);
  assert.equal(cfg.orcaReplySettleMs, 10000);
  assert.equal(cfg.orcaFollowUpTtlMs, 600000);
  assert.equal(cfg.dmRatePerMinute, 5);
  assert.equal(cfg.timezone, 'Asia/Jakarta');
  assert.equal(cfg.botName, 'orca');
  assert.equal(cfg.dataDir, './data');
  validateConfig(cfg);
});

test('invalid TIMEZONE fails validation; valid IANA names pass', async () => {
  assert.throws(() => validateConfig({ ...(awaitedBase), timezone: 'Mars/Olympus' }), /TIMEZONE/);
  validateConfig({ ...awaitedBase, timezone: 'UTC' });
  validateConfig({ ...awaitedBase, timezone: 'America/New_York' });
});

test('a group BRIEF_RECIPIENT outside BRIEF_GROUP_ALLOWLIST is a startup error', async () => {
  const group = '1203630000001@g.us';
  assert.throws(() => validateConfig({ ...awaitedBase, briefRecipient: group }), /BRIEF_GROUP_ALLOWLIST/);
  validateConfig({ ...awaitedBase, briefRecipient: group, briefGroupAllowlist: [group] });
  validateConfig({ ...awaitedBase, briefRecipient: '6280000001234@s.whatsapp.net' });
});

test('numeric config errors name the variable and never echo the value', async () => {
  for (const key of ['DM_RATE_PER_MINUTE', 'GROUP_REPLY_MAX_PER_WINDOW', 'ORCA_REPLY_SETTLE_MS', 'ORCA_FOLLOW_UP_TTL_MS', 'DIGEST_HOURS', 'OUTBOX_POLL_MS', 'MAX_TEXT_LENGTH']) {
    await assert.rejects(loadConfig(baseEnv({ [key]: 'abc-secret-9' })), (e: Error) => e.message.includes(key) && !e.message.includes('abc-secret-9'), key);
    await assert.rejects(loadConfig(baseEnv({ [key]: '-1' })), (e: Error) => e.message.includes(key), key);
  }
  assert.throws(() => validateConfig({ ...awaitedBase, ...{ dmRatePerMinute: 2.5 } }), /DM_RATE_PER_MINUTE/);
  assert.throws(() => validateConfig({ ...awaitedBase, groupReplyMaxPerWindow: 0.5 }), /GROUP_REPLY_MAX_PER_WINDOW/);
});
