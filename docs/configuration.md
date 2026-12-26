# Configuration reference

Every variable below is read from the **process environment** (`src/config.ts`, plus `LINK_*` in `src/whatsapp/`, `WA_WEB_VERSION`). The gateway code never opens `.env` itself; the pnpm scripts load it with Node (see [Loading `.env`](#loading-env)). Start from [`.env.example`](../.env.example), which mirrors this page. Setup order: [getting-started.md](getting-started.md). Problems: [troubleshooting.md](troubleshooting.md).

Invalid values fail at startup (exit code 2) and the message names the variable but never echoes the value: numbers (`DM_RATE_PER_MINUTE must be a positive number`), JSON, JIDs, bot names, adapter, caps, `TIMEZONE`. (`LINK_*` values are checked by `link`.)

An unset variable uses its default, and so does a variable set to an **empty or blank string** (`KEY=` in `.env`): `GROUP_ALLOWLIST=` is `[]`, empty `ORCA_REPLY_SETTLE_MS` is `10000`, empty `TIMEZONE` is `Asia/Jakarta`. This matters because `--env-file` turns `KEY=` into an empty variable rather than an absent one.

<a id="loading-env"></a>
## Loading `.env`

`pnpm run doctor|diagnose|link|groups|digest|send-brief` and `pnpm start` each run `tsc` (`watch` does not) and then `node --env-file=.env dist/src/cli.js <command>`. Node itself parses the file (Node 24; 22.x also works for development); the gateway code does not read it. Rules:

- Run from the repository root: the path `.env` is relative to the working directory. A missing file stops Node with `.env: not found`.
- A variable already set in your shell wins over `.env` (this is how `ORCA_TERMINAL_HANDLE` reaches the gateway).
- **JSON values: use single quotes**, `NAME='[...]'`. Node keeps the content of single quotes verbatim, so the double quotes inside survive. This also works if you source the file in a shell instead.
- No trailing spaces after `KEY=`: a value of only spaces makes Node merge the next line into it; the gateway refuses it with an error naming the key.
- The scripts need devDependencies (`tsc` runs before each start).
- Without pnpm: `node --env-file=.env dist/src/cli.js <command>` after `corepack pnpm build`.
- `test/cli-hardening.test.ts` loads a fake `.env` of exactly this format (single-quoted JSON, empty values) through `--env-file`.

Column "Req": **R** required for real use; **R-if** required under the stated condition; **O** optional.

## Required minimum

| Variable | Req | Default | Accepted values / bounds | Example | Feature |
| --- | --- | --- | --- | --- | --- |
| `WHATSAPP_ADAPTER` | R (for WhatsApp) | `mock` | `mock` or `baileys` (case-insensitive, trimmed). `mock` never connects to WhatsApp. | `baileys` | All |
| `OWNER_JIDS` | R-if `baileys` or `GROUP_REPLY_ALLOWLIST` non-empty | empty | Comma-separated phone-number JIDs `<digits>[:<device>]@s.whatsapp.net`; whitespace and a leading `+` are stripped. Group JIDs are rejected. | `628xxxxxxxxxx@s.whatsapp.net` | DM allowlist, F5 |
| `BOT_NAME` | R in practice | `orca` | 1-100 chars, no whitespace or control characters, must not start with `-`. Must exactly match a bot in `orca bot list`. | `your-orca-bot` | DM, brief |

## Orca bridge

| Variable | Req | Default | Accepted values / bounds | Example | Feature |
| --- | --- | --- | --- | --- | --- |
| `ORCA_CLI_PATH` | O | `orca` | Executable name or path. | `orca` | All Orca calls |
| `ORCA_TIMEOUT_MS` | O | `30000` | Positive number (ms). Bounds one `orca` CLI call. | `30000` | DM, F5 |
| `ORCA_REPLY_TIMEOUT_MS` | O | `180000` | Positive number (ms). After it the request is `timed_out`, the sender is told once, and a late reply is not delivered. | `180000` | DM, F5 |
| `ORCA_POLL_INTERVAL_MS` | O | `2000` | Positive number; clamped at runtime to 1000..60000. Idle polls back off up to 10 s. | `2000` | DM, F5 |
| `ORCA_REPLY_SETTLE_MS` | O | `10000` | Number >= 0 (ms). Quiet time after the first correlated reply before the latest is sent; `0` sends the first at once. | `10000` | DM, F5 |
| `ORCA_FOLLOW_UP_TTL_MS` | O | `600000` | Number >= 0 (ms). After a reply, one later bot reply is forwarded as a follow-up; `0` disables. | `600000` | DM, F5 |

`ORCA_TERMINAL_HANDLE` is not configuration: the Orca terminal sets it. `run` must be started inside that terminal.

## Groups and digest

| Variable | Req | Default | Accepted values / bounds | Example | Feature |
| --- | --- | --- | --- | --- | --- |
| `GROUP_ALLOWLIST` | O | `[]` | JSON array of **objects** `{"name": ..., "jid": ...}`; each `jid` must match `<digits and dashes>@g.us`. Plain JID strings are rejected. Single-quote the value. | `'[{"name":"Team","jid":"1203630xxxxxxxxx@g.us"}]'` | Group ingest, digest (read-only) |
| `DIGEST_REPLY_GROUPS` | O | `[]` | JSON array of **objects** `{"name": ..., "jid": ...}`. Every `jid` must also be in `GROUP_REPLY_ALLOWLIST`; no duplicates. `name` is the heading in the digest: 1-100 characters, one line. Single-quote the value. **Their text then reaches everyone who gets the brief** ([group-modes.md](group-modes.md#reply-groups-in-the-digest)). | `'[{"name":"Project","jid":"1203630xxxxxxxxx@g.us"}]'` | Digest of reply groups |
| `DIGEST_HOURS` | O | `24` | Positive number (hours). Window when there is no watermark; also the hourly refresh window. | `24` | Digest |
| `TIMEZONE` | O | `Asia/Jakarta` | IANA zone name (`Asia/Jakarta`, `UTC`). The default is `Asia/Jakarta`; it is configurable, so set your own. Validated at startup: an invalid name fails with exit `2`. | `Asia/Jakarta` | Digest, brief (07:00 reference), F5 timestamps |

## Brief

| Variable | Req | Default | Accepted values / bounds | Example | Feature |
| --- | --- | --- | --- | --- | --- |
| `BRIEF_RECIPIENT` | O | empty (sending disabled) | Empty, an owner-style phone-number JID, or a group JID. A group JID **must** also be in `BRIEF_GROUP_ALLOWLIST`, otherwise startup fails (exit `2`) instead of silently not sending. Must not be a monitored group. | `628xxxxxxxxxx@s.whatsapp.net` | Brief |
| `BRIEF_GROUP_ALLOWLIST` | R-if `BRIEF_RECIPIENT` is a group | `[]` | JSON array of plain group JID **strings** (not objects). Single-quote the value. | `'["1203630xxxxxxxxx@g.us"]'` | Brief |
| `BRIEF_MAX_AGE_HOURS` | O | `6` | Positive number. A `brief-YYYY-MM-DD.md` file older than this, counted from 07:00 local on that date, is marked `missed` and never sent. | `6` | Brief |
| `OUTBOX_POLL_MS` | O | `60000` | Positive number (ms). Only polled when `BRIEF_RECIPIENT` is set. | `60000` | Brief |

## F5 group replies

Off unless `GROUP_REPLY_ALLOWLIST` is non-empty. See [getting-started.md](getting-started.md#f5-mention-commands) for the commands and [security.md](security.md#group-mention-replies-f5-default-off) for the threat model.

| Variable | Req | Default | Accepted values / bounds | Example | Feature |
| --- | --- | --- | --- | --- | --- |
| `GROUP_REPLY_ALLOWLIST` | O (enables F5) | `[]` | JSON array of plain group JID strings; at most 3, no duplicates, no overlap with `GROUP_ALLOWLIST`; requires `OWNER_JIDS`. Single-quote the value. | `'["1203630xxxxxxxxx@g.us"]'` | F5 |
| `GROUP_REPLY_BOT_NAME` | O (strongly advised for non-owner groups) | `BOT_NAME` (also when empty) | Same rules as `BOT_NAME`. Use a dedicated bot with no DM/private context for any group other than your owner-only assistant group. | `your-group-bot` | F5 |
| `GROUP_REPLY_MAX_PER_WINDOW` | O | `3` | Integer 1..6. Max sends (replies, help, notices, follow-ups) per reply group per 10 minutes. | `3` | F5 |

## Limits and timeouts

| Variable | Req | Default | Accepted values / bounds | Example | Feature |
| --- | --- | --- | --- | --- | --- |
| `DM_RATE_PER_MINUTE` | O | `5` | Integer 1..20. Shared limiter for every outgoing send (replies, notices, briefs, F5), plus a 1.5 s minimum gap. | `5` | All sends |
| `MAX_TEXT_LENGTH` | O | `4000` | Positive number (characters). Bot replies are cut to it; stored F5 context text too. F5 group replies are additionally capped at 3000 characters. | `4000` | DM, F5 |
| `RAW_RETENTION_DAYS` | O | `14` | Positive number. Parsed but **not enforced**: nothing is purged. | `14` | Reserved |
| `DIGEST_RETENTION_DAYS` | O | `90` | Positive number. Parsed but **not enforced**. | `90` | Reserved |
| `LINK_TIMEOUT_MS` | O | `120000` | Positive number, at most 600000. `link` only. | `120000` | link |
| `LINK_MAX_ATTEMPTS_PER_DAY` | O | `2` | Integer 1..3 (can tighten, never disable). `link` only. | `2` | link |
| `LINK_COOLDOWN_MS` | O | `900000` | Integer 300000..86400000. `link` only. | `900000` | link |

## Watchdog

Used by `watch` only; see [watchdog.md](watchdog.md).

| Variable | Req | Default | Accepted values / bounds | Example | Feature |
| --- | --- | --- | --- | --- | --- |
| `WATCHDOG_AUTO_START` | O | `off` | `on` or `off`. `on` lets `watch` open an Orca terminal to start a gateway that is gone. | `off` | watch |
| `WATCHDOG_WORKTREE` | O | `path:<current directory>` | Orca worktree selector for that terminal. | `path:/srv/orca-chat-gateway` | watch |

## Paths and diagnostics

| Variable | Req | Default | Accepted values / bounds | Example | Feature |
| --- | --- | --- | --- | --- | --- |
| `DATA_DIR` | O | `./data` | Directory (created `0700`). Holds `gateway.db`, `digest-YYYY-MM-DD.md`, `link-attempts.json`, `gateway-status.json`, `gateway.paused` (while paused), `watchdog/`, `logs/`, and `auth/`. Relative paths resolve against the working directory, so start the gateway from the same directory every time. | `./data` | All |
| `AUTH_DIR` | O | `DATA_DIR/auth` | Directory with the linked-device session. Secret: never commit or share. | `./data/auth` | All WhatsApp commands |
| `OUTBOX_DIR` | O | `./wa-outbox` | Directory scanned for `brief-YYYY-MM-DD.md`. | `./wa-outbox` | Brief |
| `WA_WEB_VERSION` | O | fetched at startup (5 s timeout), else Baileys' bundled version | `2.3000.N`-style version; invalid values are ignored. | `2.3000.1000000000` | link, run |

## Cross-rules (checked at startup)

- `GROUP_ALLOWLIST` (monitored, read-only) must **not overlap** `BRIEF_GROUP_ALLOWLIST` or `GROUP_REPLY_ALLOWLIST`, and `BRIEF_RECIPIENT` must not be a monitored group. A monitored group never receives anything.
- A group `BRIEF_RECIPIENT` must be listed in `BRIEF_GROUP_ALLOWLIST`.
- `TIMEZONE` must be a valid IANA name.
- `BRIEF_GROUP_ALLOWLIST` and `GROUP_REPLY_ALLOWLIST` **may** contain the same group (the usual setup: one private assistant group for both).
- Every `DIGEST_REPLY_GROUPS` group must be in `GROUP_REPLY_ALLOWLIST`. It does not relax the overlap rule: a group is either monitored or a reply group.
- `GROUP_REPLY_ALLOWLIST` non-empty requires `OWNER_JIDS` (only owner mentions are answered), at most 3 groups, no duplicates.
- `WHATSAPP_ADAPTER=baileys` requires `OWNER_JIDS`.
- `BOT_NAME` and `GROUP_REPLY_BOT_NAME` use one validator (see Required minimum). An empty `GROUP_REPLY_BOT_NAME` means "same as `BOT_NAME`".
- `GROUP_REPLY_MAX_PER_WINDOW` is 1..6; `DM_RATE_PER_MINUTE` is 1..20.

## Minimal working `.env` (fake values)

```sh
WHATSAPP_ADAPTER=baileys
BOT_NAME=your-orca-bot
OWNER_JIDS=628xxxxxxxxxx@s.whatsapp.net
```

This gives DMs only. Add the brief and F5 blocks from [`.env.example`](../.env.example) when you need them.

## Which values must I fill?

- [ ] `WHATSAPP_ADAPTER=baileys` (or leave `mock` for a dry run)
- [ ] `OWNER_JIDS`: your dedicated owner JID
- [ ] `BOT_NAME`: exact name from `orca bot list`
- [ ] Brief wanted? `BRIEF_RECIPIENT` (and `BRIEF_GROUP_ALLOWLIST` if it is a group); learn JIDs with `groups --json`
- [ ] Digest wanted? `GROUP_ALLOWLIST` as objects
- [ ] F5 wanted? `GROUP_REPLY_ALLOWLIST` and, for any non-owner group, `GROUP_REPLY_BOT_NAME`
- [ ] A reply group in the daily digest too? `DIGEST_REPLY_GROUPS` as objects
- [ ] Everything else: leave the defaults
