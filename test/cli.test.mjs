import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { requestWorker } from '../src/client.mjs';

const cli = fileURLToPath(new URL('../bin/cide.mjs', import.meta.url));
const defaultConfigPath = '/nonexistent-cide-home/.config/cide/config.json';

function run(arguments_, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...arguments_], {
      env: { ...process.env, HOME: '/nonexistent-cide-home', ...env },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', code => resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() }));
  });
}

test('CLI reports worker status as one JSON envelope', { timeout: 10_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-cli-test-'));
  try {
    const result = await run(['worker', 'status', '--state-dir', directory]);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {
      ok: true,
      data: { status: 'not_running' },
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

// `status` is the read-only probe, so it must not pay the 15s worker spawn to answer: a cold
// machine is a fact to report, and the ceiling it promises would otherwise be a lie.
test('CLI status reports a cold worker without starting one', { timeout: 10_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-cli-test-'));
  const stateDir = join(directory, 'state');
  await mkdir(stateDir, { recursive: true });
  try {
    const started = Date.now();
    const result = await run(['status', '--state-dir', stateDir]);
    const elapsed = Date.now() - started;
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {
      ok: true,
      data: { worker: { status: 'not_running' } },
    });
    // Nothing was spawned for it, so no pid file was written.
    await assert.rejects(readFile(join(stateDir, 'worker.pid'), 'utf8'), { code: 'ENOENT' });
    assert.ok(elapsed < 3_000, `status took ${elapsed}ms`);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('CLI status reports the daemon it found and the tasks it knows', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-cli-test-'));
  const stateDir = join(directory, 'state');
  const socketPath = join(stateDir, 'worker.sock');
  await mkdir(stateDir, { recursive: true });
  const sockets = new Set();
  const server = createServer(socket => {
    sockets.add(socket);
    let data = '';
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      data += chunk;
      const newline = data.indexOf('\n');
      if (newline === -1) return;
      const { op } = JSON.parse(data.slice(0, newline));
      const reply = op === 'ping'
        ? { ok: true, data: { status: 'ok', pid: 4242, configPath: defaultConfigPath } }
        : { ok: true, data: { endpoints: [], tasks: [{ taskId: 'alpha', status: 'ready' }] } };
      socket.end(`${JSON.stringify(reply)}\n`);
    });
  });
  server.listen(socketPath);
  await once(server, 'listening');
  try {
    const result = await run(['status', '--state-dir', stateDir]);
    assert.equal(result.code, 0, result.stderr);
    const reply = JSON.parse(result.stdout);
    assert.deepEqual(reply.data.worker, { status: 'running', pid: 4242 });
    assert.deepEqual(reply.data.tasks, [{ taskId: 'alpha', status: 'ready' }]);
  } finally {
    for (const socket of sockets) socket.destroy();
    server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('CLI reports an unknown outcome when a write lands before its wall-clock ceiling', {
  timeout: 20_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-cli-test-'));
  const stateDir = join(directory, 'state');
  const socketPath = join(stateDir, 'worker.sock');
  const writtenFile = join(directory, 'record.txt');
  await mkdir(stateDir, { recursive: true });
  const sockets = new Set();
  const server = createServer(socket => {
    sockets.add(socket);
    let data = '';
    socket.setEncoding('utf8');
    socket.on('data', async chunk => {
      data += chunk;
      const newline = data.indexOf('\n');
      if (newline === -1) return;
      const request = JSON.parse(data.slice(0, newline));
      if (request.op === 'file.create') {
        await writeFile(writtenFile, request.content);
        return;
      }
      assert.equal(request.op, 'ping');
      socket.end(`${JSON.stringify({ ok: true, data: { status: 'ok', pid: process.pid, configPath: defaultConfigPath } })}\n`);
    });
  });
  server.listen(socketPath);
  await once(server, 'listening');
  await writeFile(join(stateDir, 'worker.pid'), `${process.pid}\n`);
  try {
    const started = Date.now();
    const result = await run([
      'file', 'create',
      '--task', 'alpha',
      '--root', '/cloud/project',
      '--path', 'record.txt', '--content', 'already applied',
      '--state-dir', stateDir,
    ], { CIDE_WALL_CLOCK_MS: '3000' });
    const elapsed = Date.now() - started;
    assert.equal(result.code, 5, result.stderr);
    const reply = JSON.parse(result.stdout);
    assert.equal(reply.ok, false);
    assert.equal(reply.error.code, 'wall_clock_exceeded');
    assert.equal(await readFile(writtenFile, 'utf8'), 'already applied');
    assert.equal(reply.error.retryable, false);
    assert.equal(reply.error.outcome, 'unknown');
    assert.match(reply.error.message, /cide status/);
    assert.match(reply.error.message, /check the original operation/i);
    assert.doesNotMatch(reply.error.message, /worker restart/);
    assert.ok(elapsed < 5_000, `the CLI took ${elapsed}ms to answer`);
  } finally {
    for (const socket of sockets) socket.destroy();
    server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('CLI distinguishes queue refusal, missing results, and a confirmed remote timeout', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-cli-test-'));
  const stateDir = join(directory, 'state');
  const socketPath = join(stateDir, 'worker.sock');
  await mkdir(stateDir, { recursive: true });
  const { server } = fixtureServer(socketPath, request => {
    if (request.op === 'ping') {
      return { ok: true, data: { status: 'ok', pid: process.pid, configPath: defaultConfigPath } };
    }
    if (request.command === 'timed_out') {
      return { ok: true, data: { operationId: 'finished', status: 'timed_out', exitCode: 124 } };
    }
    return { ok: false, error: { code: request.command, message: 'fixture reply', retryable: true } };
  });
  server.listen(socketPath);
  await once(server, 'listening');
  try {
    const runOperation = command => run([
      'run', '--task', 'alpha', '--root', '/cloud/project', '--command', command,
      '--state-dir', stateDir,
    ]);
    const refused = await runOperation('task_busy');
    assert.equal(refused.code, 4, refused.stderr);
    const refusal = JSON.parse(refused.stdout);
    assert.equal(refusal.ok, false);
    assert.equal(refusal.error.code, 'task_busy');
    assert.equal(refusal.error.retryable, true);
    assert.equal(refusal.error.outcome, 'not_submitted');

    for (const [code, exit] of [
      ['state_unknown', 5], ['worker_timeout', 5], ['worker_disconnected', 5],
      ['invalid_worker_reply', 5], ['worker_unresponsive', 3],
    ]) {
      const lost = await runOperation(code);
      assert.equal(lost.code, exit, lost.stderr);
      const reply = JSON.parse(lost.stdout);
      assert.equal(reply.ok, false);
      assert.equal(reply.error.code, code);
      assert.equal(reply.error.outcome, 'unknown', code);
      assert.equal(reply.error.retryable, false, code);
      assert.match(reply.error.message, /check the original operation/i);
    }

    const timedOut = await runOperation('timed_out');
    assert.equal(timedOut.code, 124, timedOut.stderr);
    assert.deepEqual(JSON.parse(timedOut.stdout), {
      ok: true,
      data: { operationId: 'finished', status: 'timed_out', exitCode: 124 },
    });
  } finally {
    server.close();
    await once(server, 'close');
    await rm(directory, { recursive: true, force: true });
  }
});

test('CLI doctor reports local paths without starting the worker', { timeout: 10_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-cli-test-'));
  const stateDir = join(directory, 'state');
  const configPath = join(directory, 'config.json');
  try {
    const result = await run([
      'doctor',
      '--state-dir', stateDir,
      '--config', configPath,
    ]);
    assert.equal(result.code, 0, result.stderr);
    const reply = JSON.parse(result.stdout);
    assert.equal(reply.ok, true);
    assert.equal(reply.data.worker.status, 'not_running');
    assert.equal(reply.data.paths.stateDir, stateDir);
    assert.equal(reply.data.paths.configPath, configPath);
    assert.equal(reply.data.paths.socketPath, join(stateDir, 'worker.sock'));
    assert.equal(reply.data.state, null);
    assert.equal(reply.data.logTail, null);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('CLI doctor reports installPath and the default agent settings', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-cli-test-'));
  const stateDir = join(directory, 'state');
  const configPath = join(directory, 'config.json');
  try {
    await writeFile(configPath, JSON.stringify({
      version: 1,
      entryUrl: 'https://ide.example.com/'
        + '6722/cluster/workload?folder=%2Fhome%2Fexample%2Fproject',
      profiles: [{ id: 'primary', path: join(directory, 'cloud-ide-bridge-primary') }],
    }));
    const result = await run(['doctor', '--state-dir', stateDir, '--config', configPath]);
    assert.equal(result.code, 0, result.stderr);
    const reply = JSON.parse(result.stdout);
    assert.equal(reply.data.worker.status, 'not_running');
    assert.equal(reply.data.installPath, resolve(dirname(cli), '..'));
    assert.equal(reply.data.defaultRoot, '/workspace');
    assert.equal(reply.data.maxActiveTasks, 2);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('CLI doctor reports configured defaultRoot and maxActiveTasks', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-cli-test-'));
  const configPath = join(directory, 'config.json');
  try {
    await writeFile(configPath, JSON.stringify({
      version: 1,
      entryUrl: 'https://ide.example.com/'
        + '6722/cluster/workload?folder=%2Fhome%2Fexample%2Fproject',
      defaultRoot: '/workspace/lane-a',
      maxActiveTasks: 4,
      profiles: [{ id: 'primary', path: join(directory, 'cloud-ide-bridge-primary') }],
    }));
    const result = await run([
      'doctor',
      '--state-dir', join(directory, 'state'),
      '--config', configPath,
    ]);
    assert.equal(result.code, 0, result.stderr);
    const reply = JSON.parse(result.stdout);
    assert.equal(reply.data.defaultRoot, '/workspace/lane-a');
    assert.equal(reply.data.maxActiveTasks, 4);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('CLI rejects an out-of-range maxActiveTasks when the config is read', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-cli-test-'));
  const stateDir = join(directory, 'state');
  const configPath = join(directory, 'config.json');
  try {
    await writeFile(configPath, JSON.stringify({
      version: 1,
      entryUrl: 'https://ide.example.com/'
        + '6722/cluster/workload?folder=%2Fhome%2Fexample%2Fproject',
      maxActiveTasks: 5,
      profiles: [{ id: 'primary', path: join(directory, 'cloud-ide-bridge-primary') }],
    }));
    const result = await run([
      'run',
      '--task', 'alpha',
      '--root', '/cloud/project',
      '--command', 'pytest -q',
      '--config', configPath,
      '--state-dir', stateDir,
    ]);
    assert.equal(result.code, 3, result.stderr);
    const reply = JSON.parse(result.stdout);
    assert.equal(reply.ok, false);
    assert.equal(reply.error.code, 'invalid_config');
    assert.match(reply.error.message, /maxActiveTasks must be an integer between 2 and 4/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('CLI doctor reports a running worker and partial endpoint failure', {
  timeout: 20_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-cli-test-'));
  const stateDir = join(directory, 'state');
  const configPath = join(directory, 'config.json');
  try {
    await mkdir(stateDir, { recursive: true });
    await writeFile(join(stateDir, 'worker.log'), 'token=DO_NOT_EXPOSE\n');
    await writeFile(configPath, JSON.stringify({
      version: 1,
      entryUrl: 'https://ide.example.com/'
        + '6722/cluster/workload?folder=%2Fhome%2Fexample%2Fproject',
      profiles: [{
        id: 'missing',
        path: join(directory, 'cloud-ide-bridge-missing'),
      }],
    }));
    const started = await run([
      'worker', 'start',
      '--config', configPath,
      '--state-dir', stateDir,
    ]);
    assert.equal(started.code, 0, started.stderr);

    const result = await run([
      'doctor',
      '--config', configPath,
      '--state-dir', stateDir,
      '--logs',
    ]);
    assert.equal(result.code, 0, result.stderr);
    const reply = JSON.parse(result.stdout);
    assert.equal(reply.data.worker.status, 'running');
    assert.equal(reply.data.worker.pidFileMatches, true);
    assert.equal(reply.data.state.endpoints[0].status, 'browser_disconnected');
    assert.match(reply.data.logTail, /token=<redacted>/);
    assert.doesNotMatch(reply.data.logTail, /DO_NOT_EXPOSE/);
  } finally {
    await run(['worker', 'stop', '--state-dir', stateDir]);
    await rm(directory, { recursive: true, force: true });
  }
});

test('CLI refuses to reuse a worker started with another config', {
  timeout: 20_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-config-binding-'));
  const stateArgs = ['--state-dir', join(directory, 'state')];
  const configs = ['one', 'two'].map(name => join(directory, name + '.json'));
  try {
    for (const [index, config] of configs.entries()) {
      const setup = await run(['setup', '--config', config,
        '--profile', join(directory, `cloud-ide-bridge-${index}`),
        '--entry-url', 'https://ide.example.com']);
      assert.equal(setup.code, 0, setup.stdout);
    }
    const started = await run(['worker', 'start', '--config', configs[0], ...stateArgs]);
    assert.equal(started.code, 0, started.stdout);
    const legacy = await requestWorker(join(stateArgs[1], 'worker.sock'), {
      op: 'file.list', root: '/workspace', path: '.',
    });
    assert.equal(legacy.error?.code, 'worker_config_mismatch');

    for (const verb of [
      ['file', 'list', '--root', '/workspace', '--path', '.'], ['status'], ['worker', 'restart'],
    ]) {
      const reply = await run([...verb, '--config', configs[1], ...stateArgs]);
      assert.equal(reply.code, 3, reply.stdout);
      assert.equal(JSON.parse(reply.stdout).error.code, 'worker_config_mismatch');
    }
    const doctor = await run(['doctor', '--config', configs[1], ...stateArgs]);
    assert.equal(doctor.code, 0, doctor.stdout);
    assert.equal(JSON.parse(doctor.stdout).data.worker.status, 'config_mismatch');
    assert.equal(JSON.parse(doctor.stdout).data.state.error.code, 'worker_config_mismatch');

    const status = await run(['status', '--config', configs[0], ...stateArgs]);
    assert.equal(status.code, 0, status.stdout);
    const data = JSON.parse(status.stdout).data;
    assert.equal(data.worker.status, 'running');
    assert.equal(data.worker.pid, JSON.parse(started.stdout).data.pid);
    assert.equal(data.endpoints[0].profileId, '0');
    assert.deepEqual(data.tasks, []);
  } finally {
    await run(['worker', 'stop', ...stateArgs]);
    await rm(directory, { recursive: true, force: true });
  }
});

test('CLI setup writes a validated dedicated-profile config', { timeout: 10_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-cli-test-'));
  const configPath = join(directory, 'config.json');
  try {
    const result = await run([
      'setup',
      '--config', configPath,
      '--state-dir', join(directory, 'state'),
      '--entry-url', 'https://ide.example.com/'
        + '6722/cluster/workload?folder=%2Fhome%2Fexample%2Fproject',
      '--profile', join(directory, 'cloud-ide-bridge-primary'),
    ]);
    assert.equal(result.code, 0, result.stderr);
    const reply = JSON.parse(result.stdout);
    assert.equal(reply.ok, true);
    const config = JSON.parse(await readFile(configPath, 'utf8'));
    assert.equal(config.profiles[0].id, 'primary');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('CLI sends structured file edits with local content-file input', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-cli-test-'));
  const stateDir = join(directory, 'state');
  const socketPath = join(stateDir, 'worker.sock');
  const contentPath = join(directory, 'replacement.py');
  await mkdir(stateDir, { recursive: true });
  await writeFile(contentPath, "print('updated')\n");
  const requests = [];
  const server = createServer(socket => {
    let data = '';
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      data += chunk;
      const newline = data.indexOf('\n');
      if (newline === -1) return;
      const request = JSON.parse(data.slice(0, newline));
      requests.push(request);
      const reply = request.op === 'ping'
        ? { ok: true, data: { status: 'ok', pid: process.pid, configPath: defaultConfigPath } }
        : {
          ok: true,
          data: {
            operationId: 'fixture-operation',
            taskId: request.taskId,
            root: request.root,
            status: 'succeeded',
            path: request.path,
            hash: 'a'.repeat(64),
            verified: true,
          },
        };
      socket.end(`${JSON.stringify(reply)}\n`);
    });
  });
  server.listen(socketPath);
  await once(server, 'listening');
  try {
    const result = await run([
      'file', 'update',
      '--task', 'alpha',
      '--root', '/cloud/project',
      '--path', 'src/app.py',
      '--expected-hash', 'b'.repeat(64),
      '--content-file', contentPath,
      '--state-dir', stateDir,
    ]);
    assert.equal(result.code, 0, result.stderr);
    const sent = requests.find(request => request.op === 'file.update');
    assert.deepEqual(sent, {
      configPath: defaultConfigPath,
      op: 'file.update',
      taskId: 'alpha',
      root: '/cloud/project',
      path: 'src/app.py',
      expectedHash: 'b'.repeat(64),
      content: "print('updated')\n",
    });
  } finally {
    server.close();
    await once(server, 'close');
    await rm(directory, { recursive: true, force: true });
  }
});

test('CLI resolves local transfer paths and preserves repeated remote files', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-cli-test-'));
  const stateDir = join(directory, 'state');
  const socketPath = join(stateDir, 'worker.sock');
  await mkdir(stateDir, { recursive: true });
  const requests = [];
  const server = createServer(socket => {
    let data = '';
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      data += chunk;
      const newline = data.indexOf('\n');
      if (newline === -1) return;
      const request = JSON.parse(data.slice(0, newline));
      requests.push(request);
      const reply = request.op === 'ping'
        ? { ok: true, data: { status: 'ok', pid: process.pid, configPath: defaultConfigPath } }
        : {
          ok: true,
          data: {
            operationId: `operation-${request.op}`,
            taskId: request.taskId,
            root: request.root,
            status: 'succeeded',
            direction: request.op.slice('transfer.'.length),
            files: [],
          },
        };
      socket.end(`${JSON.stringify(reply)}\n`);
    });
  });
  server.listen(socketPath);
  await once(server, 'listening');
  try {
    const uploaded = await run([
      'transfer', 'upload',
      '--task', 'alpha',
      '--root', '/cloud/project',
      '--source', '/local/one.bin',
      '--source', './two.py',
      '--path', 'incoming',
      '--timeout-ms', '180000',
      '--state-dir', stateDir,
    ]);
    assert.equal(uploaded.code, 0, uploaded.stderr);

    const downloaded = await run([
      'transfer', 'download',
      '--task', 'alpha',
      '--root', '/cloud/project',
      '--file', 'incoming/one.bin',
      '--file', 'incoming/two.py',
      '--destination', './download',
      '--state-dir', stateDir,
    ]);
    assert.equal(downloaded.code, 0, downloaded.stderr);

    const checked = await run([
      'transfer', 'check',
      '--task', 'alpha',
      '--root', '/cloud/project',
      '--operation-id', 'unknown-transfer',
      '--state-dir', stateDir,
    ]);
    assert.equal(checked.code, 0, checked.stderr);

    assert.deepEqual(requests.filter(request => request.op !== 'ping'), [
      {
        op: 'transfer.upload',
        taskId: 'alpha',
        root: '/cloud/project',
        sources: ['/local/one.bin', resolve('./two.py')],
        path: 'incoming',
        timeoutMs: 180000,
      },
      {
        op: 'transfer.download',
        taskId: 'alpha',
        root: '/cloud/project',
        files: ['incoming/one.bin', 'incoming/two.py'],
        destination: resolve('./download'),
        timeoutMs: 120000,
      },
      {
        op: 'transfer.check',
        taskId: 'alpha',
        root: '/cloud/project',
        operationId: 'unknown-transfer',
        timeoutMs: 60000,
      },
    ].map(request => ({ ...request, configPath: defaultConfigPath })));
  } finally {
    server.close();
    await once(server, 'close');
    await rm(directory, { recursive: true, force: true });
  }
});

test('CLI preserves unknown-operation identity in transfer recovery errors', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-cli-test-'));
  const stateDir = join(directory, 'state');
  const socketPath = join(stateDir, 'worker.sock');
  await mkdir(stateDir, { recursive: true });
  const unknownState = {
    operationId: 'unknown-transfer',
    direction: 'upload',
    phase: 'commit',
    files: [],
  };
  const server = createServer(socket => {
    let data = '';
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      data += chunk;
      if (!data.includes('\n')) return;
      const request = JSON.parse(data.slice(0, data.indexOf('\n')));
      const reply = request.op === 'ping'
        ? { ok: true, data: { status: 'ok', pid: process.pid, configPath: defaultConfigPath } }
        : {
          ok: false,
          error: {
            code: 'submission_unknown',
            message: 'commit receipt was lost',
            retryable: false,
            operationId: unknownState.operationId,
            details: { unknownState },
          },
        };
      socket.end(`${JSON.stringify(reply)}\n`);
    });
  });
  server.listen(socketPath);
  await once(server, 'listening');
  try {
    const result = await run([
      'transfer', 'upload',
      '--task', 'alpha',
      '--root', '/cloud/project',
      '--source', '/local/file.bin',
      '--path', '.',
      '--state-dir', stateDir,
    ]);
    assert.equal(result.code, 5, result.stderr);
    const reply = JSON.parse(result.stdout);
    assert.equal(reply.error.operationId, 'unknown-transfer');
    assert.deepEqual(reply.error.details, { unknownState });
  } finally {
    server.close();
    await once(server, 'close');
    await rm(directory, { recursive: true, force: true });
  }
});

test('CLI starts a background run and returns its running receipt', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-cli-test-'));
  const stateDir = join(directory, 'state');
  const socketPath = join(stateDir, 'worker.sock');
  await mkdir(stateDir, { recursive: true });
  const requests = [];
  const server = createServer(socket => {
    let data = '';
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      data += chunk;
      if (!data.includes('\n')) return;
      const request = JSON.parse(data.slice(0, data.indexOf('\n')));
      requests.push(request);
      const reply = request.op === 'ping'
        ? { ok: true, data: { status: 'ok', pid: process.pid, configPath: defaultConfigPath } }
        : {
          ok: true,
          data: {
            operationId: 'background-operation',
            taskId: request.taskId,
            root: request.root,
            status: 'running',
            submitted: true,
            exitCode: null,
          },
        };
      socket.end(`${JSON.stringify(reply)}\n`);
    });
  });
  server.listen(socketPath);
  await once(server, 'listening');
  try {
    const result = await run([
      'run',
      '--task', 'alpha',
      '--root', '/cloud/project',
      '--command', 'sleep 30',
      '--background',
      '--timeout-ms', '60000',
      '--state-dir', stateDir,
    ]);
    assert.equal(result.code, 0, result.stderr);
    const reply = JSON.parse(result.stdout);
    assert.equal(reply.data.status, 'running');
    assert.equal(reply.data.exitCode, null);
    assert.deepEqual(requests.find(request => request.op === 'run'), {
      configPath: defaultConfigPath,
      op: 'run',
      taskId: 'alpha',
      root: '/cloud/project',
      command: 'sleep 30',
      timeoutMs: 60000,
      background: true,
    });
  } finally {
    server.close();
    await once(server, 'close');
    await rm(directory, { recursive: true, force: true });
  }
});

test('CLI sends a command file byte-for-byte and names it in the receipt', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-cli-test-'));
  const stateDir = join(directory, 'state');
  const socketPath = join(stateDir, 'worker.sock');
  const commandPath = join(directory, 'command.sh');
  await mkdir(stateDir, { recursive: true });
  const command = 'printf \'%s\\n\' "a b" $HOME `date`\n'
    + "python - <<'EOF'\nprint('quoted')\nEOF\n";
  await writeFile(commandPath, command);
  const requests = [];
  const server = createServer(socket => {
    let data = '';
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      data += chunk;
      if (!data.includes('\n')) return;
      const request = JSON.parse(data.slice(0, data.indexOf('\n')));
      requests.push(request);
      const reply = request.op === 'ping'
        ? { ok: true, data: { status: 'ok', pid: process.pid, configPath: defaultConfigPath } }
        : {
          ok: true,
          data: {
            operationId: 'file-operation',
            taskId: request.taskId,
            root: request.root,
            status: 'succeeded',
            exitCode: 0,
            output: 'quoted\n',
          },
        };
      socket.end(`${JSON.stringify(reply)}\n`);
    });
  });
  server.listen(socketPath);
  await once(server, 'listening');
  try {
    const result = await run([
      'run',
      '--task', 'alpha',
      '--root', '/cloud/project',
      '--command-file', commandPath,
      '--state-dir', stateDir,
    ]);
    assert.equal(result.code, 0, result.stderr);
    const reply = JSON.parse(result.stdout);
    assert.equal(reply.data.commandFile, commandPath);
    const sent = requests.find(request => request.op === 'run');
    assert.equal(sent.command, command);
    assert.equal('commandFile' in sent, false);
  } finally {
    server.close();
    await once(server, 'close');
    await rm(directory, { recursive: true, force: true });
  }
});

test('CLI re-reads the command file on every invocation', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-cli-test-'));
  const stateDir = join(directory, 'state');
  const socketPath = join(stateDir, 'worker.sock');
  const commandPath = join(directory, 'command.sh');
  await mkdir(stateDir, { recursive: true });
  await writeFile(commandPath, 'pytest -q\n');
  const commands = [];
  const server = createServer(socket => {
    let data = '';
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      data += chunk;
      if (!data.includes('\n')) return;
      const request = JSON.parse(data.slice(0, data.indexOf('\n')));
      const reply = request.op === 'ping'
        ? { ok: true, data: { status: 'ok', pid: process.pid, configPath: defaultConfigPath } }
        : { ok: true, data: { taskId: request.taskId, root: request.root } };
      if (request.op === 'run') commands.push(request.command);
      socket.end(`${JSON.stringify(reply)}\n`);
    });
  });
  server.listen(socketPath);
  await once(server, 'listening');
  try {
    const first = await run([
      'run', '--task', 'alpha', '--root', '/cloud/project',
      '--command-file', commandPath, '--state-dir', stateDir,
    ]);
    assert.equal(first.code, 0, first.stderr);
    await writeFile(commandPath, 'pytest -q -k "a and b"\n');
    const second = await run([
      'run', '--task', 'alpha', '--root', '/cloud/project',
      '--command-file', commandPath, '--state-dir', stateDir,
    ]);
    assert.equal(second.code, 0, second.stderr);
    assert.deepEqual(commands, ['pytest -q\n', 'pytest -q -k "a and b"\n']);
  } finally {
    server.close();
    await once(server, 'close');
    await rm(directory, { recursive: true, force: true });
  }
});

test('CLI accepts a command file for a background run', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-cli-test-'));
  const stateDir = join(directory, 'state');
  const socketPath = join(stateDir, 'worker.sock');
  const commandPath = join(directory, 'command.sh');
  await mkdir(stateDir, { recursive: true });
  const command = 'python - <<\'EOF\'\nprint("$HOME")\nEOF\n';
  await writeFile(commandPath, command);
  const requests = [];
  const server = createServer(socket => {
    let data = '';
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      data += chunk;
      if (!data.includes('\n')) return;
      const request = JSON.parse(data.slice(0, data.indexOf('\n')));
      requests.push(request);
      const reply = request.op === 'ping'
        ? { ok: true, data: { status: 'ok', pid: process.pid, configPath: defaultConfigPath } }
        : {
          ok: true,
          data: {
            operationId: 'background-operation',
            taskId: request.taskId,
            root: request.root,
            status: 'running',
            submitted: true,
            exitCode: null,
          },
        };
      socket.end(`${JSON.stringify(reply)}\n`);
    });
  });
  server.listen(socketPath);
  await once(server, 'listening');
  try {
    const result = await run([
      'run',
      '--task', 'alpha',
      '--root', '/cloud/project',
      '--command-file', commandPath,
      '--background',
      '--state-dir', stateDir,
    ]);
    assert.equal(result.code, 0, result.stderr);
    const reply = JSON.parse(result.stdout);
    assert.equal(reply.data.status, 'running');
    assert.equal(reply.data.commandFile, commandPath);
    const sent = requests.find(request => request.op === 'run');
    assert.equal(sent.command, command);
    assert.equal(sent.background, true);
  } finally {
    server.close();
    await once(server, 'close');
    await rm(directory, { recursive: true, force: true });
  }
});

test('CLI rejects --command together with --command-file as a usage error', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-cli-test-'));
  const stateDir = join(directory, 'state');
  const socketPath = join(stateDir, 'worker.sock');
  const commandPath = join(directory, 'command.sh');
  await mkdir(stateDir, { recursive: true });
  await writeFile(commandPath, 'pytest -q\n');
  const requests = [];
  const server = createServer(socket => {
    let data = '';
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      data += chunk;
      if (!data.includes('\n')) return;
      requests.push(JSON.parse(data.slice(0, data.indexOf('\n'))));
      socket.end(`${JSON.stringify({ ok: true, data: { status: 'ok', pid: process.pid, configPath: defaultConfigPath } })}\n`);
    });
  });
  server.listen(socketPath);
  await once(server, 'listening');
  try {
    const result = await run([
      'run',
      '--task', 'alpha',
      '--root', '/cloud/project',
      '--command', 'pytest -q',
      '--command-file', commandPath,
      '--state-dir', stateDir,
    ]);
    assert.equal(result.code, 2, result.stderr);
    const reply = JSON.parse(result.stdout);
    assert.equal(reply.ok, false);
    assert.equal(reply.error.code, 'usage');
    assert.match(reply.error.message, /--command\b/);
    assert.match(reply.error.message, /--command-file\b/);
    assert.deepEqual(requests, []);
  } finally {
    server.close();
    await once(server, 'close');
    await rm(directory, { recursive: true, force: true });
  }
});

test('CLI fails a missing command file without touching the worker', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-cli-test-'));
  const stateDir = join(directory, 'state');
  const socketPath = join(stateDir, 'worker.sock');
  await mkdir(stateDir, { recursive: true });
  const requests = [];
  const server = createServer(socket => {
    socket.on('data', () => {
      requests.push('connected');
      socket.end(`${JSON.stringify({ ok: true, data: { status: 'ok', pid: process.pid, configPath: defaultConfigPath } })}\n`);
    });
  });
  server.listen(socketPath);
  await once(server, 'listening');
  try {
    const result = await run([
      'run',
      '--task', 'alpha',
      '--root', '/cloud/project',
      '--command-file', join(directory, 'absent.sh'),
      '--state-dir', stateDir,
    ]);
    assert.equal(result.code, 1, result.stderr);
    const reply = JSON.parse(result.stdout);
    assert.equal(reply.ok, false);
    assert.match(reply.error.message, /absent\.sh/);
    assert.deepEqual(requests, []);
  } finally {
    server.close();
    await once(server, 'close');
    await rm(directory, { recursive: true, force: true });
  }
});

test('CLI reattaches a background job and forwards a scoped cancellation', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-cli-test-'));
  const stateDir = join(directory, 'state');
  const socketPath = join(stateDir, 'worker.sock');
  await mkdir(stateDir, { recursive: true });
  const requests = [];
  const server = createServer(socket => {
    let data = '';
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      data += chunk;
      if (!data.includes('\n')) return;
      const request = JSON.parse(data.slice(0, data.indexOf('\n')));
      requests.push(request);
      let reply = { ok: true, data: { status: 'ok', pid: process.pid, configPath: defaultConfigPath } };
      if (request.op === 'job.status') {
        reply = {
          ok: true,
          data: {
            operationId: request.operationId,
            taskId: request.taskId,
            root: request.root,
            status: 'running',
            exitCode: null,
          },
        };
      } else if (request.op === 'job.logs') {
        reply = {
          ok: true,
          data: {
            sequence: request.sequence,
            offset: request.offset,
            nextOffset: 4,
            totalBytes: 4,
            contentBase64: Buffer.from('logs').toString('base64'),
            complete: true,
          },
        };
      } else if (request.op === 'job.cancel') {
        reply = {
          ok: true,
          data: {
            operationId: request.operationId,
            taskId: request.taskId,
            root: request.root,
            status: 'cancelled',
            exitCode: 130,
            cancelled: true,
          },
        };
      }
      socket.end(`${JSON.stringify(reply)}\n`);
    });
  });
  server.listen(socketPath);
  await once(server, 'listening');
  try {
    for (const action of ['status', 'logs', 'cancel']) {
      const result = await run([
        'job', action,
        '--task', 'alpha',
        '--root', '/cloud/project',
        '--operation-id', 'background-operation',
        ...(action === 'logs'
          ? ['--offset', '2', '--max-bytes', '4']
          : []),
        '--state-dir', stateDir,
      ]);
      assert.equal(result.code, action === 'cancel' ? 130 : 0, result.stderr);
    }
    assert.deepEqual(requests.filter(request => request.op !== 'ping'), [
      {
        op: 'job.status',
        taskId: 'alpha',
        root: '/cloud/project',
        operationId: 'background-operation',
      },
      {
        op: 'job.logs',
        taskId: 'alpha',
        root: '/cloud/project',
        operationId: 'background-operation',
        offset: 2,
        maxBytes: 4,
      },
      {
        op: 'job.cancel',
        taskId: 'alpha',
        root: '/cloud/project',
        operationId: 'background-operation',
      },
    ].map(request => ({ ...request, configPath: defaultConfigPath })));
  } finally {
    server.close();
    await once(server, 'close');
    await rm(directory, { recursive: true, force: true });
  }
});

test('CLI exit codes preserve background job outcomes', {
  timeout: 20_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-cli-test-'));
  const stateDir = join(directory, 'state');
  const socketPath = join(stateDir, 'worker.sock');
  await mkdir(stateDir, { recursive: true });
  const server = createServer(socket => {
    let data = '';
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      data += chunk;
      if (!data.includes('\n')) return;
      const request = JSON.parse(data.slice(0, data.indexOf('\n')));
      const reply = request.op === 'ping'
        ? { ok: true, data: { status: 'ok', pid: process.pid, configPath: defaultConfigPath } }
        : {
          ok: true,
          data: {
            operationId: request.operationId,
            taskId: request.taskId,
            root: request.root,
            status: request.operationId,
            exitCode: null,
          },
        };
      socket.end(`${JSON.stringify(reply)}\n`);
    });
  });
  server.listen(socketPath);
  await once(server, 'listening');
  try {
    const cases = new Map([
      ['not_started', 0],
      ['running', 0],
      ['succeeded', 0],
      ['command_failed', 10],
      ['timed_out', 124],
      ['cancelled', 130],
      ['unknown', 5],
    ]);
    for (const [status, expectedCode] of cases) {
      const result = await run([
        'job', 'status',
        '--task', 'alpha',
        '--root', '/cloud/project',
        '--operation-id', status,
        '--state-dir', stateDir,
      ]);
      assert.equal(result.code, expectedCode, `${status}: ${result.stderr}`);
      assert.equal(JSON.parse(result.stdout).data.status, status);
    }
  } finally {
    server.close();
    await once(server, 'close');
    await rm(directory, { recursive: true, force: true });
  }
});

function fixtureServer(socketPath, replyFor) {
  const requests = [];
  const server = createServer(socket => {
    let data = '';
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      data += chunk;
      const newline = data.indexOf('\n');
      if (newline === -1) return;
      const request = JSON.parse(data.slice(0, newline));
      requests.push(request);
      socket.end(`${JSON.stringify(replyFor(request))}\n`);
    });
  });
  return { server, requests };
}

test('CLI sends no task id when --task is omitted and forwards the session label', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-cli-test-'));
  const stateDir = join(directory, 'state');
  const socketPath = join(stateDir, 'worker.sock');
  await mkdir(stateDir, { recursive: true });
  const { server, requests } = fixtureServer(socketPath, request => (
    request.op === 'ping'
      ? { ok: true, data: { status: 'ok', pid: process.pid, configPath: defaultConfigPath } }
      : {
        ok: true,
        data: {
          operationId: 'derived-operation',
          taskId: 's-4f2c1d9ab0',
          root: request.root,
          status: 'succeeded',
        },
      }
  ));
  server.listen(socketPath);
  await once(server, 'listening');
  try {
    const result = await run([
      'run',
      '--root', '/cloud/project',
      '--command', 'pytest -q',
      '--session', 'conversation-7',
      '--state-dir', stateDir,
    ]);
    assert.equal(result.code, 0, result.stderr);
    const reply = JSON.parse(result.stdout);
    assert.equal(reply.data.taskId, 's-4f2c1d9ab0');
    assert.deepEqual(requests.find(request => request.op === 'run'), {
      configPath: defaultConfigPath,
      op: 'run',
      root: '/cloud/project',
      command: 'pytest -q',
      timeoutMs: 120_000,
      background: false,
      session: 'conversation-7',
    });
  } finally {
    server.close();
    await once(server, 'close');
    await rm(directory, { recursive: true, force: true });
  }
});

test('CLI file, job, transfer and close requests work without --task', {
  timeout: 15_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-cli-test-'));
  const stateDir = join(directory, 'state');
  const socketPath = join(stateDir, 'worker.sock');
  await mkdir(stateDir, { recursive: true });
  const { server, requests } = fixtureServer(socketPath, request => (
    request.op === 'ping'
      ? { ok: true, data: { status: 'ok', pid: process.pid, configPath: defaultConfigPath } }
      : {
        ok: true,
        data: {
          operationId: request.operationId,
          taskId: 's-4f2c1d9ab0',
          root: request.root,
          status: 'succeeded',
        },
      }
  ));
  server.listen(socketPath);
  await once(server, 'listening');
  try {
    const commands = [
      ['file', 'read', '--root', '/cloud/project', '--path', 'src/app.py'],
      ['job', 'status', '--root', '/cloud/project', '--operation-id', 'bg-1'],
      [
        'transfer', 'download',
        '--root', '/cloud/project',
        '--file', 'out/report.json',
        '--destination', join(directory, 'download'),
      ],
      ['task', 'close', '--root', '/cloud/project'],
    ];
    for (const command of commands) {
      const result = await run([...command, '--state-dir', stateDir]);
      assert.equal(result.code, 0, `${command.join(' ')}: ${result.stderr}`);
      assert.equal(JSON.parse(result.stdout).data.taskId, 's-4f2c1d9ab0');
    }
    assert.deepEqual(requests.filter(request => request.op !== 'ping'), [
      { op: 'file.read', root: '/cloud/project', path: 'src/app.py' },
      { op: 'job.status', root: '/cloud/project', operationId: 'bg-1' },
      {
        op: 'transfer.download',
        root: '/cloud/project',
        timeoutMs: 120_000,
        files: ['out/report.json'],
        destination: join(directory, 'download'),
      },
      { op: 'task.close', root: '/cloud/project', cancel: false },
    ].map(request => ({ ...request, configPath: defaultConfigPath })));
  } finally {
    server.close();
    await once(server, 'close');
    await rm(directory, { recursive: true, force: true });
  }
});

test('CLI task close requires a task id or a root', { timeout: 10_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-cli-test-'));
  const stateDir = join(directory, 'state');
  const socketPath = join(stateDir, 'worker.sock');
  await mkdir(stateDir, { recursive: true });
  const { server, requests } = fixtureServer(socketPath, () => (
    { ok: true, data: { status: 'ok', pid: process.pid, configPath: defaultConfigPath } }
  ));
  server.listen(socketPath);
  await once(server, 'listening');
  try {
    const result = await run(['task', 'close', '--state-dir', stateDir]);
    assert.equal(result.code, 2, result.stderr);
    const reply = JSON.parse(result.stdout);
    assert.equal(reply.error.code, 'usage');
    assert.match(reply.error.message, /--task\b/);
    assert.match(reply.error.message, /--root\b/);
    assert.deepEqual(requests, []);
  } finally {
    server.close();
    await once(server, 'close');
    await rm(directory, { recursive: true, force: true });
  }
});

// A task that cannot take this work right now, before anything was submitted: exit 4 is the class
// for it, and the task list is what the caller acts on.
test('CLI reports task_capacity as exit 4 with the readable task list', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-cli-test-'));
  const stateDir = join(directory, 'state');
  const socketPath = join(stateDir, 'worker.sock');
  await mkdir(stateDir, { recursive: true });
  const tasks = [{
    taskId: 's-4f2c1d9ab0',
    root: '/cloud/a',
    targetId: 'target-1',
    lastActivityAt: '2026-11-18T00:41:12.000Z',
    pendingJobs: false,
    derived: true,
  }];
  const { server } = fixtureServer(socketPath, request => (
    request.op === 'ping'
      ? { ok: true, data: { status: 'ok', pid: process.pid, configPath: defaultConfigPath } }
      : {
        ok: false,
        error: {
          code: 'task_capacity',
          message: 'at most 2 tasks may be active (maxActiveTasks: 2); close a completed task first',
          retryable: false,
          details: { tasks },
        },
      }
  ));
  server.listen(socketPath);
  await once(server, 'listening');
  try {
    const result = await run([
      'run',
      '--root', '/cloud/new',
      '--command', 'pytest -q',
      '--state-dir', stateDir,
    ]);
    assert.equal(result.code, 4, result.stderr);
    const reply = JSON.parse(result.stdout);
    assert.equal(reply.ok, false);
    assert.equal(reply.error.code, 'task_capacity');
    assert.deepEqual(reply.error.details.tasks, tasks);
  } finally {
    server.close();
    await once(server, 'close');
    await rm(directory, { recursive: true, force: true });
  }
});

test('CLI doctor separates the configured limit from the running one', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-cli-test-'));
  const stateDir = join(directory, 'state');
  const configPath = join(directory, 'config.json');
  await mkdir(stateDir, { recursive: true });
  const socketPath = join(stateDir, 'worker.sock');
  await writeFile(configPath, JSON.stringify({
    version: 1,
    entryUrl: 'https://ide.example.com/'
      + '6722/cluster/workload?folder=%2Fhome%2Fexample%2Fproject',
    maxActiveTasks: 2,
    profiles: [{ id: 'primary', path: join(directory, 'cloud-ide-bridge-primary') }],
  }));
  const { server } = fixtureServer(socketPath, request => {
    if (request.op === 'ping') {
      return { ok: true, data: { status: 'ok', pid: process.pid, maxActiveTasks: 4, configPath } };
    }
    return { ok: true, data: { endpoints: [], tasks: [], maxActiveTasks: 4 } };
  });
  server.listen(socketPath);
  await once(server, 'listening');
  try {
    const result = await run(['doctor', '--state-dir', stateDir, '--config', configPath]);
    assert.equal(result.code, 0, result.stderr);
    const reply = JSON.parse(result.stdout);
    assert.equal(reply.data.maxActiveTasks, 2);
    assert.equal(reply.data.worker.maxActiveTasks, 4);
    assert.equal(reply.data.state.maxActiveTasks, 4);
  } finally {
    server.close();
    await once(server, 'close');
    await rm(directory, { recursive: true, force: true });
  }
});

test('an unreadable input file is a local input error, never a submitted operation', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-cli-test-'));
  const stateDir = join(directory, 'state');
  const configPath = join(directory, 'config.json');
  try {
    const missing = join(directory, 'missing.txt');
    const command = await run(['run', '--root', '/cloud/a', '--command-file', missing,
      '--config', configPath, '--state-dir', stateDir]);
    assert.equal(command.code, 1, command.stderr);
    const commandReply = JSON.parse(command.stdout);
    assert.equal(commandReply.ok, false);
    assert.equal(commandReply.error.code, 'command_file_unreadable');
    assert.equal(commandReply.error.details.path, missing);

    const content = await run(['file', 'create', '--root', '/cloud/a', '--path', 'x',
      '--content-file', missing, '--config', configPath, '--state-dir', stateDir]);
    assert.equal(content.code, 1, content.stderr);
    const contentReply = JSON.parse(content.stdout);
    assert.equal(contentReply.ok, false);
    assert.equal(contentReply.error.code, 'content_file_unreadable');
    assert.equal(contentReply.error.details.path, missing);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('CLI answers --version and --help without HOME, a worker, or a config',
  { timeout: 10_000 }, async () => {
    for (const flag of ['--version', '--help']) {
      const started = performance.now();
      const result = await run([flag], { HOME: undefined });
      assert.equal(result.code, 0, result.stderr || result.stdout);
      const reply = JSON.parse(result.stdout);
      assert.equal(reply.ok, true);
      assert.match(reply.data.version, /^\d+\.\d+\.\d+/);
      assert.match(reply.data.usage, /worker status/);
      assert.ok(performance.now() - started < 5_000, `${flag} must not wait for a daemon`);
    }
  });

test('CLI status and doctor surface --extensions-dir hint when bridgeInstanceId is null while run stays untouched', {
  timeout: 10_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-cli-bridge-diag-'));
  const stateDir = join(directory, 'state');
  const socketPath = join(stateDir, 'worker.sock');
  await mkdir(stateDir, { recursive: true });
  const sockets = new Set();
  const server = createServer(socket => {
    sockets.add(socket);
    let data = '';
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      data += chunk;
      const newline = data.indexOf('\n');
      if (newline === -1) return;
      const { op } = JSON.parse(data.slice(0, newline));
      let reply;
      if (op === 'ping') {
        reply = { ok: true, data: { status: 'ok', pid: process.pid, configPath: defaultConfigPath } };
      } else if (op === 'status') {
        reply = {
          ok: true,
          data: {
            endpoints: [],
            tasks: [{ taskId: 'alpha', status: 'ready', bridgeInstanceId: null }],
          },
        };
      } else {
        reply = {
          ok: true,
          data: {
            operationId: 'op-run-1',
            taskId: 'alpha',
            root: '/cloud/alpha',
            status: 'succeeded',
            exitCode: 0,
            output: 'ok\n',
          },
        };
      }
      socket.end(`${JSON.stringify(reply)}\n`);
    });
  });
  server.listen(socketPath);
  await once(server, 'listening');
  try {
    const runResult = await run([
      'run', '--root', '/cloud/alpha', '--command', 'echo ok', '--state-dir', stateDir,
    ]);
    assert.equal(runResult.code, 0, runResult.stderr);
    const runReply = JSON.parse(runResult.stdout);
    assert.deepEqual(runReply, {
      ok: true,
      data: {
        operationId: 'op-run-1',
        taskId: 'alpha',
        root: '/cloud/alpha',
        status: 'succeeded',
        exitCode: 0,
        output: 'ok\n',
      },
    });

    const statusResult = await run(['status', '--state-dir', stateDir]);
    assert.equal(statusResult.code, 0, statusResult.stderr);
    const statusReply = JSON.parse(statusResult.stdout);
    assert.equal(statusReply.data.diagnostics?.length, 1);
    assert.equal(statusReply.data.diagnostics[0].kind, 'transfer_bridge_inactive');
    assert.match(statusReply.data.diagnostics[0].message, /--extensions-dir/);
    assert.match(statusReply.data.diagnostics[0].message, /--user-data-dir/);

    const doctorResult = await run(['doctor', '--state-dir', stateDir]);
    assert.equal(doctorResult.code, 0, doctorResult.stderr);
    const doctorReply = JSON.parse(doctorResult.stdout);
    assert.equal(doctorReply.data.diagnostics?.length, 1);
    assert.equal(doctorReply.data.diagnostics[0].kind, 'transfer_bridge_inactive');
    assert.match(doctorReply.data.diagnostics[0].message, /--extensions-dir/);
    assert.match(doctorReply.data.diagnostics[0].message, /--user-data-dir/);
  } finally {
    for (const socket of sockets) socket.destroy();
    server.close();
    await once(server, 'close');
    await rm(directory, { recursive: true, force: true });
  }
});
