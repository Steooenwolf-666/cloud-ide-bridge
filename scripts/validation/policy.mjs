const OPERATION_KINDS = new Set(['command', 'background', 'file', 'transfer']);
const TRANSPORTS = new Set(['bridge', 'xterm', 'none', 'unknown']);
const PROOF_SOURCES = new Set(['cli', 'in-process']);
const UNKNOWN_ERROR_CODES = new Set([
  'submission_unknown',
  'job_state_unknown',
  'terminal_identity_mismatch',
]);
const TERMINAL_STATUSES = new Set([
  'succeeded',
  'command_failed',
  'timed_out',
  'cancelled',
]);
const INSPECTION_STATUSES = new Set([
  'verified_applied',
  'verified_not_applied',
]);
const NON_TERMINAL_STATUSES = new Set(['running', 'starting']);
const TERMINAL_CLI_EXIT_CODES = {
  succeeded: new Set([0]),
  command_failed: new Set([0, 10]),
  timed_out: new Set([0, 124]),
  cancelled: new Set([0, 130]),
};

export const VERDICT = Object.freeze({
  TERMINAL: 'terminal',
  UNKNOWN: 'unknown',
  KNOWN_REFUSAL: 'known_refusal',
  NON_TERMINAL: 'non_terminal',
});

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function stringOrNull(value) {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function safeIntegerOrNull(value) {
  return Number.isSafeInteger(value) ? value : null;
}

// Terminal receipts carry tty and pid as parsed shell text, so identity numbers
// arrive as digit strings; exit codes stay strictly integral.
function identityIntegerOrNull(value) {
  if (Number.isSafeInteger(value)) return value;
  if (typeof value === 'string' && /^[0-9]{1,16}$/.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

function normalizeAdapterFailure(failure) {
  if (!isRecord(failure)) return null;
  return {
    kind: stringOrNull(failure.kind) ?? 'unknown',
    message: stringOrNull(failure.message),
    processStarted: failure.processStarted === true
      ? true
      : failure.processStarted === false
        ? false
        : null,
    ...(failure.hardKilled === true ? { hardKilled: true } : {}),
  };
}

function normalizeTransport(transport, evidence) {
  const source = isRecord(transport) ? transport : {};
  const requestedKind = typeof transport === 'string'
    ? transport
    : stringOrNull(source.kind);
  const bridgeInstanceId = stringOrNull(
    source.bridgeInstanceId ?? evidence.bridgeInstanceId,
  );
  const processId = identityIntegerOrNull(source.processId ?? evidence.processId);
  const tty = stringOrNull(source.tty ?? evidence.tty);
  const pid = identityIntegerOrNull(source.pid ?? evidence.pid);
  let kind = TRANSPORTS.has(requestedKind) ? requestedKind : null;
  if (!kind) {
    if (bridgeInstanceId !== null || processId !== null) {
      kind = 'bridge';
    } else if (tty !== null && pid !== null) {
      kind = 'xterm';
    } else {
      kind = 'unknown';
    }
  }
  return {
    kind,
    targetId: stringOrNull(source.targetId ?? evidence.targetId),
    tty,
    pid,
    bridgeInstanceId,
    processId,
  };
}

export function createOperationEvidence(input = {}) {
  const kind = stringOrNull(input.kind);
  return {
    taskId: stringOrNull(input.taskId),
    operationId: stringOrNull(input.operationId),
    kind: OPERATION_KINDS.has(kind) ? kind : 'unknown',
    ok: input.ok === true ? true : input.ok === false ? false : null,
    status: stringOrNull(input.status),
    errorCode: stringOrNull(input.errorCode),
    errorDetails: isRecord(input.errorDetails) ? input.errorDetails : null,
    cliExitCode: safeIntegerOrNull(input.cliExitCode),
    proofSource: PROOF_SOURCES.has(input.proofSource) ? input.proofSource : 'cli',
    adapterFailure: normalizeAdapterFailure(input.adapterFailure),
    transport: normalizeTransport(input.transport, input),
  };
}

function result(evidence, verdict, reason) {
  return { evidence, verdict, reason };
}

export function classifyOperation(input) {
  const evidence = createOperationEvidence(input);

  if (evidence.cliExitCode === 5) {
    return result(evidence, VERDICT.UNKNOWN, 'cli_exit_5');
  }

  if (evidence.adapterFailure) {
    if (evidence.adapterFailure.kind === 'spawn_error' &&
        evidence.adapterFailure.processStarted === false) {
      return result(evidence, VERDICT.KNOWN_REFUSAL, 'spawn_never_started');
    }
    return result(evidence, VERDICT.UNKNOWN, 'adapter_failure_unknown');
  }

  if (evidence.status === 'unknown') {
    return result(evidence, VERDICT.UNKNOWN, 'unknown_status');
  }

  if (UNKNOWN_ERROR_CODES.has(evidence.errorCode)) {
    return result(evidence, VERDICT.UNKNOWN, 'unknown_error_code');
  }

  if (evidence.errorCode === 'workspace_mismatch') {
    const provedPreflight =
      evidence.ok === false &&
      evidence.cliExitCode === 4 &&
      evidence.errorDetails?.submitted === false &&
      evidence.errorDetails?.phase === 'bridge_preflight';
    return provedPreflight
      ? result(evidence, VERDICT.KNOWN_REFUSAL, 'workspace_mismatch_preflight')
      : result(evidence, VERDICT.UNKNOWN, 'workspace_mismatch_unproved');
  }

  if (evidence.status === 'not_submitted' && evidence.ok === false) {
    return result(evidence, VERDICT.KNOWN_REFUSAL, 'status_not_submitted');
  }

  if (TERMINAL_STATUSES.has(evidence.status)) {
    const provedTerminal =
      evidence.ok === true &&
      (evidence.proofSource === 'in-process' ||
        (evidence.cliExitCode !== null &&
          TERMINAL_CLI_EXIT_CODES[evidence.status].has(evidence.cliExitCode)));
    return provedTerminal
      ? result(evidence, VERDICT.TERMINAL, 'terminal_status')
      : result(evidence, VERDICT.UNKNOWN, 'terminal_proof_conflict');
  }

  if (NON_TERMINAL_STATUSES.has(evidence.status)) {
    const provedNonTerminal =
      evidence.ok === true &&
      (evidence.proofSource === 'in-process' || evidence.cliExitCode === 0);
    return provedNonTerminal
      ? result(evidence, VERDICT.NON_TERMINAL, 'non_terminal_status')
      : result(evidence, VERDICT.UNKNOWN, 'non_terminal_proof_conflict');
  }

  if (evidence.ok === false && evidence.errorCode !== null) {
    return result(evidence, VERDICT.UNKNOWN, 'structured_refusal_unproved');
  }

  return result(evidence, VERDICT.UNKNOWN, 'terminal_proof_missing');
}

export function classifyCleanupReadOperation(input) {
  const evidence = createOperationEvidence(input);
  const classified = classifyOperation(input);
  if (classified.reason === 'structured_refusal_unproved' &&
      evidence.ok === false &&
      evidence.errorCode === 'path_not_found' &&
      evidence.cliExitCode !== 5 &&
      (evidence.proofSource === 'in-process' || evidence.cliExitCode === 1)) {
    return result(evidence, VERDICT.KNOWN_REFUSAL, 'cleanup_read_path_not_found');
  }
  return classified;
}

export function classifyInspectionOperation(input) {
  const evidence = createOperationEvidence(input);
  const classified = classifyOperation(input);
  const provedInspection =
    classified.reason === 'terminal_proof_missing' &&
    evidence.ok === true &&
    INSPECTION_STATUSES.has(evidence.status) &&
    evidence.adapterFailure === null &&
    (evidence.proofSource === 'in-process' || evidence.cliExitCode === 0);
  return provedInspection
    ? result(evidence, VERDICT.TERMINAL, 'inspection_verified')
    : classified;
}

