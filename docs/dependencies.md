# Dependencies

What the gateway installs, and why.

Runtime dependencies are intentionally minimal. Both are pinned to exact versions in `package.json`.

| Package | Version | License | Why |
| --- | --- | --- | --- |
| `baileys` | `7.2.4` | MIT | Unofficial WhatsApp Web / multi-device client library used by the opt-in `baileys` adapter. Pure JavaScript/TypeScript; no native addons. Its optional peer dependencies (`sharp`, `jimp`, `better-sqlite3`, `audio-decode`, `link-preview-js`) are all optional and are **not** installed — media is out of scope for F3. |
| `qrcode-terminal` | `0.12.0` | Apache-2.0 | Renders the pairing QR code as text blocks in the terminal. No native addons. |

## Notes

- `baileys@7.2.4` requires Node.js >= 20. The project declares `engines.node >=24` and CI runs Node 24.
- Baileys is an unofficial client. Using it can violate WhatsApp's terms of service and may lead to account restrictions or bans. See [security](security.md).
- Media and history sync stay disabled: `syncFullHistory: false` and no media download paths are wired.
- Dependency install is checked in CI with `pnpm install --frozen-lockfile`.
