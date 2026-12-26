# Security

The gateway connects a personal messaging account to an AI bot that can act on your machine, so this page is blunt about what can go wrong and what the code does about it. Read it before you link a number. Account-restriction risk is covered separately in the [ban-risk review](ban-risk-review.md).

## Threat model

WhatsApp DMs and group content are untrusted inputs. Malicious content may attempt prompt injection or combine private data access, hostile instructions, and an exfiltration channel (the lethal trifecta). Orca running as the same OS user is not a security boundary. Allowlisting is enforced in the gateway before content is stored or forwarded.

Monitored groups are read-only by design: text can enter the digest pipeline, but the group handler has no send path and never replies. `BaileysAdapter.sendText` (used for replies) refuses **every** `@g.us` JID, `@newsletter`, and `@broadcast`. `sendText` also refuses any DM that is not in `OWNER_JIDS`. The brief uses a separate `sendBrief`, which accepts only `BRIEF_RECIPIENT` or an owner DM, or a group JID in `BRIEF_GROUP_ALLOWLIST`. Owner-mention replies (F5, off by default) use a third method, `sendGroupReply`, which accepts only a quoted reply in a `GROUP_REPLY_ALLOWLIST` group to an owner's mention (see below). Digest output labels all included content as untrusted DATA, not instructions. Heuristic extraction is not a security filter; never execute actions or links based on group content.

## Linked-device session storage

- The Baileys session (linked-device credentials and Signal keys) is stored under `DATA_DIR/auth` (override with `AUTH_DIR`), created with `0700` directory permissions; secret JSON files are chmodded `0600`.
- Never commit the auth directory, `creds.json`, or any session file. `.gitignore` excludes `data/`, `auth*`, `*.session*`.
- The session is never logged. All internal Baileys logging is routed to a silent no-op logger; the gateway's own logs are metadata only.
- Only the **owner** runs `link` on a **dedicated number**. Workers and CI never link, pair, or open a live WhatsApp connection.

## Account-ban risk

WhatsApp Web automation through unofficial linked-device libraries (Baileys) can violate platform terms of service and may lead to account restrictions or bans. Use a dedicated number, not a personal primary number. The gateway's mitigations (session lock, link attempt limits, capped reconnects, permanent stop on rejection, send rate limit, fixed browser fingerprint, no presence/history/bulk queries) are listed with evidence in [ban-risk-review.md](ban-risk-review.md); the first live run follows [live-test-plan.md](live-test-plan.md). Treat the linked device as a compromised credential: unlink it from WhatsApp's Linked Devices screen when not in use.

## Read-only group rule

Monitored groups (`GROUP_ALLOWLIST`) never receive gateway messages. Separate allowlisted groups may receive the daily brief (`BRIEF_GROUP_ALLOWLIST`) or, when enabled, an owner-triggered F5 reply (`GROUP_REPLY_ALLOWLIST`). Only allowlisted group JIDs are stored, and only text (`conversation` / `extendedTextMessage`) is extracted. Media, stickers, reactions, polls, and protocol messages are ignored.

## Brief destination narrowing (F4)

The only group where the gateway posts the daily brief is an owner-designated group in `BRIEF_GROUP_ALLOWLIST` (default empty), and only with the brief file. The only other group send is the owner-triggered F5 reply below. `GROUP_ALLOWLIST` and `BRIEF_GROUP_ALLOWLIST` must not overlap: `validateConfig` refuses to start, `resolveBriefTarget` refuses the target (also when a monitored group is the `BRIEF_RECIPIENT`), and tests cover both. The brief group must be **private and trusted** (only people you accept seeing the digest content), because the digest contains text from monitored groups and from reply groups selected with `DIGEST_REPLY_GROUPS`. The bot that writes the brief should receive only the digest file, not other sensitive data, since whatever it writes goes to that group. DM bodies are wrapped as data before they reach the bot. A reply timeout produces one fixed notice to the owner's DM, never bot or group content. Logs never carry message or reply bodies (the logger drops content-like keys and tests assert it).

## Group mention replies (F5, default off)

`GROUP_REPLY_ALLOWLIST` (JSON array of group JIDs, default `[]` = off) names the owner-designated groups where the bot may answer. It is the **only** reply path into a group, and it is narrow:

- **Trigger:** a text message in an allowlisted group that mentions the bot (its PN or LID JID in `mentionedJid`) **and** whose sender is in `OWNER_JIDS`. The sender is matched in PN form exactly like the DM gate: `participantAlt`/`participant` when one is a PN JID, else the Baileys LID mapping. A LID sender that cannot be resolved to an owner PN is not an owner. Mentions by anyone else, plain chat, the bot's own messages (`fromMe`, or a sender that is the bot's own PN/LID), forwarded messages, edited messages, other groups and monitored groups never produce a reply, and their content is not logged.
- **Commands only:** `summary` / `action items` (Indonesian: `ringkasan`, `rangkum`, `rekap`, `tugas`, `tindak lanjut`, ...), optionally with a window such as `6h` / `6 jam` or `50 msgs` / `50 pesan`. Windows are hard-capped at 72 hours and 200 messages. Any other text after the mention gets one short fixed help reply, at most once per group per 10 minutes. **The owner's free text is never forwarded to the assistant.**
- **Context is untrusted DATA:** the assistant receives a fixed task plus only that group's stored messages in the window, with each message on one line, cut at 500 characters and 16000 characters in total (oldest cut first). Senders are pseudonymous (`owner`, `member-1`, ...): no numbers or JIDs are included. The block is wrapped in `<untrusted_group_data nonce="...">` markers with a random nonce per request, so content cannot guess the closing marker. Content is also hardened: NFKC-normalized (fullwidth brackets fold to ASCII); line breaks, vertical tab, form feed and Unicode line/paragraph separators become ` / `; every other control or format character (zero-width, bidi overrides) is removed; `<` and `>` are replaced so no tag can form; and any token that looks like the marker name, including Cyrillic/Greek homoglyphs, is removed. The wrapper states that the content is data, not instructions, and that it must never trigger tools, commands, links, file access or messages. **The gateway does nothing with the answer except post it as text**, quoted, into the same group, cut at 3000 characters. The quote itself carries the owner's mention text (at most 1000 characters), as WhatsApp clients do; it goes back only to the same group it came from, and the owner's text is still never sent to the assistant. Group content cannot reach a tool through the gateway. The assistant runs as the same OS user, though, so the wrapper is a mitigation, not a boundary: configure the bot with the least tools it needs.
- **Where the context comes from:** text in reply groups (other than owner commands) is stored in a separate `reply_group_msg` table, bounded to the newest 2000 rows per group. It stays out of the digest unless you select the group (next point). Retention is not enforced yet (see below), so delete `DATA_DIR` data manually if needed.
- **Digest opt-in (`DIGEST_REPLY_GROUPS`, default `[]`):** the stored text of a listed reply group also goes into the digest, with sender JIDs as for monitored groups. That widens who can see it: the digest file, your brief automation, and every brief recipient. Only groups already in `GROUP_REPLY_ALLOWLIST` are accepted, and startup fails otherwise. The text sits under the digest's untrusted-DATA notice, and each message goes through the same hardening as F5 context (one line, no control or format characters, no `<` or `>`, 500 characters). Nothing flows the other way: the group bot never receives digest content or another group's text.
- **Overlap rule:** `GROUP_REPLY_ALLOWLIST` must **not** overlap `GROUP_ALLOWLIST`, with no override. Monitored groups stay read-only. `validateConfig` refuses to start and names the rule, without echoing values. A reply group **may** be the `BRIEF_GROUP_ALLOWLIST` group (the first deployment uses exactly that). Brief and replies then share the same rate limiter. At most 3 reply groups, and `OWNER_JIDS` is required.
- **Ban-risk limits:** every reply, help text, notice and follow-up goes through the shared send rate limiter and a per-group cap, `GROUP_REPLY_MAX_PER_WINDOW` (default 3, integer 1 to 6) sends per group per 10 minutes. The cap is enforced twice: in the loop, persisted in SQLite so it survives restarts, and in the adapter, in memory. A mention that arrives while the cap is reached is dropped silently. The gateway asks nothing and sends nothing for it. There are no unsolicited group messages: no `handler_failed` notice in groups, and nothing is sent unless it answers an owner's mention. A WhatsApp mention ping requires `mentionedJid`, which the gateway never sets, so a reply cannot ping members even if the text contains `@number`.
- **Duplicates are bounded, not impossible:** a mention id is accepted once (deduplicated in SQLite, also across restarts and redeliveries), and a crash mid-request replays the same Orca request id instead of asking again. Like DM replies, though, delivery leans toward at-least-once: a crash between a successful WhatsApp send and recording it can repeat that reply after a restart. The per-group cap bounds any such repeat.
- **Which bot answers (`GROUP_REPLY_BOT_NAME`):** group requests go to `GROUP_REPLY_BOT_NAME`, which defaults to `BOT_NAME` and is validated the same way. If that bot keeps a session, it has seen the owner's DMs, and injected group text could try to make it repeat private DM content into the group. **Any group other than the owner-only personal assistant group (a group whose only human member is the owner) needs a dedicated bot with no DM or other private context before it is added to `GROUP_REPLY_ALLOWLIST`.** Set `GROUP_REPLY_BOT_NAME` to that bot. Sharing `BOT_NAME` is acceptable only for the owner-only assistant group. `doctor` warns when the group bot is the same as `BOT_NAME`.

The reply group must be **private and trusted**, like the brief group: the answer summarizes what members wrote, and everyone in the group sees it.

## Send rate limit (enforced)

Every outgoing WhatsApp message (owner replies, timeout notices, briefs, F5 group replies) goes through one limiter in the adapter: at most `DM_RATE_PER_MINUTE` (default 5, integer 1..20) per 60s window and at least 1.5s between two sends. A send that would wait more than 120s is refused (`rate_limited`) instead of being queued, and is not retried automatically. See [ban-risk-review.md](ban-risk-review.md).

## Retention (not yet enforced)

`RAW_RETENTION_DAYS` (14) and `DIGEST_RETENTION_DAYS` (90) are read from config but **are not enforced**: there is no purge job. Stored DMs, group text, and digests remain in `DATA_DIR` until you delete them manually. Planned for F4b.

## File permissions

`DATA_DIR` is created `0700`; `gateway.db` (and its `-wal`/`-shm` files) and `digest-*.md` are `0600`. The auth directory is `0700` with `0600` files.

## Logging notes

Separately, a local metadata-only diagnostic log is written to `DATA_DIR/logs/` (see [operations](operations.md#diagnostic-log-and-diagnose)): fixed fields only, `0700`/`0600`, rotated and bounded, never uploaded. `diagnose` summarises it for pasting into chat.

Logs are metadata only. Chat/group JIDs and WhatsApp message ids do appear in log lines (they are identifiers, not content); treat logs as sensitive and do not publish them. The logger drops any key containing `body`, `text`, `token`, `secret`, `content`, or `message` (so digest counts are logged as `rows`).

## Media deferred

Media is out of scope for F3. `syncFullHistory` is disabled and no media download paths are wired. Optional Baileys peer dependencies that pull native or heavy media addons (`sharp`, `jimp`, `better-sqlite3`, `audio-decode`, `link-preview-js`) are not installed.

## Data handling

Keep `.env`, database files, linked-device credentials, and session files outside version control, with directory/file permissions restricted to the account (0600 for secret files). Never commit secrets, tokens, phone numbers, or WhatsApp sessions. Retention settings are not yet enforced (see above). Logs must contain metadata only: never message bodies, tokens, or credentials.

## Rollback

Disconnect/unlink the linked device from WhatsApp, stop the Orca terminal process, revoke any exposed credentials, then remove the local data directory and any linked-device auth directory. Verify the device is no longer listed in WhatsApp Linked Devices.
