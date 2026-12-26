# Live test plan (first owner pairing)

> **Internal notes / archive.** Maintainer's checklist from the first live pairing, kept for history. It is not a setup guide: use [getting-started.md](getting-started.md). Commands here may predate the pnpm scripts.

Purpose: prove `link` works on the dedicated number with as few WhatsApp interactions as possible, before any long `run`. Only the owner runs this, on the owner's machine. Workers and CI never connect to WhatsApp.

## Preconditions

- The main branch with this change, built: `pnpm install --frozen-lockfile && pnpm build`. CI is green.
- Dedicated number, WhatsApp installed and healthy on its phone, no other linked device named `wa-orca-gateway`.
- `.env` loaded (`set -a; . ./.env; set +a`), `WHATSAPP_ADAPTER=baileys`, `OWNER_JIDS` set.
- `node dist/src/cli.js doctor` prints `WhatsApp Web version: ... (latest)` (or a pinned `WA_WEB_VERSION`) and `Session creds: none`. (If it says `interrupted pairing`, a previous attempt was killed mid-pairing; `link` will start a fresh registration.)
- No other gateway process running (the session lock would refuse anyway).
- Keep the default limits: `LINK_MAX_ATTEMPTS_PER_DAY=2`, `LINK_COOLDOWN_MS=900000`.

## Attempt 1 (QR, preferred)

1. `pnpm run link`. Have the phone ready on WhatsApp > Linked Devices > Link a device before starting.
2. Scan the first QR. Expected terminal stages, in order:
   - `[pairing] QR code received (1); scan it now.`
   - `[pairing] Pairing accepted by the phone; saving the session.`
   - `[pairing] Restart required by WhatsApp (status 515); reconnecting with the saved session (1/3)...`
   - `[pairing] Linked.` then `Linked. Session saved under ...`, exit code 0.
3. Check success with all three: `link` exited 0 (`echo $?`), the phone lists the device under Linked Devices, and `doctor` shows `Session creds: paired`. Ignore `Owner key material: not yet`: those files appear only after the first owner DM exchange, so they are not a pairing signal and never a reason for a second attempt.

Success means link is proven. Stop here for the day. Do not start `run` in the same session as the attempt.

## If attempt 1 fails

Write down the last `[pairing]` line and the final message (no QR, code or creds). Then:

- **Stop for the day, no second attempt**, if: any message on the phone about restriction, ban, "unusual activity" or "try again later"; a fatal close (status 401, 403, 440 or 411); `more than 3 times` restarts; or the phone shows an error after scanning.
- **One second attempt allowed** (at least 15 min later, enforced) only if the failure was on our side: timeout before scanning, a QR that expired (status 408) before you scanned it, or a local error such as the auth dir not being writable. The second attempt may use `--pairing-code <number>` if scanning was the problem.
- After 2 attempts in 24h (enforced), stop and report. Do not raise `LINK_MAX_ATTEMPTS_PER_DAY` and do not delete `link-attempts.json` to get around it.

## Stop criteria (any of these ends live testing until reviewed)

- Any WhatsApp restriction or warning message on the phone, or the number logged out.
- 2 link attempts in one day.
- `run` exits with code 3 (`whatsapp_halted`): logged out, rejected, unlinked, or `reconnect_limit`.
- Unexpected messages sent from the number (check the phone's chats).

## After link is proven (a later day)

1. Short `run` only: about 15 minutes in the Orca terminal, owner sends 1 or 2 DMs, verify the replies, then Ctrl-C.
2. Check logs for `whatsapp_reconnect_scheduled` (should be rare) and the absence of `whatsapp_halted`.
3. Only then longer runs, increasing step by step. No auto-restart on exit code 3; keep `WATCHDOG_AUTO_START` off during these tests.

## Group mention replies (F5, only after DMs and the brief group work)

Preconditions: DM replies and the brief to the brief group already work. The brief group is private, and only people you trust are in it.

1. Set `GROUP_REPLY_ALLOWLIST='["<brief-group-jid>"]'` (the same JID as `BRIEF_GROUP_ALLOWLIST`, single-quoted), keep `GROUP_REPLY_MAX_PER_WINDOW=3`, and restart `run`. `doctor` must show `Group mention replies: on for 1 group(s)`. If anyone other than you is in that group, first create a dedicated Orca bot with no DM context and set `GROUP_REPLY_BOT_NAME=<group-bot-name>`. `doctor` then shows that bot instead of the `same as BOT_NAME` warning.
2. Let a few normal messages arrive in the group (the gateway stores them as context from now on). Confirm that **no** message is sent by the bot.
3. From the owner's phone, send `@<bot> summary 1h` in the group. Expect exactly one quoted reply within a few minutes.
4. From the owner's phone, send `@<bot> hello`. Expect one short help text. Send it again: expect no second help text within 10 minutes.
5. Have one trusted non-owner member send `@<bot> summary`. Expect **no** reply.
6. Stop after these steps (Ctrl-C) and check `diagnose`: `Group replies:` should list `asked`, `sent`, `help`, `help_limited` and no `failed`.

If `diagnose` shows `failed`, it names the error class and frame (for example `last failure TypeError in generateWAMessageFromContent messages.js:718`). Paste that line; it holds no message text or numbers. The first live run failed this way: every group reply quoted the mention with a key only, and Baileys 7.2.4 needs the quoted message content as well. That is fixed, and a regression test now builds each reply with the real Baileys message builder.

Stop at once and set `GROUP_REPLY_ALLOWLIST='[]'` (and `DIGEST_REPLY_GROUPS='[]'` if you set it) if the bot sends anything you did not ask for, replies to a non-owner, or posts more than one reply to one mention.

## Rollback

Ctrl-C, unlink the device on the phone (Linked Devices), then remove `DATA_DIR/auth` if a fresh start is needed. See [operations.md](operations.md#unlink--rollback).
