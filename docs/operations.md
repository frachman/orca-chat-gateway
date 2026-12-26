# Operations

Day-2 reference for the gateway. First-time setup is in [getting-started.md](getting-started.md); every variable is in [configuration.md](configuration.md); symptoms are in [troubleshooting.md](troubleshooting.md). The gateway is a controlled pilot. Run it as an Orca terminal and keep that terminal open. `ORCA_TERMINAL_HANDLE` is supplied by the terminal environment; the gateway must call `check` inside this same session because cross-session reads are rejected with `consumer_fenced`.

## Prerequisites

- `WHATSAPP_ADAPTER=baileys` explicitly enabled.
- `OWNER_JIDS` configured (phone-number JIDs). Baileys mode refuses to start without an owner allowlist.
- `DATA_DIR` set; the auth directory defaults to `DATA_DIR/auth` (override with `AUTH_DIR`).

## Pairing (`link`)

Only the owner runs this, on a dedicated number. `pnpm link` is a pnpm builtin; use `pnpm run link`. The pnpm scripts load `.env` through Node's `--env-file=.env` (the gateway code never reads it); variables already set in your shell take precedence over `.env`.


```sh
WHATSAPP_ADAPTER=baileys pnpm run link
# or, phone-code pairing instead of QR:
WHATSAPP_ADAPTER=baileys pnpm run link --pairing-code 628xxxxxxxxxx
```

`link` follows Baileys' pairing flow and prints each stage (never the QR payload, code payload, or creds):

1. `[pairing] QR code received (n); scan it now.` (QR mode; WhatsApp refreshes it about every 20s, a limited number of times) or `[pairing] Pairing code received.` followed by the code (code mode; requested once per run).
2. `[pairing] Pairing accepted by the phone; saving the session.` Every `creds.update` is saved immediately from the first socket on.
3. `[pairing] Restart required by WhatsApp (status 515); reconnecting with the saved session (1/3)...` This is normal: after a successful scan WhatsApp closes the connection with `restartRequired` and the client must reconnect with the new creds. `link` creates a new socket (at most 3 restarts, all within `LINK_TIMEOUT_MS`).
4. `[pairing] Linked.` Only after `connection: open` on the new socket with completed pairing creds (`me` + `account`, and `registered` in pairing-code mode).

It then saves the session under the auth directory with owner-only permissions and exits 0. On timeout, cancel (Ctrl-C) or error it exits non-zero; the device is not linked. A pending pairing-code request is rolled back in `creds.json` so the next `link` starts a fresh registration; a completed pairing is never modified or deleted. Fatal closes (401/403/440/411) stop immediately: do not retry right away. `LINK_TIMEOUT_MS` changes the wait (default 120000, max 600000). The WhatsApp Web version is fetched with a 5s timeout (fallback: Baileys' bundled default, never fatal), passed to the socket, and logged as `wa_web_version`; `doctor` prints it. `WA_WEB_VERSION=2.3000.N` pins it.

Attempt guard: every `link` run is recorded in `DATA_DIR/link-attempts.json` (timestamp, `qr`/`code`, outcome kind; no numbers, codes or creds). A new attempt is refused within `LINK_COOLDOWN_MS` (default 15 min, min 5 min) of the previous one, or when `LINK_MAX_ATTEMPTS_PER_DAY` (default 2, max 3) attempts happened in the last 24h; the bounds mean the env can tighten the guard but never switch it off; the message says when the next attempt is allowed. Rapid repeated pairing requests are a ban signal; wait rather than raising the limits.

Session lock: `link`, `run`, `groups` and `send-brief` take `AUTH_DIR/.gateway.lock` (pid, start time, and on Linux the boot id and kernel start time of the process, so a pid reused after a crash or reboot does not block a start). A second process on the same session refuses to start, because two connections on one account make WhatsApp replace one with the other (440). A lock left by a crashed process (dead pid) is replaced automatically under an exclusive `.gateway.lock.takeover` mutex, so two processes starting together never both hold it. If a process dies during that takeover, the next start refuses and names the `.takeover` file to delete.

Before the first live attempt, read [live-test-plan.md](live-test-plan.md).

## Check without connecting

```sh
pnpm build
WHATSAPP_ADAPTER=baileys pnpm run doctor
```

`doctor` reports the selected adapter, Orca CLI/terminal state, whether `BOT_NAME` is in `orca bot list` (exact match; warns if paused, differing only by case, or possibly on an unreachable host; read-only: it sends nothing and consumes nothing; a missing bot prints a warning, and a missing or failing CLI prints `skipped` or `could not check (<class>)`, never CLI output), database writability, allowlist counts, `Session creds` (`paired` = `creds.json` has `me` + `account`; `interrupted pairing`; `none`; presence only) and `Owner key material` (Signal files for an owner number, which appear only after the first DM exchange) — never secrets.

`run`, `groups` and `send-brief` refuse to connect unless `Session creds` is `paired`: with missing or half-paired creds Baileys would start a new registration, and pairing only ever happens through `link`.

## Run / restart

Restart in the same Orca terminal: run `doctor`, then `run`. (An [automatic start](watchdog.md) opens a new terminal instead; from then on, that is the gateway's terminal.)

```sh
WHATSAPP_ADAPTER=baileys pnpm start
```

### Reconnects

`run` reconnects by itself and emits `status`/`disconnect` events:

1. **Quick phase:** up to 8 consecutive attempts after 1, 2, 4, 8, 16, 30, 30 and 30 s, and at most 50 quick attempts in any 24 hours.
2. **Slow phase**, only for transient closes (408 connection lost, 428 connection closed, 503 service unavailable): after 5, 10 and 15 minutes, then every 15 minutes. A connection that recovers late is therefore picked up within about 19 minutes.
3. **Halt** with `reconnect_limit` when the outage would exceed 24 hours, or at the end of the quick phase for any other status code.

Every wait has up to 25% random jitter added. The count of consecutive attempts and the 24-hour outage limit reset only after a connection stayed open for 60 s, so an open/close flap keeps slowing down. The quota of 50 quick attempts is a rolling 24-hour window: a stable connection does not reset it.

Fatal codes (401 loggedOut, 403 forbidden, 440 connectionReplaced, 411 multideviceMismatch) and an unlinked session halt at once in either phase; `run` never starts a registration or QR. A halt is permanent: `run` logs `whatsapp_halted` and exits with code **3**. Never restart automatically on exit code 3 (for systemd: `RestartPreventExitStatus=3`); the built-in [watchdog](watchdog.md) does not either. Check `diagnose`, fix the cause, and start `run` by hand; re-run `link` only if the device was logged out.

A daily brief that falls due while disconnected is not claimed. It is sent after the reconnect, or marked `missed` once it is older than `BRIEF_MAX_AGE_HOURS`.

For alerts, and for an optional automatic start after a crash or reboot, see [watchdog.md](watchdog.md).

The default `mock` adapter is a no-op used for development; it never connects to WhatsApp.

## Commands (F4)

```sh
pnpm start                          # (= run) DM loop + group ingest + brief outbox poll + hourly digest refresh
pnpm run groups [--json]            # list joined groups (needs a linked session)
pnpm run digest [--hours N] [--json]   # write DATA_DIR/digest-<date>.md, advance watermark
pnpm run send-brief                 # one outbox pass; prints a JSON result
pnpm run diagnose                   # metadata-only summary, safe to paste into chat
pnpm run watch                      # one watchdog check (docs/watchdog.md)
```

Keep `run` in an Orca terminal that stays open (the same terminal consumes `check`). A DM that gets no bot reply within `ORCA_REPLY_TIMEOUT_MS` (default 180000; `ORCA_TIMEOUT_MS` only bounds each Orca CLI call) is marked `timed_out`, the user is told once to resend, and a late bot reply is not delivered. The terminal running the gateway must be dedicated to it: polling is a non-consuming `check --peek`, but after each reply it consumes the oldest unread batches until that reply is read, and any unrelated mail older than it is consumed too. Replies are delivered once `ORCA_REPLY_SETTLE_MS` (default 10s) passes with no newer reply, so an "on it" acceptance is replaced by the real answer. An all-empty reply is marked `empty_reply` and the owner is told once. A reply that arrives later than that (for example the result after an acceptance) is forwarded once as a follow-up within `ORCA_FOLLOW_UP_TTL_MS` (default 10 min, checked every 30s while open). The latest reply in the first sweep that sees new replies wins, so an interim progress message can use up the single follow-up. If WhatsApp is down or the rate limiter refuses, the follow-up is retried (up to 10 sweeps). Other send errors drop it (logged). If 100 or more stale rows pile up (Orca's peek window), the loop drains the oldest ones, so new replies are never hidden. Polling starts at `ORCA_POLL_INTERVAL_MS` (default 2000, clamped to 1000 to 60000) and backs off to 10s while idle. If the Orca mailbox cannot be read (for example `no_bound_run` or `parse_error`), checks back off exponentially (1s to 30s, with jitter). After 6 consecutive failures, or one fatal class (`no_bound_run`, `terminal_handle_missing`, `consumer_fenced`, `cli_unavailable`), the DM is marked `check_failed` and the owner is told once, with the failure class named. A failed send is marked `send_failed` and also told once, with the class named. Both are also recorded in the local diagnostic log as `orca_send_failed` / `orca_check_failed` with only the class (closed set: `no_bound_run`, `terminal_handle_missing`, `consumer_fenced`, `bot_not_found`, `bot_busy`, `refused`, `runtime_unavailable`, `timeout`, `parse_error`, `cli_unavailable`, `unknown`); `diagnose` shows counts per class and the latest one. If the gateway's own handler throws on a live DM, the row is settled `failed` (not retried on restart) and the owner is told once (`handler_failed`) when the request row already exists and no reply had gone out yet (if it had, the row is settled `replied` and no notice is sent); a throw before that cannot be announced and is only logged. Settled `dropped` rows (owner or chat no longer valid on resume) and `failed` rows are never resumed again; a staged follow-up that could not be sent within one more TTL is dropped as stale, never sent late. Logs show `dm_check_failed` with `errorKind` and `consecutive`, then `dm_check_circuit_open`. DMs are processed one at a time, so a slow reply delays the ones behind it. All outgoing sends (replies, timeout notices, briefs) share one limiter: `DM_RATE_PER_MINUTE` (default 5, max 20) per 60s and at least 1.5s between sends; a send that would wait more than 120s is refused (`rate_limited`) and recorded as a failure. The limiter is per process: a one-shot `send-brief` starts with an empty window, but the session lock keeps it from running next to `run`. A failed WhatsApp reply (`reply_failed`) or a failed brief (`failed`/`claimed`) is not retried automatically; `doctor` shows the brief counts. After a restart the gateway resumes queued rows and replays unanswered requests with `--retry-request`.

JSON values in `.env` should be wrapped in single quotes (Node's `--env-file` parser keeps single-quoted values verbatim, and the same file also works if you source it in a shell). The two have different shapes:

```sh
# array of objects with name and jid (monitored groups, read-only)
GROUP_ALLOWLIST='[{"name":"Team","jid":"1203630xxxxxxxxx@g.us"}]'
# array of plain group JID strings (groups that may receive the brief)
BRIEF_GROUP_ALLOWLIST='["1203630xxxxxxxxx@g.us"]'
# array of plain group JID strings (F5: owner mentions there get a reply; default [] = off)
GROUP_REPLY_ALLOWLIST='["1203630xxxxxxxxx@g.us"]'
# array of objects again (reply groups whose text also goes into the digest; default [] = none)
DIGEST_REPLY_GROUPS='[{"name":"Project","jid":"1203630xxxxxxxxx@g.us"}]'
```

An invalid or wrongly shaped value fails startup with a message that states the expected format, without echoing the value.

Brief setup: run `groups --json` once to learn JIDs, then set `BRIEF_RECIPIENT` (your DM JID, or the dedicated group) and, for a group, `BRIEF_GROUP_ALLOWLIST='["<group-jid>"]'`. Your own daily automation (not part of this repository) reads `DATA_DIR/digest-<date>.md` and writes `wa-outbox/brief-YYYY-MM-DD.md`; the gateway sends it once. See [getting-started.md](getting-started.md#9-daily-brief-optional). To roll back sending, clear `BRIEF_RECIPIENT` and restart.

## Group mention replies (F5)

Off unless `GROUP_REPLY_ALLOWLIST` lists a group. Use only a private, trusted group, and never a monitored one: overlap with `GROUP_ALLOWLIST` fails startup. The first deployment lists one group, the same as the `BRIEF_GROUP_ALLOWLIST` brief group. The owner mentions the bot in that group:

- `@bot summary`, `@bot summary 6h`, `@bot action items 50 msgs`
- `@bot ringkasan 6 jam`, `@bot rangkum 30 pesan`, `@bot tugas`, `@bot tindak lanjut`

The command text is normalized first, so real client formats work: the mention token itself (`@<number>`, `@<LID digits>`, `@name`, or a display name between bidi isolates), case, NFKC (fullwidth letters and digits), unicode and repeated spaces, zero-width characters, punctuation, emoji, and WhatsApp markup (`*summary*`, `_tindak lanjut_`). The parser stays strict: the text must still be exactly one of the two commands plus an optional window and a few filler words (`please`, `dong`, `terakhir`, ...).

The default window is the last 24 hours, capped at 72 hours and 200 messages. Only text stored while `run` was running is available: the gateway stores reply-group text from the moment the feature is on. The answer is posted as a quoted reply to the mention, with the same settle window, follow-up, timeout and failure notices as DMs. Anything else after the mention gets one short help text, at most once per group per 10 minutes. Mentions by non-owners are ignored without a reply.

Limits: `GROUP_REPLY_MAX_PER_WINDOW` (default 3, integer 1 to 6) sends per group per 10 minutes, counting replies, help, notices and follow-ups, persisted across restarts. All sends share the `DM_RATE_PER_MINUTE` limiter with DMs and the brief. A mention past the cap is dropped silently.

Observability: stdout logs `group_mention_accepted` / `group_mention_dropped` (`reason`: `group_cap`, `help_rate_limited`) / `group_mention_ignored` / `group_reply_sent` / `group_reply_failed`, with ids and counts only. The diagnostic log records `group_reply` events with a closed-set outcome (`asked`, `sent`, `help`, `help_limited`, `empty_window`, `capped`, `ignored`, `failed`) and command (`summary`, `action_items`, `help`). A `failed` event also carries `errorClass` (closed set: `Error`, `TypeError`, `RangeError`, `ReferenceError`, `SyntaxError`, `NotSentError`, `RateLimitedError`, `Boom`, `AbortError`, `other`, `non_error`) and `errorFrame`, the top stack frame reduced to `<function> <file basename>:<line>` (for example `generateWAMessageFromContent messages.js:718`). The error message is never read for it, and the value must match a strict pattern (no `@`, `/`, spaces in names, or digit runs longer than 6), so no text, JID, number or path can be written. `diagnose` prints the counts and the last failure's class and frame, and `doctor` shows whether the feature is on.

Which bot answers: `GROUP_REPLY_BOT_NAME` (default `BOT_NAME`). **Before you add any group other than the owner-only personal assistant group to `GROUP_REPLY_ALLOWLIST`, create a dedicated Orca bot with no DM or other private context and set `GROUP_REPLY_BOT_NAME` to it**, for example `GROUP_REPLY_BOT_NAME=<group-bot-name>` for the group `<group-jid>@g.us`. Otherwise injected group text could get the DM bot to repeat private content into that group. `doctor` prints which bot is used, and warns when it is `BOT_NAME`.

To include a reply group in the daily digest, see [group-modes.md](group-modes.md#reply-groups-in-the-digest).

Rollback: set `GROUP_REPLY_ALLOWLIST='[]'` (and `DIGEST_REPLY_GROUPS='[]'` if you set it, otherwise startup fails) and restart. Stored context stays in `DATA_DIR/gateway.db` (`reply_group_msg`) until you delete it.

## Logs

Metadata-only application logs go to stdout (`JSON` lines): ids, states, counts. No message bodies, tokens, credentials, or QR strings are logged.

## Outbox

The outbox convention is `wa-outbox/brief-YYYY-MM-DD.md`. Each file is sent at most once, and is left alone while WhatsApp is disconnected. Files older than `BRIEF_MAX_AGE_HOURS` (default 6, from 07:00 local) are marked `missed` and not sent. `OUTBOX_POLL_MS` sets the poll interval (default 60000).

## Unlink / rollback

1. Stop the gateway process (Ctrl-C in the Orca terminal).
2. In WhatsApp on the paired phone: Linked Devices → unlink the gateway device.
3. Remove local session material: `DATA_DIR/auth` (and the local `DATA_DIR` database if rolling back fully).
4. Verify the device is no longer listed in WhatsApp Linked Devices.

To provision a fresh pairing, delete the auth directory and run `pnpm run link` again.

## Diagnostic log and `diagnose`

The gateway keeps a small **local** diagnostic log in `DATA_DIR/logs/` (directory `0700`, files `0600`, JSON lines; `logs/` and `data/` are gitignored). Nothing is sent anywhere. Each line holds only: time, stage (`link_started`, `link_outcome`, `qr_shown`, `code_issued`, `pairing_restart`, `pairing_close`, `connection_open`, `connection_close`, `reconnect_scheduled`, `send_rate_limited`, `halted`), the WhatsApp disconnect status code, restart/reconnect counts, the reconnect phase (`quick`/`slow`), the WhatsApp Web version and its source, the rate-limit status, the link attempt outcome and the halt reason. The writer has a fixed field list and strict value patterns, so message content, numbers/JIDs, QR payloads, pairing codes, credentials and raw error/stderr text cannot be written. The directory is always `DATA_DIR/logs` (never configurable elsewhere).

Rotation: the active file `diag.jsonl` rotates at 256 KiB or when it was idle for 24h; at most 5 rotated files are kept and any older than 14 days are deleted. Failures to write the log are ignored and never affect the gateway.

`pnpm run diagnose` prints the last link attempt and its outcome, remaining link attempts in the rolling 24h window, session state (paired / interrupted / not linked), the last halt reason, the last disconnect code, reconnect/restart counts, the WhatsApp Web version, the send rate-limit status, Orca CLI failure counts by safe class and the last few events. It is read-only (no connection, no lock), prints no paths, numbers or credentials, and is meant to be pasted into chat when asking for help. `doctor` shows the last link attempt and remaining link attempts too.
