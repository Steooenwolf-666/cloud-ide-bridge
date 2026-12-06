---
name: cide
description: Operate a remote cloud VS Code / code-server workspace from this machine — run commands, read and write files, transfer files, and manage long-running jobs on a remote cloud workspace. Use when the user names cide, when the project's AGENTS.md declares a cloud-root, or when the work clearly targets the cloud IDE (a /workspace/... path, a lane, an online file, "run it in the cloud"). Requires an authorized browser session.
allowed-tools: Bash(cide:*)
---

# cide

`cide` is a local command that performs work inside a remote cloud VS Code workspace through an
authorized Chrome profile. It returns JSON. When it reports `login_required`, ask the user to
sign in through that Chrome profile.

Every invocation answers inside a ceiling — 3 s for `--version`/`status`/`doctor`, 110 s for the
rest, and your own `--timeout-ms` plus 50 s for `run`/`transfer` — so silence is never something
to wait out. Your first call on any fresh machine may start the
daemon; that is normal and still inside the ceiling. When one does fail, the ladder under
[Timeout recovery](#timeout-recovery) explains how to check the original operation.

## When to use it

Use it when any of these is true:

- the user names `cide`;
- the project's `AGENTS.md` contains a line starting with `cloud-root:`;
- the request clearly targets the cloud: a `/workspace/...` path, a lane, an online file, or
  "run the tests on the cloud box".

If none of those is true but the work seems to need the cloud, ask once ("需要我用云端工具吗？"),
remember the answer for the conversation, and do not ask again.

## Directory rules

Pick the root in this order, and use it for every call in the conversation:

1. an explicit path the user gave you;
2. the `cloud-root:` line in the project's `AGENTS.md`;
3. `defaultRoot` from `cide doctor` (usually `/workspace`). If you pass no
   `--root` at all, the CLI uses this value — but pass it explicitly so the transcript shows it.

Switching root mid-conversation requires asking first. Never invent a neighbouring directory to
escape an error.

Pick one session tag when you first touch the cloud (`s-<8 random hex>`) and pass `--session` on
every call, so a later conversation can tell its own work from someone else's.

## Templates

Write the command body to a file with your file tool, then pass the file. Never build a command
by quoting text into a shell — that is what `--command-file` exists for.

```sh
cide doctor
cide status
cide login
cide run        --root "$ROOT" --session "$SESSION" --command-file /tmp/cide-cmd --timeout-ms 120000
cide run        --root "$ROOT" --session "$SESSION" --command-file /tmp/cide-cmd --background
cide job        status --root "$ROOT" --operation-id "$OP"
cide job        logs   --root "$ROOT" --operation-id "$OP" --offset 0 --max-bytes 1048576
cide job        cancel --root "$ROOT" --operation-id "$OP"
cide file       list   --root "$ROOT" --path src
cide file       read   --root "$ROOT" --path src/app.py
cide file       update --root "$ROOT" --path src/app.py --expected-hash "$SHA" --content-file ./app.py
cide file       create --root "$ROOT" --path tests/new.py --content-file ./new.py
cide file       delete --root "$ROOT" --path tests/new.py --expected-hash "$SHA"
cide transfer   upload --root "$ROOT" --source ./app.py --path incoming
cide transfer   download --root "$ROOT" --file incoming/app.py --destination ./downloaded
cide task       close  --root "$ROOT"
```

Rules that make these work:

- Always resolve `ROOT` to an absolute cloud path. `--task` is optional and you should omit it:
  the task id is derived from the root, so you land on the same tab as every previous call.
- Read before you write. `file read` returns the full-file hash in `data.hash`; pass that exact
  string as `--expected-hash`. Never overwrite without it.
- Long work goes `--background`; the submission only means "started". Poll `job status` until a
  terminal state, then read `job logs` for the tail. `job` needs the same root and the
  `operationId` from the submission.
- `transfer upload --path` must be a directory that already exists under the root; create it with
  a `run` first. Upload refuses to overwrite an existing file.
- `task close` frees the tab. Do not close it just because a command finished — the user's next
  request is faster on a warm tab. Close only when the user says the directory is done, or when
  you are resolving a `task_capacity` refusal together with them.
- Every call returns `{"ok":true,"data":…}` or `{"ok":false,"error":{code,message,…}}`. Read
  `data.status` and `data.exitCode` alongside the CLI exit status. `command_failed` uses exit 10.
  `timed_out` uses exit 124 and reports a confirmed remote timeout.

## Error playbook

| Code | What you do |
| --- | --- |
| `login_required` | Send `error.details.screenshot` (business verbs) or `data.screenshot` (`login`) if available. Ask the user to sign in through the CIDE Chrome window. Wait for confirmation before retrying the refused call. |
| `submission_unknown`, `job_state_unknown`, `task_blocked` | Check the original operation using [Timeout recovery](#timeout-recovery). For `task_blocked`, the current request was refused and the earlier operation still needs a check. |
| `content_mismatch` | Someone else changed the file. Stop that one file, show old/new/actual hashes, and continue with the rest. Never overwrite. |
| `stale_file` | Re-read the file, re-apply your change against the new hash. |
| `task_capacity` | List `error.details.tasks` (root, last activity, whether a job is running) and ask which to close. Never close anything yourself. |
| `workspace_overlap` | Another task already holds that root or a parent. Report it and ask; do not pick a different directory. |
| `state_unknown` | The page state or operation result could not be proved. Follow [Timeout recovery](#timeout-recovery) and report the available `error.details`. |
| `terminal_unverified` | The bound input disappeared before Enter was dispatched. Retry once with a fresh terminal. A missing receipt after Enter is `submission_unknown`. |
| `wall_clock_exceeded`, `worker_timeout`, `worker_disconnected`, `worker_unresponsive`, `invalid_worker_reply` | The original outcome is unknown. Start with `cide status` and follow [Timeout recovery](#timeout-recovery). |
| `task_busy` | The queue refused this request before submission. Wait for the previous operation to settle before retrying this request. |
| `browser_disconnected` | Use `cide login` to check the connection. For a mutation without proof of refusal, follow [Timeout recovery](#timeout-recovery). |
| `terminal_missing` | Check the terminal state. For a mutation without proof of refusal, follow [Timeout recovery](#timeout-recovery). |
| `transfer_bridge_unavailable` | Report the message (it includes the extension/user-data directory hint for the human; see `reference.md`); the transfer did not land. |
| `path_outside_root` | The path escapes the task root. Report it; do not rewrite the path. |
| `invalid_config` | Report the message verbatim; a human must fix `~/.config/cide/config.json`. |

If `data.destructive` is `true`, say what you are about to do before you run it, then run it.
It is a label, not a block.

## Two confirmations you owe the user

- **Before opening a third cloud task**: run `cide status`, show how many tabs are live, and ask.
  The default limit is 2; going past it is the user's call, once per conversation.
- **Before the first write in a directory another conversation was just using**: `status` reports
  `lastSessionId` and `lastActivityAt` per task. If the last activity is minutes old and the
  session tag is not yours, say so and ask before writing. Reads need no confirmation.

## Login, precisely

`cide login` answers in one call:

- `{"status":"ready","profileId","targetId"}` — the workbench is up; proceed.
- `{"status":"login_required","screenshot":"…png","reason":…}` — send that image to the user, then
  stop. `screenshot` is `null` only when the capture itself failed; then point them at the Chrome
  window. `reason` explains what the tool found and changes nothing about what you do:
  - `sso_expired` — the portal said the session is gone; the tool clicked through to the login page.
  - `sso_page` — the profile is already sitting on the login page.
  - `portal_error` — the portal served an error page.
  - `unknown` — the tool could not name the state; the screenshot is the evidence.

The verb returns immediately. The screenshot covers the full viewport, including embedded
sign-in forms or QR codes. A business verb that returns `login_required` refused the request
before submission. If available, its screenshot is in `error.details.screenshot`.

## Timeout recovery

`--version`, `status`, `doctor` and `worker status` have a **3 s** default ceiling. For `run`
and `transfer`, the ceiling is `--timeout-ms` plus 50 s, with a minimum of 110 s.
The CLI returns `wall_clock_exceeded` when it reaches its ceiling.

Use the receipt to decide how to recover:

- **Not submitted.** `error.outcome: "not_submitted"`, or an explicit refusal such as `task_busy`,
  proves this request did not run. Retry after the refusal's cause clears. If the earlier
  operation was the same mutation, check its result and use that result if the change landed.
- **Known result.** `data.status: "timed_out"` with exit 124 confirms the remote command timed out.
  Report its result. Check for partial effects before deciding whether to run it again.
- **Unknown result.** `error.outcome: "unknown"`, `data.status: "unknown"`, or a lost response
  after possible submission leaves the original operation unresolved. Check it before retrying.

For an unknown result, run `cide status` with the same config and state directory. Match the
original root, task, and operation ID.
Use the receipt's operation ID if it identifies the original operation. For `task_blocked`, use
the matching task's `blockedBy.unknownState.operationId` for the earlier operation. A healthy
worker or an empty task list proves nothing about whether the original operation ran.

Use `file check` for an uncertain file change, `transfer check` for a transfer, or `job status`
for a background job, with the original operation ID. `verified_not_applied` proves the intended
file or transfer change did not land. `not_started` with `submitted: false` proves the job was
not submitted. If the effect is confirmed, report it. If the ID is missing, a foreground command
has no result you can verify, or the outcome remains unknown, stop and report the evidence.
Do not replay a mutation.

Use `cide doctor` if the worker is unavailable. `cide worker restart` repairs the daemon.
After repair, check the original operation again before any retry.

Four things you must never do to diagnose this, because each costs minutes and none of them
returns a code you can act on: `ps aux | grep cide`, `pgrep`, `ls`/`cat` under
`~/.local/state/cide/`, and repeating `cide status` in a loop. They measure the machine, not the
tool, and a slow machine still runs `cide doctor` in under a second. The one file worth reading is
`~/.local/state/cide/worker.log` — one JSON line per request, newest last — and you read it once,
via `cide doctor --logs`, not by tailing it repeatedly.

If `cide --version` itself times out, the machine is out of headroom rather than the cloud being
wrong: that command reads one file and touches no daemon. Report that, and let the human decide.

## What not to do

- Do not use `--command` with a quoted string; use `--command-file`.
- Do not `kill -9` a worker, a Chrome process, or a pid you read from a file; `cide worker restart`
  is the supported move and it leaves the journal consistent.
- Do not `task close --cancel` unless the user explicitly asks to abandon an unknown operation.
- Do not install or update the cloud's Bridge extension, and do not touch any cloud directory
  outside the task root.
- Do not treat the root as a security boundary you can widen; it is a work agreement.

Long form — every error code, exit codes, concurrency rules, transport behaviour, and the
environment preconditions that look like bugs — is in `reference.md`. Read it when something
fails, not before.
