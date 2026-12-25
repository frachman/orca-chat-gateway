# Upgrading

Source of truth: `GatewayStore` in `src/store.ts`.

## Unreleased: long outages and the watchdog

**Changes for everyone, without any setting:**

- **`run` no longer exits after a few minutes without network.** After 8 quick attempts it keeps retrying every 5 to 15 minutes, for up to 24 hours, when the close was transient (408, 428, 503). Before, it exited with code 3 after about 2.5 minutes. If you relied on that exit as an alert, use the [watchdog](watchdog.md) instead.
- **The limit of 50 reconnects over the life of a process is gone.** It is now 50 quick attempts in any 24 hours; beyond that, transient closes use the slow waits. A healthy gateway no longer stops after weeks of routine drops.
- Logged-out, rejected, replaced and unlinked sessions still halt at once with exit code 3, and other status codes still halt after the quick attempts.
- **A brief that falls due while disconnected is sent after the reconnect** (within `BRIEF_MAX_AGE_HOURS`). Before, it was marked `failed` and never sent. `send-brief` without a connection now counts it as `skipped`.
- `run` writes `DATA_DIR/gateway-status.json` once a minute (metadata only).
- The session lock also records the boot id and process start time. Locks from older versions still work.
- In the log, `whatsapp_reconnect_scheduled` has `phase` and `reconnects` instead of `attempt`.

**New and off by default:** `pnpm run watch` with `WATCHDOG_AUTO_START` and `WATCHDOG_WORKTREE`. Without a scheduler and `WATCHDOG_AUTO_START=on`, nothing is started automatically.

**Rollback:** go back to the previous version and start `run`. There is no database change and no new pairing. An older version ignores the new files.

## Database and configuration

- **The database upgrades itself.** Every command that opens the store (`run`, `doctor`, `digest`, `send-brief`) opens `DATA_DIR/gateway.db`, runs `CREATE TABLE IF NOT EXISTS` for missing tables and adds missing columns with `ALTER TABLE ... ADD COLUMN` (additive only; existing rows and values are kept). Then it sets `meta.schema_version` to the current value (`2`).
- **One data rewrite:** a `reply_group_msg` table created by a pre-release F5 build (primary key `msgId` only) is rebuilt with the key `(groupJid, msgId)`, copying every row, inside one transaction.
- **No downgrade path.** Older code does not know the new columns and tables; `schema_version` is not checked on start. Before upgrading, back up `DATA_DIR/gateway.db` (with its `-wal`/`-shm` files, with the gateway stopped).
- **Configuration is stricter in newer versions.** Startup now fails (exit `2`, message names the variable) for an invalid `TIMEZONE`, for a group `BRIEF_RECIPIENT` that is not in `BRIEF_GROUP_ALLOWLIST`, and for numbers that were already invalid. See [configuration.md](configuration.md).
- **Empty variables (`KEY=`) now count as unset.** Behavior changes: `ORCA_REPLY_SETTLE_MS=` and `ORCA_FOLLOW_UP_TTL_MS=` used to mean `0` (settle and follow-ups **off**) and now mean the defaults (10 s and 10 min, follow-ups **on**). If you relied on that, write `=0` explicitly. `BOT_NAME=` used to fail startup and now means the default `orca`; empty JSON variables used to fail and now mean `[]`.
- **Old `set -a; . ./.env` terminals:** variables exported that way stay in that shell and **override `.env`** (Node's `--env-file` never overwrites existing variables), so later edits to `.env` are silently ignored. In a terminal that used the old workflow, `unset` the exported keys or open a fresh terminal before starting `run`; `env | grep -c '^BOT_NAME='` tells you whether one is still set.
- **A value of only spaces in `.env`** (`KEY=` followed by trailing spaces) makes Node swallow the next line into it. The gateway refuses such a value (`<KEY> looks like another variable assignment`); remove the trailing spaces.
- **Scripts** need devDependencies (`tsc` runs before every start, so a stale `dist` cannot happen, at the cost of a rebuild each time).
- **Running:** use the pnpm scripts, which load `.env` through `node --env-file=.env` ([configuration.md](configuration.md#loading-env)).
