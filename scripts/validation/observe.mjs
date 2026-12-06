import { createOperationEvidence } from './policy.mjs';

export function cliCallSucceeded(call) {
  return call?.adapterFailure == null &&
    call?.exitCode === 0 &&
    call?.reply?.ok === true;
}

export function evidenceFromCall({
  taskId,
  operationId,
  kind,
  call,
  invocationError,
}) {
  const data = call?.reply?.data;
  const error = call?.reply?.error;
  const invocationFailureKind = ['spawn_error', 'timeout', 'malformed_reply', 'missing_reply']
    .includes(invocationError?.code)
    ? invocationError.code
    : 'unknown';
  const adapterFailure = call?.adapterFailure ?? (invocationError
    ? {
        kind: invocationFailureKind,
        message: invocationError.message,
        processStarted: true,
      }
    : null);
  return createOperationEvidence({
    taskId,
    operationId: operationId ?? data?.operationId ?? error?.operationId ?? null,
    kind,
    ok: call?.reply?.ok,
    status: data?.status,
    errorCode: error?.code,
    errorDetails: error?.details,
    cliExitCode: call?.exitCode,
    adapterFailure,
    transport: {
      targetId: data?.targetId,
      tty: data?.tty,
      pid: data?.pid,
      bridgeInstanceId: data?.bridgeInstanceId,
      processId: data?.processId,
    },
  });
}

export function transportMatches(expected, actual) {
  if (expected === 'either') {
    return actual === 'bridge' || actual === 'xterm';
  }
  return expected === actual;
}

function couldHaveDispatched(record) {
  const evidence = record?.evidence;
  if (!evidence) return false;
  if (evidence.adapterFailure?.kind === 'spawn_error' &&
      evidence.adapterFailure.processStarted === false) {
    return false;
  }
  if (evidence.status === 'not_submitted' && evidence.ok === false) {
    return false;
  }
  if (evidence.errorCode === 'workspace_mismatch') {
    return false;
  }
  return true;
}

export function applyTaskTransportEvidence(operationRecords, task) {
  if (!Array.isArray(operationRecords) ||
      typeof task?.taskId !== 'string' ||
      typeof task.bridgeInstanceId !== 'string' ||
      task.bridgeInstanceId.length === 0 ||
      typeof task.tty === 'string' ||
      Number.isInteger(task.pid)) {
    return 0;
  }
  let applied = 0;
  for (const record of operationRecords) {
    const evidence = record?.evidence;
    if (evidence?.taskId !== task.taskId ||
        !['file', 'transfer'].includes(evidence.kind) ||
        !couldHaveDispatched(record) ||
        evidence.transport?.kind !== 'unknown') {
      continue;
    }
    evidence.transport = {
      ...evidence.transport,
      kind: 'bridge',
      targetId: task.targetId ?? evidence.transport.targetId,
      bridgeInstanceId: task.bridgeInstanceId,
    };
    if (record.expectedTransport !== null &&
        record.expectedTransport !== undefined) {
      record.transportMatches = transportMatches(
        record.expectedTransport,
        evidence.transport.kind,
      );
    }
    record.transportSource = 'task-status';
    applied += 1;
  }
  return applied;
}

