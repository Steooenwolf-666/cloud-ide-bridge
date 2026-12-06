# Cloud IDE Bridge

CIDE bridges a local CLI/worker to an already-authenticated cloud VS Code or code-server workspace over Chrome CDP.

## Language

**Cloud Root**:
The canonical absolute directory on the remote host owned by a single CIDE task.
_Avoid_: workspace path, lane, project folder

**Workbench Frame**:
The browser frame hosting the VS Code `.monaco-workbench`, which may sit inside a portal page on a different origin.
_Avoid_: IDE tab, main frame, portal frame

**Allowed Origin**:
An explicit origin or constrained subdomain wildcard pattern permitted to host a Workbench Frame.
_Avoid_: trusted host, CORS origin, frame whitelist

**Workspace Trust**:
VS Code's user-granted trust state for a Cloud Root, which gates extension activation and unrestricted execution.
_Avoid_: folder permission, safe mode

**Transfer Bridge**:
The repository-controlled VS Code extension and sandboxed Webview (`cide-transfer-bridge-v1`) providing the structured fast path for files, commands, background jobs, and transfers.
_Avoid_: bridge plugin, VSIX helper

**`terminal_unverified`**:
A retryable terminal outcome indicating no command start marker was ever observed in the terminal, so submission was not established and the task is not blocked.
_Avoid_: submission timeout, unknown submit

**`submission_unknown`**:
A non-retryable task-blocking state indicating an operation crossed its remote submission boundary without a proved outcome, forbidding automatic replay until checked or cancelled.
_Avoid_: unverified error, generic timeout
