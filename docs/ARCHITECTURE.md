# CIDE Architecture

CIDE is a local JSON CLI backed by a long-lived worker. The worker routes isolated tasks over
Chrome CDP and uses the authorized cloud IDE code-server page already open in a dedicated Chrome
profile. The fast path is a repository-controlled VS Code extension with a sandboxed Webview;
xterm remains a compatibility path.

## Components

| Component | Responsibility |
| --- | --- |
| `bin/cide.mjs` | CLI parsing, worker lifecycle, JSON envelopes, exit codes, `doctor` |
| `src/client.mjs` | Unix-socket request and timeout handling |
| `src/worker.mjs` | Task capacity, root isolation, background-job routing, queues, blocking, cleanup |
| `src/task-journal.mjs` | Atomic persistence for task bindings, recovery intents and background jobs |
| `src/file-operations.mjs` | Legacy xterm file protocol, canonical path checks and response parsing |
| `src/transfer-operations.mjs` | Legacy xterm transfer protocol, staging, commit and inspection |
| `src/puppeteer-driver.mjs` | Chrome endpoints, targets, Bridge activation, command/job RPC, xterm fallback, the `login` probe and viewport capture |
| `src/receipt.mjs` | Encoded xterm command and terminal completion receipt |
| `extension/extension.js` | Cloud-side file, command and transfer operations through VS Code APIs |
| `scripts/build-transfer-bridge.mjs` | Deterministic VSIX build with size and SHA-256 output |
| `scripts/validation/` | Test-only verdict classification, ordered cleanup plans, CLI adapter and task cleanup |
| `scripts/install-local.mjs` | Syncs the runtime surface to a stable copy, `npm ci` + `npm link`, optionally installs the skill |
| `src/config.mjs` | Authorized profile and cloud-root validation, `defaultRoot`, `maxActiveTasks`, root-derived task ids |
| `src/browser-launch.mjs` | The one place a dedicated Chrome profile is launched (loopback-only, fixed flags) |
| `src/login.mjs` | Login screenshot directory, naming, write and 7-day pruning |
| `src/destructive.mjs` | Pure command classifier behind the receipt's `destructive` flag |
| `src/daemon-control.mjs` | Worker PID, lock, socket, log, start and stop |

The CLI and worker communicate over a private local Unix socket. One task ID represents one
Codex workstream. A task always owns one background Chrome target and, when required, one
extension-hosted Bridge panel or one xterm terminal.

## Bridge Deployment

The final architecture is hybrid. The repository-controlled CIDE Bridge is the fast path for
structured files, commands, background jobs and transfers. The original xterm protocol remains
the compatibility and recovery path. The Bridge is installed inside the existing authorized
cloud workspace through a reversible, hash-checked update. No Chrome extension is installed,
no extra port is opened, and CIDE does not change or restart code-server service configuration or
processes.

The Bridge adds `CIDE: Open Transfer Bridge`, activates on startup and creates the status bar item
`CIDE Bridge`. Installation and rollout leave unrelated extensions, pages and shared service
processes untouched. Authentication remains the existing browser/workspace SSO; credentials are
never copied or bypassed.

Opening the panel creates a Webview with a fixed Content Security Policy. The Webview exposes a
small in-page object with marker `cide-transfer-bridge-v1`. The driver locates that object
through CDP, checks its capabilities and sends JSON messages. Secret material is never copied
out of Chrome.

The driver first clicks the status bar item. If that item is unavailable, it uses the VS Code
command palette to run the same command. The panel is opened once per task and retained while
hidden.

## Task State

```mermaid
stateDiagram-v2
    [*] --> Queued
    Queued --> Preparing: task allocated
    Queued --> TaskBusy: deadline reached before the queue cleared
    TaskBusy --> [*]: caller told task_busy, handler never ran
    Preparing --> Ready: target verified
    Ready --> Running: Bridge request submitted
    Running --> Ready: known result
    Running --> SubmissionUnknown: result cannot be proved
    Ready --> RunningTerminal: terminal fallback bound
    RunningTerminal --> Ready: complete receipt
    RunningTerminal --> SubmissionUnknown: receipt cannot be proved
    Ready --> BackgroundRunning: run --background submitted
    BackgroundRunning --> BackgroundRunning: job status reports running
    BackgroundRunning --> Ready: terminal result observed
    BackgroundRunning --> Blocked: job status cannot be proved
    Blocked --> Ready: status or targeted cancellation proves terminal
    SubmissionUnknown --> Blocked: dependent requests rejected
    Blocked --> Ready: file/transfer check proves outcome
    Blocked --> Closed: explicit --cancel
    Ready --> Closed: ordinary close
```

`submission_unknown` records the operation ID and blocks new or already queued work for that
task. Ordinary close waits for the task queue and rechecks this state. Explicit cancellation
targets the verified CIDE-owned Chrome target.

A queued operation carries the absolute deadline it arrived with (`deadlineAt`), so time spent
waiting is time spent from the same budget the operation would have run with. When that deadline
is reached while the predecessor is still running, the waiter is answered `task_busy` — a queue
refusal, not a timeout — 250 ms early, so the answer names the queue instead of arriving as
another anonymous worker timeout. The refusal is state, not timing: the timeout path marks the
operation answered before it replies, and the queue link refuses to start anything whose caller
has already been answered or whose deadline is spent. A caller told `task_busy` therefore never
had its handler run, which is what makes a retry safe for `run` and for file mutations. A waiter
also re-reads the blocked state before its own deadline, so a predecessor's unknown result is
reported as `task_blocked` (clearable by a check) rather than as a retryable queue error.

Each task and background job is persisted under the worker state directory in `tasks.json`.
The journal records the task root, endpoint/profile, Chrome target ID, ownership token, Bridge
instance/operation/process identity, xterm fallback terminal identity, block/recovery intent and
background operation metadata. The journal is version 2 and reads version 1 files by supplying
an empty abandoned-operation history. It is replaced atomically through a same-directory
temporary file.

Before a command, file mutation, transfer or background start crosses its remote submission
boundary, the worker atomically records the operation ID, phase, task root and expected result
input. A process exit after Enter/commit or after the Bridge accepted the request therefore
leaves a recoverable intent. On restart the worker restores that intent as blocked and never
replays the operation automatically. A later read-only check must prove the actual outcome.

Successful task close removes its task and job records so a later worker start cannot resurrect
a target that was already closed. If `task close --cancel` deliberately abandons a still unknown
operation, the journal retains an `abandonedOperations` audit record with task, root, operation
ID, reason and unknown-state details.

On worker restart, the worker restores the journal before accepting requests. Task status and
later operations first try to attach the saved target. The driver accepts it only when both the
CIDE ownership token and canonical `folder` URL parameter match the saved task. A missing or
closed owned target is replaced in the same profile; other targets and tasks are left untouched.
The recovery result distinguishes `attached`, `created` and `replaced_closed_target`. A foreign
target is rejected with `target_mismatch` and is never closed.

Cleanup marks the task as closing before waiting on its ordinary queue and any admitted
`job status`, `job logs` or `job cancel` access. Those job calls bypass the ordinary task queue so
a running job does not make status inspection wait for unrelated queued work, but every new job
call checks `closing` and is rejected while close is in flight.

File mutations add an intent record to the block: action, requested path, intended new hash and
original hash. `file check` is the one read-only file operation admitted while blocked. It
releases the block only when the actual hash proves the mutation was applied or was not
applied. An unrelated hash leaves the task blocked. A successful check clears the pending
submission intent after persisting the proof, so a second restart cannot block the same resolved
operation again.

Transfers add direction-specific recovery intent. `transfer check` inventories final paths,
operation-owned staging or temporary files, expected hashes and, for xterm downloads, the
original source fingerprint. It releases the task only when every file is proved applied or
none is applied; a mixed or changed result remains blocked for investigation. For Bridge
uploads it also queries the operation state. A running operation remains blocked even when its
final path is still absent or transiently matches. Missing, unavailable or unexpected operation
states remain unresolved. Only explicit `complete`/`error` states can support an applied result;
a failed operation can prove "not applied" only when operation-owned staging and final paths are
also absent.

## Bridge Operations

Structured file operations use the Bridge as the primary path:

- the worker canonicalizes the task root and requested relative path before submission;
- each Bridge RPC verifies the Bridge instance ID and canonical workspace root before dispatch;
- the extension uses `vscode.workspace.fs` and Node filesystem APIs under exactly one workspace
  folder;
- list and read responses are bounded;
- create uses exclusive creation; update and delete require a full SHA-256;
- update uses same-directory temporary content plus no-overwrite replacement;
- mutations are read back and hashed before the extension returns success.

If the Bridge is absent or lacks the required capability, the worker binds the task terminal and
executes the original structured file protocol. That fallback is allowed only before the file
request is sent. A mutation request that was sent and then loses its response becomes
`submission_unknown`.

Commands use an asynchronous Bridge protocol. Each task has a separate Bridge instance identity;
each accepted execution has an operation ID and a real process ID. These are proof fields, not
substitutes for the xterm fallback's TTY/PID:

1. `exec.run` validates and spawns `bash -lc` with the task root as cwd.
2. The extension stores stdout, stderr, timeout and exit state under the operation ID, then
   waits in its non-throttled process for at most five seconds.
3. A completed command is returned in that first request; a running command returns `running`
   and the driver continues with bounded `exec.wait` requests.
4. Timeout sends `SIGTERM` to the detached process group, followed by `SIGKILL`.
5. The extension appends every stdout/stderr byte to `.cide-jobs/<operation-id>.log`.
6. A completed result returns `exitCode`, a combined output summary of at most 64 KiB,
   truncation, timeout and cancellation fields, plus the full log size and completion status.

This keeps commands beyond Puppeteer's individual CDP call limit observable. Bridge command
results have `tty:null` and `pid:null`, while returning `bridgeInstanceId`, `processId` and the
canonical root as their actual identity evidence. The implementation never fabricates a TTY or
shell PID. If the start or status channel is lost after submission, the task becomes
`submission_unknown`. A command timeout is a known business result with exit code `124`,
`timedOut:true` and the terminating signal.

A pre-dispatch Bridge workspace or instance mismatch has `details.submitted:false` and
`details.phase:"bridge_preflight"`; it is a known local refusal and does not block later work.
The same mismatch after terminal Enter or Bridge dispatch remains unknown and blocks the task.

Bridge versions with asynchronous start but without `exec.run` retain the
`exec.start`/`exec.wait` path. Older Bridge versions without asynchronous command support fall
back to the xterm receipt protocol. xterm receipts validate the operation ID, terminal identity,
working directory digest, completion marker and exit code.

### Background Jobs

`run --background` uses the same Bridge process execution path but returns immediately after the
Bridge acknowledges `exec.start`. The worker records the operation ID, task ID, canonical root,
Bridge target and relative log path in the task journal. Later `job status`, `job logs` and
`job.cancel` requests must repeat the task ID, root and operation ID; a task mismatch is rejected
before any Bridge call. After a worker restart, these requests load the saved job, reattach its
owned target and resume from the Bridge operation state. A job recorded as `starting` is treated
as potentially submitted and is checked before any retry or cleanup.

Job status uses these observable values:

- `not_started`: start was rejected before submission; no remote process exists.
- `running`: a start acknowledgement exists, but no terminal result is available.
- `succeeded`, `command_failed`, `timed_out`, `cancelled`: terminal results with an exit code.
- `unknown`: the start may have crossed the submission boundary, the Bridge lost the operation,
  the status channel failed, or the complete log could not be retained.

A running job blocks new commands and file/transfer work on its task; state, log and cancel
requests remain available without waiting on the ordinary task queue. Other tasks retain
separate Chrome targets, Bridge panels, instance identities, processes and queues. An unknown job
blocks only its task. A later status read that proves a terminal state, or a cancellation that
returns one, releases the task and clears the persisted pending intent. `task close --cancel`
first resolves or cancels every submitted nonterminal job owned by that task. If cancellation
does not reach a terminal state, the target stays open for another check.

`job logs` reads the operation's ordinary file in chunks of at most 1 MiB. The response includes
the requested offset, next offset, current total size and Base64 bytes, so callers can reconstruct
the exact log without relying on the truncated summary. The extension writes
`.cide-jobs/<operation-id>.json` atomically alongside the full log as the execution moves through
`starting`, `running`, `complete` or `error`. A replacement Bridge panel reads that record and log
instead of treating the job as missing. Disposing the panel does not kill its processes. A
foreground command discards its own Bridge execution record and log after the known result;
background records remain queryable while the task is active so later CLI calls can reattach.
Closing the task removes its worker registration and verified owned target; log and result files
are ordinary task-root artifacts and are retained for explicit cleanup or inspection.

Cancellation is scoped twice: the worker checks that the operation belongs to the requested task,
and the task's Bridge panel signals only the process group stored under that operation ID. It does
not select a tab or terminal by visibility, title or command text. The job registry is restored
from disk when the worker restarts. Cleanup waits for the task queue, resolves or cancels its
registered jobs, and asks the driver to close only the target whose ownership token and root match
the task. If ownership or terminal occupancy cannot be proved, the target remains open.

## File Transfers

Uploads use the existing authorized page and CDP file chooser:

- the worker validates source types and sizes, then hashes every local source;
- only the short file-chooser interaction is serialized per Chrome endpoint;
- Puppeteer accepts the planned local paths in the Webview input;
- the Webview checks name, size and SHA-256, then sends Base64 chunks of at most 1 MiB;
- the extension writes operation-specific staging files through `workspace.fs`;
- after all files verify, the extension uses no-overwrite rename for every final path and reads
  every final file back;
- the driver and worker require the success receipt to match the planned count, paths, sizes,
  hashes and byte total exactly; a partial or crossed receipt is `submission_unknown`;
- failures before commit clean only operation-owned staging; ambiguous rollback blocks the task.

Downloads first read final metadata, including size and SHA-256, through the Bridge. The driver
requests at most 1 MiB per message, writes to an operation-specific local temporary file,
verifies the complete hash and only then hard-links to the final destination. Existing
destinations are never overwritten. Invalid, truncated or timed-out chunks return
`transfer_incomplete`, and the local final path is never committed.

After Chrome accepts the planned paths in the upload file chooser, a lost Bridge status or
receipt produces `submission_unknown`. The worker never falls back to and replays the upload
through xterm. The submission boundary starts before `chooser.accept()` is invoked, so a lost
accept response is also treated conservatively as unknown. Failed abort cleanup is reported
instead of being silently discarded.

The first release accepts at most 20 files per request and 8 MiB per file. Local directories,
cloud staging names, local temporary names and Bridge operation state are scoped by task and
operation ID.

If the Bridge is unavailable, the worker uses the original 32 KiB xterm/base64 protocol. The
same staging, hash-before-commit and no-overwrite rules apply.

## Concurrency

Requests are serial per task and parallel across tasks. Different tasks use different Chrome
targets, Bridge panels, Bridge instance identities, processes and operation IDs. A task's Bridge
state is therefore not shared with another task even when both use the same Chrome endpoint.
There is no cross-task command serialization after first-time target/Bridge setup.

Initial Chrome and command-palette setup is serialized per endpoint. File chooser activation is
also serialized per endpoint because it is a browser-wide modal interaction. Payload chunks,
file hashing, command execution and verification run per task without a global command lock.

Each configured Chrome profile is resolved and connected independently. Status reports each
endpoint separately, so one missing profile does not hide the others.

A task's queue is serial, not unconditional. Waiting on it is bounded by the deadline the
request arrived with, and a request that runs out of that budget is refused with `task_busy`
rather than silently executed later; the link keeps running whatever the caller is told, so one
hung operation cannot make every later operation on the task burn its own deadline.

Every CLI invocation is also bounded by a wall-clock ceiling, because the interior budgets — a
probe, a worker spawn, the request itself, a CDP handshake — never summed to anything. The
ceiling is derived from the same budget the interior gets: the requested `--timeout-ms` plus
interior slack plus a margin, floored at 110 s for verbs that carry no wait, and 3 s for the
read-only diagnostics (`--version`, `--help`, `status`, `doctor`, `worker status`). A command that
exhausts its ceiling returns `wall_clock_exceeded` (exit 5) with `error.outcome: "unknown"` and
`retryable: false`. The CLI uses the same recovery classification for lost worker replies.
Check the original operation before retrying a mutation. `task_busy` reports
`error.outcome: "not_submitted"` for the refused request. A confirmed remote timeout returns
`data.status: "timed_out"` with exit 124. The read-only diagnostics neither start nor wait on the
daemon beyond their probe. On a cold machine, `status` reports `worker.status: "not_running"` and
no task list.

`status` likewise caps the CDP connect phase. Puppeteer's `protocolTimeout` bounds CDP commands
after the handshake, not the WebSocket upgrade itself, so an endpoint that answers
`/json/version` and then stalls the upgrade would hang the probe indefinitely. A refused socket is
reported as `browser_disconnected`; a probe or handshake that ran out of time is
`state_unknown` with `{endpoint, waitedMs}`, because nothing was proved about the page. A connect
that resolves after its cap is disconnected rather than cached, so it cannot leak a browser.

## Local State

`login/<timestamp>.png` holds the last viewport captures the `login` verb (or a `login_required`
refusal) produced; only files matching the feature's own timestamp pattern are pruned after
seven days.

Default paths:

- config: `~/.config/cide/config.json`
- state: `~/.local/state/cide`
- worker PID: `~/.local/state/cide/worker.pid`
- socket: `~/.local/state/cide/worker.sock`
- log: `~/.local/state/cide/worker.log`
- task journal: `~/.local/state/cide/tasks.json`

`worker.log` holds one JSON line per handled request — `ts`, `op`, `taskId`, `durationMs`, `ok`
and the error `code` when it failed — after a `worker_started` line written at boot. Request
bodies, user paths and tokens are never written, so the file can be read and pasted. Stray output
the worker prints to its own stderr lands in the same file, because the spawned worker inherits it
as stdout and stderr. That inheritance is also why rotation happens in `daemon-control` at boot,
before the child exists: renaming the file from inside the worker would move the live fd and the
worker would keep writing into `worker.log.1`. A worker that outlives 1 MiB keeps appending until
the next restart rotates the file.

`doctor` reports local paths, worker readiness, and structured endpoint and task state. It does
not start the worker. `doctor --logs` explicitly adds a capped, basic-redacted worker-log tail.

## Validation Reply Contract

Validation consumes the public CLI envelope, not driver internals:
`{ok:true,data:{...}}` or `{ok:false,error:{code,message,details}}`. A control-plane CLI
call is successful only when `adapterFailure == null`, `exitCode === 0` and `reply.ok === true`.
A parsed success reply after a timeout is not success. Workload commands retain their business
exit semantics, such as `10` for a remote command failure or `124` for a remote timeout.

| CLI operation | Identity and status used by validation | Transport evidence | Terminal or cleanup rule |
| --- | --- | --- | --- |
| `run` | `operationId`, `taskId`, `root`, `status`, `exitCode`, output | `targetId`; Bridge `bridgeInstanceId` and `processId`, or xterm `tty` and `pid` | `succeeded`, `command_failed`, `timed_out` and `cancelled` are terminal; `unknown` blocks ordinary cleanup |
| `run --background` (`job_start` in reports) | `operationId`, `taskId`, `root`, `status:"running"`, `exitCode:null` | `targetId`, `bridgeInstanceId`, `processId`; TTY/PID are null | Submission is not completion; later `job.status` supplies the job outcome |
| `job.status` | `operationId`, `taskId`, `root`, job `status`, `exitCode` | `targetId`, `bridgeInstanceId`, `processId` | `running` is non-terminal; terminal and unknown job states drive cleanup |
| `job.logs` | `offset`, `nextOffset`, `totalBytes`, `contentBase64`; no task, operation, status or Bridge identity | None in the reply | A successful log read is valid transport evidence only by reusing its `job_start` Bridge receipt; it does not by itself prove the job finished |
| `job.cancel` | `operationId`, `taskId`, `root`, resulting `status`, `exitCode` | `targetId`, `bridgeInstanceId`, `processId` | The returned job state is terminal only when it is an explicit terminal job state |
| `file.*` | Top-level `operationId`, `taskId`, `root`; action-specific path, hash, content or `file.check` status | None; file receipts do not carry target or Bridge identity | A post-dispatch task `status` snapshot must show a Bridge instance and no TTY/PID before validation infers Bridge transport |
| `transfer.*` | Top-level `operationId`, `taskId`, `root`; status, direction, files and byte total | Bridge upload/download include `targetId` and `bridgeInstanceId`; xterm fallback and `transfer.check` do not | A post-check task `status` snapshot is required when a check's transport is asserted |
| `task.close` | `taskId`, optional `targetId`, close `status` | None | Success requires the control-plane predicate plus `closed`, `already_closed` or `not_found` |
| `status` | Per-task `taskId`, `root`, `status`, `blockedBy` and recovery fields | Per-task `targetId`, `bridgeInstanceId`, `tty`, `pid` and `cwd` | This is the authoritative task snapshot for transport inference |

The operation `operationId`, task identity, status, exit code, output and the transport fields in
the table are production-provided. Validation adds only operation evidence, verdicts, cleanup
plans and cleanup execution results; it does not invent a production operation ID. The benchmark
does synthesize a terminal `job_log` validation status and copies the transport from the same
task's `job_start` receipt because the production `job.logs` reply has no status or transport
fields. That record proves the log read and its transport, not completion of the background job.

When transport is inferred from a task snapshot, the snapshot must be taken after the operation
being asserted. A task object captured before dispatch cannot prove that the later operation used
Bridge or xterm. File and transfer validation therefore re-read `status` after the operation;
cleanup inspections re-read it after `file.check` or `transfer.check`. A snapshot with a TTY/PID
does not prove Bridge, and an unavailable or timed-out snapshot leaves transport unknown.

## Tests

- `test/receipt.test.mjs`: xterm control protocol, wrapped markers and viewport recovery.
- `test/worker.test.mjs`: queueing, closing access races, blocking, capacity, Bridge fallback,
  cleanup and worker-restart task/job recovery. It also covers the queue deadline: a predecessor
  that settles inside the reporting margin never lets the refused operation start, an operation
  whose budget is already spent is refused instead of started, and `deadlineAt: null` runs when
  its turn comes. The request log has its own test, including that no command body, user path or
  token reaches it.
- `test/daemon-control.test.mjs`: boot-time `worker.log` rotation, and that a log under the cap is
  left where it is.
- `test/task-journal.test.mjs`: journal v1 upgrade and abandoned-operation retention.
- `test/file-operations.test.mjs`: legacy structured payload parsing and shared Python safety
  prelude.
- `test/transfer.test.mjs`: multi-file binary round trips, concurrent isolation, recovery and
  truncation.
- `test/browser.test.mjs`: real background Chrome fixture, overlapping task targets, failed
  terminal setup cleanup, xterm compatibility, asynchronous Bridge command status and
  lost-result classification.
- `test/extension.test.mjs`: complete Bridge log retention, chunk reads, process-group
  cancellation, durable execution records and replacement-panel recovery.
- `test/config.test.mjs`: authorization, routing and partial endpoint diagnosis, including a
  probe that never answers and an endpoint that answers `/json/version` and then stalls the CDP
  upgrade — both `state_unknown` inside the probe budget — against a closed port, which stays
  `browser_disconnected`.
- `test/cli.test.mjs`: JSON envelopes and CLI behavior, including the wall-clock ceiling, a cold
  `status` that starts nothing, and the exit codes for `task_busy` and `wall_clock_exceeded`.
- `test/validation-policy.test.mjs`, `test/validation-cleanup.test.mjs`,
  `test/validation-cli-adapter.test.mjs`, `test/validation-observe.test.mjs`: table-driven
  verdicts, ordered cleanup execution, control-plane success checks and CLI timeout/reply
  fixtures without Chrome.
- `test/live-smoke.test.mjs`: cold/hot validation, A/B binary transfer, transport declarations,
  independent lane settlement and unknown-only cleanup.
- `test/frozen-benchmark.test.mjs`: sample summaries, cleanup success coupling and the
  successful-envelope/unknown-status cancel regression.
- `test/recovery-smoke.test.mjs`: shared cleanup execution constrained to targets owned by the
  run, including leave-open and failed-step behavior.

Live smoke, frozen benchmark and recovery smoke keep their workloads. They share
`scripts/validation/` for operation-scoped verdicts and task-scoped cleanup. Unknown evidence
outranks success; only a proved pre-submit refusal permits ordinary close. Cleanup plans contain
ordered `close`, `wait`, `inspect`, `cancel` or `leave_open` steps and the executor cannot replace
a failed action. Reports retain operation evidence/verdicts, declared and observed transport, and
cleanup plans/execution. Repeated observations for one operation ID collapse to the latest
verdict before cleanup, so a later terminal poll settles an earlier `running` observation.
Smoke and benchmark artifact cleanup is gated by the same state; unknown or non-terminal work is
reported as `deferred` instead of issuing an ordinary read, delete or workload run. Smoke also
skips artifact cleanup when the task has no recorded operation of that kind, so an authentication
or preflight failure does not trigger a speculative remote call. Artifact cleanup calls that do
run (`read`, `delete` or benchmark `run`) are recorded as operation verdicts. Only a cleanup
`read` returning `path_not_found` receives the narrow absence proof
`cleanup_read_path_not_found`; the same error in a workload operation remains unknown. Cleanup
unknown, timeout or `leave_open` prevents an ordinary close and makes the validation result
unsuccessful. Reports retain the complete task cleanup plan and execution, including each action
receipt.

All validation scenarios declare their transport expectation explicitly. Structured file,
transfer and background-job paths require `bridge`; live and benchmark command and cleanup paths
use `either`, while recovery requires `xterm` for its replacement terminal run. `either` accepts
only an observed `bridge` or `xterm` path. File and transfer cleanup also rejects a successful
receipt whose declared transport was not observed.

File operation receipts do not carry Bridge identity. Live and benchmark validation therefore
resolve an unknown file transport only from a task `status` snapshot that reports a Bridge
instance and no TTY/PID. A TTY proves an xterm terminal exists, so the file transport remains
ambiguous and the scenario fails. The benchmark takes this snapshot after the measured interval.
Recovery creates its initial tasks without terminals and performs marker cleanup before binding
the replacement terminal, so the same rule proves each recovery file operation.
Cleanup inspections declare `expectedTransport:"either"` and require the same proof: a
successful `file.check` or `transfer.check` is not resolved until a post-check task status
reports a Bridge instance with no TTY/PID. A TTY leaves the inspection unresolved and the task
open. Task-status inference is limited to evidence that could have dispatched; spawn failures
proved never to start, workspace-mismatch preflight refusals and `not_submitted` results never
receive an inferred Bridge transport.

Recovery smoke executes its close and cancel actions against the in-process worker instead of the
CLI. Its operation evidence therefore records `proofSource:"in-process"` and does not synthesize
a CLI exit code; CLI evidence retains the existing exit-code checks. A close or cancel action is
successful only when its receipt is explicitly `ok:true` and reports `closed`, `already_closed` or
`not_found`. Workload operations are recorded before their assertions, including a replaced
terminal run, the pre-loss disk probe, marker deletion, background `job.status` and background
`job.log`, so an unknown receipt reaches cleanup instead of disappearing. Job status retains
`running` as non-terminal; log retrieval records an explicit successful terminal status without
replacing the background job's latest cleanup state.
The report keeps the complete task plans and execution results; replacement targets created during
recovery are also treated as owned by the run.

`npm run build:bridge` produces the VSIX and reports its byte size and SHA-256.
`npm run verify` runs the source checks, the local test suites, and an npm pack dry run.
`npm run verify:live` runs an explicit two-task smoke test against cloud IDE and cleans
its own tasks. `npm run verify:recovery` closes one task target, injects one lost write receipt,
restarts the worker, proves the disk result without replay and verifies that the other task and
its background job continue.
