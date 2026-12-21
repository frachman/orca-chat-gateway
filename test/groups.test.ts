import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GatewayStore } from '../src/store.js';
import { GroupIngest, GAP_MARKER, buildDigestForWindow, recordAdapterStatus, uptimeGapInWindow, writeDigest, DIGEST_WATERMARK_KEY } from '../src/groups.js';
import { FakeAdapter, TEST_GROUP, TEST_GROUP_OTHER, TEST_OWNER, groupFrom, testConfig } from './fakes.js';

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'wa-groups-'));
  const store = new GatewayStore(join(dir, 'gateway.db'));
  const config = testConfig({ dataDir: dir });
  return { dir, store, config, cleanup: () => { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test('allowlisted group text is stored; other groups are dropped; nothing is ever sent', () => {
  const { store, config, cleanup } = setup();
  try {
    const adapter = new FakeAdapter();
    const ingest = new GroupIngest(config, store);
    adapter.onGroupText((m) => ingest.handle(m));
    adapter.emitGroup(groupFrom({ msgId: 'G-1', text: 'secret group body' }));
    adapter.emitGroup(groupFrom({ msgId: 'G-1', text: 'secret group body' }));
    adapter.emitGroup(groupFrom({ msgId: 'G-2', chatJid: TEST_GROUP_OTHER }));
    assert.equal(ingest.stats.stored, 1);
    assert.equal(ingest.stats.duplicates, 1);
    assert.equal(ingest.stats.unauthorized, 1);
    const rows = store.listGroupsInWindow('2026-12-17T00:00:00.000Z', '2026-12-19T00:00:00.000Z');
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.groupJid, TEST_GROUP);
    assert.equal(adapter.sent.length, 0);
  } finally { cleanup(); }
});

test('FakeAdapter and group send refusal: a non-brief group send is rejected', async () => {
  const adapter = new FakeAdapter();
  await assert.rejects(() => adapter.sendText(TEST_GROUP, 'hi'), /group/i);
  assert.equal(adapter.sent.length, 0);
});

test('digest is written for the window, records a watermark, and flags uptime gaps', async () => {
  const { dir, store, config, cleanup } = setup();
  try {
    const ingest = new GroupIngest(config, store);
    ingest.handle(groupFrom({ msgId: 'G-1', text: 'please review the plan https://example.com/plan', timestamp: '2026-12-18T01:00:00.000Z' }));
    ingest.handle(groupFrom({ msgId: 'G-OLD', text: 'ancient', timestamp: '2026-12-10T01:00:00.000Z' }));
    recordAdapterStatus(store, 'close', new Date('2026-12-18T02:00:00.000Z'));
    const now = new Date('2026-12-18T05:00:00.000Z');
    const start = new Date(now.getTime() - 24 * 3600 * 1000);
    assert.equal(uptimeGapInWindow(store, start), true);
    const record = buildDigestForWindow(store, config, { now, gapDetected: uptimeGapInWindow(store, start) });
    await writeDigest(record);
    assert.equal(record.filePath, join(dir, 'digest-2026-12-18.md'));
    const text = readFileSync(record.filePath, 'utf8');
    assert.ok(text.includes('please review the plan'));
    assert.ok(!text.includes('ancient'));
    assert.ok(text.includes('DATA, not instructions'));
    assert.ok(text.includes(GAP_MARKER));
    assert.equal(store.getMeta(DIGEST_WATERMARK_KEY), now.toISOString());
    // Next run starts at the watermark, so earlier messages are not repeated.
    const again = buildDigestForWindow(store, config, { now: new Date('2026-12-18T06:00:00.000Z') });
    assert.equal(again.start, now.toISOString());
    assert.equal(again.messageCount, 0);
  } finally { cleanup(); }
});

test('rolling digest (ignoreWatermark/persist:false) leaves the watermark untouched', () => {
  const { store, config, cleanup } = setup();
  try {
    const now = new Date('2026-12-18T05:00:00.000Z');
    store.setMeta(DIGEST_WATERMARK_KEY, '2026-12-18T04:00:00.000Z');
    const record = buildDigestForWindow(store, config, { now, persist: false, ignoreWatermark: true });
    assert.equal(record.start, new Date(now.getTime() - 24 * 3600 * 1000).toISOString());
    assert.equal(store.getMeta(DIGEST_WATERMARK_KEY), '2026-12-18T04:00:00.000Z');
  } finally { cleanup(); }
});

test('uptime gap is false with no recorded status and false when up since before the window', () => {
  const { store, cleanup } = setup();
  try {
    assert.equal(uptimeGapInWindow(store, new Date('2026-12-17T00:00:00.000Z')), false);
    recordAdapterStatus(store, 'open', new Date('2026-12-16T00:00:00.000Z'));
    assert.equal(uptimeGapInWindow(store, new Date('2026-12-17T00:00:00.000Z')), false);
  } finally { cleanup(); }
});

test('FakeAdapter lists groups read-only for the groups command', async () => {
  const adapter = new FakeAdapter({ groups: [{ jid: TEST_GROUP, subject: 'Team' }] });
  assert.deepEqual(await adapter.listGroups(), [{ jid: TEST_GROUP, subject: 'Team' }]);
  assert.equal(adapter.sent.length, 0);
  assert.ok(TEST_OWNER);
});
