import assert from 'node:assert/strict';
import { access, mkdtemp, realpath, rm } from 'node:fs/promises';
import Module from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const extensionPath = fileURLToPath(new URL('../extension/extension.js', import.meta.url));

function fakeVscode(root, panels, commands) {
  return {
    StatusBarAlignment: { Right: 2 },
    ViewColumn: { Beside: -2 },
    Uri: {
      file(path) {
        return { scheme: 'file', fsPath: path };
      },
    },
    commands: {
      registerCommand(name, callback) {
        commands.set(name, callback);
        return { dispose() {} };
      },
    },
    workspace: {
      workspaceFolders: [{
        uri: { scheme: 'file', fsPath: root },
      }],
      fs: {},
    },
    window: {
      createWebviewPanel() {
        const panel = {
          webview: {
            html: '',
            postMessage: null,
            onDidReceiveMessage(callback) {
              this.receive = callback;
            },
          },
          onDidDispose(callback) {
            this.disposeCallback = callback;
          },
          dispose() {
            this.disposeCallback?.();
          },
        };
        panels.push(panel);
        return panel;
      },
      createStatusBarItem() {
        return {
          show() {},
          dispose() {},
        };
      },
    },
  };
}

async function bridgeRequest(panel, sequence, type, payload = {}) {
  let reply;
  panel.webview.postMessage = async message => {
    reply = message;
  };
  await panel.webview.receive({
    type,
    requestId: String(sequence),
    ...payload,
  });
  assert.ok(reply, `${type} did not produce a reply`);
  assert.equal(reply.requestId, String(sequence));
  if (!reply.ok) {
    const error = new Error(reply.error?.message ?? `${type} failed`);
    error.code = reply.error?.code;
    throw error;
  }
  return reply.data;
}

test('the bridge retains full logs and cancels only the requested execution', {
  timeout: 20_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'cide-extension-test-'));
  const panels = [];
  const commands = new Map();
  const vscode = fakeVscode(root, panels, commands);
  const originalLoad = Module._load;
  Module._load = function load(request, parent, isMain) {
    if (request === 'vscode') return vscode;
    return originalLoad.apply(this, [request, parent, isMain]);
  };
  delete require.cache[extensionPath];
  const extension = require(extensionPath);
  const context = { subscriptions: [] };
  let sequence = 0;
  try {
    extension.activate(context);
    const command = commands.get('cide.openTransferBridge');
    assert.equal(typeof command, 'function');
    command();
    assert.equal(panels.length, 1);
    const panel = panels[0];

    const operationId = 'extension-background-a';
    const started = await bridgeRequest(panel, ++sequence, 'exec.start', {
      operationId,
      command: [
        "printf 'BEGIN_EXTENSION_LOG\\n'",
        "head -c 70000 /dev/zero | tr '\\0' X",
        "printf '\\nEND_EXTENSION_LOG\\n'",
        'sleep 30',
      ].join('; '),
      timeoutMs: 60_000,
    });
    assert.equal(started.status, 'started');
    assert.equal(started.operationId, operationId);

    const chunks = [];
    let offset = 0;
    const logDeadline = performance.now() + 3_000;
    do {
      const chunk = await bridgeRequest(panel, ++sequence, 'exec.log', {
        operationId,
        offset,
        maxBytes: 32 * 1024,
      });
      chunks.push(Buffer.from(chunk.contentBase64, 'base64'));
      offset = chunk.nextOffset;
      if (Buffer.concat(chunks).includes(Buffer.from('END_EXTENSION_LOG'))) break;
      await sleep(25);
    } while (performance.now() < logDeadline);
    const completeLog = Buffer.concat(chunks);
    assert.ok(completeLog.length > 70_000, `log bytes: ${completeLog.length}`);
    assert.match(completeLog.toString('utf8'), /^BEGIN_EXTENSION_LOG\nX+/);
    assert.match(completeLog.toString('utf8'), /END_EXTENSION_LOG\n$/);

    const cancelled = await bridgeRequest(panel, ++sequence, 'exec.cancel', {
      operationId,
    });
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelled.result.exitCode, 130);
    assert.equal(cancelled.result.cancelled, true);
    assert.equal(cancelled.result.timedOut, false);
    assert.equal(cancelled.result.logComplete, true);
    assert.equal(cancelled.result.logBytes, completeLog.length);

    const status = await bridgeRequest(panel, ++sequence, 'exec.status', {
      operationId,
    });
    assert.equal(status.state, 'complete');
    assert.equal(status.result.exitCode, 130);
    assert.equal(status.result.outputTruncated, true);

    const discarded = await bridgeRequest(panel, ++sequence, 'exec.discard', {
      operationId,
    });
    assert.equal(discarded.discarded, true);
    await assert.rejects(access(join(root, '.cide-jobs')));
  } finally {
    extension.deactivate();
    for (const panel of panels) panel.dispose();
    delete require.cache[extensionPath];
    Module._load = originalLoad;
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('the bridge proves its workspace and returns per-process identity', {
  timeout: 20_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'cide-extension-test-'));
  const panels = [];
  const commands = new Map();
  const vscode = fakeVscode(root, panels, commands);
  const originalLoad = Module._load;
  Module._load = function load(request, parent, isMain) {
    if (request === 'vscode') return vscode;
    return originalLoad.apply(this, [request, parent, isMain]);
  };
  delete require.cache[extensionPath];
  const extension = require(extensionPath);
  const context = { subscriptions: [] };
  let sequence = 0;
  try {
    extension.activate(context);
    commands.get('cide.openTransferBridge')();
    const panel = panels[0];

    const workspace = await bridgeRequest(panel, ++sequence, 'workspace');
    assert.equal(workspace.root, await realpath(root));
    assert.match(workspace.instanceId, /^[0-9a-f]{64}$/);

    const operationId = 'workspace-identity-operation';
    const started = await bridgeRequest(panel, ++sequence, 'exec.start', {
      operationId,
      command: 'sleep 0.1',
      timeoutMs: 5_000,
    });
    assert.equal(started.status, 'started');
    assert.equal(started.bridgeInstanceId, workspace.instanceId);
    assert.equal(Number.isSafeInteger(started.processId) && started.processId > 0, true);

    const cancelled = await bridgeRequest(panel, ++sequence, 'exec.cancel', {
      operationId,
    });
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelled.result.bridgeInstanceId, workspace.instanceId);
    assert.equal(cancelled.result.processId, started.processId);

    const timedOut = await bridgeRequest(panel, ++sequence, 'exec.run', {
      operationId: 'timeout-with-clean-exit',
      command: "trap 'exit 0' TERM; while :; do sleep 0.1; done",
      timeoutMs: 500,
      maximumWaitMs: 5_000,
    });
    assert.equal(timedOut.result.timedOut, true);
    assert.equal(timedOut.result.exitCode, 124);
  } finally {
    extension.deactivate();
    for (const panel of panels) panel.dispose();
    delete require.cache[extensionPath];
    Module._load = originalLoad;
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('a replacement bridge reattaches a completed background job from task files', {
  timeout: 20_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'cide-extension-test-'));
  const panels = [];
  const commands = new Map();
  const vscode = fakeVscode(root, panels, commands);
  const originalLoad = Module._load;
  Module._load = function load(request, parent, isMain) {
    if (request === 'vscode') return vscode;
    return originalLoad.apply(this, [request, parent, isMain]);
  };
  delete require.cache[extensionPath];
  const extension = require(extensionPath);
  const context = { subscriptions: [] };
  let sequence = 0;
  try {
    extension.activate(context);
    const openBridge = commands.get('cide.openTransferBridge');
    openBridge();
    const originalPanel = panels[0];
    const operationId = 'extension-recover-after-tab-loss';
    const started = await bridgeRequest(originalPanel, ++sequence, 'exec.start', {
      operationId,
      command: "printf 'durable-start\\n'; sleep 0.4; printf 'durable-end\\n'; exit 7",
      timeoutMs: 10_000,
    });
    assert.equal(started.status, 'started');

    originalPanel.dispose();
    openBridge();
    const replacementPanel = panels[1];
    let status;
    const deadline = performance.now() + 3_000;
    do {
      status = await bridgeRequest(replacementPanel, ++sequence, 'exec.status', {
        operationId,
      });
      if (status.state === 'complete') break;
      await sleep(25);
    } while (performance.now() < deadline);
    assert.equal(status.state, 'complete');
    assert.equal(status.result.exitCode, 7);
    assert.equal(status.result.cancelled, false);
    assert.match(status.result.output, /durable-start/);
    assert.match(status.result.output, /durable-end/);

    const log = await bridgeRequest(replacementPanel, ++sequence, 'exec.log', {
      operationId,
      offset: 0,
      maxBytes: 32 * 1024,
    });
    assert.match(Buffer.from(log.contentBase64, 'base64').toString(), /durable-end/);

    const discarded = await bridgeRequest(replacementPanel, ++sequence, 'exec.discard', {
      operationId,
    });
    assert.equal(discarded.discarded, true);
    await assert.rejects(access(join(root, '.cide-jobs')));
  } finally {
    extension.deactivate();
    for (const panel of panels) panel.dispose();
    delete require.cache[extensionPath];
    Module._load = originalLoad;
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
