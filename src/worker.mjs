import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import {
  appendFile,
  lstat,
  link,
  open,
  rm,
  stat,
  unlink,
} from 'node:fs/promises';
import { createServer } from 'node:net';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { posix } from 'node:path';
import { bridgeDiagnostics } from './bridge-diagnostics.mjs';
import {
  cloudRootsOverlap,
  DEFAULT_MAX_ACTIVE_TASKS,
  deriveTaskId,
  parseCloudRoot,
} from './config.mjs';
import { daemonPaths } from './daemon-control.mjs';
import { isDestructiveCommand } from './destructive.mjs';
import {
  buildFileCommand,
  isKnownPreMutationFileError,
  MAX_FILE_BYTES,
  MAX_FILE_ENTRIES,
  MAX_FILE_ENTRY_PAGE,
  parseFileResponse,
  sha256Content,
} from './file-operations.mjs';
import { MAX_TIMEOUT_MS, MIN_TIMEOUT_MS } from './limits.mjs';
import { loginDirectory, pruneLoginScreenshots } from './login.mjs';
import { createTaskJournal, readTaskJournal } from './task-journal.mjs';
import {
  buildTransferCommand,
  MAX_TRANSFER_FILES,
  MAX_TRANSFER_FILE_BYTES,
  parseTransferResponse,
  TRANSFER_CHUNK_BYTES,
  uploadReceiptMatchesManifest,
} from './transfer-operations.mjs';

const MAX_JOB_LOG_CHUNK_BYTES = 1024 * 1024;
// The queued operation reports itself slightly before its own deadline, so the answer an agent
// reads names the queue rather than arriving as another anonymous worker timeout.
const QUEUE_REPORT_MARGIN_MS = 250;
const UNKNOWN_SUBMISSION_CODES = new Set([
  'submission_unknown',
  'terminal_identity_mismatch',
  'workspace_mismatch',
]);
const FILE_ACTIONS = new Set(['list', 'read', 'create', 'update', 'delete', 'check']);
const FILE_CONTENT_ACTIONS = new Set(['create', 'update']);
const FILE_HASHED_ACTIONS = new Set(['update', 'delete']);
const FILE_MUTATIONS = new Set(['create', 'update', 'delete']);
const TERMINAL_JOB_STATES = new Set([
  'succeeded',
  'command_failed',
  'timed_out',
  'cancelled',
]);

function isUnknownSubmission(error) {
  if (!UNKNOWN_SUBMISSION_CODES.has(error?.code)) return false;
  return !(error.code === 'workspace_mismatch' &&
    error.details?.submitted === false &&
    error.details?.phase === 'bridge_preflight');
}

function pendingOperationId(pending) {
  return pending?.operationId ?? pending?.unknownState?.operationId;
}

class ToolError extends Error {
  constructor(code, message, { retryable = false, operationId, details } = {}) {
    super(message);
    this.code = code;
    this.retryable = retryable;
    if (operationId) this.operationId = operationId;
    if (details !== undefined) this.details = details;
  }
}

const toolErrorCodes = new Set([
  'browser_disconnected',
  'state_unknown',
  'terminal_unverified',
  'worker_unresponsive',
  'background_job_unavailable',
  'driver_error',
  'content_too_large',
  'file_exists',
  'file_operation_failed',
  'file_verification_failed',
  'invalid_action',
  'invalid_command',
  'invalid_config',
  'invalid_content',
  'invalid_hash',
  'job_not_found',
  'invalid_limit',
  'invalid_offset',
  'invalid_path',
  'invalid_root',
  'invalid_session',
  'invalid_task',
  'invalid_timeout',
  'job_state_unknown',
  'login_required',
  'terminal_unverified',
  'not_configured',
  'not_a_directory',
  'not_a_file',
  'path_not_found',
  'path_outside_root',
  'protected_path',
  'source_changed',
  'stale_file',
  'submission_unknown',
  'target_close_failed',
  'target_closed',
  'target_mismatch',
  'task_blocked',
  'task_busy',
  'task_capacity',
  'task_not_idle',
  'task_root_changed',
  'terminal_identity_mismatch',
  'terminal_missing',
  'transfer_bridge_unavailable',
  'transfer_incomplete',
  'transfer_operation_failed',
  'workspace_mismatch',
  'workspace_overlap',
  'workspace_trust_required',
]);

function cloudRoot(root) {
  try {
    return parseCloudRoot(root);
  } catch {
    throw new ToolError('invalid_root', 'root must be an absolute normalized cloud directory');
  }
}

function sessionLabel(session) {
  if (session === undefined || session === null) return null;
  if (typeof session !== 'string' || session.length === 0 || session.length > 64) {
    throw new ToolError(
      'invalid_session',
      'session must be a non-empty string of at most 64 characters',
    );
  }
  return session;
}

// --task is optional: without it the canonical root names the task, so every process, session
// and worker restart lands on the same task and the same cloud target.
// An operation ID names its owning task on its own: a task created with an explicit id must stay
// reachable from a later `job status` or `file check` that only knows the root and the operation.
function operationOwner(operationId, tasks, backgroundJobs) {
  const job = backgroundJobs.get(operationId);
  if (job) return job.taskId;
  for (const task of tasks.values()) {
    if (task.blocked?.unknownState?.operationId === operationId) return task.taskId;
  }
  return null;
}

function withTaskIdentity(request, { tasks, backgroundJobs }) {
  const next = { ...request };
  const session = sessionLabel(request.session);
  if (session !== null) next.session = session;
  if (request.taskId !== undefined && request.taskId !== null) return next;
  // Operations without a task (status, ping) carry neither field and stay untouched.
  if (typeof request.root !== 'string') return next;
  if (typeof request.operationId === 'string') {
    const owner = operationOwner(request.operationId, tasks, backgroundJobs);
    if (owner) {
      next.taskId = owner;
      return next;
    }
  }
  next.taskId = deriveTaskId(cloudRoot(request.root));
  next.derived = true;
  return next;
}

function integerWithin(value, name, { minimum, maximum }) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < minimum || number > maximum) {
    throw new ToolError(
      name === 'offset' ? 'invalid_offset' : 'invalid_limit',
      `${name} must be an integer between ${minimum} and ${maximum}`,
    );
  }
  return number;
}

async function hashLocalFile(path, { maximumBytes } = {}) {
  const digest = createHash('sha256');
  let size = 0;
  for await (const chunk of createReadStream(path)) {
    digest.update(chunk);
    size += chunk.length;
    if (maximumBytes !== undefined && size > maximumBytes) {
      throw new ToolError(
        'content_too_large',
        `${path} exceeds the ${maximumBytes}-byte transfer limit`,
      );
    }
  }
  return { hash: digest.digest('hex'), size };
}

function transferRelativePath(directory, name) {
  if (typeof directory !== 'string' || !directory || isAbsolute(directory) ||
      directory.split('/').includes('..')) {
    throw new ToolError(
      'invalid_path',
      'transfer destination must be a normalized path relative to the task root',
    );
  }
  return posix.join(posix.normalize(directory), name);
}

// A timed-out operation used to keep its place in the queue: withinDeadline released the waiter
// while the handler stayed the queue link, so every later operation on that task waited behind a
// hang and died at its own deadline. The queued operation now carries that deadline and refuses
// both to wait past it and to start past it, so the caller is told the queue is the problem.
function queueWaitExceeded(operationId) {
  return new ToolError(
    'task_busy',
    'the previous operation on this task has not finished; retry',
    { retryable: true, operationId },
  );
}

// worker.log is the file the skill tells an agent to tail when something wedges, and it was
// permanently empty: the only writer was a close-time console.error. One line per handled
// request — never a body, a user path or a token — is what turns "no answer" into a diagnosis.
// Rotation is deliberately not done here: daemon-control opens this same file as the child's
// stdout/stderr, so renaming it from inside the worker would move that live fd and leave the
// worker writing into worker.log.1 forever. It rotates once at boot, before that fd exists.
function createRequestLog(path) {
  return async entry => {
    const line = `${JSON.stringify(entry)}\n`;
    try {
      await appendFile(path, line, { mode: 0o600 });
    } catch {
      // A log that cannot be written must never change the answer to a request.
    }
  };
}

// A handler that never settles must not hold its socket open forever: the caller is told the
// outcome is unknown, and every later request stops queueing behind it.
function withinDeadline(work, ms) {
  return Promise.race([
    work(),
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new ToolError(
          'state_unknown',
          `operation exceeded its ${ms}ms deadline; its outcome is unknown`,
          { retryable: true },
        ));
      }, ms);
      timer.unref?.();
    }),
  ]);
}

export async function createWorker({
  driver,
  socketPath,
  journalPath = join(dirname(socketPath), 'tasks.json'),
  // daemon-control owns the name and the rotation of this file, so the worker only borrows the
  // path from it instead of spelling the layout a second time.
  logPath = daemonPaths(dirname(socketPath)).logPath,
  maxActiveTasks = DEFAULT_MAX_ACTIVE_TASKS,
  configPath,
}) {
  const writeLog = createRequestLog(logPath);
  const tasks = new Map();
  const unpreparedTasks = new WeakSet();
  const backgroundJobs = new Map();
  const saved = await readTaskJournal(journalPath);
  const abandonedOperations = [...saved.abandonedOperations];
  for (const task of saved.tasks) {
    const restored = {
      ...task,
      derived: task.derived === true,
      lastSessionId: task.lastSessionId ?? null,
      lastActivityAt: task.lastActivityAt ?? null,
      closing: false,
      activeJobAccesses: new Set(),
      tail: Promise.resolve(),
    };
    if (restored.pendingOperation && !restored.blocked) {
      const pending = restored.pendingOperation;
      restored.blocked = pending.kind === 'background_job'
        ? {
            code: 'job_state_unknown',
            message: `background job ${pending.operationId} may have been submitted before worker restart`,
            unknownState: pending.unknownState,
          }
        : {
            code: 'submission_unknown',
            message: `operation ${pending.operationId} may have crossed its submission boundary before worker restart`,
            unknownState: pending.unknownState,
          };
    }
    tasks.set(restored.taskId, restored);
  }
  for (const job of saved.jobs) {
    backgroundJobs.set(job.operationId, job);
  }
  const journal = createTaskJournal(journalPath);
  const ownsSubmittedJob = task =>
    [...backgroundJobs.values()].some(job => job.taskId === task.taskId && job.submitted);
  const persist = () => journal.write({
    tasks: [...tasks.values()]
      .filter(task => !unpreparedTasks.has(task) || task.pendingOperation ||
        task.blocked || ownsSubmittedJob(task))
      .map(task => {
        const { tail, closing, ready, activeJobAccesses, ...stored } = task;
        return stored;
      }),
    jobs: [...backgroundJobs.values()],
    abandonedOperations,
  });
  const supportsTransferBridge =
    typeof driver.transferUpload === 'function' &&
    typeof driver.transferInspect === 'function' &&
    typeof driver.transferDownload === 'function';
  const supportsTransferStatus = typeof driver.transferStatus === 'function';
  const supportsFileBridge = typeof driver.fileOperation === 'function';
  const supportsCommandBridge = typeof driver.executeCommand === 'function';
  const supportsBackgroundCommand =
    typeof driver.startBackgroundCommand === 'function' &&
    typeof driver.commandStatus === 'function';
  const supportsBackgroundLogs = typeof driver.commandLogs === 'function';
  const supportsBackgroundCancel = typeof driver.cancelBackgroundCommand === 'function';
  const loginDir = loginDirectory(dirname(socketPath));

  await rm(socketPath, { force: true });

  // Established tasks can still own live pages or jobs when capacity is reached.
  const activeTaskSummary = task => ({
    taskId: task.taskId,
    root: task.root,
    targetId: task.targetId ?? null,
    lastActivityAt: task.lastActivityAt ?? null,
    pendingJobs: Boolean(task.blocked) || [...backgroundJobs.values()].some(job =>
      job.taskId === task.taskId && !TERMINAL_JOB_STATES.has(job.status)),
    derived: task.derived === true,
  });

  const recordActivity = (task, session) => {
    if (typeof session === 'string') task.lastSessionId = session;
    task.lastActivityAt = new Date().toISOString();
  };

  const validateTask = request => {
    const taskId = request.taskId;
    if (typeof taskId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(taskId)) {
      throw new ToolError('invalid_task', 'taskId must contain only letters, digits, dot, underscore, or dash');
    }
    const root = cloudRoot(request.root);
    const current = tasks.get(taskId);
    if (!current && tasks.size >= maxActiveTasks) {
      throw new ToolError(
        'task_capacity',
        `at most ${maxActiveTasks} tasks may be active at once (maxActiveTasks); `
        + 'close one with task close before opening another',
        { details: { tasks: [...tasks.values()].map(activeTaskSummary) } },
      );
    }
    if (current && current.root !== root) {
      throw new ToolError('task_root_changed', `task ${taskId} is already bound to ${current.root}`);
    }
    for (const [otherId, other] of tasks) {
      if (otherId !== taskId && cloudRootsOverlap(root, other.root)) {
        throw new ToolError(
          'workspace_overlap',
          `workspace ${root} overlaps active task ${otherId} at ${other.root}`,
        );
      }
    }
    return root;
  };

  const submitOperation = async (request, operation, {
    allowBlocked,
    finalize,
    initialize,
  } = {}) => {
    const root = validateTask(request);
    const operationId = randomUUID();
    let task = tasks.get(request.taskId);
    if (!task) {
      task = {
        taskId: request.taskId,
        root,
        derived: request.derived === true,
        lastSessionId: null,
        lastActivityAt: null,
        activeJobAccesses: new Set(),
        tail: Promise.resolve(),
      };
      tasks.set(request.taskId, task);
      unpreparedTasks.add(task);
    }
    recordActivity(task, request.session);
    if (task.closing) {
      throw new ToolError(
        'task_not_idle',
        `task ${task.taskId} is closing and does not accept new operations`,
        { operationId },
      );
    }
    const blockedAllowed = current =>
      current.blocked && allowBlocked?.(current, operationId) === true;
    if (task.blocked && !blockedAllowed(task)) {
      throw new ToolError(
        'task_blocked',
        `task ${task.taskId} is blocked by ${task.blocked.code}: ${task.blocked.message}`,
        { operationId },
      );
    }
    // The deadline the request arrived with, not one taken when it reaches the front: waiting in
    // the queue spends the same budget as running.
    const deadlineAt = Number.isFinite(request.deadlineAt) ? request.deadlineAt : null;
    // Set by the timeout path before it answers, and read before the link starts anything. A
    // clock comparison alone left the margin below as a window: the caller had already been told
    // `task_busy` while a predecessor that settled inside the margin let the operation start, and
    // for `run` or a file write that is a duplicate side effect. State, not timing, is what makes
    // "the answer was `task_busy`" and "the handler ran" exclusive.
    let answered = false;
    let queueTimer;
    const queueExpired = new Promise((resolve, reject) => {
      if (deadlineAt === null) return;
      queueTimer = setTimeout(
        () => {
          answered = true;
          reject(queueWaitExceeded(operationId));
        },
        Math.max(0, deadlineAt - QUEUE_REPORT_MARGIN_MS - Date.now()),
      );
      queueTimer.unref?.();
    });
    const work = task.tail.catch(() => {}).then(async () => {
      clearTimeout(queueTimer);
      // The blocked state is the predecessor's verdict, so it is re-read before this request's
      // own deadline: a waiter whose predecessor proved the task blocked must report
      // `task_blocked` (a check clears it) and not a retryable queue error.
      if (task.blocked && !blockedAllowed(task)) {
        throw new ToolError(
          'task_blocked',
          `task ${task.taskId} is blocked by ${task.blocked.code}: ${task.blocked.message}`,
          { operationId },
        );
      }
      if (answered || (deadlineAt !== null && Date.now() >= deadlineAt)) {
        throw queueWaitExceeded(operationId);
      }
      try {
        await initialize?.({ task, root, operationId });
        if (task.pendingOperation) {
          task.pendingOperation = {
            ...task.pendingOperation,
            operationId,
            root,
          };
        }
        await persist();
        if (task.blocked && !blockedAllowed(task)) {
          throw new ToolError(
            'task_blocked',
            `task ${task.taskId} is blocked by ${task.blocked.code}: ${task.blocked.message}`,
            { operationId },
          );
        }
        const bridgeOperation =
          (supportsTransferBridge && String(request.op).startsWith('transfer.')) ||
          (supportsFileBridge && String(request.op).startsWith('file.')) ||
          (supportsCommandBridge && request.op === 'run');
        const requiresTerminal = !bridgeOperation;
        task.ready = await driver.ensureTask({
          ...task,
          requiresTerminal,
        });
        unpreparedTasks.delete(task);
        Object.assign(task, task.ready);
        const result = await operation({
          task,
          root,
          operationId,
          checkpoint: async pendingOperation => {
            task.pendingOperation = {
              ...pendingOperation,
              operationId,
              root,
            };
            await persist();
          },
        });
        const reply = {
          operationId,
          taskId: task.taskId,
          root,
          ...(finalize ? finalize(result) : result),
        };
        task.pendingOperation = null;
        await persist();
        return reply;
      } catch (error) {
        error.operationId ??= operationId;
        if (isUnknownSubmission(error)) {
          if (request.background === true) {
            const job = backgroundJobs.get(operationId);
            if (job) {
              error.unknownState ??= {
                kind: 'background_job',
                operationId,
              };
              Object.assign(job, {
                status: 'unknown',
                submitted: true,
                exitCode: null,
                error: {
                  code: error.code,
                  message: error.message,
                },
              });
              error.details = {
                ...(error.details ?? {}),
                status: 'unknown',
                submitted: true,
              };
            }
          }
          if (!error.unknownState &&
              pendingOperationId(task.pendingOperation) === operationId) {
            error.unknownState = task.pendingOperation?.unknownState;
          }
          if (!error.unknownState && String(request.op).endsWith('.check') &&
              task.blocked?.unknownState) {
            error.unknownState = task.blocked.unknownState;
          }
          task.blocked = {
            code: error.code,
            message: error.message,
            ...(error.unknownState ? { unknownState: error.unknownState } : {}),
          };
          if (error.unknownState) {
            error.details = {
              ...(error.details ?? {}),
              unknownState: error.unknownState,
            };
          }
        } else {
          task.pendingOperation = null;
          if (request.background === true) {
            const job = backgroundJobs.get(operationId);
            if (job && !TERMINAL_JOB_STATES.has(job.status)) {
              job.status = 'not_started';
              job.submitted = false;
              job.exitCode = null;
              error.details = {
                ...(error.details ?? {}),
                status: 'not_started',
                submitted: false,
              };
            }
          }
        }
        await persist();
        throw error;
      }
    });
    const settled = work.finally(() => {
      if (task.tail !== tail || task.closing || !unpreparedTasks.has(task) ||
          task.pendingOperation || task.blocked || ownsSubmittedJob(task)) return;
      tasks.delete(task.taskId);
    });
    const tail = settled.catch(() => {});
    task.tail = tail;
    return deadlineAt === null ? settled : Promise.race([settled, queueExpired]);
  };

  const commandInput = request => {
    if (typeof request.command !== 'string' || request.command.length === 0) {
      throw new ToolError('invalid_command', 'command must be a non-empty string');
    }
    const timeoutMs = Number(request.timeoutMs ?? 120_000);
    if (!Number.isFinite(timeoutMs) || timeoutMs < MIN_TIMEOUT_MS ||
        timeoutMs > MAX_TIMEOUT_MS) {
      throw new ToolError(
        'invalid_timeout',
        `timeoutMs must be between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS}`,
      );
    }
    return { command: request.command, timeoutMs };
  };

  const run = async request => {
    const { command, timeoutMs } = commandInput(request);
    const destructive = isDestructiveCommand(command);
    if (request.background === true) {
      if (!supportsBackgroundCommand) {
        throw new ToolError(
          'background_job_unavailable',
          'the configured command driver does not support background jobs',
        );
      }
      return submitOperation(request, async ({ task, root, operationId }) => {
        const result = await driver.startBackgroundCommand({
          ...task,
          root,
          command,
          timeoutMs,
          operationId,
        });
        const job = backgroundJobs.get(operationId);
        Object.assign(job, result, {
          status: result.status ?? 'running',
          exitCode: result.exitCode ?? null,
          submitted: true,
        });
        applyBackgroundJobResult(job, {});
        return {
          ...job,
          operationId,
          taskId: job.taskId,
          root: job.root,
        };
      }, {
        initialize: ({ task, root, operationId }) => {
          backgroundJobs.set(operationId, {
            operationId,
            taskId: task.taskId,
            root,
            status: 'starting',
            exitCode: null,
            submitted: true,
            destructive,
          });
          task.pendingOperation = {
            kind: 'background_job',
            phase: 'submitting',
            unknownState: {
              kind: 'background_job',
              operationId,
            },
          };
        },
      });
    }
    const execute = supportsCommandBridge ? driver.executeCommand : driver.run;
    return submitOperation(request, ({ task, operationId }) => execute({
      ...task,
      command,
      timeoutMs,
      operationId,
    }), {
      initialize: ({ task, operationId }) => {
        task.pendingOperation = {
          kind: 'command',
          phase: 'submitting',
          unknownState: {
            kind: 'command',
            operationId,
            commandBytes: Buffer.byteLength(command, 'utf8'),
            commandSha256: createHash('sha256').update(command).digest('hex'),
            timeoutMs,
          },
        };
      },
      finalize: result => ({
        ...result,
        status: result.cancelled ? 'cancelled'
          : result.timedOut ? 'timed_out'
            : result.exitCode === 0 ? 'succeeded' : 'command_failed',
        exitCode: result.cancelled ? 130 : result.timedOut ? 124 : result.exitCode,
        destructive,
      }),
    });
  };

  const backgroundJob = request => {
    const job = backgroundJobs.get(request.operationId);
    if (!job) throw new ToolError('job_not_found', 'background job was not found');
    if (job.taskId !== request.taskId) {
      throw new ToolError('job_not_found', 'background job does not belong to this task');
    }
    const root = cloudRoot(request.root);
    if (job.root !== root) {
      throw new ToolError('task_root_changed', `task ${request.taskId} is bound to ${job.root}`);
    }
    const task = tasks.get(job.taskId);
    if (task?.root === job.root) recordActivity(task, request.session);
    return job;
  };

  const applyBackgroundJobResult = (job, result) => {
    Object.assign(job, result);
    const task = tasks.get(job.taskId);
    if (pendingOperationId(task?.pendingOperation) === job.operationId) {
      task.pendingOperation = null;
    }
    const ownsTaskBlock =
      task?.blocked?.unknownState?.kind === 'background_job' &&
      task.blocked.unknownState.operationId === job.operationId;
    if (job.status === 'unknown' && task) {
      task.blocked = {
        code: 'job_state_unknown',
        message: result.error?.message ?? `background job ${job.operationId} has unknown state`,
        unknownState: {
          kind: 'background_job',
          operationId: job.operationId,
        },
      };
    } else if (job.status === 'running' && task && (!task.blocked || ownsTaskBlock)) {
      task.blocked = {
        code: 'background_job_running',
        message: `background job ${job.operationId} is still running`,
        unknownState: {
          kind: 'background_job',
          operationId: job.operationId,
        },
      };
    } else if (TERMINAL_JOB_STATES.has(job.status) && ownsTaskBlock) {
      task.blocked = null;
    }
    if (job.status !== 'running') job.exitCode ??= null;
    return job;
  };

  const attachJobTask = async job => {
    const task = tasks.get(job.taskId);
    if (!task) return;
    const ready = await driver.ensureTask({
      ...task,
      requiresTerminal: false,
    });
    Object.assign(task, ready);
    await persist();
  };

  const withJobTaskAccess = async (job, operation) => {
    const task = tasks.get(job.taskId);
    if (task?.root !== job.root) {
      throw new ToolError('job_not_found', 'background job task was not found');
    }
    if (task.closing) {
      throw new ToolError(
        'task_not_idle',
        `task ${task.taskId} is closing and does not accept job requests`,
      );
    }
    let settle;
    const access = new Promise(resolve => { settle = resolve; });
    task.activeJobAccesses.add(access);
    try {
      if (task.closing) {
        throw new ToolError(
          'task_not_idle',
          `task ${task.taskId} is closing and does not accept job requests`,
        );
      }
      return await operation(task);
    } finally {
      task.activeJobAccesses.delete(access);
      settle();
    }
  };

  const refreshBackgroundJob = async job => {
    await attachJobTask(job);
    return applyBackgroundJobResult(
      job,
      await driver.commandStatus({
        taskId: job.taskId,
        operationId: job.operationId,
      }),
    );
  };

  const jobStatus = async request => {
    const job = backgroundJob(request);
    if (job.status === 'not_started') return { ...job };
    return withJobTaskAccess(job, async () => {
      if (!TERMINAL_JOB_STATES.has(job.status)) {
        await refreshBackgroundJob(job);
      }
      await persist();
      return {
        ...job,
        taskId: job.taskId,
        root: job.root,
      };
    });
  };

  const jobLogs = async request => {
    const job = backgroundJob(request);
    if (job.status === 'not_started') {
      throw new ToolError('job_not_found', 'a background job that never started has no logs');
    }
    const offset = integerWithin(request.offset ?? 0, 'offset', {
      minimum: 0,
      maximum: Number.MAX_SAFE_INTEGER,
    });
    const maxBytes = integerWithin(request.maxBytes ?? 32 * 1024, 'maxBytes', {
      minimum: 1,
      maximum: MAX_JOB_LOG_CHUNK_BYTES,
    });
    return withJobTaskAccess(job, async () => {
      if (!supportsBackgroundLogs) {
        throw new ToolError(
          'background_job_unavailable',
          'background log retrieval is unavailable',
        );
      }
      await attachJobTask(job);
      const result = await driver.commandLogs({
        taskId: job.taskId,
        operationId: job.operationId,
        offset,
        maxBytes,
      });
      job.logBytes = result.totalBytes;
      return result;
    });
  };

  const jobCancel = async request => {
    const job = backgroundJob(request);
    if (job.status === 'not_started') return { ...job };
    return withJobTaskAccess(job, async () => {
      if (TERMINAL_JOB_STATES.has(job.status)) {
        await persist();
        return {
          ...job,
          taskId: job.taskId,
          root: job.root,
        };
      }
      if (!supportsBackgroundCancel) {
        throw new ToolError(
          'background_job_unavailable',
          'background cancellation is unavailable',
        );
      }
      await attachJobTask(job);
      const result = await driver.cancelBackgroundCommand({
        taskId: job.taskId,
        operationId: job.operationId,
      });
      applyBackgroundJobResult(job, result);
      await persist();
      return {
        ...job,
        taskId: job.taskId,
        root: job.root,
      };
    });
  };

  const file = async (requestName, request) => {
    const action = requestName.slice('file.'.length);
    if (!FILE_ACTIONS.has(action)) {
      throw new ToolError('invalid_action', `unknown file action: ${action}`);
    }
    if (typeof request.path !== 'string' && action !== 'check') {
      throw new ToolError('invalid_path', 'path must be a string');
    }
    if (FILE_CONTENT_ACTIONS.has(action) &&
        (typeof request.content !== 'string' ||
          Buffer.byteLength(request.content, 'utf8') > MAX_FILE_BYTES)) {
      throw new ToolError(
        action === 'create' || typeof request.content !== 'string'
          ? 'invalid_content'
          : 'content_too_large',
        typeof request.content !== 'string'
          ? 'content must be a string'
          : `content exceeds the ${MAX_FILE_BYTES}-byte structured edit limit`,
      );
    }
    if (FILE_HASHED_ACTIONS.has(action) &&
        (typeof request.expectedHash !== 'string' ||
          !/^[0-9a-f]{64}$/.test(request.expectedHash))) {
      throw new ToolError('invalid_hash', 'expectedHash must be a 64-character lowercase SHA-256');
    }
    if (action === 'read' || action === 'list') {
      integerWithin(request.offset ?? 0, 'offset', {
        minimum: 0,
        maximum: Number.MAX_SAFE_INTEGER,
      });
    }
    if (action === 'read') {
      integerWithin(request.maxBytes ?? MAX_FILE_BYTES, 'maxBytes', {
        minimum: 1,
        maximum: MAX_FILE_BYTES,
      });
    }
    if (action === 'list') {
      integerWithin(request.maxEntries ?? MAX_FILE_ENTRIES, 'maxEntries', {
        minimum: 1,
        maximum: MAX_FILE_ENTRY_PAGE,
      });
    }
    if (action === 'check') {
      const existing = tasks.get(request.taskId);
      const unknown = existing?.blocked?.unknownState;
      if (!unknown || unknown.operationId !== request.operationId ||
          unknown.kind === 'background_job') {
        throw new ToolError(
          'task_not_idle',
          'file check requires the operation ID of an unknown file mutation on this task',
        );
      }
    }

    const mutation = FILE_MUTATIONS.has(action);
    const mutationIntent = operationId => ({
      kind: 'file_mutation',
      phase: 'submitting',
      unknownState: {
        operationId,
        action,
        path: request.path,
        expectedHash: request.content === undefined
          ? null
          : sha256Content(request.content),
        originalHash: action === 'create'
          ? null
          : request.expectedHash,
      },
    });
    return submitOperation(request, async ({ task, root, operationId }) => {
      let operationAction = action;
      let operationPath = request.path;
      let unknownState;
      if (action === 'check') {
        const blocked = task.blocked?.unknownState;
        if (!blocked || blocked.operationId !== request.operationId) {
          throw new ToolError(
            'task_not_idle',
            'the unknown file mutation was already resolved or no longer matches this task',
          );
        }
        operationAction = 'stat';
        operationPath = blocked.path;
        unknownState = blocked;
      } else if (mutation) {
        unknownState = mutationIntent(operationId).unknownState;
      }

      let response;
      try {
        let bridgeFallback = false;
        if (supportsFileBridge) {
          try {
            const data = await driver.fileOperation({
              ...task,
              operationId,
              action: operationAction,
              path: operationPath,
              content: request.content,
              expectedHash: request.expectedHash,
              newHash: request.content === undefined
                ? undefined
                : sha256Content(request.content),
              offset: request.offset,
              maxBytes: request.maxBytes,
              maxEntries: request.maxEntries,
            });
            response = { ok: true, data };
          } catch (error) {
            if (error.code !== 'transfer_bridge_unavailable') throw error;
            bridgeFallback = true;
            await driver.ensureTask({ ...task, requiresTerminal: true });
          }
        }
        if (!supportsFileBridge || bridgeFallback) {
          const command = buildFileCommand({
            operationId,
            root,
            action: operationAction,
            path: operationPath,
            content: request.content,
            expectedHash: request.expectedHash,
            offset: request.offset,
            maxBytes: request.maxBytes,
            maxEntries: request.maxEntries,
          });
          const receipt = await driver.run({
            ...task,
            command,
            timeoutMs: 30_000,
            operationId,
            structuredReceipt: true,
          });
          if (!receipt.outputTruncated) response = parseFileResponse(receipt.output, operationId);
        }
      } catch (error) {
        if (mutation && isUnknownSubmission(error)) {
          error.unknownState = unknownState;
        }
        throw error;
      }
      if (!response) {
        const error = new ToolError(
          'submission_unknown',
          'file operation finished without an intact response payload',
          {
            retryable: false,
            operationId,
            details: unknownState ? { unknownState } : undefined,
          },
        );
        if (unknownState) error.unknownState = unknownState;
        throw error;
      }
      if (!response.ok) {
        const code = response.error?.code ?? 'file_operation_failed';
        const uncertainMutation = mutation && !isKnownPreMutationFileError(code);
        const error = new ToolError(
          uncertainMutation ? 'submission_unknown' : code,
          response.error?.message ?? 'file operation failed',
          {
            operationId,
            details: {
              ...(response.error?.details ?? {}),
              ...(uncertainMutation ? { unknownState } : {}),
            },
          },
        );
        if (uncertainMutation) error.unknownState = unknownState;
        throw error;
      }

      if (action !== 'check') {
        const data = action === 'read'
          ? {
            ...response.data,
            content: Buffer.from(response.data.contentBase64, 'base64').toString('utf8'),
          }
          : response.data;
        return {
          status: 'succeeded',
          ...data,
        };
      }

      const actualHash = response.data.exists ? response.data.hash : null;
      const applied = unknownState.expectedHash === actualHash;
      const notApplied = response.data.exists
        ? unknownState.originalHash !== null && unknownState.originalHash === actualHash
        : unknownState.originalHash === null;
      let status = 'content_mismatch';
      if (applied) status = 'verified_applied';
      if (!applied && notApplied) status = 'verified_not_applied';
      if (applied || notApplied) task.blocked = null;
      return {
        status,
        unknownOperationId: unknownState.operationId,
        exists: response.data.exists,
        path: response.data.path,
        canonicalPath: response.data.canonicalPath,
        hash: actualHash,
      };
    }, {
      allowBlocked: (current, operationId) =>
        action === 'check' &&
        current.blocked?.unknownState?.kind !== 'background_job' &&
        current.blocked?.unknownState?.operationId === request.operationId,
      initialize: mutation
        ? ({ task, operationId }) => {
            task.pendingOperation = mutationIntent(operationId);
          }
        : undefined,
    });
  };

  const runTransferScript = async ({
    task,
    operationId,
    action,
    path,
    content,
    offset,
    maxBytes,
    files,
    fingerprint,
    prefix,
  }) => {
    const command = buildTransferCommand({
      operationId,
      root: task.root,
      action,
      path,
      content,
      offset,
      maxBytes,
      files,
      fingerprint,
      prefix,
    });
    const receipt = await driver.run({
      ...task,
      command,
      timeoutMs: 30_000,
      operationId,
      structuredReceipt: true,
    });
    const response = receipt.outputTruncated
      ? null
      : parseTransferResponse(receipt.output, operationId);
    if (!response) {
      throw new ToolError(
        'submission_unknown',
        'transfer operation finished without an intact response payload',
        { retryable: false, operationId },
      );
    }
    if (!response.ok) {
      throw new ToolError(
        response.error?.code ?? 'transfer_operation_failed',
        response.error?.message ?? 'transfer operation failed',
        { operationId, details: response.error?.details },
      );
    }
    return response.data;
  };

  const inspectTransferFiles = async (task, files, operationId) => {
    if (supportsTransferBridge) {
      try {
        return await driver.transferInspect({
          ...task,
          files,
        });
      } catch (error) {
        if (error.code !== 'transfer_bridge_unavailable') throw error;
        await driver.ensureTask({ ...task, requiresTerminal: true });
      }
    }
    return runTransferScript({
      task,
      operationId,
      action: 'inspect',
      files,
    });
  };

  const validateTransferSources = async sources => {
    if (!Array.isArray(sources) || sources.length === 0 ||
        sources.length > MAX_TRANSFER_FILES) {
      throw new ToolError(
        'invalid_limit',
        `transfer requires between 1 and ${MAX_TRANSFER_FILES} files`,
      );
    }
    const files = [];
    const names = new Set();
    for (const source of sources) {
      if (typeof source !== 'string' || !isAbsolute(source)) {
        throw new ToolError('invalid_path', 'upload sources must be absolute local paths');
      }
      const path = resolve(source);
      const info = await stat(path).catch(error => {
        if (error.code === 'ENOENT') {
          throw new ToolError('path_not_found', `local source does not exist: ${path}`);
        }
        throw error;
      });
      if (!info.isFile()) {
        throw new ToolError('not_a_file', `local source is not a file: ${path}`);
      }
      if (info.size > MAX_TRANSFER_FILE_BYTES) {
        throw new ToolError(
          'content_too_large',
          `${path} exceeds the ${MAX_TRANSFER_FILE_BYTES}-byte transfer limit`,
        );
      }
      const name = basename(path);
      if (names.has(name)) {
        throw new ToolError('file_exists', `multiple upload sources have the same basename: ${name}`);
      }
      names.add(name);
      files.push({ path, name, size: info.size });
    }
    return files;
  };

  const cleanupTransferFiles = async ({
    task,
    operationId,
    prefix,
    files,
  }) => {
    if (files.length === 0) return;
    await runTransferScript({
      task,
      operationId,
      action: 'cleanup',
      files,
      prefix,
    });
  };

  const prepareUploadPlan = async (request, operationId) => {
    const directory = request.path ?? '.';
    if (typeof directory !== 'string') {
      throw new ToolError('invalid_path', 'upload destination must be a string');
    }
    const sources = await validateTransferSources(request.sources);
    const planned = [];
    for (const [index, source] of sources.entries()) {
      const destination = transferRelativePath(directory, source.name);
      const stage = `.__cide_transfer_upload_${operationId}_${index}`;
      planned.push({
        ...source,
        localPath: source.path,
        path: destination,
        stagingPath: stage,
        bridgeStagingPath: posix.dirname(destination) === '.'
          ? stage
          : posix.join(posix.dirname(destination), stage),
        ...await hashLocalFile(source.path, {
          maximumBytes: MAX_TRANSFER_FILE_BYTES,
        }),
      });
    }
    return {
      planned,
      prefix: `.__cide_transfer_upload_${operationId}_`,
    };
  };

  const uploadManifest = (planned, useBridge) => planned.map(source => ({
    path: source.path,
    stagingPath: useBridge ? source.bridgeStagingPath : source.stagingPath,
    expectedHash: source.hash,
    size: source.size,
  }));

  const uploadWithBridge = async ({
    task,
    operationId,
    timeoutMs,
    planned,
  }) => {
    const uploaded = await driver.transferUpload({
      ...task,
      operationId,
      sources: planned,
      timeoutMs,
    });
    if (!uploadReceiptMatchesManifest(uploaded, planned)) {
      throw new ToolError(
        'submission_unknown',
        'transfer bridge upload receipt did not match the planned files',
        { retryable: false, operationId },
      );
    }
    return {
      ...uploaded,
      status: 'succeeded',
      direction: 'upload',
      totalBytes: planned.reduce((total, source) => total + source.size, 0),
    };
  };

  const useXtermUploadFallback = async ({
    task,
    planned,
    unknownState,
    prefix,
    checkpoint,
  }) => {
    await driver.ensureTask({ ...task, requiresTerminal: true });
    unknownState.phase = 'staging';
    unknownState.prefix = prefix;
    unknownState.files = uploadManifest(planned, false);
    await checkpoint({
      kind: 'transfer_upload',
      phase: unknownState.phase,
      unknownState,
    });
  };

  const stageUploadWithXterm = async ({
    task,
    operationId,
    planned,
    staged,
  }) => {
    for (const source of planned) {
      let offset = 0;
      let wrote = false;
      const stream = createReadStream(source.localPath, {
        highWaterMark: TRANSFER_CHUNK_BYTES,
      });
      for await (const chunk of stream) {
        const data = await runTransferScript({
          task,
          operationId,
          action: offset === 0 ? 'upload-begin' : 'upload-chunk',
          path: source.stagingPath,
          content: chunk,
          offset,
        });
        staged.push(source.stagingPath);
        if (data.offset !== offset + chunk.length) {
          throw new ToolError(
            'transfer_incomplete',
            'upload staging offset did not advance',
            {
              details: {
                path: source.stagingPath,
                expectedOffset: offset + chunk.length,
                actualOffset: data.offset,
                chunkBytes: chunk.length,
              },
            },
          );
        }
        offset = data.offset;
        wrote = true;
      }
      if (!wrote) {
        await runTransferScript({
          task,
          operationId,
          action: 'upload-begin',
          path: source.stagingPath,
          content: Buffer.alloc(0),
          offset: 0,
        });
        staged.push(source.stagingPath);
      }
    }
  };

  const commitUploadWithXterm = async ({
    task,
    operationId,
    planned,
  }) => {
    const committed = await runTransferScript({
      task,
      operationId,
      action: 'upload-commit',
      files: planned.map(source => ({
        stagingPath: source.stagingPath,
        path: source.path,
        expectedHash: source.hash,
        size: source.size,
      })),
    });
    return {
      status: 'succeeded',
      direction: 'upload',
      files: committed.files,
      totalBytes: planned.reduce((total, source) => total + source.size, 0),
    };
  };

  const cleanupFailedXtermUpload = async ({
    task,
    operationId,
    prefix,
    staged,
    unknownState,
    error,
  }) => {
    try {
      await cleanupTransferFiles({
        task,
        operationId,
        prefix,
        files: [...new Set(staged)],
      });
    } catch (cleanupError) {
      if (isUnknownSubmission(cleanupError)) {
        cleanupError.unknownState = {
          ...unknownState,
          phase: 'cleanup',
        };
        cleanupError.details = {
          ...(cleanupError.details ?? {}),
          originalError: {
            code: error.code ?? 'transfer_operation_failed',
            message: error.message,
          },
        };
        throw cleanupError;
      }
      error.details = {
        ...(error.details ?? {}),
        cleanupError: {
          code: cleanupError.code ?? 'transfer_operation_failed',
          message: cleanupError.message,
        },
      };
    }
  };

  const uploadTransfer = async (request, {
    task,
    operationId,
    timeoutMs,
    checkpoint,
  }) => {
    const { planned, prefix } = await prepareUploadPlan(request, operationId);
    let useBridge = supportsTransferBridge;
    const unknownState = {
      operationId,
      direction: 'upload',
      phase: useBridge ? 'transfer' : 'staging',
      ...(useBridge ? {} : { prefix }),
      files: uploadManifest(planned, useBridge),
    };
    await checkpoint({
      kind: 'transfer_upload',
      phase: unknownState.phase,
      unknownState,
    });
    const staged = [];
    try {
      if (useBridge) {
        try {
          return await uploadWithBridge({
            task,
            operationId,
            timeoutMs,
            planned,
          });
        } catch (error) {
          if (error.code !== 'transfer_bridge_unavailable') throw error;
          useBridge = false;
          await useXtermUploadFallback({
            task,
            planned,
            unknownState,
            prefix,
            checkpoint,
          });
        }
      }
      await stageUploadWithXterm({ task, operationId, planned, staged });

      unknownState.phase = 'commit';
      await checkpoint({
        kind: 'transfer_upload',
        phase: unknownState.phase,
        unknownState,
      });
      return await commitUploadWithXterm({
        task,
        operationId,
        planned,
      });
    } catch (error) {
      if (isUnknownSubmission(error)) {
        error.unknownState = unknownState;
      } else if (!useBridge) {
        await cleanupFailedXtermUpload({
          task,
          operationId,
          prefix,
          staged,
          unknownState,
          error,
        });
      }
      throw error;
    }
  };

  const checkDownload = async ({ task, operationId, unknownState }) => {
    const localFiles = [];
    for (const file of unknownState.files) {
      const destination = await lstat(file.destination).catch(error =>
        error.code === 'ENOENT' ? null : Promise.reject(error));
      const temporary = await lstat(file.temporary).catch(error =>
        error.code === 'ENOENT' ? null : Promise.reject(error));
      const actualHash = destination?.isFile() &&
        destination.size <= MAX_TRANSFER_FILE_BYTES
        ? (await hashLocalFile(file.destination, {
          maximumBytes: MAX_TRANSFER_FILE_BYTES,
        })).hash
        : null;
      localFiles.push({
        ...file,
        exists: destination !== null,
        hash: actualHash,
        temporaryExists: temporary !== null,
      });
    }

    let status = 'content_mismatch';
    if (unknownState.phase === 'inspect') {
      const applied = localFiles.every(file =>
        file.expectedHash && file.hash === file.expectedHash);
      const notApplied = localFiles.every(file => !file.exists);
      if (applied) status = 'verified_applied';
      if (notApplied) status = 'verified_not_applied';
    } else {
      const inspected = await inspectTransferFiles(
        task,
        unknownState.files.map(file => file.path),
        unknownState.operationId,
      );
      const sources = new Map(inspected.files.map(file => [file.path, file]));
      const sourcesUnchanged = unknownState.files.every(file => {
        const source = sources.get(file.path);
        const fingerprintMatches = !file.fingerprint ||
          (source.fingerprint?.inode === file.fingerprint.inode &&
            source.fingerprint?.mtimeNs === file.fingerprint.mtimeNs &&
            source.fingerprint?.size === file.fingerprint.size);
        return source?.exists === true &&
          source.hash === file.expectedHash &&
          fingerprintMatches;
      });
      const applied = sourcesUnchanged && localFiles.every(file =>
        file.hash === file.expectedHash);
      const notApplied = sourcesUnchanged && localFiles.every(file => !file.exists);
      if (applied) status = 'verified_applied';
      if (notApplied) status = 'verified_not_applied';
    }

    if (status !== 'content_mismatch') {
      const temporaryFiles = localFiles
        .filter(file => file.temporaryExists)
        .map(file => file.temporary);
      await Promise.all(temporaryFiles.map(path => unlink(path)));
      task.blocked = null;
    }

    return {
      status,
      unknownOperationId: unknownState.operationId,
      direction: 'download',
      files: localFiles.map(({ temporary, fingerprint, ...file }) => file),
    };
  };

  const checkTransfer = async (request, { task, operationId }) => {
    const unknownState = task.blocked?.unknownState;
    if (!unknownState || unknownState.operationId !== request.operationId ||
        unknownState.kind === 'background_job') {
      throw new ToolError(
        'task_not_idle',
        'transfer check requires the operation ID of an unknown transfer on this task',
      );
    }
    if (unknownState.direction === 'download') {
      return checkDownload({ task, operationId, unknownState });
    }
    if (unknownState.direction !== 'upload') {
      throw new ToolError('invalid_action', 'transfer recovery direction is unsupported');
    }

    let operationState = null;
    if (supportsTransferStatus && unknownState.phase === 'transfer') {
      try {
        operationState = (await driver.transferStatus({
          ...task,
          operationId: unknownState.operationId,
        })).state;
      } catch {
        operationState = 'unavailable';
      }
    }
    const inspected = await inspectTransferFiles(
      task,
      [...new Set(unknownState.files.flatMap(file => [
        file.path,
        ...(file.stagingPath ? [file.stagingPath] : []),
      ]))],
      unknownState.operationId,
    );
    const byPath = new Map(inspected.files.map(file => [file.path, file]));
    const files = unknownState.files.map(file => {
      const final = byPath.get(file.path);
      const staging = file.stagingPath ? byPath.get(file.stagingPath) : null;
      return {
        path: file.path,
        expectedHash: file.expectedHash,
        ...final,
        ...(file.stagingPath ? { stagingPath: file.stagingPath } : {}),
        ...(file.stagingPath ? { staging } : {}),
      };
    });
    const bridgeRecovery = supportsTransferStatus && unknownState.phase === 'transfer';
    const xtermRecovery = unknownState.phase !== 'transfer';
    const operationSettled = !bridgeRecovery ||
      operationState === 'complete' || operationState === 'error';
    const applied = operationSettled && files.every(file =>
      file.exists === true && file.hash === file.expectedHash);
    const bridgeSettledAsFailed = !bridgeRecovery ||
      operationState === 'error';
    const notApplied = bridgeSettledAsFailed &&
      files.every(file => file.exists === false &&
        (!bridgeRecovery || file.staging?.exists !== true));
    let status = 'content_mismatch';
    if (applied) status = 'verified_applied';
    if (notApplied) status = 'verified_not_applied';

    if (applied || notApplied) {
      const stagingPaths = unknownState.files
        .map(file => file.stagingPath)
        .filter(Boolean)
        .filter(path => byPath.get(path)?.exists === true);
      if (stagingPaths.length > 0 && xtermRecovery) {
        await cleanupTransferFiles({
          task,
          operationId,
          prefix: unknownState.prefix,
          files: stagingPaths,
        });
      }
      task.blocked = null;
    }

    return {
      status,
      unknownOperationId: unknownState.operationId,
      direction: 'upload',
      ...(operationState === null ? {} : { operationState }),
      files,
    };
  };

  const prepareDownloadPlan = async ({
    request,
    task,
    operationId,
  }) => {
    if (!Array.isArray(request.files) || request.files.length === 0 ||
        request.files.length > MAX_TRANSFER_FILES ||
        request.files.some(path => typeof path !== 'string')) {
      throw new ToolError(
        'invalid_limit',
        `download requires between 1 and ${MAX_TRANSFER_FILES} cloud file paths`,
      );
    }
    if (typeof request.destination !== 'string' || !isAbsolute(request.destination)) {
      throw new ToolError('invalid_path', 'download destination must be an absolute local directory');
    }
    const destinationDirectory = resolve(request.destination);
    const directoryInfo = await stat(destinationDirectory).catch(error => {
      if (error.code === 'ENOENT') {
        throw new ToolError(
          'path_not_found',
          `local download destination does not exist: ${destinationDirectory}`,
        );
      }
      throw error;
    });
    if (!directoryInfo.isDirectory()) {
      throw new ToolError('not_a_directory', 'download destination must be a local directory');
    }

    const sourceNames = request.files.map(path => posix.basename(path));
    if (new Set(sourceNames).size !== sourceNames.length) {
      throw new ToolError('file_exists', 'multiple cloud files have the same basename');
    }
    const unknownState = {
      operationId,
      direction: 'download',
      phase: 'inspect',
      destination: destinationDirectory,
      files: request.files.map((path, index) => ({
        path,
        destination: resolve(destinationDirectory, sourceNames[index]),
        temporary: resolve(
          destinationDirectory,
          `.__cide_transfer_download_${operationId}_${index}.tmp`,
        ),
      })),
    };
    let inspected;
    try {
      inspected = await inspectTransferFiles(task, request.files, operationId);
    } catch (error) {
      if (isUnknownSubmission(error)) error.unknownState = unknownState;
      throw error;
    }
    const planned = [];
    for (const [index, file] of inspected.files.entries()) {
      if (!file.exists) {
        throw new ToolError('path_not_found', `cloud file does not exist: ${file.path}`);
      }
      if (file.type !== 'file') {
        throw new ToolError('not_a_file', `cloud path is not a file: ${file.path}`);
      }
      if (file.size > MAX_TRANSFER_FILE_BYTES) {
        throw new ToolError(
          'content_too_large',
          `${file.path} exceeds the ${MAX_TRANSFER_FILE_BYTES}-byte transfer limit`,
        );
      }
      const destination = resolve(destinationDirectory, sourceNames[index]);
      if (await lstat(destination).then(() => true, error =>
        error.code === 'ENOENT' ? false : Promise.reject(error))) {
        throw new ToolError('file_exists', `local destination already exists: ${destination}`);
      }
      planned.push({
        ...file,
        destination,
        temporary: resolve(
          destinationDirectory,
          `.__cide_transfer_download_${operationId}_${index}.tmp`,
        ),
        handle: null,
      });
    }
    unknownState.phase = 'transfer';
    unknownState.files = planned.map(file => ({
      path: file.path,
      destination: file.destination,
      temporary: file.temporary,
      expectedHash: file.hash,
      size: file.size,
      fingerprint: file.fingerprint,
    }));
    return { planned, unknownState };
  };

  const openDownloadTemporary = async (file, opened) => {
    file.handle = await open(file.temporary, 'wx', 0o600);
    opened.push(file);
    return file.handle;
  };

  const closeDownloadTemporary = async file => {
    if (!file.handle) return;
    await file.handle.sync();
    await file.handle.close();
    file.handle = null;
  };

  const writeBridgeDownloadFile = async ({
    metadata,
    content,
    planned,
    opened,
  }) => {
    const file = planned.find(candidate =>
      posix.normalize(candidate.path) === metadata.path);
    if (!file) {
      throw new ToolError(
        'transfer_operation_failed',
        `transfer bridge returned an unexpected file: ${metadata.path}`,
      );
    }
    const actualHash = createHash('sha256').update(content).digest('hex');
    if (content.length !== file.size || actualHash !== file.hash) {
      throw new ToolError(
        'file_verification_failed',
        `downloaded hash ${actualHash} does not match ${file.hash}`,
        { details: { path: file.path, expectedHash: file.hash, actualHash } },
      );
    }
    const handle = await openDownloadTemporary(file, opened);
    await handle.write(content);
    await closeDownloadTemporary(file);
    file.hash = actualHash;
    return { destination: file.destination };
  };

  const downloadWithBridge = async ({
    task,
    operationId,
    timeoutMs,
    planned,
    opened,
  }) => driver.transferDownload({
    ...task,
    operationId,
    files: planned.map(file => file.path),
    timeoutMs,
    onFile: (metadata, content) => writeBridgeDownloadFile({
      metadata,
      content,
      planned,
      opened,
    }),
  });

  const downloadWithXterm = async ({
    task,
    operationId,
    planned,
    opened,
  }) => {
    for (const file of planned) {
      await openDownloadTemporary(file, opened);
      const digest = createHash('sha256');
      let offset = 0;
      while (offset < file.size) {
        const chunk = await runTransferScript({
          task,
          operationId,
          action: 'read-chunk',
          path: file.path,
          offset,
          maxBytes: Math.min(TRANSFER_CHUNK_BYTES, file.size - offset),
          fingerprint: file.fingerprint,
        });
        const content = Buffer.from(chunk.contentBase64, 'base64');
        if (chunk.offset !== offset || content.length !== chunk.bytesRead ||
            chunk.fingerprint.inode !== file.fingerprint.inode ||
            chunk.fingerprint.mtimeNs !== file.fingerprint.mtimeNs) {
          throw new ToolError('transfer_incomplete', `download chunk mismatch for ${file.path}`);
        }
        await file.handle.write(content);
        digest.update(content);
        offset = chunk.nextOffset;
      }
      await closeDownloadTemporary(file);
      const actualHash = digest.digest('hex');
      if (actualHash !== file.hash) {
        throw new ToolError(
          'file_verification_failed',
          `downloaded hash ${actualHash} does not match ${file.hash}`,
          { details: { path: file.path, expectedHash: file.hash, actualHash } },
        );
      }
      file.hash = actualHash;
    }
  };

  const commitDownloadFiles = async ({ planned, operationId, unknownState }) => {
    const linked = [];
    try {
      for (const file of planned) {
        await link(file.temporary, file.destination);
        linked.push(file.destination);
        await unlink(file.temporary);
        file.temporary = null;
      }
    } catch (error) {
      const settled = await Promise.allSettled(linked.map(path => unlink(path)));
      const rollbackFailures = settled.filter(result => result.status === 'rejected');
      if (rollbackFailures.length > 0) {
        const unknown = new ToolError(
          'submission_unknown',
          'download commit failed and could not be rolled back cleanly',
          {
            retryable: false,
            operationId,
            details: {
              cause: error.message,
              rollbackErrors: rollbackFailures.map(result => result.reason.message),
              unknownState,
            },
          },
        );
        unknown.unknownState = unknownState;
        throw unknown;
      }
      throw new ToolError(
        'transfer_incomplete',
        `download commit failed and was rolled back: ${error.message}`,
        { details: { cause: error.code ?? error.message } },
      );
    }
  };

  const cleanupDownloadFiles = async ({ opened, committed }) => {
    await Promise.allSettled(opened.map(async file => {
      if (file.handle) await file.handle.close();
      if (!committed && file.temporary) await unlink(file.temporary).catch(() => {});
    }));
  };

  const downloadTransfer = async (request, {
    task,
    operationId,
    timeoutMs,
    checkpoint,
  }) => {
    const { planned, unknownState } = await prepareDownloadPlan({
      request,
      task,
      operationId,
    });
    const opened = [];
    let committed = false;
    let useBridge = supportsTransferBridge;
    let bridgeReceipt = null;
    try {
      await checkpoint({
        kind: 'transfer_download',
        phase: unknownState.phase,
        unknownState,
      });

      if (useBridge) {
        try {
          bridgeReceipt = await downloadWithBridge({
            task,
            operationId,
            timeoutMs,
            planned,
            opened,
          });
        } catch (error) {
          if (error.code !== 'transfer_bridge_unavailable') throw error;
          useBridge = false;
          await driver.ensureTask({ ...task, requiresTerminal: true });
        }
      }
      if (!useBridge) {
        await downloadWithXterm({ task, operationId, planned, opened });
      }

      await commitDownloadFiles({ planned, operationId, unknownState });
      committed = true;
      return {
        status: 'succeeded',
        direction: 'download',
        files: planned.map(file => ({
          path: file.path,
          destination: file.destination,
          hash: file.hash,
          size: file.size,
          verified: true,
        })),
        totalBytes: planned.reduce((total, file) => total + file.size, 0),
        ...(bridgeReceipt === null ? {} : {
          targetId: bridgeReceipt.targetId,
          durationMs: bridgeReceipt.durationMs,
        }),
      };
    } catch (error) {
      if (isUnknownSubmission(error)) {
        error.unknownState = unknownState;
      }
      throw error;
    } finally {
      await cleanupDownloadFiles({ opened, committed });
    }
  };

  const transfer = async (requestName, request) => {
    const direction = requestName.slice('transfer.'.length);
    if (direction !== 'upload' && direction !== 'download') {
      throw new ToolError('invalid_action', `unknown transfer direction: ${direction}`);
    }
    const timeoutMs = Number(request.timeoutMs ?? 120_000);
    if (!Number.isFinite(timeoutMs) || timeoutMs < MIN_TIMEOUT_MS ||
        timeoutMs > MAX_TIMEOUT_MS) {
      throw new ToolError(
        'invalid_timeout',
        `timeoutMs must be between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS}`,
      );
    }
    return submitOperation(request, ({ task, operationId, checkpoint }) =>
      direction === 'upload'
        ? uploadTransfer(request, { task, operationId, timeoutMs, checkpoint })
        : downloadTransfer(request, { task, operationId, timeoutMs, checkpoint }));
  };

  const fileActions = {
    'file.list': request => file('file.list', request),
    'file.read': request => file('file.read', request),
    'file.create': request => file('file.create', request),
    'file.update': request => file('file.update', request),
    'file.delete': request => file('file.delete', request),
    'file.check': request => file('file.check', request),
  };

  const handlers = {
    run,
    'job.status': jobStatus,
    'job.logs': jobLogs,
    'job.cancel': jobCancel,
    ...fileActions,
    'transfer.upload': request => transfer('transfer.upload', request),
    'transfer.download': request => transfer('transfer.download', request),
    'transfer.check': request => submitOperation(
      request,
      context => checkTransfer(request, context),
      {
        allowBlocked: current =>
          current.blocked?.unknownState?.kind !== 'background_job' &&
          current.blocked?.unknownState?.operationId === request.operationId,
      },
    ),
    ping: async () => ({
      status: 'ok', pid: process.pid, maxActiveTasks, ...(configPath && { configPath }),
    }),
    login: async request => {
      if (typeof driver.login !== 'function') {
        throw new ToolError('driver_error', 'the configured driver cannot report login state');
      }
      await pruneLoginScreenshots(loginDir).catch(() => {});
      return driver.login({
        profileId: request.profileId ?? null,
        loginDir,
      });
    },
    status: async () => {
      const state = await driver.status([...tasks.values()].map(task => ({
        ...task,
        tail: undefined,
        closing: undefined,
      })));
      const reported = new Map((state.tasks ?? []).map(task => [task.taskId, task]));
      for (const task of tasks.values()) {
        if (!reported.has(task.taskId)) {
          reported.set(task.taskId, {
            taskId: task.taskId,
            root: task.root,
            endpoint: task.endpoint,
            targetId: task.targetId,
            status: 'stored',
          });
        }
        if (!task.blocked) continue;
        const entry = reported.get(task.taskId) ?? {
          taskId: task.taskId,
          root: task.root,
        };
        entry.status = 'task_blocked';
        entry.blockedBy = task.blocked;
        reported.set(task.taskId, entry);
      }
      for (const [taskId, entry] of reported) {
        const task = tasks.get(taskId);
        if (!task) continue;
        entry.derived = task.derived === true;
        entry.lastSessionId = task.lastSessionId ?? null;
        entry.lastActivityAt = task.lastActivityAt ?? null;
      }
      const taskList = [...reported.values()];
      const diagnostics = bridgeDiagnostics(taskList);
      return {
        ...state,
        maxActiveTasks,
        tasks: taskList,
        ...(diagnostics.length > 0 ? { diagnostics } : {}),
      };
    },
    'task.close': async request => {
      const task = tasks.get(request.taskId);
      const root = request.root == null ? null : cloudRoot(request.root);
      if (!task || (root !== null && task.root !== root)) {
        let removed = false;
        for (const [operationId, job] of backgroundJobs) {
          if (job.taskId === request.taskId && job.status === 'not_started' &&
              (root === null || job.root === root)) {
            backgroundJobs.delete(operationId);
            removed = true;
          }
        }
        if (removed) await persist();
        if (task && !removed) {
          throw new ToolError('task_root_changed', `task ${task.taskId} is bound to ${task.root}`);
        }
        return { taskId: request.taskId, status: 'not_found' };
      }
      if (task.closing) {
        throw new ToolError('task_not_idle', `task ${task.taskId} is already closing`);
      }
      task.closing = true;
      const activeJobAccesses = [...task.activeJobAccesses];
      const queuedTail = task.tail;
      const closeOperation = Promise.allSettled(activeJobAccesses)
        .then(() => queuedTail.catch(() => {}))
        .then(async () => {
          for (const job of backgroundJobs.values()) {
            if (job.taskId === task.taskId &&
                !TERMINAL_JOB_STATES.has(job.status) &&
                job.status !== 'not_started') {
              await refreshBackgroundJob(job);
            }
          }
          if (task.blocked && request.cancel !== true) {
            throw new ToolError(
              'task_not_idle',
              `task ${task.taskId} has an unknown submitted operation; pass --cancel only to terminate it deliberately`,
            );
          }
          const abandoned =
            request.cancel === true && task.blocked?.unknownState
              ? {
                  taskId: task.taskId,
                  root: task.root,
                  operationId: task.blocked.unknownState.operationId,
                  reason: 'task_close_cancel',
                  unknownState: task.blocked.unknownState,
                }
              : null;
          const activeJobs = [...backgroundJobs.values()]
            .filter(job =>
              job.taskId === task.taskId &&
              job.submitted === true &&
              !TERMINAL_JOB_STATES.has(job.status));
          if (activeJobs.length > 0 && request.cancel !== true) {
            throw new ToolError(
              'task_not_idle',
              `task ${task.taskId} owns ${activeJobs.length} active background job(s); cancel or wait before closing`,
            );
          }
          if (activeJobs.length > 0) {
            if (!supportsBackgroundCancel) {
              throw new ToolError(
                'background_job_unavailable',
                'background cancellation is unavailable',
              );
            }
            for (const job of activeJobs) {
              const result = await driver.cancelBackgroundCommand({
                taskId: job.taskId,
                operationId: job.operationId,
              });
              applyBackgroundJobResult(job, result);
            }
            const unresolved = activeJobs.filter(job =>
              !TERMINAL_JOB_STATES.has(job.status));
            if (unresolved.length > 0) {
              throw new ToolError(
                'task_not_idle',
                `task ${task.taskId} still owns ${unresolved.length} unresolved background job(s) after cancellation`,
              );
            }
          }
          const result = typeof driver.closeOwnedTask === 'function'
            ? await driver.closeOwnedTask({ ...task })
            : await driver.closeTask(request.taskId);
          return { result, abandoned };
        });
      task.tail = closeOperation;
      try {
        const { result, abandoned } = await closeOperation;
        if (abandoned) abandonedOperations.push(abandoned);
        for (const [operationId, job] of backgroundJobs) {
          if (job.taskId === request.taskId && job.root === task.root) {
            backgroundJobs.delete(operationId);
          }
        }
        tasks.delete(request.taskId);
        await persist();
        return result;
      } catch (error) {
        task.closing = false;
        throw error;
      }
    },
  };

  const server = createServer(socket => {
    let pending = '';
    socket.setEncoding('utf8');
    socket.on('data', async chunk => {
      pending += chunk;
      const newline = pending.indexOf('\n');
      if (newline === -1) return;
      const respond = reply => socket.writable && socket.write(`${JSON.stringify(reply)}\n`);
      const startedAt = Date.now();
      let op = null;
      let taskId = null;
      let reply;
      try {
        const parsed = JSON.parse(pending.slice(0, newline));
        if (configPath !== undefined && parsed.op !== 'ping' && parsed.configPath !== configPath) {
          throw new ToolError('worker_config_mismatch',
            'the request must name the configuration bound to this worker');
        }
        op = typeof parsed.op === 'string' ? parsed.op : null;
        taskId = typeof parsed.taskId === 'string' ? parsed.taskId : null;
        const handler = handlers[parsed.op];
        if (!handler) {
          throw new ToolError('unknown_operation', `unknown operation: ${parsed.op}`);
        }
        // The worker owns the budget: the client's timeout is only a backstop for a reply that
        // never arrives at all, so it must never be the thing that decides.
        const deadlineMs = Number.isInteger(parsed.deadlineMs)
          ? parsed.deadlineMs
          : parsed.op === 'status' || parsed.op === 'ping'
            ? 15_000
            : (Number(parsed.timeoutMs) || 60_000) + 43_000;
        reply = {
          ok: true,
          data: await withinDeadline(
            () => handler(withTaskIdentity({
              ...parsed,
              // Absolute, so an operation that waited in the queue is judged by the budget it
              // arrived with. An explicit `deadlineMs: null` opts out of the queue refusal and
              // leaves the interior deadline above as the only bound.
              deadlineAt: parsed.deadlineMs === null ? null : startedAt + deadlineMs,
            }, { tasks, backgroundJobs })),
            deadlineMs,
          ),
        };
      } catch (error) {
        const known = error instanceof ToolError;
        const code = known
          ? error.code
          : toolErrorCodes.has(error.code) ? error.code : 'driver_error';
        reply = {
          ok: false,
          error: {
            code,
            message: String(error.message ?? error).slice(0, 2_000),
            retryable: error.retryable === true,
            ...(typeof error.operationId === 'string'
              ? { operationId: error.operationId }
              : {}),
            ...(error.details !== undefined ? { details: error.details } : {}),
          },
        };
      } finally {
        // Exactly one line per handled request: what was asked, for which task, how long it
        // took and how it ended. Nothing from the request body reaches this file.
        // Written before the reply leaves, so the lines follow the order in which callers
        // learned the outcomes. Responding first let two in-flight requests log in whichever
        // order the event loop happened to resume them, which makes a post-mortem timeline lie.
        // A log that cannot be written must never cost the caller its answer.
        try {
          await writeLog({
            ts: new Date(startedAt).toISOString(),
            op,
            taskId,
            durationMs: Date.now() - startedAt,
            ok: reply.ok === true,
            ...(reply.ok === false ? { code: reply.error.code } : {}),
          });
        } catch {}
        respond(reply);
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });
  await writeLog({
    event: 'worker_started',
    ts: new Date().toISOString(),
    pid: process.pid,
    maxActiveTasks,
  });

  return {
    async close() {
      await new Promise(resolve => server.close(resolve));
      await rm(socketPath, { force: true });
      await driver.close();
    },
  };
}
