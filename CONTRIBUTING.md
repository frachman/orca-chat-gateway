# Contributing

The project is pre-alpha; discuss substantial changes in an issue before investing in a broad implementation.

## Development

- Node.js 24+ (`engines`) and pnpm 9.15.9 via corepack (`corepack enable`).
- Install with `pnpm install`.
- Copy `.env.example` to `.env` only for local configuration; never add real credentials or sessions to git. The gateway code never opens `.env`: the pnpm scripts load it with Node's `--env-file=.env` (see [docs/configuration.md](docs/configuration.md#loading-env)).
- Use `pnpm run link` (not `pnpm link`, a pnpm builtin) for pairing.
- Run `pnpm lint`, `pnpm typecheck`, `pnpm test`, and `pnpm build` before opening a PR.

Pull requests should be focused, include tests and relevant documentation, preserve the no-body logging rule, and explain safety implications. Do not connect a real WhatsApp account as part of development. Keep English documentation concise and factual. Never commit secrets, session files, databases, or personal phone numbers.

## Changelog

If a change is noticeable to users (behavior, settings, commands, output, or upgrade steps), add a line under `Unreleased` in [CHANGELOG.md](CHANGELOG.md) in the same PR. Say what changes for the user, not how the code changed. Put upgrade and rollback steps in [docs/upgrading.md](docs/upgrading.md). Skip it for refactors, tests and small documentation fixes.

## Secret scanning

CI runs [gitleaks](https://github.com/gitleaks/gitleaks) (pinned to v8.30.1, checksum-verified) over the full git history on every pull request and push to `main` (`.github/workflows/secret-scan.yml`). To run it locally, download the release binary for your platform, verify it against the release `gitleaks_8.30.1_checksums.txt`, then run `gitleaks git --redact .` from the repository root. A finding fails the check; remove the secret and rotate it, because rewriting history does not un-leak it.
