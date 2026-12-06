import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { connect } from 'node:net';
import { createWorker } from '../src/worker.mjs';
import { exec } from 'node:child_process';
import { createHash } from 'node:crypto';

async function request(socketPath, body) {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath);
    let data = '';
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write(`${JSON.stringify(body)}\n`));
    socket.on('data', chunk => {
      data += chunk;
      if (data.includes('\n')) socket.end();
    });
    socket.on('error', reject);
    socket.on('end', () => {
      try {
        resolve(JSON.parse(data));
      } catch {
        reject(new Error(`invalid worker reply: ${data}`));
      }
    });
  });
}

function shellDriver(events = []) {
  return {
    async ensureTask(task) { return task; },
    async run(task) {
      events.push(`start:${task.taskId}:${task.command}`);
      const result = await new Promise(resolve => {
        exec(task.command, { cwd: task.root }, (error, stdout, stderr) => {
          resolve({
            exitCode: error ? Number(error.code ?? 1) : 0,
            output: `${stdout}${stderr}`,
          });
        });
      });
      events.push(`end:${task.taskId}:${task.command}`);
      return {
        ...result,
        tty: `/dev/pts/${task.taskId}`,
        pid: task.taskId,
        cwd: task.root,
      };
    },
    async closeTask(taskId) { return { taskId, status: 'closed' }; },
    async close() {},
  };
}

function fileRequest(action, root, path, extra = {}) {
  return {
    op: `file.${action}`,
    taskId: 'alpha',
    root,
    path,
    ...extra,
  };
}

test('two active tasks cannot share or nest cloud roots', { timeout: 10_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-worker-test-'));
  const socketPath = join(directory, 'worker.sock');
  const calls = [];
  const driver = {
    async ensureTask(task) { calls.push(task); return task; },
    async run() { return { exitCode: 0, output: '', tty: '/dev/pts/1', pid: 1, cwd: '/cloud/a' }; },
    async close() {},
  };
  const worker = await createWorker({ driver, socketPath });
  try {
    const first = await request(socketPath, {
      op: 'run',
      taskId: 'alpha',
      root: '/cloud/a/',
      command: 'true',
      timeoutMs: 1_000,
    });
    assert.equal(first.ok, true);
    assert.equal(first.data.root, '/cloud/a');

    const nested = await request(socketPath, {
      op: 'run',
      taskId: 'beta',
      root: '/cloud/a/nested',
      command: 'true',
      timeoutMs: 1_000,
    });
    assert.equal(nested.ok, false);
    assert.equal(nested.error.code, 'workspace_overlap');
    assert.equal(nested.error.retryable, false);
    assert.equal(calls.length, 1);

    const sameTaskWrongRoot = await request(socketPath, {
      op: 'run',
      taskId: 'alpha',
      root: '/cloud/b',
      command: 'true',
      timeoutMs: 1_000,
    });
    assert.equal(sameTaskWrongRoot.ok, false);
    assert.equal(sameTaskWrongRoot.error.code, 'task_root_changed');
    assert.equal(calls.length, 1);
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('one task serializes commands while different tasks overlap', { timeout: 10_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-worker-test-'));
  const socketPath = join(directory, 'worker.sock');
  let active = 0;
  let maxActive = 0;
  const activeByTask = new Map();
  const maxByTask = new Map();
  const events = [];
  const operationIds = new Map();
  const driver = {
    async ensureTask(task) { return task; },
    async closeTask(taskId) { return { taskId, status: 'closed' }; },
    async run(task) {
      operationIds.set(task.command, task.operationId);
      active += 1;
      maxActive = Math.max(maxActive, active);
      const next = (activeByTask.get(task.taskId) ?? 0) + 1;
      activeByTask.set(task.taskId, next);
      maxByTask.set(task.taskId, Math.max(maxByTask.get(task.taskId) ?? 0, next));
      events.push(`start:${task.command}`);
      await new Promise(resolve => setTimeout(resolve, 150));
      events.push(`end:${task.command}`);
      active -= 1;
      activeByTask.set(task.taskId, activeByTask.get(task.taskId) - 1);
      return {
        exitCode: 0,
        output: task.command,
        tty: `/dev/pts/${task.taskId}`,
        pid: task.taskId,
        cwd: task.root,
      };
    },
    async close() {},
  };
  const worker = await createWorker({ driver, socketPath });
  try {
    const [alphaOne, alphaTwo, betaOne] = await Promise.all([
      request(socketPath, {
        op: 'run', taskId: 'alpha', root: '/cloud/a', command: 'alpha-one', timeoutMs: 1_000,
      }),
      request(socketPath, {
        op: 'run', taskId: 'alpha', root: '/cloud/a', command: 'alpha-two', timeoutMs: 1_000,
      }),
      request(socketPath, {
        op: 'run', taskId: 'beta', root: '/cloud/b', command: 'beta-one', timeoutMs: 1_000,
      }),
    ]);
    assert.deepEqual([alphaOne.ok, alphaTwo.ok, betaOne.ok], [true, true, true]);
    assert.equal(maxByTask.get('alpha'), 1);
    assert.equal(maxByTask.get('beta'), 1);
    assert.equal(maxActive, 2);
    assert.equal(events.indexOf('start:beta-one') < events.indexOf('end:alpha-one'), true);
    assert.equal(alphaOne.data.operationId, operationIds.get('alpha-one'));
    assert.equal(alphaTwo.data.operationId, operationIds.get('alpha-two'));
    assert.equal(betaOne.data.operationId, operationIds.get('beta-one'));
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('business failures and unknown submissions remain distinct', { timeout: 10_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-worker-test-'));
  const socketPath = join(directory, 'worker.sock');
  const driver = {
    async ensureTask(task) { return task; },
    async closeTask(taskId) { return { taskId, status: 'closed' }; },
    async run(task) {
      if (task.command === 'unknown') {
        const error = new Error('terminal receipt did not arrive');
        error.code = 'submission_unknown';
        error.retryable = false;
        error.operationId = task.operationId;
        throw error;
      }
      return {
        exitCode: 7,
        output: 'intentional failure\n',
        tty: '/dev/pts/7',
        pid: 700,
        cwd: '/cloud/a',
      };
    },
    async close() {},
  };
  let runCalls = 0;
  const countedDriver = {
    ...driver,
    async run(task) {
      runCalls += 1;
      return driver.run(task);
    },
  };
  const worker = await createWorker({ driver: countedDriver, socketPath });
  try {
    const failed = await request(socketPath, {
      op: 'run', taskId: 'alpha', root: '/cloud/a', command: 'fail', timeoutMs: 1_000,
    });
    assert.equal(failed.ok, true);
    assert.equal(failed.data.status, 'command_failed');
    assert.equal(failed.data.exitCode, 7);
    assert.equal(failed.data.output, 'intentional failure\n');

    const unknown = await request(socketPath, {
      op: 'run', taskId: 'alpha', root: '/cloud/a', command: 'unknown', timeoutMs: 1_000,
    });
    assert.equal(unknown.ok, false);
    assert.equal(unknown.error.code, 'submission_unknown');
    assert.equal(unknown.error.retryable, false);
    assert.match(unknown.error.operationId,
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

    const dependent = await request(socketPath, {
      op: 'run', taskId: 'alpha', root: '/cloud/a', command: 'must-not-run', timeoutMs: 1_000,
    });
    assert.equal(dependent.ok, false);
    assert.equal(dependent.error.code, 'task_blocked');
    assert.equal(runCalls, 2);

    const closeRefused = await request(socketPath, {
      op: 'task.close', taskId: 'alpha',
    });
    assert.equal(closeRefused.ok, false);
    assert.equal(closeRefused.error.code, 'task_not_idle');

    const closed = await request(socketPath, {
      op: 'task.close', taskId: 'alpha', cancel: true,
    });
    assert.equal(closed.ok, true);
    assert.equal(closed.data.status, 'closed');
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('explicit close audits foreground commands whose post-Enter result is unknown', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-worker-test-'));
  const socketPath = join(directory, 'worker.sock');
  const journalPath = join(directory, 'tasks.json');
  const calls = [];
  const driver = {
    async ensureTask(task) { return task; },
    async run(task) {
      calls.push({ taskId: task.taskId, operationId: task.operationId });
      const error = new Error(`${task.command} result was lost`);
      error.code = task.command === 'lost' ? 'submission_unknown' : 'terminal_identity_mismatch';
      error.operationId = task.operationId;
      throw error;
    },
    async closeTask(taskId) {
      return { taskId, status: 'closed' };
    },
    async close() {},
  };
  const worker = await createWorker({ driver, socketPath, journalPath });
  const unknownOperations = [];
  try {
    for (const [taskId, root, command, code] of [
      ['alpha', '/cloud/a', 'lost', 'submission_unknown'],
      ['beta', '/cloud/b', 'mismatch', 'terminal_identity_mismatch'],
    ]) {
      const unknown = await request(socketPath, {
        op: 'run',
        taskId,
        root,
        command,
        timeoutMs: 1_000,
      });
      assert.equal(unknown.ok, false);
      assert.equal(unknown.error.code, code);
      assert.equal(unknown.error.details.unknownState.kind, 'command');
      assert.equal(unknown.error.details.unknownState.operationId, unknown.error.operationId);
      unknownOperations.push({
        taskId,
        root,
        operationId: unknown.error.operationId,
        command,
      });

      const closed = await request(socketPath, {
        op: 'task.close',
        taskId,
        root,
        cancel: true,
      });
      assert.equal(closed.ok, true, JSON.stringify(closed));
    }

    assert.equal(calls.length, 2);
    const journal = JSON.parse(await readFile(journalPath, 'utf8'));
    assert.deepEqual(journal.tasks, []);
    assert.deepEqual(
      journal.abandonedOperations.map(operation => ({
        taskId: operation.taskId,
        root: operation.root,
        operationId: operation.operationId,
        kind: operation.unknownState.kind,
        commandSha256: operation.unknownState.commandSha256,
      })),
      unknownOperations.map(operation => ({
        taskId: operation.taskId,
        root: operation.root,
        operationId: operation.operationId,
        kind: 'command',
        commandSha256: createHash('sha256').update(operation.command).digest('hex'),
      })),
    );
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('a queued request cannot run after an earlier submission becomes unknown', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-worker-test-'));
  const socketPath = join(directory, 'worker.sock');
  const journalPath = join(directory, 'tasks.json');
  const commands = [];
  const driver = {
    async ensureTask(task) { return task; },
    async run(task) {
      commands.push(task.command);
      await new Promise(resolve => setTimeout(resolve, 100));
      const error = new Error('receipt was lost');
      error.code = 'submission_unknown';
      throw error;
    },
    async close() {},
  };
  const worker = await createWorker({ driver, socketPath });
  try {
    const [unknown, queued] = await Promise.all([
      request(socketPath, {
        op: 'run', taskId: 'alpha', root: '/cloud/a', command: 'unknown', timeoutMs: 1_000,
      }),
      request(socketPath, {
        op: 'run', taskId: 'alpha', root: '/cloud/a', command: 'must-not-run',
        timeoutMs: 1_000,
      }),
    ]);
    assert.equal(unknown.error.code, 'submission_unknown');
    assert.equal(queued.error.code, 'task_blocked');
    assert.deepEqual(commands, ['unknown']);
    const journal = JSON.parse(await readFile(journalPath, 'utf8'));
    assert.equal(
      journal.tasks.find(task => task.taskId === 'alpha').pendingOperation.operationId,
      unknown.error.operationId,
    );
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('a submitted file read with no intact payload blocks instead of appearing failed', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-worker-test-'));
  const socketPath = join(directory, 'worker.sock');
  let runCalls = 0;
  const driver = {
    async ensureTask(task) { return task; },
    async run() {
      runCalls += 1;
      return {
        exitCode: 0,
        output: '',
        tty: '/dev/pts/1',
        pid: '1',
        cwd: '/cloud/a',
      };
    },
    async closeTask(taskId) { return { taskId, status: 'closed' }; },
    async close() {},
  };
  const worker = await createWorker({ driver, socketPath });
  try {
    const read = await request(socketPath, fileRequest('read', '/cloud/a', 'app.py'));
    assert.equal(read.ok, false);
    assert.equal(read.error.code, 'submission_unknown');
    assert.equal(read.error.retryable, false);
    assert.equal(runCalls, 1);

    const blocked = await request(socketPath, {
      op: 'run', taskId: 'alpha', root: '/cloud/a', command: 'true', timeoutMs: 1_000,
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.error.code, 'task_blocked');
    assert.equal(runCalls, 1);
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('concurrent close waits for the task queue before checking unknown state', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-worker-test-'));
  const socketPath = join(directory, 'worker.sock');
  let closeCalls = 0;
  const driver = {
    async ensureTask(task) { return task; },
    async run() {
      await new Promise(resolve => setTimeout(resolve, 100));
      const error = new Error('receipt was lost');
      error.code = 'submission_unknown';
      throw error;
    },
    async closeTask(taskId) {
      closeCalls += 1;
      return { taskId, status: 'closed' };
    },
    async close() {},
  };
  const worker = await createWorker({ driver, socketPath });
  try {
    const [unknown, close] = await Promise.all([
      request(socketPath, {
        op: 'run', taskId: 'alpha', root: '/cloud/a', command: 'unknown', timeoutMs: 1_000,
      }),
      request(socketPath, {
        op: 'task.close', taskId: 'alpha',
      }),
    ]);
    assert.equal(unknown.error.code, 'submission_unknown');
    assert.equal(close.error.code, 'task_not_idle');
    assert.equal(closeCalls, 0);

    const cancelled = await request(socketPath, {
      op: 'task.close', taskId: 'alpha', cancel: true,
    });
    assert.equal(cancelled.ok, true);
    assert.equal(closeCalls, 1);
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('the first release accepts at most two active tasks', { timeout: 10_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-worker-test-'));
  const socketPath = join(directory, 'worker.sock');
  const driver = {
    async ensureTask(task) { return task; },
    async run(task) {
      return {
        exitCode: 0,
        output: '',
        tty: `/dev/pts/${task.taskId}`,
        pid: task.taskId,
        cwd: task.root,
      };
    },
    async closeTask(taskId) { return { taskId, status: 'closed' }; },
    async close() {},
  };
  const worker = await createWorker({ driver, socketPath });
  try {
    await request(socketPath, {
      op: 'run', taskId: 'alpha', root: '/cloud/a', command: 'true', timeoutMs: 1_000,
    });
    await request(socketPath, {
      op: 'run', taskId: 'beta', root: '/cloud/b', command: 'true', timeoutMs: 1_000,
    });
    const third = await request(socketPath, {
      op: 'run', taskId: 'gamma', root: '/cloud/c', command: 'true', timeoutMs: 1_000,
    });
    assert.equal(third.ok, false);
    assert.equal(third.error.code, 'task_capacity');
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('a task can safely create, read, update and delete a cloud file', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-worker-test-'));
  const socketPath = join(directory, 'worker.sock');
  const root = join(directory, 'cloud');
  await mkdir(root, { recursive: true });
  const worker = await createWorker({ driver: shellDriver(), socketPath });
  const initial = "print('bad')\n";
  const corrected = "print('good')\n";
  try {
    const created = await request(socketPath, fileRequest('create', root, 'smoke.py', {
      content: initial,
    }));
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.equal(created.data.path, 'smoke.py');
    assert.equal(created.data.hash,
      createHash('sha256').update(initial).digest('hex'));
    assert.equal(created.data.verified, true);

    const read = await request(socketPath, fileRequest('read', root, 'smoke.py'));
    assert.equal(read.ok, true, JSON.stringify(read));
    assert.equal(read.data.content, initial);
    assert.equal(read.data.hash, created.data.hash);

    const stale = await request(socketPath, fileRequest('update', root, 'smoke.py', {
      content: corrected,
      expectedHash: '0'.repeat(64),
    }));
    assert.equal(stale.ok, false);
    assert.equal(stale.error.code, 'stale_file');

    const updated = await request(socketPath, fileRequest('update', root, 'smoke.py', {
      content: corrected,
      expectedHash: created.data.hash,
    }));
    assert.equal(updated.ok, true, JSON.stringify(updated));
    assert.equal(updated.data.verified, true);
    assert.equal(updated.data.previousHash, created.data.hash);

    const reread = await request(socketPath, fileRequest('read', root, 'smoke.py'));
    assert.equal(reread.data.content, corrected);
    assert.equal(reread.data.hash, updated.data.hash);

    const deleted = await request(socketPath, fileRequest('delete', root, 'smoke.py', {
      expectedHash: updated.data.hash,
    }));
    assert.equal(deleted.ok, true, JSON.stringify(deleted));
    assert.equal(deleted.data.deleted, true);

    const missing = await request(socketPath, fileRequest('read', root, 'smoke.py'));
    assert.equal(missing.ok, false);
    assert.equal(missing.error.code, 'path_not_found');
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('file operations reject paths and symlinks that escape the task root', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-worker-test-'));
  const socketPath = join(directory, 'worker.sock');
  const root = join(directory, 'cloud');
  const outside = join(directory, 'outside');
  await mkdir(root, { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(join(root, 'inside.txt'), 'inside\n');
  await writeFile(join(outside, 'secret.txt'), 'outside\n');
  await symlink('inside.txt', join(root, 'alias.txt'));
  await symlink(outside, join(root, 'escape'));
  const worker = await createWorker({ driver: shellDriver(), socketPath });
  try {
    const listed = await request(socketPath, fileRequest('list', root, '.'));
    assert.equal(listed.ok, true, JSON.stringify(listed));
    const escape = listed.data.entries.find(entry => entry.name === 'escape');
    assert.equal(escape.type, 'symlink');
    assert.equal(escape.targetWithinRoot, false);
    assert.equal(escape.canonicalTarget, null);

    const escapedRead = await request(socketPath, fileRequest('read', root, 'escape/secret.txt'));
    assert.equal(escapedRead.ok, false);
    assert.equal(escapedRead.error.code, 'path_outside_root');

    const escapedCreate = await request(socketPath, fileRequest('create', root, 'escape/new.txt', {
      content: 'must not write\n',
    }));
    assert.equal(escapedCreate.ok, false);
    assert.equal(escapedCreate.error.code, 'path_outside_root');

    const traversal = await request(socketPath, fileRequest('read', root, '../outside/secret.txt'));
    assert.equal(traversal.ok, false);
    assert.equal(traversal.error.code, 'invalid_path');

    const aliased = await request(socketPath, fileRequest('read', root, 'alias.txt'));
    assert.equal(aliased.ok, true, JSON.stringify(aliased));
    assert.equal(aliased.data.content, 'inside\n');
    assert.equal(aliased.data.symlink, true);
    assert.match(aliased.data.canonicalPath, /\/cloud\/inside\.txt$/);
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('concurrent file checks resolve one unknown write once without replaying it', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-worker-test-'));
  const socketPath = join(directory, 'worker.sock');
  const root = join(directory, 'cloud');
  await mkdir(root, { recursive: true });
  const baseDriver = shellDriver();
  let calls = 0;
  let failAfterWrite = true;
  const driver = {
    ...baseDriver,
    async run(task) {
      calls += 1;
      const result = await baseDriver.run(task);
      if (failAfterWrite) {
        failAfterWrite = false;
        const error = new Error('receipt was lost after the write');
        error.code = 'submission_unknown';
        error.retryable = false;
        throw error;
      }
      return result;
    },
  };
  const worker = await createWorker({ driver, socketPath });
  try {
    const unknown = await request(socketPath, fileRequest('create', root, 'recover.py', {
      content: "print('recovered')\n",
    }));
    assert.equal(unknown.ok, false);
    assert.equal(unknown.error.code, 'submission_unknown');
    assert.equal(unknown.error.retryable, false);
    assert.equal(unknown.error.details.unknownState.action, 'create');
    assert.equal(unknown.error.details.unknownState.operationId, unknown.error.operationId);
    assert.equal(calls, 1);

    const [firstCheck, secondCheck] = await Promise.all([
      request(socketPath, {
        op: 'file.check',
        taskId: 'alpha',
        root,
        operationId: unknown.error.operationId,
      }),
      request(socketPath, {
        op: 'file.check',
        taskId: 'alpha',
        root,
        operationId: unknown.error.operationId,
      }),
    ]);
    const checks = [firstCheck, secondCheck];
    const checked = checks.find(check => check.ok);
    const superseded = checks.find(check => !check.ok);
    assert.equal(checked.data.status, 'verified_applied');
    assert.equal(checked.data.unknownOperationId, unknown.error.operationId);
    assert.equal(checked.data.exists, true);
    assert.equal(superseded.error.code, 'task_not_idle');
    assert.equal(calls, 2);

    const read = await request(socketPath, fileRequest('read', root, 'recover.py'));
    assert.equal(read.ok, true, JSON.stringify(read));
    assert.equal(read.data.content, "print('recovered')\n");
    assert.equal(calls, 3);

    const closed = await request(socketPath, {
      op: 'task.close', taskId: 'alpha', cancel: true,
    });
    assert.equal(closed.ok, true, JSON.stringify(closed));
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('concurrent cancel rejects a file check after cleanup begins', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-worker-test-'));
  const socketPath = join(directory, 'worker.sock');
  const root = join(directory, 'cloud');
  await mkdir(root, { recursive: true });
  const baseDriver = shellDriver();
  let calls = 0;
  let signalCloseStarted;
  let releaseClose;
  const closeStarted = new Promise(resolve => { signalCloseStarted = resolve; });
  const closeGate = new Promise(resolve => { releaseClose = resolve; });
  const worker = await createWorker({
    socketPath,
    driver: {
      ...baseDriver,
      async run(task) {
        calls += 1;
        const result = await baseDriver.run(task);
        if (calls === 1) {
          const error = new Error('receipt was lost after the write');
          error.code = 'submission_unknown';
          throw error;
        }
        return result;
      },
      async closeTask(taskId) {
        signalCloseStarted();
        await closeGate;
        return { taskId, status: 'closed' };
      },
    },
  });
  try {
    const unknown = await request(socketPath, fileRequest('create', root, 'cancel.py', {
      content: "print('cancel')\n",
    }));
    assert.equal(unknown.error.code, 'submission_unknown');

    const closePromise = request(socketPath, {
      op: 'task.close', taskId: 'alpha', cancel: true,
    });
    await closeStarted;
    const check = await request(socketPath, {
      op: 'file.check',
      taskId: 'alpha',
      root,
      operationId: unknown.error.operationId,
    });
    assert.equal(check.ok, false);
    assert.equal(check.error.code, 'task_not_idle');
    assert.equal(calls, 1);

    releaseClose();
    const closed = await closePromise;
    assert.equal(closed.ok, true, JSON.stringify(closed));
  } finally {
    releaseClose?.();
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('a post-submit identity mismatch preserves file recovery intent', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-worker-test-'));
  const socketPath = join(directory, 'worker.sock');
  const root = join(directory, 'cloud');
  await mkdir(root, { recursive: true });
  const baseDriver = shellDriver();
  let calls = 0;
  let failAfterWrite = true;
  const worker = await createWorker({
    socketPath,
    driver: {
      ...baseDriver,
      async run(task) {
        calls += 1;
        const result = await baseDriver.run(task);
        if (failAfterWrite) {
          failAfterWrite = false;
          const error = new Error('terminal identity changed after submission');
          error.code = 'terminal_identity_mismatch';
          throw error;
        }
        return result;
      },
    },
  });
  try {
    const mutation = await request(socketPath, fileRequest('create', root, 'identity.py', {
      content: "print('identity')\n",
    }));
    assert.equal(mutation.ok, false);
    assert.equal(mutation.error.code, 'terminal_identity_mismatch');
    assert.equal(mutation.error.details.unknownState.action, 'create');
    assert.equal(mutation.error.details.unknownState.operationId, mutation.error.operationId);

    const closeRefused = await request(socketPath, {
      op: 'task.close', taskId: 'alpha',
    });
    assert.equal(closeRefused.ok, false);
    assert.equal(closeRefused.error.code, 'task_not_idle');

    const checked = await request(socketPath, {
      op: 'file.check',
      taskId: 'alpha',
      root,
      operationId: mutation.error.operationId,
    });
    assert.equal(checked.ok, true, JSON.stringify(checked));
    assert.equal(checked.data.status, 'verified_applied');
    assert.equal(calls, 2);
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('different tasks edit isolated roots in parallel without crossing content', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-worker-test-'));
  const socketPath = join(directory, 'worker.sock');
  const alphaRoot = join(directory, 'alpha');
  const betaRoot = join(directory, 'beta');
  await mkdir(alphaRoot, { recursive: true });
  await mkdir(betaRoot, { recursive: true });
  const events = [];
  const worker = await createWorker({ driver: shellDriver(events), socketPath });
  try {
    const [createdA, createdB] = await Promise.all([
      request(socketPath, {
        ...fileRequest('create', alphaRoot, 'lane.txt'),
        taskId: 'alpha',
        content: 'ALPHA_ONLY\n',
      }),
      request(socketPath, {
        ...fileRequest('create', betaRoot, 'lane.txt'),
        taskId: 'beta',
        content: 'BETA_ONLY\n',
      }),
    ]);
    assert.equal(createdA.ok, true, JSON.stringify(createdA));
    assert.equal(createdB.ok, true, JSON.stringify(createdB));

    const starts = events.filter(event => event.startsWith('start:'));
    const firstEnd = events.findIndex(event => event.startsWith('end:'));
    assert.equal(firstEnd, 2, JSON.stringify(events));
    assert.deepEqual(starts.map(event => event.split(':')[1]).sort(), ['alpha', 'beta']);

    const [readA, readB] = await Promise.all([
      request(socketPath, {
        ...fileRequest('read', alphaRoot, 'lane.txt'),
        taskId: 'alpha',
      }),
      request(socketPath, {
        ...fileRequest('read', betaRoot, 'lane.txt'),
        taskId: 'beta',
      }),
    ]);
    assert.equal(readA.data.content, 'ALPHA_ONLY\n');
    assert.equal(readB.data.content, 'BETA_ONLY\n');
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('file bridge operations run concurrently without creating terminals', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-worker-test-'));
  const socketPath = join(directory, 'worker.sock');
  const terminalRequirements = [];
  const operations = [];
  let active = 0;
  let maximumActive = 0;
  let terminalCalls = 0;
  const worker = await createWorker({
    socketPath,
    driver: {
      async ensureTask(task) {
        assert.equal(task.requiresTerminal, false);
        terminalRequirements.push(task.taskId);
        return task;
      },
      async run() {
        terminalCalls += 1;
        throw new Error('file bridge operations must not use a terminal');
      },
      async fileOperation({ taskId, action, path }) {
        active += 1;
        maximumActive = Math.max(maximumActive, active);
        operations.push({ taskId, action, path });
        await new Promise(resolve => setTimeout(resolve, 60));
        active -= 1;
        return {
          path,
          canonicalPath: `/cloud/${taskId}/${path}`,
          entries: [{ name: `${taskId}.txt`, path: `./${taskId}.txt`, type: 'file', size: 1 }],
          offset: 0,
          nextOffset: 1,
          truncated: false,
        };
      },
      async closeTask(taskId) { return { taskId, status: 'closed' }; },
      async close() {},
    },
  });
  try {
    const [alpha, beta] = await Promise.all([
      request(socketPath, {
        op: 'file.list', taskId: 'alpha', root: '/cloud/alpha', path: '.',
      }),
      request(socketPath, {
        op: 'file.list', taskId: 'beta', root: '/cloud/beta', path: '.',
      }),
    ]);
    assert.equal(alpha.ok, true, JSON.stringify(alpha));
    assert.equal(beta.ok, true, JSON.stringify(beta));
    assert.equal(maximumActive, 2);
    assert.equal(terminalCalls, 0);
    assert.deepEqual(terminalRequirements.sort(), ['alpha', 'beta']);
    assert.deepEqual(operations.map(item => item.taskId).sort(), ['alpha', 'beta']);
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('a missing file bridge capability falls back to the terminal protocol', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-worker-test-'));
  const socketPath = join(directory, 'worker.sock');
  const root = join(directory, 'cloud');
  await mkdir(root);
  const terminalRequirements = [];
  let bridgeCalls = 0;
  let terminalCalls = 0;
  const terminalDriver = shellDriver();
  const worker = await createWorker({
    socketPath,
    driver: {
      async ensureTask(task) {
        terminalRequirements.push(task.requiresTerminal);
        return task;
      },
      async fileOperation() {
        bridgeCalls += 1;
        const error = new Error('Bridge capability disappeared');
        error.code = 'transfer_bridge_unavailable';
        throw error;
      },
      async run(task) {
        terminalCalls += 1;
        return terminalDriver.run(task);
      },
      async closeTask(taskId) { return { taskId, status: 'closed' }; },
      async close() {},
    },
  });
  try {
    const reply = await request(socketPath, {
      ...fileRequest('create', root, 'fallback.txt'),
      content: 'fallback\n',
    });
    assert.equal(reply.ok, true, JSON.stringify(reply));
    assert.equal(reply.data.path, 'fallback.txt');
    assert.equal(reply.data.verified, true);
    assert.equal(bridgeCalls, 1);
    assert.equal(terminalCalls, 1);
    assert.deepEqual(terminalRequirements, [false, true]);
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('the command bridge runs non-interactive commands without a terminal', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-worker-test-'));
  const socketPath = join(directory, 'worker.sock');
  let terminalRequirements = null;
  let terminalCalls = 0;
  const worker = await createWorker({
    socketPath,
    driver: {
      async ensureTask(task) {
        terminalRequirements = task.requiresTerminal;
        return task;
      },
      async run() {
        terminalCalls += 1;
        throw new Error('the run bridge must not create a terminal');
      },
      async executeCommand({ command, timeoutMs }) {
        assert.equal(command, 'printf bridge');
        assert.equal(timeoutMs, 5_000);
        return {
          exitCode: 0,
          output: 'bridge\n',
          outputTruncated: false,
          timedOut: false,
          tty: null,
          pid: null,
          cwd: '/cloud/alpha',
          targetId: 'fixture-target',
        };
      },
      async closeTask(taskId) { return { taskId, status: 'closed' }; },
      async close() {},
    },
  });
  try {
    const reply = await request(socketPath, {
      op: 'run',
      taskId: 'alpha',
      root: '/cloud/alpha',
      command: 'printf bridge',
      timeoutMs: 5_000,
    });
    assert.equal(reply.ok, true, JSON.stringify(reply));
    assert.equal(reply.data.status, 'succeeded');
    assert.equal(reply.data.output, 'bridge\n');
    assert.equal(reply.data.tty, null);
    assert.equal(terminalRequirements, false);
    assert.equal(terminalCalls, 0);
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('run receipts label destructive commands without changing their execution', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-worker-test-'));
  const socketPath = join(directory, 'worker.sock');
  const commands = [];
  const worker = await createWorker({
    socketPath,
    driver: {
      async ensureTask(task) { return task; },
      async executeCommand({ command }) {
        commands.push(command);
        return {
          exitCode: command.startsWith('rm ') ? 1 : 0,
          output: `${command}\n`,
          outputTruncated: false,
          timedOut: false,
          signal: null,
          tty: null,
          pid: null,
          cwd: '/cloud/alpha',
          targetId: 'fixture-target',
        };
      },
      async closeTask(taskId) { return { taskId, status: 'closed' }; },
      async close() {},
    },
  });
  try {
    const destructive = await request(socketPath, {
      op: 'run',
      taskId: 'alpha',
      root: '/cloud/alpha',
      command: 'rm -rf build',
      timeoutMs: 5_000,
    });
    assert.equal(destructive.ok, true, JSON.stringify(destructive));
    assert.equal(destructive.data.destructive, true);
    assert.equal(destructive.data.status, 'command_failed');
    assert.equal(destructive.data.exitCode, 1);

    const ordinary = await request(socketPath, {
      op: 'run',
      taskId: 'alpha',
      root: '/cloud/alpha',
      command: 'pytest -q',
      timeoutMs: 5_000,
    });
    assert.equal(ordinary.ok, true, JSON.stringify(ordinary));
    assert.equal(ordinary.data.destructive, false);
    assert.equal(ordinary.data.status, 'succeeded');
    assert.equal(ordinary.data.exitCode, 0);
    assert.deepEqual(commands, ['rm -rf build', 'pytest -q']);
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('background job status repeats the destructive flag from submission', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-worker-test-'));
  const socketPath = join(directory, 'worker.sock');
  let operationId;
  const worker = await createWorker({
    socketPath,
    driver: {
      async ensureTask(task) { return task; },
      async startBackgroundCommand(task) {
        operationId = task.operationId;
        return {
          status: 'running',
          startedAt: 1_700_000_000_000,
          targetId: 'target-alpha',
          tty: null,
          pid: null,
          cwd: '/cloud/alpha',
          logPath: `.cide-jobs/${operationId}.log`,
          logBytes: 0,
        };
      },
      async commandStatus() {
        return {
          status: 'running',
          targetId: 'target-alpha',
          logPath: `.cide-jobs/${operationId}.log`,
          logBytes: 4,
        };
      },
      async closeTask(taskId) { return { taskId, status: 'closed' }; },
      async close() {},
    },
  });
  try {
    const started = await request(socketPath, {
      op: 'run',
      taskId: 'alpha',
      root: '/cloud/alpha',
      command: 'git reset --hard origin/main',
      timeoutMs: 60_000,
      background: true,
    });
    assert.equal(started.ok, true, JSON.stringify(started));
    assert.equal(started.data.status, 'running');
    assert.equal(started.data.destructive, true);

    const status = await request(socketPath, {
      op: 'job.status',
      taskId: 'alpha',
      root: '/cloud/alpha',
      operationId,
    });
    assert.equal(status.ok, true, JSON.stringify(status));
    assert.equal(status.data.destructive, true);
    assert.equal(status.data.status, 'running');
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('background run returns while running and a later status call reattaches', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-worker-test-'));
  const socketPath = join(directory, 'worker.sock');
  let starts = 0;
  let statusReads = 0;
  let operationId;
  const commands = [];
  const worker = await createWorker({
    socketPath,
    driver: {
      async ensureTask(task) { return task; },
      async startBackgroundCommand(task) {
        starts += 1;
        operationId = task.operationId;
        return {
          status: 'running',
          startedAt: 1_700_000_000_000,
          targetId: 'target-alpha',
          tty: null,
          pid: null,
          cwd: '/cloud/alpha',
          logPath: `.cide-jobs/${operationId}.log`,
          logBytes: 0,
        };
      },
      async commandStatus() {
        statusReads += 1;
        if (statusReads === 1) {
          return {
            status: 'running',
            targetId: 'target-alpha',
            logPath: `.cide-jobs/${operationId}.log`,
            logBytes: 12,
          };
        }
        return {
          status: 'succeeded',
          exitCode: 0,
          output: 'finished\n',
          outputTruncated: false,
          timedOut: false,
          signal: null,
          targetId: 'target-alpha',
          logPath: `.cide-jobs/${operationId}.log`,
          logBytes: 21,
        };
      },
      async executeCommand(task) {
        commands.push(task.command);
        return {
          exitCode: 0,
          output: 'after-background\n',
          outputTruncated: false,
          timedOut: false,
          signal: null,
          tty: null,
          pid: null,
          cwd: task.root,
          targetId: 'target-alpha',
        };
      },
      async closeTask(taskId) { return { taskId, status: 'closed' }; },
      async close() {},
    },
  });
  try {
    const started = await request(socketPath, {
      op: 'run',
      taskId: 'alpha',
      root: '/cloud/alpha',
      command: 'sleep 30',
      timeoutMs: 60_000,
      background: true,
    });
    assert.equal(started.ok, true, JSON.stringify(started));
    assert.equal(started.data.operationId, operationId);
    assert.equal(started.data.status, 'running');
    assert.equal(started.data.exitCode, null);
    assert.equal(starts, 1);

    const sameTaskWhileRunning = await request(socketPath, {
      op: 'run',
      taskId: 'alpha',
      root: '/cloud/alpha',
      command: 'must-not-overlap',
      timeoutMs: 5_000,
    });
    assert.equal(sameTaskWhileRunning.ok, false);
    assert.equal(sameTaskWhileRunning.error.code, 'task_blocked');
    assert.deepEqual(commands, []);

    const running = await request(socketPath, {
      op: 'job.status',
      taskId: 'alpha',
      root: '/cloud/alpha',
      operationId,
    });
    assert.equal(running.ok, true, JSON.stringify(running));
    assert.equal(running.data.status, 'running');
    assert.equal(running.data.logBytes, 12);

    const completed = await request(socketPath, {
      op: 'job.status',
      taskId: 'alpha',
      root: '/cloud/alpha',
      operationId,
    });
    assert.equal(completed.ok, true, JSON.stringify(completed));
    assert.equal(completed.data.status, 'succeeded');
    assert.equal(completed.data.exitCode, 0);
    assert.equal(completed.data.output, 'finished\n');
    assert.equal(starts, 1);

    const afterCompletion = await request(socketPath, {
      op: 'run',
      taskId: 'alpha',
      root: '/cloud/alpha',
      command: 'after-background',
      timeoutMs: 5_000,
    });
    assert.equal(afterCompletion.ok, true, JSON.stringify(afterCompletion));
    assert.equal(afterCompletion.data.output, 'after-background\n');
    assert.deepEqual(commands, ['after-background']);
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('background job logs can be retrieved completely after a truncated summary', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-worker-test-'));
  const socketPath = join(directory, 'worker.sock');
  let operationId;
  const fullLog = Buffer.from('first chunk\nsecond chunk\n');
  const worker = await createWorker({
    socketPath,
    driver: {
      async ensureTask(task) { return task; },
      async startBackgroundCommand(task) {
        operationId = task.operationId;
        return {
          status: 'running',
          startedAt: 1_700_000_000_000,
          targetId: 'target-alpha',
          cwd: '/cloud/alpha',
          logPath: `.cide-jobs/${operationId}.log`,
          logBytes: 0,
        };
      },
      async commandStatus() {
        return {
          status: 'succeeded',
          exitCode: 0,
          output: 'second chunk\n',
          outputTruncated: true,
          timedOut: false,
          signal: null,
          targetId: 'target-alpha',
          logPath: `.cide-jobs/${operationId}.log`,
          logBytes: fullLog.length,
        };
      },
      async commandLogs({ offset, maxBytes }) {
        const content = fullLog.subarray(offset, offset + maxBytes);
        return {
          offset,
          nextOffset: offset + content.length,
          totalBytes: fullLog.length,
          contentBase64: content.toString('base64'),
          complete: offset + content.length === fullLog.length,
        };
      },
      async closeTask(taskId) { return { taskId, status: 'closed' }; },
      async close() {},
    },
  });
  try {
    const started = await request(socketPath, {
      op: 'run',
      taskId: 'alpha',
      root: '/cloud/alpha',
      command: 'printf a; printf b',
      timeoutMs: 60_000,
      background: true,
    });
    assert.equal(started.ok, true, JSON.stringify(started));

    const status = await request(socketPath, {
      op: 'job.status',
      taskId: 'alpha',
      root: '/cloud/alpha',
      operationId,
    });
    assert.equal(status.data.outputTruncated, true);

    const chunks = [];
    let offset = 0;
    do {
      const chunk = await request(socketPath, {
        op: 'job.logs',
        taskId: 'alpha',
        root: '/cloud/alpha',
        operationId,
        offset,
        maxBytes: 12,
      });
      assert.equal(chunk.ok, true, JSON.stringify(chunk));
      chunks.push(Buffer.from(chunk.data.contentBase64, 'base64'));
      offset = chunk.data.nextOffset;
      if (chunk.data.complete) break;
    } while (offset < fullLog.length);
    assert.deepEqual(Buffer.concat(chunks), fullLog);
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('background cancellation is task-scoped and another task continues', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-worker-test-'));
  const socketPath = join(directory, 'worker.sock');
  const jobs = new Map();
  const cancellations = [];
  const worker = await createWorker({
    socketPath,
    driver: {
      async ensureTask(task) { return task; },
      async startBackgroundCommand(task) {
        jobs.set(task.operationId, {
          taskId: task.taskId,
          status: 'running',
          cwd: task.root,
          targetId: `target-${task.taskId}`,
          logBytes: 0,
        });
        return {
          ...jobs.get(task.operationId),
          operationId: task.operationId,
        };
      },
      async commandStatus({ operationId }) {
        const job = jobs.get(operationId);
        if (job.taskId === 'beta' && job.status === 'running') {
          job.status = 'succeeded';
          Object.assign(job, {
            exitCode: 0,
            output: 'beta finished\n',
            outputTruncated: false,
            timedOut: false,
            signal: null,
            logBytes: 14,
          });
        }
        return job;
      },
      async cancelBackgroundCommand({ taskId, operationId }) {
        cancellations.push({ taskId, operationId });
        const job = jobs.get(operationId);
        Object.assign(job, {
          status: 'cancelled',
          exitCode: 130,
          cancelled: true,
          timedOut: false,
          signal: 'SIGTERM',
        });
        return job;
      },
      async executeCommand({ taskId, command }) {
        return {
          exitCode: 0,
          output: `${taskId}:${command}\n`,
          outputTruncated: false,
          timedOut: false,
          signal: null,
          tty: null,
          pid: null,
          cwd: '/cloud/beta',
          targetId: 'target-beta',
        };
      },
      async closeTask(taskId) { return { taskId, status: 'closed' }; },
      async close() {},
    },
  });
  try {
    const startedA = await request(socketPath, {
      op: 'run',
      taskId: 'alpha',
      root: '/cloud/alpha',
      command: 'sleep 30',
      timeoutMs: 60_000,
      background: true,
    });
    const startedB = await request(socketPath, {
      op: 'run',
      taskId: 'beta',
      root: '/cloud/beta',
      command: 'sleep 3',
      timeoutMs: 60_000,
      background: true,
    });
    assert.equal(startedA.ok, true, JSON.stringify(startedA));
    assert.equal(startedB.ok, true, JSON.stringify(startedB));

    const crossed = await request(socketPath, {
      op: 'job.cancel',
      taskId: 'beta',
      root: '/cloud/beta',
      operationId: startedA.data.operationId,
    });
    assert.equal(crossed.ok, false);
    assert.equal(crossed.error.code, 'job_not_found');
    assert.deepEqual(cancellations, []);

    const cancelled = await request(socketPath, {
      op: 'job.cancel',
      taskId: 'alpha',
      root: '/cloud/alpha',
      operationId: startedA.data.operationId,
    });
    assert.equal(cancelled.ok, true, JSON.stringify(cancelled));
    assert.equal(cancelled.data.status, 'cancelled');
    assert.deepEqual(cancellations, [{
      taskId: 'alpha',
      operationId: startedA.data.operationId,
    }]);

    const betaStatus = await request(socketPath, {
      op: 'job.status',
      taskId: 'beta',
      root: '/cloud/beta',
      operationId: startedB.data.operationId,
    });
    assert.equal(betaStatus.ok, true, JSON.stringify(betaStatus));
    assert.equal(betaStatus.data.status, 'succeeded');
    assert.equal(betaStatus.data.output, 'beta finished\n');

    const betaCommand = await request(socketPath, {
      op: 'run',
      taskId: 'beta',
      root: '/cloud/beta',
      command: 'printf still-running',
      timeoutMs: 5_000,
    });
    assert.equal(betaCommand.ok, true, JSON.stringify(betaCommand));
    assert.equal(betaCommand.data.output, 'beta:printf still-running\n');
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('background start rejected before submission remains not started', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-worker-test-'));
  const socketPath = join(directory, 'worker.sock');
  let cancellationCalls = 0;
  const worker = await createWorker({
    socketPath,
    driver: {
      async ensureTask(task) { return task; },
      async startBackgroundCommand() {
        const error = new Error('normal login is required');
        error.code = 'login_required';
        error.retryable = true;
        throw error;
      },
      async commandStatus() {
        throw new Error('a job rejected before submission must not be queried remotely');
      },
      async cancelBackgroundCommand() {
        cancellationCalls += 1;
        throw new Error('a job rejected before submission must not be cancelled remotely');
      },
      async closeTask(taskId) { return { taskId, status: 'closed' }; },
      async close() {},
    },
  });
  try {
    const started = await request(socketPath, {
      op: 'run',
      taskId: 'alpha',
      root: '/cloud/alpha',
      command: 'touch must-not-run',
      timeoutMs: 60_000,
      background: true,
    });
    assert.equal(started.ok, false);
    assert.equal(started.error.code, 'login_required');
    assert.equal(started.error.details.status, 'not_started');

    const status = await request(socketPath, {
      op: 'job.status',
      taskId: 'alpha',
      root: '/cloud/alpha',
      operationId: started.error.operationId,
    });
    assert.equal(status.ok, true, JSON.stringify(status));
    assert.equal(status.data.status, 'not_started');
    assert.equal(status.data.submitted, false);
    assert.equal(status.data.exitCode, null);

    const cancellation = await request(socketPath, {
      op: 'job.cancel',
      taskId: 'alpha',
      root: '/cloud/alpha',
      operationId: started.error.operationId,
    });
    assert.equal(cancellation.ok, true, JSON.stringify(cancellation));
    assert.equal(cancellation.data.status, 'not_started');
    assert.equal(cancellation.data.submitted, false);
    assert.equal(cancellationCalls, 0);
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('a later status can resolve an unknown background start', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-worker-test-'));
  const socketPath = join(directory, 'worker.sock');
  const commands = [];
  const worker = await createWorker({
    socketPath,
    driver: {
      async ensureTask(task) { return task; },
      async startBackgroundCommand() {
        const error = new Error('the start acknowledgement was lost');
        error.code = 'submission_unknown';
        error.retryable = false;
        throw error;
      },
      async commandStatus() {
        return {
          status: 'succeeded',
          exitCode: 0,
          output: 'recovered\n',
          outputTruncated: false,
          timedOut: false,
          signal: null,
          targetId: 'target-alpha',
          logBytes: 10,
        };
      },
      async executeCommand(task) {
        commands.push(task.command);
        return {
          exitCode: 0,
          output: 'unblocked\n',
          outputTruncated: false,
          timedOut: false,
          signal: null,
          tty: null,
          pid: null,
          cwd: task.root,
          targetId: 'target-alpha',
        };
      },
      async closeTask(taskId) { return { taskId, status: 'closed' }; },
      async close() {},
    },
  });
  try {
    const started = await request(socketPath, {
      op: 'run',
      taskId: 'alpha',
      root: '/cloud/alpha',
      command: 'sleep 30',
      timeoutMs: 60_000,
      background: true,
    });
    assert.equal(started.ok, false);
    assert.equal(started.error.code, 'submission_unknown');
    assert.equal(started.error.details.status, 'unknown');

    const status = await request(socketPath, {
      op: 'job.status',
      taskId: 'alpha',
      root: '/cloud/alpha',
      operationId: started.error.operationId,
    });
    assert.equal(status.ok, true, JSON.stringify(status));
    assert.equal(status.data.status, 'succeeded');

    const resumed = await request(socketPath, {
      op: 'run',
      taskId: 'alpha',
      root: '/cloud/alpha',
      command: 'after-recovery',
      timeoutMs: 5_000,
    });
    assert.equal(resumed.ok, true, JSON.stringify(resumed));
    assert.deepEqual(commands, ['after-recovery']);
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('an unknown background status blocks only its own task', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-worker-test-'));
  const socketPath = join(directory, 'worker.sock');
  const commands = [];
  let operationId;
  const worker = await createWorker({
    socketPath,
    driver: {
      async ensureTask(task) { return task; },
      async startBackgroundCommand(task) {
        operationId = task.operationId;
        return {
          status: 'running',
          targetId: `target-${task.taskId}`,
          cwd: task.root,
          logBytes: 0,
        };
      },
      async commandStatus({ taskId, operationId: requestedOperationId }) {
        if (taskId === 'alpha' && requestedOperationId === operationId) {
          return {
            status: 'unknown',
            error: {
              code: 'job_state_unknown',
              message: 'the bridge lost this execution',
            },
          };
        }
        throw new Error(`unexpected status request: ${taskId}/${requestedOperationId}`);
      },
      async executeCommand(task) {
        commands.push(task.taskId);
        return {
          exitCode: 0,
          output: '',
          outputTruncated: false,
          timedOut: false,
          signal: null,
          tty: null,
          pid: null,
          cwd: task.root,
          targetId: `target-${task.taskId}`,
        };
      },
      async closeTask(taskId) { return { taskId, status: 'closed' }; },
      async close() {},
    },
  });
  try {
    const started = await request(socketPath, {
      op: 'run',
      taskId: 'alpha',
      root: '/cloud/alpha',
      command: 'sleep 30',
      timeoutMs: 60_000,
      background: true,
    });
    assert.equal(started.ok, true, JSON.stringify(started));

    const status = await request(socketPath, {
      op: 'job.status',
      taskId: 'alpha',
      root: '/cloud/alpha',
      operationId,
    });
    assert.equal(status.ok, true, JSON.stringify(status));
    assert.equal(status.data.status, 'unknown');

    const blocked = await request(socketPath, {
      op: 'run',
      taskId: 'alpha',
      root: '/cloud/alpha',
      command: 'must-not-run',
      timeoutMs: 5_000,
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.error.code, 'task_blocked');

    const beta = await request(socketPath, {
      op: 'run',
      taskId: 'beta',
      root: '/cloud/beta',
      command: 'beta-runs',
      timeoutMs: 5_000,
    });
    assert.equal(beta.ok, true, JSON.stringify(beta));
    assert.deepEqual(commands, ['beta']);
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('cancelling the unknown operation releases that task for later commands', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-worker-test-'));
  const socketPath = join(directory, 'worker.sock');
  let operationId;
  let cancelled = false;
  const commands = [];
  const worker = await createWorker({
    socketPath,
    driver: {
      async ensureTask(task) { return task; },
      async startBackgroundCommand(task) {
        operationId = task.operationId;
        return {
          status: 'running',
          targetId: 'target-alpha',
          cwd: task.root,
          logBytes: 0,
        };
      },
      async commandStatus() {
        return cancelled
          ? {
            status: 'cancelled',
            exitCode: 130,
            cancelled: true,
            timedOut: false,
            signal: 'SIGTERM',
            targetId: 'target-alpha',
            logBytes: 0,
          }
          : {
            status: 'unknown',
            error: {
              code: 'job_state_unknown',
              message: 'status was temporarily unavailable',
            },
          };
      },
      async cancelBackgroundCommand() {
        cancelled = true;
        return {
          status: 'cancelled',
          exitCode: 130,
          cancelled: true,
          timedOut: false,
          signal: 'SIGTERM',
          targetId: 'target-alpha',
          logBytes: 0,
        };
      },
      async executeCommand(task) {
        commands.push(task.command);
        return {
          exitCode: 0,
          output: 'resumed\n',
          outputTruncated: false,
          timedOut: false,
          signal: null,
          tty: null,
          pid: null,
          cwd: task.root,
          targetId: 'target-alpha',
        };
      },
      async closeTask(taskId) { return { taskId, status: 'closed' }; },
      async close() {},
    },
  });
  try {
    await request(socketPath, {
      op: 'run',
      taskId: 'alpha',
      root: '/cloud/alpha',
      command: 'sleep 30',
      timeoutMs: 60_000,
      background: true,
    });
    const unknown = await request(socketPath, {
      op: 'job.status',
      taskId: 'alpha',
      root: '/cloud/alpha',
      operationId,
    });
    assert.equal(unknown.data.status, 'unknown');

    const cancellation = await request(socketPath, {
      op: 'job.cancel',
      taskId: 'alpha',
      root: '/cloud/alpha',
      operationId,
    });
    assert.equal(cancellation.ok, true, JSON.stringify(cancellation));
    assert.equal(cancellation.data.status, 'cancelled');

    const resumed = await request(socketPath, {
      op: 'run',
      taskId: 'alpha',
      root: '/cloud/alpha',
      command: 'after-cancel',
      timeoutMs: 5_000,
    });
    assert.equal(resumed.ok, true, JSON.stringify(resumed));
    assert.deepEqual(commands, ['after-cancel']);
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('concurrent task close with cancel terminates an unknown background job before closing', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-worker-test-'));
  const socketPath = join(directory, 'worker.sock');
  let operationId;
  const events = [];
  const worker = await createWorker({
    socketPath,
    driver: {
      async ensureTask(task) { return task; },
      async startBackgroundCommand(task) {
        operationId = task.operationId;
        return {
          status: 'running',
          targetId: 'target-alpha',
          cwd: task.root,
          logBytes: 0,
        };
      },
      async commandStatus() {
        return {
          status: 'unknown',
          targetId: 'target-alpha',
          error: {
            code: 'job_state_unknown',
            message: 'status channel was lost',
          },
        };
      },
      async cancelBackgroundCommand({ operationId: cancelledOperationId }) {
        events.push(`cancel:${cancelledOperationId}`);
        return {
          status: 'cancelled',
          exitCode: 130,
          cancelled: true,
          timedOut: false,
          signal: 'SIGTERM',
          targetId: 'target-alpha',
          logBytes: 0,
        };
      },
      async closeTask(taskId) {
        events.push(`close:${taskId}`);
        return { taskId, status: 'closed' };
      },
      async close() {},
    },
  });
  try {
    const started = await request(socketPath, {
      op: 'run',
      taskId: 'alpha',
      root: '/cloud/alpha',
      command: 'sleep 30',
      timeoutMs: 60_000,
      background: true,
    });
    assert.equal(started.ok, true, JSON.stringify(started));

    const unknown = await request(socketPath, {
      op: 'job.status',
      taskId: 'alpha',
      root: '/cloud/alpha',
      operationId,
    });
    assert.equal(unknown.data.status, 'unknown');

    const closed = await request(socketPath, {
      op: 'task.close',
      taskId: 'alpha',
      root: '/cloud/alpha',
      cancel: true,
    });
    assert.equal(closed.ok, true, JSON.stringify(closed));
    assert.deepEqual(events, [
      `cancel:${operationId}`,
      'close:alpha',
    ]);
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('ordinary task close waits until a background job has ended', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-worker-test-'));
  const socketPath = join(directory, 'worker.sock');
  let operationId;
  let closeCalls = 0;
  const worker = await createWorker({
    socketPath,
    driver: {
      async ensureTask(task) { return task; },
      async startBackgroundCommand(task) {
        operationId = task.operationId;
        return {
          status: 'running',
          targetId: 'target-alpha',
          cwd: task.root,
          logBytes: 0,
        };
      },
      async commandStatus() {
        return {
          status: 'running',
          targetId: 'target-alpha',
          logBytes: 0,
        };
      },
      async cancelBackgroundCommand() {
        return {
          status: 'cancelled',
          exitCode: 130,
          cancelled: true,
          timedOut: false,
          signal: 'SIGTERM',
          targetId: 'target-alpha',
          logBytes: 0,
        };
      },
      async closeTask(taskId) {
        closeCalls += 1;
        return { taskId, status: 'closed' };
      },
      async close() {},
    },
  });
  try {
    const started = await request(socketPath, {
      op: 'run',
      taskId: 'alpha',
      root: '/cloud/alpha',
      command: 'sleep 30',
      timeoutMs: 60_000,
      background: true,
    });
    assert.equal(started.ok, true, JSON.stringify(started));

    const refused = await request(socketPath, {
      op: 'task.close',
      taskId: 'alpha',
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.error.code, 'task_not_idle');
    assert.equal(closeCalls, 0);

    const cancelled = await request(socketPath, {
      op: 'job.cancel',
      taskId: 'alpha',
      root: '/cloud/alpha',
      operationId,
    });
    assert.equal(cancelled.ok, true, JSON.stringify(cancelled));
    assert.equal(cancelled.data.status, 'cancelled');

    const closed = await request(socketPath, {
      op: 'task.close',
      taskId: 'alpha',
    });
    assert.equal(closed.ok, true, JSON.stringify(closed));
    assert.equal(closeCalls, 1);
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('ordinary task close rechecks a background job that completed unobserved', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-worker-test-'));
  const socketPath = join(directory, 'worker.sock');
  let operationId;
  let closeCalls = 0;
  const worker = await createWorker({
    socketPath,
    driver: {
      async ensureTask(task) { return task; },
      async startBackgroundCommand(task) {
        operationId = task.operationId;
        return {
          status: 'running',
          targetId: 'target-alpha',
          cwd: task.root,
          logBytes: 0,
        };
      },
      async commandStatus() {
        return {
          status: 'succeeded',
          exitCode: 0,
          output: 'done\n',
          outputTruncated: false,
          timedOut: false,
          signal: null,
          targetId: 'target-alpha',
          logBytes: 5,
        };
      },
      async closeTask(taskId) {
        closeCalls += 1;
        return { taskId, status: 'closed' };
      },
      async close() {},
    },
  });
  try {
    const started = await request(socketPath, {
      op: 'run',
      taskId: 'alpha',
      root: '/cloud/alpha',
      command: 'true',
      timeoutMs: 60_000,
      background: true,
    });
    assert.equal(started.ok, true, JSON.stringify(started));

    const closed = await request(socketPath, {
      op: 'task.close',
      taskId: 'alpha',
    });
    assert.equal(closed.ok, true, JSON.stringify(closed));
    assert.equal(closeCalls, 1);
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('worker restart preserves unknown file intent without replaying it and resumes another task', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-worker-test-'));
  const socketPath = join(directory, 'worker.sock');
  const files = new Map();
  let createCalls = 0;
  const commands = [];
  const firstWorker = await createWorker({
    socketPath,
    driver: {
      async ensureTask(task) { return task; },
      async fileOperation(message) {
        assert.equal(message.action, 'create');
        createCalls += 1;
        files.set(message.path, message.content);
        const error = new Error('mutation response was lost');
        error.code = 'submission_unknown';
        error.operationId = message.operationId;
        throw error;
      },
      async executeCommand({ command }) {
        commands.push(command);
        return {
          exitCode: 0,
          output: 'beta-before-restart\n',
          outputTruncated: false,
          timedOut: false,
          signal: null,
          tty: null,
          pid: null,
          cwd: '/cloud/beta',
          targetId: 'target-beta',
        };
      },
      async closeTask() {},
      async close() {},
    },
  });
  let operationId;
  try {
    await request(socketPath, {
      op: 'run',
      taskId: 'beta',
      root: '/cloud/beta',
      command: 'beta-first',
      timeoutMs: 5_000,
    });
    const unknown = await request(socketPath, fileRequest('create', '/cloud/alpha', 'recover.py', {
      content: "print('once')\n",
    }));
    assert.equal(unknown.ok, false);
    assert.equal(unknown.error.code, 'submission_unknown');
    operationId = unknown.error.operationId;
    assert.equal(files.get('recover.py'), "print('once')\n");
    assert.equal(createCalls, 1);
  } finally {
    await firstWorker.close();
  }

  const secondWorker = await createWorker({
    socketPath,
    driver: {
      async ensureTask(task) { return task; },
      async fileOperation(message) {
        assert.equal(message.action, 'stat');
        const content = files.get(message.path);
        return {
          exists: content !== undefined,
          path: message.path,
          canonicalPath: `/cloud/alpha/${message.path}`,
          type: content === undefined ? null : 'file',
          size: content === undefined ? 0 : Buffer.byteLength(content),
          hash: content === undefined ? null : createHash('sha256').update(content).digest('hex'),
        };
      },
      async executeCommand({ command }) {
        commands.push(command);
        return {
          exitCode: 0,
          output: 'beta-after-restart\n',
          outputTruncated: false,
          timedOut: false,
          signal: null,
          tty: null,
          pid: null,
          cwd: '/cloud/beta',
          targetId: 'target-beta',
        };
      },
      async closeTask() {},
      async close() {},
    },
  });
  try {
    const blocked = await request(socketPath, {
      op: 'run',
      taskId: 'alpha',
      root: '/cloud/alpha',
      command: 'must-not-replay',
      timeoutMs: 5_000,
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.error.code, 'task_blocked');

    const beta = await request(socketPath, {
      op: 'run',
      taskId: 'beta',
      root: '/cloud/beta',
      command: 'beta-second',
      timeoutMs: 5_000,
    });
    assert.equal(beta.ok, true, JSON.stringify(beta));

    const checked = await request(socketPath, {
      op: 'file.check',
      taskId: 'alpha',
      root: '/cloud/alpha',
      operationId,
    });
    assert.equal(checked.ok, true, JSON.stringify(checked));
    assert.equal(checked.data.status, 'verified_applied');
    assert.equal(checked.data.unknownOperationId, operationId);
    assert.equal(createCalls, 1);
    assert.deepEqual(commands, ['beta-first', 'beta-second']);
  } finally {
    await secondWorker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('worker restart recovers a file mutation persisted before the remote response', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-worker-test-'));
  const socketPath = join(directory, 'worker.sock');
  const journalPath = join(directory, 'tasks.json');
  const root = join(directory, 'cloud');
  await mkdir(root, { recursive: true });
  let operationId;
  let mutationEntered;
  const entered = new Promise(resolve => { mutationEntered = resolve; });
  const firstWorker = await createWorker({
    socketPath,
    driver: {
      async ensureTask(task) { return task; },
      async fileOperation(request) {
        operationId = request.operationId;
        await writeFile(join(root, request.path), request.content);
        mutationEntered();
        return new Promise(() => {});
      },
      async close() {},
    },
  });
  const socket = connect(socketPath);
  try {
    socket.on('connect', () => socket.write(`${JSON.stringify(
      fileRequest('create', root, 'boundary.txt', { content: 'committed\n' }),
    )}\n`));
    await entered;
    socket.destroy();
  } finally {
    await firstWorker.close();
  }

  let mutationCalls = 0;
  const secondWorker = await createWorker({
    socketPath,
    driver: {
      async ensureTask(task) { return task; },
      async fileOperation(request) {
        mutationCalls += 1;
        assert.equal(request.action, 'stat');
        const content = await readFile(join(root, request.path));
        return {
          exists: true,
          path: request.path,
          canonicalPath: join(root, request.path),
          type: 'file',
          size: content.length,
          hash: createHash('sha256').update(content).digest('hex'),
        };
      },
      async close() {},
    },
  });
  try {
    const checked = await request(socketPath, {
      op: 'file.check',
      taskId: 'alpha',
      root,
      operationId,
    });
    assert.equal(checked.ok, true, JSON.stringify(checked));
    assert.equal(checked.data.status, 'verified_applied');
    assert.equal(checked.data.unknownOperationId, operationId);
    assert.equal(mutationCalls, 1);
    const journal = JSON.parse(await readFile(journalPath, 'utf8'));
    assert.equal(
      journal.tasks.find(task => task.taskId === 'alpha').pendingOperation,
      null,
    );
  } finally {
    await secondWorker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('worker restart blocks a foreground command submitted before process loss', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-worker-test-'));
  const socketPath = join(directory, 'worker.sock');
  let operationId;
  let submissionEntered;
  const entered = new Promise(resolve => { submissionEntered = resolve; });
  const firstWorker = await createWorker({
    socketPath,
    driver: {
      async ensureTask(task) { return task; },
      async executeCommand(request) {
        operationId = request.operationId;
        submissionEntered();
        return new Promise(() => {});
      },
      async close() {},
    },
  });
  const socket = connect(socketPath);
  try {
    socket.on('connect', () => socket.write(`${JSON.stringify({
      op: 'run',
      taskId: 'alpha',
      root: '/cloud/alpha',
      command: 'touch boundary',
      timeoutMs: 1_000,
    })}\n`));
    await entered;
    socket.destroy();
  } finally {
    await firstWorker.close();
  }

  let commandCalls = 0;
  const secondWorker = await createWorker({
    socketPath,
    driver: {
      async ensureTask(task) { return task; },
      async status() { return { endpoints: [], tasks: [] }; },
      async executeCommand() {
        commandCalls += 1;
        throw new Error('a recovered foreground command must not be replayed');
      },
      async closeOwnedTask(task) {
        return { taskId: task.taskId, targetId: task.targetId, status: 'closed' };
      },
      async close() {},
    },
  });
  try {
    const status = await request(socketPath, { op: 'status' });
    const recovered = status.data.tasks.find(task => task.taskId === 'alpha');
    assert.equal(recovered.status, 'task_blocked');
    assert.equal(recovered.blockedBy.unknownState.operationId, operationId);

    const blocked = await request(socketPath, {
      op: 'run',
      taskId: 'alpha',
      root: '/cloud/alpha',
      command: 'must-not-run',
      timeoutMs: 1_000,
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.error.code, 'task_blocked');
    assert.equal(commandCalls, 0);
  } finally {
    await secondWorker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('worker restart recovers a transfer committed before the remote response', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-worker-test-'));
  const socketPath = join(directory, 'worker.sock');
  const journalPath = join(directory, 'tasks.json');
  const source = join(directory, 'upload.bin');
  const content = Buffer.from('transfer-boundary\n');
  await writeFile(source, content);
  const expectedHash = createHash('sha256').update(content).digest('hex');
  let operationId;
  let uploadEntered;
  const entered = new Promise(resolve => { uploadEntered = resolve; });
  const firstWorker = await createWorker({
    socketPath,
    driver: {
      async ensureTask(task) { return task; },
      async transferUpload(request) {
        operationId = request.operationId;
        uploadEntered();
        return new Promise(() => {});
      },
      async transferInspect() { throw new Error('not used before restart'); },
      async transferDownload() { throw new Error('not used'); },
      async close() {},
    },
  });
  const socket = connect(socketPath);
  try {
    socket.on('connect', () => socket.write(`${JSON.stringify({
      op: 'transfer.upload',
      taskId: 'alpha',
      root: '/cloud/alpha',
      sources: [source],
      path: '.',
      timeoutMs: 1_000,
    })}\n`));
    await entered;
    socket.destroy();
  } finally {
    await firstWorker.close();
  }

  let inspectCalls = 0;
  const secondWorker = await createWorker({
    socketPath,
    driver: {
      async ensureTask(task) { return task; },
      async transferInspect({ files }) {
        inspectCalls += 1;
        return {
          files: files.map(path => ({
            path,
            canonicalPath: `/cloud/alpha/${path}`,
            exists: path === 'upload.bin',
            type: path === 'upload.bin' ? 'file' : null,
            size: path === 'upload.bin' ? content.length : null,
            hash: path === 'upload.bin' ? expectedHash : null,
          })),
        };
      },
      async transferUpload() { throw new Error('a recovered upload must not be replayed'); },
      async transferDownload() { throw new Error('not used'); },
      async close() {},
    },
  });
  try {
    const checked = await request(socketPath, {
      op: 'transfer.check',
      taskId: 'alpha',
      root: '/cloud/alpha',
      operationId,
    });
    assert.equal(checked.ok, true, JSON.stringify(checked));
    assert.equal(checked.data.status, 'verified_applied');
    assert.equal(checked.data.unknownOperationId, operationId);
    assert.equal(inspectCalls, 1);
    const journal = JSON.parse(await readFile(journalPath, 'utf8'));
    assert.equal(
      journal.tasks.find(task => task.taskId === 'alpha').pendingOperation,
      null,
    );
  } finally {
    await secondWorker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('worker restart after xterm transfer fallback keeps the persisted staging phase', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-worker-test-'));
  const socketPath = join(directory, 'worker.sock');
  const source = join(directory, 'upload.bin');
  await writeFile(source, 'fallback-boundary\n');
  let operationId;
  let stagingEntered;
  const entered = new Promise(resolve => { stagingEntered = resolve; });
  const firstWorker = await createWorker({
    socketPath,
    driver: {
      async ensureTask(task) { return task; },
      async transferUpload() {
        const error = new Error('bridge unavailable before dispatch');
        error.code = 'transfer_bridge_unavailable';
        throw error;
      },
      async transferInspect() { throw new Error('not used before restart'); },
      async transferDownload() { throw new Error('not used'); },
      async run(request) {
        operationId = request.operationId;
        stagingEntered();
        return new Promise(() => {});
      },
      async close() {},
    },
  });
  const socket = connect(socketPath);
  try {
    socket.on('connect', () => socket.write(`${JSON.stringify({
      op: 'transfer.upload',
      taskId: 'alpha',
      root: '/cloud/alpha',
      sources: [source],
      path: 'nested',
      timeoutMs: 1_000,
    })}\n`));
    await entered;
    socket.destroy();
  } finally {
    await firstWorker.close();
  }

  let inspectedPaths;
  const secondWorker = await createWorker({
    socketPath,
    driver: {
      async ensureTask(task) { return task; },
      async transferUpload() { throw new Error('not used'); },
      async transferInspect({ files }) {
        inspectedPaths = files;
        return {
          files: files.map(path => ({
            path,
            canonicalPath: `/cloud/alpha/${path}`,
            exists: false,
            type: null,
            size: null,
            hash: null,
          })),
        };
      },
      async transferDownload() { throw new Error('not used'); },
      async run() { throw new Error('transfer check must not replay staging'); },
      async close() {},
    },
  });
  try {
    const checked = await request(socketPath, {
      op: 'transfer.check',
      taskId: 'alpha',
      root: '/cloud/alpha',
      operationId,
    });
    assert.equal(checked.ok, true, JSON.stringify(checked));
    assert.equal(checked.data.status, 'verified_not_applied');
    assert.equal(
      inspectedPaths.includes('.__cide_transfer_upload_' + operationId + '_0'),
      true,
    );
    assert.equal(
      inspectedPaths.includes('nested/.__cide_transfer_upload_' + operationId + '_0'),
      false,
    );
  } finally {
    await secondWorker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('xterm transfer fallback inspection keeps the caller operation ID', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-worker-test-'));
  const socketPath = join(directory, 'worker.sock');
  const runOperationIds = [];
  const worker = await createWorker({
    socketPath,
    driver: {
      async ensureTask(task) { return task; },
      async transferDownload() {
        const error = new Error('bridge disappeared before download');
        error.code = 'transfer_bridge_unavailable';
        throw error;
      },
      async transferUpload() { throw new Error('not used'); },
      async transferInspect() {
        const error = new Error('bridge inspection is unavailable');
        error.code = 'transfer_bridge_unavailable';
        throw error;
      },
      async run(request) {
        runOperationIds.push(request.operationId);
        const error = new Error('inspection receipt was lost');
        error.code = 'submission_unknown';
        error.operationId = request.operationId;
        throw error;
      },
      async close() {},
    },
  });
  try {
    const downloaded = await request(socketPath, {
      op: 'transfer.download',
      taskId: 'alpha',
      root: '/cloud/alpha',
      files: ['artifact.bin'],
      destination: directory,
      timeoutMs: 1_000,
    });
    assert.equal(downloaded.ok, false);
    assert.equal(downloaded.error.code, 'submission_unknown');
    assert.equal(downloaded.error.operationId,
      downloaded.error.details.unknownState.operationId);
    assert.deepEqual(runOperationIds, [downloaded.error.operationId]);
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('a bridge workspace preflight mismatch does not block later work', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-worker-test-'));
  const socketPath = join(directory, 'worker.sock');
  let commandCalls = 0;
  const worker = await createWorker({
    socketPath,
    driver: {
      async ensureTask(task) { return task; },
      async fileOperation() {
        const error = new Error('bridge workspace does not match the task root');
        error.code = 'workspace_mismatch';
        error.details = {
          submitted: false,
          phase: 'bridge_preflight',
          expectedRoot: '/cloud/alpha',
          actualRoot: '/cloud/beta',
        };
        throw error;
      },
      async executeCommand({ command }) {
        commandCalls += 1;
        return {
          exitCode: 0,
          output: `${command}\n`,
          outputTruncated: false,
          timedOut: false,
          signal: null,
          tty: null,
          pid: null,
          cwd: '/cloud/alpha',
          targetId: 'target-alpha',
        };
      },
      async close() {},
    },
  });
  try {
    const rejected = await request(socketPath, fileRequest('create', '/cloud/alpha', 'denied.txt', {
      content: 'must not write\n',
    }));
    assert.equal(rejected.ok, false);
    assert.equal(rejected.error.code, 'workspace_mismatch');

    const next = await request(socketPath, {
      op: 'run',
      taskId: 'alpha',
      root: '/cloud/alpha',
      command: 'still-runnable',
      timeoutMs: 1_000,
    });
    assert.equal(next.ok, true, JSON.stringify(next));
    assert.equal(next.data.output, 'still-runnable\n');
    assert.equal(commandCalls, 1);
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('task close rejects new job accesses while an in-flight read settles', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-worker-test-'));
  const socketPath = join(directory, 'worker.sock');
  let operationId;
  let statusCalls = 0;
  let statusEntered;
  let releaseStatus;
  let cancelEntered;
  let releaseCancel;
  const statusStarted = new Promise(resolve => { statusEntered = resolve; });
  const statusGate = new Promise(resolve => { releaseStatus = resolve; });
  const cancellationStarted = new Promise(resolve => { cancelEntered = resolve; });
  const cancellationGate = new Promise(resolve => { releaseCancel = resolve; });
  const worker = await createWorker({
    socketPath,
    driver: {
      async ensureTask(task) { return task; },
      async startBackgroundCommand(task) {
        operationId = task.operationId;
        return {
          status: 'running',
          targetId: 'target-alpha',
          cwd: task.root,
          logBytes: 0,
        };
      },
      async commandStatus() {
        statusCalls += 1;
        if (statusCalls === 1) {
          statusEntered();
          await statusGate;
        }
        return {
          status: 'running',
          targetId: 'target-alpha',
          logBytes: 0,
        };
      },
      async cancelBackgroundCommand() {
        cancelEntered();
        await cancellationGate;
        return {
          status: 'cancelled',
          exitCode: 130,
          cancelled: true,
          timedOut: false,
          signal: 'SIGTERM',
          targetId: 'target-alpha',
          logBytes: 0,
        };
      },
      async closeOwnedTask(task) {
        return { taskId: task.taskId, targetId: task.targetId, status: 'closed' };
      },
      async close() {},
    },
  });
  try {
    const started = await request(socketPath, {
      op: 'run',
      taskId: 'alpha',
      root: '/cloud/alpha',
      command: 'sleep 30',
      timeoutMs: 60_000,
      background: true,
    });
    assert.equal(started.ok, true, JSON.stringify(started));

    const statusPromise = request(socketPath, {
      op: 'job.status',
      taskId: 'alpha',
      root: '/cloud/alpha',
      operationId,
    });
    await statusStarted;

    let closeSettled = false;
    const closePromise = request(socketPath, {
      op: 'task.close',
      taskId: 'alpha',
      root: '/cloud/alpha',
      cancel: true,
    }).finally(() => { closeSettled = true; });
    await new Promise(resolve => setTimeout(resolve, 20));

    assert.equal(closeSettled, false);
    for (const op of ['job.status', 'job.logs', 'job.cancel']) {
      const rejected = await request(socketPath, {
        op,
        taskId: 'alpha',
        root: '/cloud/alpha',
        operationId,
        offset: 0,
        maxBytes: 32,
      });
      assert.equal(rejected.ok, false, op);
      assert.equal(rejected.error.code, 'task_not_idle', op);
    }
    assert.equal(statusCalls, 1);

    releaseStatus();
    const status = await statusPromise;
    assert.equal(status.ok, true, JSON.stringify(status));
    assert.equal(status.data.status, 'running');
    await cancellationStarted;
    assert.equal(statusCalls, 2);
    releaseCancel();
    const closed = await closePromise;
    assert.equal(closed.ok, true, JSON.stringify(closed));
  } finally {
    releaseStatus?.();
    releaseCancel?.();
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('explicit close retains an auditable abandoned unknown operation', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-worker-test-'));
  const socketPath = join(directory, 'worker.sock');
  const journalPath = join(directory, 'tasks.json');
  const worker = await createWorker({
    socketPath,
    journalPath,
    driver: {
      async ensureTask(task) { return task; },
      async fileOperation(request) {
        const error = new Error('mutation result was lost');
        error.code = 'submission_unknown';
        error.operationId = request.operationId;
        throw error;
      },
      async closeOwnedTask(task) {
        return { taskId: task.taskId, targetId: task.targetId, status: 'closed' };
      },
      async close() {},
    },
  });
  try {
    const unknown = await request(socketPath, fileRequest('create', '/cloud/alpha', 'audit.txt', {
      content: 'unknown\n',
    }));
    assert.equal(unknown.ok, false);
    assert.equal(unknown.error.code, 'submission_unknown');

    const closed = await request(socketPath, {
      op: 'task.close',
      taskId: 'alpha',
      root: '/cloud/alpha',
      cancel: true,
    });
    assert.equal(closed.ok, true, JSON.stringify(closed));

    const journal = JSON.parse(await readFile(journalPath, 'utf8'));
    assert.deepEqual(journal.tasks, []);
    assert.deepEqual(journal.jobs, []);
    assert.equal(journal.abandonedOperations.length, 1);
    assert.equal(journal.abandonedOperations[0].operationId, unknown.error.operationId);
    assert.equal(journal.abandonedOperations[0].taskId, 'alpha');
    assert.equal(journal.abandonedOperations[0].root, '/cloud/alpha');
    assert.equal(journal.abandonedOperations[0].reason, 'task_close_cancel');
    assert.equal(journal.abandonedOperations[0].unknownState.action, 'create');
    assert.equal(journal.abandonedOperations[0].unknownState.path, 'audit.txt');
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('worker restart reattaches a background job and its later log', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-worker-test-'));
  const socketPath = join(directory, 'worker.sock');
  let operationId;
  const firstWorker = await createWorker({
    socketPath,
    driver: {
      async ensureTask(task) { return task; },
      async startBackgroundCommand(task) {
        operationId = task.operationId;
        return {
          status: 'running',
          startedAt: 1_700_000_000_000,
          targetId: 'target-alpha',
          cwd: '/cloud/alpha',
          logBytes: 0,
        };
      },
      async commandStatus() {
        throw new Error('the pre-restart worker must not poll after close');
      },
      async closeTask() {},
      async close() {},
    },
  });
  try {
    const started = await request(socketPath, {
      op: 'run',
      taskId: 'alpha',
      root: '/cloud/alpha',
      command: 'printf restarted',
      timeoutMs: 60_000,
      background: true,
    });
    assert.equal(started.ok, true, JSON.stringify(started));
    assert.equal(started.data.status, 'running');
  } finally {
    await firstWorker.close();
  }

  let statusCalls = 0;
  const secondWorker = await createWorker({
    socketPath,
    driver: {
      async ensureTask(task) { return task; },
      async commandStatus({ operationId: requestedOperationId }) {
        statusCalls += 1;
        assert.equal(requestedOperationId, operationId);
        return {
          status: 'succeeded',
          exitCode: 0,
          output: 'restarted\n',
          outputTruncated: false,
          timedOut: false,
          signal: null,
          targetId: 'target-alpha',
          logBytes: 10,
        };
      },
      async commandLogs({ offset, maxBytes }) {
        const log = Buffer.from('restarted\n');
        const content = log.subarray(offset, offset + maxBytes);
        return {
          offset,
          nextOffset: content.length,
          totalBytes: log.length,
          contentBase64: content.toString('base64'),
          complete: true,
        };
      },
      async closeTask() {},
      async close() {},
    },
  });
  try {
    const status = await request(socketPath, {
      op: 'job.status',
      taskId: 'alpha',
      root: '/cloud/alpha',
      operationId,
    });
    assert.equal(status.ok, true, JSON.stringify(status));
    assert.equal(status.data.status, 'succeeded');
    assert.equal(status.data.output, 'restarted\n');
    assert.equal(statusCalls, 1);

    const log = await request(socketPath, {
      op: 'job.logs',
      taskId: 'alpha',
      root: '/cloud/alpha',
      operationId,
      offset: 0,
      maxBytes: 32,
    });
    assert.equal(log.ok, true, JSON.stringify(log));
    assert.equal(Buffer.from(log.data.contentBase64, 'base64').toString(), 'restarted\n');
  } finally {
    await secondWorker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('worker restart closes only the persisted owned target', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-worker-test-'));
  const socketPath = join(directory, 'worker.sock');
  let background;
  const firstWorker = await createWorker({
    socketPath,
    driver: {
      async ensureTask(task) {
        return {
          ...task,
          endpoint: 'ws://127.0.0.1:9222/devtools/browser/owned',
          targetId: 'owned-target',
          ownershipToken: 'owned-token',
        };
      },
      async run(task) {
        return {
          exitCode: 0,
          output: '',
          tty: '/dev/pts/1',
          pid: 100,
          cwd: task.root,
        };
      },
      async startBackgroundCommand({ operationId }) {
        return {
          operationId,
          status: 'succeeded',
          exitCode: 0,
          output: 'finished\n',
          submitted: true,
          targetId: 'owned-target',
        };
      },
      async commandStatus() {
        throw new Error('a terminal background result must not be polled');
      },
      async closeTask() {},
      async close() {},
    },
  });
  try {
    const ran = await request(socketPath, {
      op: 'run',
      taskId: 'alpha',
      root: '/cloud/alpha',
      command: 'true',
      timeoutMs: 5_000,
    });
    assert.equal(ran.ok, true, JSON.stringify(ran));
    background = await request(socketPath, {
      op: 'run',
      taskId: 'alpha',
      root: '/cloud/alpha',
      command: 'finish',
      timeoutMs: 5_000,
      background: true,
    });
    assert.equal(background.ok, true, JSON.stringify(background));
  } finally {
    await firstWorker.close();
  }

  let closedTask;
  let secondWorker = await createWorker({
    socketPath,
    driver: {
      async ensureTask(task) { return task; },
      async closeOwnedTask(task) {
        closedTask = task;
        return {
          taskId: task.taskId,
          targetId: task.targetId,
          status: 'closed',
        };
      },
      async closeTask() {
        throw new Error('the unscoped close fallback must not be used');
      },
      async close() {},
    },
  });
  try {
    const closed = await request(socketPath, {
      op: 'task.close',
      taskId: 'alpha',
    });
    assert.equal(closed.ok, true, JSON.stringify(closed));
    assert.equal(closed.data.targetId, 'owned-target');
    assert.equal(closedTask.targetId, 'owned-target');
    assert.equal(closedTask.ownershipToken, 'owned-token');
    await secondWorker.close();
    secondWorker = null;

    const thirdWorker = await createWorker({
      socketPath,
      driver: {
        async status() { return { endpoints: [], tasks: [] }; },
        async close() {},
      },
    });
    try {
      const status = await request(socketPath, { op: 'status' });
      assert.equal(status.ok, true, JSON.stringify(status));
      assert.deepEqual(status.data.tasks, []);
      const staleJob = await request(socketPath, {
        op: 'job.status',
        taskId: 'alpha',
        root: '/cloud/alpha',
        operationId: background.data.operationId,
      });
      assert.equal(staleJob.ok, false);
      assert.equal(staleJob.error.code, 'job_not_found');
    } finally {
      await thirdWorker.close();
    }
  } finally {
    if (secondWorker) await secondWorker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('worker restart treats an in-flight background start as potentially submitted', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-worker-test-'));
  const socketPath = join(directory, 'worker.sock');
  const journalPath = join(directory, 'tasks.json');
  let operationId;
  let startEntered;
  const entered = new Promise(resolve => { startEntered = resolve; });
  const firstWorker = await createWorker({
    socketPath,
    driver: {
      async ensureTask(task) { return task; },
      async startBackgroundCommand(task) {
        operationId = task.operationId;
        startEntered();
        return new Promise(() => {});
      },
      async commandStatus() { throw new Error('pending start must not poll'); },
      async close() {},
    },
  });
  const socket = connect(socketPath);
  try {
    socket.on('connect', () => socket.write(`${JSON.stringify({
      op: 'run',
      taskId: 'alpha',
      root: '/cloud/alpha',
      command: 'sleep 30',
      timeoutMs: 60_000,
      background: true,
    })}\n`));
    await entered;
    socket.destroy();
  } finally {
    await firstWorker.close();
  }

  let statusCalls = 0;
  const secondWorker = await createWorker({
    socketPath,
    driver: {
      async ensureTask(task) { return task; },
      async commandStatus({ operationId: requestedOperationId }) {
        statusCalls += 1;
        assert.equal(requestedOperationId, operationId);
        return {
          status: 'succeeded',
          exitCode: 0,
          output: 'recovered-after-crash\n',
          outputTruncated: false,
          timedOut: false,
          signal: null,
          targetId: 'target-alpha',
          logBytes: 22,
        };
      },
      async close() {},
    },
  });
  try {
    const status = await request(socketPath, {
      op: 'job.status',
      taskId: 'alpha',
      root: '/cloud/alpha',
      operationId,
    });
    assert.equal(status.ok, true, JSON.stringify(status));
    assert.equal(status.data.status, 'succeeded');
    assert.equal(statusCalls, 1);
    const journal = JSON.parse(await readFile(journalPath, 'utf8'));
    assert.equal(
      journal.tasks.find(task => task.taskId === 'alpha').pendingOperation,
      null,
    );
  } finally {
    await secondWorker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('login prunes only its own old screenshots and reports the driver capture', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-worker-test-'));
  const socketPath = join(directory, 'worker.sock');
  const loginDir = join(directory, 'login');
  const screenshot = join(loginDir, '2026-11-17T09-15-02-113.png');
  const stale = join(loginDir, '2026-11-01T08-00-00-000.png');
  const fresh = join(loginDir, '2026-11-16T22-30-00-000.png');
  const foreignText = join(loginDir, 'notes.txt');
  const foreignPng = join(loginDir, 'sso-2026-11-01.png');
  await mkdir(loginDir, { recursive: true });
  for (const path of [stale, fresh, foreignText, foreignPng]) {
    await writeFile(path, 'screenshot-bytes');
  }
  const nineDaysAgo = new Date(Date.now() - 9 * 24 * 60 * 60 * 1_000);
  await utimes(stale, nineDaysAgo, nineDaysAgo);
  await utimes(foreignText, nineDaysAgo, nineDaysAgo);
  await utimes(foreignPng, nineDaysAgo, nineDaysAgo);

  const loginCalls = [];
  const worker = await createWorker({
    socketPath,
    driver: {
      async login(options) {
        loginCalls.push(options);
        return {
          status: 'login_required',
          screenshot,
          hint: 'finish signing in through the CIDE Chrome window',
        };
      },
      async close() {},
    },
  });
  try {
    const reply = await request(socketPath, { op: 'login' });
    assert.equal(reply.ok, true, JSON.stringify(reply));
    assert.deepEqual(reply.data, {
      status: 'login_required',
      screenshot,
      hint: 'finish signing in through the CIDE Chrome window',
    });
    assert.equal(loginCalls.length, 1);
    assert.equal(loginCalls[0].loginDir, loginDir);
    assert.equal(loginCalls[0].profileId, null);

    await assert.rejects(readFile(stale), /ENOENT/);
    assert.equal(await readFile(fresh, 'utf8'), 'screenshot-bytes');
    assert.equal(await readFile(foreignText, 'utf8'), 'screenshot-bytes');
    assert.equal(await readFile(foreignPng, 'utf8'), 'screenshot-bytes');
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('a business verb refused for login passes the capture through untouched', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-worker-test-'));
  const socketPath = join(directory, 'worker.sock');
  const loginDir = join(directory, 'login');
  const screenshot = join(loginDir, '2026-11-17T09-15-02-113.png');
  let taskStarts = 0;
  const worker = await createWorker({
    socketPath,
    driver: {
      // The driver captures at the failure site, while the task tab is still alive, so the
      // refusal already carries the picture by the time the worker sees it.
      async ensureTask() {
        taskStarts += 1;
        throw Object.assign(
          new Error('VS Code workbench did not load; complete normal SSO'),
          { code: 'login_required', retryable: true, details: { screenshot } },
        );
      },
      async close() {},
    },
  });
  try {
    const refused = await request(socketPath, {
      op: 'run',
      taskId: 'alpha',
      root: '/cloud/alpha',
      command: 'pytest -q',
      timeoutMs: 5_000,
    });
    assert.equal(refused.ok, false, JSON.stringify(refused));
    assert.equal(refused.error.code, 'login_required');
    assert.equal(refused.error.retryable, true);
    assert.deepEqual(refused.error.details, { screenshot });
    // A refusal is not a retry: the request must not reach the driver twice.
    assert.equal(taskStarts, 1);
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('a login refusal without a capture keeps the refusal unchanged', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-worker-test-'));
  const socketPath = join(directory, 'worker.sock');
  const worker = await createWorker({
    socketPath,
    driver: {
      async ensureTask() {
        throw Object.assign(
          new Error('VS Code workbench did not load; complete normal SSO'),
          { code: 'login_required', retryable: true, details: { hint: 'scan' } },
        );
      },
      async close() {},
    },
  });
  try {
    const refused = await request(socketPath, {
      op: 'run',
      taskId: 'alpha',
      root: '/cloud/alpha',
      command: 'pytest -q',
      timeoutMs: 5_000,
    });
    assert.equal(refused.ok, false, JSON.stringify(refused));
    assert.equal(refused.error.code, 'login_required');
    assert.equal(refused.error.retryable, true);
    assert.deepEqual(refused.error.details, { hint: 'scan' });
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

function targetDriver(overrides = {}) {
  const targets = new Map();
  const closed = [];
  return {
    targets,
    closed,
    async ensureTask(task) {
      const target = targets.get(task.taskId) ?? {
        taskId: task.taskId,
        root: task.root,
        targetId: `target-${targets.size + 1}`,
      };
      targets.set(task.taskId, target);
      return { ...task, ...target };
    },
    async executeCommand(task) {
      if (overrides.executeCommand) return overrides.executeCommand(task);
      return {
        exitCode: 0,
        output: '',
        outputTruncated: false,
        timedOut: false,
        signal: null,
        tty: null,
        pid: null,
        cwd: task.root,
        targetId: targets.get(task.taskId)?.targetId ?? null,
      };
    },
    async status() {
      return {
        endpoints: [],
        tasks: [...targets.values()].map(target => ({ ...target, status: 'ready' })),
      };
    },
    async closeTask(taskId) {
      closed.push(taskId);
      targets.delete(taskId);
      return { taskId, status: 'closed' };
    },
    async close() {},
  };
}

test('a failed task close can be retried after a worker restart', { timeout: 10_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-worker-test-'));
  const socketPath = join(directory, 'worker.sock');
  const journalPath = join(directory, 'tasks.json');
  const taskId = 'alpha';
  const closeRequest = { op: 'task.close', taskId };
  let worker;
  try {
    worker = await createWorker({
      socketPath,
      journalPath,
      driver: {
        ...targetDriver(),
        closeOwnedTask() {
          const close = new Promise((resolve, reject) => {
            setImmediate(() => reject(new Error('target close failed')));
          });
          // Keep the rejection observable through the socket even if the worker awaits it late.
          close.catch(() => {});
          return close;
        },
      },
    });
    const run = await request(socketPath, {
      op: 'run', taskId, root: '/cloud/alpha', command: 'true', timeoutMs: 1_000,
    });
    assert.equal(run.ok, true, JSON.stringify(run));
    assert.equal(run.data.targetId, 'target-1');

    const failed = await request(socketPath, closeRequest);
    assert.equal(failed.ok, false, JSON.stringify(failed));
    assert.equal(failed.error.code, 'driver_error');
    assert.equal(failed.error.message, 'target close failed');
    await worker.close();
    worker = null;

    worker = await createWorker({
      socketPath,
      journalPath,
      driver: {
        ...targetDriver(),
        async closeOwnedTask(task) {
          return { taskId: task.taskId, targetId: task.targetId, status: 'closed' };
        },
      },
    });
    const retried = await request(socketPath, closeRequest);
    assert.equal(retried.ok, true, JSON.stringify(retried));
    assert.deepEqual(retried.data, { taskId, targetId: run.data.targetId, status: 'closed' });
  } finally {
    await worker?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('a root without --task derives one stable task identity', { timeout: 10_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-worker-test-'));
  const socketPath = join(directory, 'worker.sock');
  const driver = targetDriver();
  const worker = await createWorker({ driver, socketPath });
  try {
    const first = await request(socketPath, {
      op: 'run', root: '/cloud/a', command: 'true', timeoutMs: 1_000,
    });
    assert.equal(first.ok, true, JSON.stringify(first));
    const derivedId = `s-${createHash('sha256').update('/cloud/a').digest('hex').slice(0, 10)}`;
    assert.equal(first.data.taskId, derivedId);

    const trailingSlash = await request(socketPath, {
      op: 'run', root: '/cloud/a/', command: 'true', timeoutMs: 1_000,
    });
    assert.equal(trailingSlash.ok, true, JSON.stringify(trailingSlash));
    assert.equal(trailingSlash.data.taskId, derivedId);
    assert.equal(trailingSlash.data.root, '/cloud/a');

    const otherRoot = await request(socketPath, {
      op: 'run', root: '/cloud/b', command: 'true', timeoutMs: 1_000,
    });
    assert.equal(otherRoot.ok, true, JSON.stringify(otherRoot));
    assert.notEqual(otherRoot.data.taskId, derivedId);

    const status = await request(socketPath, { op: 'status' });
    assert.equal(status.ok, true, JSON.stringify(status));
    const byTaskId = new Map(status.data.tasks.map(task => [task.taskId, task]));
    assert.deepEqual([...byTaskId.keys()].sort(), [derivedId, otherRoot.data.taskId].sort());
    assert.equal(byTaskId.get(derivedId).targetId, 'target-1');
    assert.equal(byTaskId.get(otherRoot.data.taskId).targetId, 'target-2');
    assert.equal(driver.targets.size, 2);
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('an explicit task id overrides derivation without relaxing overlap', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-worker-test-'));
  const socketPath = join(directory, 'worker.sock');
  const driver = targetDriver();
  const worker = await createWorker({ driver, socketPath });
  try {
    const explicit = await request(socketPath, {
      op: 'run', taskId: 'alpha', root: '/cloud/alpha', command: 'true', timeoutMs: 1_000,
    });
    assert.equal(explicit.ok, true, JSON.stringify(explicit));
    assert.equal(
      explicit.data.taskId,
      'alpha',
      'an explicit --task must not be replaced by the root-derived id',
    );

    const sameTaskAgain = await request(socketPath, {
      op: 'run', taskId: 'alpha', root: '/cloud/alpha', command: 'true', timeoutMs: 1_000,
    });
    assert.equal(sameTaskAgain.ok, true, JSON.stringify(sameTaskAgain));
    assert.equal(sameTaskAgain.data.taskId, 'alpha');

    const overlap = await request(socketPath, {
      op: 'run', taskId: 'beta', root: '/cloud/alpha', command: 'true', timeoutMs: 1_000,
    });
    assert.equal(overlap.ok, false);
    assert.equal(overlap.error.code, 'workspace_overlap');

    const derived = await request(socketPath, {
      op: 'run', root: '/cloud/beta', command: 'true', timeoutMs: 1_000,
    });
    assert.equal(derived.ok, true, JSON.stringify(derived));
    assert.match(derived.data.taskId, /^s-[0-9a-f]{10}$/);
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('a derived task id that meets another root is refused, not rebound', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-worker-test-'));
  const socketPath = join(directory, 'worker.sock');
  const driver = targetDriver();
  const worker = await createWorker({ driver, socketPath });
  try {
    const first = await request(socketPath, {
      op: 'run', root: '/cloud/a', command: 'true', timeoutMs: 1_000,
    });
    assert.equal(first.ok, true, JSON.stringify(first));

    const rebound = await request(socketPath, {
      op: 'run', taskId: first.data.taskId, root: '/cloud/b', command: 'true', timeoutMs: 1_000,
    });
    assert.equal(rebound.ok, false);
    assert.equal(rebound.error.code, 'task_root_changed');
    assert.equal(rebound.error.retryable, false);
    assert.equal(driver.targets.size, 1);
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('status reports the last session label and activity of each task', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-worker-test-'));
  const socketPath = join(directory, 'worker.sock');
  const driver = targetDriver();
  const worker = await createWorker({ driver, socketPath });
  try {
    const started = Date.now();
    const labelled = await request(socketPath, {
      op: 'run',
      root: '/cloud/a',
      command: 'true',
      timeoutMs: 1_000,
      session: 'conversation-7',
    });
    assert.equal(labelled.ok, true, JSON.stringify(labelled));
    const unlabelled = await request(socketPath, {
      op: 'run', root: '/cloud/b', command: 'true', timeoutMs: 1_000,
    });
    assert.equal(unlabelled.ok, true, JSON.stringify(unlabelled));

    const status = await request(socketPath, { op: 'status' });
    assert.equal(status.ok, true, JSON.stringify(status));
    const byTaskId = new Map(status.data.tasks.map(task => [task.taskId, task]));
    const labelledTask = byTaskId.get(labelled.data.taskId);
    assert.equal(labelledTask.lastSessionId, 'conversation-7');
    assert.ok(Number.isFinite(Date.parse(labelledTask.lastActivityAt)));
    assert.ok(Date.parse(labelledTask.lastActivityAt) >= started);
    assert.equal(byTaskId.get(unlabelled.data.taskId).lastSessionId, null);
    assert.ok(Number.isFinite(
      Date.parse(byTaskId.get(unlabelled.data.taskId).lastActivityAt),
    ));
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('a session label must be a non-empty string', { timeout: 10_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-worker-test-'));
  const socketPath = join(directory, 'worker.sock');
  const worker = await createWorker({ driver: targetDriver(), socketPath });
  try {
    const rejected = await request(socketPath, {
      op: 'run', root: '/cloud/a', command: 'true', timeoutMs: 1_000, session: '',
    });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.error.code, 'invalid_session');
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('a derived task identity and its session survive a worker restart', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-worker-test-'));
  const socketPath = join(directory, 'worker.sock');
  const journalPath = join(directory, 'tasks.json');
  const firstWorker = await createWorker({ driver: targetDriver(), socketPath });
  let derivedId;
  let derivedTarget;
  try {
    const first = await request(socketPath, {
      op: 'run',
      root: '/cloud/a',
      command: 'true',
      timeoutMs: 1_000,
      session: 'conversation-7',
    });
    assert.equal(first.ok, true, JSON.stringify(first));
    derivedId = first.data.taskId;
    const journal = JSON.parse(await readFile(journalPath, 'utf8'));
    const stored = journal.tasks.find(task => task.taskId === derivedId);
    assert.equal(stored.derived, true);
    assert.equal(stored.lastSessionId, 'conversation-7');
    assert.ok(Number.isFinite(Date.parse(stored.lastActivityAt)));
    derivedTarget = stored.targetId;
    assert.equal(derivedTarget, 'target-1');
  } finally {
    await firstWorker.close();
  }

  const resumed = [];
  const secondWorker = await createWorker({
    socketPath,
    driver: {
      async ensureTask(task) {
        resumed.push(task);
        return task;
      },
      async executeCommand(task) {
        return {
          exitCode: 0,
          output: '',
          outputTruncated: false,
          timedOut: false,
          signal: null,
          tty: null,
          pid: null,
          cwd: task.root,
          targetId: task.targetId,
        };
      },
      async close() {},
    },
  });
  try {
    const second = await request(socketPath, {
      op: 'run', root: '/cloud/a', command: 'true', timeoutMs: 1_000,
    });
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.equal(second.data.taskId, derivedId);
    assert.equal(resumed.length, 1);
    assert.equal(resumed[0].taskId, derivedId);
    assert.equal(resumed[0].targetId, derivedTarget);

    const journal = JSON.parse(await readFile(journalPath, 'utf8'));
    const stored = journal.tasks.find(task => task.taskId === derivedId);
    assert.equal(stored.lastSessionId, 'conversation-7');
    assert.equal(stored.derived, true);
  } finally {
    await secondWorker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('foreground command outcomes distinguish a timed-out process from exit 124', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-worker-test-'));
  const socketPath = join(directory, 'worker.sock');
  const worker = await createWorker({
    socketPath,
    driver: targetDriver({
      async executeCommand({ command }) {
        return command === 'timeout'
          ? { timedOut: true, exitCode: 0 }
          : { timedOut: false, exitCode: 124 };
      },
    }),
  });
  try {
    for (const [command, status] of [['timeout', 'timed_out'], ['exit 124', 'command_failed']]) {
      const reply = await request(socketPath, { op: 'run', root: '/cloud/a', command });
      assert.equal(reply.ok, true, JSON.stringify(reply));
      assert.equal(reply.data.status, status);
      assert.equal(reply.data.exitCode, 124);
    }
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('failed first preparations release the task slot after same-task waiters settle', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-worker-test-'));
  const socketPath = join(directory, 'worker.sock');
  const driver = targetDriver();
  const ensureTask = driver.ensureTask.bind(driver);
  const { promise: preparing, resolve: started } = Promise.withResolvers();
  const { promise: blocked, resolve: release } = Promise.withResolvers();
  let attempts = 0;
  driver.ensureTask = async task => {
    if (task.root === '/cloud/recovered') return ensureTask(task);
    if (++attempts === 1) {
      started();
      await blocked;
    }
    throw Object.assign(new Error('dedicated Chrome is unavailable'), {
      code: 'browser_disconnected',
    });
  };
  const worker = await createWorker({ driver, socketPath, maxActiveTasks: 1 });
  const runAt = root => request(socketPath, { op: 'run', root, command: 'true' });
  try {
    const first = runAt('/cloud/offline');
    await preparing;
    const queued = runAt('/cloud/offline');
    try {
      const busy = await runAt('/cloud/recovered');
      assert.equal(busy.error.code, 'task_capacity');
    } finally {
      release();
    }
    const refused = await Promise.all([first, queued]);
    assert.deepEqual(refused.map(reply => reply.error?.code),
      ['browser_disconnected', 'browser_disconnected']);
    const journal = JSON.parse(await readFile(join(directory, 'tasks.json'), 'utf8'));
    assert.deepEqual(journal.tasks, []);
    const recovered = await runAt('/cloud/recovered');
    assert.equal(recovered.ok, true, JSON.stringify(recovered));
    assert.equal(recovered.data.status, 'succeeded');
  } finally {
    release();
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('a background preflight refusal keeps its receipt without keeping a task slot', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-background-preflight-'));
  const socketPath = join(directory, 'worker.sock');
  const driver = targetDriver();
  const ensureTask = driver.ensureTask.bind(driver);
  driver.ensureTask = async task => {
    if (task.root === '/cloud/available') return ensureTask(task);
    throw Object.assign(new Error('dedicated Chrome is unavailable'), { code: 'browser_disconnected' });
  };
  driver.startBackgroundCommand = async () => assert.fail('preflight did not succeed');
  driver.commandStatus = async () => assert.fail('a refused job has no remote process');
  driver.commandLogs = async () => assert.fail('a refused job has no remote logs');
  const worker = await createWorker({ driver, socketPath, maxActiveTasks: 1 });
  try {
    const root = '/cloud/offline';
    const taskId = 'reused-name';
    const refused = await request(socketPath, {
      op: 'run', taskId, root, command: 'true', background: true,
    });
    assert.equal(refused.error?.details?.submitted, false);

    const next = await request(socketPath, {
      op: 'run', taskId, root: '/cloud/available', command: 'true',
    });
    assert.equal(next.ok, true, JSON.stringify(next));
    const operationId = refused.error.operationId;
    for (const op of ['job.status', 'job.cancel']) {
      const reply = await request(socketPath, { op, root, operationId });
      assert.equal(reply.data?.status, 'not_started', JSON.stringify(reply));
    }
    const logs = await request(socketPath, { op: 'job.logs', root, operationId });
    assert.equal(logs.error?.code, 'job_not_found');
    const closed = await request(socketPath, { op: 'task.close', taskId, root, cancel: true });
    assert.equal(closed.data?.status, 'not_found', JSON.stringify(closed));
    assert.deepEqual(driver.closed, []);
    assert.equal(driver.targets.get(taskId)?.root, '/cloud/available');
    const removed = await request(socketPath, { op: 'job.status', root, operationId });
    assert.equal(removed.error?.code, 'job_not_found');
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('capacity refusal names the limit and lists pending work per task', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-worker-test-'));
  const socketPath = join(directory, 'worker.sock');
  const driver = {
    ...targetDriver({
      async executeCommand(task) {
        const error = new Error('terminal receipt did not arrive');
        error.code = 'submission_unknown';
        error.operationId = task.operationId;
        throw error;
      },
    }),
    async startBackgroundCommand(task) {
      return {
        operationId: task.operationId,
        status: 'running',
        submitted: true,
        exitCode: null,
        targetId: 'target-running',
        tty: null,
        pid: null,
        cwd: task.root,
      };
    },
    async commandStatus() { throw new Error('a running job must not be polled here'); },
  };
  const worker = await createWorker({ driver, socketPath, maxActiveTasks: 2 });
  try {
    const busy = await request(socketPath, {
      op: 'run',
      root: '/cloud/a',
      command: 'sleep 30',
      timeoutMs: 60_000,
      background: true,
    });
    assert.equal(busy.ok, true, JSON.stringify(busy));

    const unknown = await request(socketPath, {
      op: 'run', taskId: 'beta', root: '/cloud/b', command: 'unknown', timeoutMs: 1_000,
    });
    assert.equal(unknown.ok, false);
    assert.equal(unknown.error.code, 'submission_unknown');

    const refused = await request(socketPath, {
      op: 'run', root: '/cloud/c', command: 'true', timeoutMs: 1_000,
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.error.code, 'task_capacity');
    assert.equal(refused.error.retryable, false);
    assert.match(refused.error.message, /\b2\b/);

    const listed = refused.error.details.tasks;
    assert.equal(listed.length, 2);
    for (const entry of listed) {
      assert.deepEqual(
        Object.keys(entry).sort(),
        ['derived', 'lastActivityAt', 'pendingJobs', 'root', 'targetId', 'taskId'],
      );
      assert.ok(Number.isFinite(Date.parse(entry.lastActivityAt)));
    }
    const derivedEntry = listed.find(entry => entry.taskId === busy.data.taskId);
    assert.equal(derivedEntry.derived, true);
    assert.equal(derivedEntry.root, '/cloud/a');
    assert.equal(derivedEntry.targetId, 'target-1');
    assert.equal(derivedEntry.pendingJobs, true);

    const blockedEntry = listed.find(entry => entry.taskId === 'beta');
    assert.equal(blockedEntry.derived, false);
    assert.equal(blockedEntry.root, '/cloud/b');
    assert.equal(blockedEntry.pendingJobs, true);
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('the configured limit accepts four tasks and refuses the fifth', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-worker-test-'));
  const socketPath = join(directory, 'worker.sock');
  const driver = targetDriver();
  const worker = await createWorker({ driver, socketPath, maxActiveTasks: 4 });
  try {
    const accepted = [];
    for (const root of ['/cloud/a', '/cloud/b', '/cloud/c', '/cloud/d']) {
      const reply = await request(socketPath, {
        op: 'run', root, command: 'true', timeoutMs: 1_000,
      });
      assert.equal(reply.ok, true, `${root}: ${JSON.stringify(reply)}`);
      accepted.push(reply.data.taskId);
    }
    const refused = await request(socketPath, {
      op: 'run', root: '/cloud/e', command: 'true', timeoutMs: 1_000,
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.error.code, 'task_capacity');
    assert.match(refused.error.message, /\b4\b/);
    const listed = refused.error.details.tasks;
    assert.deepEqual(listed.map(entry => entry.taskId), accepted);
    assert.deepEqual(listed.map(entry => entry.derived), [true, true, true, true]);
    assert.deepEqual(listed.map(entry => entry.pendingJobs), [false, false, false, false]);
    assert.deepEqual(driver.closed, []);
    assert.equal(driver.targets.size, 4);

    const status = await request(socketPath, { op: 'status' });
    assert.equal(status.ok, true, JSON.stringify(status));
    assert.equal(status.data.maxActiveTasks, 4);
    assert.equal(status.data.tasks.length, 4);
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('lowering the limit over live tasks refuses new ones and kills nothing', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-worker-test-'));
  const socketPath = join(directory, 'worker.sock');
  const journalPath = join(directory, 'tasks.json');
  const firstDriver = targetDriver();
  const firstWorker = await createWorker({
    driver: firstDriver,
    socketPath,
    maxActiveTasks: 4,
  });
  const live = [];
  try {
    for (const root of ['/cloud/a', '/cloud/b', '/cloud/c']) {
      const reply = await request(socketPath, {
        op: 'run', root, command: 'true', timeoutMs: 1_000,
      });
      assert.equal(reply.ok, true, `${root}: ${JSON.stringify(reply)}`);
      live.push(reply.data.taskId);
    }
  } finally {
    await firstWorker.close();
  }

  const secondDriver = { ...targetDriver(), status: async () => ({ endpoints: [], tasks: [] }) };
  const secondWorker = await createWorker({
    driver: secondDriver,
    socketPath,
    journalPath,
    maxActiveTasks: 2,
  });
  try {
    const status = await request(socketPath, { op: 'status' });
    assert.equal(status.ok, true, JSON.stringify(status));
    assert.deepEqual(status.data.tasks.map(task => task.taskId).sort(), [...live].sort());
    assert.equal(status.data.maxActiveTasks, 2);

    const refused = await request(socketPath, {
      op: 'run', root: '/cloud/d', command: 'true', timeoutMs: 1_000,
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.error.code, 'task_capacity');
    assert.match(refused.error.message, /\b2\b/);
    assert.equal(refused.error.details.tasks.length, 3);
    assert.deepEqual(refused.error.details.tasks.map(entry => entry.derived), [true, true, true]);

    const stillLive = await request(socketPath, {
      op: 'run', root: '/cloud/a', command: 'true', timeoutMs: 1_000,
    });
    assert.equal(stillLive.ok, true, JSON.stringify(stillLive));
    assert.equal(stillLive.data.taskId, live[0]);

    const after = await request(socketPath, { op: 'status' });
    assert.equal(after.data.tasks.length, 3);
    assert.deepEqual(secondDriver.closed, []);
  } finally {
    await secondWorker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('raising the limit keeps stored tasks and accepts another', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-worker-test-'));
  const socketPath = join(directory, 'worker.sock');
  const journalPath = join(directory, 'tasks.json');
  const firstWorker = await createWorker({
    driver: targetDriver(),
    socketPath,
    maxActiveTasks: 2,
  });
  const live = [];
  try {
    for (const root of ['/cloud/a', '/cloud/b']) {
      const reply = await request(socketPath, {
        op: 'run', root, command: 'true', timeoutMs: 1_000,
      });
      assert.equal(reply.ok, true, `${root}: ${JSON.stringify(reply)}`);
      live.push(reply.data.taskId);
    }
    const refused = await request(socketPath, {
      op: 'run', root: '/cloud/c', command: 'true', timeoutMs: 1_000,
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.error.code, 'task_capacity');
  } finally {
    await firstWorker.close();
  }

  const secondWorker = await createWorker({
    driver: { ...targetDriver(), status: async () => ({ endpoints: [], tasks: [] }) },
    socketPath,
    journalPath,
    maxActiveTasks: 4,
  });
  try {
    const added = await request(socketPath, {
      op: 'run', root: '/cloud/c', command: 'true', timeoutMs: 1_000,
    });
    assert.equal(added.ok, true, JSON.stringify(added));
    const status = await request(socketPath, { op: 'status' });
    assert.equal(status.ok, true, JSON.stringify(status));
    assert.equal(status.data.maxActiveTasks, 4);
    assert.deepEqual(
      status.data.tasks.map(task => task.taskId).sort(),
      [...live, added.data.taskId].sort(),
    );
  } finally {
    await secondWorker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('a handler that never settles is abandoned at its deadline, not silently queued',
  { timeout: 10_000 }, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cide-worker-deadline-'));
    const socketPath = join(directory, 'worker.sock');
    const driver = {
      async ensureTask(task) { return task; },
      run() { return new Promise(() => {}); },
      async close() {},
    };
    const worker = await createWorker({ driver, socketPath });
    try {
      const started = performance.now();
      const reply = await request(socketPath, {
        op: 'run', taskId: 'alpha', root: '/cloud/a', command: 'true', deadlineMs: 150,
      });
      assert.equal(reply.ok, false);
      assert.equal(reply.error.code, 'state_unknown');
      assert.equal(reply.error.retryable, true);
      assert.match(reply.error.message, /deadline/);
      assert.ok(performance.now() - started < 3_000, 'the deadline must actually bound the wait');

      // The next request must not queue behind the abandoned one.
      const second = await request(socketPath, { op: 'ping' });
      assert.equal(second.ok, true);
    } finally {
      await worker.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

// One hung operation used to stay the queue link even after its waiter was released, so every
// later operation on that task waited behind it and died at its own deadline: one hang cost one
// timeout per call, with no code naming the cause.
test('a hung operation does not make the next one on the task wait out its deadline',
  { timeout: 15_000 }, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cide-worker-busy-'));
    const socketPath = join(directory, 'worker.sock');
    let enteredRun;
    const runEntered = new Promise(resolve => { enteredRun = resolve; });
    let release;
    const hung = new Promise(resolve => { release = resolve; });
    const driver = {
      async ensureTask(task) { return task; },
      async run(task) {
        enteredRun();
        await hung;
        return { exitCode: 0, output: '', tty: '/dev/pts/1', pid: 1, cwd: task.root };
      },
      async close() {},
    };
    const worker = await createWorker({ driver, socketPath });
    try {
      const first = request(socketPath, {
        op: 'run',
        taskId: 'alpha',
        root: '/cloud/a',
        command: 'sleep 300',
        timeoutMs: 5_000,
        deadlineMs: 10_000,
      });
      await runEntered;
      const started = performance.now();
      const second = await request(socketPath, {
        op: 'run',
        taskId: 'alpha',
        root: '/cloud/a',
        command: 'true',
        timeoutMs: 5_000,
        deadlineMs: 1_500,
      });
      const waited = performance.now() - started;
      assert.equal(second.ok, false);
      assert.equal(second.error.code, 'task_busy');
      assert.equal(second.error.retryable, true);
      assert.match(second.error.message, /previous operation/);
      assert.ok(waited < 1_500, `the queued operation waited ${Math.round(waited)}ms`);

      release();
      const firstReply = await first;
      assert.equal(firstReply.ok, true);
    } finally {
      release();
      await worker.close();
      // The log line for the last reply is written after the socket write: retry rather than
      // race a file that appears while the directory is being removed.
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    }
  });

// The refusal is reported 250ms before the deadline so the answer can name the queue. A
// predecessor that settles inside that margin used to leave the caller with `task_busy` and then
// start the operation anyway: for `run` or a file write, that is the same side effect twice.
test('an operation the caller was told was busy never starts', { timeout: 15_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-worker-margin-'));
  const socketPath = join(directory, 'worker.sock');
  const started = [];
  let enteredRun;
  const runEntered = new Promise(resolve => { enteredRun = resolve; });
  let release;
  const hung = new Promise(resolve => { release = resolve; });
  const driver = {
    async ensureTask(task) { return task; },
    async run(task) {
      started.push(task.command);
      if (task.command === 'sleep 300') {
        enteredRun();
        await hung;
      }
      return { exitCode: 0, output: '', tty: '/dev/pts/1', pid: 1, cwd: task.root };
    },
    async close() {},
  };
  const worker = await createWorker({ driver, socketPath });
  try {
    const first = request(socketPath, {
      op: 'run',
      taskId: 'alpha',
      root: '/cloud/a',
      command: 'sleep 300',
      timeoutMs: 5_000,
      deadlineMs: 20_000,
    });
    await runEntered;
    // Its own deadline is 2s, so the refusal arrives 250ms early. Releasing the predecessor
    // immediately afterwards settles it inside the margin, before the deadline it names.
    const second = await request(socketPath, {
      op: 'run',
      taskId: 'alpha',
      root: '/cloud/a',
      command: 'touch marker',
      timeoutMs: 5_000,
      deadlineMs: 2_000,
    });
    assert.equal(second.ok, false);
    assert.equal(second.error.code, 'task_busy');
    release();
    assert.equal((await first).ok, true);
    // The link runs as soon as the predecessor settles; give it that turn and then check that the
    // operation the caller was refused never reached the driver.
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.deepEqual(started, ['sleep 300']);
  } finally {
    release();
    await worker.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
});

// The start-refusal branch itself: an operation whose budget is already spent when its turn comes
// is refused rather than executed, and this is checked with the clock, not only with the timer.
test('an operation whose deadline is already spent is refused instead of started',
  { timeout: 15_000 }, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cide-worker-spent-'));
    const socketPath = join(directory, 'worker.sock');
    let runs = 0;
    const driver = {
      async ensureTask(task) { return task; },
      async run(task) {
        runs += 1;
        return { exitCode: 0, output: '', tty: '/dev/pts/1', pid: 1, cwd: task.root };
      },
      async close() {},
    };
    const worker = await createWorker({ driver, socketPath });
    try {
      const reply = await request(socketPath, {
        op: 'run',
        taskId: 'alpha',
        root: '/cloud/a',
        command: 'touch marker',
        timeoutMs: 5_000,
        // No budget at all: `deadlineAt` is this request's arrival time, so it is spent by the
        // time the queue link is reached even on an idle task, before any timer can fire.
        deadlineMs: 0,
      });
      assert.equal(reply.ok, false);
      assert.equal(reply.error.code, 'task_busy');
      assert.equal(runs, 0);
    } finally {
      await worker.close();
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    }
  });

// `deadlineMs: null` is the caller opting out of the queue refusal: the operation runs whenever
// its turn comes, and the interior deadline is what still bounds it.
test('an operation with no queue deadline runs when its turn comes',
  { timeout: 15_000 }, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cide-worker-nodeadline-'));
    const socketPath = join(directory, 'worker.sock');
    let runs = 0;
    const driver = {
      async ensureTask(task) { return task; },
      async run(task) {
        runs += 1;
        return { exitCode: 0, output: '', tty: '/dev/pts/1', pid: 1, cwd: task.root };
      },
      async close() {},
    };
    const worker = await createWorker({ driver, socketPath });
    try {
      const reply = await request(socketPath, {
        op: 'run',
        taskId: 'alpha',
        root: '/cloud/a',
        command: 'true',
        timeoutMs: 5_000,
        deadlineMs: null,
      });
      assert.equal(reply.ok, true);
      assert.equal(reply.data.status, 'succeeded');
      assert.equal(runs, 1);
    } finally {
      await worker.close();
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    }
  });

async function logEntries(path, expected) {
  const deadline = performance.now() + 3_000;
  let lines = [];
  do {
    try {
      lines = (await readFile(path, 'utf8')).split('\n').filter(Boolean);
      if (lines.length >= expected) return lines;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 20));
  } while (performance.now() < deadline);
  throw new Error(`${path} holds ${lines.length} lines, expected ${expected}`);
}

test('the worker logs one line per handled request plus one on boot',
  { timeout: 10_000 }, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cide-worker-log-'));
    const socketPath = join(directory, 'worker.sock');
    const driver = {
      async ensureTask(task) { return task; },
      async close() {},
    };
    const worker = await createWorker({ driver, socketPath });
    try {
      await request(socketPath, { op: 'ping' });
      await request(socketPath, { op: 'ping' });
      await request(socketPath, { op: 'not.an.operation' });
      // A body, a user path and a token: none of them belongs in a file an agent reads and
      // pastes into a report.
      await request(socketPath, {
        op: 'run',
        taskId: 'alpha',
        root: '/cloud/secret-project',
        command: 'echo $CIDE_TEST_TOKEN',
        timeoutMs: 5_000,
      });
      const logPath = join(directory, 'worker.log');
      const lines = await logEntries(logPath, 5);
      const entries = lines.map(line => JSON.parse(line));
      assert.equal(entries.length, 5);
      assert.equal(entries[0].event, 'worker_started');
      assert.equal(entries[0].pid, process.pid);
      assert.deepEqual(entries.slice(1).map(entry => entry.op), [
        'ping', 'ping', 'not.an.operation', 'run',
      ]);
      assert.deepEqual(entries.slice(1).map(entry => entry.ok), [true, true, false, false]);
      assert.equal(entries[3].code, 'unknown_operation');
      assert.match(entries[1].ts, /^\d{4}-\d{2}-\d{2}T/);
      assert.ok(Number.isInteger(entries[1].durationMs) && entries[1].durationMs >= 0);
      const text = lines.join('\n');
      for (const secret of ['/cloud/secret-project', 'CIDE_TEST_TOKEN', 'echo']) {
        assert.ok(!text.includes(secret), `the log contains ${secret}`);
      }
    } finally {
      await worker.close();
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    }
  });

test('status includes --extensions-dir diagnostic hint when a task has bridgeInstanceId: null while run stays untouched',
  { timeout: 10_000 }, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cide-worker-bridge-diag-'));
    const socketPath = join(directory, 'worker.sock');
    let bridgeId = null;
    const driver = {
      async ensureTask(task) { return task; },
      async run() {
        return {
          status: 'succeeded',
          exitCode: 0,
          output: 'ok\n',
          tty: 1,
          pid: 100,
          cwd: '/cloud/alpha',
        };
      },
      async status(taskHints) {
        return {
          endpoints: [],
          tasks: taskHints.map(task => ({
            taskId: task.taskId,
            root: task.root,
            status: 'ready',
            bridgeInstanceId: bridgeId,
          })),
        };
      },
      async close() {},
    };
    const worker = await createWorker({ driver, socketPath });
    try {
      const runReply = await request(socketPath, {
        op: 'run',
        taskId: 'alpha',
        root: '/cloud/alpha',
        command: 'echo ok',
        timeoutMs: 5_000,
      });
      assert.equal(runReply.ok, true);
      assert.equal(runReply.data.diagnostics, undefined);

      const inactiveStatus = await request(socketPath, { op: 'status' });
      assert.equal(inactiveStatus.ok, true);
      assert.equal(inactiveStatus.data.diagnostics?.length, 1);
      assert.equal(inactiveStatus.data.diagnostics[0].kind, 'transfer_bridge_inactive');
      assert.match(inactiveStatus.data.diagnostics[0].message, /--extensions-dir/);
      assert.match(inactiveStatus.data.diagnostics[0].message, /--user-data-dir/);
      assert.deepEqual(inactiveStatus.data.diagnostics[0].taskIds, ['alpha']);

      bridgeId = 'bridge-instance-alpha';
      const activeStatus = await request(socketPath, { op: 'status' });
      assert.equal(activeStatus.ok, true);
      assert.equal(activeStatus.data.diagnostics, undefined);
    } finally {
      await worker.close();
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    }
  });
