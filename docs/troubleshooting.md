# Troubleshooting

Start with these two commands (the scripts load `.env` themselves, from the repository root):

```sh
corepack pnpm run doctor      # config, Orca, bot, brief, F5, session state
corepack pnpm run diagnose    # metadata-only status; safe to paste into chat
```

Neither opens the WhatsApp session or prints secrets. (`doctor` creates `DATA_DIR` and `gateway.db` if missing and, with `baileys`, looks up the current WhatsApp Web version over HTTPS unless `WA_WEB_VERSION` is set.) Never paste `.env`, QR/pairing codes, `data/` or `auth/`. Variable details: [configuration.md](configuration.md).

| Symptom | Likely cause | What to do |
| --- | --- | --- |
| Any command exits `2` with `<VARIABLE> must be ...` | Invalid or wrongly shaped env value (numbers, JSON, JIDs, `TIMEZONE`, ...). The message names the variable and never echoes the value. | Fix the variable in `.env`. See "JSON in `.env`" below. |
| `doctor` exits `1` with `Database: FAILED ...` | `DATA_DIR/gateway.db` cannot be opened (not writable, corrupt, or `DATA_DIR` is a file). | Fix permissions or `DATA_DIR`; back the file up before deleting anything. |
| `node: .env: not found` | `.env` does not exist in the working directory (pnpm scripts run in the repository root; a direct `node --env-file=.env` call must also be started there). | `cp .env.example .env` in the repository root. |
| `run` exits with code **3** and `WhatsApp connection halted...` | Halt: `fatal_401` logged out, `fatal_403` forbidden, `fatal_440` replaced by another connection, `fatal_411`, `not_linked`, or `reconnect_limit`. | `diagnose` prints `Halt reason: <reason>`. Follow "After exit code 3" in [getting-started.md](getting-started.md#after-exit-code-3). Do not auto-restart on this code. |
| Log shows `whatsapp_reconnect_scheduled` with `phase: slow` | A network or WhatsApp outage outlasted the quick attempts. `run` retries every 5 to 15 minutes for up to 24 hours. | Check the network. To reconnect at once, restart `run`. |
| `watch` exits `10` / prints nothing | Nothing changed since the last report. | Expected. `corepack pnpm run watch --message` prints the last report. |
| `watch` reports that the gateway is down but does not start it | `WATCHDOG_AUTO_START` is off (default), or a rule forbids it (halt, Ctrl-C, pause, 3 starts in 6 hours). | `corepack pnpm run doctor` shows `Watchdog auto-start: on` or `off`. For the rules see [watchdog.md](watchdog.md#what-it-reports). |
| `run`, `groups` or `send-brief` refuses: another process holds the session / not paired | Session lock held, or `Session creds` is not `paired`. | Stop the other gateway process. If creds are `none` or `interrupted pairing`, run `link` (attempt guards apply). |
| `link` refused ("another link attempt...", "link attempts in the last 24h") | Cooldown or daily quota. | Wait until the printed time. Do not delete `link-attempts.json`. |
| DM sent, no reply, log shows `dm_dropped` | Sender not in `OWNER_JIDS`, or not a 1:1 phone-number chat. | Check `OWNER_JIDS` (`doctor`: `Owner allowlist`). |
| Notice "`send_failed: <class>`" on the phone | The Orca send failed; the class is in the message and in `diagnose` (`orca_send_failed`). | See Orca classes below. |
| Notice "`check_failed: <class>`" on the phone | Reading the bot's answer failed repeatedly (or with one fatal class). | See Orca classes below. |
| Notice that the assistant did not reply in time | No correlated answer within `ORCA_REPLY_TIMEOUT_MS`. A late answer is not delivered. | Resend the message. Check the bot is running and not paused (`doctor`: `Orca bot ...`). |
| Group mention gets no reply | F5 is off, group not listed, sender not an owner, cap reached, or help rate limit. | See "F5" below. |

## Orca classes (`send_failed` / `check_failed`)

| Class | Meaning | Fix |
| --- | --- | --- |
| `consumer_fenced` | `check` ran outside the terminal that owns the conversation. | Start `run` inside the dedicated Orca terminal; do not read the mailbox from another terminal or session. `doctor` should show `Orca terminal handle: present`. |
| `no_bound_run` | The terminal has no bound Orca run/session (or the run is gone). | Restart `run` from a terminal bound to an Orca session. |
| `terminal_handle_missing` | `ORCA_TERMINAL_HANDLE` is not set. | Run inside an Orca terminal, not a plain shell. |
| `bot_not_found` | `BOT_NAME` (or `GROUP_REPLY_BOT_NAME`) is not an exact match in `orca bot list`. A **wrong `BOT_NAME` shows up as `send_failed: bot_not_found`**. | Correct the name (matching is exact, case-sensitive; `doctor` warns on near matches), reload `.env`, restart. |
| `bot_busy` / `refused` | The bot did not accept the message. | Check the bot in Orca; retry. |
| `runtime_unavailable` / `cli_unavailable` / `timeout` | Orca app or CLI not reachable, or slow. | Start Orca, check `ORCA_CLI_PATH`, raise `ORCA_TIMEOUT_MS` if needed. |
| `parse_error` / `unknown` | Unexpected CLI output (possible version mismatch). | `orca --version`, then see [architecture.md](architecture.md#orca-contract-verified-f1-2026-12-10). |

## JSON in `.env`

- `GROUP_ALLOWLIST must be JSON; wrap the whole value in single quotes...`: write `GROUP_ALLOWLIST='[{"name":"Team","jid":"1203630xxxxxxxxx@g.us"}]'`. Without single quotes the shell strips the double quotes.
- `... must be a JSON array of objects with name and jid`: `GROUP_ALLOWLIST` takes objects, not plain JID strings.
- `DIGEST_REPLY_GROUPS must be a JSON array of objects ...`: same shape as `GROUP_ALLOWLIST`, not plain strings.
- `DIGEST_REPLY_GROUPS may only list groups that are also in GROUP_REPLY_ALLOWLIST`: add the group to `GROUP_REPLY_ALLOWLIST`, or remove it here. If you turned F5 off, clear both. For a read-only group use `GROUP_ALLOWLIST` alone.
- `BRIEF_GROUP_ALLOWLIST` / `GROUP_REPLY_ALLOWLIST ... array of group JID strings (not objects)`: these take plain strings: `'["1203630xxxxxxxxx@g.us"]'`.
- `<KEY> looks like another variable assignment`: the line before had `KEY=` followed only by spaces, which Node's parser merges with the next line. Delete the trailing spaces.
- An empty value (`GROUP_REPLY_ALLOWLIST=`) counts as unset (default `[]`). Use `'[]'` or comment the line out; both are fine.
- Changed `.env` but nothing changed: it is read once at startup. Restart `run`. A variable already exported in your shell wins over `.env`, including ones left by the old `set -a; . ./.env` workflow in a long-lived terminal: `unset` them or use a fresh terminal (`env | grep -c '^BOT_NAME='` shows whether one is set without printing values).

## Brief

- `doctor` shows `Brief destination:` `empty` (`BRIEF_RECIPIENT` not set, sending off), `group (allowlisted)` or `dm`. A group `BRIEF_RECIPIENT` that is missing from `BRIEF_GROUP_ALLOWLIST` now fails startup (exit `2`, message names `BRIEF_GROUP_ALLOWLIST`).
- Overlap errors: a group in `GROUP_ALLOWLIST` cannot be a brief destination.
- File not sent: the name must be exactly `brief-YYYY-MM-DD.md` in `OUTBOX_DIR`; files older than `BRIEF_MAX_AGE_HOURS` from 07:00 local are `missed`; a file is attempted once (`doctor`: `Outbox briefs failed/claimed` counts failures; they are not resent). To resend, write a new file for a current date.
- Log shows `outbox_brief_waiting` (`reason: not_connected`): the brief is due but WhatsApp is disconnected. Nothing is lost; it goes out after the reconnect, or becomes `missed` once it is older than `BRIEF_MAX_AGE_HOURS`.
- The brief says a reply group had no messages: reply groups are not in the digest by default. List the group in `DIGEST_REPLY_GROUPS`, restart, and check that `doctor` shows `Reply groups in the digest: 1` ([group-modes.md](group-modes.md#reply-groups-in-the-digest)). Then wait for the hourly refresh (the first one comes one hour after start), which always covers the last `DIGEST_HOURS`. Do not use `digest --hours` for this: once `digest` has run before, it starts at the previous run instead, and writes that shorter window over today's file until the next refresh.
- The repo creates no brief automation; see [getting-started.md](getting-started.md#9-daily-brief-optional).

## F5

1. `doctor` must show `Group mention replies: on for N group(s)`. `off` means `GROUP_REPLY_ALLOWLIST` is empty or not loaded.
2. Startup errors: overlap with `GROUP_ALLOWLIST`, more than 3 groups, duplicates, missing `OWNER_JIDS`, `GROUP_REPLY_MAX_PER_WINDOW` outside 1..6, invalid `GROUP_REPLY_BOT_NAME`.
3. Log reasons: `group_mention_ignored` (`not_owner` or `group_not_allowlisted`), `group_mention_dropped` (`group_cap`, `help_rate_limited`). The owner must mention the bot itself, not just type its name.
4. A short help text instead of an answer means the command was not recognised exactly (one command, optional window like `6h` / `50 msgs`, filler words only). Commands: [getting-started.md](getting-started.md#f5-mention-commands).
5. "There are no stored messages in that window": the gateway only has text received while `run` was up with F5 on.
6. `group_reply_failed`: `diagnose` lists the error class and code frame (no text or numbers). Paste that line when asking for help. A `send_failed` for the group bot with `bot_not_found` means `GROUP_REPLY_BOT_NAME` is wrong (the default is `BOT_NAME`).
7. Group bot same as `BOT_NAME` in a shared group: `doctor` warns; create a dedicated bot ([security.md](security.md#group-mention-replies-f5-default-off)).

## Rate limits

Sends above `DM_RATE_PER_MINUTE` (or closer than 1.5 s) are queued, not dropped. A send is refused only if it would have to wait more than 120 s; `diagnose` then shows `Send rate limit: limited` and a `send_rate_limited` event, and the refused send is not retried. Do not raise the rate to work around it ([ban-risk-review.md](ban-risk-review.md)).
