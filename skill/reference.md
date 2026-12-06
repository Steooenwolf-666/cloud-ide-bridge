# cide reference

Read this when a call fails, or when you need to explain a refusal to the user.

## Envelope and exit codes

```json
{"ok": true, "data": { … }}
{"ok": false, "error": {"code": "…", "message": "…", "retryable": false, "outcome": "unknown", "operationId": "…", "details": { … }}}
```

| exit | meaning |
| ---: | --- |
| 0 | tool succeeded and the remote exit code was 0 |
| 1 | local input, directory or target binding problem |
| 2 | usage error |
| 3 | config, Chrome connection, login or workspace-trust problem |
| 4 | terminal, target or task unavailable, or the request was refused |
| 5 | **unknown** — the worker or the remote submission has no proved result, including a command abandoned at its wall-clock ceiling |
| 10 | tool succeeded, the remote command exited non-zero |
| 124 | the remote command timed out and returned a terminal result |
| 130 | the remote job was cancelled |

Exit 10 is not a tool failure. Exit 5 is never something to retry blindly.

### Wall clock

Every invocation answers within a ceiling, and the answer is always one of the two envelopes
above — silence is not a possible outcome:

| command | ceiling |
| --- | --- |
| `--version`, `--help`, `status`, `doctor`, `worker status` | 3 s |
| `run`, `transfer upload\|download\|check` | the `--timeout-ms` you asked for + 50 s, floor 110 s |
| everything else | 110 s |

The five diagnostics get the short ceiling so they stay usable while something is wedged.
`CIDE_WALL_CLOCK_MS` overrides the CLI ceiling. Hitting the ceiling returns
`wall_clock_exceeded` with exit 5, `error.outcome: "unknown"`, and `error.retryable: false`.
Check the original operation before retrying. Increasing the ceiling only changes how long
a future invocation can wait.

A command that carries its own wait keeps room to answer inside the ceiling, which is why the
ceiling for `run` and `transfer` is the timeout you asked for plus their interior slack: a `run`
that uses its whole `--timeout-ms` must report its own `timed_out` (exit 124), never be cut short
into a ceiling that says nothing about the command.

`status` is a read-only probe and never starts the daemon: on a cold machine it answers
`{"worker":{"status":"not_running"}}` and reports no tasks, because there are none to report.
Commands that do real work still start the daemon themselves.

## Error codes you are likely to meet

The exit code identifies the failure class. Use the receipt's submission evidence to decide
whether to retry. `error.outcome` appears on errors with an explicit recovery classification.
`—` marks a status that arrives inside a successful reply and has no exit of its own.

| code | exit | meaning | your move |
| --- | ---: | --- | --- |
| `usage` | 2 | the parser rejected the arguments before any work started | re-read the usage line the error prints |
| `invalid_action` | 1 | an action or direction this verb does not implement | fix the verb |
| `invalid_command` | 1 | `run` was given an empty command | pass a command |
| `invalid_content` | 1 | the content is not text the tool can write (or not valid base64, remotely) | send the content, not a description of it |
| `invalid_hash` | 1 | `--expected-hash` is not a 64-character lowercase SHA-256 | re-read the file and use its hash |
| `invalid_limit` | 1 | `--max-bytes` or `--max-entries` is outside its range | ask for a supported size |
| `invalid_offset` | 1 | `--offset` is outside its range | continue from the offset the previous call returned |
| `invalid_path` | 1 | the path is missing, or not the absolute form this verb needs | pass a path of the right shape |
| `invalid_root` | 1 | the root is not an absolute normalized cloud directory | pass the lane directory |
| `invalid_session` | 1 | `--session` is empty or longer than 64 characters | pass a short tag or omit it |
| `invalid_task` | 1 | `--task` contains characters a task id cannot hold | use the derived id |
| `invalid_timeout` | 1 | `--timeout-ms` is outside the supported range | stay inside the range the message prints |
| `content_too_large` | 1 | the content or the remote file is over the edit or transfer limit | split it, or use `transfer` |
| `file_exists` | 1 | `create` target already exists | read it and decide; do not delete blindly |
| `not_a_file` | 1 | a file was required and the path is something else | point at a file |
| `not_a_directory` | 1 | a directory was required and the path is something else | point at a directory |
| `path_not_found` | 1 | the local source or the cloud file does not exist | fix the path |
| `path_outside_root` | 1 | absolute boundary or symlink escapes the task root | report, do not rewrite |
| `protected_path` | 1 | the path is reserved by the tool | pick another path |
| `stale_file` | 1 | `--expected-hash` no longer matches the file | re-read, re-apply |
| `job_not_found` | 1 | no background job carries that `--operation-id` on this task | use the id `run --background` returned |
| `task_root_changed` | 1 | the task id is bound to a different root | use the derived id, or close the old task |
| `workspace_overlap` | 1 | another live task holds this root or a parent of it | report and ask, or pass a root that is not held |
| `unknown_operation` | 1 | this CLI asked for an operation the running worker does not implement | `cide worker restart`; a repeat means the installed copy is behind the source |
| `command_file_unreadable` | 1 | `--command-file` could not be read | fix the path; nothing was submitted |
| `content_file_unreadable` | 1 | `--content-file` could not be read | fix the path; nothing was submitted |
| `login_required` | 3 | the profile cannot reach a workbench; `details.reason` says why (`sso_expired` / `sso_page` / `portal_error` / `unknown`) | share `details.screenshot` when available, then wait for the user to sign in through the CIDE Chrome window before retrying the refused call |
| `browser_disconnected` | 3 | the dedicated Chrome is gone | diagnose with `cide login`; check any possibly submitted mutation before retrying |
| `invalid_config` | 3 | `~/.config/cide/config.json` is malformed | a human must fix it |
| `not_configured` | 3 | no config yet | run `setup` with the entry URL and a profile |
| `worker_unresponsive` | 3 | a daemon failure with no proved operation result | follow [Recovery](#recovery) |
| `worker_start_failed` | 3 | the daemon could not be started at all | read the message, then `cide doctor` |
| `worker_config_mismatch` | 3 | the worker uses another configuration or predates config checks | use a separate state directory for another configuration, or restart an old worker on its original configuration |
| `workspace_trust_required` | 3 | VS Code wants the workspace trusted | a human must trust it once |
| `terminal_unverified` | 4 | terminal input disappeared before Enter was dispatched | retry once with a fresh terminal |
| `terminal_missing` | 4 | the terminal or its identity vanished | check any possibly submitted mutation before retrying |
| `terminal_identity_mismatch` | 4 | the terminal that answered is not the one this task created | check the original operation if submission was possible |
| `background_job_unavailable` | 4 | this task has no transport that can run a background job right now | use `job status` when the original job has an ID; require proof it never started before resubmitting |
| `target_closed` | 4 | the tab was closed | next call creates a replacement and reports `replacement` |
| `target_mismatch` | 4 | an unowned tab answered | never continue; report |
| `target_close_failed` | 4 | Chrome refused to close the tab | the target is still open: report it, then retry the close |
| `workspace_mismatch` | 4 | the tab's `folder` no longer matches the task | report; the task needs a fresh target |
| `task_capacity` | 4 | `maxActiveTasks` reached (2 by default, 4 max) | show `details.tasks`, ask which to close |
| `task_not_idle` | 4 | a job is running or an operation is unknown | finish or cancel that work first |
| `task_busy` | 4 | the previous operation has not finished and the queue refused this request | wait for the previous operation to settle before retrying this request |
| `task_blocked` | 4 | the current request was refused because an earlier operation is unresolved | check the earlier operation using [Recovery](#recovery) |
| `source_changed` | 4 | the cloud file changed while it was being read | retry once the writer settles; nothing was written back |
| `transfer_bridge_unavailable` | 4 | Bridge missing and the fallback is unusable | report; the transfer did not land |
| `transfer_incomplete` | 4 | download truncated or timed out, or an upload never reached its commit step | retry the transfer; the final path was not committed |
| `chunk_offset_mismatch` | 4 | an upload chunk did not land at the staging offset it was sent for | retry the upload from the start; nothing reached the destination |
| `state_unknown` | 5 | the page state or operation result could not be proved | follow [Recovery](#recovery) and report available `details` |
| `submission_unknown` | 5 | the operation may have crossed the submission boundary and its receipt was lost | follow [Recovery](#recovery) |
| `job_state_unknown` | 5 | the job's terminal state is unproved | `job status` again; do not start a duplicate |
| `wall_clock_exceeded` | 5 | the CLI reached its wall-clock ceiling without a result | follow [Recovery](#recovery) |
| `worker_timeout` | 5 | the worker did not reply within the request budget | follow [Recovery](#recovery) |
| `worker_disconnected` | 5 | the socket closed before the reply arrived | follow [Recovery](#recovery) |
| `driver_error` | 5 | an unexpected driver error leaves the result unproved | follow [Recovery](#recovery) |
| `invalid_worker_reply` | 5 | the worker's reply could not be parsed | follow [Recovery](#recovery) |
| `file_verification_failed` | 5 | the intended bytes on disk could not be verified | follow [Recovery](#recovery) and report the hashes |
| `file_operation_failed` | 5 | the file transport answered without a result the tool could read | follow [Recovery](#recovery) |
| `transfer_operation_failed` | 5 | the transfer bridge kept no operation state the tool could read | follow [Recovery](#recovery) |
| `content_mismatch` | — | after a write, the disk matches neither the old nor the new hash (`file check` answers this in a successful reply) | stop that file, report hashes |

## Concurrency

- One task per cloud root. The task id is derived from the root (`s-` + 10 hex), so the same root
  always lands on the same tab, across processes and conversations.
- Same or nested roots are refused (`workspace_overlap`). Sibling directories are fine.
- One task runs its requests serially; different tasks run in parallel.
- `maxActiveTasks` is read when the worker starts (default 2, range 2–4). A config change needs a
  worker restart; `doctor` shows the configured value, `status` the running one.
- The tool never closes, cancels or evicts a task on its own — not on capacity, not on idle.
- `--root` may be omitted: the configured `defaultRoot` is used. An explicit root always wins, and
  the skill should pass one so the transcript is self-explanatory.

## Transport

Two paths, same contract:

- **Bridge** — a repo-controlled VS Code extension inside the cloud workbench. Commands get a real
  exit code and process identity, files are written atomically through `workspace.fs`, transfers
  use a file chooser with SHA-256 verification on both ends. No terminal, no focus stealing.
  Bridge receipts carry `bridgeInstanceId` / `processId`; `tty` and `pid` are `null`.
- **xterm fallback** — used only when Bridge is missing or cannot be opened. It types into a real
  terminal and reads the accessibility tree, so it needs a real TTY/PID and is slower. Never
  expect `tty`/`pid` from a Bridge task, and never treat an xterm task as Bridge.

The tool does not install or upgrade the Bridge for you. A missing Bridge degrades speed, not
capability. Do not touch the cloud's extension directory. When a human installs the VSIX
(`dist/cide.cide-transfer-bridge-0.1.0.vsix`) on a managed `code-server`, they must check the
running `code-server` process for custom `--extensions-dir` and `--user-data-dir` flags and pass
those same flags to `--install-extension` (surfaced in `transfer_bridge_unavailable` and
`status` / `doctor` `diagnostics` when `bridgeInstanceId` is `null`).

## Background jobs

`run --background` returns `running` plus an `operationId`; it does not mean the command
succeeded. The Bridge writes the full log to `.cide-jobs/<operationId>.log` under the task root
and records `starting` / `running` / `complete` / `error`.

- `job status` → `not_started`, `running`, `succeeded`, `command_failed`, `timed_out`,
  `cancelled`, `unknown`.
- `job logs` reads up to 1 MiB per call with `--offset`; `contentBase64` reassembles byte-exactly.
- `job cancel` kills the process group of that operation only.
- While a job runs, new commands and file writes on the same task are refused. Other tasks are
  unaffected.

## Recovery

The worker journals task identity, endpoint, target id, ownership token, terminal identity,
pending writes and job metadata. After a worker restart, the next call re-attaches when the tab
still matches its root and ownership token (`recovery: "attached"`), creates a replacement when
the tab is gone (`recovery: "replaced_closed_target"`, with `previousTargetId`), or reuses a tab
it created earlier (`recovery: "created"`).

Follow [Timeout recovery](SKILL.md#timeout-recovery) to check the original operation before
retrying. In a `task_blocked` error, `error.operationId` identifies the refused request. The
earlier operation is recorded under `blockedBy.unknownState` in `cide status` when available.
The worker can clear its pending record before a reply reaches the CLI. A task with no pending
record or block can still have executed the operation.

`file check` and `transfer check` clear a block when they return `verified_applied` or
`verified_not_applied`. `content_mismatch` requires further inspection. `job_not_found` leaves
a lost submission unresolved. For a background job, the evidence of non-submission is a
matching `not_started` receipt with `submitted: false`.

## Environment preconditions that look like bugs

- The cloud root must already exist. A missing directory shows up as
  `terminal_missing: command palette did not become ready`.
- Only two tasks by default. Any leftover task makes the next root fail with `task_capacity`.
- Expired SSO shows a dialog inside the page. The driver accepts native dialogs, clicks the
  portal's "go back to SSO" confirmation, follows it to the login surface and screenshots the QR;
  the refusal carries `details.reason` and `details.screenshot`. Only a human can scan.
- A loaded host (load average above ~12) can make the first terminal binding take 60 s.
- A stale `DevToolsActivePort` is not trusted: the endpoint is probed and, when dead, the file is
  removed and Chrome is relaunched by the next call.
- `cide --version` and `--help` are answered before the daemon starts, so they still work when the
  worker is wedged.

## Paths

- config: `~/.config/cide/config.json`
- state, socket, journals, screenshots: `~/.local/state/cide/`
- worker log: `~/.local/state/cide/worker.log` — a `{"event":"worker_started",…}` line on boot,
  then one JSON line per handled request (`ts`, `op`, `taskId`, `durationMs`, `ok`, and `code`
  when it failed). Request bodies, user paths and tokens are never written. Anything the worker
  prints to its own stderr can land in the same file. It is rotated to `worker.log.1` when it
  passes 1 MiB, at the next worker start, so tail both when the current one looks short.
- login screenshots: `~/.local/state/cide/login/` (pruned after 7 days)
- installed command: `~/.local/share/cide` (`cide doctor` prints `installPath` and
  `sourceRevision`)

## Updating

From the development tree, `npm run install:local` syncs the runtime copy, reinstalls
dependencies and relinks the `cide` command. To refresh the skill itself, copy `skill/` from that
tree over `~/.config/magpie/library/skills/cide/`.
