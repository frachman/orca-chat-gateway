# Roadmap

Where the project stands. Phases F2 to F5 are implemented; the project is still pre-alpha, and the Baileys pilot is meant for a single owner on a dedicated number. Planned items are not promises.

| Phase | Planned work | Status |
| --- | --- | --- |
| F2 | Gateway skeleton, local persistence, interfaces, safety/docs/CI | Done |
| F3 | Limited Baileys pilot, linked-device onboarding (`link`), owner DM only, text only | Current (controlled pilot) |
| F3b | Read-only group digest and daily owner brief delivery | Done in F4 |
| F4 | End-to-end wiring: DM loop, group ingest, digest, brief outbox, `groups` | Done |
| F4b | Operational hardening, retention purge, auditability | Planned |
| F4c | Survive long outages, local status file, optional watchdog | Done |
| F5 | Owner mention replies in allowlisted groups (default off) | Done |
| F6 | Media handling after threat-model review | Future |

## F3 status

Implemented behind an explicit opt-in (`WHATSAPP_ADAPTER=baileys`):

- `baileys@7.2.4` (MIT) adapter with socket lifecycle, reconnect/backoff, and `status` events.
- Session/auth stored under `DATA_DIR/auth` with owner-only permissions; never logged or committed.
- Owner-only DM allowlist enforced before storage/orchestration; non-allowlisted senders dropped and counted.
- Read-only group path: monitored (`GROUP_ALLOWLIST`) group text only, never replied to; `sendText` defensively refuses group JIDs.
- Text extraction only; media, stickers, reactions, polls, and protocol messages ignored.
- Local pairing flow (`pnpm run link`), `doctor` without connecting, and safety/docs updates.

Out of scope for F3 (later phases added group replies and the correlated reply loop): media and digest changes.

## F4 status

- `run` wires the DM loop (gate, dedupe, orchestrate, correlated reply with quote, timeout/replay), read-only group ingest, hourly digest refresh, and the brief outbox poller.
- New commands: `groups`, `digest`, `send-brief`; new config: `BRIEF_RECIPIENT`, `BRIEF_GROUP_ALLOWLIST`, `BRIEF_MAX_AGE_HOURS`, `DIGEST_HOURS`, `OUTBOX_POLL_MS`.
- Tests use fake adapters and a fake orchestrator; nothing connects to WhatsApp or Orca.

- `DM_RATE_PER_MINUTE` is enforced for all outgoing sends. Not yet enforced (planned F4b): retention purge.

Out of scope: media, auto-replies to monitored groups, LLM summaries, creating the Orca daily automation.

## F5 status

- Selected reply groups can also feed the digest with `DIGEST_REPLY_GROUPS` (default none). See [group-modes.md](group-modes.md#reply-groups-in-the-digest).
- Owner-mention replies in `GROUP_REPLY_ALLOWLIST` groups (default off): fixed commands summary / action items (EN + ID), capped window, untrusted-DATA prompt wrapper, quoted reply via the dedicated `sendGroupReply`, per-group cap plus the shared limiter. See [security](security.md#group-mention-replies-f5-default-off).
- Fix after the first live run: every group reply failed with `TypeError` (`group_reply_failed`, nothing sent, no Orca call). The quote passed to Baileys had only a key; Baileys 7.2.4 builds `contextInfo.quotedMessage` from the quoted message content and threw. Quotes now always carry the mention's text, and a regression test runs real-shaped group upserts through the real Baileys message builder. `group_reply_failed` now records a safe error class and top stack frame, and the command parser accepts real client formats (mention tokens incl. LID digits and display names, markup, unicode spaces, NFKC, punctuation, emoji).
