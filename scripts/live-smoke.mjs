#!/usr/bin/env node

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { cloudRootsOverlap, defaultPaths, parseCloudRoot } from '../src/config.mjs';
import { MAX_TIMEOUT_MS, MIN_TIMEOUT_MS } from '../src/limits.mjs';
import { createPuppeteerDriver } from '../src/puppeteer-driver.mjs';
import {
  VERDICT,
  applyTaskTransportEvidence,
  classifyCleanupReadOperation,
  classifyOperation,
  cliCallSucceeded,
  createCliAdapter,
  cleanupTaskWithCli,
  evidenceFromCall,
  hasOperationsOfKind,
  hasUnresolvedOperations,
  transportMatches,
} from './validation/index.mjs';

const TRANSPORT_EXPECTATIONS = Object.freeze({
  cold: 'either',
  hot: 'either',
  expected_failure: 'either',
  file_create: 'bridge',
  file_read: 'bridge',
  file_update: 'bridge',
  file_delete: 'bridge',
  file_success_command: 'either',
  transfer_upload: 'bridge',
  transfer_download: 'bridge',
  cleanup_file_read: 'either',
  cleanup_file_delete: 'either',
});

function failure(code, message, data) {
  return { ok: false, error: { code, message }, ...(data ? { data } : {}) };
}

function globalArguments(options) {
  const arguments_ = [];
  if (options.configPath) arguments_.push('--config', options.configPath);
  if (options.stateDir) arguments_.push('--state-dir', options.stateDir);
  return arguments_;
}

function runArguments(options, taskId, root, command) {
  return [
    'run',
    '--task', taskId,
    '--root', root,
    '--timeout-ms', String(options.timeoutMs),
    '--command', command,
    ...globalArguments(options),
  ];
}

function fileArguments(options, taskId, root, action, details = {}) {
  const arguments_ = [
    'file',
    action,
    '--task', taskId,
    '--root', root,
  ];
  if (details.path !== undefined) arguments_.push('--path', details.path);
  if (details.content !== undefined) arguments_.push('--content', details.content);
  if (details.expectedHash !== undefined) {
    arguments_.push('--expected-hash', details.expectedHash);
  }
  if (details.operationId !== undefined) {
    arguments_.push('--operation-id', details.operationId);
  }
  arguments_.push(...globalArguments(options));
  return arguments_;
}

function transferArguments(options, taskId, root, action, details = {}) {
  const arguments_ = [
    'transfer',
    action,
    '--task', taskId,
    '--root', root,
  ];
  if (details.sources !== undefined) {
    for (const source of details.sources) arguments_.push('--source', source);
  }
  if (details.path !== undefined) arguments_.push('--path', details.path);
  if (details.files !== undefined) {
    for (const path of details.files) arguments_.push('--file', path);
  }
  if (details.destination !== undefined) {
    arguments_.push('--destination', details.destination);
  }
  if (details.operationId !== undefined) {
    arguments_.push('--operation-id', details.operationId);
  }
  arguments_.push('--timeout-ms', String(details.timeoutMs ?? options.timeoutMs));
  arguments_.push(...globalArguments(options));
  return arguments_;
}

function closeArguments(options, taskId, cancel = false) {
  return [
    'task', 'close',
    '--task', taskId,
    ...(cancel ? ['--cancel'] : []),
    ...globalArguments(options),
  ];
}

function recordOperation(
  options,
  metadata,
  side,
  taskId,
  settled,
  classifier = classifyOperation,
) {
  if (!Object.hasOwn(TRANSPORT_EXPECTATIONS, metadata.scenario)) {
    throw new Error(`missing explicit transport expectation for ${metadata.scenario}`);
  }
  const expectedTransport = options.transportExpectations?.[metadata.scenario] ??
    TRANSPORT_EXPECTATIONS[metadata.scenario];
  const call = settled.status === 'fulfilled' ? settled.value : null;
  const verdict = classifier(evidenceFromCall({
    taskId,
    operationId: metadata.operationId,
    kind: metadata.kind,
    call,
    invocationError: settled.status === 'rejected' ? settled.reason : null,
  }));
  const record = {
    scenario: metadata.scenario,
    side,
    expectedTransport,
    ...verdict,
    transportMatches: transportMatches(expectedTransport, verdict.evidence.transport.kind),
  };
  options.operationRecords.push(record);
  return record;
}

function summarize(side, call, taskId, root, expectedOutput) {
  if (!call || call.exitCode !== 0 || !call.reply?.ok) {
    const error = call?.reply?.error;
    const failureError = new Error(
      `${side} run failed${error ? ` (${error.code}): ${error.message}` : ''}`,
    );
    failureError.call = call;
    failureError.side = side;
    failureError.taskId = taskId;
    throw failureError;
  }
  const data = call.reply.data;
  if (data?.taskId !== taskId || data.root !== root || data.exitCode !== 0) {
    throw new Error(`${side} returned inconsistent task, root, or exit code`);
  }
  if (data.status !== 'succeeded' || data.output !== expectedOutput) {
    throw new Error(
      `${side} returned unexpected status or output: ${JSON.stringify({
        status: data.status,
        output: data.output,
        expectedOutput,
      })}`,
    );
  }
  for (const field of ['operationId', 'targetId', 'cwd']) {
    if (typeof data[field] !== 'string' || data[field].length === 0) {
      throw new Error(`${side} did not report ${field}`);
    }
  }
  for (const field of ['tty', 'pid']) {
    if (data[field] !== null &&
        (typeof data[field] !== 'string' || data[field].length === 0)) {
      throw new Error(`${side} reported an invalid ${field}`);
    }
  }
  if (data.cwd !== root) throw new Error(`${side} cwd did not match its root`);
  return {
    operationId: data.operationId,
    targetId: data.targetId,
    tty: data.tty,
    pid: data.pid,
    cwd: data.cwd,
    output: data.output,
    durationMs: data.durationMs,
  };
}

function summarizeFile(side, call, taskId, root, action) {
  if (!call || call.exitCode !== 0 || !call.reply?.ok) {
    const error = call?.reply?.error;
    const failureError = new Error(
      `${side} file ${action} failed${error ? ` (${error.code}): ${error.message}` : ''}`,
    );
    failureError.call = call;
    failureError.side = side;
    failureError.taskId = taskId;
    throw failureError;
  }
  const data = call.reply.data;
  if (data?.taskId !== taskId || data.root !== root || data.status !== 'succeeded') {
    throw new Error(`${side} file ${action} returned inconsistent task, root, or status`);
  }
  for (const field of ['operationId', 'path', 'canonicalPath']) {
    if (typeof data[field] !== 'string' || data[field].length === 0) {
      throw new Error(`${side} file ${action} did not report ${field}`);
    }
  }
  return {
    operationId: data.operationId,
    path: data.path,
    canonicalPath: data.canonicalPath,
    hash: data.hash,
    content: data.content,
    verified: data.verified,
    deleted: data.deleted,
  };
}

function summarizeTransfer(side, call, taskId, root, direction, expectedFiles) {
  if (!call || call.exitCode !== 0 || !call.reply?.ok) {
    const error = call?.reply?.error;
    const failureError = new Error(
      `${side} transfer ${direction} failed${error ? ` (${error.code}): ${error.message}` : ''}`,
    );
    failureError.call = call;
    failureError.side = side;
    failureError.taskId = taskId;
    throw failureError;
  }
  const data = call.reply.data;
  if (data?.taskId !== taskId || data.root !== root ||
      data.status !== 'succeeded' || data.direction !== direction) {
    throw new Error(
      `${side} transfer ${direction} returned inconsistent task, root, status, or direction`,
    );
  }
  for (const field of ['operationId', 'targetId']) {
    if (typeof data[field] !== 'string' || data[field].length === 0) {
      throw new Error(`${side} transfer ${direction} did not report ${field}`);
    }
  }
  if (!Array.isArray(data.files) || data.files.length !== expectedFiles.length) {
    throw new Error(`${side} transfer ${direction} returned an unexpected file count`);
  }
  const files = data.files.map((file, index) => {
    const expected = expectedFiles[index];
    if (file?.path !== expected.path || file.hash !== expected.hash ||
        file.size !== expected.size || file.verified !== true) {
      throw new Error(
        `${side} transfer ${direction} returned a crossed or unverified file receipt`,
      );
    }
    if (expected.canonicalPath !== undefined &&
        file.canonicalPath !== expected.canonicalPath) {
      throw new Error(`${side} transfer ${direction} returned a crossed canonical path`);
    }
    if (expected.destination !== undefined && file.destination !== expected.destination) {
      throw new Error(`${side} transfer ${direction} returned a crossed destination`);
    }
    return {
      path: file.path,
      ...(file.canonicalPath === undefined ? {} : { canonicalPath: file.canonicalPath }),
      ...(file.destination === undefined ? {} : { destination: file.destination }),
      hash: file.hash,
      size: file.size,
      verified: file.verified,
    };
  });
  const totalBytes = files.reduce((total, file) => total + file.size, 0);
  if (data.totalBytes !== totalBytes) {
    throw new Error(`${side} transfer ${direction} returned an inconsistent byte count`);
  }
  return {
    operationId: data.operationId,
    targetId: data.targetId,
    direction,
    files,
    totalBytes,
    durationMs: data.durationMs,
  };
}

async function invokePair(options, argumentsA, argumentsB, metadata, {
  deferTransport = false,
} = {}) {
  if (!metadata?.scenario || !metadata?.kind) {
    throw new Error('every live smoke pair must declare its scenario and operation kind');
  }
  const startedAt = options.now();
  const invoke = arguments_ => Promise.resolve().then(() => options.invoke(arguments_));
  const settled = await Promise.allSettled([
    invoke(argumentsA),
    invoke(argumentsB),
  ]);
  const taskIds = [argumentsA, argumentsB].map(arguments_ =>
    arguments_[arguments_.indexOf('--task') + 1]);
  const records = settled.map((lane, index) => recordOperation(
    options,
    metadata,
    index === 0 ? 'a' : 'b',
    taskIds[index],
    lane,
  ));
  const pair = {
    elapsedMs: Math.round(options.now() - startedAt),
    aCall: settled[0].status === 'fulfilled' ? settled[0].value : null,
    bCall: settled[1].status === 'fulfilled' ? settled[1].value : null,
    aError: settled[0].status === 'rejected'
      ? String(settled[0].reason?.message ?? settled[0].reason)
      : null,
    bError: settled[1].status === 'rejected'
      ? String(settled[1].reason?.message ?? settled[1].reason)
      : null,
    operations: records,
  };
  options.lastSettledPair = pair;
  const unknown = records.filter(record => record.verdict === VERDICT.UNKNOWN);
  if (unknown.length > 0) {
    const error = new Error(unknown.map(record =>
      `${record.side.toUpperCase()} reported ${record.reason}: ` +
      `${record.evidence.errorCode ?? record.evidence.status ?? 'no structured result'}`,
    ).join('; '));
    error.operationVerdicts = records;
    error.pair = pair;
    throw error;
  }
  const transportFailures = records.filter(record => !record.transportMatches);
  if (transportFailures.length > 0 && !deferTransport) {
    const error = new Error(transportFailures.map(record =>
      `${record.side.toUpperCase()} used ${record.evidence.transport.kind}; ` +
      `expected ${record.expectedTransport}`,
    ).join('; '));
    error.operationVerdicts = records;
    error.pair = pair;
    throw error;
  }
  const rejected = settled.findIndex(lane => lane.status === 'rejected');
  if (rejected !== -1) {
    const error = new Error(
      `${rejected === 0 ? 'A' : 'B'} CLI failed: ` +
      `${settled[rejected].reason?.message ?? settled[rejected].reason}`,
    );
    error.operationVerdicts = records;
    error.pair = pair;
    throw error;
  }
  return pair;
}

async function probeTaskTransport(options, taskIds) {
  const ids = new Set(taskIds);
  const hasUnknownTransport = options.operationRecords.some(record =>
    ids.has(record.evidence.taskId) &&
    ['file', 'transfer'].includes(record.evidence.kind) &&
    record.evidence.transport.kind === 'unknown');
  if (!hasUnknownTransport) {
    return { ok: true, probed: false, taskIds: [...ids], applied: 0 };
  }
  let response;
  try {
    response = await options.invoke(
      ['status', ...globalArguments(options)],
      options.timeoutMs + 90_000,
    );
  } catch (error) {
    const probe = {
      ok: false,
      probed: true,
      taskIds: [...ids],
      applied: 0,
      error: error.message,
    };
    options.transportProbes.push(probe);
    return probe;
  }
  if (!cliCallSucceeded(response) ||
      !Array.isArray(response.reply.data?.tasks)) {
    const probe = {
      ok: false,
      probed: true,
      taskIds: [...ids],
      applied: 0,
      error: response?.reply?.error ?? 'task status did not return tasks',
    };
    options.transportProbes.push(probe);
    return probe;
  }
  let applied = 0;
  for (const taskId of ids) {
    const task = response.reply.data.tasks.find(entry => entry.taskId === taskId);
    if (task) applied += applyTaskTransportEvidence(options.operationRecords, task);
  }
  const probe = { ok: true, probed: true, taskIds: [...ids], applied };
  options.transportProbes.push(probe);
  return probe;
}

async function runPair(options, taskIds, round) {
  const pair = await invokePair(
    options,
    runArguments(
      options,
      taskIds.a,
      options.laneA,
      "printf 'CIDE_SMOKE_A\\n'",
    ),
    runArguments(
      options,
      taskIds.b,
      options.laneB,
      "printf 'CIDE_SMOKE_B\\n'",
    ),
    { scenario: round, kind: 'command' },
  );
  let a;
  let b;
  try {
    a = summarize('A', pair.aCall, taskIds.a, options.laneA, 'CIDE_SMOKE_A\n');
    b = summarize('B', pair.bCall, taskIds.b, options.laneB, 'CIDE_SMOKE_B\n');
    if (a.operationId === b.operationId || a.targetId === b.targetId ||
        (a.tty !== null && a.tty === b.tty) ||
        (a.pid !== null && a.pid === b.pid)) {
      throw new Error(`${round} tasks did not receive isolated identities`);
    }
  } catch (error) {
    error.pair = pair;
    throw error;
  }
  return {
    elapsedMs: pair.elapsedMs,
    a,
    b,
  };
}

async function assertPairTransport(options, taskIds, pair) {
  const transportProbe = await probeTaskTransport(options, taskIds);
  const transportFailures = pair.operations.filter(record => !record.transportMatches);
  if (transportFailures.length > 0) {
    const error = new Error(transportFailures.map(record =>
      `${record.side.toUpperCase()} used ${record.evidence.transport.kind}; ` +
      `expected ${record.expectedTransport}`,
    ).join('; '));
    error.operationVerdicts = pair.operations;
    error.pair = pair;
    error.transportProbe = transportProbe;
    throw error;
  }
  return transportProbe;
}

async function runFilePair(options, taskIds, action, details, summarizeResult = true) {
  const forSide = (value, side) =>
    value && typeof value === 'object' && !Array.isArray(value) &&
      Object.hasOwn(value, side)
      ? value[side]
      : value;
  const pair = await invokePair(
    options,
    fileArguments(options, taskIds.a, options.laneA, action, {
      ...details,
      path: forSide(details.path, 'a'),
      content: forSide(details.content, 'a'),
      expectedHash: forSide(details.expectedHash, 'a'),
      operationId: forSide(details.operationId, 'a'),
    }),
    fileArguments(options, taskIds.b, options.laneB, action, {
      ...details,
      path: forSide(details.path, 'b'),
      content: forSide(details.content, 'b'),
      expectedHash: forSide(details.expectedHash, 'b'),
      operationId: forSide(details.operationId, 'b'),
    }),
    { scenario: `file_${action}`, kind: 'file' },
    { deferTransport: true },
  );
  const transportProbe = await assertPairTransport(options, [taskIds.a, taskIds.b], pair);
  if (!summarizeResult) return { ...pair, transportProbe };
  try {
    return {
      elapsedMs: pair.elapsedMs,
      a: summarizeFile('A', pair.aCall, taskIds.a, options.laneA, action),
      b: summarizeFile('B', pair.bCall, taskIds.b, options.laneB, action),
      transportProbe,
    };
  } catch (error) {
    error.pair = pair;
    throw error;
  }
}

async function runExpectedFailurePair(options, taskIds, path, markers) {
  const command = `python3 ${path}`;
  const pair = await invokePair(
    options,
    runArguments(options, taskIds.a, options.laneA, command),
    runArguments(options, taskIds.b, options.laneB, command),
    { scenario: 'expected_failure', kind: 'command' },
  );
  const results = [];
  try {
    for (const [side, call, marker] of [
      ['A', pair.aCall, markers.a],
      ['B', pair.bCall, markers.b],
    ]) {
      if (call.exitCode !== 10 || !call.reply?.ok ||
          call.reply.data?.status !== 'command_failed' ||
          call.reply.data?.exitCode === 0 ||
          !call.reply.data?.output?.includes(marker)) {
        throw new Error(`${side} did not return the expected Python failure`);
      }
      results.push({
        operationId: call.reply.data.operationId,
        exitCode: call.reply.data.exitCode,
        output: call.reply.data.output,
      });
    }
  } catch (error) {
    error.pair = pair;
    throw error;
  }
  return { elapsedMs: pair.elapsedMs, a: results[0], b: results[1] };
}

async function runFileLoop(options, taskIds, runToken) {
  const path = `.cide-smoke-${runToken}.py`;
  const content = {
    a: `raise RuntimeError("CIDE_FILE_FAIL_A_${runToken}")\n`,
    b: `raise RuntimeError("CIDE_FILE_FAIL_B_${runToken}")\n`,
  };
  const corrected = {
    a: `print("CIDE_FILE_OK_A_${runToken}")\n`,
    b: `print("CIDE_FILE_OK_B_${runToken}")\n`,
  };
  const created = await runFilePair(options, taskIds, 'create', { path, content });
  const initialRead = await runFilePair(options, taskIds, 'read', { path });
  if (initialRead.a.content !== content.a || initialRead.b.content !== content.b) {
    throw new Error('initial file reads crossed task content or changed bytes');
  }
  const failure = await runExpectedFailurePair(options, taskIds, path, {
    a: `CIDE_FILE_FAIL_A_${runToken}`,
    b: `CIDE_FILE_FAIL_B_${runToken}`,
  });
  const updated = await runFilePair(options, taskIds, 'update', {
    path,
    content: corrected,
    expectedHash: { a: created.a.hash, b: created.b.hash },
  });
  const correctedRead = await runFilePair(options, taskIds, 'read', { path });
  if (correctedRead.a.content !== corrected.a || correctedRead.b.content !== corrected.b) {
    throw new Error('corrected file reads crossed task content or changed bytes');
  }
  if (correctedRead.a.hash !== updated.a.hash || correctedRead.b.hash !== updated.b.hash) {
    throw new Error('corrected file read hashes did not match the write receipts');
  }
  const successCommand = `python3 ${path}`;
  const success = await invokePair(
    options,
    runArguments(options, taskIds.a, options.laneA, successCommand),
    runArguments(options, taskIds.b, options.laneB, successCommand),
    { scenario: 'file_success_command', kind: 'command' },
  );
  const successA = summarize(
    'A',
    success.aCall,
    taskIds.a,
    options.laneA,
    `CIDE_FILE_OK_A_${runToken}\n`,
  );
  const successB = summarize(
    'B',
    success.bCall,
    taskIds.b,
    options.laneB,
    `CIDE_FILE_OK_B_${runToken}\n`,
  );
  const isolationRead = await runFilePair(options, taskIds, 'read', { path });
  if (isolationRead.a.content !== corrected.a || isolationRead.b.content !== corrected.b) {
    throw new Error('cross-task file isolation was lost before cleanup');
  }
  const deleted = await runFilePair(options, taskIds, 'delete', {
    path,
    expectedHash: { a: updated.a.hash, b: updated.b.hash },
  });
  if (!deleted.a.verified || !deleted.b.verified) {
    throw new Error('file delete was not verified in both lanes');
  }
  return {
    path,
    created,
    initialRead,
    failure,
    updated,
    correctedRead,
    success: { elapsedMs: success.elapsedMs, a: successA, b: successB },
    isolationRead,
    deleted,
  };
}

async function invokeRecorded(
  options,
  metadata,
  side,
  taskId,
  arguments_,
  classifier = classifyOperation,
) {
  let call;
  let invocationError;
  try {
    call = await options.invoke(arguments_);
  } catch (error) {
    invocationError = error;
  }
  const record = recordOperation(
    options,
    metadata,
    side,
    taskId,
    invocationError
      ? { status: 'rejected', reason: invocationError }
      : { status: 'fulfilled', value: call },
    classifier,
  );
  return { call, invocationError, record };
}

async function cleanupArtifacts(options, taskIds, {
  operationKinds,
  paths,
  knownHashes = {},
  label,
}) {
  const entries = await Promise.all([
    ['a', taskIds.a, options.laneA],
    ['b', taskIds.b, options.laneB],
  ].map(async ([side, taskId, root]) => {
    const path = paths[side];
    if (!path) return { side, taskId, status: 'not_present' };
    if (!hasOperationsOfKind(options.operationRecords, taskId, operationKinds)) {
      return {
        side,
        taskId,
        path,
        status: 'not_present',
        reason: `no ${label} operation was recorded`,
      };
    }
    if (hasUnresolvedOperations(options.operationRecords, taskId)) {
      return {
        side,
        taskId,
        path,
        status: 'deferred',
        reason: 'task has an unknown or non-terminal operation',
      };
    }
    try {
      let hash = knownHashes[side];
      let readRecord = null;
      if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) {
        const read = await invokeRecorded(
          options,
          {
            scenario: 'cleanup_file_read',
            kind: 'file',
          },
          side,
          taskId,
          fileArguments(options, taskId, root, 'read', { path }),
          classifyCleanupReadOperation,
        );
        readRecord = read.record;
        if (readRecord.evidence.transport.kind === 'unknown') {
          await probeTaskTransport(options, [taskId]);
        }
        if (readRecord.verdict !== VERDICT.TERMINAL &&
            readRecord.verdict !== VERDICT.KNOWN_REFUSAL) {
          return {
            side,
            taskId,
            path,
            status: 'not_cleaned',
            error: `cleanup read produced ${readRecord.reason}`,
            verdict: readRecord.verdict,
            transportMatches: readRecord.transportMatches,
          };
        }
        if (read.invocationError || !cliCallSucceeded(read.call)) {
          if (read.call?.reply?.error?.code === 'path_not_found') {
            return {
              side,
              taskId,
              path,
              status: 'not_present',
              reason: 'cleanup read proved the file was absent',
              verdict: readRecord.verdict,
              transportMatches: readRecord.transportMatches,
            };
          }
          return {
            side,
            taskId,
            path,
            status: 'not_cleaned',
            error: read.call?.reply?.error ??
              read.invocationError?.message ??
              'read failed without a structured error',
            verdict: readRecord.verdict,
            transportMatches: readRecord.transportMatches,
          };
        }
        if (!readRecord.transportMatches) {
          return {
            side,
            taskId,
            path,
            status: 'not_cleaned',
            error: 'cleanup read used an unobserved transport',
            verdict: readRecord.verdict,
            transportMatches: false,
          };
        }
        hash = read.call.reply.data?.hash;
      }
      if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) {
        return {
          side,
          taskId,
          path,
          status: 'not_cleaned',
          error: 'read did not return a SHA-256',
          ...(readRecord ? { verdict: readRecord.verdict } : {}),
        };
      }
      const deleted = await invokeRecorded(options, {
        scenario: 'cleanup_file_delete',
        kind: 'file',
      }, side, taskId, fileArguments(
        options,
        taskId,
        root,
        'delete',
        { path, expectedHash: hash },
      ));
      if (deleted.record.evidence.transport.kind === 'unknown') {
        await probeTaskTransport(options, [taskId]);
      }
      const verified = cliCallSucceeded(deleted.call) &&
        deleted.call.reply.data?.verified === true &&
        deleted.record.verdict === VERDICT.TERMINAL &&
        deleted.record.transportMatches;
      return {
        side,
        taskId,
        path,
        status: verified ? 'deleted' : 'not_cleaned',
        ...(deleted.call?.reply?.error
          ? { error: deleted.call.reply.error }
          : deleted.invocationError
            ? { error: deleted.invocationError.message }
            : {}),
        verdict: deleted.record.verdict,
        transportMatches: deleted.record.transportMatches,
        ...(readRecord ? { readVerdict: readRecord.verdict } : {}),
      };
    } catch (error) {
      return {
        side,
        taskId,
        path,
        status: 'not_cleaned',
        error: error.message,
      };
    }
  }));
  return {
    ok: entries.every(entry =>
      entry.status !== 'not_cleaned' &&
      entry.status !== 'deferred' &&
      entry.transportMatches !== false &&
      entry.verdict !== VERDICT.UNKNOWN),
    entries,
  };
}

async function runTransferLoop(options, taskIds, runToken) {
  const localRoot = await mkdtemp(join(tmpdir(), 'cide-live-transfer-'));
  const local = {
    a: {
      sourceDirectory: join(localRoot, 'source-a'),
      downloadDirectory: join(localRoot, 'download-a'),
      path: `.cide-transfer-${runToken}-a.bin`,
    },
    b: {
      sourceDirectory: join(localRoot, 'source-b'),
      downloadDirectory: join(localRoot, 'download-b'),
      path: `.cide-transfer-${runToken}-b.bin`,
    },
  };
  for (const side of ['a', 'b']) {
    await mkdir(local[side].sourceDirectory);
    await mkdir(local[side].downloadDirectory);
    local[side].source = join(local[side].sourceDirectory, basename(local[side].path));
    local[side].destination = join(local[side].downloadDirectory, basename(local[side].path));
  }
  const content = {
    a: randomBytes(64 * 1024 + 509),
    b: randomBytes(64 * 1024 + 777),
  };
  content.a.write(`CIDE_TRANSFER_A_${runToken}`, 0, 'utf8');
  content.b.write(`CIDE_TRANSFER_B_${runToken}`, 0, 'utf8');
  const hash = {
    a: createHash('sha256').update(content.a).digest('hex'),
    b: createHash('sha256').update(content.b).digest('hex'),
  };
  await Promise.all([
    writeFile(local.a.source, content.a),
    writeFile(local.b.source, content.b),
  ]);

  const paths = { a: local.a.path, b: local.b.path };
  const uploadedHashes = {};
  let cleanup = null;
  try {
    const uploadPair = await invokePair(
      options,
      transferArguments(options, taskIds.a, options.laneA, 'upload', {
        sources: [local.a.source],
        path: '.',
      }),
      transferArguments(options, taskIds.b, options.laneB, 'upload', {
        sources: [local.b.source],
        path: '.',
      }),
      { scenario: 'transfer_upload', kind: 'transfer' },
      { deferTransport: true },
    );
    const uploadProbe = await assertPairTransport(options, [taskIds.a, taskIds.b], uploadPair);
    const upload = {
      elapsedMs: uploadPair.elapsedMs,
      a: summarizeTransfer(
        'A',
        uploadPair.aCall,
        taskIds.a,
        options.laneA,
        'upload',
        [{
          path: local.a.path,
          canonicalPath: `${options.laneA}/${local.a.path}`,
          hash: hash.a,
          size: content.a.length,
        }],
      ),
      b: summarizeTransfer(
        'B',
        uploadPair.bCall,
        taskIds.b,
        options.laneB,
        'upload',
        [{
          path: local.b.path,
          canonicalPath: `${options.laneB}/${local.b.path}`,
          hash: hash.b,
          size: content.b.length,
        }],
      ),
    };
    uploadedHashes.a = upload.a.files[0].hash;
    uploadedHashes.b = upload.b.files[0].hash;

    const downloadPair = await invokePair(
      options,
      transferArguments(options, taskIds.a, options.laneA, 'download', {
        files: [local.a.path],
        destination: local.a.downloadDirectory,
      }),
      transferArguments(options, taskIds.b, options.laneB, 'download', {
        files: [local.b.path],
        destination: local.b.downloadDirectory,
      }),
      { scenario: 'transfer_download', kind: 'transfer' },
      { deferTransport: true },
    );
    const downloadProbe = await assertPairTransport(options, [taskIds.a, taskIds.b], downloadPair);
    const download = {
      elapsedMs: downloadPair.elapsedMs,
      a: summarizeTransfer(
        'A',
        downloadPair.aCall,
        taskIds.a,
        options.laneA,
        'download',
        [{
          path: local.a.path,
          destination: local.a.destination,
          hash: hash.a,
          size: content.a.length,
        }],
      ),
      b: summarizeTransfer(
        'B',
        downloadPair.bCall,
        taskIds.b,
        options.laneB,
        'download',
        [{
          path: local.b.path,
          destination: local.b.destination,
          hash: hash.b,
          size: content.b.length,
        }],
      ),
    };

    if (upload.a.operationId === upload.b.operationId ||
        upload.a.targetId === upload.b.targetId ||
        upload.a.targetId !== download.a.targetId ||
        upload.b.targetId !== download.b.targetId) {
      throw new Error(
        `A/B transfer identities were crossed or not stable within a task: ${JSON.stringify({
          upload: {
            a: { operationId: upload.a.operationId, targetId: upload.a.targetId },
            b: { operationId: upload.b.operationId, targetId: upload.b.targetId },
          },
          download: {
            a: { operationId: download.a.operationId, targetId: download.a.targetId },
            b: { operationId: download.b.operationId, targetId: download.b.targetId },
          },
        })}`,
      );
    }
    const operationIds = [
      upload.a.operationId,
      upload.b.operationId,
      download.a.operationId,
      download.b.operationId,
    ];
    if (new Set(operationIds).size !== operationIds.length) {
      throw new Error('transfer operation IDs were reused across directions or tasks');
    }

    const downloaded = {
      a: await readFile(local.a.destination),
      b: await readFile(local.b.destination),
    };
    if (!downloaded.a.equals(content.a) || !downloaded.b.equals(content.b)) {
      throw new Error('downloaded bytes did not match the task-specific local source');
    }

    cleanup = await cleanupArtifacts(options, taskIds, {
      operationKinds: ['transfer'],
      paths,
      knownHashes: uploadedHashes,
      label: 'transfer',
    });
    if (!cleanup.ok) {
      throw new Error('one or more remote transfer files were not cleaned');
    }
    return {
      bytesPerTask: content.a.length,
      upload,
      download,
      transportProbes: { upload: uploadProbe, download: downloadProbe },
      hashes: { a: hash.a, b: hash.b },
      localBytesEqual: true,
      cleanup,
    };
  } catch (error) {
    cleanup ??= await cleanupArtifacts(options, taskIds, {
      operationKinds: ['transfer'],
      paths,
      knownHashes: uploadedHashes,
      label: 'transfer',
    });
    if (error && typeof error === 'object') error.transferCleanup = cleanup;
    throw error;
  } finally {
    await rm(localRoot, { recursive: true, force: true });
  }
}

async function cleanupTask(options, side, taskId, root) {
  const verdicts = options.operationRecords.filter(record =>
    record.evidence.taskId === taskId);
  const execution = await cleanupTaskWithCli({
    taskId,
    verdicts,
    invoke: options.invoke,
    closeArguments: (cleanupTaskId, cancel) =>
      closeArguments(options, cleanupTaskId, cancel),
    inspectArguments: ({ operationId, kind }) => kind === 'file'
      ? fileArguments(options, taskId, root, 'check', { operationId })
      : transferArguments(options, taskId, root, 'check', { operationId }),
    statusArguments: () => ['status', ...globalArguments(options)],
    allowAbandonUnknown: options.allowAbandonUnknown === true,
  });
  options.operationRecords.push(...execution.operations);
  return { side, ...execution };
}

async function cleanupTasks(options, taskIds) {
  const tasks = await Promise.all([
    cleanupTask(options, 'a', taskIds.a, options.laneA),
    cleanupTask(options, 'b', taskIds.b, options.laneB),
  ]);
  return {
    ok: tasks.every(task => task.ok),
    tasks,
  };
}

function preflightError(error, fallbackCode) {
  return {
    code: typeof error?.code === 'string' ? error.code : fallbackCode,
    message: error?.message ?? String(error),
  };
}

export async function runLivePreflight({
  laneA,
  configPath,
  createDriver = createPuppeteerDriver,
}) {
  let root;
  try {
    root = parseCloudRoot(laneA);
  } catch {
    return failure('invalid_lanes', 'laneA must be a normalized absolute cloud directory');
  }
  if (typeof configPath !== 'string' || configPath.length === 0) {
    return failure('invalid_config', 'live preflight requires an CIDE config path');
  }

  let driver;
  try {
    driver = await createDriver({ configPath });
  } catch (error) {
    return failure('preflight_driver_unavailable', preflightError(error, 'driver_error').message);
  }

  const taskId = `live-preflight-${randomUUID()}`;
  let ready = null;
  let primaryError = null;
  try {
    ready = await driver.ensureTask({
      taskId,
      root,
      requiresTerminal: true,
    });
    if (ready?.taskId !== taskId ||
        ready.root !== root ||
        typeof ready.targetId !== 'string' ||
        ready.targetId.length === 0) {
      primaryError = {
        code: 'preflight_incomplete',
        message: 'task preparation did not return the task and target identity',
      };
    }
  } catch (error) {
    primaryError = preflightError(error, 'preflight_failed');
  }

  let close = null;
  let closeError = null;
  try {
    close = await driver.closeTask(taskId);
    if (!['closed', 'already_closed', 'not_found'].includes(close?.status)) {
      closeError = {
        code: 'target_close_failed',
        message: `unexpected preflight task close status: ${close?.status ?? 'missing'}`,
      };
    }
  } catch (error) {
    closeError = preflightError(error, 'target_close_failed');
  }

  let driverCloseError = null;
  try {
    await driver.close();
  } catch (error) {
    driverCloseError = preflightError(error, 'driver_close_failed');
  }

  const cleanup = {
    ok: closeError === null && driverCloseError === null,
    task: closeError
      ? { ok: false, error: closeError }
      : {
          ok: true,
          status: close?.status,
          ...(close?.targetId ? { targetId: close.targetId } : {}),
        },
    driver: driverCloseError
      ? { ok: false, error: driverCloseError }
      : { ok: true },
  };
  const identity = {
    taskId,
    root,
    ...(ready?.targetId ? { targetId: ready.targetId } : {}),
    ...(ready?.profileId ? { profileId: ready.profileId } : {}),
    ...(ready?.bridgeInstanceId
      ? { bridgeInstanceId: ready.bridgeInstanceId }
      : {}),
    tty: ready?.tty ?? null,
    pid: ready?.pid ?? null,
  };
  if (!cleanup.ok) {
    return failure(
      'preflight_cleanup_failed',
      'live preflight could not clean up its task or browser connection',
      {
        status: 'cleanup_failed',
        ...identity,
        ...(primaryError ? { primaryError } : {}),
        cleanup,
      },
    );
  }
  if (primaryError) {
    return failure(
      primaryError.code,
      primaryError.message,
      {
        status: 'not_ready',
        ...identity,
        cleanup,
      },
    );
  }
  return {
    ok: true,
    data: {
      status: 'ready',
      ...identity,
      cleanup,
    },
  };
}

export async function runLiveSmoke(options) {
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

  const runToken = randomUUID();
  const taskIds = { a: `live-${runToken}-a`, b: `live-${runToken}-b` };

  const timeoutMs = Number(options.timeoutMs ?? 120_000);
  if (!Number.isFinite(timeoutMs) || timeoutMs < MIN_TIMEOUT_MS || timeoutMs > MAX_TIMEOUT_MS) {
    return failure('invalid_timeout', 'timeoutMs is outside the supported CIDE range');
  }
  const normalized = {
    laneA,
    laneB,
    timeoutMs,
    configPath: options.configPath,
    stateDir: options.stateDir,
    invoke: options.invoke,
    now: options.now ?? (() => performance.now()),
    operationRecords: [],
    transportProbes: [],
    transportExpectations: options.transportExpectations,
    allowAbandonUnknown: options.allowAbandonUnknown,
  };

  let outcome;
  let fileLoop = null;
  let transferLoop = null;
  let fileCleanup = null;
  let transferCleanup = null;
  let partialPair = null;
  const smokePath = `.cide-smoke-${runToken}.py`;
  try {
    const cold = await runPair(normalized, taskIds, 'cold');
    const hot = await runPair(normalized, taskIds, 'hot');
    fileLoop = await runFileLoop(normalized, taskIds, runToken);
    transferLoop = await runTransferLoop(normalized, taskIds, runToken);
    const operationIds = [
      cold.a.operationId,
      cold.b.operationId,
      hot.a.operationId,
      hot.b.operationId,
    ];
    if (new Set(operationIds).size !== operationIds.length) {
      throw new Error('operation IDs were reused across runs');
    }
    if (cold.a.targetId !== hot.a.targetId || cold.b.targetId !== hot.b.targetId ||
        (cold.a.tty !== null && cold.a.tty !== hot.a.tty) ||
        (cold.b.tty !== null && cold.b.tty !== hot.b.tty) ||
        (cold.a.pid !== null && cold.a.pid !== hot.a.pid) ||
        (cold.b.pid !== null && cold.b.pid !== hot.b.pid)) {
      throw new Error('task identity changed between cold and hot runs');
    }
    outcome = {
      ok: true,
      data: {
        taskIds,
        roots: { a: laneA, b: laneB },
        cold,
        hot,
        fileLoop,
        transferLoop,
        operations: normalized.operationRecords,
        transportProbes: normalized.transportProbes,
      },
    };
  } catch (error) {
    transferCleanup = error.transferCleanup ?? null;
    partialPair = error.pair ?? normalized.lastSettledPair ?? null;
    fileCleanup = await cleanupArtifacts(normalized, taskIds, {
      operationKinds: ['file'],
      paths: { a: smokePath, b: smokePath },
      label: 'file',
    });
    outcome = failure('live_smoke_failed', error.message);
  }

  const cleanup = await cleanupTasks(normalized, taskIds);
  if (!outcome.ok) {
    return {
      ...outcome,
      data: {
        ...outcome.data,
        fileLoop,
        transferLoop,
        fileCleanup,
        transferCleanup,
        partialPair,
        operations: normalized.operationRecords,
        transportProbes: normalized.transportProbes,
        cleanup,
      },
    };
  }
  if (!cleanup.ok) {
    return {
      ok: false,
      error: { code: 'live_smoke_cleanup_failed', message: 'one or more smoke tasks did not close' },
      data: { ...outcome.data, cleanup },
    };
  }
  return { ...outcome, data: { ...outcome.data, cleanup } };
}

async function main() {
  const { values } = parseArgs({
    options: {
      'lane-a': { type: 'string' },
      'lane-b': { type: 'string' },
      config: { type: 'string' },
      'state-dir': { type: 'string' },
      'timeout-ms': { type: 'string' },
      preflight: { type: 'boolean' },
    },
  });
  if (values.preflight) {
    if (!values['lane-a']) {
      throw new Error(
        'usage: live-smoke --preflight --lane-a <cloud-root> [--config <config>]',
      );
    }
    const result = await runLivePreflight({
      laneA: values['lane-a'],
      configPath: values.config ?? defaultPaths().config,
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    process.exitCode = result.ok ? 0 : 1;
    return;
  }
  if (!values['lane-a'] || !values['lane-b']) {
    throw new Error('usage: live-smoke --lane-a <cloud-root> --lane-b <cloud-root>');
  }
  const timeoutMs = Number(values['timeout-ms'] ?? 120_000);
  const invoke = createCliAdapter();
  const result = await runLiveSmoke({
    laneA: values['lane-a'],
    laneB: values['lane-b'],
    configPath: values.config,
    stateDir: values['state-dir'],
    timeoutMs,
    invoke: arguments_ => invoke(arguments_, timeoutMs + 90_000),
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exitCode = result.ok ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main();
  } catch (error) {
    process.stdout.write(`${JSON.stringify(failure('live_smoke_usage', error.message))}\n`);
    process.exitCode = 2;
  }
}
