#!/usr/bin/env node

import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import puppeteer from 'puppeteer-core';
import { requestWorker } from '../src/client.mjs';
import { parseCloudRoot, readConfig, resolveProfileEndpoint } from '../src/config.mjs';
import { createPuppeteerDriver } from '../src/puppeteer-driver.mjs';
import { createWorker } from '../src/worker.mjs';
import {
  VERDICT,
  applyTaskTransportEvidence,
  classifyInspectionOperation,
  classifyOperation,
  executeCleanupPlan,
  planCleanup,
  successfulTaskCloseReceipt,
  transportMatches,
} from './validation/index.mjs';

const RECOVERY_TRANSPORT_EXPECTATIONS = Object.freeze({
  job_start: 'bridge',
  file_create: 'bridge',
  file_check: 'bridge',
  job_cancel: 'bridge',
  job_status: 'bridge',
  job_log: 'bridge',
  read_before_loss: 'bridge',
  run_after_recovery: 'bridge',
  replacement_terminal: 'xterm',
  file_read_before_cleanup: 'bridge',
  file_delete: 'bridge',
});

function failure(code, message, data) {
  return { ok: false, error: { code, message }, ...(data ? { data } : {}) };
}

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

async function closeTarget(endpoint, targetId) {
  const browser = await puppeteer.connect({
    browserWSEndpoint: endpoint,
    defaultViewport: null,
  });
  try {
    const cdp = await browser.target().createCDPSession();
    const result = await cdp.send('Target.closeTarget', { targetId });
    if (result.success !== true) throw new Error(`Chrome refused to close ${targetId}`);
  } finally {
    await browser.disconnect();
  }
}

async function pageTargets(endpoint) {
  const browser = await puppeteer.connect({
    browserWSEndpoint: endpoint,
    defaultViewport: null,
  });
  try {
    const cdp = await browser.target().createCDPSession();
    const { targetInfos } = await cdp.send('Target.getTargets');
    return targetInfos
      .filter(target => target.type === 'page')
      .map(target => target.targetId);
  } finally {
    await browser.disconnect();
  }
}

export async function cleanupRecoveryOwnership({
  socketPath,
  endpoint,
  taskIds,
  ownedTargetIds,
  taskTargets = {},
  operationVerdicts = [],
  worker,
  requestTaskClose = requestWorker,
  listPageTargets = pageTargets,
  closeOwnedTarget = closeTarget,
  inspectUnknown,
  waitForTask,
  allowAbandonUnknown = false,
  ownsTask = true,
}) {
  const taskCleanup = [];
  if (worker) {
    for (const taskId of taskIds) {
      const plan = planCleanup(
        operationVerdicts.filter(verdict =>
          verdict.evidence?.taskId === taskId),
        {
          taskId,
          ownsTask,
          capabilities: {
            inspect: typeof inspectUnknown === 'function',
            cancel: true,
          },
          allowAbandonUnknown,
        },
      );
      const execution = await executeCleanupPlan(plan, async step => {
        if (step.action === 'close' || step.action === 'cancel') {
          const response = await requestTaskClose(socketPath, {
            op: 'task.close',
            taskId,
            ...(step.action === 'cancel' ? { cancel: true } : {}),
          });
          const status = response?.data?.status;
          const explicitSuccess = successfulTaskCloseReceipt(response);
          return {
            ok: explicitSuccess,
            status: status ?? 'unknown',
            receipt: response,
            ...(explicitSuccess ? {} : {
              error: response?.error?.code ?? 'task close receipt was not explicit success',
            }),
          };
        }
        if (step.action === 'inspect' && typeof inspectUnknown === 'function') {
          return inspectUnknown({ taskId, step });
        }
        if (step.action === 'wait' && typeof waitForTask === 'function') {
          return waitForTask({ taskId, step });
        }
        return { ok: false, error: `unsupported recovery cleanup action ${step.action}` };
      });
      taskCleanup.push({ taskId, plan, ...execution });
    }
  }
  let workerCloseError = null;
  if (worker) {
    try {
      await worker.close();
    } catch (error) {
      workerCloseError = error.message;
    }
  }

  const owned = new Set(ownedTargetIds);
  const preservedOwnedTargets = new Set();
  for (const cleanup of taskCleanup) {
    if (cleanup.ok) continue;
    const targetId = taskTargets[cleanup.taskId];
    if (targetId) preservedOwnedTargets.add(targetId);
  }
  const closedTargets = [];
  let remainingTargetIds = [];
  let targetCleanupError = null;
  try {
    const before = await listPageTargets(endpoint);
    for (const targetId of before) {
      if (!owned.has(targetId) || preservedOwnedTargets.has(targetId)) continue;
      await closeOwnedTarget(endpoint, targetId);
      closedTargets.push(targetId);
    }
    remainingTargetIds = await listPageTargets(endpoint);
    const remainingOwnedTargetIds = remainingTargetIds.filter(targetId =>
      owned.has(targetId));
    const unexpectedRemainingTargetIds = remainingOwnedTargetIds.filter(targetId =>
      !preservedOwnedTargets.has(targetId));
    if (unexpectedRemainingTargetIds.length > 0) {
      throw new Error(
        `recovery cleanup left owned targets open: ${unexpectedRemainingTargetIds.join(', ')}`,
      );
    }
  } catch (error) {
    targetCleanupError = error.message;
    remainingTargetIds = await listPageTargets(endpoint).catch(() => []);
  }
  return {
    ok: taskCleanup.every(cleanup => cleanup.ok) &&
      workerCloseError === null &&
      targetCleanupError === null,
    tasks: taskCleanup,
    closedTasks: taskCleanup.flatMap(cleanup =>
      cleanup.steps
        .filter(step =>
          step.status === 'succeeded' &&
          (step.action === 'close' || step.action === 'cancel'))
        .map(step => ({
          taskId: cleanup.taskId,
          action: step.action,
          status: step.result?.status ?? 'unknown',
        }))),
    workerCloseError,
    targetCleanupError,
    closedTargets,
    preservedOwnedTargets: [...preservedOwnedTargets],
    remainingTargetIds,
  };
}

export async function runRecoverySmoke({
  laneA,
  laneB,
  configPath,
}) {
  let rootA;
  let rootB;
  try {
    rootA = parseCloudRoot(laneA);
    rootB = parseCloudRoot(laneB);
  } catch {
    return failure('invalid_lanes', 'laneA and laneB must be absolute normalized cloud directories');
  }
  if (rootA === rootB) {
    return failure('invalid_lanes', 'laneA and laneB must be different cloud directories');
  }

  const config = await readConfig(configPath);
  const endpoint = await resolveProfileEndpoint(config.profiles[0].path);
  const directory = await mkdtemp(join(tmpdir(), 'cide-recovery-smoke-'));
  const socketPath = join(directory, 'worker.sock');
  const runToken = randomUUID();
  const taskId = { a: `recover-${runToken}-a`, b: `recover-${runToken}-b` };
  const path = `.cide-recovery-${runToken}.txt`;
  const content = `CIDE_RECOVERY_WRITE_${runToken}\n`;
  const preexistingPages = await pageTargets(endpoint);

  const firstDriver = createPuppeteerDriver({ configPath });
  let injectedReceipts = 0;
  const injectingDriver = {
    ...firstDriver,
    async fileOperation(request) {
      const result = await firstDriver.fileOperation(request);
      if (request.taskId === taskId.a && request.action === 'create' &&
          request.path === path) {
        injectedReceipts += 1;
        const error = new Error('controlled loss of the committed write receipt');
        error.code = 'submission_unknown';
        error.retryable = false;
        error.operationId = request.operationId;
        throw error;
      }
      return result;
    },
  };

  let background;
  let unknown;
  let aState;
  let bState;
  let firstWorker;
  let recoveredWorker;
  let recoveredDriver;
  let recoveredA;
  let recoveryReplacementTargetId;
  let result;
  let cleanup;
  let cleanupError;
  const operations = [];
  const effectiveCleanupVerdicts = new Map();
  const ownedRecoveryTargets = new Set();
  const transportForTask = task => task
    ? {
        ...(typeof task.tty === 'string' && Number.isInteger(task.pid)
          ? { kind: 'xterm' }
          : {}),
        targetId: task.targetId,
        tty: task.tty,
        pid: task.pid,
        bridgeInstanceId: task.bridgeInstanceId,
      }
    : undefined;
  const backgroundTransport = (task, response) => {
    const bridgeInstanceId = response?.data?.bridgeInstanceId ??
      task?.bridgeInstanceId;
    if (typeof bridgeInstanceId !== 'string' || bridgeInstanceId.length === 0) {
      return undefined;
    }
    return {
      kind: 'bridge',
      targetId: response?.data?.targetId ?? task?.targetId,
      bridgeInstanceId,
      ...(Number.isInteger(response?.data?.processId)
        ? { processId: response.data.processId }
        : {}),
    };
  };
  // job.logs carries no task, target, or Bridge identity; the same operation's
  // recorded job_start transport is the only proof of the path that served it.
  const jobTransportFor = operationId => {
    const start = operations.find(entry =>
      entry.operation === 'job_start' &&
      entry.evidence?.operationId === operationId);
    const transport = start?.evidence?.transport;
    if (transport?.kind !== 'bridge') return undefined;
    return {
      kind: 'bridge',
      targetId: transport.targetId,
      bridgeInstanceId: transport.bridgeInstanceId,
      processId: transport.processId,
    };
  };
  const observeOperation = ({
    operation,
    taskId,
    operationId,
    kind,
    response,
    status,
    transport,
    effective = true,
    resolutionStatus,
  }) => {
    if (!Object.hasOwn(RECOVERY_TRANSPORT_EXPECTATIONS, operation)) {
      throw new Error(`missing explicit transport expectation for ${operation}`);
    }
    const expectedTransport = RECOVERY_TRANSPORT_EXPECTATIONS[operation];
    const verdict = classifyOperation({
      taskId,
      operationId,
      kind,
      ok: response?.ok,
      status: status ?? response?.data?.status,
      errorCode: response?.error?.code,
      errorDetails: response?.error?.details,
      proofSource: 'in-process',
      transport: transport ?? {
        targetId: response?.data?.targetId,
        tty: response?.data?.tty,
        pid: response?.data?.pid,
        bridgeInstanceId: response?.data?.bridgeInstanceId,
        processId: response?.data?.processId,
      },
    });
    const record = {
      operation,
      expectedTransport,
      ...verdict,
      transportMatches: transportMatches(
        expectedTransport,
        verdict.evidence.transport.kind,
      ),
      ...(resolutionStatus ? { resolutionStatus } : {}),
    };
    operations.push(record);
    if (effective) {
      const effectiveOperationId = operationId ?? verdict.evidence.operationId;
      effectiveCleanupVerdicts.set(`${taskId}:${effectiveOperationId}`, record);
    }
    return record;
  };
  const observeResult = ({
    operation,
    taskId,
    operationId,
    kind,
    result,
    error,
    transport,
    successStatus,
    resolutionStatus,
    effective = true,
  }) => {
    const response = error
      ? {
          ok: false,
          error: {
            code: error.code ?? 'worker_error',
            message: error.message,
            ...(error.operationId ? { operationId: error.operationId } : {}),
            ...(error.details ? { details: error.details } : {}),
          },
        }
      : result;
    return observeOperation({
      operation,
      taskId,
      operationId: operationId ??
        response?.data?.operationId ??
        response?.error?.operationId,
      kind,
      response,
      status: response?.ok ? successStatus : undefined,
      transport,
      resolutionStatus: response?.ok ? resolutionStatus : undefined,
      effective,
    });
  };
  const evidence = {
    taskIds: taskId,
    roots: { a: rootA, b: rootB },
    originalTargets: {},
    operations,
  };
  try {
    aState = await firstDriver.ensureTask({
      taskId: taskId.a,
      root: rootA,
      requiresTerminal: false,
    });
    evidence.originalTargets.a = aState.targetId;
    ownedRecoveryTargets.add(aState.targetId);
    bState = await firstDriver.ensureTask({
      taskId: taskId.b,
      root: rootB,
      requiresTerminal: false,
    });
    evidence.originalTargets.b = bState.targetId;
    ownedRecoveryTargets.add(bState.targetId);
    firstWorker = await createWorker({
      driver: injectingDriver,
      socketPath,
    });

    let backgroundError;
    try {
      background = await requestWorker(socketPath, {
        op: 'run',
        taskId: taskId.b,
        root: rootB,
        command: `printf 'CIDE_RECOVERY_B_STARTED\\n'; sleep 120; printf 'CIDE_RECOVERY_B\\n'`,
        timeoutMs: 180_000,
        background: true,
      });
    } catch (error) {
      backgroundError = error;
    }
    observeResult({
      operation: 'job_start',
      taskId: taskId.b,
      kind: 'background',
      result: background,
      error: backgroundError,
    });
    if (backgroundError ||
        !background.ok ||
        background.data?.status !== 'running') {
      throw new Error(`B background start failed: ${JSON.stringify(background)}`);
    }

    let unknownError;
    try {
      unknown = await requestWorker(socketPath, {
        op: 'file.create',
        taskId: taskId.a,
        root: rootA,
        path,
        content,
      });
    } catch (error) {
      unknownError = error;
    }
    let writeTaskState;
    try {
      const writeStatus = await requestWorker(socketPath, { op: 'status' });
      writeTaskState = writeStatus.data?.tasks?.find(task =>
        task.taskId === taskId.a);
    } catch {}
    observeResult({
      operation: 'file_create',
      taskId: taskId.a,
      kind: 'file',
      result: unknown,
      error: unknownError,
      transport: transportForTask(writeTaskState ?? aState),
    });
    if (unknownError ||
        unknown.ok ||
        unknown.error?.code !== 'submission_unknown' ||
        injectedReceipts !== 1) {
      throw new Error(`A receipt-loss injection failed: ${JSON.stringify(unknown)}`);
    }
    const readBeforeLossOperationId = `probe-${runToken}`;
    let readBeforeLoss;
    let readBeforeLossError;
    try {
      readBeforeLoss = await firstDriver.fileOperation({
        taskId: taskId.a,
        root: rootA,
        operationId: readBeforeLossOperationId,
        action: 'read',
        path,
        offset: 0,
        maxBytes: 32 * 1024,
      });
    } catch (error) {
      readBeforeLossError = error;
    }
    let readTaskState;
    try {
      const readStatus = await requestWorker(socketPath, { op: 'status' });
      readTaskState = readStatus.data?.tasks?.find(task =>
        task.taskId === taskId.a);
    } catch {}
    observeResult({
      operation: 'read_before_loss',
      taskId: taskId.a,
      operationId: readBeforeLossOperationId,
      kind: 'file',
      result: readBeforeLoss
        ? { ok: true, data: readBeforeLoss }
        : undefined,
      error: readBeforeLossError,
      transport: transportForTask(readTaskState ?? writeTaskState ?? aState),
      successStatus: 'succeeded',
    });
    if (readBeforeLossError ||
        readBeforeLoss.contentBase64 !== Buffer.from(content).toString('base64') ||
        readBeforeLoss.hash !== sha256(content)) {
      throw new Error('the injected write did not reach the cloud disk unchanged');
    }

    await firstWorker.close();
    if ((await pageTargets(endpoint)).includes(aState.targetId)) {
      await closeTarget(endpoint, aState.targetId);
    }
    const afterClosePages = await pageTargets(endpoint);
    if (afterClosePages.includes(aState.targetId) ||
        !afterClosePages.includes(bState.targetId)) {
      throw new Error('target fault injection did not remain scoped to A');
    }

    recoveredDriver = createPuppeteerDriver({ configPath });
    recoveredWorker = await createWorker({
      driver: recoveredDriver,
      socketPath,
    });
    let checked;
    let checkedError;
    try {
      checked = await requestWorker(socketPath, {
        op: 'file.check',
        taskId: taskId.a,
        root: rootA,
        operationId: unknown.error.operationId,
      });
    } catch (error) {
      checkedError = error;
    }
    let afterRecoveryStatus;
    let afterRecoveryStatusError;
    try {
      afterRecoveryStatus = await requestWorker(socketPath, { op: 'status' });
    } catch (error) {
      afterRecoveryStatusError = error;
    }
    recoveredA = afterRecoveryStatus?.data?.tasks?.find(task =>
      task.taskId === taskId.a);
    if (recoveredA?.targetId) ownedRecoveryTargets.add(recoveredA.targetId);
    recoveryReplacementTargetId = recoveredA?.targetId;
    const observedB = afterRecoveryStatus?.data?.tasks?.find(task =>
      task.taskId === taskId.b);
    observeResult({
      operation: 'file_check',
      taskId: taskId.a,
      operationId: unknown.error.operationId,
      kind: 'file',
      result: checked?.ok ? { ok: true, data: checked.data } : checked,
      error: checkedError,
      transport: transportForTask(recoveredA),
      successStatus: checked?.ok &&
        ['verified_applied', 'verified_not_applied'].includes(checked.data?.status)
        ? 'succeeded'
        : 'unknown',
      resolutionStatus: checked?.data?.status,
    });
    if (checkedError ||
        !checked.ok ||
        checked.data?.status !== 'verified_applied') {
      throw new Error(`A disk recovery did not prove the write: ${JSON.stringify(checked)}`);
    }
    if (afterRecoveryStatusError ||
        !recoveredA ||
        recoveredA.targetId === aState.targetId ||
        observedB?.targetId !== bState.targetId) {
      throw new Error(`replacement target isolation failed: ${JSON.stringify(afterRecoveryStatus)}`);
    }

    const firstBStatus = await requestWorker(socketPath, {
      op: 'job.status',
      taskId: taskId.b,
      root: rootB,
      operationId: background.data.operationId,
    });
    observeResult({
      operation: 'job_status',
      taskId: taskId.b,
      operationId: background.data.operationId,
      kind: 'background',
      result: firstBStatus,
      transport: backgroundTransport(observedB, firstBStatus),
      successStatus: firstBStatus.ok ? firstBStatus.data?.status : undefined,
    });
    if (!firstBStatus.ok || firstBStatus.data?.status !== 'running') {
      throw new Error(`B was lost while A recovered: ${JSON.stringify(firstBStatus)}`);
    }
    const runningLogs = await requestWorker(socketPath, {
      op: 'job.logs',
      taskId: taskId.b,
      root: rootB,
      operationId: background.data.operationId,
      offset: 0,
      maxBytes: 32 * 1024,
    });
    observeResult({
      operation: 'job_log',
      taskId: taskId.b,
      operationId: background.data.operationId,
      kind: 'background',
      result: runningLogs,
      transport: backgroundTransport(observedB, runningLogs) ??
        jobTransportFor(background.data.operationId),
      successStatus: runningLogs.ok ? 'succeeded' : undefined,
      effective: false,
    });
    if (!runningLogs.ok ||
        !Buffer.from(runningLogs.data.contentBase64, 'base64').toString()
          .includes('CIDE_RECOVERY_B_STARTED')) {
      throw new Error(`B log was not recoverable while running: ${JSON.stringify(runningLogs)}`);
    }
    let cancelledB;
    let cancelledBError;
    try {
      cancelledB = await requestWorker(socketPath, {
        op: 'job.cancel',
        taskId: taskId.b,
        root: rootB,
        operationId: background.data.operationId,
      });
    } catch (error) {
      cancelledBError = error;
    }
    observeResult({
      operation: 'job_cancel',
      taskId: taskId.b,
      operationId: background.data.operationId,
      kind: 'background',
      result: cancelledB,
      error: cancelledBError,
    });
    if (cancelledBError ||
        !cancelledB.ok ||
        cancelledB.data?.status !== 'cancelled') {
      throw new Error(`the recovered B job was not targetable: ${JSON.stringify(cancelledB)}`);
    }
    let bCommand;
    let bCommandError;
    try {
      bCommand = await requestWorker(socketPath, {
        op: 'run',
        taskId: taskId.b,
        root: rootB,
        command: `printf 'CIDE_RECOVERY_B_AFTER\\n'`,
        timeoutMs: 10_000,
      });
    } catch (error) {
      bCommandError = error;
    }
    observeResult({
      operation: 'run_after_recovery',
      taskId: taskId.b,
      kind: 'command',
      result: bCommand,
      error: bCommandError,
    });
    if (bCommandError ||
        !bCommand.ok ||
        bCommand.data?.output !== 'CIDE_RECOVERY_B_AFTER\n') {
      throw new Error(`B command failed after A recovery: ${JSON.stringify(bCommand)}`);
    }

    let remaining;
    let remainingError;
    try {
      remaining = await requestWorker(socketPath, {
        op: 'file.read',
        taskId: taskId.a,
        root: rootA,
        path,
      });
    } catch (error) {
      remainingError = error;
    }
    observeResult({
      operation: 'file_read_before_cleanup',
      taskId: taskId.a,
      kind: 'file',
      result: remaining,
      error: remainingError,
      transport: transportForTask(recoveredA),
    });
    if (remainingError ||
        !remaining.ok ||
        remaining.data?.hash !== sha256(content)) {
      throw new Error('the recovered write changed before cleanup');
    }
    let deleted;
    let deletedError;
    try {
      deleted = await requestWorker(socketPath, {
        op: 'file.delete',
        taskId: taskId.a,
        root: rootA,
        path,
        expectedHash: remaining.data.hash,
      });
    } catch (error) {
      deletedError = error;
    }
    observeResult({
      operation: 'file_delete',
      taskId: taskId.a,
      kind: 'file',
      result: deleted,
      error: deletedError,
      transport: transportForTask(recoveredA),
    });
    if (deletedError || !deleted.ok || deleted.data?.verified !== true) {
      throw new Error(`recovery marker cleanup failed: ${JSON.stringify(deleted)}`);
    }

    const terminalTask = {
      ...recoveredA,
      requiresTerminal: true,
    };
    recoveredA = await recoveredDriver.ensureTask(terminalTask);
    if (recoveredA?.targetId) ownedRecoveryTargets.add(recoveredA.targetId);
    let terminalRun;
    let terminalRunError;
    try {
      terminalRun = await recoveredDriver.run({
        taskId: taskId.a,
        root: rootA,
        command: "printf 'CIDE_RECOVERY_TERMINAL\\n'",
        timeoutMs: 30_000,
      });
    } catch (error) {
      terminalRunError = error;
    }
    observeResult({
      operation: 'replacement_terminal',
      taskId: taskId.a,
      kind: 'command',
      result: terminalRun
        ? {
            ok: true,
            data: {
              ...terminalRun,
              status: terminalRun.status ??
                (terminalRun.exitCode === 0 ? 'succeeded' : 'command_failed'),
            },
          }
        : undefined,
      error: terminalRunError,
    });
    if (terminalRunError ||
        terminalRun.exitCode !== 0 ||
        terminalRun.output !== 'CIDE_RECOVERY_TERMINAL\n') {
      throw new Error(`replacement terminal did not recover: ${JSON.stringify(terminalRun)}`);
    }

    const closeA = await requestWorker(socketPath, {
      op: 'task.close',
      taskId: taskId.a,
    });
    if (!successfulTaskCloseReceipt(closeA)) {
      throw new Error(`A close failed: ${JSON.stringify(closeA)}`);
    }
    const bAfterAClose = await requestWorker(socketPath, { op: 'status' });
    if (!bAfterAClose.data?.tasks?.some(task =>
      task.taskId === taskId.b && task.targetId === bState.targetId)) {
      throw new Error('closing A changed B target ownership');
    }
    const closeB = await requestWorker(socketPath, {
      op: 'task.close',
      taskId: taskId.b,
    });
    if (!successfulTaskCloseReceipt(closeB)) {
      throw new Error(`B close failed: ${JSON.stringify(closeB)}`);
    }

    const finalPages = await pageTargets(endpoint);
    const preserved = preexistingPages.filter(id =>
      id !== aState.targetId && id !== bState.targetId);
    if (preserved.some(id => !finalPages.includes(id))) {
      throw new Error('an unrelated pre-existing page disappeared during recovery');
    }
    const transportMismatches = operations.filter(operation =>
      operation.transportMatches !== true);
    if (transportMismatches.length > 0) {
      throw new Error(
        `recovery transport did not match its declaration: ${transportMismatches
          .map(operation => `${operation.operation}=${operation.evidence.transport.kind}`)
          .join(', ')}`,
      );
    }
    result = {
      ok: true,
      data: {
        ...evidence,
        receiptLoss: {
          operationId: unknown.error.operationId,
          injectedReceipts,
          writeAttempts: injectedReceipts,
          replayCount: injectedReceipts - 1,
          diskHash: readBeforeLoss.hash,
        },
        recovery: {
          status: checked.data.status,
          replacementTargetId: recoveryReplacementTargetId ?? recoveredA?.targetId,
          terminal: {
            exitCode: terminalRun.exitCode,
            output: terminalRun.output,
            targetId: terminalRun.targetId,
            tty: terminalRun.tty,
            pid: terminalRun.pid,
          },
        },
        background: {
          operationId: background.data.operationId,
          initialStatus: firstBStatus.data.status,
          finalStatus: cancelledB.data.status,
          exitCode: cancelledB.data.exitCode,
          logOutput: Buffer.from(
            runningLogs.data.contentBase64,
            'base64',
          ).toString(),
          targetId: observedB.targetId,
          logBytes: runningLogs.data.totalBytes,
        },
        coexistence: {
          bTargetUnchanged: observedB.targetId === bState.targetId,
          bCommandOutput: bCommand.data.output,
          unrelatedPagesPreserved: true,
        },
        cleanup: {
          markerDeleted: deleted.data.verified,
          aClosed: closeA.data.status,
          bClosed: closeB.data.status,
        },
        limitations: {
          authFailure: 'not injected because clearing the shared authorized session would affect B and the user browser',
          sharedChromeFailure: 'not injected because terminating the shared Chrome would disrupt unrelated pages',
        },
      },
    };
  } catch (error) {
    result = failure('recovery_smoke_failed', error.message, {
      ...evidence,
      injectedReceipts,
      background,
      unknown,
    });
  } finally {
    try {
      cleanup = await cleanupRecoveryOwnership({
        socketPath,
        endpoint,
        taskIds: [taskId.a, taskId.b],
        ownedTargetIds: [...ownedRecoveryTargets],
        taskTargets: {
          [taskId.a]: recoveredA?.targetId ?? aState?.targetId,
          [taskId.b]: bState?.targetId,
        },
        operationVerdicts: [...effectiveCleanupVerdicts.values()],
        worker: recoveredWorker ?? firstWorker,
        inspectUnknown: async ({ taskId: cleanupTaskId, step }) => {
          const receipts = [];
          const inspectionOperations = [];
          for (const operationId of step.operationIds) {
            const record = effectiveCleanupVerdicts.get(
              `${cleanupTaskId}:${operationId}`,
            );
            const kind = record?.evidence.kind;
            if (kind !== 'file' && kind !== 'transfer') {
              return {
                ok: false,
                error: `no recovery inspection path for ${kind ?? 'unknown'} operation`,
              };
            }
            const response = await requestWorker(socketPath, {
              op: kind === 'file' ? 'file.check' : 'transfer.check',
              taskId: cleanupTaskId,
              root: cleanupTaskId === taskId.a ? rootA : rootB,
              operationId,
            });
            receipts.push(response);
            const verdict = classifyInspectionOperation({
              taskId: cleanupTaskId,
              operationId,
              kind,
              ok: response.ok,
              status: response.data?.status,
              errorCode: response.error?.code,
              errorDetails: response.error?.details,
              proofSource: 'in-process',
            });
            const inspectionOperation = {
              operation: 'cleanup_inspect',
              taskId: cleanupTaskId,
              operationId,
              expectedTransport: 'either',
              ...verdict,
              transportMatches: transportMatches(
                'either',
                verdict.evidence.transport.kind,
              ),
            };
            inspectionOperations.push(inspectionOperation);
            operations.push(inspectionOperation);
            if (!response.ok || verdict.verdict !== VERDICT.TERMINAL) {
              return {
                ok: true,
                resolved: false,
                status: response.error?.code ?? verdict.reason,
                receipts,
                operations: inspectionOperations,
              };
            }
          }
          let transportProbe = null;
          if (inspectionOperations.some(record =>
            record.transportMatches !== true)) {
            transportProbe = {
              ok: false,
              probed: true,
              taskId: cleanupTaskId,
              applied: 0,
            };
            try {
              const statusResponse = await requestWorker(socketPath, {
                op: 'status',
              });
              const task = statusResponse.ok
                ? statusResponse.data?.tasks?.find(entry =>
                    entry.taskId === cleanupTaskId)
                : null;
              if (task) {
                for (const record of inspectionOperations) {
                  transportProbe.applied += applyTaskTransportEvidence(
                    [record],
                    task,
                  );
                }
              }
              transportProbe.ok = Boolean(task);
              if (!task) {
                transportProbe.error = statusResponse.error ??
                  'task status did not return the inspected task';
              }
            } catch (error) {
              transportProbe.error = error.message;
            }
          }
          if (inspectionOperations.some(record =>
            record.transportMatches !== true)) {
            return {
              ok: true,
              resolved: false,
              status: transportProbe?.error?.code ??
                'inspection_transport_unknown',
              receipts,
              operations: inspectionOperations,
              ...(transportProbe ? { transportProbe } : {}),
            };
          }
          return {
            ok: true,
            resolved: receipts.length > 0 && receipts.every(response =>
              ['verified_applied', 'verified_not_applied'].includes(response.data?.status)),
            receipts,
            operations: inspectionOperations,
            ...(transportProbe ? { transportProbe } : {}),
          };
        },
        waitForTask: async ({ taskId: cleanupTaskId }) => {
          const response = await requestWorker(socketPath, { op: 'status' });
          if (!response.ok) {
            return {
              ok: false,
              error: response.error ?? 'task status failed',
              receipt: response,
            };
          }
          const task = response.data?.tasks?.find(entry =>
            entry.taskId === cleanupTaskId);
          return {
            ok: true,
            resolved: Boolean(task) &&
              ['ready', 'stored'].includes(task.status) &&
              !task.blockedBy,
            status: task?.status ?? 'missing',
            receipt: response,
          };
        },
      });
    } catch (error) {
      cleanupError = error;
    }
    await rm(directory, { recursive: true, force: true });
  }
  if (cleanupError) {
    return failure('recovery_cleanup_failed', cleanupError.message, {
      ...(result?.data ?? {}),
      cleanup: cleanup ?? {
        ok: false,
        tasks: [],
        error: cleanupError.message,
      },
    });
  }
  if (!cleanup?.ok) {
    return failure('recovery_cleanup_failed', 'recovery cleanup did not resolve', {
      ...(result?.data ?? {}),
      cleanup,
    });
  }
  if (result) {
    result.data = {
      ...(result.data ?? {}),
      cleanup: {
        ...result.data?.cleanup,
        ok: cleanup.ok,
        tasks: cleanup.tasks,
        closedTasks: cleanup.closedTasks,
        closedTargets: cleanup.closedTargets,
        workerCloseError: cleanup.workerCloseError,
        targetCleanupError: cleanup.targetCleanupError,
        preservedOwnedTargets: cleanup.preservedOwnedTargets,
        remainingTargetIds: cleanup.remainingTargetIds,
        effectiveVerdicts: [...effectiveCleanupVerdicts.values()],
      },
    };
  }
  return result;
}

async function main() {
  const { values } = parseArgs({
    options: {
      config: { type: 'string' },
      'lane-a': { type: 'string' },
      'lane-b': { type: 'string' },
    },
  });
  if (!values.config || !values['lane-a'] || !values['lane-b']) {
    throw new Error(
      'usage: recovery-smoke --config <path> --lane-a <cloud-root> --lane-b <cloud-root>',
    );
  }
  const result = await runRecoverySmoke({
    laneA: values['lane-a'],
    laneB: values['lane-b'],
    configPath: values.config,
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exitCode = result.ok ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main();
  } catch (error) {
    process.stdout.write(JSON.stringify(failure('recovery_smoke_usage', error.message)));
    process.exitCode = 2;
  }
}
