#!/usr/bin/env node

import { writeSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { ensureProfileBrowser } from '../src/browser-launch.mjs';
import { bridgeDiagnostics } from '../src/bridge-diagnostics.mjs';
import { requestWorker } from '../src/client.mjs';
import {
  DEFAULT_CLOUD_ROOT,
  DEFAULT_MAX_ACTIVE_TASKS,
  defaultPaths,
  readConfig,
  writeConfig,
} from '../src/config.mjs';
import { assertWorkerConfig, daemonPaths, ensureWorker, stopWorker } from '../src/daemon-control.mjs';
import { MAX_TIMEOUT_MS, MIN_TIMEOUT_MS } from '../src/limits.mjs';

// The only place a tool error code becomes an exit code, and it has to stay the only place: an
// unmapped code falls through to exit 1, which tells the caller its arguments were wrong. A
// retryable queue refusal reported as a bad argument is exactly how that fall-through lies, so
// `check:skill` fails when src/worker.mjs declares a code this table does not classify.
//
// Grouped by the class each row belongs to. The classes are the contract, not the numbers:
//   1 — local input, path, or target binding the caller can fix by changing arguments
//   2 — argument usage the parser rejects before any work starts
//   3 — config, Chrome connection, login, or Workspace Trust problem (tool-side setup)
//   4 — terminal, target, or task unavailable, or the request was refused
//   5 — worker or a remote submission whose outcome is unknown
// 10/124/130 are real remote business exits (see exitCodeFor) and are never assigned here.
const exitCodes = {
  usage: 2,

  // The caller changes an argument, a path, or the task it binds to, and the same call works.
  invalid_action: 1,
  invalid_command: 1,
  invalid_content: 1,
  invalid_hash: 1,
  invalid_limit: 1,
  invalid_offset: 1,
  invalid_path: 1,
  invalid_root: 1,
  invalid_session: 1,
  invalid_task: 1,
  invalid_timeout: 1,
  content_too_large: 1,
  file_exists: 1,
  not_a_directory: 1,
  not_a_file: 1,
  path_not_found: 1,
  path_outside_root: 1,
  protected_path: 1,
  stale_file: 1,
  command_file_unreadable: 1,
  content_file_unreadable: 1,
  // The task id names another root, or the root already answers to another live task: a binding
  // the caller can see and correct, not a broken target.
  job_not_found: 1,
  task_root_changed: 1,
  workspace_overlap: 1,
  // The request named an operation the running worker does not implement — a CLI/worker version
  // skew, refused before the request does anything.
  unknown_operation: 1,

  // Tool-side setup and legacy daemon errors.
  worker_start_failed: 3,
  worker_config_mismatch: 3,
  browser_disconnected: 3,
  invalid_config: 3,
  login_required: 3,
  not_configured: 3,
  worker_unresponsive: 3,
  workspace_trust_required: 3,

  terminal_missing: 4,
  terminal_unverified: 4,
  terminal_identity_mismatch: 4,
  background_job_unavailable: 4,
  // A sibling of task_not_idle: the task cannot take this work right now, and nothing was
  // submitted for it, so it is not a local input error and not an unknown outcome.
  task_busy: 4,
  task_not_idle: 4,
  task_capacity: 4,
  // Blocked by an earlier lost receipt: that operation carries its own unknown code, this one
  // was refused before it started.
  task_blocked: 4,
  workspace_mismatch: 4,
  target_mismatch: 4,
  target_closed: 4,
  target_close_failed: 4,
  // Transfers that stopped with the destination unproven-or-unwritten: the staging/commit step
  // never completed, so the file did not land.
  transfer_bridge_unavailable: 4,
  transfer_incomplete: 4,
  // Raised by the staging script when the chunk it was handed does not land where it belongs: the
  // staged file is discarded and the destination is never written.
  chunk_offset_mismatch: 4,
  source_changed: 4,

  // No proved result: the caller must look before retrying.
  state_unknown: 5,
  submission_unknown: 5,
  job_state_unknown: 5,
  worker_timeout: 5,
  worker_disconnected: 5,
  // Abandoned at its ceiling: nothing proved what the remote side did, so this is the same class
  // as any other unknown submission.
  wall_clock_exceeded: 5,
  // A write or a transfer reached the destination and the result on disk could not be proved —
  // including a rollback that itself failed. Never exit 4: the side effect may already exist.
  file_verification_failed: 5,
  file_operation_failed: 5,
  transfer_operation_failed: 5,
  driver_error: 5,
  invalid_worker_reply: 5,
};

const notSubmittedCodes = new Set([
  'task_busy',
  'terminal_unverified',
  'task_blocked',
  'worker_start_failed',
]);

function output(reply, { sync = false } = {}) {
  const error = reply.ok ? undefined : reply.error;
  if (exitCodes[error?.code] === 5 || error?.code === 'worker_unresponsive') {
    reply = {
      ...reply,
      error: {
        ...error,
        message: 'Run `cide status`, then check the original operation before retrying. '
          + error.message,
        retryable: false,
        outcome: 'unknown',
      },
    };
  } else if (notSubmittedCodes.has(error?.code)) {
    reply = { ...reply, error: { ...error, outcome: 'not_submitted' } };
  }

  const line = `${JSON.stringify(reply)}\n`;
  if (sync) writeSync(1, line);
  else process.stdout.write(line);
}

function toolFailure(error, fallbackCode = 'tool_error') {
  const code = error.code ?? fallbackCode;
  return {
    ok: false,
    error: {
      code,
      message: String(error.message ?? error).slice(0, 4_000),
      retryable: error.retryable === true,
      ...(typeof error.operationId === 'string'
        ? { operationId: error.operationId }
        : {}),
      ...(error.details !== undefined ? { details: error.details } : {}),
    },
  };
}

function exitCodeFor(reply) {
  // No special cases above the table: two maps of the same fact is how one of them ends up wrong.
  if (!reply.ok) return exitCodes[reply.error?.code] ?? 1;
  if (reply.data?.status === 'unknown') return 5;
  if (reply.data?.status === 'command_failed') return 10;
  if (reply.data?.status === 'timed_out') return 124;
  if (reply.data?.status === 'cancelled') return 130;
  return 0;
}

const installPath = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// A synced copy records where it came from; a development tree has no marker, and an
// unknown revision is reported as null rather than invented.
async function readSourceRevision() {
  try {
    const marker = JSON.parse(await readFile(resolve(installPath, '.cide-source.json'), 'utf8'));
    return {
      revision: typeof marker.revision === 'string' ? marker.revision : null,
      dirty: marker.dirty === true,
    };
  } catch {
    return { revision: null, dirty: null };
  }
}

async function assertConfigReadable(configPath) {
  try {
    await readConfig(configPath);
  } catch (error) {
    if (error.code === 'not_configured') return;
    throw error;
  }
}

async function readInputFile(path, flag) {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    throw Object.assign(
      new Error(`--${flag} ${path} could not be read: ${error.message}`),
      { code: `${flag.replace(/-/g, '_')}_unreadable`, details: { path } },
    );
  }
}

// The configured default root is the third rung of the directory ladder: an explicit --root
// wins, the agent reads AGENTS.md itself, and this covers "just use my usual directory".
async function resolveRoot(values, defaults) {
  if (values.root) return values.root;
  try {
    return (await readConfig(values.config ?? defaults.config)).defaultRoot;
  } catch (error) {
    if (error.code === 'not_configured') return DEFAULT_CLOUD_ROOT;
    throw error;
  }
}

// Every interior path has its own budget — a 500ms ping, a 15s worker spawn, the request, a 15s
// puppeteer handshake — and nothing bounded their sum. A fresh agent therefore waited five
// minutes on one `file list`, and could not tell "the tool is wedged" from "the remote side is
// busy". The ceiling below is the promise that any invocation answers, and it is derived from the
// same budget the interior gets: a `run` that spends its whole --timeout-ms must reach its own
// `timed_out` (exit 124), never be cut short into a ceiling that says nothing about the command.
const MIN_WALL_CLOCK_MS = 110_000;
const WALL_CLOCK_SLACK_MS = 5_000;
const INTERIOR_SLACK_MS = 45_000;
const DEFAULT_TIMEOUT_MS = 60_000;
// Read-only verbs answer inside a diagnosis budget: they are what an agent runs *because*
// something is wedged, so waiting on the worker is the one thing they cannot do.
const DIAGNOSTIC_WALL_CLOCK_MS = 3_000;
const PROBE_PING_MS = 500;
const PROBE_REQUEST_MS = 2_400;

// One table, keyed by the label the CLI prints for a command (`"${command} ${action}"`, or the
// flag that short-circuits before any work). A row is what that command may spend internally:
// `probe` for a read-only diagnosis answered inside DIAGNOSTIC_WALL_CLOCK_MS, `ping` for a verb
// whose only request is a liveness check, `timeoutMs` for a verb that carries its own wait. The
// socket timeout and the wall-clock ceiling are both read from these rows, so a label spelled
// differently in one place cannot silently drop a ceiling — it falls back to the ordinary one.
const BUDGETS = new Map([
  ['--version', { probe: true }],
  ['--help', { probe: true }],
  ['doctor', { probe: true }],
  ['status', { probe: true }],
  ['worker status', { probe: true }],
  ['worker start', { ping: true }],
  ['run', { timeoutMs: 120_000 }],
  ['transfer upload', { timeoutMs: 120_000 }],
  ['transfer download', { timeoutMs: 120_000 }],
  ['transfer check', { timeoutMs: 60_000 }],
]);

// One command's interior budget, and the only place one is computed.
function requestBudget(label, timeoutMs) {
  const row = BUDGETS.get(label);
  if (row?.probe || row?.ping) return PROBE_REQUEST_MS;
  const requested = Number(timeoutMs) || row?.timeoutMs || DEFAULT_TIMEOUT_MS;
  return requested + INTERIOR_SLACK_MS;
}

function wallClockLabel(values, positionals) {
  if (values.version) return '--version';
  if (values.help) return '--help';
  const [command, action] = positionals;
  return action ? `${command} ${action}` : String(command ?? '');
}

function wallClockCeilingMs(label, timeoutMs) {
  // The override is absolute, so an operator — or a test — can shrink the ceiling on purpose.
  const override = Number(process.env.CIDE_WALL_CLOCK_MS);
  if (Number.isFinite(override) && override > 0) return override;
  if (BUDGETS.get(label)?.probe) return DIAGNOSTIC_WALL_CLOCK_MS;
  return Math.max(MIN_WALL_CLOCK_MS, requestBudget(label, timeoutMs) + WALL_CLOCK_SLACK_MS);
}

// Armed before the command body runs and cleared only once its reply is on stdout. The timer is
// deliberately not unref'd: it has to keep the process alive long enough to fire, or a wedged
// await would let the event loop drain and exit with nothing.
function armWallClock(label, ceilingMs) {
  const timer = setTimeout(() => {
    // writeSync, because the reason this fires is that an async write may never flush.
    output({
      ok: false,
      error: {
        code: 'wall_clock_exceeded',
        message: `cide ${label} did not answer within ${ceilingMs}ms and was abandoned`,
      },
    }, { sync: true });
    process.exit(exitCodes.wall_clock_exceeded);
  }, ceilingMs);
  return () => clearTimeout(timer);
}

async function commandRequest(command, options, defaults, budget) {
  const paths = daemonPaths(options['state-dir'] ?? defaults.stateDir);
  const configPath = resolve(options.config ?? defaults.config);
  await assertConfigReadable(configPath);
  try {
    await ensureWorker(paths, configPath);
  } catch (error) {
    if (error.code === 'worker_config_mismatch') return toolFailure(error);
    return toolFailure({
      code: 'worker_start_failed',
      message: error.message,
      retryable: true,
    });
  }
  return requestWorker(paths.socketPath, { ...command, configPath }, { timeoutMs: budget })
    .catch(error => toolFailure(error));
}

// `status` is a read-only probe, so it never starts a worker: spawning one to answer it would
// spend the very budget its ceiling promises, and a cold machine is a fact to report rather than
// a reason to launch a browser. Nothing is read from a worker that did not answer, so there is no
// task list to report either.
async function statusReply(options, defaults, budget) {
  const paths = daemonPaths(options['state-dir'] ?? defaults.stateDir);
  const configPath = resolve(options.config ?? defaults.config);
  const ping = await requestWorker(paths.socketPath, { op: 'ping' }, {
    timeoutMs: PROBE_PING_MS,
  }).catch(() => null);
  if (!ping?.ok || ping.data?.status !== 'ok') {
    return { ok: true, data: { worker: { status: 'not_running' } } };
  }
  assertWorkerConfig(ping.data, configPath);
  const pid = Number.isInteger(ping.data.pid) ? ping.data.pid : null;
  const reply = await requestWorker(paths.socketPath, { op: 'status', configPath }, { timeoutMs: budget })
    .catch(error => toolFailure(error));
  if (!reply.ok) return reply;
  const diagnostics = reply.data?.diagnostics ?? bridgeDiagnostics(reply.data?.tasks);
  return {
    ok: true,
    data: {
      worker: { status: 'running', pid },
      ...reply.data,
      ...(diagnostics.length > 0 ? { diagnostics } : {}),
    },
  };
}

async function packageVersion() {
  const raw = await readFile(new URL('../package.json', import.meta.url), 'utf8');
  return JSON.parse(raw).version;
}

async function readOptional(path) {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function pidIsAlive(pid) {
  if (!Number.isInteger(pid) || pid < 2) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function sanitizeLog(text) {
  return text
    .replace(/\b(Bearer\s+)[^\s]+/gi, '$1<redacted>')
    .replace(/\b(authorization|cookie|password|secret|token)\b(\s*[:=]\s*)[^\s]+/gi,
      '$1$2<redacted>');
}

async function doctor(options, defaults) {
  const configPath = resolve(options.config ?? defaults.config);
  const stateDir = resolve(options['state-dir'] ?? defaults.stateDir);
  const paths = { ...daemonPaths(stateDir), configPath };
  const rawPid = await readOptional(paths.pidPath);
  const filePid = rawPid && /^\d+\n?$/.test(rawPid) ? Number(rawPid.trim()) : null;
  let ping = null;
  try {
    ping = await requestWorker(paths.socketPath, { op: 'ping' }, { timeoutMs: PROBE_PING_MS });
  } catch {}

  let worker;
  let state = null;
  if (ping?.ok && ping.data?.status === 'ok') {
    const workerPid = Number.isInteger(ping.data.pid) ? ping.data.pid : filePid;
    worker = {
      status: 'running',
      pid: workerPid,
      pidFile: filePid,
      pidFileMatches: workerPid !== null && workerPid === filePid,
      maxActiveTasks: Number.isInteger(ping.data.maxActiveTasks)
        ? ping.data.maxActiveTasks
        : null,
    };
    // Both requests have to fit inside the same ceiling as `status`, so a slow snapshot is
    // reported as an error inside this answer instead of running the ceiling out.
    try {
      assertWorkerConfig(ping.data, configPath);
      const reply = await requestWorker(paths.socketPath, { op: 'status', configPath }, {
        timeoutMs: PROBE_REQUEST_MS,
      });
      state = reply.ok ? reply.data : { error: reply.error };
    } catch (error) {
      state = { error: toolFailure(error).error };
    }
    if (state.error?.code === 'worker_config_mismatch') worker.status = 'config_mismatch';
  } else {
    const pidAlive = filePid !== null && pidIsAlive(filePid);
    worker = {
      status: pidAlive ? 'unresponsive' : 'not_running',
      pid: pidAlive ? filePid : null,
      pidFile: filePid,
      pidFileMatches: null,
      maxActiveTasks: null,
    };
  }

  const log = options.logs ? await readOptional(paths.logPath) : null;
  let settings;
  try {
    const config = await readConfig(configPath);
    settings = { defaultRoot: config.defaultRoot, maxActiveTasks: config.maxActiveTasks };
  } catch (error) {
    if (error.code !== 'not_configured') throw error;
    settings = {
      defaultRoot: DEFAULT_CLOUD_ROOT,
      maxActiveTasks: DEFAULT_MAX_ACTIVE_TASKS,
      configError: { code: error.code, message: error.message },
    };
  }
  const source = await readSourceRevision();
  const diagnostics = state?.diagnostics ?? bridgeDiagnostics(state?.tasks);
  return {
    ok: true,
    data: {
      installPath,
      sourceRevision: source.revision,
      sourceDirty: source.dirty,
      ...settings,
      worker,
      paths,
      state,
      ...(diagnostics.length > 0 ? { diagnostics } : {}),
      logTail: log ? sanitizeLog(log).slice(-4_000) : null,
    },
  };
}

async function setup(options, defaults) {
  const profiles = options.profile ?? [];
  if (!options['entry-url'] || profiles.length === 0) {
    throw Object.assign(new Error('setup requires --entry-url and at least one --profile'), {
      code: 'usage',
    });
  }
  const seen = new Set();
  const entries = profiles.map(profile => {
    const path = resolve(profile);
    let id = basename(path).replace(/^cloud-ide-bridge-/, '');
    if (!id || seen.has(id)) id = `profile-${seen.size + 1}`;
    seen.add(id);
    return { id, path };
  });
  const configPath = options.config ?? defaults.config;
  await mkdir(dirname(configPath), { recursive: true, mode: 0o700 });
  const config = await writeConfig(configPath, {
    version: 1,
    entryUrl: options['entry-url'],
    profiles: entries,
  });
  return {
    ok: true,
    data: { status: 'configured', configPath, profileCount: config.profiles.length },
  };
}

async function launchBrowser(options, defaults) {
  return {
    ok: true,
    data: await ensureProfileBrowser({
      configPath: options.config ?? defaults.config,
      profileId: options['profile-id'],
      stateDir: options['state-dir'] ?? defaults.stateDir,
      chrome: options.chrome,
    }),
  };
}

async function main() {
  const defaults = defaultPaths();
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      config: { type: 'string' },
      'state-dir': { type: 'string' },
      'entry-url': { type: 'string' },
      profile: { type: 'string', multiple: true },
      'profile-id': { type: 'string' },
      chrome: { type: 'string' },
      task: { type: 'string' },
      session: { type: 'string' },
      root: { type: 'string' },
      command: { type: 'string' },
      'command-file': { type: 'string' },
      path: { type: 'string' },
      source: { type: 'string', multiple: true },
      file: { type: 'string', multiple: true },
      destination: { type: 'string' },
      content: { type: 'string' },
      'content-file': { type: 'string' },
      'expected-hash': { type: 'string' },
      offset: { type: 'string' },
      'max-bytes': { type: 'string' },
      'max-entries': { type: 'string' },
      'operation-id': { type: 'string' },
      'timeout-ms': { type: 'string' },
      version: { type: 'boolean' },
      help: { type: 'boolean' },
      background: { type: 'boolean' },
      cancel: { type: 'boolean' },
      logs: { type: 'boolean' },
    },
  });
  const label = wallClockLabel(values, positionals);
  // Armed after parsing and before any command body runs: the ceiling covers every path below,
  // including the diagnostics answered without a worker. Disarmed in one place, so no exit path
  // can leave a reply to be overwritten by a ceiling that was still counting.
  const disarm = armWallClock(label, wallClockCeilingMs(label, values['timeout-ms']));
  try {
    await dispatch(values, positionals, defaults, label);
  } finally {
    // A reply is on stdout by now: the ceiling must never overwrite an answer that arrived.
    disarm();
  }
}

async function dispatch(values, positionals, defaults, label) {
  const budget = requestBudget(label, values['timeout-ms']);
  // Answered before any config, worker, or browser work: these two must stay usable precisely
  // when everything else is wedged.
  if (values.version || values.help) {
    output({
      ok: true,
      data: {
        version: await packageVersion(),
        usage: 'usage: cide setup|doctor|login|browser launch|run|job|file|transfer|status|' +
          'task close|worker status|start|stop|restart',
      },
    });
    process.exitCode = 0;
    return;
  }
  const [command, action] = positionals;
  let reply;
  if (command === 'setup') {
    reply = await setup(values, defaults);
  } else if (command === 'doctor') {
    reply = await doctor(values, defaults);
  } else if (command === 'browser' && action === 'launch') {
    reply = await launchBrowser(values, defaults);
  } else if (command === 'login') {
    reply = await commandRequest({
      op: 'login',
      ...(values['profile-id'] ? { profileId: values['profile-id'] } : {}),
    }, values, defaults, budget);
  } else if (command === 'run') {
    const commandFile = values['command-file'];
    if (values.command !== undefined && commandFile !== undefined) {
      throw Object.assign(new Error(
        'run accepts exactly one of --command or --command-file',
      ), { code: 'usage' });
    }
    if (!values.command && commandFile === undefined) {
      throw Object.assign(new Error(
        'run requires --command or --command-file',
      ), {
        code: 'usage',
      });
    }
    const root = await resolveRoot(values, defaults);
    const timeoutMs = Number(values['timeout-ms'] ?? 120_000);
    if (!Number.isFinite(timeoutMs) || timeoutMs < MIN_TIMEOUT_MS ||
        timeoutMs > MAX_TIMEOUT_MS) {
      throw Object.assign(new Error(
        `--timeout-ms must be between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS}`,
      ), {
        code: 'usage',
      });
    }
    const submittedFile = commandFile === undefined ? null : resolve(commandFile);
    reply = await commandRequest({
      op: 'run',
      taskId: values.task,
      root,
      command: submittedFile === null
        ? values.command
        : await readInputFile(submittedFile, 'command-file'),
      timeoutMs,
      background: values.background === true,
      session: values.session,
    }, values, defaults, budget);
    if (submittedFile !== null && reply.ok && reply.data && typeof reply.data === 'object') {
      reply.data = { ...reply.data, commandFile: submittedFile };
    }
  } else if (command === 'job') {
    if (!['status', 'logs', 'cancel'].includes(action) || !values['operation-id']) {
      throw Object.assign(new Error(
        'usage: cide job status|logs|cancel --root <path> --operation-id <id> [--task <id>]',
      ), { code: 'usage' });
    }
    const request = {
      op: `job.${action}`,
      taskId: values.task,
      root: await resolveRoot(values, defaults),
      operationId: values['operation-id'],
      session: values.session,
    };
    if (action === 'logs') {
      if (values.offset !== undefined) request.offset = Number(values.offset);
      if (values['max-bytes'] !== undefined) request.maxBytes = Number(values['max-bytes']);
    }
    reply = await commandRequest(request, values, defaults, budget);
  } else if (command === 'file') {
    if (!['list', 'read', 'create', 'update', 'delete', 'check'].includes(action)) {
      throw Object.assign(new Error(
        'usage: cide file list|read|create|update|delete|check',
      ), { code: 'usage' });
    }
    const request = {
      op: `file.${action}`,
      taskId: values.task,
      root: await resolveRoot(values, defaults),
      session: values.session,
    };
    if (action === 'check') {
      if (!values['operation-id']) {
        throw Object.assign(new Error('file check requires --operation-id'), { code: 'usage' });
      }
      request.operationId = values['operation-id'];
    } else {
      if (!values.path) {
        throw Object.assign(new Error(`file ${action} requires --path`), { code: 'usage' });
      }
      request.path = values.path;
    }
    if (action === 'create' || action === 'update') {
      const hasContent = values.content !== undefined;
      const hasContentFile = values['content-file'] !== undefined;
      if (hasContent === hasContentFile) {
        throw Object.assign(new Error(
          `file ${action} requires exactly one of --content or --content-file`,
        ), { code: 'usage' });
      }
      request.content = hasContent
        ? values.content
        : await readInputFile(values['content-file'], 'content-file');
    }
    if (values['expected-hash']) request.expectedHash = values['expected-hash'];
    if (values.offset !== undefined) request.offset = Number(values.offset);
    if (values['max-bytes'] !== undefined) request.maxBytes = Number(values['max-bytes']);
    if (values['max-entries'] !== undefined) {
      request.maxEntries = Number(values['max-entries']);
    }
    reply = await commandRequest(request, values, defaults, budget);
  } else if (command === 'transfer') {
    const transferTimeoutMs = Number(
      values['timeout-ms'] ?? (action === 'check' ? 60_000 : 120_000),
    );
    if (!Number.isFinite(transferTimeoutMs) || transferTimeoutMs < MIN_TIMEOUT_MS ||
        transferTimeoutMs > MAX_TIMEOUT_MS) {
      throw Object.assign(new Error(
        `--timeout-ms must be between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS}`,
      ), { code: 'usage' });
    }
    const request = {
      op: `transfer.${action}`,
      taskId: values.task,
      root: await resolveRoot(values, defaults),
      timeoutMs: transferTimeoutMs,
      session: values.session,
    };
    if (action === 'upload') {
      if (!values.source?.length) {
        throw Object.assign(new Error('transfer upload requires at least one --source'), {
          code: 'usage',
        });
      }
      request.sources = values.source.map(source => source ? resolve(source) : source);
      request.path = values.path ?? '.';
    } else if (action === 'download') {
      if (!values.file?.length || !values.destination) {
        throw Object.assign(new Error(
          'transfer download requires at least one --file and --destination',
        ), { code: 'usage' });
      }
      request.files = values.file;
      request.destination = resolve(values.destination);
    } else if (action === 'check') {
      if (!values['operation-id']) {
        throw Object.assign(new Error('transfer check requires --operation-id'), {
          code: 'usage',
        });
      }
      request.operationId = values['operation-id'];
    } else {
      throw Object.assign(new Error('usage: cide transfer upload|download|check'), {
        code: 'usage',
      });
    }
    reply = await commandRequest(request, values, defaults, budget);
  } else if (command === 'status') {
    reply = await statusReply(values, defaults, budget);
  } else if (command === 'task' && action === 'close') {
    if (!values.task && !values.root) {
      throw Object.assign(new Error('task close requires --task or --root'), {
        code: 'usage',
      });
    }
    reply = await commandRequest({
      op: 'task.close',
      taskId: values.task,
      root: values.root,
      cancel: values.cancel === true,
      session: values.session,
    }, values, defaults, budget);
  } else if (command === 'worker' && action === 'status') {
    const paths = daemonPaths(values['state-dir'] ?? defaults.stateDir);
    reply = await requestWorker(paths.socketPath, { op: 'ping' }, { timeoutMs: 1_000 })
      .catch(() => ({ ok: true, data: { status: 'not_running' } }));
  } else if (command === 'worker' && action === 'start') {
    reply = await commandRequest({ op: 'ping' }, values, defaults, budget);
  } else if (command === 'worker' && action === 'stop') {
    reply = {
      ok: true,
      data: await stopWorker(daemonPaths(values['state-dir'] ?? defaults.stateDir)),
    };
  } else if (command === 'worker' && action === 'restart') {
    // The supported way out of a wedged worker. Before this existed the only recovery was
    // `kill -9` on a pid read out of a state file, which is not something an agent should do.
    const paths = daemonPaths(values['state-dir'] ?? defaults.stateDir);
    const configPath = resolve(values.config ?? defaults.config);
    const running = await requestWorker(paths.socketPath, { op: 'ping' }, { timeoutMs: PROBE_PING_MS })
      .catch(() => null);
    if (running?.data?.configPath) assertWorkerConfig(running.data, configPath);
    const stopped = await stopWorker(paths);
    await ensureWorker(paths, configPath);
    const ping = await requestWorker(paths.socketPath, { op: 'ping' }, { timeoutMs: 2_000 })
      .catch(error => toolFailure(error));
    reply = ping.ok ? { ok: true, data: { status: 'restarted', stopped } } : ping;
  } else {
    throw Object.assign(new Error(
      'usage: cide setup|doctor|login|browser launch|run|job|file|transfer|status|task close|worker status|start|stop|restart',
    ), { code: 'usage' });
  }
  output(reply);
  process.exitCode = exitCodeFor(reply);
}

try {
  await main();
} catch (error) {
  output(toolFailure(error));
  process.exitCode = exitCodes[error.code] ?? 1;
}
