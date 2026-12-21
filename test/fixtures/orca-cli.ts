// Orca CLI 1.4.310 output fixtures. Shapes were taken from the installed CLI
// (`orca orchestration check --peek --json`, `--full --json`, `send --json`,
// and an `ok:false` error); every value below is synthetic.

export const QUESTION_ID = 'msg_q0000000000a';
export const REPLY_ID = 'msg_r0000000000b';

// `check --peek --json` on an empty mailbox (concise view).
export const CHECK_EMPTY_CONCISE = '{"ok":true,"result":{"messages":[]}}\n';

// `check --peek --full --json` on an empty mailbox (pretty-printed).
export const CHECK_EMPTY_FULL = `${JSON.stringify({
  id: '00000000-0000-4000-8000-000000000001',
  ok: true,
  result: { runId: 'run_000000000000', messages: [], count: 0, acknowledged: null },
  _meta: { runtimeId: '00000000-0000-4000-8000-0000000000ff' },
}, null, 2)}\n`;

// A raw mailbox row as `--full --json` returns it: the bot's answer to our
// question (`orchestration reply`) has type "status", subject "Re: ...",
// thread_id = question id, and payload is a JSON *string* built by the server:
// {"requestId":<question id>,"botAnswer":{from, answers, next}} (guidance for the recipient).
// An acceptance and the final answer look the same; nothing marks "final".
export function fullRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: REPLY_ID,
    run_id: 'run_000000000000',
    delivery_contract: 'current_delivery',
    from_handle: 'bot:testbot',
    to_handle: 'term_00000000',
    subject: 'Re: WhatsApp DM synthetic',
    body: 'synthetic reply body',
    type: 'status',
    priority: 'normal',
    thread_id: QUESTION_ID,
    payload: JSON.stringify({ requestId: QUESTION_ID, botAnswer: { from: 'testbot', answers: 'synthetic question', next: 'synthetic guidance' } }),
    delivered_at: '2026-12-18 00:00:06',
    created_at: '2026-12-18 00:00:06',
    ...overrides,
  };
}

export function checkFull(rows: Record<string, unknown>[], extra: Record<string, unknown> = {}): string {
  return `${JSON.stringify({
    id: '00000000-0000-4000-8000-000000000002',
    ok: true,
    // Current runtimes mark a consumed batch handled: deliveryAcknowledged true.
    result: { runId: 'run_000000000000', deliveryId: rows.length ? 'dlv_000000000000' : null, messages: rows, count: rows.length, ...(rows.length ? { deliveryAcknowledged: true } : {}), replayed: false, acknowledged: null, ...extra },
    _meta: { runtimeId: '00000000-0000-4000-8000-0000000000ff' },
  }, null, 2)}\n`;
}

// Concise `--json` row: `from` instead of from_handle, no thread_id, payload as an object.
export const CHECK_CONCISE_WITH_PAYLOAD = `${JSON.stringify({
  ok: true,
  result: { messages: [{ id: REPLY_ID, type: 'status', from: 'bot:testbot', subject: 'Re: synthetic', body: 'synthetic reply body', payload: { requestId: QUESTION_ID, botAnswer: { from: 'testbot', answers: 'q', next: 'n' } } }] },
})}\n`;

// `send --to bot:<name> --type question --json`.
export const SEND_OK = `{"ok":true,"result":{"messageId":"${QUESTION_ID}"}}\n`;

// `--json` failure: JSON on stdout, exit 1, text copy on stderr. The message
// is synthetic but stands in for text that may echo caller data.
export function errorJson(code: string): string {
  return `${JSON.stringify({ ok: false, error: { code, message: 'SECRET-ECHO synthetic detail' } })}\n`;
}
export function errorStderr(code: string): string {
  return `error: ${code}: SECRET-ECHO synthetic detail\n`;
}

// What `check --format json` printed (the root cause): local text, not JSON.
export const CHECK_TEXT_NO_MESSAGES = 'No messages.\n';
