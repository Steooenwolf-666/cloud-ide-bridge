#!/usr/bin/env node

import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, posix, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { cloudRootsOverlap, parseCloudRoot } from '../src/config.mjs';
import {
  VERDICT,
  applyTaskTransportEvidence,
  classifyOperation,
  cliCallSucceeded,
  cleanupTaskWithCli,
  createCliAdapter,
  evidenceFromCall,
  hasUnresolvedOperations,
  transportMatches,
} from './validation/index.mjs';

export const SOURCE = `def add(a, b):
    return a - b

value = add(3, 2)
if value != 5:
    print("TEST_FAILED=" + str(value))
    raise SystemExit(7)
print("TEST_OK=" + str(value))
`;
export const EDITED = `${SOURCE}\n# benchmark v1\n`;
export const FIXED = EDITED.replace('return a - b', 'return a + b');
export const BINARY = Buffer.from(Array.from({ length: 384 }, (_, index) => index % 256));

const SOURCE_HASH = sha256(SOURCE);
const EDITED_HASH = sha256(EDITED);
const FIXED_HASH = sha256(FIXED);
const BINARY_HASH = createHash('sha256').update(BINARY).digest('hex');
const ROUNDS = 3;
const WORKLOAD_SHA256 = '30cb0d86af952947c954051242b479a051000b9624684a9df6db7136f1263cc7';

function failure(code, message) {
  return { ok: false, error: { code, message } };
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function median(values) {
  if (values.length === 0) return null;
  const index = Math.floor(values.length / 2);
  return values.length % 2 === 0
    ? (values[index - 1] + values[index]) / 2
    : values[index];
}

export function summarizeSamples(rows) {
  const outcomes = {};
  for (const row of rows) {
    const outcome = row.outcome === 'passed' && row.cleanup?.ok === false
      ? 'cleanup_failed'
      : row.outcome;
    outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
  }
  const values = rows
    .filter(row =>
      row.outcome === 'passed' &&
      row.cleanup?.ok !== false &&
      Number.isFinite(row.ms))
    .map(row => row.ms)
    .sort((left, right) => left - right);
  const failed = rows.length - values.length;
  return {
    attempted: rows.length,
    passed: values.length,
    failed,
    failureRate: rows.length === 0 ? 0 : failed / rows.length,
    medianMs: median(values),
    p95Ms: values.length === 0 ? null : values[Math.ceil(values.length * 0.95) - 1],
    outcomes,
    timeouts: rows.filter(row => row.outcome === 'timeout_unknown').length,
    resultUnknown: rows.filter(row =>
      row.outcome === 'result_unknown' || row.outcome === 'timeout_unknown').length,
    retries: rows.reduce((total, row) => total + (row.retries ?? 0), 0),
  };
}

function rowSucceeded(row) {
  return row?.outcome === 'passed' && row.cleanup?.ok !== false;
}

export function workloadIntervalsOverlap(left, right) {
  return left.startedAtMs < right.endedAtMs && right.startedAtMs < left.endedAtMs;
}

const TRANSPORT_EXPECTATIONS = Object.freeze({
  seed: 'either',
  discover: 'bridge',
  read: 'bridge',
  edit: 'bridge',
  short: 'either',
  upload: 'bridge',
  download: 'bridge',
  job_start: 'bridge',
  job_status: 'bridge',
  job_log: 'bridge',
  test_before: 'either',
  fix: 'either',
  verify_fix: 'bridge',
  test_after: 'either',
  cold_short: 'either',
  cleanup_run: 'either',
});

function globalArguments(options) {
  const values = [];
  if (options.configPath) values.push('--config', options.configPath);
  if (options.stateDir) values.push('--state-dir', options.stateDir);
  return values;
}

function callArguments(options, taskId, root, action, details = {}) {
  const values = [
    ...action.filter(value => value !== undefined),
    '--task', taskId, '--root', root,
  ];
  for (const [flag, key] of [
    ['--command', 'command'],
    ['--path', 'path'],
    ['--content', 'content'],
    ['--expected-hash', 'expectedHash'],
    ['--operation-id', 'operationId'],
    ['--destination', 'destination'],
  ]) {
    if (details[key] !== undefined) values.push(flag, String(details[key]));
  }
  if (details.sources) {
    for (const source of details.sources) values.push('--source', source);
  }
  if (details.files) {
    for (const file of details.files) values.push('--file', file);
  }
  if (details.background === true) values.push('--background');
  if (details.offset !== undefined) values.push('--offset', String(details.offset));
  if (details.maxBytes !== undefined) values.push('--max-bytes', String(details.maxBytes));
  if (action[0] !== 'task') values.push('--timeout-ms', String(options.timeoutMs));
  values.push(...globalArguments(options));
  return values;
}

function assertResult(condition, message) {
  if (!condition) throw new Error(message);
}

function operationKind(name) {
  if (['discover', 'read', 'edit', 'verify_fix'].includes(name)) return 'file';
  if (['upload', 'download'].includes(name)) return 'transfer';
  if (['job_start', 'job_status', 'job_log'].includes(name)) return 'background';
  return 'command';
}

export function recordBenchmarkOperation(
  context,
  task,
  name,
  call,
  invocationError,
) {
  if (!Object.hasOwn(TRANSPORT_EXPECTATIONS, name)) {
    throw new Error(`missing explicit transport expectation for benchmark operation ${name}`);
  }
  const expectedTransport = context.transportExpectations?.[name] ??
    TRANSPORT_EXPECTATIONS[name];
  const evidence = evidenceFromCall({
    taskId: task.taskId,
    kind: operationKind(name),
    call,
    invocationError,
  });
  let status = evidence.status;
  let transport = evidence.transport;
  if (name === 'job_log' && cliCallSucceeded(call)) {
    const jobStart = [...context.operationRecords].reverse().find(record =>
      record.operation === 'job_start' && record.taskId === task.taskId);
    status = 'succeeded';
    if (jobStart?.evidence?.transport) {
      transport = jobStart.evidence.transport;
    }
  }
  const verdict = classifyOperation({ ...evidence, status, transport });
  const transportMatched = transportMatches(
    expectedTransport,
    verdict.evidence.transport.kind,
  );
  const operationRecord = {
    operation: name,
    taskId: task.taskId,
    expectedTransport,
    ...verdict,
    transportMatches: transportMatched,
  };
  context.operationRecords.push(operationRecord);
  return { operationRecord, transportMatched };
}

async function executeStep(context, task, name, args, validate, expectedCliExitCode = 0) {
  const startedAt = context.now();
  let call;
  let invocationError;
  let validationError = null;
  let outcome;
  try {
    call = await context.invoke(args, context.timeoutMs);
    if (call.adapterFailure) {
      outcome = 'result_unknown';
      validationError = call.adapterFailure.message ?? call.adapterFailure.kind;
    } else if (call.reply?.ok === false) {
      outcome = 'tool_failed';
      validationError = call.reply.error?.message ?? 'CIDE rejected the operation';
    } else if (call.exitCode !== expectedCliExitCode) {
      outcome = 'validation_failed';
      validationError = `CIDE exit ${call.exitCode}, expected ${expectedCliExitCode}`;
    } else {
      try {
        await validate(call.reply?.data, task, context);
        outcome = 'passed';
      } catch (error) {
        outcome = 'validation_failed';
        validationError = error.message;
      }
    }
  } catch (error) {
    invocationError = error;
    outcome = error.code === 'timeout' ? 'timeout_unknown' : 'result_unknown';
    validationError = error.message;
  }
  const {
    operationRecord,
    transportMatched,
  } = recordBenchmarkOperation(context, task, name, call, invocationError);
  const {
    expectedTransport,
    evidence,
    verdict,
    reason: verdictReason,
  } = operationRecord;
  const deferredTransport = verdict === VERDICT.TERMINAL &&
    outcome === 'passed' &&
    !transportMatched &&
    evidence.transport.kind === 'unknown' &&
    ['file', 'transfer'].includes(operationKind(name));
  if (verdict === VERDICT.UNKNOWN) {
    outcome = verdictReason === 'adapter_failure_unknown' &&
      call?.adapterFailure?.kind === 'timeout'
      ? 'timeout_unknown'
      : 'result_unknown';
    validationError = validationError ??
      `${verdictReason}: ${evidence.errorCode ?? evidence.status ?? 'no result'}`;
  } else if (outcome === 'passed' && !transportMatched && !deferredTransport) {
    outcome = 'validation_failed';
    validationError =
      `observed transport ${evidence.transport.kind}, expected ${expectedTransport}`;
  }
  const row = {
    operation: name,
    outcome,
    ms: Math.max(0, Math.round(context.now() - startedAt)),
    attempts: 1,
    retries: 0,
    ...(validationError ? { error: validationError } : {}),
    ...(call ? { cliExitCode: call.exitCode, receipt: call.reply } : {}),
    expectedTransport,
    transport: evidence.transport,
    verdict,
    verdictReason,
    ...(deferredTransport ? { transportDeferred: true } : {}),
  };
  context.steps.push(row);
  if (deferredTransport) {
    context.deferredTransportRows?.push({ row, operationRecord, task });
  }
  if (outcome !== 'passed') {
    throw Object.assign(new Error(`${name}: ${validationError}`), { step: row });
  }
  return call.reply.data;
}

async function resolveDeferredTransport(context, task) {
  if (!context.deferredTransportRows?.length) return null;
  let response;
  let probeError;
  try {
    response = await context.invoke(
      ['status', ...globalArguments(context)],
      context.timeoutMs,
    );
  } catch (error) {
    probeError = error.message;
  }
  const taskStatus = cliCallSucceeded(response)
    ? response.reply.data?.tasks?.find(entry => entry.taskId === task.taskId)
    : null;
  if (taskStatus) {
    applyTaskTransportEvidence(context.operationRecords, taskStatus);
  } else {
    probeError ??= response?.reply?.error?.message ??
      'task status did not report the measured task';
  }
  const failures = [];
  for (const entry of context.deferredTransportRows) {
    entry.row.transport = entry.operationRecord.evidence.transport;
    if (entry.operationRecord.transportMatches) continue;
    entry.row.outcome = 'validation_failed';
    entry.row.error = `observed transport ${entry.operationRecord.evidence.transport.kind}; ` +
      `expected ${entry.operationRecord.expectedTransport}` +
      `${probeError ? ` (${probeError})` : ''}`;
    failures.push(entry.row.operation);
  }
  return failures.length > 0
    ? `transport could not be proved for ${failures.join(', ')}`
    : null;
}

function validateTaskPayload(data, task, label) {
  assertResult(data?.taskId === task.taskId, `${label} task ID was crossed`);
  assertResult(data?.root === task.root, `${label} root was crossed`);
  assertResult(
    typeof data?.operationId === 'string' && data.operationId.length > 0,
    `${label} did not report an operation ID`,
  );
}

async function seedRun(context, task, remoteDirectory) {
  const encoded = Buffer.from(SOURCE).toString('base64');
  const command = [
    `mkdir -p -- ${shellQuote(remoteDirectory)}`,
    `printf %s ${shellQuote(encoded)} | base64 -d > ${shellQuote(posix.join(remoteDirectory, 'sample.py'))}`,
    "printf 'BENCH_PREPARED\\n'",
  ].join(' && ');
  await executeStep(
    context,
    task,
    'seed',
    callArguments(context, task.taskId, task.root, ['run'], { command }),
    data => {
      validateTaskPayload(data, task, 'seed');
      assertResult(data.output === 'BENCH_PREPARED\n', 'seed output did not match');
    },
  );
}

async function cleanRun(context, task, remoteDirectory) {
  if (hasUnresolvedOperations(context.operationRecords, task.taskId)) {
    return {
      taskId: task.taskId,
      path: remoteDirectory,
      ok: false,
      status: 'deferred',
      reason: 'task has an unknown or non-terminal operation',
    };
  }
  let reply;
  let invocationError;
  try {
    reply = await context.invoke(callArguments(
      context,
      task.taskId,
      task.root,
      ['run'],
      {
        command: `rm -rf -- ${shellQuote(remoteDirectory)} && ` +
          `test ! -e ${shellQuote(remoteDirectory)} && printf 'BENCH_CLEANED\\n'`,
      },
    ), context.timeoutMs);
  } catch (error) {
    invocationError = error;
  }
  const { operationRecord } = recordBenchmarkOperation(
    context,
    task,
    'cleanup_run',
    reply,
    invocationError,
  );
  const ok = cliCallSucceeded(reply) &&
    operationRecord.verdict === VERDICT.TERMINAL &&
    operationRecord.transportMatches &&
    reply.reply?.data?.output === 'BENCH_CLEANED\n';
  return {
    taskId: task.taskId,
    path: remoteDirectory,
    ok,
    verdict: operationRecord.verdict,
    verdictReason: operationRecord.reason,
    expectedTransport: operationRecord.expectedTransport,
    transportMatches: operationRecord.transportMatches,
    ...(reply ? { cliExitCode: reply.exitCode, receipt: reply.reply } : {}),
    ...(invocationError ? { error: invocationError.message } : {}),
  };
}

async function measureWorkload(sharedContext, task, label) {
  const context = { ...sharedContext, steps: [], deferredTransportRows: [] };
  const runName = `cide-${context.token}-${label}`;
  const remoteDirectory = posix.join(task.root, runName);
  const sourcePath = posix.join(runName, 'sample.py');
  const transferPath = posix.join(runName, 'transfer.bin');
  const localDownload = join(task.localDirectory, `download-${label}`);
  await mkdir(localDownload);
  let startedAtMs = context.now();
  let outcome = 'passed';
  try {
    await seedRun(context, task, remoteDirectory);
    context.steps = [];
    startedAtMs = context.now();
    await executeStep(context, task, 'discover',
      callArguments(context, task.taskId, task.root, ['file', 'list'], { path: runName }),
      (data, currentTask) => {
        assertResult(data.taskId === currentTask.taskId, 'list task ID was crossed');
        assertResult(
          data.entries?.some(entry => entry.name === 'sample.py' && entry.type === 'file'),
          'list did not return the seeded sample',
        );
      });

    await executeStep(context, task, 'read',
      callArguments(context, task.taskId, task.root, ['file', 'read'], { path: sourcePath }),
      (data, currentTask) => {
        assertResult(data.taskId === currentTask.taskId, 'read task ID was crossed');
        assertResult(data.content === SOURCE, 'read content did not match the frozen source');
        assertResult(data.hash === SOURCE_HASH, 'read SHA-256 did not match the frozen source');
      });

    const edited = await executeStep(context, task, 'edit',
      callArguments(context, task.taskId, task.root, ['file', 'update'], {
        path: sourcePath,
        content: EDITED,
        expectedHash: SOURCE_HASH,
      }),
      (data, currentTask) => {
        assertResult(data.taskId === currentTask.taskId, 'edit task ID was crossed');
        assertResult(data.hash === EDITED_HASH, 'edit did not commit and verify the expected hash');
        assertResult(data.verified === true, 'edit did not verify the disk write');
      });

    await executeStep(context, task, 'short',
      callArguments(context, task.taskId, task.root, ['run'], {
        command: "printf 'BENCH_SHORT_OK\\n'",
      }),
      (data, currentTask) => {
        assertResult(data.taskId === currentTask.taskId, 'short command task ID was crossed');
        assertResult(data.exitCode === 0 && data.output === 'BENCH_SHORT_OK\n',
          'short command output or exit code did not match');
      });

    const uploaded = await executeStep(context, task, 'upload',
      callArguments(context, task.taskId, task.root, ['transfer', 'upload'], {
        sources: [task.sourceFile],
        path: runName,
      }),
      (data, currentTask) => {
        assertResult(data.taskId === currentTask.taskId, 'upload task ID was crossed');
        assertResult(data.direction === 'upload', 'upload direction was crossed');
        assertResult(data.files?.length === 1, 'upload did not return exactly one file');
        assertResult(data.files[0].path === transferPath, 'upload returned a crossed path');
        assertResult(data.files[0].hash === BINARY_HASH && data.files[0].size === BINARY.length,
          'upload hash or size did not match');
        assertResult(data.files[0].verified === true, 'upload was not verified');
      });

    const downloadDestination = join(localDownload, 'transfer.bin');
    const downloaded = await executeStep(context, task, 'download',
      callArguments(context, task.taskId, task.root, ['transfer', 'download'], {
        files: [transferPath],
        destination: localDownload,
      }),
      async (data, currentTask) => {
        assertResult(data.taskId === currentTask.taskId, 'download task ID was crossed');
        assertResult(data.direction === 'download', 'download direction was crossed');
        assertResult(data.files?.length === 1, 'download did not return exactly one file');
        assertResult(data.files[0].path === transferPath, 'download returned a crossed path');
        assertResult(data.files[0].hash === BINARY_HASH && data.files[0].size === BINARY.length,
          'download hash or size did not match');
        assertResult(data.files[0].destination === downloadDestination,
          'download returned a crossed destination');
        assertResult((await readFile(downloadDestination)).equals(BINARY),
          'downloaded bytes did not match the frozen binary');
      });

    const background = await executeStep(context, task, 'job_start',
      callArguments(context, task.taskId, task.root, ['run'], {
        command: "sleep 2 && printf 'BENCH_JOB_OK\\n'",
        background: true,
      }),
      (data, currentTask) => {
        assertResult(data.taskId === currentTask.taskId, 'background task ID was crossed');
        assertResult(data.status === 'running', 'background start was treated as completion');
        assertResult(typeof data.operationId === 'string', 'background start lacked an operation ID');
      });
    let status;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      if (attempt > 0) await sleep(250);
      status = await executeStep(context, task, 'job_status',
        callArguments(context, task.taskId, task.root, ['job', 'status'], {
          operationId: background.operationId,
        }),
        data => {
          assertResult(data.taskId === task.taskId, 'job status task ID was crossed');
          assertResult(['running', 'succeeded'].includes(data.status),
            `unexpected background status ${data.status}`);
        });
      if (status.status === 'succeeded') break;
    }
    assertResult(status?.status === 'succeeded' && status.exitCode === 0,
      'background job did not finish successfully');

    await executeStep(context, task, 'job_log',
      callArguments(context, task.taskId, task.root, ['job', 'logs'], {
        operationId: background.operationId,
        offset: 0,
        maxBytes: 32 * 1024,
      }),
      data => {
        assertResult(
          Buffer.from(data.contentBase64, 'base64').toString().includes('BENCH_JOB_OK'),
          'background log did not contain the completion marker',
        );
      });

    await executeStep(context, task, 'test_before',
      callArguments(context, task.taskId, task.root, ['run'], {
        command: `python3 ${shellQuote(sourcePath)}`,
      }),
      data => {
        assertResult(data.taskId === task.taskId, 'failing test task ID was crossed');
        assertResult(data.status === 'command_failed' && data.exitCode === 7,
          'failing test did not return business exit code 7');
        assertResult(data.output.includes('TEST_FAILED=1'),
          'failing test output did not contain the frozen marker');
      }, 10);

    await executeStep(context, task, 'fix',
      callArguments(context, task.taskId, task.root, ['run'], {
        command: `sed -i 's/return a - b/return a + b/' ${shellQuote(sourcePath)}`,
      }),
      data => {
        assertResult(data.taskId === task.taskId, 'fix task ID was crossed');
        assertResult(data.exitCode === 0, 'fix command failed');
      });

    await executeStep(context, task, 'verify_fix',
      callArguments(context, task.taskId, task.root, ['file', 'read'], { path: sourcePath }),
      data => {
        assertResult(data.taskId === task.taskId, 'verify read task ID was crossed');
        assertResult(data.hash === FIXED_HASH, 'independent hash did not match the fixed source');
      });

    await executeStep(context, task, 'test_after',
      callArguments(context, task.taskId, task.root, ['run'], {
        command: `python3 ${shellQuote(sourcePath)}`,
      }),
      data => {
        assertResult(data.taskId === task.taskId, 'successful test task ID was crossed');
        assertResult(data.exitCode === 0 && data.output === 'TEST_OK=5\n',
          'successful test output or exit code did not match');
      });
    assertResult(edited.hash === EDITED_HASH, 'edit returned an inconsistent hash');
    assertResult(typeof uploaded.targetId === 'string' && uploaded.targetId.length > 0,
      'upload receipt lacked a target');
    assertResult(downloaded.targetId === uploaded.targetId,
      'upload and download used different task targets');
  } catch (error) {
    outcome = error.step?.outcome ?? 'result_unknown';
    if (!context.steps.some(step => step.error === error.message)) {
      context.steps.push({
        operation: 'unexpected_harness_error',
        outcome,
        ms: 0,
        attempts: 1,
        retries: 0,
        error: error.message,
      });
    }
  } finally {
    await rm(localDownload, { recursive: true, force: true });
  }
  const endedAtMs = context.now();
  const transportError = await resolveDeferredTransport(context, task);
  if (transportError) outcome = 'validation_failed';
  const cleanup = await cleanRun(context, task, remoteDirectory);
  return {
    name: label,
    taskId: task.taskId,
    root: task.root,
    outcome,
    ms: Math.round(endedAtMs - startedAtMs),
    startedAtMs,
    endedAtMs,
    steps: context.steps,
    cleanup,
  };
}

async function cleanupTask(context, task) {
  const verdicts = context.operationRecords.filter(record =>
    record.evidence.taskId === task.taskId);
  const execution = await cleanupTaskWithCli({
    taskId: task.taskId,
    verdicts,
    invoke: context.invoke,
    closeArguments: (taskId, cancel) => [
      'task', 'close', '--task', taskId,
      ...(cancel ? ['--cancel'] : []),
      ...globalArguments(context),
    ],
    inspectArguments: ({ taskId, operationId, kind }) => callArguments(
      context,
      taskId,
      task.root,
      [kind, 'check'],
      { operationId },
    ),
    statusArguments: () => ['status', ...globalArguments(context)],
    timeoutMs: context.timeoutMs,
    allowAbandonUnknown: context.allowAbandonUnknown === true,
  });
  context.operationRecords.push(...execution.operations);
  return execution;
}

async function cleanupTasks(context, tasks) {
  const entries = [];
  for (const task of tasks) {
    entries.push(await cleanupTask(context, task));
  }
  return entries;
}

export async function runFrozenBenchmark(options) {
  let laneA;
  let laneB;
  try {
    laneA = parseCloudRoot(options.laneA);
    laneB = parseCloudRoot(options.laneB);
  } catch {
    return failure('invalid_lanes', 'laneA and laneB must be normalized absolute cloud directories');
  }
  if (cloudRootsOverlap(laneA, laneB)) {
    return failure('invalid_lanes', 'laneA and laneB must be separate, non-overlapping directories');
  }
  if (typeof options.invoke !== 'function') {
    return failure('invalid_invoke', 'an CIDE CLI invoker is required');
  }
  if (options.workloadFile) {
    try {
      const workloadHash = sha256(await readFile(options.workloadFile));
      if (workloadHash !== WORKLOAD_SHA256) {
        return failure('workload_changed', `frozen workload hash is ${workloadHash}`);
      }
    } catch (error) {
      return failure('workload_unavailable', `cannot read the frozen workload: ${error.message}`);
    }
  }

  const token = randomUUID();
  const taskIds = {
    a: `bench-${token}-a`,
    b: `bench-${token}-b`,
  };
  const localRoot = await mkdtemp(join(tmpdir(), 'cide-frozen-benchmark-'));
  const sourceFile = join(localRoot, 'transfer.bin');
  await writeFile(sourceFile, BINARY);
  const tasks = {
    a: {
      taskId: taskIds.a,
      root: laneA,
      localDirectory: join(localRoot, 'a'),
      sourceFile,
    },
    b: {
      taskId: taskIds.b,
      root: laneB,
      localDirectory: join(localRoot, 'b'),
      sourceFile,
    },
  };
  await Promise.all([
    mkdir(tasks.a.localDirectory, { recursive: true }),
    mkdir(tasks.b.localDirectory, { recursive: true }),
  ]);
  const context = {
    laneA,
    laneB,
    configPath: options.configPath,
    stateDir: options.stateDir,
    timeoutMs: Number(options.timeoutMs ?? 120_000),
    invoke: options.invoke,
    now: options.now ?? (() => performance.now()),
    log: options.log ?? (() => {}),
    transportExpectations: options.transportExpectations,
    allowAbandonUnknown: options.allowAbandonUnknown,
    operationRecords: [],
    token,
    steps: [],
  };
  const report = {
    schema: 1,
    tool: 'cide',
    workload: 'cide-concurrency-v1',
    workloadSha256: WORKLOAD_SHA256,
    fixtureSha256: SOURCE_HASH,
    transferSha256: BINARY_HASH,
    locale: 'Asia/Shanghai',
    roundsPlanned: ROUNDS,
    taskIds,
    roots: { a: laneA, b: laneB },
    cold: [],
    runs: [],
    pairs: [],
    operations: context.operationRecords,
  };

  try {
    for (const side of ['a', 'b']) {
      context.steps = [];
      const task = tasks[side];
      const startedAtMs = context.now();
      let outcome = 'passed';
      try {
        await executeStep(context, task, 'cold_short',
          callArguments(context, task.taskId, task.root, ['run'], {
            command: `printf 'BENCH_COLD_${side.toUpperCase()}\\n'`,
          }),
          data => {
            assertResult(data.taskId === task.taskId, 'cold task ID was crossed');
            assertResult(data.exitCode === 0 &&
              data.output === `BENCH_COLD_${side.toUpperCase()}\n`,
            'cold output or exit code did not match');
          });
      } catch (error) {
        outcome = error.step?.outcome ?? 'result_unknown';
      }
      report.cold.push({
        taskId: task.taskId,
        root: task.root,
        outcome,
        ms: Math.round(context.now() - startedAtMs),
        steps: context.steps,
      });
      context.log(`cold ${side} ${outcome} ${report.cold.at(-1).ms}ms`);
      if (outcome !== 'passed') break;
    }

    if (report.cold.every(rowSucceeded)) {
      for (let round = 1; round <= ROUNDS; round += 1) {
        report.runs.push(await measureWorkload(context, tasks.a, `single-${round}`));
        context.log(
          `hot single-${round} ${report.runs.at(-1).outcome} ${report.runs.at(-1).ms}ms`,
        );
        if (!rowSucceeded(report.runs.at(-1))) break;
      }
    }

    if (report.runs.length > 0 && report.runs.every(rowSucceeded)) {
      for (let round = 1; round <= ROUNDS; round += 1) {
        const startedAtMs = context.now();
        const settled = await Promise.all([
          measureWorkload(context, tasks.a, `pair-${round}-a`),
          measureWorkload(context, tasks.b, `pair-${round}-b`),
        ]);
        const endedAtMs = context.now();
        const overlap = workloadIntervalsOverlap(settled[0], settled[1]);
        report.pairs.push({
          name: `pair-${round}`,
          outcome: settled.every(rowSucceeded) && overlap
            ? 'passed'
            : overlap ? 'failed' : 'validation_failed',
          overlap,
          ms: Math.round(endedAtMs - startedAtMs),
          a: settled[0],
          b: settled[1],
        });
        context.log(
          `hot pair-${round} ${report.pairs.at(-1).outcome} ` +
          `${report.pairs.at(-1).ms}ms overlap=${overlap}`,
        );
        if (report.pairs.at(-1).outcome !== 'passed') break;
      }
    }
  } finally {
    report.cleanup = {
      tasks: await cleanupTasks(context, Object.values(tasks)),
      localTemporaryDirectoryRemoved: false,
    };
    await rm(localRoot, { recursive: true, force: true });
    report.cleanup.localTemporaryDirectoryRemoved = true;
  }

  report.coldSummary = summarizeSamples(report.cold);
  report.hotSummary = summarizeSamples(report.runs);
  report.pairSummary = summarizeSamples(report.pairs);
  report.notRun = {
    hot: Math.max(0, ROUNDS - report.runs.length),
    pairs: Math.max(0, ROUNDS - report.pairs.length),
  };
  const passed = report.coldSummary.passed === 2 &&
    report.hotSummary.passed === ROUNDS &&
    report.pairSummary.passed === ROUNDS &&
    report.cleanup.tasks.every(task => task.ok) &&
    report.cleanup.localTemporaryDirectoryRemoved;
  return passed ? { ok: true, data: report } : {
    ok: false,
    error: {
      code: 'frozen_benchmark_failed',
      message: 'one or more frozen workload samples or cleanup checks failed',
    },
    data: report,
  };
}

async function writeJson(path, value) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, path);
}

async function main() {
  const { values } = parseArgs({
    options: {
      'lane-a': { type: 'string' },
      'lane-b': { type: 'string' },
      config: { type: 'string' },
      'state-dir': { type: 'string' },
      output: { type: 'string' },
    },
  });
  if (!values['lane-a'] || !values['lane-b']) {
    throw new Error('usage: frozen-benchmark --lane-a <cloud-root> --lane-b <cloud-root>');
  }
  const invoke = createCliAdapter();
  const result = await runFrozenBenchmark({
    laneA: values['lane-a'],
    laneB: values['lane-b'],
    configPath: values.config,
    stateDir: values['state-dir'],
    invoke,
    log: line => process.stderr.write(`${line}\n`),
  });
  if (values.output) await writeJson(resolve(values.output), result);
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exitCode = result.ok ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main();
  } catch (error) {
    process.stdout.write(`${JSON.stringify(failure('frozen_benchmark_usage', error.message))}\n`);
    process.exitCode = 2;
  }
}
