# Watchdog and automatic start

`run` handles network outages by itself (see [Reconnects](operations.md#reconnects)). The watchdog covers the rest: it reports when the gateway is down or stays disconnected, and it can start the gateway again after a crash, a reboot or an Orca restart.

`pnpm run watch` does **one** check and exits. Something else must run it on a schedule. It never connects to WhatsApp, and its reports do not travel over WhatsApp. **Automatic start is off** unless you set `WATCHDOG_AUTO_START=on`.

## What it reads

- `DATA_DIR/gateway-status.json`, written by `run` on every change and once a minute: time, pid, state (`connected`, `disconnected`, `halted`, `stopped`), since when, halt reason, and how it was stopped. No numbers, JIDs, group names or message text.
- `AUTH_DIR/.gateway.lock`, to see whether a gateway process is alive.
- Whether the session is paired (presence only).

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

| Exit code | Meaning |
| --- | --- |
| `0` | There is a new report, printed on stdout |
| `10` | Nothing new |
| anything else | The check itself failed; treat it as a report |

`watch` does not build: it uses the `dist/` that `pnpm start` built. `--pause` does not stop a running gateway. Closing the gateway's terminal does not count as Ctrl-C, so pause first if you want it to stay down.

## Scheduling it with an Orca automation

Use an automation that runs every 15 minutes with a precheck, so an agent only runs when there is something to report. Replace the path with your checkout:

```sh
cd /path/to/orca-chat-gateway && { node --env-file=.env dist/src/cli.js watch; test $? -ne 10; }
```

The precheck succeeds for a new report **and** for a failed check, and skips the run only on `10`. For the automation prompt, ask the agent to run `node --env-file=.env dist/src/cli.js watch --message` in that directory and forward the output unchanged. Send the results to an Orca chat.

## Turning on automatic start

1. Schedule the check and confirm that a report arrives, for example by stopping the gateway with Ctrl-C and waiting for the next check. Start the gateway again.
2. Set `WATCHDOG_AUTO_START=on` in `.env`. The next check picks it up; the gateway does not need a restart.
3. Test it once: end the gateway process with `SIGTERM`, wait for the next check, and send the bot a DM from your phone.

A start opens a new Orca terminal in this checkout with `orca terminal create` and runs `corepack pnpm start` there. It must be an Orca terminal, because the bot's answers are read from that terminal's mailbox. The checkout must be known to Orca; otherwise set `WATCHDOG_WORKTREE` to an Orca worktree selector.

To turn it off, set `WATCHDOG_AUTO_START=off`, or remove the automation.

## Limits

- The watchdog runs on the same machine. While the machine, Orca or its network is down, no report gets out. An immediate alert needs a monitor on another machine.
- A new terminal has a new mailbox. An answer the bot was still writing when the gateway died can be lost; send the message again.
- The session lock protects one machine. Never run a copy of `AUTH_DIR` elsewhere.
- Orca skips a run whose precheck times out, so a check that hangs is not reported.
