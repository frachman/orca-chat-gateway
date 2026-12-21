import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GatewayStore } from '../src/store.js';
import { processOutbox } from '../src/outbox.js';
test('stale brief is marked missed and not sent',async()=>{const d=mkdtempSync(join(tmpdir(),'outbox-'));const o=join(d,'briefs');const db=new GatewayStore(join(d,'db.sqlite'));mkdirSync(o,{recursive:true});writeFileSync(join(o,'brief-2020-01-01.md'),'brief');let sent=0;const adapter={sendText:async()=>{sent++;}} as never;const r=await processOutbox({dir:o,recipient:'1000000000000@s.whatsapp.net',briefGroupAllowlist:[],maxAgeHours:6,timezone:'Asia/Jakarta',adapter,store:db,now:new Date('2020-01-02T00:00:00Z')});assert.deepEqual(r,{sent:0,missed:1,skipped:0,failed:0,disabled:false});assert.equal(sent,0);db.close();rmSync(d,{recursive:true,force:true});});

import { readFileSync } from 'node:fs';
import { FakeAdapter, TEST_BRIEF_GROUP, TEST_BRIEF_RECIPIENT, TEST_GROUP } from './fakes.js';

function briefSetup(date: string) {
  const d = mkdtempSync(join(tmpdir(), 'outbox-f4-'));
  const o = join(d, 'briefs');
  mkdirSync(o, { recursive: true });
  writeFileSync(join(o, `brief-${date}.md`), 'Good morning brief');
  const store = new GatewayStore(join(d, 'db.sqlite'));
  return { d, o, store, cleanup: () => { store.close(); rmSync(d, { recursive: true, force: true }); } };
}
const FRESH = new Date('2026-12-18T01:00:00Z'); // 08:00 Asia/Jakarta, 1h after the 07:00 brief time

test('brief is sent to a DM recipient, once, and a restart does not resend it', async () => {
  const { o, store, d, cleanup } = briefSetup('2026-12-18');
  try {
    const adapter = new FakeAdapter();
    const deps = { dir: o, recipient: TEST_BRIEF_RECIPIENT, briefGroupAllowlist: [], maxAgeHours: 6, timezone: 'Asia/Jakarta', adapter, store, now: FRESH };
    assert.deepEqual(await processOutbox(deps), { sent: 1, missed: 0, skipped: 0, failed: 0, disabled: false });
    assert.equal(adapter.sent.length, 1);
    assert.equal(adapter.sent[0]!.jid, TEST_BRIEF_RECIPIENT);
    assert.equal(adapter.sent[0]!.text, readFileSync(join(o, 'brief-2026-12-18.md'), 'utf8'));
    store.close();
    const store2 = new GatewayStore(join(d, 'db.sqlite'));
    const r2 = await processOutbox({ ...deps, store: store2 });
    assert.equal(r2.sent, 0);
    assert.equal(r2.skipped, 1);
    assert.equal(adapter.sent.length, 1);
    store2.close();
  } finally { try { cleanup(); } catch { /* already closed */ rmSync(d, { recursive: true, force: true }); } }
});

test('brief to a group is sent only when the group is in BRIEF_GROUP_ALLOWLIST', async () => {
  const { o, store, cleanup } = briefSetup('2026-12-18');
  try {
    const adapter = new FakeAdapter();
    adapter.configureBriefSends([TEST_BRIEF_GROUP]);
    const base = { dir: o, maxAgeHours: 6, timezone: 'Asia/Jakarta', adapter, store, now: FRESH };
    // Not allowlisted: disabled, nothing sent, nothing claimed.
    const denied = await processOutbox({ ...base, recipient: TEST_BRIEF_GROUP, briefGroupAllowlist: [] });
    assert.equal(denied.disabled, true);
    assert.equal(adapter.sent.length, 0);
    // A monitored group is never a brief target either.
    const monitored = await processOutbox({ ...base, recipient: TEST_GROUP, briefGroupAllowlist: [TEST_BRIEF_GROUP] });
    assert.equal(monitored.disabled, true);
    assert.equal(adapter.sent.length, 0);
    // Allowlisted: sent.
    const ok = await processOutbox({ ...base, recipient: TEST_BRIEF_GROUP, briefGroupAllowlist: [TEST_BRIEF_GROUP] });
    assert.equal(ok.sent, 1);
    assert.equal(adapter.sent[0]!.jid, TEST_BRIEF_GROUP);
  } finally { cleanup(); }
});

test('empty BRIEF_RECIPIENT disables the outbox and an invalid one throws', async () => {
  const { o, store, cleanup } = briefSetup('2026-12-18');
  try {
    const adapter = new FakeAdapter();
    const base = { dir: o, adapter, store, now: FRESH };
    assert.equal((await processOutbox({ ...base, recipient: '' })).disabled, true);
    await assert.rejects(() => processOutbox({ ...base, recipient: 'not-a-jid' }), /Invalid BRIEF_RECIPIENT/);
    await assert.rejects(() => processOutbox({ ...base, recipient: '123@newsletter' }), /Invalid BRIEF_RECIPIENT/);
    assert.equal(adapter.sent.length, 0);
  } finally { cleanup(); }
});

test('a failed brief send is recorded and never retried automatically', async () => {
  const { o, store, cleanup } = briefSetup('2026-12-18');
  try {
    const adapter = new FakeAdapter();
    adapter.failNextSend = true;
    const deps = { dir: o, recipient: TEST_BRIEF_RECIPIENT, now: FRESH, adapter, store };
    assert.equal((await processOutbox(deps)).failed, 1);
    assert.equal((await processOutbox(deps)).sent, 0);
    assert.equal(adapter.sent.length, 0);
  } finally { cleanup(); }
});

import { resolveBriefTarget } from '../src/outbox.js';
import { validateConfig } from '../src/config.js';
import { testConfig } from './fakes.js';
import { statSync } from 'node:fs';

test('overlap between monitored and brief groups is rejected by validateConfig and resolveBriefTarget', async () => {
  assert.throws(() => validateConfig(testConfig({ briefGroupAllowlist: [TEST_GROUP] })), /must not overlap/);
  assert.throws(() => validateConfig(testConfig({ briefRecipient: TEST_GROUP })), /monitored group/);
  validateConfig(testConfig({ briefRecipient: TEST_BRIEF_GROUP, briefGroupAllowlist: [TEST_BRIEF_GROUP] }));
  assert.deepEqual(resolveBriefTarget(TEST_GROUP, [TEST_GROUP], [TEST_GROUP]), { ok: false, reason: 'overlap' });
  assert.deepEqual(resolveBriefTarget(TEST_GROUP, [], [TEST_GROUP]), { ok: false, reason: 'monitored_group' });
  assert.equal(resolveBriefTarget(TEST_BRIEF_GROUP, [TEST_BRIEF_GROUP], [TEST_GROUP]).ok, true);
  const { o, store, cleanup } = briefSetup('2026-12-18');
  try {
    const adapter = new FakeAdapter();
    adapter.configureBriefSends([TEST_GROUP]);
    await assert.rejects(() => processOutbox({ dir: o, recipient: TEST_GROUP, briefGroupAllowlist: [TEST_GROUP], monitoredGroups: [TEST_GROUP], adapter, store, now: FRESH }), /Invalid brief config/);
    assert.equal(adapter.sent.length, 0);
  } finally { cleanup(); }
});

test('FakeAdapter-style sendText refuses all groups while sendBrief honors the allowlist', async () => {
  const adapter = new FakeAdapter();
  adapter.configureBriefSends([TEST_BRIEF_GROUP]);
  await assert.rejects(() => adapter.sendText(TEST_BRIEF_GROUP, 'x'));
  await adapter.sendBrief(TEST_BRIEF_GROUP, 'x');
  await assert.rejects(() => adapter.sendBrief(TEST_GROUP, 'x'));
});

test('data dir is 0700, DB files and digest files are 0600', async () => {
  const d = mkdtempSync(join(tmpdir(), 'perm-'));
  const dataDir = join(d, 'data');
  const store = new GatewayStore(join(dataDir, 'gateway.db'));
  try {
    const { writeDigest } = await import('../src/groups.js');
    await writeDigest({ filePath: join(dataDir, 'digest-2026-12-18.md'), date: '2026-12-18', start: '', end: '', messageCount: 0, gapDetected: false, truncated: false, full: 'x' });
    assert.equal(statSync(dataDir).mode & 0o777, 0o700);
    assert.equal(statSync(join(dataDir, 'gateway.db')).mode & 0o777, 0o600);
    assert.equal(statSync(join(dataDir, 'digest-2026-12-18.md')).mode & 0o777, 0o600);
  } finally { store.close(); rmSync(d, { recursive: true, force: true }); }
});
