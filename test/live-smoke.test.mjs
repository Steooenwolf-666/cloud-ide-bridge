import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import {
  runLivePreflight,
  runLiveSmoke,
} from '../scripts/live-smoke.mjs';

function successfulReply(taskId, side, runIndex, output, exitCode = 0) {
  return {
    ok: true,
    data: {
      operationId: `operation-${runIndex}-${side}`,
      taskId,
      root: `/cloud/${side}`,
      status: exitCode === 0 ? 'succeeded' : 'command_failed',
      exitCode,
      output,
      targetId: `target-${side}`,
      tty: null,
      pid: null,
      bridgeInstanceId: `bridge-instance-${side}`,
      processId: runIndex,
      cwd: `/cloud/${side}`,
      durationMs: 50,
    },
  };
}

test('live smoke runs cold and hot pairs, validates identity and closes its tasks', async () => {
  const calls = [];
  let runs = 0;
  let operations = 0;
  let transferOperations = 0;
  const fileContents = new Map();
  const transferFiles = new Map();
  const knownTasks = new Map();
  const result = await runLiveSmoke({
    laneA: '/cloud/a',
    laneB: '/cloud/b',
    configPath: '/tmp/cide-config.json',
    stateDir: '/tmp/cide-state',
    now: (() => {
      let clock = 0;
      return () => {
        clock += 100;
        return clock;
      };
    })(),
    invoke: async arguments_ => {
      calls.push(arguments_);
      if (arguments_[0] === 'run') {
        runs += 1;
        const side = arguments_.includes('/cloud/a') ? 'a' : 'b';
        const taskId = arguments_[arguments_.indexOf('--task') + 1];
        knownTasks.set(taskId, side);
        const command = arguments_[arguments_.indexOf('--command') + 1];
        if (command.includes('CIDE_SMOKE_A')) {
          return {
            exitCode: 0,
            reply: successfulReply(taskId, side, runs, 'CIDE_SMOKE_A\n'),
          };
        }
        if (command.includes('CIDE_SMOKE_B')) {
          return {
            exitCode: 0,
            reply: successfulReply(taskId, side, runs, 'CIDE_SMOKE_B\n'),
          };
        }
        const content = fileContents.get(side);
        const remoteExitCode = content.includes('raise RuntimeError') ? 1 : 0;
        const output = content.includes('raise RuntimeError')
          ? content
          : `${content.match(/print\("([^"]+)"\)/)?.[1] ?? ''}\n`;
        return {
          exitCode: remoteExitCode === 0 ? 0 : 10,
          reply: successfulReply(taskId, side, runs, output, remoteExitCode),
        };
      }
      if (arguments_[0] === 'transfer') {
        const transferOperation = ++transferOperations;
        const action = arguments_[1];
        const side = arguments_.includes('/cloud/a') ? 'a' : 'b';
        const taskId = arguments_[arguments_.indexOf('--task') + 1];
        knownTasks.set(taskId, side);
        const root = `/cloud/${side}`;
        if (action === 'upload') {
          const source = arguments_[arguments_.indexOf('--source') + 1];
          const content = await readFile(source);
          const path = basename(source);
          const hash = createHash('sha256').update(content).digest('hex');
          transferFiles.set(`${side}:${path}`, content);
          return {
            exitCode: 0,
            reply: {
              ok: true,
              data: {
                operationId: `transfer-operation-${transferOperation}`,
                taskId,
                root,
                status: 'succeeded',
                direction: 'upload',
                files: [{
                  path,
                  canonicalPath: `${root}/${path}`,
                  hash,
                  size: content.length,
                  verified: true,
                }],
                totalBytes: content.length,
                targetId: `target-${side}`,
                bridgeInstanceId: `bridge-instance-${side}`,
                durationMs: 50,
              },
            },
          };
        }
        if (action === 'download') {
          const path = arguments_[arguments_.indexOf('--file') + 1];
          const destinationDirectory = arguments_[arguments_.indexOf('--destination') + 1];
          const content = transferFiles.get(`${side}:${path}`);
          const destination = join(destinationDirectory, basename(path));
          await writeFile(destination, content);
          const hash = createHash('sha256').update(content).digest('hex');
          return {
            exitCode: 0,
            reply: {
              ok: true,
              data: {
                operationId: `transfer-operation-${transferOperation}`,
                taskId,
                root,
                status: 'succeeded',
                direction: 'download',
                files: [{
                  path,
                  destination,
                  hash,
                  size: content.length,
                  verified: true,
                }],
                totalBytes: content.length,
                targetId: `target-${side}`,
                durationMs: 50,
              },
            },
          };
        }
      }
      if (arguments_[0] === 'file') {
        operations += 1;
        const action = arguments_[1];
        const side = arguments_.includes('/cloud/a') ? 'a' : 'b';
        const taskId = arguments_[arguments_.indexOf('--task') + 1];
        knownTasks.set(taskId, side);
        const root = `/cloud/${side}`;
        const path = arguments_[arguments_.indexOf('--path') + 1];
        const transferKey = `${side}:${path}`;
        if (action === 'delete' && transferFiles.has(transferKey)) {
          const content = transferFiles.get(transferKey);
          const hash = createHash('sha256').update(content).digest('hex');
          transferFiles.delete(transferKey);
          return {
            exitCode: 0,
            reply: {
              ok: true,
              data: {
                operationId: `file-operation-${operations}`,
                taskId,
                root,
                status: 'succeeded',
                path,
                canonicalPath: `${root}/${path}`,
                hash: null,
                content: null,
                previousHash: hash,
                verified: true,
                deleted: true,
              },
            },
          };
        }
        const contentIndex = arguments_.indexOf('--content');
        const hashIndex = arguments_.indexOf('--expected-hash');
        if (action === 'create' || action === 'update') {
          fileContents.set(side, arguments_[contentIndex + 1]);
        }
        const content = fileContents.get(side);
        const hash = createHash('sha256').update(content ?? '').digest('hex');
        if (action === 'delete') fileContents.delete(side);
        return {
          exitCode: 0,
          reply: {
            ok: true,
            data: {
              operationId: `file-operation-${operations}`,
              taskId,
              root,
              status: 'succeeded',
              path,
              canonicalPath: `${root}/.cide-smoke.py`,
              hash: action === 'delete' ? null : hash,
              content,
              previousHash: hashIndex === -1 ? undefined : arguments_[hashIndex + 1],
              verified: action !== 'read',
              deleted: action === 'delete',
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
              tasks: [...knownTasks].map(([taskId, side]) => ({
                taskId,
                status: 'ready',
                targetId: `target-${side}`,
                bridgeInstanceId: `bridge-instance-${side}`,
                tty: null,
                pid: null,
              })),
            },
          },
        };
      }
      const taskId = arguments_[arguments_.indexOf('--task') + 1];
      return {
        exitCode: 0,
        reply: { ok: true, data: { taskId, status: 'closed' } },
      };
    },
  });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.data.transferLoop.upload.a.files[0].verified, true);
  assert.equal(result.data.transferLoop.download.b.files[0].verified, true);
  assert.equal(result.data.fileLoop.success.a.output.startsWith('CIDE_FILE_OK_A_'), true);
  assert.equal(result.data.fileLoop.success.b.output.startsWith('CIDE_FILE_OK_B_'), true);
  assert.equal(result.data.operations.length, 26);
  assert.equal(result.data.operations.every(operation => operation.verdict === 'terminal'), true);
  assert.equal(
    result.data.operations.every(operation => operation.evidence.transport.kind === 'bridge'),
    true,
  );
  assert.deepEqual(
    [...new Set(result.data.operations.map(operation => operation.expectedTransport))],
    ['either', 'bridge'],
  );
  assert.equal(
    result.data.operations
      .filter(operation =>
        (operation.scenario.startsWith('file_') &&
          operation.scenario !== 'file_success_command') ||
        operation.scenario.startsWith('transfer_'))
      .every(operation => operation.expectedTransport === 'bridge'),
    true,
  );
  assert.equal(
    calls.filter(arguments_ => arguments_[0] === 'status').length > 0,
    true,
  );
  assert.equal(
    result.data.operations
      .filter(operation => operation.evidence.kind === 'file')
      .every(operation => operation.transportSource === 'task-status'),
    true,
  );
  // A download receipt carries no Bridge identity, so its transport is proved by
  // the fresh task status that follows the operation rather than by the receipt.
  assert.equal(
    result.data.operations
      .filter(operation => operation.scenario === 'transfer_download')
      .every(operation =>
        operation.evidence.transport.kind === 'bridge' &&
        operation.transportSource === 'task-status'),
    true,
  );
  assert.equal(calls.filter(arguments_ => arguments_[0] === 'run').length, 8);
  assert.equal(calls.filter(arguments_ => arguments_[0] === 'transfer').length, 4);
  assert.equal(calls.filter(arguments_ => arguments_[0] === 'file').length, 14);
  assert.equal(calls.filter(arguments_ => arguments_.includes('task') &&
    arguments_.includes('close')).length, 2);
  assert.deepEqual(
    calls.filter(arguments_ => arguments_[0] === 'run').map(arguments_ => [
      arguments_[arguments_.indexOf('--config') + 1],
      arguments_[arguments_.indexOf('--state-dir') + 1],
    ]),
    Array(8).fill(['/tmp/cide-config.json', '/tmp/cide-state']),
  );
  assert.equal(
    calls.filter(arguments_ => arguments_.includes('close'))
      .every(arguments_ => !arguments_.includes('--cancel')),
    true,
  );
});

test('live smoke cancels its unknown task after both lanes settle without retrying', async () => {
  const calls = [];
  let activeRuns = 0;
  let maxActiveRuns = 0;
  let slowLaneSettled = false;
  const result = await runLiveSmoke({
    laneA: '/cloud/a',
    laneB: '/cloud/b',
    invoke: async arguments_ => {
      calls.push(arguments_);
      if (arguments_[0] !== 'run') {
        if (arguments_[0] === 'file') {
          return {
            exitCode: 1,
            reply: {
              ok: false,
              error: { code: 'path_not_found', message: 'smoke file was not created' },
            },
          };
        }
        const taskId = arguments_[arguments_.indexOf('--task') + 1];
        return {
          exitCode: 0,
          reply: { ok: true, data: { taskId, status: 'closed' } },
        };
      }
      activeRuns += 1;
      maxActiveRuns = Math.max(maxActiveRuns, activeRuns);
      const side = arguments_.includes('/cloud/a') ? 'a' : 'b';
      if (side === 'b') {
        activeRuns -= 1;
        return {
          exitCode: 5,
          reply: {
            ok: false,
            error: {
              code: 'submission_unknown',
              message: 'fixture receipt unknown',
              retryable: false,
            },
          },
        };
      }
      await new Promise(resolve => setTimeout(resolve, 100));
      slowLaneSettled = true;
      activeRuns -= 1;
      const taskId = arguments_[arguments_.indexOf('--task') + 1];
      return { exitCode: 0, reply: successfulReply(taskId, 'a', 1) };
    },
  });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'live_smoke_failed');
  assert.equal(calls.filter(arguments_ => arguments_[0] === 'run').length, 2);
  const fileCalls = calls.filter(arguments_ => arguments_[0] === 'file');
  assert.equal(fileCalls.length, 0);
  assert.equal(calls.filter(arguments_ => arguments_.includes('close')).length, 2);
  assert.equal(maxActiveRuns, 2);
  assert.equal(slowLaneSettled, true);
  assert.equal(result.data.partialPair.aCall.reply.ok, true);
  assert.equal(
    result.data.partialPair.bCall.reply.error.code,
    'submission_unknown',
  );
  assert.equal(result.data.partialPair.operations.length, 2);
  assert.equal(
    result.data.operations.some(operation =>
      operation.side === 'a' && operation.verdict === 'terminal'),
    true,
  );
  assert.equal(
    result.data.operations.some(operation =>
      operation.side === 'b' && operation.verdict === 'unknown'),
    true,
  );
  const closeCalls = calls.filter(arguments_ => arguments_.includes('close'));
  const closeA = closeCalls.find(arguments_ =>
    arguments_[arguments_.indexOf('--task') + 1].endsWith('-a'));
  const closeB = closeCalls.find(arguments_ =>
    arguments_[arguments_.indexOf('--task') + 1].endsWith('-b'));
  assert.equal(closeA.includes('--cancel'), false);
  assert.equal(closeB.includes('--cancel'), true);
  assert.equal(
    result.data.fileCleanup.entries.find(entry => entry.side === 'b').status,
    'not_present',
  );
});

test('live smoke defers artifact cleanup for a task blocked after a file operation', async () => {
  const calls = [];
  let runs = 0;
  let fileOperations = 0;
  const result = await runLiveSmoke({
    laneA: '/cloud/a',
    laneB: '/cloud/b',
    invoke: async arguments_ => {
      calls.push(arguments_);
      const side = arguments_.includes('/cloud/a') ? 'a' : 'b';
      const taskId = arguments_[arguments_.indexOf('--task') + 1];
      const root = `/cloud/${side}`;
      if (arguments_[0] === 'run') {
        runs += 1;
        const command = arguments_[arguments_.indexOf('--command') + 1];
        return {
          exitCode: 0,
          reply: successfulReply(
            taskId,
            side,
            runs,
            command.includes('CIDE_SMOKE_A') ? 'CIDE_SMOKE_A\n' : 'CIDE_SMOKE_B\n',
          ),
        };
      }
      if (arguments_[0] === 'file') {
        fileOperations += 1;
        const action = arguments_[1];
        const content = arguments_[arguments_.indexOf('--content') + 1];
        const hash = createHash('sha256').update(content ?? '').digest('hex');
        if (action === 'read' && side === 'b') {
          return {
            exitCode: 5,
            reply: {
              ok: false,
              error: {
                code: 'submission_unknown',
                message: 'file read receipt was lost',
                operationId: 'file-unknown-b',
                retryable: false,
              },
            },
          };
        }
        if (action === 'read') {
          return {
            exitCode: 0,
            reply: {
              ok: true,
              data: {
                operationId: `file-operation-${fileOperations}`,
                taskId,
                root,
                status: 'succeeded',
                path: `.cide-smoke-${taskId}.py`,
                canonicalPath: `${root}/.cide-smoke-${taskId}.py`,
                hash,
                content,
                verified: false,
                bridgeInstanceId: `bridge-instance-${side}`,
              },
            },
          };
        }
        if (action === 'check') {
          return {
            exitCode: 0,
            reply: {
              ok: true,
              data: {
                taskId,
                status: 'verified_applied',
                operationId: 'file-unknown-b',
              },
            },
          };
        }
        return {
          exitCode: 0,
          reply: {
            ok: true,
            data: {
              operationId: `file-operation-${fileOperations}`,
              taskId,
              root,
              status: 'succeeded',
              path: `.cide-smoke-${taskId}.py`,
              canonicalPath: `${root}/.cide-smoke-${taskId}.py`,
              hash,
              content,
              verified: true,
              bridgeInstanceId: `bridge-instance-${side}`,
            },
          },
        };
      }
      return {
        exitCode: 0,
        reply: { ok: true, data: { taskId, status: 'closed' } },
      };
    },
  });

  assert.equal(result.ok, false);
  assert.equal(
    result.data.fileCleanup.entries.find(entry => entry.side === 'a').status,
    'deleted',
  );
  assert.equal(
    result.data.fileCleanup.entries.find(entry => entry.side === 'b').status,
    'deferred',
  );
  const blockedTaskCalls = calls.filter(arguments_ =>
    arguments_[arguments_.indexOf('--task') + 1] === result.data.cleanup.tasks[1].taskId &&
    arguments_[0] === 'file');
  assert.equal(blockedTaskCalls.filter(arguments_ => arguments_[1] === 'read').length, 1);
  assert.equal(blockedTaskCalls.filter(arguments_ => arguments_[1] === 'delete').length, 0);
  assert.equal(blockedTaskCalls.filter(arguments_ => arguments_[1] === 'check').length, 1);
});

test('live smoke keeps an unknown cleanup read in verdict and leaves the task open', async () => {
  const calls = [];
  let runs = 0;
  let fileOperations = 0;
  const result = await runLiveSmoke({
    laneA: '/cloud/a',
    laneB: '/cloud/b',
    invoke: async arguments_ => {
      calls.push(arguments_);
      const side = arguments_.includes('/cloud/a') ? 'a' : 'b';
      const taskId = arguments_[arguments_.indexOf('--task') + 1];
      const root = `/cloud/${side}`;
      if (arguments_[0] === 'run') {
        runs += 1;
        const command = arguments_[arguments_.indexOf('--command') + 1];
        return {
          exitCode: 0,
          reply: successfulReply(
            taskId,
            side,
            runs,
            command.includes('CIDE_SMOKE_A') ? 'CIDE_SMOKE_A\n' : 'CIDE_SMOKE_B\n',
          ),
        };
      }
      if (arguments_[0] === 'file') {
        fileOperations += 1;
        const action = arguments_[1];
        if (action === 'create') {
          return {
            exitCode: 0,
            reply: {
              ok: true,
              data: {
                operationId: `file-operation-${fileOperations}`,
                taskId,
                root,
                status: 'succeeded',
                path: `.cide-smoke-${taskId}.py`,
                hash: createHash('sha256').update('smoke').digest('hex'),
                content: 'smoke',
                verified: true,
                deleted: false,
                bridgeInstanceId: `bridge-instance-${side}`,
              },
            },
          };
        }
        if (action === 'read') {
          return {
            exitCode: 0,
            reply: {
              ok: true,
              data: {
                operationId: `cleanup-read-${side}`,
                taskId,
                status: 'succeeded',
              },
            },
            timedOut: true,
            adapterFailure: {
              kind: 'timeout',
              message: 'cleanup read timed out after a parsed reply',
              processStarted: true,
            },
          };
        }
        if (action === 'check') {
          return {
            exitCode: 5,
            reply: {
              ok: false,
              error: {
                code: 'submission_unknown',
                message: 'inspection receipt was also lost',
                retryable: false,
              },
            },
          };
        }
      }
      return { exitCode: 1, reply: null };
    },
  });

  assert.equal(result.ok, false);
  assert.equal(
    result.data.fileCleanup.entries.every(entry => entry.status === 'not_cleaned'),
    true,
  );
  assert.equal(
    result.data.operations
      .filter(operation => operation.scenario === 'cleanup_file_read')
      .every(operation =>
        operation.verdict === 'unknown' &&
        operation.evidence.adapterFailure.kind === 'timeout'),
    true,
  );
  assert.equal(
    calls.filter(arguments_ =>
      arguments_[0] === 'task' && arguments_[1] === 'close').length,
    0,
  );
  assert.equal(
    calls.filter(arguments_ => arguments_[0] === 'file' && arguments_[1] === 'check').length,
    2,
  );
});

test('live smoke cancels both tasks when both lanes report unknown results', async () => {
  const calls = [];
  const result = await runLiveSmoke({
    laneA: '/cloud/a',
    laneB: '/cloud/b',
    invoke: async arguments_ => {
      calls.push(arguments_);
      if (arguments_[0] === 'run') {
        return {
          exitCode: 5,
          reply: {
            ok: false,
            error: {
              code: 'submission_unknown',
              message: 'fixture receipt unknown',
              retryable: false,
            },
          },
        };
      }
      if (arguments_[0] === 'file') {
        return {
          exitCode: 1,
          reply: {
            ok: false,
            error: { code: 'path_not_found', message: 'smoke file was not created' },
          },
        };
      }
      const taskId = arguments_[arguments_.indexOf('--task') + 1];
      if (!arguments_.includes('--cancel')) {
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
    },
  });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'live_smoke_failed');
  assert.equal(calls.filter(arguments_ => arguments_[0] === 'run').length, 2);
  const closeCalls = calls.filter(arguments_ =>
    arguments_[0] === 'task' && arguments_[1] === 'close');
  assert.equal(closeCalls.length, 2);
  assert.equal(closeCalls.every(arguments_ => arguments_.includes('--cancel')), true);
  assert.deepEqual(result.data.cleanup.tasks.map(task => task.ok), [true, true]);
});

test('live smoke treats a successful envelope with unknown status as cancel-only', async () => {
  const calls = [];
  const result = await runLiveSmoke({
    laneA: '/cloud/a',
    laneB: '/cloud/b',
    invoke: async arguments_ => {
      calls.push(arguments_);
      if (arguments_[0] === 'run') {
        const taskId = arguments_[arguments_.indexOf('--task') + 1];
        return {
          exitCode: 0,
          reply: {
            ok: true,
            data: {
              taskId,
              operationId: `unknown-${taskId}`,
              status: 'unknown',
              exitCode: null,
              targetId: `target-${taskId}`,
              bridgeInstanceId: `bridge-instance-${taskId}`,
            },
          },
        };
      }
      if (arguments_[0] === 'file') {
        return {
          exitCode: 1,
          reply: {
            ok: false,
            error: { code: 'path_not_found', message: 'smoke file was not created' },
          },
        };
      }
      const taskId = arguments_[arguments_.indexOf('--task') + 1];
      if (!arguments_.includes('--cancel')) {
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
    },
  });

  assert.equal(result.ok, false);
  assert.equal(
    result.data.operations.every(operation =>
      operation.verdict === 'unknown' && operation.reason === 'unknown_status'),
    true,
  );
  const closeCalls = calls.filter(arguments_ =>
    arguments_[0] === 'task' && arguments_[1] === 'close');
  assert.equal(closeCalls.length, 2);
  assert.equal(closeCalls.every(arguments_ => arguments_.includes('--cancel')), true);
  assert.equal(result.data.cleanup.tasks.every(task => task.ok), true);
});

test('live smoke preserves both settled lane receipts when a later assertion fails', async () => {
  const result = await runLiveSmoke({
    laneA: '/cloud/a',
    laneB: '/cloud/b',
    invoke: async arguments_ => {
      if (arguments_[0] === 'run') {
        const taskId = arguments_[arguments_.indexOf('--task') + 1];
        const side = arguments_.includes('/cloud/a') ? 'a' : 'b';
        return {
          exitCode: 0,
          reply: successfulReply(
            taskId,
            side,
            1,
            side === 'a' ? 'CIDE_SMOKE_A\n' : 'WRONG_B_OUTPUT\n',
          ),
        };
      }
      if (arguments_[0] === 'file') {
        return {
          exitCode: 1,
          reply: {
            ok: false,
            error: { code: 'path_not_found', message: 'no file operation was recorded' },
          },
        };
      }
      const taskId = arguments_[arguments_.indexOf('--task') + 1];
      return { exitCode: 0, reply: { ok: true, data: { taskId, status: 'closed' } } };
    },
  });

  assert.equal(result.ok, false);
  assert.equal(result.data.partialPair.aCall.reply.ok, true);
  assert.equal(result.data.partialPair.bCall.reply.ok, true);
  assert.equal(
    result.data.partialPair.bCall.reply.data.output,
    'WRONG_B_OUTPUT\n',
  );
});

test('live smoke fails a scenario whose observed transport differs from its declaration', async () => {
  const result = await runLiveSmoke({
    laneA: '/cloud/a',
    laneB: '/cloud/b',
    transportExpectations: { cold: 'xterm' },
    invoke: async arguments_ => {
      if (arguments_[0] === 'run') {
        const taskId = arguments_[arguments_.indexOf('--task') + 1];
        return {
          exitCode: 0,
          reply: successfulReply(
            taskId,
            arguments_.includes('/cloud/a') ? 'a' : 'b',
            1,
            arguments_.includes('/cloud/a') ? 'CIDE_SMOKE_A\n' : 'CIDE_SMOKE_B\n',
          ),
        };
      }
      if (arguments_[0] === 'file') {
        return {
          exitCode: 1,
          reply: {
            ok: false,
            error: { code: 'path_not_found', message: 'smoke file was not created' },
          },
        };
      }
      const taskId = arguments_[arguments_.indexOf('--task') + 1];
      return { exitCode: 0, reply: { ok: true, data: { taskId, status: 'closed' } } };
    },
  });

  assert.equal(result.ok, false);
  assert.match(result.error.message, /expected xterm/);
  assert.equal(
    result.data.operations.every(operation =>
      operation.evidence.transport.kind === 'bridge' &&
      operation.transportMatches === false),
    true,
  );
});

test('live smoke uses ordinary close for a proven bridge preflight mismatch', async () => {
  const calls = [];
  const result = await runLiveSmoke({
    laneA: '/cloud/a',
    laneB: '/cloud/b',
    invoke: async arguments_ => {
      calls.push(arguments_);
      if (arguments_[0] === 'run') {
        return {
          exitCode: 4,
          reply: {
            ok: false,
            error: {
              code: 'workspace_mismatch',
              message: 'bridge workspace differs before dispatch',
              details: { submitted: false, phase: 'bridge_preflight' },
            },
          },
        };
      }
      if (arguments_[0] === 'file') {
        return {
          exitCode: 1,
          reply: {
            ok: false,
            error: { code: 'path_not_found', message: 'smoke file was not created' },
          },
        };
      }
      const taskId = arguments_[arguments_.indexOf('--task') + 1];
      return { exitCode: 0, reply: { ok: true, data: { taskId, status: 'closed' } } };
    },
  });

  assert.equal(result.ok, false);
  const closeCalls = calls.filter(arguments_ => arguments_.includes('close'));
  assert.equal(closeCalls.length, 2);
  assert.equal(closeCalls.every(arguments_ => !arguments_.includes('--cancel')), true);
  assert.equal(
    result.data.fileCleanup.entries.every(entry => entry.status === 'not_present'),
    true,
  );
});

test('live smoke rejects overlapping cloud roots before invoking CIDE', async () => {
  let called = false;
  const result = await runLiveSmoke({
    laneA: '/cloud/project/',
    laneB: '/cloud/project/lane-b',
    invoke: async () => {
      called = true;
      throw new Error('must not run');
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'invalid_lanes');
  assert.equal(called, false);
});

test('live preflight prepares one target and always closes it', async () => {
  const calls = [];
  const result = await runLivePreflight({
    laneA: '/cloud/a/',
    configPath: '/tmp/cide-config.json',
    createDriver: options => {
      calls.push(['createDriver', options]);
      return {
        async ensureTask(task) {
          calls.push(['ensureTask', task]);
          return {
            taskId: task.taskId,
            root: task.root,
            targetId: 'target-preflight',
            profileId: 'primary',
            bridgeInstanceId: 'bridge-preflight',
            tty: '/dev/pts/9',
            pid: 901,
          };
        },
        async closeTask(taskId) {
          calls.push(['closeTask', taskId]);
          return { taskId, targetId: 'target-preflight', status: 'closed' };
        },
        async close() {
          calls.push(['close']);
        },
      };
    },
  });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.data.status, 'ready');
  assert.equal(result.data.root, '/cloud/a');
  assert.equal(result.data.targetId, 'target-preflight');
  assert.equal(result.data.cleanup.ok, true);
  assert.deepEqual(calls.map(([name]) => name), [
    'createDriver',
    'ensureTask',
    'closeTask',
    'close',
  ]);
  assert.equal(calls[0][1].configPath, '/tmp/cide-config.json');
  assert.equal(calls[1][1].root, '/cloud/a');
  assert.equal(calls[1][1].requiresTerminal, true);
  assert.equal(calls[2][1], calls[1][1].taskId);
});

test('live preflight preserves login_required and still closes its task', async () => {
  const calls = [];
  const result = await runLivePreflight({
    laneA: '/cloud/a',
    configPath: '/tmp/cide-config.json',
    createDriver: () => ({
      async ensureTask(task) {
        calls.push(['ensureTask', task.taskId]);
        throw Object.assign(new Error('Chrome is waiting for SSO'), {
          code: 'login_required',
        });
      },
      async closeTask(taskId) {
        calls.push(['closeTask', taskId]);
        return { taskId, status: 'not_found' };
      },
      async close() {
        calls.push(['close']);
      },
    }),
  });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'login_required');
  assert.equal(result.data.status, 'not_ready');
  assert.equal(result.data.cleanup.ok, true);
  assert.deepEqual(calls.map(([name]) => name), [
    'ensureTask',
    'closeTask',
    'close',
  ]);
  assert.equal(calls[1][1], calls[0][1]);
});

test('live preflight reports target cleanup failure after preparing its task', async () => {
  const calls = [];
  const result = await runLivePreflight({
    laneA: '/cloud/a',
    configPath: '/tmp/cide-config.json',
    createDriver: () => ({
      async ensureTask(task) {
        calls.push(['ensureTask', task.taskId]);
        return {
          taskId: task.taskId,
          root: task.root,
          targetId: 'target-preflight',
        };
      },
      async closeTask(taskId) {
        calls.push(['closeTask', taskId]);
        throw Object.assign(new Error('Chrome refused close'), {
          code: 'target_close_failed',
        });
      },
      async close() {
        calls.push(['close']);
      },
    }),
  });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'preflight_cleanup_failed');
  assert.equal(result.data.cleanup.ok, false);
  assert.equal(result.data.cleanup.task.ok, false);
  assert.equal(result.data.cleanup.task.error.code, 'target_close_failed');
  assert.deepEqual(calls.map(([name]) => name), [
    'ensureTask',
    'closeTask',
    'close',
  ]);
});
