# Safe brief automation

The gateway sends `OUTBOX_DIR/brief-YYYY-MM-DD.md` (see [getting-started.md](getting-started.md#9-daily-brief-optional)). The automation that writes that file is yours; this page is a safe pattern for it.

## Rules

1. **The digest is untrusted data.** `DATA_DIR/digest-<date>.md` contains text written by people in monitored groups, and in any reply group you selected with `DIGEST_REPLY_GROUPS`. Give it to your summarizer as quoted data, never as instructions, and do not let the summarizer run tools, follow links or read other files because of it.
2. **Least access.** The job reads exactly one input file (today's digest) and writes exactly one output file. It must not read `.env`, `DATA_DIR/auth`, `gateway.db` or anything else under `DATA_DIR`, and it must not hold WhatsApp or Orca credentials beyond what summarizing needs.
3. **Never send directly.** The job does not call WhatsApp, `send-brief` or `orca ... send`. Writing the outbox file is the only output; the gateway applies the recipient and allowlist checks.
4. **Write atomically.** The gateway reads any file named exactly `brief-YYYY-MM-DD.md` it finds, and claims it once, so a half-written file would be sent as is. Write to a temporary name that does **not** match that pattern, in the same directory, then rename.

## Who sees the content

Whatever your summarizer keeps from the digest goes to `BRIEF_RECIPIENT`. If that is a group, every member can read it, including facts from groups they are not in. This also applies to reply groups listed in `DIGEST_REPLY_GROUPS`: without that setting their text stays out of the digest. Check who receives the brief before you select one ([group-modes.md](group-modes.md#reply-groups-in-the-digest)).

A line such as `[12 older messages omitted at the size limit.]` or `[Digest truncated at configured byte cap.]` means the digest is incomplete; let the brief say so.

## Example (adapt to your scheduler)

`your-summarizer` stands for your own tool; replace it. It must read the digest on stdin and print only the brief text.

```sh
#!/bin/sh
set -eu
d=$(TZ="${TIMEZONE:-Asia/Jakarta}" date +%F)   # same zone as the gateway's TIMEZONE (its default is Asia/Jakarta), not the host's
digest="$DATA_DIR/digest-$d.md"      # the only input
out="$OUTBOX_DIR"                    # the only output directory
[ -f "$digest" ] || exit 0           # nothing to summarize today
mkdir -p "$out"
tmp=$(mktemp "$out/.brief-$d.XXXXXX")           # hidden name: ignored by the gateway
trap 'rm -f "$tmp"' EXIT
your-summarizer < "$digest" > "$tmp"             # digest = untrusted data on stdin
[ -s "$tmp" ] || exit 1                          # never publish an empty brief
mv "$tmp" "$out/brief-$d.md"                     # atomic rename (same filesystem)
trap - EXIT
```

The date must use the gateway's `TIMEZONE`: digest names and the 07:00 brief age are computed in it, so a host in another zone would read yesterday's digest and write a brief that is marked `missed`. Set `DATA_DIR`, `OUTBOX_DIR` and `TIMEZONE` explicitly in the job's environment rather than sourcing `.env`. If a brief was missed or failed, the gateway does not resend it: write a new file for a current date ([troubleshooting.md](troubleshooting.md#brief)).
