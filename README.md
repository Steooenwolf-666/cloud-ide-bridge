# `cloud-ide-bridge` (`cide`)

English | [简体中文](README_zh.md)

Browser-bridged CLI and VS Code Transfer Bridge for automating remote `code-server` and cloud VS Code workspaces through an authorized Chrome profile.

## Features

- **Hybrid Execution Architecture**
  - **Bridge Webview Fast Path**: Uses the bundled `cide-transfer-bridge` VS Code extension (`dist/cide.cide-transfer-bridge-0.1.0.vsix`) for native process execution (`exec` / `startExec`), atomic `workspace.fs` file operations, and SHA-256-verified chunked uploads/downloads without stealing focus or touching the terminal.
  - **xterm Terminal Fallback**: Automatically falls back to xterm.js accessibility-tree & clipboard interaction with a deterministic receipt protocol (`__CIDE_START_*` / `__CIDE_END_*`) when the Bridge extension is not installed.
- **Pluggable Platform Adapters**: Decouples URL routing, origin verification, workbench frame detection, and login/SSO portal state classification into a 7-method adapter contract (`adapters/generic-codeserver.mjs` by default, plus `adapters/custom-sso-example.mjs` or any external `.mjs` adapter).
- **Bounded & Resilient**: Every CLI call enforces a wall-clock ceiling (3 s for read-only diagnostics, 110 s default, `--timeout-ms + 50 s` for `run`/`transfer`), maintains a per-task journal, and refuses ambiguous writes instead of blindly retrying.

## Quick Start

Install the CLI locally with Node.js 22.12 or newer and Google Chrome. Use the official npm registry for installation.

```bash
export CIDE_INSTALL="$HOME/.local/share/cide-quickstart"
npm install cloud-ide-bridge@0.1.1 --prefix "$CIDE_INSTALL" --registry https://registry.npmjs.org/
export PATH="$CIDE_INSTALL/node_modules/.bin:$PATH"
```

If registry installation is unavailable, download the [release tarball](https://github.com/Steooenwolf-666/cloud-ide-bridge/releases/download/v0.1.1/cloud-ide-bridge-0.1.1.tgz) and replace the `npm install` command above with the following. To build a tarball from source, run `npm pack` in the source checkout with `zip` installed.

```bash
npm install --prefix "$CIDE_INSTALL" /path/to/cloud-ide-bridge-0.1.1.tgz
```

In Windows PowerShell, install from the official npm registry and check `cide --version` and `cide --help`. Both commands should report version `0.1.1`.

```powershell
$cideInstall = Join-Path $env:LOCALAPPDATA 'cide-quickstart'
npm.cmd install cloud-ide-bridge@0.1.1 --prefix $cideInstall --registry https://registry.npmjs.org/
$cide = Join-Path $cideInstall 'node_modules\.bin\cide.cmd'
& $cide --version
& $cide --help
```

Install the bundled [Transfer Bridge VSIX](#transfer-bridge-vsix-installation) on the `code-server` host. Then replace the example URL and `/workspace` with your IDE URL and the absolute path of an existing workspace on the server.

```bash
CIDE_ROOT=/workspace
cide setup \
  --entry-url "https://ide.example.com/?folder=%2Fworkspace" \
  --profile "$HOME/.config/cide/profiles/cloud-ide-bridge-default"
cide login
```

If `cide login` reports `login_required`, sign in in the CIDE Chrome window. If VS Code asks you to trust the workspace, confirm only if you trust its contents. Run `cide login` again and check that `data.status` is `ready`.

```bash
printf '%s\n' "printf '%s\\n' 'cide-onboarding-ok'" 'mkdir -p incoming' > cide-command.sh
cide run --root "$CIDE_ROOT" --command-file ./cide-command.sh
```

The receipt should have `data.output` equal to `cide-onboarding-ok\n`, `data.exitCode` equal to `0`, and a `data.bridgeInstanceId`. To check file transfer, upload a new file and download it to a separate local directory.

```bash
printf '%s\n' 'cloud-ide-bridge onboarding transfer' > cide-sample.txt
mkdir -p downloaded
cide transfer upload --root "$CIDE_ROOT" --source ./cide-sample.txt --path incoming
cide transfer download --root "$CIDE_ROOT" --file incoming/cide-sample.txt --destination ./downloaded
cmp ./cide-sample.txt ./downloaded/cide-sample.txt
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

The npm install above puts the VSIX at `$CIDE_INSTALL/node_modules/cloud-ide-bridge/dist/cide.cide-transfer-bridge-0.1.0.vsix`. Copy it to the `code-server` host and run `code-server --install-extension /path/to/cide.cide-transfer-bridge-0.1.0.vsix` there. In a source checkout, `npm run build:bridge` builds it into `dist/`.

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
