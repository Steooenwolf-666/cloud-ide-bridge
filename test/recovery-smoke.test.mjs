import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cleanupRecoveryOwnership } from '../scripts/recovery-smoke.mjs';
import { classifyOperation } from '../scripts/validation/policy.mjs';

function unknownVerdict({ taskId = 'alpha', operationId = 'operation-a', kind = 'file' } = {}) {
  return classifyOperation({
    taskId,
    operationId,
    kind,
    ok: false,
    errorCode: 'submission_unknown',
    cliExitCode: 5,
  });
}

test('recovery cleanup closes only targets owned by the failed run', async () => {
  const requested = [];
  const closedTargets = [];
  const pages = new Set(['target-alpha', 'target-beta', 'foreign-target']);
  let workerClosed = false;
  const cleanup = await cleanupRecoveryOwnership({
    socketPath: '/tmp/recovery.sock',
    endpoint: 'ws://127.0.0.1:9222/devtools/browser/test',
    taskIds: ['alpha', 'beta'],
    ownedTargetIds: ['target-alpha', 'target-beta'],
    worker: {
      async close() { workerClosed = true; },
    },
    requestTaskClose: async (socketPath, request) => {
      requested.push({ socketPath, request });
      if (request.taskId === 'beta') throw new Error('worker already stopped');
      return { ok: true, data: { status: 'closed' } };
    },
    listPageTargets: async () => [...pages],
    closeOwnedTarget: async (endpoint, targetId) => {
      closedTargets.push({ endpoint, targetId });
      pages.delete(targetId);
    },
  });

  assert.equal(workerClosed, true);
  assert.deepEqual(requested.map(entry => entry.request), [
    { op: 'task.close', taskId: 'alpha' },
    { op: 'task.close', taskId: 'beta' },
  ]);
  assert.deepEqual(closedTargets.map(entry => entry.targetId), [
    'target-alpha',
    'target-beta',
  ]);
  assert.deepEqual(cleanup.remainingTargetIds, ['foreign-target']);
  assert.equal(cleanup.ok, false);
  assert.equal(cleanup.workerCloseError, null);
});

test('recovery cleanup rejects missing or ambiguous close receipts', async () => {
  const responses = [
    {
      name: 'missing receipt',
      response: null,
    },
    {
      name: 'unknown status',
      response: { ok: true, data: { status: 'unknown' } },
    },
    {
      name: 'failed receipt',
      response: {
        ok: false,
        error: { code: 'worker_timeout', message: 'close reply was lost' },
      },
    },
  ];

  for (const row of responses) {
    const pages = new Set(['target-alpha', 'foreign-target']);
    const cleanup = await cleanupRecoveryOwnership({
      socketPath: '/tmp/recovery.sock',
      endpoint: 'ws://127.0.0.1:9222/devtools/browser/test',
      taskIds: ['alpha'],
      ownedTargetIds: ['target-alpha'],
      taskTargets: { alpha: 'target-alpha' },
      worker: {
        async close() {},
      },
      requestTaskClose: async () => row.response,
      listPageTargets: async () => [...pages],
      closeOwnedTarget: async (endpoint, targetId) => {
        pages.delete(targetId);
      },
    });

    assert.equal(cleanup.ok, false, row.name);
    assert.equal(cleanup.tasks[0].steps[0].status, 'failed', row.name);
    assert.deepEqual(cleanup.preservedOwnedTargets, ['target-alpha'], row.name);
    assert.deepEqual(
      cleanup.remainingTargetIds,
      ['target-alpha', 'foreign-target'],
      row.name,
    );
  }
});

test('recovery cleanup leaves a task and target open without ownership proof', async () => {
  const requested = [];
  const pages = new Set(['target-alpha', 'foreign-target']);
  const cleanup = await cleanupRecoveryOwnership({
    socketPath: '/tmp/recovery.sock',
    endpoint: 'ws://127.0.0.1:9222/devtools/browser/test',
    taskIds: ['alpha'],
    ownedTargetIds: ['target-alpha'],
    taskTargets: { alpha: 'target-alpha' },
    operationVerdicts: [],
    ownsTask: false,
    worker: {
      async close() {},
    },
    requestTaskClose: async (socketPath, request) => {
      requested.push(request);
      return { ok: true, data: { status: 'closed' } };
    },
    listPageTargets: async () => [...pages],
    closeOwnedTarget: async (endpoint, targetId) => {
      pages.delete(targetId);
    },
  });

  assert.deepEqual(requested, []);
  assert.equal(cleanup.ok, false);
  assert.deepEqual(cleanup.tasks[0].steps.map(step => step.action), ['leave_open']);
  assert.deepEqual(cleanup.preservedOwnedTargets, ['target-alpha']);
  assert.deepEqual(cleanup.remainingTargetIds, ['target-alpha', 'foreign-target']);
});

test('recovery cleanup cancels command unknowns without retrying ordinary close', async () => {
  const requested = [];
  const pages = new Set(['target-alpha', 'foreign-target']);
  const cleanup = await cleanupRecoveryOwnership({
    socketPath: '/tmp/recovery.sock',
    endpoint: 'ws://127.0.0.1:9222/devtools/browser/test',
    taskIds: ['alpha'],
    ownedTargetIds: ['target-alpha'],
    taskTargets: { alpha: 'target-alpha' },
    operationVerdicts: [unknownVerdict({
      operationId: 'operation-command',
      kind: 'command',
    })],
    worker: {
      async close() {},
    },
    requestTaskClose: async (socketPath, request) => {
      requested.push({ socketPath, request });
      return { ok: true, data: { status: 'closed' } };
    },
    listPageTargets: async () => [...pages],
    closeOwnedTarget: async (endpoint, targetId) => {
      pages.delete(targetId);
    },
  });

  assert.deepEqual(requested.map(entry => entry.request), [{
    op: 'task.close',
    taskId: 'alpha',
    cancel: true,
  }]);
  assert.equal(cleanup.ok, true);
  assert.deepEqual(cleanup.closedTargets, ['target-alpha']);
});

test('recovery cleanup leaves unresolved unknown work and its owned target open', async () => {
  const requested = [];
  const pages = new Set(['target-alpha', 'foreign-target']);
  const cleanup = await cleanupRecoveryOwnership({
    socketPath: '/tmp/recovery.sock',
    endpoint: 'ws://127.0.0.1:9222/devtools/browser/test',
    taskIds: ['alpha'],
    ownedTargetIds: ['target-alpha'],
    taskTargets: { alpha: 'target-alpha' },
    operationVerdicts: [unknownVerdict()],
    worker: {
      async close() {},
    },
    requestTaskClose: async (socketPath, request) => {
      requested.push({ socketPath, request });
      return { ok: true, data: { status: 'closed' } };
    },
    listPageTargets: async () => [...pages],
    closeOwnedTarget: async (endpoint, targetId) => {
      pages.delete(targetId);
    },
  });

  assert.deepEqual(requested, []);
  assert.equal(cleanup.ok, false);
  assert.deepEqual(cleanup.preservedOwnedTargets, ['target-alpha']);
  assert.deepEqual(cleanup.remainingTargetIds, ['target-alpha', 'foreign-target']);
});

test('recovery cleanup resolves an unknown file only through shared inspection', async () => {
  const requested = [];
  const inspections = [];
  const pages = new Set(['target-alpha']);
  const cleanup = await cleanupRecoveryOwnership({
    socketPath: '/tmp/recovery.sock',
    endpoint: 'ws://127.0.0.1:9222/devtools/browser/test',
    taskIds: ['alpha'],
    ownedTargetIds: ['target-alpha'],
    operationVerdicts: [unknownVerdict()],
    worker: {
      async close() {},
    },
    requestTaskClose: async (socketPath, request) => {
      requested.push(request);
      return { ok: true, data: { status: 'closed' } };
    },
    inspectUnknown: async ({ taskId, step }) => {
      inspections.push({ taskId, operationIds: step.operationIds });
      return { ok: true, resolved: true, status: 'verified_applied' };
    },
    listPageTargets: async () => [...pages],
    closeOwnedTarget: async (endpoint, targetId) => {
      pages.delete(targetId);
    },
  });

  assert.deepEqual(inspections, [{
    taskId: 'alpha',
    operationIds: ['operation-a'],
  }]);
  assert.deepEqual(requested, [{ op: 'task.close', taskId: 'alpha' }]);
  assert.equal(cleanup.ok, true);
  assert.deepEqual(cleanup.closedTargets, ['target-alpha']);
});

test('recovery cleanup keeps a failed task step failed without fallback', async () => {
  const requested = [];
  const pages = new Set(['target-alpha']);
  const cleanup = await cleanupRecoveryOwnership({
    socketPath: '/tmp/recovery.sock',
    endpoint: 'ws://127.0.0.1:9222/devtools/browser/test',
    taskIds: ['alpha'],
    ownedTargetIds: ['target-alpha'],
    taskTargets: { alpha: 'target-alpha' },
    operationVerdicts: [unknownVerdict({
      operationId: 'operation-command',
      kind: 'command',
    })],
    worker: {
      async close() {},
    },
    requestTaskClose: async (socketPath, request) => {
      requested.push(request);
      throw new Error('worker rejected cancellation');
    },
    listPageTargets: async () => [...pages],
    closeOwnedTarget: async (endpoint, targetId) => {
      pages.delete(targetId);
    },
  });

  assert.deepEqual(requested, [{
    op: 'task.close',
    taskId: 'alpha',
    cancel: true,
  }]);
  assert.equal(cleanup.ok, false);
  assert.equal(cleanup.tasks[0].steps[0].status, 'failed');
  assert.deepEqual(cleanup.preservedOwnedTargets, ['target-alpha']);
});

test('recovery cleanup preserves task plans when target listing fails', async () => {
  const cleanup = await cleanupRecoveryOwnership({
    socketPath: '/tmp/recovery.sock',
    endpoint: 'ws://127.0.0.1:9222/devtools/browser/test',
    taskIds: ['alpha'],
    ownedTargetIds: ['target-alpha'],
    taskTargets: { alpha: 'target-alpha' },
    worker: {
      async close() {},
    },
    requestTaskClose: async () => ({
      ok: true,
      data: { taskId: 'alpha', status: 'closed' },
    }),
    listPageTargets: async () => {
      throw new Error('Chrome target listing failed');
    },
    closeOwnedTarget: async () => {},
  });

  assert.equal(cleanup.ok, false);
  assert.equal(cleanup.tasks[0].plan.taskId, 'alpha');
  assert.equal(cleanup.tasks[0].steps[0].action, 'close');
  assert.match(cleanup.targetCleanupError, /target listing failed/);
});
