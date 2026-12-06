import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  VERDICT,
  classifyCleanupReadOperation,
  classifyInspectionOperation,
  classifyOperation,
  createOperationEvidence,
} from '../scripts/validation/policy.mjs';
import {
  applyTaskTransportEvidence,
  transportMatches,
} from '../scripts/validation/observe.mjs';

function evidence(overrides = {}) {
  return {
    taskId: 'task-a',
    operationId: 'operation-a',
    kind: 'command',
    ok: true,
    status: 'succeeded',
    cliExitCode: 0,
    ...overrides,
  };
}

test('validation verdict matrix treats unknown evidence as authoritative', () => {
  const rows = [
    {
      name: 'succeeded',
      input: evidence(),
      verdict: VERDICT.TERMINAL,
      reason: 'terminal_status',
    },
    {
      name: 'command failed',
      input: evidence({ status: 'command_failed', cliExitCode: 10 }),
      verdict: VERDICT.TERMINAL,
      reason: 'terminal_status',
    },
    {
      name: 'timed out result',
      input: evidence({ status: 'timed_out', cliExitCode: 124 }),
      verdict: VERDICT.TERMINAL,
      reason: 'terminal_status',
    },
    {
      name: 'cancelled result',
      input: evidence({ status: 'cancelled', cliExitCode: 130 }),
      verdict: VERDICT.TERMINAL,
      reason: 'terminal_status',
    },
    {
      name: 'background status query reports a failed job',
      input: evidence({
        kind: 'background',
        status: 'command_failed',
        cliExitCode: 0,
      }),
      verdict: VERDICT.TERMINAL,
      reason: 'terminal_status',
    },
    {
      name: 'running',
      input: evidence({ status: 'running' }),
      verdict: VERDICT.NON_TERMINAL,
      reason: 'non_terminal_status',
    },
    {
      name: 'starting',
      input: evidence({ status: 'starting' }),
      verdict: VERDICT.NON_TERMINAL,
      reason: 'non_terminal_status',
    },
    {
      name: 'submission unknown',
      input: evidence({
        ok: false,
        status: null,
        errorCode: 'submission_unknown',
        cliExitCode: 5,
      }),
      verdict: VERDICT.UNKNOWN,
      reason: 'cli_exit_5',
    },
    {
      name: 'job state unknown',
      input: evidence({
        ok: false,
        status: null,
        errorCode: 'job_state_unknown',
        cliExitCode: 5,
      }),
      verdict: VERDICT.UNKNOWN,
      reason: 'cli_exit_5',
    },
    {
      name: 'terminal identity mismatch',
      input: evidence({
        ok: false,
        status: null,
        errorCode: 'terminal_identity_mismatch',
        cliExitCode: 4,
      }),
      verdict: VERDICT.UNKNOWN,
      reason: 'unknown_error_code',
    },
    {
      name: 'successful envelope with unknown status',
      input: evidence({ status: 'unknown', cliExitCode: 0 }),
      verdict: VERDICT.UNKNOWN,
      reason: 'unknown_status',
    },
    {
      name: 'unknown status outranks exit five reason',
      input: evidence({ status: 'unknown', cliExitCode: 5 }),
      verdict: VERDICT.UNKNOWN,
      reason: 'cli_exit_5',
    },
    {
      name: 'workspace mismatch proved before submission',
      input: evidence({
        ok: false,
        status: null,
        errorCode: 'workspace_mismatch',
        errorDetails: { submitted: false, phase: 'bridge_preflight' },
        cliExitCode: 4,
      }),
      verdict: VERDICT.KNOWN_REFUSAL,
      reason: 'workspace_mismatch_preflight',
    },
    {
      name: 'workspace mismatch after submission may be unknown',
      input: evidence({
        ok: false,
        status: null,
        errorCode: 'workspace_mismatch',
        errorDetails: { submitted: true, phase: 'receipt' },
        cliExitCode: 4,
      }),
      verdict: VERDICT.UNKNOWN,
      reason: 'workspace_mismatch_unproved',
    },
    {
      name: 'explicit not-submitted status',
      input: evidence({ ok: false, status: 'not_submitted', cliExitCode: 4 }),
      verdict: VERDICT.KNOWN_REFUSAL,
      reason: 'status_not_submitted',
    },
    {
      name: 'not-submitted status in a success envelope is unproved',
      input: evidence({ status: 'not_submitted' }),
      verdict: VERDICT.UNKNOWN,
      reason: 'terminal_proof_missing',
    },
    {
      name: 'path lookup failure without cleanup proof',
      input: evidence({
        ok: false,
        status: null,
        errorCode: 'path_not_found',
        cliExitCode: 1,
      }),
      verdict: VERDICT.UNKNOWN,
      reason: 'structured_refusal_unproved',
    },
    {
      name: 'spawn failure before the process started',
      input: evidence({
        ok: null,
        status: null,
        cliExitCode: null,
        adapterFailure: { kind: 'spawn_error', processStarted: false },
      }),
      verdict: VERDICT.KNOWN_REFUSAL,
      reason: 'spawn_never_started',
    },
    {
      name: 'spawn failure after process start',
      input: evidence({
        ok: null,
        status: null,
        cliExitCode: null,
        adapterFailure: { kind: 'spawn_error', processStarted: true },
      }),
      verdict: VERDICT.UNKNOWN,
      reason: 'adapter_failure_unknown',
    },
    {
      name: 'spawn failure without process-start proof',
      input: evidence({
        ok: null,
        status: null,
        cliExitCode: null,
        adapterFailure: { kind: 'spawn_error' },
      }),
      verdict: VERDICT.UNKNOWN,
      reason: 'adapter_failure_unknown',
    },
    {
      name: 'timeout',
      input: evidence({
        ok: null,
        status: null,
        cliExitCode: null,
        adapterFailure: { kind: 'timeout', processStarted: true },
      }),
      verdict: VERDICT.UNKNOWN,
      reason: 'adapter_failure_unknown',
    },
    {
      name: 'malformed reply',
      input: evidence({
        ok: null,
        status: null,
        cliExitCode: null,
        adapterFailure: { kind: 'malformed_reply', processStarted: true },
      }),
      verdict: VERDICT.UNKNOWN,
      reason: 'adapter_failure_unknown',
    },
    {
      name: 'missing reply',
      input: evidence({
        ok: null,
        status: null,
        cliExitCode: null,
        adapterFailure: { kind: 'missing_reply', processStarted: true },
      }),
      verdict: VERDICT.UNKNOWN,
      reason: 'adapter_failure_unknown',
    },
    {
      name: 'success contradicts a business-failure exit code',
      input: evidence({ cliExitCode: 10 }),
      verdict: VERDICT.UNKNOWN,
      reason: 'terminal_proof_conflict',
    },
    {
      name: 'structured error without pre-submit proof',
      input: evidence({
        ok: false,
        status: null,
        errorCode: 'task_not_idle',
        cliExitCode: 4,
      }),
      verdict: VERDICT.UNKNOWN,
      reason: 'structured_refusal_unproved',
    },
    {
      name: 'browser disconnect without pre-submit proof',
      input: evidence({
        ok: false,
        status: null,
        errorCode: 'browser_disconnected',
        cliExitCode: 3,
      }),
      verdict: VERDICT.UNKNOWN,
      reason: 'structured_refusal_unproved',
    },
    {
      name: 'failure without a structured code',
      input: evidence({ ok: false, status: null, cliExitCode: 1 }),
      verdict: VERDICT.UNKNOWN,
      reason: 'terminal_proof_missing',
    },
    {
      name: 'success without terminal identity',
      input: evidence({ status: null }),
      verdict: VERDICT.UNKNOWN,
      reason: 'terminal_proof_missing',
    },
  ];

  for (const row of rows) {
    const actual = classifyOperation(row.input);
    assert.equal(actual.verdict, row.verdict, row.name);
    assert.equal(actual.reason, row.reason, row.name);
  }
});

test('operation evidence keeps transport identity and drops scenario details', () => {
  const bridge = createOperationEvidence({
    taskId: 'task-a',
    operationId: 'operation-a',
    kind: 'background',
    transport: 'bridge',
    targetId: 'target-a',
    bridgeInstanceId: 'bridge-instance-a',
    processId: 42,
    argv: ['must-not-be-retained'],
    socketPath: '/tmp/private.sock',
    root: '/cloud/private',
  });
  assert.deepEqual(bridge.transport, {
    kind: 'bridge',
    targetId: 'target-a',
    tty: null,
    pid: null,
    bridgeInstanceId: 'bridge-instance-a',
    processId: 42,
  });
  assert.equal(Object.hasOwn(bridge, 'argv'), false);
  assert.equal(Object.hasOwn(bridge, 'socketPath'), false);
  assert.equal(Object.hasOwn(bridge, 'root'), false);

  const xterm = createOperationEvidence({
    taskId: 'task-b',
    operationId: 'operation-b',
    kind: 'command',
    tty: '/dev/pts/17',
    pid: 991,
  });
  assert.deepEqual(xterm.transport, {
    kind: 'xterm',
    targetId: null,
    tty: '/dev/pts/17',
    pid: 991,
    bridgeInstanceId: null,
    processId: null,
  });

  const none = createOperationEvidence({
    taskId: 'task-c',
    operationId: 'operation-c',
    kind: 'file',
    transport: 'none',
  });
  assert.equal(none.transport.kind, 'none');

  const unknown = createOperationEvidence({
    taskId: 'task-d',
    operationId: 'operation-d',
    kind: 'file',
  });
  assert.equal(unknown.transport.kind, 'unknown');
});

test('transport identity accepts receipt text but keeps exit codes strict', () => {
  const xterm = createOperationEvidence({
    taskId: 'task-a',
    operationId: 'operation-a',
    kind: 'command',
    tty: '/dev/pts/174',
    pid: '2540638',
  });
  assert.deepEqual(xterm.transport, {
    kind: 'xterm',
    targetId: null,
    tty: '/dev/pts/174',
    pid: 2540638,
    bridgeInstanceId: null,
    processId: null,
  });

  const bridge = createOperationEvidence({
    taskId: 'task-b',
    operationId: 'operation-b',
    kind: 'background',
    bridgeInstanceId: 'bridge-instance-b',
    processId: '2549594',
  });
  assert.equal(bridge.transport.kind, 'bridge');
  assert.equal(bridge.transport.processId, 2549594);

  const notNumeric = createOperationEvidence({
    taskId: 'task-c',
    operationId: 'operation-c',
    kind: 'command',
    tty: '/dev/pts/175',
    pid: 'not-a-pid',
  });
  assert.equal(notNumeric.transport.kind, 'unknown');
  assert.equal(notNumeric.transport.pid, null);

  const textExitCode = createOperationEvidence({
    taskId: 'task-d',
    operationId: 'operation-d',
    kind: 'command',
    cliExitCode: '5',
  });
  assert.equal(textExitCode.cliExitCode, null);
});

test('either transport requires an observed Bridge or xterm path', () => {
  assert.equal(transportMatches('either', 'bridge'), true);
  assert.equal(transportMatches('either', 'xterm'), true);
  assert.equal(transportMatches('either', 'none'), false);
  assert.equal(transportMatches('either', 'unknown'), false);
});

test('task status proves Bridge for file work only before any terminal exists', () => {
  const records = [{
    expectedTransport: 'bridge',
    transportMatches: false,
    evidence: {
      taskId: 'task-a',
      kind: 'file',
      transport: {
        kind: 'unknown',
        targetId: null,
        tty: null,
        pid: null,
        bridgeInstanceId: null,
        processId: null,
      },
    },
  }];
  assert.equal(applyTaskTransportEvidence(records, {
    taskId: 'task-a',
    targetId: 'target-a',
    bridgeInstanceId: 'bridge-a',
  }), 1);
  assert.equal(records[0].evidence.transport.kind, 'bridge');
  assert.equal(records[0].evidence.transport.bridgeInstanceId, 'bridge-a');
  assert.equal(records[0].transportMatches, true);
  assert.equal(records[0].transportSource, 'task-status');

  const terminalRecords = [{
    expectedTransport: 'bridge',
    transportMatches: false,
    evidence: {
      taskId: 'task-b',
      kind: 'file',
      transport: {
        kind: 'unknown',
        targetId: null,
        tty: null,
        pid: null,
        bridgeInstanceId: null,
        processId: null,
      },
    },
  }];
  assert.equal(applyTaskTransportEvidence(terminalRecords, {
    taskId: 'task-b',
    targetId: 'target-b',
    bridgeInstanceId: 'bridge-b',
    tty: '/dev/pts/7',
    pid: 777,
  }), 0);
  assert.equal(terminalRecords[0].evidence.transport.kind, 'unknown');
});

test('task status does not attribute transport to pre-dispatch refusals', () => {
  const task = {
    taskId: 'task-a',
    targetId: 'target-a',
    bridgeInstanceId: 'bridge-a',
  };
  const spawnRefusal = classifyOperation({
    taskId: 'task-a',
    operationId: 'operation-spawn',
    kind: 'file',
    ok: false,
    adapterFailure: { kind: 'spawn_error', processStarted: false },
  });
  const workspaceRefusal = classifyOperation({
    taskId: 'task-a',
    operationId: 'operation-workspace',
    kind: 'file',
    ok: false,
    errorCode: 'workspace_mismatch',
    errorDetails: { submitted: false, phase: 'bridge_preflight' },
    cliExitCode: 4,
  });
  const notSubmitted = classifyOperation({
    taskId: 'task-a',
    operationId: 'operation-not-submitted',
    kind: 'file',
    ok: false,
    status: 'not_submitted',
    cliExitCode: 4,
  });
  const absentRead = classifyCleanupReadOperation({
    taskId: 'task-a',
    operationId: 'operation-absent',
    kind: 'file',
    ok: false,
    errorCode: 'path_not_found',
    cliExitCode: 1,
  });
  const records = [
    spawnRefusal,
    workspaceRefusal,
    notSubmitted,
    absentRead,
  ].map(verdict => ({
    expectedTransport: 'either',
    ...verdict,
    transportMatches: transportMatches(
      'either',
      verdict.evidence.transport.kind,
    ),
  }));

  assert.equal(applyTaskTransportEvidence(records, task), 1);
  assert.deepEqual(records.map(record => record.evidence.transport.kind), [
    'unknown',
    'unknown',
    'unknown',
    'bridge',
  ]);
  assert.deepEqual(records.map(record => record.transportMatches), [
    false,
    false,
    false,
    true,
  ]);
  assert.equal(records[3].transportSource, 'task-status');
});

test('in-process terminal proof does not fabricate a CLI exit code', () => {
  const terminal = classifyOperation({
    taskId: 'task-a',
    kind: 'file',
    ok: true,
    status: 'succeeded',
    proofSource: 'in-process',
  });
  assert.equal(terminal.verdict, VERDICT.TERMINAL);
  assert.equal(terminal.reason, 'terminal_status');
  assert.equal(terminal.evidence.cliExitCode, null);
  assert.equal(terminal.evidence.proofSource, 'in-process');

  const missingCliProof = classifyOperation({
    taskId: 'task-a',
    kind: 'file',
    ok: true,
    status: 'succeeded',
    cliExitCode: null,
    proofSource: 'cli',
  });
  assert.equal(missingCliProof.verdict, VERDICT.UNKNOWN);
  assert.equal(missingCliProof.reason, 'terminal_proof_conflict');
});

test('cleanup read treats only an explicit missing path as absence proof', () => {
  const missing = classifyCleanupReadOperation({
    taskId: 'task-a',
    kind: 'file',
    ok: false,
    errorCode: 'path_not_found',
    cliExitCode: 1,
  });
  assert.equal(missing.verdict, VERDICT.KNOWN_REFUSAL);
  assert.equal(missing.reason, 'cleanup_read_path_not_found');

  const unknown = classifyCleanupReadOperation({
    taskId: 'task-a',
    kind: 'file',
    ok: false,
    errorCode: 'submission_unknown',
    cliExitCode: 5,
  });
  assert.equal(unknown.verdict, VERDICT.UNKNOWN);
  assert.equal(unknown.reason, 'cli_exit_5');

  const unknownStatus = classifyCleanupReadOperation({
    taskId: 'task-a',
    kind: 'file',
    ok: false,
    status: 'unknown',
    errorCode: 'path_not_found',
    cliExitCode: 1,
  });
  assert.equal(unknownStatus.verdict, VERDICT.UNKNOWN);
  assert.equal(unknownStatus.reason, 'unknown_status');

  const timeout = classifyCleanupReadOperation({
    taskId: 'task-a',
    kind: 'file',
    ok: false,
    errorCode: 'path_not_found',
    cliExitCode: 1,
    adapterFailure: { kind: 'timeout', processStarted: true },
  });
  assert.equal(timeout.verdict, VERDICT.UNKNOWN);
  assert.equal(timeout.reason, 'adapter_failure_unknown');
});

test('inspection verdicts require a proved verified status', () => {
  const applied = classifyInspectionOperation({
    taskId: 'task-a',
    operationId: 'operation-a',
    kind: 'file',
    ok: true,
    status: 'verified_applied',
    cliExitCode: 0,
  });
  assert.equal(applied.verdict, VERDICT.TERMINAL);
  assert.equal(applied.reason, 'inspection_verified');

  const notApplied = classifyInspectionOperation({
    taskId: 'task-a',
    operationId: 'operation-a',
    kind: 'transfer',
    ok: true,
    status: 'verified_not_applied',
    proofSource: 'in-process',
  });
  assert.equal(notApplied.verdict, VERDICT.TERMINAL);
  assert.equal(notApplied.reason, 'inspection_verified');

  const mismatch = classifyInspectionOperation({
    taskId: 'task-a',
    operationId: 'operation-a',
    kind: 'file',
    ok: true,
    status: 'content_mismatch',
    cliExitCode: 0,
  });
  assert.equal(mismatch.verdict, VERDICT.UNKNOWN);

  const timeout = classifyInspectionOperation({
    taskId: 'task-a',
    operationId: 'operation-a',
    kind: 'file',
    ok: true,
    status: 'verified_applied',
    cliExitCode: 0,
    adapterFailure: { kind: 'timeout', processStarted: true },
  });
  assert.equal(timeout.verdict, VERDICT.UNKNOWN);
  assert.equal(timeout.reason, 'adapter_failure_unknown');
});

