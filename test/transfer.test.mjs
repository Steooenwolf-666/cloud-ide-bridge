import assert from 'node:assert/strict';
import { exec } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createWorker } from '../src/worker.mjs';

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

function shellDriver() {
  return {
    async ensureTask(task) { return task; },
    async run(task) {
      const result = await new Promise(resolve => {
        exec(task.command, { cwd: task.root, maxBuffer: 2 * 1024 * 1024 },
          (error, stdout, stderr) => {
            resolve({
              exitCode: error ? Number(error.code ?? 1) : 0,
              output: `${stdout}${stderr}`,
            });
          });
      });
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

test('transfer round-trips multiple text and binary files with hashes', {
  timeout: 30_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-transfer-test-'));
  const socketPath = join(directory, 'worker.sock');
  const cloudRoot = join(directory, 'cloud');
  const uploadRoot = join(directory, 'upload');
  const downloadRoot = join(directory, 'download');
  await mkdir(join(cloudRoot, 'incoming'), { recursive: true });
  await mkdir(uploadRoot);
  await mkdir(downloadRoot);
  const text = "print('transfer')\n";
  const binary = Buffer.from([0, 255, 1, 254, 2, 253, 3, 252]);
  const textPath = join(uploadRoot, 'script.py');
  const binaryPath = join(uploadRoot, 'sample.bin');
  await writeFile(textPath, text);
  await writeFile(binaryPath, binary);
  const worker = await createWorker({ driver: shellDriver(), socketPath });

  try {
    const uploaded = await request(socketPath, {
      op: 'transfer.upload',
      taskId: 'alpha',
      root: cloudRoot,
      sources: [textPath, binaryPath],
      path: 'incoming',
    });
    assert.equal(uploaded.ok, true, JSON.stringify(uploaded));
    assert.equal(uploaded.data.status, 'succeeded');
    assert.deepEqual(
      uploaded.data.files.map(file => [file.path, file.hash, file.size, file.verified]),
      [
        ['incoming/script.py', createHash('sha256').update(text).digest('hex'),
          Buffer.byteLength(text), true],
        ['incoming/sample.bin', createHash('sha256').update(binary).digest('hex'),
          binary.length, true],
      ],
    );
    assert.equal(await readFile(join(cloudRoot, 'incoming/script.py'), 'utf8'), text);
    assert.deepEqual(await readFile(join(cloudRoot, 'incoming/sample.bin')), binary);

    const downloaded = await request(socketPath, {
      op: 'transfer.download',
      taskId: 'alpha',
      root: cloudRoot,
      files: ['incoming/script.py', 'incoming/sample.bin'],
      destination: downloadRoot,
    });
    assert.equal(downloaded.ok, true, JSON.stringify(downloaded));
    assert.equal(downloaded.data.status, 'succeeded');
    assert.equal(await readFile(join(downloadRoot, 'script.py'), 'utf8'), text);
    assert.deepEqual(await readFile(join(downloadRoot, 'sample.bin')), binary);
    assert.deepEqual(
      downloaded.data.files.map(file => [file.path, file.destination, file.verified]),
      [
        ['incoming/script.py', join(downloadRoot, 'script.py'), true],
        ['incoming/sample.bin', join(downloadRoot, 'sample.bin'), true],
      ],
    );
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('binary transfer uses the browser bridge without sending file bodies through a terminal', {
  timeout: 30_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-transfer-test-'));
  const socketPath = join(directory, 'worker.sock');
  const cloudRoot = join(directory, 'cloud');
  const uploadRoot = join(directory, 'upload');
  const downloadRoot = join(directory, 'download');
  await mkdir(cloudRoot, { recursive: true });
  await mkdir(uploadRoot);
  await mkdir(downloadRoot);
  const content = Buffer.concat([
    Buffer.from([0, 255, 1, 254]),
    Buffer.alloc(1024 * 1024, 0xa5),
  ]);
  const hash = createHash('sha256').update(content).digest('hex');
  const sourcePath = join(uploadRoot, 'bridge.bin');
  await writeFile(sourcePath, content);
  await mkdir(join(cloudRoot, 'incoming'));
  let terminalCalls = 0;
  const terminalRequirements = [];
  const worker = await createWorker({
    socketPath,
    driver: {
      async ensureTask(task) {
        terminalRequirements.push(task.requiresTerminal);
        return task;
      },
      async run() {
        terminalCalls += 1;
        throw new Error('terminal must not receive binary payloads');
      },
      async transferUpload({ root, operationId, sources }) {
        await writeFile(join(root, sources[0].path), content);
        return {
          status: 'succeeded',
          direction: 'upload',
          files: sources.map(source => ({
            path: source.path,
            canonicalPath: join(root, source.path),
            hash: source.hash,
            size: source.size,
            verified: true,
            targetId: 'fixture-target',
            durationMs: 1,
          })),
          totalBytes: content.length,
          targetId: 'fixture-target',
          operationId,
        };
      },
      async transferInspect({ root, files }) {
        return {
          files: await Promise.all(files.map(async path => ({
            path,
            exists: true,
            type: 'file',
            size: (await readFile(join(root, path))).length,
            hash: hash,
          }))),
        };
      },
      async transferDownload({ root, files, onFile }) {
        for (const path of files) {
          await onFile({ path, size: content.length, hash }, content);
        }
        return {
          status: 'succeeded',
          direction: 'download',
          files: files.map(path => ({
            path,
            destination: join(downloadRoot, 'bridge.bin'),
            hash,
            size: content.length,
            verified: true,
          })),
          totalBytes: content.length,
          targetId: 'fixture-target',
          durationMs: 2,
        };
      },
      async closeTask(taskId) { return { taskId, status: 'closed' }; },
      async close() {},
    },
  });

  try {
    const uploadedAgain = await request(socketPath, {
      op: 'transfer.upload',
      taskId: 'alpha',
      root: cloudRoot,
      sources: [sourcePath],
      path: 'incoming',
    });
    assert.equal(uploadedAgain.ok, true, JSON.stringify(uploadedAgain));
    assert.equal(uploadedAgain.data.files[0].verified, true);
    assert.deepEqual(await readFile(join(cloudRoot, 'incoming/bridge.bin')), content);

    const downloaded = await request(socketPath, {
      op: 'transfer.download',
      taskId: 'alpha',
      root: cloudRoot,
      files: ['incoming/bridge.bin'],
      destination: downloadRoot,
    });
    assert.equal(downloaded.ok, true, JSON.stringify(downloaded));
    assert.deepEqual(await readFile(join(downloadRoot, 'bridge.bin')), content);
    assert.equal(downloaded.data.files[0].hash, hash);
    assert.equal(downloaded.data.targetId, 'fixture-target');
    assert.equal(downloaded.data.durationMs, 2);
    assert.equal(terminalCalls, 0);
    assert.deepEqual(terminalRequirements, [false, false]);
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('a malformed multi-file upload receipt blocks instead of reporting success', {
  timeout: 30_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-transfer-test-'));
  const socketPath = join(directory, 'worker.sock');
  const cloudRoot = join(directory, 'cloud');
  const uploadRoot = join(directory, 'upload');
  await mkdir(cloudRoot, { recursive: true });
  await mkdir(uploadRoot);
  const first = join(uploadRoot, 'first.bin');
  const second = join(uploadRoot, 'second.bin');
  await writeFile(first, Buffer.from([1, 2, 3]));
  await writeFile(second, Buffer.from([4, 5, 6, 7]));
  const worker = await createWorker({
    socketPath,
    driver: {
      async ensureTask(task) { return task; },
      async run() { throw new Error('terminal is not part of the browser bridge'); },
      async transferUpload() {
        return {
          status: 'succeeded',
          direction: 'upload',
          files: [],
          totalBytes: 0,
          targetId: 'fixture-target',
          durationMs: 1,
        };
      },
      async transferInspect() {
        return { files: [] };
      },
      async transferDownload() {
        throw new Error('download is not used by this test');
      },
      async closeTask(taskId) { return { taskId, status: 'closed' }; },
      async close() {},
    },
  });

  try {
    const uploaded = await request(socketPath, {
      op: 'transfer.upload',
      taskId: 'alpha',
      root: cloudRoot,
      sources: [first, second],
      path: '.',
    });
    assert.equal(uploaded.ok, false, JSON.stringify(uploaded));
    assert.equal(uploaded.error.code, 'submission_unknown');
    assert.equal(uploaded.error.retryable, false);
    assert.equal(uploaded.error.details.unknownState.files.length, 2);

    const blocked = await request(socketPath, {
      op: 'file.read',
      taskId: 'alpha',
      root: cloudRoot,
      path: 'first.bin',
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.error.code, 'task_blocked');
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('an unknown browser upload is checked in place and is never replayed', {
  timeout: 30_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-transfer-test-'));
  const socketPath = join(directory, 'worker.sock');
  const cloudRoot = join(directory, 'cloud');
  const uploadRoot = join(directory, 'upload');
  await mkdir(cloudRoot, { recursive: true });
  await mkdir(uploadRoot);
  const content = Buffer.from('bridge-commit-applied');
  const hash = createHash('sha256').update(content).digest('hex');
  const sourcePath = join(uploadRoot, 'recovered-bridge.bin');
  await writeFile(sourcePath, content);
  let uploadCalls = 0;
  const worker = await createWorker({
    socketPath,
    driver: {
      async ensureTask(task) { return task; },
      async run() { throw new Error('terminal is not part of the browser bridge'); },
      async transferUpload({ operationId }) {
        uploadCalls += 1;
        const error = new Error('bridge result was lost after commit');
        error.code = 'submission_unknown';
        error.operationId = operationId;
        throw error;
      },
      async transferInspect({ files }) {
        return {
          files: files.map(path => ({
            path,
            exists: true,
            type: 'file',
            size: content.length,
            hash,
          })),
        };
      },
      async transferDownload() {
        throw new Error('download is not used by this test');
      },
      async closeTask(taskId) { return { taskId, status: 'closed' }; },
      async close() {},
    },
  });

  try {
    const uploaded = await request(socketPath, {
      op: 'transfer.upload',
      taskId: 'alpha',
      root: cloudRoot,
      sources: [sourcePath],
      path: '.',
    });
    assert.equal(uploaded.ok, false);
    assert.equal(uploaded.error.code, 'submission_unknown');
    assert.equal(uploaded.error.details.unknownState.direction, 'upload');
    assert.equal(uploaded.error.details.unknownState.phase, 'transfer');
    assert.equal(uploadCalls, 1);

    const checked = await request(socketPath, {
      op: 'transfer.check',
      taskId: 'alpha',
      root: cloudRoot,
      operationId: uploaded.error.operationId,
    });
    assert.equal(checked.ok, true, JSON.stringify(checked));
    assert.equal(checked.data.status, 'verified_applied');
    assert.equal(checked.data.files[0].hash, hash);
    assert.equal(uploadCalls, 1);
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('an upload that is still running cannot be released by its transient final state', {
  timeout: 30_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-transfer-test-'));
  const socketPath = join(directory, 'worker.sock');
  const cloudRoot = join(directory, 'cloud');
  const uploadRoot = join(directory, 'upload');
  await mkdir(cloudRoot, { recursive: true });
  await mkdir(uploadRoot);
  const sourcePath = join(uploadRoot, 'pending.bin');
  const content = Buffer.from('pending-upload');
  const hash = createHash('sha256').update(content).digest('hex');
  await writeFile(sourcePath, content);
  let operationState = 'choosing';
  let inspectCalls = 0;
  const worker = await createWorker({
    socketPath,
    driver: {
      async ensureTask(task) { return task; },
      async run() { throw new Error('terminal is not part of the browser bridge'); },
      async transferUpload({ operationId }) {
        const error = new Error('bridge result was lost while upload was running');
        error.code = 'submission_unknown';
        error.operationId = operationId;
        throw error;
      },
      async transferStatus() {
        return { state: operationState, operationId: 'unknown-upload' };
      },
      async transferInspect({ files }) {
        inspectCalls += 1;
        return {
          files: files.map(path =>
            ['choosing', 'unavailable'].includes(operationState) && path === 'pending.bin'
            ? {
              path,
              exists: true,
              type: 'file',
              size: content.length,
              hash,
            }
            : { path, exists: false }),
        };
      },
      async transferDownload() {
        throw new Error('download is not used by this test');
      },
      async closeTask(taskId) { return { taskId, status: 'closed' }; },
      async close() {},
    },
  });

  try {
    const uploaded = await request(socketPath, {
      op: 'transfer.upload',
      taskId: 'alpha',
      root: cloudRoot,
      sources: [sourcePath],
      path: '.',
    });
    assert.equal(uploaded.ok, false);
    assert.equal(uploaded.error.code, 'submission_unknown');
    assert.match(uploaded.error.details.unknownState.files[0].stagingPath,
      /^\.__cide_transfer_upload_.*_0$/);

    const stillRunning = await request(socketPath, {
      op: 'transfer.check',
      taskId: 'alpha',
      root: cloudRoot,
      operationId: uploaded.error.operationId,
    });
    assert.equal(stillRunning.ok, true, JSON.stringify(stillRunning));
    assert.equal(stillRunning.data.status, 'content_mismatch');
    assert.equal(stillRunning.data.operationState, 'choosing');
    assert.equal(inspectCalls, 1);

    operationState = 'unavailable';
    const statusUnavailable = await request(socketPath, {
      op: 'transfer.check',
      taskId: 'alpha',
      root: cloudRoot,
      operationId: uploaded.error.operationId,
    });
    assert.equal(statusUnavailable.ok, true, JSON.stringify(statusUnavailable));
    assert.equal(statusUnavailable.data.status, 'content_mismatch');
    assert.equal(statusUnavailable.data.operationState, 'unavailable');
    assert.equal(inspectCalls, 2);

    const blocked = await request(socketPath, {
      op: 'file.read',
      taskId: 'alpha',
      root: cloudRoot,
      path: 'pending.bin',
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.error.code, 'task_blocked');

    operationState = 'error';
    const settled = await request(socketPath, {
      op: 'transfer.check',
      taskId: 'alpha',
      root: cloudRoot,
      operationId: uploaded.error.operationId,
    });
    assert.equal(settled.ok, true, JSON.stringify(settled));
    assert.equal(settled.data.status, 'verified_not_applied');
    assert.equal(settled.data.operationState, 'error');
    assert.equal(inspectCalls, 3);
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('a bridge source change remains a known transfer error', {
  timeout: 30_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-transfer-test-'));
  const socketPath = join(directory, 'worker.sock');
  const cloudRoot = join(directory, 'cloud');
  const uploadRoot = join(directory, 'upload');
  await mkdir(cloudRoot, { recursive: true });
  await mkdir(uploadRoot);
  const sourcePath = join(uploadRoot, 'changed.bin');
  await writeFile(sourcePath, 'planned-content');
  const worker = await createWorker({
    socketPath,
    driver: {
      async ensureTask(task) { return task; },
      async run() { throw new Error('terminal fallback must not run'); },
      async transferUpload() {
        const error = new Error('local source changed during transfer');
        error.code = 'source_changed';
        throw error;
      },
      async transferInspect() {
        throw new Error('inspect is not used by this test');
      },
      async transferDownload() {
        throw new Error('download is not used by this test');
      },
      async closeTask(taskId) { return { taskId, status: 'closed' }; },
      async close() {},
    },
  });

  try {
    const uploaded = await request(socketPath, {
      op: 'transfer.upload',
      taskId: 'alpha',
      root: cloudRoot,
      sources: [sourcePath],
      path: '.',
    });
    assert.equal(uploaded.ok, false);
    assert.equal(uploaded.error.code, 'source_changed');
    assert.equal(uploaded.error.retryable, false);
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('an upload whose commit receipt was lost is verified without replay', {
  timeout: 30_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-transfer-test-'));
  const socketPath = join(directory, 'worker.sock');
  const cloudRoot = join(directory, 'cloud');
  const uploadRoot = join(directory, 'upload');
  await mkdir(cloudRoot, { recursive: true });
  await mkdir(uploadRoot);
  const content = Buffer.from('commit-applied');
  const sourcePath = join(uploadRoot, 'recovered.bin');
  await writeFile(sourcePath, content);
  const baseDriver = shellDriver();
  let calls = 0;
  const worker = await createWorker({
    socketPath,
    driver: {
      ...baseDriver,
      async run(task) {
        calls += 1;
        const result = await baseDriver.run(task);
        if (calls === 2) {
          const error = new Error('commit receipt was lost');
          error.code = 'submission_unknown';
          throw error;
        }
        return result;
      },
    },
  });

  try {
    const uploaded = await request(socketPath, {
      op: 'transfer.upload',
      taskId: 'alpha',
      root: cloudRoot,
      sources: [sourcePath],
      path: '.',
    });
    assert.equal(uploaded.ok, false);
    assert.equal(uploaded.error.code, 'submission_unknown');
    assert.equal(uploaded.error.retryable, false);
    assert.equal(uploaded.error.details.unknownState.direction, 'upload');
    assert.equal(uploaded.error.details.unknownState.phase, 'commit');
    assert.deepEqual(await readFile(join(cloudRoot, 'recovered.bin')), content);

    const checked = await request(socketPath, {
      op: 'transfer.check',
      taskId: 'alpha',
      root: cloudRoot,
      operationId: uploaded.error.operationId,
    });
    assert.equal(checked.ok, true, JSON.stringify(checked));
    assert.equal(checked.data.status, 'verified_applied');
    assert.equal(checked.data.unknownOperationId, uploaded.error.operationId);
    assert.equal(checked.data.files[0].hash,
      createHash('sha256').update(content).digest('hex'));
    assert.equal(calls, 3);

    const dependent = await request(socketPath, {
      op: 'transfer.upload',
      taskId: 'alpha',
      root: cloudRoot,
      sources: [sourcePath],
      path: 'after-check',
    });
    assert.equal(dependent.ok, false);
    assert.equal(dependent.error.code, 'path_not_found');
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('an unapplied upload is reported and only its own staging is cleaned', {
  timeout: 30_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-transfer-test-'));
  const socketPath = join(directory, 'worker.sock');
  const cloudRoot = join(directory, 'cloud');
  const uploadRoot = join(directory, 'upload');
  await mkdir(cloudRoot, { recursive: true });
  await mkdir(uploadRoot);
  const content = Buffer.from('commit-not-applied');
  const sourcePath = join(uploadRoot, 'not-applied.bin');
  await writeFile(sourcePath, content);
  const unrelated = '__cide_transfer_upload_unrelated_keep';
  await writeFile(join(cloudRoot, unrelated), 'keep');
  const baseDriver = shellDriver();
  let calls = 0;
  const worker = await createWorker({
    socketPath,
    driver: {
      ...baseDriver,
      async run(task) {
        calls += 1;
        if (calls === 2) {
          const error = new Error('commit submission was lost');
          error.code = 'submission_unknown';
          throw error;
        }
        return baseDriver.run(task);
      },
    },
  });

  try {
    const uploaded = await request(socketPath, {
      op: 'transfer.upload',
      taskId: 'alpha',
      root: cloudRoot,
      sources: [sourcePath],
      path: '.',
    });
    assert.equal(uploaded.ok, false);
    assert.equal(uploaded.error.code, 'submission_unknown');
    assert.equal(uploaded.error.details.unknownState.direction, 'upload');

    const checked = await request(socketPath, {
      op: 'transfer.check',
      taskId: 'alpha',
      root: cloudRoot,
      operationId: uploaded.error.operationId,
    });
    assert.equal(checked.ok, true, JSON.stringify(checked));
    assert.equal(checked.data.status, 'verified_not_applied');
    assert.equal(checked.data.files[0].exists, false);
    assert.equal(await readFile(join(cloudRoot, unrelated), 'utf8'), 'keep');
    assert.deepEqual(
      (await readdir(cloudRoot)).filter(name =>
        name.startsWith(`.__cide_transfer_upload_${uploaded.error.operationId}_`)),
      [],
    );

    const listed = await request(socketPath, {
      op: 'file.list',
      taskId: 'alpha',
      root: cloudRoot,
      path: '.',
    });
    assert.equal(listed.ok, true, JSON.stringify(listed));
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('a pure xterm nested upload whose staging receipt is lost cleans root staging', {
  timeout: 30_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-transfer-test-'));
  const socketPath = join(directory, 'worker.sock');
  const cloudRoot = join(directory, 'cloud');
  const uploadRoot = join(directory, 'upload');
  await mkdir(join(cloudRoot, 'nested'), { recursive: true });
  await mkdir(uploadRoot);
  const content = Buffer.from('nested-xterm-staging');
  const sourcePath = join(uploadRoot, 'nested.bin');
  await writeFile(sourcePath, content);
  const baseDriver = shellDriver();
  let calls = 0;
  const worker = await createWorker({
    socketPath,
    driver: {
      ...baseDriver,
      async run(task) {
        calls += 1;
        if (calls === 1) {
          await baseDriver.run(task);
          const error = new Error('staging receipt was lost');
          error.code = 'submission_unknown';
          throw error;
        }
        return baseDriver.run(task);
      },
    },
  });

  try {
    const uploaded = await request(socketPath, {
      op: 'transfer.upload',
      taskId: 'alpha',
      root: cloudRoot,
      sources: [sourcePath],
      path: 'nested',
    });
    assert.equal(uploaded.ok, false);
    assert.equal(uploaded.error.code, 'submission_unknown');
    const unknownState = uploaded.error.details.unknownState;
    assert.equal(unknownState.phase, 'staging');
    assert.equal(
      unknownState.files[0].stagingPath,
      `.__cide_transfer_upload_${uploaded.error.operationId}_0`,
    );
    assert.deepEqual(
      (await readdir(cloudRoot)).filter(name =>
        name.startsWith(`.__cide_transfer_upload_${uploaded.error.operationId}_`)),
      [unknownState.files[0].stagingPath],
    );

    const checked = await request(socketPath, {
      op: 'transfer.check',
      taskId: 'alpha',
      root: cloudRoot,
      operationId: uploaded.error.operationId,
    });
    assert.equal(checked.ok, true, JSON.stringify(checked));
    assert.equal(checked.data.status, 'verified_not_applied');
    assert.equal(checked.data.files[0].exists, false);
    assert.equal(checked.data.files[0].staging.exists, true);
    assert.deepEqual(
      (await readdir(cloudRoot)).filter(name =>
        name.startsWith(`.__cide_transfer_upload_${uploaded.error.operationId}_`)),
      [],
    );
    assert.equal(calls, 3);
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('an incomplete upload whose staging cleanup is unknown remains blocked', {
  timeout: 30_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-transfer-test-'));
  const socketPath = join(directory, 'worker.sock');
  const cloudRoot = join(directory, 'cloud');
  const uploadRoot = join(directory, 'upload');
  await mkdir(cloudRoot, { recursive: true });
  await mkdir(uploadRoot);
  const sourcePath = join(uploadRoot, 'incomplete.bin');
  await writeFile(sourcePath, Buffer.from('complete source content'));
  const baseDriver = shellDriver();
  let calls = 0;
  const worker = await createWorker({
    socketPath,
    driver: {
      ...baseDriver,
      async run(task) {
        calls += 1;
        if (calls === 2) {
          const staging = (await readdir(cloudRoot))
            .find(name => name.startsWith('.__cide_transfer_upload_'));
          assert.ok(staging);
          await writeFile(join(cloudRoot, staging), 'corrupt');
        }
        if (calls === 3) {
          const error = new Error('staging cleanup receipt was lost');
          error.code = 'submission_unknown';
          throw error;
        }
        return baseDriver.run(task);
      },
    },
  });

  try {
    const uploaded = await request(socketPath, {
      op: 'transfer.upload',
      taskId: 'alpha',
      root: cloudRoot,
      sources: [sourcePath],
      path: '.',
    });
    assert.equal(uploaded.ok, false);
    assert.equal(uploaded.error.code, 'submission_unknown');
    assert.equal(uploaded.error.details.unknownState.phase, 'cleanup');
    assert.equal((await readdir(cloudRoot)).length, 1);

    const checked = await request(socketPath, {
      op: 'transfer.check',
      taskId: 'alpha',
      root: cloudRoot,
      operationId: uploaded.error.operationId,
    });
    assert.equal(checked.ok, true, JSON.stringify(checked));
    assert.equal(checked.data.status, 'verified_not_applied');
    assert.deepEqual(await readdir(cloudRoot), []);

    const listed = await request(socketPath, {
      op: 'file.list',
      taskId: 'alpha',
      root: cloudRoot,
      path: '.',
    });
    assert.equal(listed.ok, true, JSON.stringify(listed));
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('a download interrupted by a lost receipt is verified without final files', {
  timeout: 30_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-transfer-test-'));
  const socketPath = join(directory, 'worker.sock');
  const cloudRoot = join(directory, 'cloud');
  const destination = join(directory, 'download');
  await mkdir(cloudRoot, { recursive: true });
  await mkdir(destination);
  const content = Buffer.from([9, 8, 7, 6, 5]);
  await writeFile(join(cloudRoot, 'source.bin'), content);
  const baseDriver = shellDriver();
  let calls = 0;
  const worker = await createWorker({
    socketPath,
    driver: {
      ...baseDriver,
      async run(task) {
        calls += 1;
        const result = await baseDriver.run(task);
        if (calls === 2) {
          const error = new Error('download chunk receipt was lost');
          error.code = 'submission_unknown';
          throw error;
        }
        return result;
      },
    },
  });

  try {
    const downloaded = await request(socketPath, {
      op: 'transfer.download',
      taskId: 'alpha',
      root: cloudRoot,
      files: ['source.bin'],
      destination,
    });
    assert.equal(downloaded.ok, false);
    assert.equal(downloaded.error.code, 'submission_unknown');
    assert.equal(downloaded.error.details.unknownState.direction, 'download');
    assert.equal(downloaded.error.details.unknownState.phase, 'transfer');
    assert.deepEqual(await readdir(destination), []);

    const checked = await request(socketPath, {
      op: 'transfer.check',
      taskId: 'alpha',
      root: cloudRoot,
      operationId: downloaded.error.operationId,
    });
    assert.equal(checked.ok, true, JSON.stringify(checked));
    assert.equal(checked.data.status, 'verified_not_applied');
    assert.equal(checked.data.direction, 'download');
    assert.equal(checked.data.files[0].path, 'source.bin');
    assert.equal(checked.data.files[0].destination, join(destination, 'source.bin'));
    assert.equal(checked.data.files[0].exists, false);

    const read = await request(socketPath, {
      op: 'file.read',
      taskId: 'alpha',
      root: cloudRoot,
      path: 'source.bin',
    });
    assert.equal(read.ok, true, JSON.stringify(read));
    assert.equal(read.data.hash, createHash('sha256').update(content).digest('hex'));
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('two isolated tasks transfer large binaries concurrently without crossing data', {
  timeout: 30_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-transfer-test-'));
  const socketPath = join(directory, 'worker.sock');
  const alphaRoot = join(directory, 'alpha-cloud');
  const betaRoot = join(directory, 'beta-cloud');
  const alphaUpload = join(directory, 'alpha-upload');
  const betaUpload = join(directory, 'beta-upload');
  const alphaDownload = join(directory, 'alpha-download');
  const betaDownload = join(directory, 'beta-download');
  for (const path of [
    join(alphaRoot, 'incoming'),
    join(betaRoot, 'incoming'),
    alphaUpload,
    betaUpload,
    alphaDownload,
    betaDownload,
  ]) {
    await mkdir(path, { recursive: true });
  }
  const alphaContent = Buffer.alloc(40 * 1024, 0x41);
  const betaContent = Buffer.alloc(40 * 1024, 0xb2);
  const alphaSource = join(alphaUpload, 'alpha.bin');
  const betaSource = join(betaUpload, 'beta.bin');
  await writeFile(alphaSource, alphaContent);
  await writeFile(betaSource, betaContent);
  const baseDriver = shellDriver();
  let active = 0;
  let maxActive = 0;
  const worker = await createWorker({
    socketPath,
    driver: {
      ...baseDriver,
      async run(task) {
        active += 1;
        maxActive = Math.max(maxActive, active);
        try {
          await new Promise(resolve => setTimeout(resolve, 10));
          return await baseDriver.run(task);
        } finally {
          active -= 1;
        }
      },
    },
  });

  try {
    const [alphaUploaded, betaUploaded] = await Promise.all([
      request(socketPath, {
        op: 'transfer.upload',
        taskId: 'alpha',
        root: alphaRoot,
        sources: [alphaSource],
        path: 'incoming',
      }),
      request(socketPath, {
        op: 'transfer.upload',
        taskId: 'beta',
        root: betaRoot,
        sources: [betaSource],
        path: 'incoming',
      }),
    ]);
    assert.equal(alphaUploaded.ok, true, JSON.stringify(alphaUploaded));
    assert.equal(betaUploaded.ok, true, JSON.stringify(betaUploaded));
    assert.notEqual(alphaUploaded.data.operationId, betaUploaded.data.operationId);
    assert.deepEqual(await readFile(join(alphaRoot, 'incoming/alpha.bin')), alphaContent);
    assert.deepEqual(await readFile(join(betaRoot, 'incoming/beta.bin')), betaContent);

    const [alphaDownloaded, betaDownloaded] = await Promise.all([
      request(socketPath, {
        op: 'transfer.download',
        taskId: 'alpha',
        root: alphaRoot,
        files: ['incoming/alpha.bin'],
        destination: alphaDownload,
      }),
      request(socketPath, {
        op: 'transfer.download',
        taskId: 'beta',
        root: betaRoot,
        files: ['incoming/beta.bin'],
        destination: betaDownload,
      }),
    ]);
    assert.equal(alphaDownloaded.ok, true, JSON.stringify(alphaDownloaded));
    assert.equal(betaDownloaded.ok, true, JSON.stringify(betaDownloaded));
    assert.deepEqual(await readFile(join(alphaDownload, 'alpha.bin')), alphaContent);
    assert.deepEqual(await readFile(join(betaDownload, 'beta.bin')), betaContent);
    assert.equal(alphaDownloaded.data.files[0].hash,
      createHash('sha256').update(alphaContent).digest('hex'));
    assert.equal(betaDownloaded.data.files[0].hash,
      createHash('sha256').update(betaContent).digest('hex'));
    assert.ok(maxActive >= 2, `expected concurrent transfer commands, max active was ${maxActive}`);
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('transfer recovery keeps the task blocked when final content is ambiguous', {
  timeout: 30_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-transfer-test-'));
  const socketPath = join(directory, 'worker.sock');
  const cloudRoot = join(directory, 'cloud');
  const uploadRoot = join(directory, 'upload');
  await mkdir(cloudRoot, { recursive: true });
  await mkdir(uploadRoot);
  const sourcePath = join(uploadRoot, 'ambiguous.bin');
  await writeFile(sourcePath, 'expected');
  const baseDriver = shellDriver();
  let calls = 0;
  const worker = await createWorker({
    socketPath,
    driver: {
      ...baseDriver,
      async run(task) {
        calls += 1;
        if (calls === 2) {
          const error = new Error('commit submission was lost');
          error.code = 'submission_unknown';
          throw error;
        }
        return baseDriver.run(task);
      },
    },
  });

  try {
    const uploaded = await request(socketPath, {
      op: 'transfer.upload',
      taskId: 'alpha',
      root: cloudRoot,
      sources: [sourcePath],
      path: '.',
    });
    assert.equal(uploaded.error.code, 'submission_unknown');
    await writeFile(join(cloudRoot, 'ambiguous.bin'), 'different content');

    const checked = await request(socketPath, {
      op: 'transfer.check',
      taskId: 'alpha',
      root: cloudRoot,
      operationId: uploaded.error.operationId,
    });
    assert.equal(checked.ok, true, JSON.stringify(checked));
    assert.equal(checked.data.status, 'content_mismatch');
    assert.equal(await readFile(join(cloudRoot, 'ambiguous.bin'), 'utf8'),
      'different content');

    const blocked = await request(socketPath, {
      op: 'file.read',
      taskId: 'alpha',
      root: cloudRoot,
      path: 'ambiguous.bin',
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.error.code, 'task_blocked');
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('a cloud source changed during download is rejected without a partial file', {
  timeout: 30_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-transfer-test-'));
  const socketPath = join(directory, 'worker.sock');
  const cloudRoot = join(directory, 'cloud');
  const destination = join(directory, 'download');
  await mkdir(cloudRoot, { recursive: true });
  await mkdir(destination);
  const cloudPath = join(cloudRoot, 'changing.bin');
  await writeFile(cloudPath, Buffer.alloc(40 * 1024, 0x31));
  const baseDriver = shellDriver();
  let calls = 0;
  const worker = await createWorker({
    socketPath,
    driver: {
      ...baseDriver,
      async run(task) {
        calls += 1;
        if (calls === 2) {
          await writeFile(cloudPath, Buffer.alloc(40 * 1024, 0x32));
        }
        return baseDriver.run(task);
      },
    },
  });

  try {
    const downloaded = await request(socketPath, {
      op: 'transfer.download',
      taskId: 'alpha',
      root: cloudRoot,
      files: ['changing.bin'],
      destination,
    });
    assert.equal(downloaded.ok, false);
    assert.equal(downloaded.error.code, 'source_changed');
    assert.deepEqual(await readdir(destination), []);

    const listed = await request(socketPath, {
      op: 'file.list',
      taskId: 'alpha',
      root: cloudRoot,
      path: '.',
    });
    assert.equal(listed.ok, true, JSON.stringify(listed));
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
});
