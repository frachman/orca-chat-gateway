# Changelog

Changes that users of the gateway will notice, newest first. Upgrade and rollback steps: [docs/upgrading.md](docs/upgrading.md).

The project has no tagged releases yet, so everything after the initial public version is listed under Unreleased.

## Unreleased

### Added

- `DIGEST_REPLY_GROUPS`: include chosen reply groups in the daily digest, so the brief can cover them. Off by default. Their text then reaches everyone who gets the brief; see the [privacy note](docs/group-modes.md#reply-groups-in-the-digest).
- `pnpm run watch`: an optional [watchdog](docs/watchdog.md) that reports a gateway that is down or disconnected. It can also start it again, but only with `WATCHDOG_AUTO_START=on`. ([#4](https://github.com/frachman/orca-chat-gateway/pull/4))
- `run` writes `DATA_DIR/gateway-status.json` once a minute, with metadata only. ([#4](https://github.com/frachman/orca-chat-gateway/pull/4))

### Changed

- `doctor` shows how many reply groups are in the digest.
- `run` keeps retrying for up to 24 hours when the connection is lost, instead of exiting with code 3 after a few minutes. ([#4](https://github.com/frachman/orca-chat-gateway/pull/4))
- The limit of 50 reconnects per process is now 50 quick attempts in any 24 hours. ([#4](https://github.com/frachman/orca-chat-gateway/pull/4))

### Fixed

- A brief that falls due while WhatsApp is disconnected is sent after the reconnect, within `BRIEF_MAX_AGE_HOURS`, instead of being marked `failed`. ([#4](https://github.com/frachman/orca-chat-gateway/pull/4))
- On Linux, a session lock left by a crashed gateway no longer blocks a start when another program has reused its process id. ([#4](https://github.com/frachman/orca-chat-gateway/pull/4))
- The watchdog precheck example no longer stays silent when the checkout path is wrong. If you copied the old one, update your automation. ([#5](https://github.com/frachman/orca-chat-gateway/pull/5))

## Initial public version

First public commit ([`b48976e`](https://github.com/frachman/orca-chat-gateway/commit/b48976e)):

- Owner direct messages to an Orca bot and back, with timeouts, restarts and one follow-up answer handled.
- Read-only monitored groups and a local digest, refreshed hourly.
- Delivery of a daily brief that your own automation writes.
- Owner mention replies in allowlisted groups (summary and action items, English and Indonesian), off by default.
- Device linking with attempt limits, a send rate limit, and the `doctor` and `diagnose` commands.
