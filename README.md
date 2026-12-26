# Orca Chat Gateway

**Talk to your Orca bot from WhatsApp.**

Send a direct message to a dedicated WhatsApp number from your own phone and get your Orca bot's answer back. Optionally, the gateway keeps a local daily digest of groups you select, and delivers a morning brief that your own automation writes. Orca Chat Gateway is built specifically for Orca and runs on your own machine, on the same host as Orca.

> **Unofficial community project. Not affiliated with, endorsed or sponsored by Orca, WhatsApp or Meta.**

![Owner DMs travel through Baileys and the allowlist, then the Orca CLI, to your Orca bot. Monitored group text is stored in SQLite and feeds a digest. Replies and briefs are delivered back to the owner.](docs/assets/architecture.svg)

> **Safety first.** WhatsApp Web automation through unofficial linked-device libraries (Baileys) can violate platform terms and may cause account restrictions or bans. Use a **dedicated number** only if you accept that risk. Orca "Full access" can expose local files and tools to the same account context. Group messages are untrusted and can contain prompt injection; never treat them as instructions. Monitored groups are read-only. The gateway sends to a group only in two cases: the daily brief to an owner-designated `BRIEF_GROUP_ALLOWLIST` group, and (F5, off by default) a quoted reply to an **owner's** mention in a `GROUP_REPLY_ALLOWLIST` group for fixed summary / action-item commands. Details: [security](docs/security.md), [ban-risk review](docs/ban-risk-review.md).

## Who is this for

- You use Orca and want to reach your bot from your phone.
- You need a WhatsApp integration for an AI agent without a cloud relay. There is no third-party relay run by this project; messages still pass through WhatsApp itself.
- You want a daily summary of busy WhatsApp groups.

## What you get

- **Your Orca bot on WhatsApp.** Message the gateway number from your own phone; the gateway hands the text to your bot through the `orca orchestration` CLI and sends the answer back. If your message was itself a reply to another message, the answer quotes your message; otherwise it is a plain message. Timeouts, restarts and slow follow-up answers are handled.
- **Owner-only.** Only your own phone number can talk to the bot. Direct messages from anyone else are dropped before anything is stored.
- **Monitored groups: read-only.** Groups you list in `GROUP_ALLOWLIST` are stored as text (no media), summarized into a local markdown digest and refreshed hourly. The gateway never sends anything to them.
- **A brief you control.** Drop a file into the outbox and the gateway delivers it once, to your DM or to a separate private group you designate. The gateway does not write briefs; you bring the automation.
- **Mention replies (optional, off by default).** In a separate allowlisted group, mention the bot with a fixed command (summary or action items) and the gateway posts a quoted reply. Only the owner can trigger it. The gateway stores that group's text so it has something to summarize, and adds it to the digest only if you [select the group](docs/group-modes.md#reply-groups-in-the-digest).
- **Local state.** SQLite on disk, linked-device session under your `DATA_DIR`, logs with ids and counts but never message text. Text still travels through WhatsApp itself and to whatever your Orca bot is allowed to do with it.

## What's new

- Reply groups you select can be part of the daily digest (`DIGEST_REPLY_GROUPS`, off by default).
- `run` survives network outages of up to 24 hours.
- An optional [watchdog](docs/watchdog.md) reports a gateway that is down and can start it again.

All changes: [CHANGELOG](CHANGELOG.md).

## Architecture

The gateway runs alongside Orca on the same host, as a single Node process. Only the owner can send it commands. Monitored WhatsApp groups contribute text to a digest and never receive replies.

- **Owner commands.** Baileys receives a direct message. The gateway checks the sender against the allowlist and passes the request to your Orca bot with `orca orchestration send`, run from the Orca terminal that hosts the gateway. The bot's answer is read back with `orca orchestration check` and returned to the owner's private chat. If the owner's message was itself a reply to another message, the answer quotes the owner's message; otherwise it is a plain message.
- **Group digest.** The gateway stores text from allowlisted groups in SQLite and refreshes a local digest file every hour. The daily brief is written by your own automation, on a schedule you choose, into the outbox folder; the gateway delivers it once.
- **Exceptions to "groups are read-only".** The brief can be delivered to a group listed in `BRIEF_GROUP_ALLOWLIST`, and (F5, off by default) an **owner's** mention in a `GROUP_REPLY_ALLOWLIST` group gets a quoted reply. Neither list may overlap the monitored groups, which never receive anything.

More: [architecture](docs/architecture.md), [choosing a group mode](docs/group-modes.md).

## Feature status

What works today, and what you have to turn on:

| Feature | Status | Default |
| --- | --- | --- |
| Owner DM to Orca bot and back (timeouts, restart-safe; quotes your message when it was a reply) | Working (controlled pilot) | On with `WHATSAPP_ADAPTER=baileys` |
| Group ingest (`GROUP_ALLOWLIST`, text only, read-only) and digest (`digest`, hourly refresh) | Working | Off until groups are listed |
| Selected reply groups in the digest (`DIGEST_REPLY_GROUPS`) | Working; not yet tested live | Off until groups are listed |
| Morning brief delivery (`wa-outbox/brief-YYYY-MM-DD.md` to owner DM or brief group) | Delivery works; the gateway does **not** generate briefs, you supply the automation | Off until `BRIEF_RECIPIENT` is set |
| F5 owner mention-reply in allowlisted groups (summary / action items, EN + ID) | Working | Off until `GROUP_REPLY_ALLOWLIST` is set |
| [Watchdog](docs/watchdog.md): alerts when the gateway is down or disconnected, optional automatic start | Working; reboot not tested live | Off until you schedule `watch`; automatic start also needs `WATCHDOG_AUTO_START=on` |
| Media, retention purge | Not implemented (`RAW_RETENTION_DAYS` / `DIGEST_RETENTION_DAYS` are not enforced) | n/a |

## Quick start: your first reply

You need Node 24+, corepack pnpm 9.15.9 and Orca, plus three things set up first:

- an **Orca bot that already exists** and can receive `orca orchestration send` (check with `orca bot list`; `BOT_NAME` must match exactly), see [prerequisites](docs/getting-started.md#1-prerequisites);
- a **dedicated, always-open Orca terminal** to run the gateway in;
- a **dedicated WhatsApp number** (account-restriction risk, see the safety note above).

Then, from the repository root:

```sh
# 1. Install and build
corepack pnpm install --frozen-lockfile && corepack pnpm build

# 2. Configure: set WHATSAPP_ADAPTER=baileys, BOT_NAME, OWNER_JIDS
cp .env.example .env
corepack pnpm run doctor        # checks config, Orca CLI and bot

# 3. Link the dedicated number (scan the QR), then stop for the day
corepack pnpm run link
```

**Wait before the first run.** After a successful `link`, stop for the day and start the gateway later, to keep activity on a freshly linked device to a minimum. This is guidance (see [getting-started](docs/getting-started.md#5-link-the-device-qr) and the [live test plan](docs/live-test-plan.md)); the code does not enforce it.

```sh
# 4. Start the gateway inside the dedicated, always-open Orca terminal
corepack pnpm start
```

Now send a text DM from your owner phone to the gateway number. Your bot's answer should arrive within a few minutes (the default wait is up to 3 minutes); if your DM was a reply to another message, the answer quotes your message. If nothing arrives, see [troubleshooting](docs/troubleshooting.md).

The full walkthrough, including groups, the brief and mention replies, is [docs/getting-started.md](docs/getting-started.md). The default adapter is a no-op `mock`: nothing connects to WhatsApp unless you set `WHATSAPP_ADAPTER=baileys`.

Scripts: `doctor`, `diagnose`, `link`, `start` (= `run`), `groups`, `digest`, `send-brief`, `watch`; extra arguments are passed on (`corepack pnpm run groups --json`). Use `pnpm run link` and `pnpm run doctor`, not `pnpm link` / `pnpm doctor` (pnpm builtins). Each script except `watch` runs `tsc` first, then `node --env-file=.env dist/src/cli.js <command>`; `watch` uses the existing `dist/`. Always run from the repository root, where `.env` lives. Without pnpm: `node --env-file=.env dist/src/cli.js <command>`.

## Documentation

| Doc | For |
| --- | --- |
| [Getting started](docs/getting-started.md) | Zero to a working bot: setup, link, run, brief, F5, restart, rollback |
| [Configuration](docs/configuration.md) | Every environment variable, bounds, cross-rules, minimal `.env` |
| [Troubleshooting](docs/troubleshooting.md) | Symptom to diagnosis (exit code 3, Orca errors, JSON in `.env`, F5) |
| [Choosing a group mode](docs/group-modes.md) | Digest vs brief vs mention replies, and which bot answers |
| [Safe brief automation](docs/brief-automation.md) · [Upgrading](docs/upgrading.md) | Writing the outbox file safely; release notes, upgrade steps, rollback, DB migration |
| [Changelog](CHANGELOG.md) | What changed, newest first |
| [Watchdog](docs/watchdog.md) | Alerts when the gateway is down, and optional automatic start (off by default) |
| [Operations](docs/operations.md) | Day-2 details: pairing flow, lock, logs, diagnostics, outbox |
| [Architecture](docs/architecture.md) | Components, flows, Orca contract |
| [Security](docs/security.md) · [Ban-risk review](docs/ban-risk-review.md) | Threat model and account-restriction risk |
| [Live test plan](docs/live-test-plan.md) | Internal notes (archive): cautious first pairing and F5 checks |
| [Dependencies](docs/dependencies.md) · [Roadmap](docs/roadmap.md) | Libraries and phases |

Contributions: [CONTRIBUTING.md](CONTRIBUTING.md). Security reports: [SECURITY.md](SECURITY.md). Licensed under [MIT](LICENSE).
