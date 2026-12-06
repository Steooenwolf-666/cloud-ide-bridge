import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  recordBenchmarkOperation,
  runFrozenBenchmark,
  summarizeSamples,
  workloadIntervalsOverlap,
} from '../scripts/frozen-benchmark.mjs';
import { VERDICT } from '../scripts/validation/policy.mjs';

test('frozen benchmark summary excludes failures from median and sample P95', () => {
  const summary = summarizeSamples([
    { outcome: 'passed', ms: 300 },
    { outcome: 'passed', ms: 100 },
    { outcome: 'timeout_unknown', ms: 25 },
    { outcome: 'passed', ms: 200 },
  ]);

  assert.deepEqual(summary, {
    attempted: 4,
    passed: 3,
    failed: 1,
    failureRate: 0.25,
    medianMs: 200,
    p95Ms: 300,
    outcomes: {
      passed: 3,
      timeout_unknown: 1,
    },
    timeouts: 1,
    resultUnknown: 1,
    retries: 0,
  });
});

test('frozen benchmark summary does not count unresolved workload cleanup as passed', () => {
  const summary = summarizeSamples([
    { outcome: 'passed', ms: 100, cleanup: { ok: true } },
    { outcome: 'passed', ms: 200, cleanup: { ok: false } },
  ]);

  assert.equal(summary.attempted, 2);
  assert.equal(summary.passed, 1);
  assert.equal(summary.failed, 1);
  assert.equal(summary.medianMs, 100);
  assert.equal(summary.failureRate, 0.5);
  assert.deepEqual(summary.outcomes, {
    passed: 1,
    cleanup_failed: 1,
  });
});

test('frozen benchmark requires intersecting task intervals', () => {
  assert.equal(workloadIntervalsOverlap({
    startedAtMs: 10,
    endedAtMs: 100,
  }, {
    startedAtMs: 90,
    endedAtMs: 200,
  }), true);
  assert.equal(workloadIntervalsOverlap({
    startedAtMs: 10,
    endedAtMs: 100,
  }, {
    startedAtMs: 100,
    endedAtMs: 200,
  }), false);
});

test('frozen benchmark records a successful job log as terminal Bridge evidence', () => {
  const operationRecords = [];
  const context = {
    operationRecords,
    transportExpectations: undefined,
  };
  const task = { taskId: 'bench-a', root: '/cloud/a' };
  recordBenchmarkOperation(context, task, 'job_start', {
    exitCode: 0,
    reply: {
      ok: true,
      data: {
        operationId: 'job-a',
        taskId: 'bench-a',
        root: '/cloud/a',
        status: 'running',
        exitCode: null,
        targetId: 'target-a',
        bridgeInstanceId: 'bridge-a',
        processId: 42,
      },
    },
  });
  const log = recordBenchmarkOperation(context, task, 'job_log', {
    exitCode: 0,
    reply: {
      ok: true,
      data: {
        offset: 0,
        nextOffset: 12,
        totalBytes: 12,
        contentBase64: Buffer.from('BENCH_JOB_OK').toString('base64'),
        complete: true,
      },
    },
  });

  assert.equal(log.operationRecord.evidence.status, 'succeeded');
  assert.equal(log.operationRecord.verdict, VERDICT.TERMINAL);
  assert.equal(log.operationRecord.evidence.transport.kind, 'bridge');
  assert.equal(log.transportMatched, true);
});

test('frozen benchmark cancels a task whose seed run result is unknown', async () => {
  const calls = [];
  let taskA;
  const result = await runFrozenBenchmark({
    laneA: '/cloud/a',
    laneB: '/cloud/b',
    invoke: async arguments_ => {
      calls.push(arguments_);
      const taskId = arguments_[arguments_.indexOf('--task') + 1];
      const root = arguments_[arguments_.indexOf('--root') + 1];
      if (arguments_[0] === 'run') {
        const command = arguments_[arguments_.indexOf('--command') + 1];
        if (command.includes('BENCH_PREPARED')) {
          taskA ??= taskId;
          return {
            exitCode: 5,
            reply: {
              ok: false,
              error: {
                code: 'submission_unknown',
                message: 'seed receipt was lost',
                retryable: false,
              },
            },
          };
        }
        if (command.includes('BENCH_COLD_A')) taskA = taskId;
        return {
          exitCode: 0,
          reply: {
            ok: true,
            data: {
              operationId: `cold-${command.includes('_A') ? 'a' : 'b'}`,
              taskId,
              root,
              status: 'succeeded',
              exitCode: 0,
              output: command.includes('_A') ? 'BENCH_COLD_A\n' : 'BENCH_COLD_B\n',
              targetId: command.includes('_A') ? 'target-a' : 'target-b',
              bridgeInstanceId: command.includes('_A') ? 'bridge-a' : 'bridge-b',
            },
          },
        };
      }
      if (arguments_[0] === 'task' && arguments_.includes('close')) {
        if (taskId === taskA && !arguments_.includes('--cancel')) {
          return {
            exitCode: 4,
            reply: {
              ok: false,
              error: { code: 'task_not_idle', message: 'unknown task requires cancellation' },
            },
          };
        }
        return {
          exitCode: 0,
          reply: { ok: true, data: { taskId, status: 'closed' } },
        };
      }
      throw new Error(`unexpected CIDE invocation: ${arguments_.join(' ')}`);
    },
  });

  assert.equal(result.ok, false);
  assert.equal(result.data.runs[0].steps[0].operation, 'seed');
  assert.equal(result.data.runs[0].steps[0].outcome, 'result_unknown');
  const closeCalls = calls.filter(arguments_ => arguments_[0] === 'task');
  assert.equal(closeCalls.length, 2);
  assert.equal(
    closeCalls.find(arguments_ =>
      arguments_[arguments_.indexOf('--task') + 1] === taskA).includes('--cancel'),
    true,
  );
  assert.equal(
    closeCalls.find(arguments_ =>
      arguments_[arguments_.indexOf('--task') + 1] === result.data.taskIds.b)
      .includes('--cancel'),
    false,
  );
  assert.equal(result.data.runs[0].cleanup.status, 'deferred');
  assert.equal(result.data.runs[0].cleanup.ok, false);
  assert.equal(
    calls.filter(arguments_ =>
      arguments_[0] === 'run' &&
      arguments_[arguments_.indexOf('--command') + 1].includes('BENCH_CLEANED')).length,
    0,
  );
  assert.equal(result.data.cleanup.tasks.every(task => task.ok), true);
  assert.equal(result.data.cleanup.localTemporaryDirectoryRemoved, true);
});

test('frozen benchmark never treats a successful envelope with unknown status as close-safe', async () => {
  const calls = [];
  let taskA;
  let taskB;
  const result = await runFrozenBenchmark({
    laneA: '/cloud/a',
    laneB: '/cloud/b',
    invoke: async arguments_ => {
      calls.push(arguments_);
      const taskId = arguments_[arguments_.indexOf('--task') + 1];
      const root = arguments_[arguments_.indexOf('--root') + 1];
      if (arguments_[0] === 'run') {
        const command = arguments_[arguments_.indexOf('--command') + 1];
        if (command.includes('BENCH_COLD_A')) taskA = taskId;
        if (command.includes('BENCH_COLD_B')) taskB = taskId;
        if (command.includes('BENCH_COLD_A')) {
          return {
            exitCode: 0,
            reply: {
              ok: true,
              data: {
                operationId: 'cold-a-unknown',
                taskId,
                root,
                status: 'unknown',
                exitCode: null,
                targetId: 'target-a',
                bridgeInstanceId: 'bridge-a',
              },
            },
          };
        }
        return {
          exitCode: 0,
          reply: {
            ok: true,
            data: {
              operationId: `cold-${taskId}`,
              taskId,
              root,
              status: 'succeeded',
              exitCode: 0,
              output: 'BENCH_COLD_B\n',
              targetId: 'target-b',
              bridgeInstanceId: 'bridge-b',
            },
          },
        };
      }
      if (arguments_[0] === 'task' && arguments_.includes('close')) {
        if (taskId === taskA && !arguments_.includes('--cancel')) {
          return {
            exitCode: 4,
            reply: {
              ok: false,
              error: { code: 'task_not_idle', message: 'unknown task requires cancellation' },
            },
          };
        }
        return {
          exitCode: 0,
          reply: { ok: true, data: { taskId, status: 'closed' } },
        };
      }
      throw new Error(`unexpected CIDE invocation: ${arguments_.join(' ')}`);
    },
  });

  assert.equal(result.ok, false);
  assert.equal(result.data.cold[0].steps[0].verdict, 'unknown');
  assert.equal(result.data.cold[0].steps[0].verdictReason, 'unknown_status');
  assert.equal(
    result.data.operations.find(operation =>
      operation.evidence.taskId === taskA && operation.evidence.operationId === 'cold-a-unknown')
      .evidence.status,
    'unknown',
  );
  const closeCalls = calls.filter(arguments_ =>
    arguments_[0] === 'task' && arguments_[1] === 'close');
  assert.equal(
    closeCalls.find(arguments_ =>
      arguments_[arguments_.indexOf('--task') + 1] === taskA).includes('--cancel'),
    true,
  );
  assert.equal(
    closeCalls.find(arguments_ =>
      arguments_[arguments_.indexOf('--task') + 1] === result.data.taskIds.b)
      .includes('--cancel'),
    false,
  );
});

test('frozen benchmark cancels after an unknown cleanup run instead of ordinary close', async () => {
  const calls = [];
  let taskA;
  let taskB;
  let cleanupRuns = 0;
  const result = await runFrozenBenchmark({
    laneA: '/cloud/a',
    laneB: '/cloud/b',
    invoke: async arguments_ => {
      calls.push(arguments_);
      const taskId = arguments_[arguments_.indexOf('--task') + 1];
      const root = arguments_[arguments_.indexOf('--root') + 1];
      const side = arguments_.includes('/cloud/a') ? 'a' : 'b';
      if (arguments_[0] === 'run') {
        const command = arguments_[arguments_.indexOf('--command') + 1];
        if (command.includes('BENCH_COLD_A')) taskA = taskId;
        if (command.includes('BENCH_COLD_B')) taskB = taskId;
        if (command.includes('BENCH_COLD_')) {
          return {
            exitCode: 0,
            reply: {
              ok: true,
              data: {
                operationId: `cold-${side}`,
                taskId,
                root,
                status: 'succeeded',
                exitCode: 0,
                output: `BENCH_COLD_${side.toUpperCase()}\n`,
                targetId: `target-${side}`,
                bridgeInstanceId: `bridge-${side}`,
              },
            },
          };
        }
        if (command.includes('BENCH_PREPARED')) {
          taskA ??= taskId;
          return {
            exitCode: 0,
            reply: {
              ok: true,
              data: {
                operationId: 'seed-a',
                taskId,
                root,
                status: 'succeeded',
                exitCode: 0,
                output: 'BENCH_PREPARED\n',
                targetId: 'target-a',
                bridgeInstanceId: 'bridge-a',
              },
            },
          };
        }
        if (command.includes('BENCH_CLEANED')) {
          cleanupRuns += 1;
          throw Object.assign(new Error('cleanup run timed out'), { code: 'timeout' });
        }
      }
      if (arguments_[0] === 'file') {
        return {
          exitCode: 0,
          reply: {
            ok: true,
            data: {
              operationId: 'discover-a',
              taskId,
              root,
              status: 'succeeded',
              entries: [],
              targetId: 'target-a',
              bridgeInstanceId: 'bridge-a',
            },
          },
        };
      }
      if (arguments_[0] === 'task' && arguments_.includes('close')) {
        return {
          exitCode: 0,
          reply: { ok: true, data: { taskId, status: 'closed' } },
        };
      }
      throw new Error(`unexpected CIDE invocation: ${arguments_.join(' ')}`);
    },
  });

  assert.equal(result.ok, false);
  assert.equal(cleanupRuns, 1);
  assert.equal(result.data.runs[0].cleanup.ok, false);
  assert.equal(result.data.runs[0].cleanup.verdict, 'unknown');
  assert.equal(
    result.data.operations.find(operation => operation.operation === 'cleanup_run')
      .evidence.adapterFailure.kind,
    'timeout',
  );
  const closeCalls = calls.filter(arguments_ =>
    arguments_[0] === 'task' && arguments_[1] === 'close');
  assert.equal(
    closeCalls.find(arguments_ =>
      arguments_[arguments_.indexOf('--task') + 1] === taskA).includes('--cancel'),
    true,
  );
  assert.equal(
    closeCalls.find(arguments_ =>
      arguments_[arguments_.indexOf('--task') + 1] === taskB).includes('--cancel'),
    false,
  );
});

test('frozen benchmark fails a successful cleanup run without observed transport', async () => {
  let taskA;
  const result = await runFrozenBenchmark({
    laneA: '/cloud/a',
    laneB: '/cloud/b',
    invoke: async arguments_ => {
      const taskId = arguments_[arguments_.indexOf('--task') + 1];
      const root = arguments_[arguments_.indexOf('--root') + 1];
      const side = arguments_.includes('/cloud/a') ? 'a' : 'b';
      if (arguments_[0] === 'run') {
        const command = arguments_[arguments_.indexOf('--command') + 1];
        if (command.includes('BENCH_COLD_A')) taskA = taskId;
        if (command.includes('BENCH_COLD_')) {
          return {
            exitCode: 0,
            reply: {
              ok: true,
              data: {
                operationId: `cold-${side}`,
                taskId,
                root,
                status: 'succeeded',
                exitCode: 0,
                output: `BENCH_COLD_${side.toUpperCase()}\n`,
                targetId: `target-${side}`,
                bridgeInstanceId: `bridge-${side}`,
              },
            },
          };
        }
        if (command.includes('BENCH_PREPARED')) {
          taskA ??= taskId;
          return {
            exitCode: 0,
            reply: {
              ok: true,
              data: {
                operationId: 'seed-a',
                taskId,
                root,
                status: 'succeeded',
                exitCode: 0,
                output: 'BENCH_PREPARED\n',
                targetId: 'target-a',
                bridgeInstanceId: 'bridge-a',
              },
            },
          };
        }
        if (command.includes('BENCH_CLEANED')) {
          return {
            exitCode: 0,
            reply: {
              ok: true,
              data: {
                operationId: 'cleanup-a',
                taskId,
                root,
                status: 'succeeded',
                exitCode: 0,
                output: 'BENCH_CLEANED\n',
              },
            },
          };
        }
      }
      if (arguments_[0] === 'file') {
        return {
          exitCode: 0,
          reply: {
            ok: true,
            data: {
              operationId: 'discover-a',
              taskId,
              root,
              status: 'succeeded',
              entries: [],
              targetId: 'target-a',
              bridgeInstanceId: 'bridge-a',
            },
          },
        };
      }
      if (arguments_[0] === 'task' && arguments_.includes('close')) {
        return {
          exitCode: 0,
          reply: { ok: true, data: { taskId, status: 'closed' } },
        };
      }
      throw new Error(`unexpected CIDE invocation: ${arguments_.join(' ')}`);
    },
  });

  assert.equal(result.ok, false);
  assert.equal(result.data.runs[0].cleanup.ok, false);
  assert.equal(result.data.runs[0].cleanup.verdict, 'terminal');
  assert.equal(result.data.runs[0].cleanup.transportMatches, false);
  assert.equal(
    result.data.operations.find(operation =>
      operation.operation === 'cleanup_run' &&
      operation.evidence.taskId === taskA).evidence.transport.kind,
    'unknown',
  );
});

test('frozen benchmark proves file transport from a task with no terminal', async () => {
  const calls = [];
  const knownTasks = new Map();
  const result = await runFrozenBenchmark({
    laneA: '/cloud/a',
    laneB: '/cloud/b',
    invoke: async arguments_ => {
      calls.push(arguments_);
      const taskId = arguments_[arguments_.indexOf('--task') + 1];
      const root = arguments_[arguments_.indexOf('--root') + 1];
      if (taskId) knownTasks.set(taskId, arguments_.includes('/cloud/a') ? 'a' : 'b');
      if (arguments_[0] === 'run') {
        const command = arguments_[arguments_.indexOf('--command') + 1];
        const side = arguments_.includes('/cloud/a') ? 'a' : 'b';
        if (command.includes('BENCH_COLD_')) {
          return {
            exitCode: 0,
            reply: {
              ok: true,
              data: {
                operationId: `cold-${side}`,
                taskId,
                root,
                status: 'succeeded',
                exitCode: 0,
                output: `BENCH_COLD_${side.toUpperCase()}\n`,
                targetId: `target-${side}`,
                bridgeInstanceId: `bridge-${side}`,
              },
            },
          };
        }
        if (command.includes('BENCH_PREPARED')) {
          return {
            exitCode: 0,
            reply: {
              ok: true,
              data: {
                operationId: 'seed-a',
                taskId,
                root,
                status: 'succeeded',
                exitCode: 0,
                output: 'BENCH_PREPARED\n',
                targetId: 'target-a',
                bridgeInstanceId: 'bridge-a',
              },
            },
          };
        }
        if (command.includes('BENCH_CLEANED')) {
          return {
            exitCode: 0,
            reply: {
              ok: true,
              data: {
                operationId: 'cleanup-a',
                taskId,
                root,
                status: 'succeeded',
                exitCode: 0,
                output: 'BENCH_CLEANED\n',
              },
            },
          };
        }
      }
      if (arguments_[0] === 'file') {
        const action = arguments_[1];
        if (action === 'list') {
          return {
            exitCode: 0,
            reply: {
              ok: true,
              data: {
                operationId: 'discover-a',
                taskId,
                root,
                status: 'succeeded',
                entries: [{ name: 'sample.py', type: 'file', size: 1 }],
              },
            },
          };
        }
        return {
          exitCode: 0,
          reply: {
            ok: true,
            data: {
              operationId: 'read-a',
              taskId,
              root,
              status: 'succeeded',
              content: 'not the frozen source',
              hash: 'unexpected',
            },
          },
        };
      }
      if (arguments_[0] === 'status') {
        return {
          exitCode: 0,
          reply: {
            ok: true,
            data: {
              tasks: [...knownTasks].map(([knownTaskId, side]) => ({
                taskId: knownTaskId,
                status: 'ready',
                targetId: `target-${side}`,
                bridgeInstanceId: `bridge-${side}`,
                tty: null,
                pid: null,
              })),
            },
          },
        };
      }
      if (arguments_[0] === 'task' && arguments_.includes('close')) {
        return {
          exitCode: 0,
          reply: { ok: true, data: { taskId, status: 'closed' } },
        };
      }
      throw new Error(`unexpected CIDE invocation: ${arguments_.join(' ')}`);
    },
  });

  assert.equal(result.ok, false);
  const discover = result.data.runs[0].steps.find(step => step.operation === 'discover');
  assert.equal(discover.outcome, 'passed');
  assert.equal(discover.transport.kind, 'bridge');
  assert.equal(discover.transport.bridgeInstanceId, 'bridge-a');
  assert.equal(
    result.data.operations.find(operation => operation.operation === 'discover')
      .transportSource,
    'task-status',
  );
  assert.equal(calls.filter(arguments_ => arguments_[0] === 'status').length > 0, true);
});

test('frozen benchmark rejects overlapping roots before invoking CIDE', async () => {
  let invoked = false;
  const result = await runFrozenBenchmark({
    laneA: '/cloud/project/',
    laneB: '/cloud/project/lane-b',
    invoke: async () => {
      invoked = true;
      throw new Error('must not run');
    },
  });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'invalid_lanes');
  assert.equal(invoked, false);
});
