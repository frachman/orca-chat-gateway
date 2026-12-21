# Contributing

The project is pre-alpha; discuss substantial changes in an issue before investing in a broad implementation.

## Development

- Node.js 24+ (`engines`) and pnpm 9.15.9 via corepack (`corepack enable`).
- Install with `pnpm install`.
- Copy `.env.example` to `.env` only for local configuration; never add real credentials or sessions to git. The gateway code never opens `.env`: the pnpm scripts load it with Node's `--env-file=.env` (see [docs/configuration.md](docs/configuration.md#loading-env)).
- Use `pnpm run link` (not `pnpm link`, a pnpm builtin) for pairing.
- Run `pnpm lint`, `pnpm typecheck`, `pnpm test`, and `pnpm build` before opening a PR.

Pull requests should be focused, include tests and relevant documentation, preserve the no-body logging rule, and explain safety implications. Do not connect a real WhatsApp account as part of development. Keep English documentation concise and factual. Never commit secrets, session files, databases, or personal phone numbers.
