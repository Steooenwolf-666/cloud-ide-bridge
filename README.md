# `cloud-ide-bridge` (`cide`)

Browser-bridged CLI and VS Code Transfer Bridge for automating remote `code-server` and cloud VS Code workspaces through an authorized Chrome profile.

## Features

- **Hybrid Execution Architecture**
  - **Bridge Webview Fast Path**: Uses the bundled `cide-transfer-bridge` VS Code extension (`dist/cide.cide-transfer-bridge-0.1.0.vsix`) for native process execution (`exec` / `startExec`), atomic `workspace.fs` file operations, and SHA-256-verified chunked uploads/downloads without stealing focus or touching the terminal.
  - **xterm Terminal Fallback**: Automatically falls back to xterm.js accessibility-tree & clipboard interaction with a deterministic receipt protocol (`__CIDE_START_*` / `__CIDE_END_*`) when the Bridge extension is not installed.
- **Pluggable Platform Adapters**: Decouples URL routing, origin verification, workbench frame detection, and login/SSO portal state classification into a 7-method adapter contract (`adapters/generic-codeserver.mjs` by default, plus `adapters/custom-sso-example.mjs` or any external `.mjs` adapter).
- **Bounded & Resilient**: Every CLI call enforces a wall-clock ceiling (3 s for read-only diagnostics, 110 s default, `--timeout-ms + 50 s` for `run`/`transfer`), maintains a per-task journal, and refuses ambiguous writes instead of blindly retrying.

## Quick Start

```bash
# 1. Install dependencies (Node >= 22.12)
npm install

# 2. Configure an entry URL and dedicated Chrome profile directory
node bin/cide.mjs setup \
  --entry-url "https://ide.example.com/?folder=%2Fworkspace" \
  --profile "$HOME/.config/cide/profiles/cloud-ide-bridge-default"

# 3. Check browser / login status (captures login screenshot if authentication is needed)
node bin/cide.mjs login

# 4. Run a remote command
node bin/cide.mjs run --root /workspace --command "uname -a"
```

## Configuration (`~/.config/cide/config.json`)

Override with `CIDE_CONFIG` and `CIDE_STATE_DIR` (defaults to `~/.local/state/cide`).

```json
{
  "version": 1,
  "adapter": "generic-codeserver",
  "entryUrl": "https://ide.example.com/?folder=%2Fworkspace",
  "allowedOrigins": ["https://ide.example.com"],
  "defaultRoot": "/workspace",
  "maxActiveTasks": 2,
  "profiles": [
    {
      "id": "default",
      "path": "/Users/you/.config/cide/profiles/cloud-ide-bridge-default"
    }
  ]
}
```

- `adapter`: `"generic-codeserver"` (default), `"custom-sso-example"`, or a path to a local `.mjs` adapter module.
- `allowedOrigins`: Optional array of trusted frame origins (defaults to `[new URL(entryUrl).origin]`).
- `defaultRoot`: Optional default workspace root (defaults to `"/workspace"`).

## Transfer Bridge VSIX Installation

When using a source checkout, run `npm run build:bridge` to create the VSIX. The build requires `zip`. The npm package already includes the VSIX.

When installing `dist/cide.cide-transfer-bridge-0.1.0.vsix` on a managed `code-server` instance, inspect the running `code-server` process first (for example, `ps -ef | grep code-server`) to check whether it was started with custom `--extensions-dir` or `--user-data-dir` flags, and pass those same flags to `code-server --install-extension`. If the VSIX is installed into the default directory instead of the server's active `--extensions-dir`, `cide` falls back to xterm, `status` / `doctor` reports `transfer_bridge_inactive`, and transfers fail with `transfer_bridge_unavailable`.

## Verification

```bash
npm run verify:fast     # Offline static checks, skill/fixture checks, and unit tests
npm run test:browser    # Local Chrome + offline HTML fixture end-to-end tests
npm run audit:prod      # Production dependency audit
npm pack --dry-run      # Verify published package contents
```

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for protocol and verification details, and [README_zh.md](README_zh.md) for Chinese documentation.

## License

MIT
