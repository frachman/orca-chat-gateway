# Getting started

From zero to a working DM bridge, then the daily brief and group mention replies. Only the **owner** runs these steps, on a **dedicated WhatsApp number** (unofficial linked-device automation can get a number restricted; see [ban-risk-review.md](ban-risk-review.md)). Workers and CI never link or connect to WhatsApp. Never paste QR codes, pairing codes, `.env`, `data/` or `auth/` anywhere.

Reference: [configuration.md](configuration.md) · Problems: [troubleshooting.md](troubleshooting.md) · Day-2 details: [operations.md](operations.md).

## 1. Prerequisites

- **Node.js 24 or newer** (`engines.node` is `>=24`; the gateway uses built-in `node:sqlite`).
- **pnpm 9.15.9 via corepack** (no global install): `corepack enable` once. `packageManager` in `package.json` pins the version; if `pnpm` is not found, run `corepack enable` or prefix commands with `corepack pnpm`.
- **Orca** with its CLI on `PATH` (or `ORCA_CLI_PATH`).
- **An Orca bot that answers your DMs.** The gateway forwards each owner DM to this bot with `orca orchestration send --to bot:<BOT_NAME>` and sends back its reply, so the bot must already exist and be able to receive orchestration messages. Create it in Orca before you start (`orca bot create` proposes one; you accept it in Orca), then check it:
  ```sh
  orca bot list        # the exact name must appear here, and the bot must not be paused
  ```
  `BOT_NAME` must match that name **exactly** (case-sensitive; `doctor` prints `Orca bot "<name>": found`, or a warning for a missing, paused or case-differing name, and a wrong name fails sends with `bot_not_found`).
- **Bot permissions: be deliberate.** Whatever the bot can do, a DM from you can ask it to do. Do not give this bot the broadest permission level (Orca's "Full access": local files and tools) unless you accept that; prefer the narrowest tools it needs. Group text is untrusted and can contain prompt injection ([security.md](security.md)).
- **A dedicated, always-open Orca terminal** for `run` (it owns the bot conversation; see [step 7](#7-start-the-gateway-in-a-dedicated-orca-terminal)).
- **A dedicated WhatsApp number** on a phone you control (see the ban-risk note above).

## 2. Clone and build

```sh
git clone <repo-url> orca-chat-gateway && cd orca-chat-gateway
corepack pnpm install --frozen-lockfile
corepack pnpm build
```

Replace `<repo-url>` with the repository URL.

## 3. Create `.env`

```sh
cp .env.example .env
```

Edit the required lines: `WHATSAPP_ADAPTER=baileys`, `BOT_NAME` (exact name from `orca bot list`), `OWNER_JIDS` (your phone-number JID, e.g. `628xxxxxxxxxx@s.whatsapp.net`). Everything is explained in [configuration.md](configuration.md). JSON values need single quotes.

You do not need to load it yourself: the pnpm scripts below start Node with `--env-file=.env` (the gateway code never opens `.env`). Run them from the repository root. Details and the rules for empty values: [configuration.md](configuration.md#loading-env).

## 4. Check your configuration

```sh
corepack pnpm run doctor
```

Expect `Adapter: baileys`, `Orca CLI: <version>`, `Orca bot "<name>": found`, `Owner allowlist: 1 configured`, `Session creds: none`. `Orca terminal handle: missing` is normal outside an Orca terminal. A configuration error stops every command with exit code 2 and a message that (for most variables) names the variable; see [configuration.md](configuration.md). Always use `pnpm run <script>`: `pnpm link` and `pnpm doctor` are pnpm builtins and do not run our scripts.

## 5. Link the device (QR)

Read [live-test-plan.md](live-test-plan.md) first. Then:

```sh
corepack pnpm run link
# or, instead of a QR, a pairing code for your number:
corepack pnpm run link --pairing-code 628xxxxxxxxxx
```

On the phone: WhatsApp > Linked Devices > Link a device, scan the QR. `link` prints each `[pairing]` stage, exits `0` once linked, and is safe to cancel with Ctrl-C.

Guards you cannot switch off: at most 2 attempts per rolling 24 h (max 3 via `LINK_MAX_ATTEMPTS_PER_DAY`) and a 15 min cooldown (min 5 min via `LINK_COOLDOWN_MS`); a refused attempt prints when the next one is allowed. `doctor` shows the remaining quota. Only one gateway process may hold the session at a time. `link` refuses without `WHATSAPP_ADAPTER=baileys` and `OWNER_JIDS`. The gateway is **owner-only**: only DMs from `OWNER_JIDS` are processed.

Confirm: `echo $?` is `0`, the phone lists the device, and `doctor` shows `Session creds: paired`. Stop for the day after a success and start the gateway (step 7) later. This is guidance to keep activity on a freshly linked device to a minimum; the code does not enforce it.

## 6. Find group JIDs (optional)

```sh
corepack pnpm run groups --json
```

Prints `{"adapter":"baileys","groups":[{"jid":"...@g.us","subject":"..."}]}` using the linked session. Copy the JIDs into `GROUP_ALLOWLIST` (objects), `BRIEF_GROUP_ALLOWLIST` and `GROUP_REPLY_ALLOWLIST` (strings). Keep that output private. Do not run this while `run` is active (session lock).

## 7. Start the gateway in a dedicated Orca terminal

`run` must stay in **one always-open Orca terminal** that owns the bot conversation (`ORCA_TERMINAL_HANDLE`; `check` is fenced to that terminal). Do not use that terminal for other Orca work.

```sh
corepack pnpm start        # builds, then node --env-file=.env dist/src/cli.js run
```

Logs are JSON lines with ids and counts, never message bodies. `run` stores allowlisted group text, refreshes the digest hourly (first refresh one hour after start; run `digest` for one now), and (if `BRIEF_RECIPIENT` is set) polls the outbox.

## 8. First DM test

From the owner phone, send a short text DM to the gateway number. Expect a reply from your bot (a plain message; if your DM was itself a reply to another message, the answer quotes your message). The default wait is up to 3 min; an acceptance like "on it" is superseded by the real answer after a 10 s quiet window. If nothing arrives, see [troubleshooting.md](troubleshooting.md).

## 9. Daily brief (optional)

1. Set `BRIEF_RECIPIENT` to your owner JID, or to a private group JID that is also in `BRIEF_GROUP_ALLOWLIST` (`BRIEF_GROUP_ALLOWLIST='["<group-jid>"]'`). Restart `run`.
2. The gateway only **delivers** briefs. It does not write them and this repository creates no automation. The contract is:
   - `run` writes `DATA_DIR/digest-YYYY-MM-DD.md` (also on demand: `corepack pnpm run digest --hours N`).
   - **Your** automation reads that digest, writes a summary to `OUTBOX_DIR/brief-YYYY-MM-DD.md` (default `./wa-outbox`), ideally around 07:00 in `TIMEZONE`.
   - The gateway sends each file once (claimed in SQLite, safe across restarts). A file older than `BRIEF_MAX_AGE_HOURS` (6 h from 07:00 local) is marked `missed` and never sent. A failed send is not retried.
3. Write the file safely (the digest is untrusted data; write via a temp file and rename; never read `.env`/auth/db; never send directly): see [brief-automation.md](brief-automation.md).

Test once without waiting: put a `brief-<today>.md` in `OUTBOX_DIR` within 6 h of 07:00 local and watch `outbox_polled` in the log, or run `corepack pnpm run send-brief` (one pass, JSON result; not while `run` is active).

## F5 mention commands

Which of `GROUP_ALLOWLIST`, `BRIEF_GROUP_ALLOWLIST` and `GROUP_REPLY_ALLOWLIST` fits a group: [group-modes.md](group-modes.md).

Optional and off by default. Prerequisites: DMs and the brief work, the group is private and trusted, `OWNER_JIDS` is set. Then:

```sh
GROUP_REPLY_ALLOWLIST='["<group-jid>"]'
GROUP_REPLY_BOT_NAME=your-group-bot   # dedicated bot without DM context, if anyone but you is in the group
```

Create `your-group-bot` in Orca **before** you add the group, and check it with `orca bot list`. It should be a separate bot with **no tools and no personal memory or DM context**: it only sees the fixed task plus that group's stored text (untrusted data), and whatever it answers is posted into the group. `doctor` prints `Group reply bot "<name>": found` for it (or warns that it is the same as `BOT_NAME`). Why: [group-modes.md](group-modes.md#which-bot-answers-group_reply_bot_name).

Restart `run`; `doctor` shows `Group mention replies: on for 1 group(s)`. The gateway stores that group's text from now on (history before the switch-on is not available). When the **owner** mentions the bot, it answers with a quoted reply:

| Command | English | Indonesian |
| --- | --- | --- |
| Summary | `summary`, `summarize`, `recap`, `tldr` | `ringkasan`, `ringkas`, `rangkum`, `rekap` |
| Action items | `action items`, `next steps`, `todo`, `tasks` | `tugas`, `tindak lanjut`, `daftar tugas` |

Windows: `6h` / `6 jam` (hours) or `50 msgs` / `50 pesan` (messages; still limited to the last 72 h). Default 24 h; hard limits **72 h** and **200 messages** (larger values are clamped). Examples: `@bot summary`, `@bot action items 50 msgs`, `@bot ringkasan 6 jam`, `@bot tugas`. Fixed commands only: the text must be one command, an optional window and a few filler words, otherwise the owner gets one short help text (at most once per group per 10 min). Non-owner mentions are ignored. Free text is never forwarded to the bot. Per-group cap: `GROUP_REPLY_MAX_PER_WINDOW` sends per 10 min. A group listed in `GROUP_ALLOWLIST` can never be a reply group.

Want this group in the daily digest and brief too? Add it to `DIGEST_REPLY_GROUPS`, after reading [who then sees its text](group-modes.md#reply-groups-in-the-digest).

Rollback: `GROUP_REPLY_ALLOWLIST='[]'`, and `DIGEST_REPLY_GROUPS='[]'` if you set it, then restart.

## Restart

Stop with Ctrl-C (the gateway finishes the in-flight message and releases the session lock), then in the **same** Orca terminal: `corepack pnpm run doctor`, `corepack pnpm start`. Pending DMs resume without asking the bot twice.

The same-terminal rule is for restarts by hand. If you use the [watchdog](watchdog.md) with automatic start, it opens a **new** terminal; that one is then the gateway's terminal, also for later restarts by hand. Run `corepack pnpm run watch --pause` before maintenance and `corepack pnpm run watch --resume` afterwards.

## Unlink / rollback

1. Ctrl-C the gateway.
2. Phone: WhatsApp > Linked Devices > unlink the gateway device.
3. Delete `DATA_DIR/auth` (and `DATA_DIR` for a full reset). A fresh `link` follows the same attempt guards.
4. Feature rollback without unlinking: clear `BRIEF_RECIPIENT` (no brief) or set `GROUP_REPLY_ALLOWLIST='[]'` (no F5; also `DIGEST_REPLY_GROUPS='[]'` if you set it), then restart.

## Daily operation

- Keep the Orca terminal open. Do not run `link`, `groups` or `send-brief` while `run` holds the session.
- `corepack pnpm run diagnose` prints a metadata-only status (safe to paste into chat). `doctor` shows config, brief, F5 and session state.
- Retention is not enforced: delete old `DATA_DIR` data yourself.
- After a WhatsApp or Orca app update, check `doctor` and the log for `adapter_status` changes.

## After exit code 3

Exit code **3** means WhatsApp was halted and will **not** be retried automatically: logged out, rejected, replaced by another connection (440), session not linked, or the retries were used up (`reconnect_limit`). For network-type closes (408, 428, 503) that takes about 24 hours, so shorter outages do not end `run`. For any other status code it can happen within minutes. Do not wrap `run` in a loop that restarts it on exit code 3. For a safe automatic start after a crash or reboot, use the [watchdog](watchdog.md), which never starts a halted gateway.

1. `corepack pnpm run diagnose`: read the halt reason (`fatal_<code>`, `not_linked`, `reconnect_limit`).
2. Check the phone for restriction or warning messages. If there are any, stop and wait.
3. `fatal_440`: another process or device took the session; make sure only one gateway runs.
4. `fatal_401` / `not_linked`: the device was unlinked. Follow Unlink / rollback and link again, within the attempt guards.
5. `reconnect_limit`: check your network (or, if it happened within minutes, the status code in `diagnose`), then restart manually after `doctor`.
