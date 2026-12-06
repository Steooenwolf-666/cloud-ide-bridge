import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  executeCleanupPlan,
  hasOperationsOfKind,
  hasUnresolvedOperations,
  planCleanup,
} from '../scripts/validation/cleanup.mjs';
import {
  VERDICT,
  classifyOperation,
} from '../scripts/validation/policy.mjs';
import { cleanupTaskWithCli } from '../scripts/validation/task-cleanup.mjs';

function verdict({
  taskId = 'task-a',
  operationId = 'operation-a',
  kind = 'command',
  status = 'succeeded',
  cliExitCode = 0,
  ok = true,
  errorCode = null,
} = {}) {
  return classifyOperation({
    taskId,
    operationId,
    kind,
    status,
    cliExitCode,
    ok,
    errorCode,
  });
}

function unknown({
  taskId = 'task-a',
  operationId = 'operation-unknown',
  kind = 'command',
} = {}) {
  return classifyOperation({
    taskId,
    operationId,
    kind,
    ok: false,
    status: null,
    errorCode: 'submission_unknown',
    cliExitCode: 5,
  });
}

function nonTerminal({
  taskId = 'task-a',
  operationId = 'operation-running',
  kind = 'background',
} = {}) {
  return verdict({ taskId, operationId, kind, status: 'running' });
}

function taskEvidence(overrides = {}) {
  return {
    taskId: 'task-a',
    ownsTask: true,
    capabilities: { inspect: true, cancel: true },
    allowAbandonUnknown: false,
    ...overrides,
  };
}

test('cleanup plans close settled tasks and wait for non-terminal operations', () => {
  assert.deepEqual(planCleanup([verdict()], taskEvidence()), {
    taskId: 'task-a',
    steps: [{
      action: 'close',
      taskId: 'task-a',
      operationIds: ['operation-a'],
      reason: 'all operations settled; close the task',
    }],
  });

  assert.deepEqual(planCleanup([nonTerminal()], taskEvidence()), {
    taskId: 'task-a',
    steps: [
      {
        action: 'wait',
        taskId: 'task-a',
        operationIds: ['operation-running'],
        reason: 'non-terminal operation must settle before cleanup',
      },
      {
        action: 'leave_open',
        taskId: 'task-a',
        operationIds: ['operation-running'],
        reason: 'operation remained non-terminal after waiting',
        when: { step: 'wait', resolved: false },
      },
      {
        action: 'close',
        taskId: 'task-a',
        operationIds: ['operation-running'],
        reason: 'all operations settled; close the task',
        when: { step: 'wait', resolved: true },
      },
    ],
  });
});

test('cleanup uses the latest verdict for each operation ID', () => {
  const running = nonTerminal({ operationId: 'operation-job', kind: 'background' });
  const succeeded = verdict({
    operationId: 'operation-job',
    kind: 'background',
  });

  assert.equal(hasUnresolvedOperations([running, succeeded], 'task-a'), false);
  assert.deepEqual(
    planCleanup([running, succeeded], taskEvidence()).steps.map(step => step.action),
    ['close'],
  );
  assert.equal(hasUnresolvedOperations([succeeded, running], 'task-a'), true);
  assert.equal(
    planCleanup([succeeded, running], taskEvidence()).steps[0].action,
    'wait',
  );
  assert.equal(
    hasUnresolvedOperations([
      running,
      succeeded,
      unknown({ taskId: 'task-b', operationId: 'operation-job' }),
    ], 'task-a'),
    false,
  );
  assert.equal(
    hasOperationsOfKind([
      verdict({ taskId: 'task-a', operationId: 'operation-file', kind: 'file' }),
      unknown({ taskId: 'task-b', operationId: 'operation-file', kind: 'file' }),
    ], 'task-a', ['file']),
    true,
  );
  assert.equal(
    hasOperationsOfKind([
      verdict({ taskId: 'task-a', operationId: 'operation-file', kind: 'file' }),
    ], 'task-b', ['file']),
    false,
  );
});

test('command and background unknowns cancel only with ownership and authority', () => {
  assert.deepEqual(planCleanup([unknown()], taskEvidence()).steps, [{
    action: 'cancel',
    taskId: 'task-a',
    operationIds: ['operation-unknown'],
    reason: 'command or background result is unknown; cancellation is required',
  }]);
  assert.equal(
    planCleanup([unknown()], taskEvidence({ ownsTask: false })).steps[0].action,
    'leave_open',
  );
  assert.equal(
    planCleanup([unknown()], taskEvidence({
      capabilities: { inspect: true, cancel: false },
    })).steps[0].action,
    'leave_open',
  );
  assert.equal(
    planCleanup([
      verdict({ operationId: 'operation-file', kind: 'file' }),
      unknown({ operationId: 'operation-command', kind: 'command' }),
    ], taskEvidence()).steps[0].action,
    'cancel',
  );
});

test('file and transfer unknowns inspect before close or explicit abandonment', () => {
  const fileUnknown = unknown({
    operationId: 'operation-file',
    kind: 'file',
  });
  assert.deepEqual(planCleanup([fileUnknown], taskEvidence()), {
    taskId: 'task-a',
    steps: [
      {
        action: 'inspect',
        taskId: 'task-a',
        operationIds: ['operation-file'],
        reason: 'file or transfer result is unknown; inspect before closing',
      },
      {
        action: 'close',
        taskId: 'task-a',
        operationIds: ['operation-file'],
        reason: 'inspection proved the unknown operation settled; close the task',
        when: { step: 'inspect', resolved: true },
      },
      {
        action: 'leave_open',
        taskId: 'task-a',
        operationIds: ['operation-file'],
        reason: 'inspection remained unresolved and abandonment is not permitted',
        when: { step: 'inspect', resolved: false },
      },
    ],
  });

  const abandoned = planCleanup([fileUnknown], taskEvidence({
    allowAbandonUnknown: true,
  }));
  assert.deepEqual(abandoned.steps.at(-1), {
    action: 'cancel',
    taskId: 'task-a',
    operationIds: ['operation-file'],
    reason: 'inspection remained unresolved; explicit abandonment permits cancellation',
    when: { step: 'inspect', resolved: false },
  });

  const noInspection = planCleanup([fileUnknown], taskEvidence({
    capabilities: { inspect: false, cancel: true },
    allowAbandonUnknown: true,
  }));
  assert.deepEqual(noInspection.steps, [{
    action: 'cancel',
    taskId: 'task-a',
    operationIds: ['operation-file'],
    reason: 'inspection remained unresolved; explicit abandonment permits cancellation',
  }]);

  const noAbandonment = planCleanup([fileUnknown], taskEvidence({
    capabilities: { inspect: false, cancel: true },
  }));
  assert.equal(noAbandonment.steps[0].action, 'leave_open');
});

test('file unknowns without an operation ID never fall back to close', () => {
  const fileUnknown = classifyOperation({
    taskId: 'task-a',
    kind: 'file',
    ok: false,
    errorCode: 'submission_unknown',
    cliExitCode: 5,
  });

  assert.equal(hasUnresolvedOperations([fileUnknown], 'task-a'), true);
  assert.equal(
    planCleanup([fileUnknown], taskEvidence()).steps.some(step => step.action === 'close'),
    false,
  );
  assert.equal(planCleanup([fileUnknown], taskEvidence()).steps.at(-1).action, 'leave_open');
});

test('mixed wait, inspect, and unknown-kind plans stay explicit and ordered', () => {
  const mixed = planCleanup([
    nonTerminal(),
    unknown({ operationId: 'operation-file', kind: 'file' }),
  ], taskEvidence());
  assert.deepEqual(mixed.steps.map(step => step.action), [
    'wait',
    'leave_open',
    'inspect',
    'close',
    'leave_open',
  ]);
  assert.deepEqual(mixed.steps.map(step => step.when), [
    undefined,
    { step: 'wait', resolved: false },
    { step: 'wait', resolved: true },
    { step: 'inspect', resolved: true },
    { step: 'inspect', resolved: false },
  ]);

  const unclassified = classifyOperation({
    taskId: 'task-a',
    operationId: 'operation-other',
    kind: 'something-new',
    ok: false,
    errorCode: 'submission_unknown',
    cliExitCode: 5,
  });
  assert.equal(unclassified.verdict, VERDICT.UNKNOWN);
  assert.equal(
    planCleanup([unclassified], taskEvidence()).steps[0].action,
    'leave_open',
  );
});

test('cleanup executor applies inspect-resolved plans without fallback', async () => {
  const plan = planCleanup([
    unknown({ operationId: 'operation-file', kind: 'file' }),
  ], taskEvidence());
  const calls = [];
  const execution = await executeCleanupPlan(plan, async step => {
    calls.push(step.action);
    if (step.action === 'inspect') {
      return { ok: true, resolved: true, status: 'verified_applied' };
    }
    return { ok: true, status: 'closed' };
  });

  assert.deepEqual(calls, ['inspect', 'close']);
  assert.equal(execution.ok, true);
  assert.deepEqual(execution.steps.map(step => step.status), [
    'succeeded',
    'succeeded',
    'skipped',
  ]);
});

test('cleanup executor leaves unresolved work open or explicitly cancels it', async () => {
  const unresolvedPlan = planCleanup([
    unknown({ operationId: 'operation-file', kind: 'file' }),
  ], taskEvidence());
  const unresolvedCalls = [];
  const unresolved = await executeCleanupPlan(unresolvedPlan, async step => {
    unresolvedCalls.push(step.action);
    return step.action === 'inspect'
      ? { ok: true, resolved: false, status: 'content_mismatch' }
      : { ok: true, status: 'closed' };
  });
  assert.deepEqual(unresolvedCalls, ['inspect']);
  assert.equal(unresolved.ok, false);
  assert.equal(unresolved.steps.at(-1).status, 'left_open');

  const abandonedPlan = planCleanup([
    unknown({ operationId: 'operation-file', kind: 'file' }),
  ], taskEvidence({ allowAbandonUnknown: true }));
  const abandonedCalls = [];
  const abandoned = await executeCleanupPlan(abandonedPlan, async step => {
    abandonedCalls.push(step.action);
    if (step.action === 'inspect') {
      return { ok: true, resolved: false, status: 'content_mismatch' };
    }
    return { ok: true, status: 'cancelled' };
  });
  assert.deepEqual(abandonedCalls, ['inspect', 'cancel']);
  assert.equal(abandoned.ok, true);
});

test('cleanup executor keeps a failed inspect failed and never retries a fallback', async () => {
  const plan = planCleanup([
    unknown({ operationId: 'operation-file', kind: 'file' }),
  ], taskEvidence({ allowAbandonUnknown: true }));
  const calls = [];
  const execution = await executeCleanupPlan(plan, async step => {
    calls.push(step.action);
    if (step.action === 'inspect') throw new Error('inspection transport failed');
    return { ok: true, status: 'cancelled' };
  });

  assert.deepEqual(calls, ['inspect']);
  assert.equal(execution.ok, false);
  assert.equal(execution.steps[0].status, 'failed');
  assert.equal(execution.steps.slice(1).every(step => step.status === 'skipped'), true);
});

test('cleanup executor treats missing resolution and failed close as failures', async () => {
  const plan = planCleanup([
    unknown({ operationId: 'operation-file', kind: 'file' }),
  ], taskEvidence());
  const missingResolution = await executeCleanupPlan(plan, async () => ({ ok: true }));
  assert.equal(missingResolution.ok, false);
  assert.equal(
    missingResolution.steps[0].error,
    'resolution action did not report whether the operation settled',
  );

  const closePlan = planCleanup([verdict()], taskEvidence());
  const failedClose = await executeCleanupPlan(closePlan, async () => ({
    ok: false,
    error: { message: 'task_not_idle' },
  }));
  assert.equal(failedClose.ok, false);
  assert.equal(failedClose.steps[0].error, 'task_not_idle');
});

test('cleanup waits for a queued request before ordinary close', async () => {
  let resolveStatus;
  const statusReply = new Promise(resolve => {
    resolveStatus = resolve;
  });
  const calls = [];
  const cleanup = cleanupTaskWithCli({
    taskId: 'task-a',
    verdicts: [nonTerminal()],
    invoke: async arguments_ => {
      calls.push(arguments_);
      if (arguments_[0] === 'status') {
        await statusReply;
        return {
          exitCode: 0,
          reply: {
            ok: true,
            data: { tasks: [{ taskId: 'task-a', status: 'ready' }] },
          },
        };
      }
      if (arguments_[0] === 'close') {
        return {
          exitCode: 0,
          reply: { ok: true, data: { taskId: 'task-a', status: 'closed' } },
        };
      }
      throw new Error(`unexpected cleanup invocation: ${arguments_.join(' ')}`);
    },
    closeArguments: () => ['close', 'task-a'],
    inspectArguments: () => ['inspect', 'task-a'],
    statusArguments: () => ['status'],
  });

  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, [['status']]);
  resolveStatus();

  const execution = await cleanup;
  assert.deepEqual(calls, [['status'], ['close', 'task-a']]);
  assert.equal(execution.ok, true);
  assert.deepEqual(execution.steps.map(step => [step.action, step.status]), [
    ['wait', 'succeeded'],
    ['leave_open', 'skipped'],
    ['close', 'succeeded'],
  ]);
  assert.equal(execution.steps[0].result.receipt.data.tasks[0].status, 'ready');
});

test('cleanup leaves a task open when the queued request settles unknown', async () => {
  let resolveStatus;
  const statusReply = new Promise(resolve => {
    resolveStatus = resolve;
  });
  const calls = [];
  const cleanup = cleanupTaskWithCli({
    taskId: 'task-a',
    verdicts: [nonTerminal()],
    invoke: async arguments_ => {
      calls.push(arguments_);
      if (arguments_[0] === 'status') {
        await statusReply;
        return {
          exitCode: 0,
          reply: {
            ok: true,
            data: {
              tasks: [{
                taskId: 'task-a',
                status: 'task_blocked',
                blockedBy: { operationId: 'operation-running' },
              }],
            },
          },
        };
      }
      throw new Error(`ordinary close must not run after a blocked wait: ${arguments_.join(' ')}`);
    },
    closeArguments: () => ['close', 'task-a'],
    inspectArguments: () => ['inspect', 'task-a'],
    statusArguments: () => ['status'],
  });

  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, [['status']]);
  resolveStatus();

  const execution = await cleanup;
  assert.deepEqual(calls, [['status']]);
  assert.equal(execution.ok, false);
  assert.deepEqual(execution.steps.map(step => step.status), [
    'succeeded',
    'left_open',
    'skipped',
  ]);
});

test('cleanup CLI adapter rejects an unknown close receipt status', async () => {
  const execution = await cleanupTaskWithCli({
    taskId: 'task-a',
    verdicts: [verdict()],
    invoke: async () => ({
      exitCode: 0,
      reply: {
        ok: true,
        data: { taskId: 'task-a', status: 'unknown' },
      },
    }),
    closeArguments: () => ['close', 'task-a'],
    inspectArguments: () => ['inspect', 'task-a'],
    statusArguments: () => ['status'],
  });

  assert.equal(execution.ok, false);
  assert.equal(execution.steps[0].status, 'failed');
  assert.match(execution.steps[0].error, /explicit success/);
});

test('cleanup CLI adapter rejects a timed-out close with a parsed success reply', async () => {
  const execution = await cleanupTaskWithCli({
    taskId: 'task-a',
    verdicts: [verdict()],
    invoke: async () => ({
      exitCode: 0,
      reply: {
        ok: true,
        data: { taskId: 'task-a', status: 'closed' },
      },
      timedOut: true,
      adapterFailure: {
        kind: 'timeout',
        message: 'close timed out after a parsed reply',
        processStarted: true,
      },
    }),
    closeArguments: () => ['close', 'task-a'],
    inspectArguments: () => ['inspect', 'task-a'],
    statusArguments: () => ['status'],
  });

  assert.equal(execution.ok, false);
  assert.equal(execution.steps[0].status, 'failed');
});

test('cleanup CLI adapter does not let a timed-out status wait settle the task', async () => {
  const calls = [];
  const execution = await cleanupTaskWithCli({
    taskId: 'task-a',
    verdicts: [nonTerminal()],
    invoke: async arguments_ => {
      calls.push(arguments_);
      if (arguments_[0] === 'status') {
        return {
          exitCode: 0,
          reply: {
            ok: true,
            data: { tasks: [{ taskId: 'task-a', status: 'ready' }] },
          },
          timedOut: true,
          adapterFailure: {
            kind: 'timeout',
            message: 'status timed out after a parsed reply',
            processStarted: true,
          },
        };
      }
      throw new Error('ordinary close must not run after an unknown wait');
    },
    closeArguments: () => ['close', 'task-a'],
    inspectArguments: () => ['inspect', 'task-a'],
    statusArguments: () => ['status'],
  });

  assert.deepEqual(calls, [['status']]);
  assert.equal(execution.ok, false);
  assert.deepEqual(execution.steps.map(step => step.status), [
    'failed',
    'skipped',
    'skipped',
  ]);
});

test('cleanup CLI adapter retains a failed wait receipt', async () => {
  const execution = await cleanupTaskWithCli({
    taskId: 'task-a',
    verdicts: [nonTerminal()],
    invoke: async () => ({
      exitCode: 5,
      reply: {
        ok: false,
        error: {
          code: 'worker_timeout',
          message: 'status receipt was lost',
        },
      },
    }),
    closeArguments: () => ['close', 'task-a'],
    inspectArguments: () => ['inspect', 'task-a'],
    statusArguments: () => ['status'],
  });

  assert.equal(execution.ok, false);
  assert.equal(execution.steps[0].action, 'wait');
  assert.equal(execution.steps[0].status, 'failed');
  assert.equal(execution.steps[0].result.receipt.error.code, 'worker_timeout');
});

test('cleanup CLI adapter records inspection evidence and resolves only terminal checks', async () => {
  const calls = [];
  const execution = await cleanupTaskWithCli({
    taskId: 'task-a',
    verdicts: [unknown({ operationId: 'operation-file', kind: 'file' })],
    invoke: async arguments_ => {
      calls.push(arguments_);
      if (arguments_[0] === 'inspect') {
        return {
          exitCode: 0,
          reply: {
            ok: true,
            data: { status: 'verified_applied' },
          },
        };
      }
      if (arguments_[0] === 'status') {
        return {
          exitCode: 0,
          reply: {
            ok: true,
            data: {
              tasks: [{
                taskId: 'task-a',
                targetId: 'target-a',
                bridgeInstanceId: 'bridge-a',
              }],
            },
          },
        };
      }
      return {
        exitCode: 0,
        reply: { ok: true, data: { taskId: 'task-a', status: 'closed' } },
      };
    },
    closeArguments: () => ['close', 'task-a'],
    inspectArguments: () => ['inspect', 'task-a'],
    statusArguments: () => ['status'],
  });

  assert.deepEqual(calls, [
    ['inspect', 'task-a'],
    ['status'],
    ['close', 'task-a'],
  ]);
  assert.equal(execution.ok, true);
  assert.deepEqual(execution.steps.map(step => [step.action, step.status]), [
    ['inspect', 'succeeded'],
    ['close', 'succeeded'],
    ['leave_open', 'skipped'],
  ]);
  assert.equal(execution.operations.length, 1);
  assert.equal(execution.operations[0].verdict, VERDICT.TERMINAL);
  assert.equal(execution.operations[0].evidence.status, 'verified_applied');
  assert.equal(execution.operations[0].expectedTransport, 'either');
  assert.equal(execution.operations[0].evidence.transport.kind, 'bridge');
  assert.equal(execution.operations[0].transportMatches, true);
  assert.equal(execution.operations[0].transportSource, 'task-status');
  assert.equal(execution.steps[0].result.transportProbe.applied, 1);
});

test('cleanup inspection stays unresolved when task status shows a terminal', async () => {
  const calls = [];
  const execution = await cleanupTaskWithCli({
    taskId: 'task-a',
    verdicts: [unknown({ operationId: 'operation-file', kind: 'file' })],
    invoke: async arguments_ => {
      calls.push(arguments_);
      if (arguments_[0] === 'inspect') {
        return {
          exitCode: 0,
          reply: {
            ok: true,
            data: { status: 'verified_applied' },
          },
        };
      }
      if (arguments_[0] === 'status') {
        return {
          exitCode: 0,
          reply: {
            ok: true,
            data: {
              tasks: [{
                taskId: 'task-a',
                targetId: 'target-a',
                bridgeInstanceId: 'bridge-a',
                tty: '/dev/pts/7',
                pid: 777,
              }],
            },
          },
        };
      }
      throw new Error('ordinary close must not run without transport proof');
    },
    closeArguments: () => ['close', 'task-a'],
    inspectArguments: () => ['inspect', 'task-a'],
    statusArguments: () => ['status'],
  });

  assert.deepEqual(calls, [['inspect', 'task-a'], ['status']]);
  assert.equal(execution.ok, false);
  assert.equal(execution.steps[0].result.resolved, false);
  assert.equal(execution.steps[0].result.status, 'inspection_transport_unknown');
  assert.equal(execution.operations[0].evidence.transport.kind, 'unknown');
  assert.equal(execution.operations[0].transportMatches, false);
});

test('cleanup inspection stays unresolved when its transport probe fails', async () => {
  const calls = [];
  const execution = await cleanupTaskWithCli({
    taskId: 'task-a',
    verdicts: [unknown({ operationId: 'operation-file', kind: 'file' })],
    invoke: async arguments_ => {
      calls.push(arguments_);
      if (arguments_[0] === 'inspect') {
        return {
          exitCode: 0,
          reply: {
            ok: true,
            data: { status: 'verified_applied' },
          },
        };
      }
      if (arguments_[0] === 'status') {
        return {
          exitCode: 5,
          reply: {
            ok: false,
            error: {
              code: 'worker_timeout',
              message: 'transport probe receipt was lost',
            },
          },
        };
      }
      throw new Error('ordinary close must not run without transport proof');
    },
    closeArguments: () => ['close', 'task-a'],
    inspectArguments: () => ['inspect', 'task-a'],
    statusArguments: () => ['status'],
  });

  assert.deepEqual(calls, [['inspect', 'task-a'], ['status']]);
  assert.equal(execution.ok, false);
  assert.equal(execution.steps[0].result.resolved, false);
  assert.equal(execution.steps[0].result.status, 'worker_timeout');
  assert.equal(execution.operations[0].transportMatches, false);
});

test('cleanup inspection ignores a timed-out status snapshot', async () => {
  const calls = [];
  const execution = await cleanupTaskWithCli({
    taskId: 'task-a',
    verdicts: [unknown({ operationId: 'operation-file', kind: 'file' })],
    invoke: async arguments_ => {
      calls.push(arguments_);
      if (arguments_[0] === 'inspect') {
        return {
          exitCode: 0,
          reply: {
            ok: true,
            data: { status: 'verified_applied' },
          },
        };
      }
      if (arguments_[0] === 'status') {
        return {
          exitCode: 0,
          reply: {
            ok: true,
            data: {
              tasks: [{
                taskId: 'task-a',
                targetId: 'target-a',
                bridgeInstanceId: 'bridge-a',
              }],
            },
          },
          timedOut: true,
          adapterFailure: {
            kind: 'timeout',
            message: 'status timed out after a parsed reply',
            processStarted: true,
          },
        };
      }
      throw new Error('ordinary close must not run after a timed-out status probe');
    },
    closeArguments: () => ['close', 'task-a'],
    inspectArguments: () => ['inspect', 'task-a'],
    statusArguments: () => ['status'],
  });

  assert.deepEqual(calls, [['inspect', 'task-a'], ['status']]);
  assert.equal(execution.ok, false);
  assert.equal(execution.steps[0].result.resolved, false);
  assert.equal(execution.steps[0].result.status, 'inspection_transport_unknown');
  assert.equal(execution.operations[0].transportMatches, false);
});

test('cleanup CLI adapter leaves a timed-out inspection unresolved without close', async () => {
  const calls = [];
  const execution = await cleanupTaskWithCli({
    taskId: 'task-a',
    verdicts: [unknown({ operationId: 'operation-file', kind: 'file' })],
    invoke: async arguments_ => {
      calls.push(arguments_);
      if (arguments_[0] === 'inspect') {
        return {
          exitCode: 0,
          reply: {
            ok: true,
            data: { status: 'verified_applied' },
          },
          timedOut: true,
          adapterFailure: {
            kind: 'timeout',
            message: 'inspection timed out after a parsed reply',
            processStarted: true,
          },
        };
      }
      throw new Error('ordinary close must not run after an unknown inspection');
    },
    closeArguments: () => ['close', 'task-a'],
    inspectArguments: () => ['inspect', 'task-a'],
    statusArguments: () => ['status'],
  });

  assert.deepEqual(calls, [['inspect', 'task-a']]);
  assert.equal(execution.ok, false);
  assert.deepEqual(execution.steps.map(step => [step.action, step.status]), [
    ['inspect', 'succeeded'],
    ['close', 'skipped'],
    ['leave_open', 'left_open'],
  ]);
  assert.equal(execution.steps[0].result.resolved, false);
  assert.equal(execution.operations[0].verdict, VERDICT.UNKNOWN);
  assert.equal(execution.operations[0].reason, 'adapter_failure_unknown');
});

