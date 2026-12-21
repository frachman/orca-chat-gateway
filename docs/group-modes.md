# Choosing a group mode

Three allowlists decide what the gateway may do with a WhatsApp group. Pick **one purpose per group**. Exact formats and bounds: [configuration.md](configuration.md); threat model: [security.md](security.md).

| You want | Variable | Gateway does | Value shape |
| --- | --- | --- | --- |
| A daily **digest** of a group you only read (clients, a community, a team you do not control) | `GROUP_ALLOWLIST` | Stores text for the digest. **Never sends anything** to that group. | JSON array of **objects** `{"name","jid"}` |
| The daily **brief** posted into your own assistant group | `BRIEF_GROUP_ALLOWLIST` (+ `BRIEF_RECIPIENT`) | Sends the brief file there, once a day, and nothing else. | JSON array of JID **strings** |
| **Replies** when you @-mention the bot in a group (summary, action items) | `GROUP_REPLY_ALLOWLIST` (+ optional `GROUP_REPLY_BOT_NAME`) | Answers **owner** mentions only, as a quoted reply; at most 3 groups. | JSON array of JID **strings** |

## Rules (enforced at startup unless noted)

- `GROUP_ALLOWLIST` must **not overlap** `BRIEF_GROUP_ALLOWLIST` or `GROUP_REPLY_ALLOWLIST`, and a monitored group cannot be `BRIEF_RECIPIENT`. A monitored group is read-only, always.
- A group `BRIEF_RECIPIENT` must also be listed in `BRIEF_GROUP_ALLOWLIST`.
- `BRIEF_GROUP_ALLOWLIST` and `GROUP_REPLY_ALLOWLIST` **may** share a group: the usual setup is one private assistant group that receives the brief and answers your mentions.
- `GROUP_REPLY_ALLOWLIST` needs `OWNER_JIDS`, has at most 3 groups and no duplicates; `GROUP_REPLY_MAX_PER_WINDOW` (1 to 6, default 3) caps sends per group per 10 minutes.
- Learn the JIDs with `corepack pnpm run groups --json` (not while `run` is active).

## Which bot answers: `GROUP_REPLY_BOT_NAME`

Group replies go to the Orca bot named by `GROUP_REPLY_BOT_NAME` (default: `BOT_NAME`, the bot that also answers your DMs). Group text is untrusted data, and a bot that also holds your DM or other private context could be tricked into repeating it into the group.

- **Do not add a group that has other members unless the bot is dedicated**: create an Orca bot with no DM or private context and set `GROUP_REPLY_BOT_NAME` to it. `doctor` shows which bot is used and warns when it is the same as `BOT_NAME`.
- Reusing `BOT_NAME` is acceptable only for a group where you are the sole member.

## What reply mode can see

Summaries are built from messages the gateway **received while the group was in `GROUP_REPLY_ALLOWLIST` and `run` was up**. Nothing is fetched from WhatsApp history. Right after you enable a group the window is empty ("no stored messages"), and gaps while `run` was stopped stay gaps. The window is the last 24 hours by default, at most 72 hours and 200 messages. Commands and details: [getting-started.md](getting-started.md#f5-mention-commands).

## Quick decision

1. Only want to read? `GROUP_ALLOWLIST`.
2. Want the gateway to post your daily brief? A group only you (and people you trust with the digest) are in: `BRIEF_GROUP_ALLOWLIST`, or just use a DM `BRIEF_RECIPIENT`.
3. Want on-demand replies? `GROUP_REPLY_ALLOWLIST`, with a dedicated bot if anyone else is in the group.
4. Want two of these for the same group? Only brief + reply are compatible. Never combine anything with `GROUP_ALLOWLIST`.
