# Watchdog and automatic start

`run` handles network outages by itself (see [Reconnects](operations.md#reconnects)). The watchdog covers the rest: it reports when the gateway is down or stays disconnected, and it can start the gateway again after a crash, a reboot or an Orca restart.

`pnpm run watch` does **one** check and exits. Something else must run it on a schedule. It never connects to WhatsApp, and its reports do not travel over WhatsApp. **Automatic start is off** unless you set `WATCHDOG_AUTO_START=on`.

## What it reads

- `DATA_DIR/gateway-status.json`, written by `run` on every change and once a minute: time, pid, state (`connected`, `disconnected`, `halted`, `stopped`), since when, halt reason, and how it was stopped. No numbers, JIDs, group names or message text.
- `AUTH_DIR/.gateway.lock`, to see whether a gateway process is alive.
- Whether the session is paired (presence only).
- `DATA_DIR/gateway.paused`, the marker that `watch --pause` creates and `--resume` removes.

Its own files are in `DATA_DIR/watchdog/`: the history of starts and the last report.

## What it reports

A report is made when the situation changes, every 6 hours while a problem lasts, and once on recovery.

| Situation | Automatic start (when on) |
| --- | --- |
| Process gone after a crash, `SIGTERM`, reboot or Orca restart | Yes, at most 3 in 6 hours and at least 10 minutes apart |
| Halted: logged out, rejected, replaced, not linked, or `reconnect_limit` | Never |
| Stopped with Ctrl-C | Never |
| Session not paired, session lock unreadable, or no status file yet | Never |
| Paused with `--pause` | Never |
| Process alive but disconnected for 15 minutes or more | Never (it is still retrying) |
| Process alive but no status update for 5 minutes | Never (it may be hung; look at its terminal) |

After a halt, start the gateway by hand once the cause is fixed. That clears the halted state.

## Commands and exit codes

```sh
corepack pnpm run watch             # one check
corepack pnpm run watch --message   # print the last report again
corepack pnpm run watch --pause     # before maintenance: no automatic start
corepack pnpm run watch --resume
```

Exit codes of `watch` without an option:

| Exit code | Meaning |
| --- | --- |
| `0` | There is a new report, printed on stdout |
| `10` | Nothing new |
| anything else | The check itself failed; treat it as a report |

`watch` does not build: it uses the `dist/` that `pnpm start` built. `--pause` does not stop a running gateway. Closing the gateway's terminal does not count as Ctrl-C, so pause first if you want it to stay down.

## Before you start

1. **Start this version of the gateway once** with `corepack pnpm start` and wait until it is connected. That builds `dist/`, which `watch` needs, and creates the status file. Without a status file the watchdog reports but never starts anything.
2. **Check that Orca knows the checkout.** This is only needed for automatic start:

   ```sh
   orca repo list                                      # is the checkout listed?
   orca repo add --path /path/to/orca-chat-gateway     # if not
   ```

   To open the terminal in another worktree, set `WATCHDOG_WORKTREE` to an Orca worktree selector.
3. **Run one check by hand** in the checkout: `corepack pnpm run watch`. With a connected gateway it prints no report and exits `10`; pnpm shows that code as a failed command, which is expected here.

## Scheduling it with an Orca automation

The automation runs a precheck every 15 minutes, and an agent only when there is something to report. Replace the path (twice) and the bot name:

```sh
orca automations create \
  --name 'WhatsApp gateway watchdog' \
  --bot your-orca-bot \
  --trigger '*/15 * * * *' \
  --precheck '{ cd /path/to/orca-chat-gateway && node --env-file=.env dist/src/cli.js watch; test $? -ne 10; }' \
  --prompt 'Run exactly this command: cd /path/to/orca-chat-gateway && node --env-file=.env dist/src/cli.js watch --message
Reply with its output, unchanged. Run nothing else and change nothing. If the command fails, reply: The gateway watchdog reported something, but its report could not be read. Please check the gateway and the watchdog.'
```

- The precheck succeeds for a new report **and** for a failed check, including a wrong path or a missing `.env`. It skips the run only on exit code `10`.
- The command prints where the results go. That must be an Orca chat you read, not WhatsApp.
- **Run now** and `orca automations run` bypass the precheck. They only show that the agent can read the last report, not that a check works.

To see a real report, stop the gateway with Ctrl-C and wait for the next check. It reports that the gateway was stopped with Ctrl-C. Start the gateway again; a later check reports `Recovered`.

## Turning on automatic start

Do this after a scheduled report has arrived.

1. Set `WATCHDOG_AUTO_START=on` in `.env`. The next check picks it up; the gateway does not need a restart. `corepack pnpm run doctor` shows `Watchdog auto-start: on`.
2. Test it once. Read `pid` from the status file (`DATA_DIR/gateway-status.json`, by default under `./data`) while the gateway is connected, then end that process:

   ```sh
   cat data/gateway-status.json
   kill <pid>
   ```

3. Within 15 minutes the next check should report that the gateway is not running, that a new Orca terminal was opened to start it, and `automatic start 1 of 3 in 6 h 0 min`. A later check reports `Recovered`.
4. Send the bot a DM from your phone and check that the answer arrives.

**The gateway now runs in the new terminal**, titled `WhatsApp gateway`. Keep that one open. The old terminal is back at its prompt and can be closed.

A start uses `orca terminal create` and runs `corepack pnpm start` in it. It must be an Orca terminal, because the bot's answers are read from that terminal's mailbox.

To turn automatic start off, set `WATCHDOG_AUTO_START=off`. To stop the checks too, disable the automation: `orca automations edit <id> --disabled`.

## What has been tested

On 2026-12-25, with a real gateway: a scheduled report, an automatic start after `SIGTERM`, and one DM answered through the new terminal according to the gateway's records. A reboot and a long network outage have **not** been tested live; the outage behavior is covered by automated tests with fake connections.

## Limits

- The watchdog runs on the same machine. While the machine, Orca or its network is down, no report gets out. An immediate alert needs a monitor on another machine.
- A new terminal has a new mailbox. An answer the bot was still writing when the gateway died can be lost; send the message again.
- The session lock protects one machine. Never run a copy of `AUTH_DIR` elsewhere.
- Orca skips a run whose precheck times out, so a check that hangs is not reported.
- After a reboot nothing is checked or started until Orca itself is running again. Set Orca up to start with the machine if you rely on this.
