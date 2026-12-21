import test from 'node:test';
import assert from 'node:assert/strict';
import { extractText, gateMessage, jidServer, normalizeJidForMatch, timestampToIso, isLiveUpsert, type GateConfig, type RawMessageLike } from '../src/whatsapp/gate.js';

const config: GateConfig = {
  ownerJids: ['6280000001234@s.whatsapp.net'],
  groups: [{ jid: '1203630000000@g.us' }],
};

const dmKey = (overrides: Partial<NonNullable<RawMessageLike['key']>> = {}) => ({
  id: 'MSG1', remoteJid: '6280000001234@s.whatsapp.net', fromMe: false, ...overrides,
});

test('allowlisted owner DM text passes the gate', () => {
  const result = gateMessage({ key: dmKey(), message: { conversation: 'hello' }, messageTimestamp: 1700000000 }, config);
  assert.equal(result.kind, 'dm');
  if (result.kind !== 'dm') return;
  assert.equal(result.message.msgId, 'MSG1');
  assert.equal(result.message.chatJid, '6280000001234@s.whatsapp.net');
  assert.equal(result.message.senderJid, '6280000001234@s.whatsapp.net');
  assert.equal(result.message.text, 'hello');
  assert.equal(result.message.timestamp, '2023-11-14T22:13:20.000Z');
});

test('non-allowlisted DM sender is dropped before any store/handler', () => {
  const result = gateMessage({ key: dmKey({ remoteJid: '6289999999999@s.whatsapp.net' }), message: { conversation: 'hi' } }, config);
  assert.deepEqual(result, { kind: 'skip', reason: 'dm_not_allowlisted' });
});

test('group message from allowlisted group passes, non-allowlisted group dropped', () => {
  const allowed = gateMessage({
    key: { id: 'G1', remoteJid: '1203630000000@g.us', fromMe: false, participant: '6280000001234@s.whatsapp.net' },
    message: { conversation: 'group text' }, messageTimestamp: 1700000000,
  }, config);
  assert.equal(allowed.kind, 'group');
  if (allowed.kind === 'group') {
    assert.equal(allowed.message.chatJid, '1203630000000@g.us');
    assert.equal(allowed.message.senderJid, '6280000001234@s.whatsapp.net');
    assert.equal(allowed.message.text, 'group text');
  }
  const denied = gateMessage({
    key: { id: 'G2', remoteJid: '1203639999999@g.us', fromMe: false, participant: '6280000001234@s.whatsapp.net' },
    message: { conversation: 'group text' },
  }, config);
  assert.deepEqual(denied, { kind: 'skip', reason: 'group_not_allowlisted' });
});

test('status/broadcast and newsletter JIDs are skipped', () => {
  assert.equal(gateMessage({ key: { id: 'S1', remoteJid: 'status@broadcast' }, message: { conversation: 'x' } }, config).kind, 'skip');
  assert.equal(gateMessage({ key: { id: 'N1', remoteJid: '12345@newsletter' }, message: { conversation: 'x' } }, config).kind, 'skip');
  assert.equal(gateMessage({ key: { id: 'B1', remoteJid: '12345@broadcast' }, message: { conversation: 'x' } }, config).kind, 'skip');
});

test('own outbound echo (fromMe) is ignored', () => {
  const result = gateMessage({ key: dmKey({ fromMe: true }), message: { conversation: 'sent' } }, config);
  assert.deepEqual(result, { kind: 'skip', reason: 'from_self' });
});

test('text extraction handles representative message shapes and ignores non-text', () => {
  // plain conversation
  assert.equal(extractText({ conversation: 'plain' })?.text, 'plain');
  // extendedTextMessage (with link/formatting)
  assert.equal(extractText({ extendedTextMessage: { text: 'rich text' } })?.text, 'rich text');
  // ephemeral wrapper around an extended text
  assert.equal(extractText({ ephemeralMessage: { message: { extendedTextMessage: { text: 'ephemeral' } } } })?.text, 'ephemeral');
  // edited message wrapper
  assert.equal(extractText({ editedMessage: { message: { conversation: 'fixed' } } })?.text, 'fixed');
  // media/stickers/reactions/polls/protocol are ignored
  assert.equal(extractText({ imageMessage: { caption: 'not text' } }), null);
  assert.equal(extractText({ stickerMessage: {} }), null);
  assert.equal(extractText({ reactionMessage: { text: '👍' } }), null);
  assert.equal(extractText({ pollCreationMessage: { name: 'q' } }), null);
  assert.equal(extractText({ protocolMessage: { type: 0 } }), null);
  assert.equal(extractText({ videoMessage: { caption: 'cap' } }), null);
});

test('quoted reply context yields a quote key from contextInfo', () => {
  const extracted = extractText({
    extendedTextMessage: {
      text: 'reply body',
      contextInfo: { stanzaId: 'ORIGINAL', remoteJid: '6280000001234@s.whatsapp.net', participant: '6280000001234@s.whatsapp.net' },
    },
  });
  assert.ok(extracted);
  assert.equal(extracted.text, 'reply body');
  assert.deepEqual(extracted.quoteKey, { id: 'ORIGINAL', remoteJid: '6280000001234@s.whatsapp.net', participant: '6280000001234@s.whatsapp.net' });
});

test('device-suffixed JIDs and LID-addressed DMs resolve against the allowlist', () => {
  const withDevice = gateMessage({ key: dmKey({ remoteJid: '6280000001234:4@s.whatsapp.net' }), message: { conversation: 'hi' } }, config);
  assert.equal(withDevice.kind, 'dm');
  const lidAddressed = gateMessage({ key: dmKey({ remoteJid: '123456@lid', remoteJidAlt: '6280000001234@s.whatsapp.net' }), message: { conversation: 'hi' } }, config);
  assert.equal(lidAddressed.kind, 'dm');
  assert.equal(normalizeJidForMatch('6280000001234:4@s.whatsapp.net'), '6280000001234@s.whatsapp.net');
  assert.equal(jidServer('1203630000000@g.us'), 'g.us');
});

test('only notify upserts are considered live', () => {
  assert.equal(isLiveUpsert('notify'), true);
  assert.equal(isLiveUpsert('append'), false);
  assert.equal(isLiveUpsert(undefined), false);
});

test('timestamp normalization handles seconds, strings, and objects', () => {
  assert.equal(timestampToIso(1700000000), '2023-11-14T22:13:20.000Z');
  assert.equal(timestampToIso('1700000000'), '2023-11-14T22:13:20.000Z');
  assert.equal(timestampToIso({ low: 1700000000 }), '2023-11-14T22:13:20.000Z');
});
