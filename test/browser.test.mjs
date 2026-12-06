import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import puppeteer from 'puppeteer-core';
import { requestWorker } from '../src/client.mjs';
import { buildFileCommand } from '../src/file-operations.mjs';
import { createPuppeteerDriver } from '../src/puppeteer-driver.mjs';
import { buildTransferCommand, parseTransferResponse } from '../src/transfer-operations.mjs';
import { createWorker } from '../src/worker.mjs';

// A real Chrome shares the host, so its budget follows the machine, not the diff. The wrapper in
// scripts/run-browser-tests.mjs sets this and distinguishes a timeout from an assertion failure.
const BROWSER_BUDGET_MS = Number(process.env.CIDE_BROWSER_BUDGET_MS ?? 90_000);

async function waitForFixtureEvent(events, predicate, description) {
  const deadline = performance.now() + 5_000;
  do {
    const event = events.find(predicate);
    if (event) return event;
    await new Promise(resolve => setTimeout(resolve, 20));
  } while (performance.now() < deadline);
  throw new Error(`${description} was not recorded: ${JSON.stringify(events)}`);
}

const editor = `<!doctype html><main class="monaco-workbench">
<section class="terminal-editor"></section>
<div class="quick-input-widget" hidden>
  <input><div class="quick-input-list"><div class="monaco-list-row focused">
    <span class="label-name">Terminal: Create New Terminal in Editor Area</span>
  </div></div>
</div>
<script>
const tty = '/dev/pts/FIXTURE_TTY';
const pid = FIXTURE_PID;
const root = new URLSearchParams(location.search).get('folder');
async function sha256Prefix(value) {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(value),
  );
  return [...new Uint8Array(digest)].map(byte =>
    byte.toString(16).padStart(2, '0')).join('').slice(0, 40);
}
const workbench = document.querySelector('.monaco-workbench');
workbench.addEventListener('keydown', event => {
  if (event.key === 'F1') {
    document.querySelector('.quick-input-widget').hidden = false;
  } else if (event.key === 'Escape') {
    document.querySelector('.quick-input-widget').hidden = true;
  }
});
const input = document.querySelector('.quick-input-widget input');
input.addEventListener('keydown', event => {
  if (event.key === 'Enter' &&
      input.value === '>Terminal: Create New Terminal in Editor Area') {
    document.querySelector('.quick-input-widget').hidden = true;
    if (root.endsWith('/terminal-failure')) {
      return;
    }
    const host = document.querySelector('.terminal-editor');
    host.innerHTML = '<div class="xterm"><textarea class="xterm-helper-textarea"></textarea><pre class="xterm-accessibility-tree">$ </pre></div>';
    const ta = host.querySelector('textarea'), out = host.querySelector('pre');
    let line = '';
    ta.addEventListener('paste', event => {
      line = event.clipboardData.getData('text/plain');
      event.preventDefault();
      window.fixtureAfterTerminalPaste?.(line, ta);
    });
    ta.addEventListener('keydown', async event => {
      if (event.key !== 'Enter' || !line) return;
      event.preventDefault();
      const wrapped = line;
      line = '';
      const op = wrapped.match(/__CIDE_START_([a-zA-Z0-9-]+)__/)?.[1];
      const payload = wrapped.match(/printf '%s' '([A-Za-z0-9+/=]+)' \\| base64 -d \\| bash/)?.[1];
      if (!op || !payload) return;
      const command = atob(payload);
      if (await window.fixtureHandleTerminalCommand?.({ command, op, root, tty, pid, out })) return;
      out.textContent += '\\n__CIDE_START_' + op + '__\\n';
      out.textContent += '__CIDE_TTY_' + op + '__ ' + tty + '\\n';
      out.textContent += '__CIDE_PID_' + op + '__ ' + pid + '\\n';
      out.textContent += '__CIDE_TIME_' + op + '__ ' + Date.now() + '\\n';
      out.textContent += '__CIDE_CWD_' + op + '__ ' + await sha256Prefix(root) + '\\n';
      await fetch('/event?type=start&tty=' + encodeURIComponent(tty) +
        '&command=' + encodeURIComponent(command));
      if (command.includes('CIDE_VANISH')) {
        document.querySelector('.xterm').remove();
        return;
      }
      const output = window.fixtureTerminalOutput?.(command, op) ??
        command.match(/printf '([^']*)';/)?.[1].replaceAll('\\\\n', '\\n') ?? '';
      if (output) out.textContent += output;
      const sleepSeconds = Number(command.match(/sleep ([0-9.]+)/)?.[1] ?? 0);
      if (sleepSeconds) await new Promise(resolve => setTimeout(resolve, sleepSeconds * 1000));
      const rc = Number(command.match(/exit (\\d+)/)?.[1] ?? 0);
      const endedAt = Date.now();
      await fetch('/event?type=end&tty=' + encodeURIComponent(tty));
      out.textContent += '\\n__CIDE_END_' + op + '__ ' + endedAt + ' ' + rc + '\\n';
    });
  }
});
</script></main>`;

test('two tasks overlap and failed terminal setup cleans its new target', {
  timeout: BROWSER_BUDGET_MS,
}, async () => {
  const browserPath = process.env.CIDE_CHROME ??
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const profile = await mkdtemp(join(tmpdir(), 'cide-browser-test-'));
  let terminalCounter = 1000;
  const fixtureEvents = [];
  const inner = createServer((req, res) => {
    if (req.url.startsWith('/event')) {
      const event = new URL(req.url, 'http://localhost').searchParams;
      fixtureEvents.push({
        type: event.get('type'),
        tty: event.get('tty'),
        at: performance.now(),
      });
      res.writeHead(204).end();
      return;
    }
    terminalCounter += 1;
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(
      editor.replaceAll('FIXTURE_TTY', String(terminalCounter))
        .replaceAll('FIXTURE_PID', String(terminalCounter)),
    );
  }).listen(0, '127.0.0.1');
  await once(inner, 'listening');
  const bridge = `<!doctype html><title>CIDE Bridge Fixture</title><script>
const operations = new Map();
const operationLogs = new Map();
const bridgeRoot = new URLSearchParams(location.search).get('folder') ?? '/cloud/alpha';
const bridgeInstanceId = 'bridge-instance-' + encodeURIComponent(bridgeRoot);
let nextProcessId = bridgeRoot === '/cloud/beta' ? 7300 : 7200;
async function record(action) {
  await fetch('/exec-event?action=' + encodeURIComponent(action));
}
const fileInput = document.createElement('input');
fileInput.type = 'file';
fileInput.multiple = true;
fileInput.style.display = 'none';
document.documentElement.append(fileInput);
const bridge = {
  marker: 'cide-transfer-bridge-v1',
  capabilities() {
    return {
      exec: true,
      execAsync: true,
      execRun: true,
      execLog: true,
      execCancel: true,
      file: false,
      transfer: true,
    };
  },
  workspace() {
    return { root: bridgeRoot, instanceId: bridgeInstanceId };
  },
  prepareUpload(manifest) {
    fileInput.onchange = () => {
      operations.set(manifest.operationId, { state: 'choosing', direction: 'upload' });
      if (manifest.operationId === 'bridge-upload-lost') {
        setTimeout(() => window.frameElement.remove(), 20);
      }
    };
    fileInput.click();
    return true;
  },
  async inspect(paths) {
    return {
      files: paths.map(path => ({
        path,
        exists: true,
        type: 'file',
        size: 2,
        hash: '0'.repeat(64),
      })),
    };
  },
  async openDownload(file) {
    if (file.path === 'cdp-lost.bin') throw new Error('bridge RPC was lost');
    if (file.path === 'cdp-protocol-error.bin') {
      throw Object.assign(new Error('CDP session closed'), { code: -32000 });
    }
    return {
      path: file.path,
      canonicalPath: '/cloud/alpha/' + file.path,
      size: 2,
      hash: '0'.repeat(64),
    };
  },
  async readDownloadChunk() {
    return {
      offset: 0,
      bytesRead: 2,
      nextOffset: 2,
      contentBase64: 'AA==',
    };
  },
  closeDownload() {
    return { closed: true };
  },
  async runExec(payload) {
    await record('run');
    return this.startExec(payload, false).then(async started => {
      if (!started.ok) return started;
      const status = await this.waitExecStatus(payload.operationId, payload.maximumWaitMs);
      return { ok: true, data: status };
    });
  },
  async startExec(payload, shouldRecord = true) {
    if (shouldRecord) await record('start');
    const identity = {
      bridgeInstanceId,
      processId: nextProcessId++,
    };
    if (payload.command.includes('CIDE_BACKGROUND_RPC_LOST')) {
      throw Object.assign(new Error('CDP session closed during start'), { code: -32000 });
    }
    if (payload.command.includes('CIDE_BACKGROUND_ERROR')) {
      operations.set(payload.operationId, {
        state: 'error',
        operationId: payload.operationId,
        ...identity,
        error: {
          code: 'command_failed',
          message: 'the bridge process failed after start',
        },
      });
      return {
        ok: true,
        data: { status: 'started', operationId: payload.operationId, ...identity },
      };
    }
    if (payload.command.includes('CIDE_BACKGROUND_FAIL')) {
      operations.set(payload.operationId, {
        state: 'complete',
        operationId: payload.operationId,
        ...identity,
        result: {
          exitCode: 7,
          output: 'failed\\n',
          outputTruncated: false,
          timedOut: false,
          cancelled: false,
          signal: null,
          logComplete: true,
          logBytes: 7,
          ...identity,
        },
      });
      return {
        ok: true,
        data: { status: 'started', operationId: payload.operationId, ...identity },
      };
    }
    if (payload.command.includes('CIDE_BACKGROUND_TIMEOUT')) {
      operations.set(payload.operationId, {
        state: 'complete',
        operationId: payload.operationId,
        ...identity,
        result: {
          exitCode: 124,
          output: 'timed out\\n',
          outputTruncated: false,
          timedOut: true,
          cancelled: false,
          signal: 'SIGTERM',
          logComplete: true,
          logBytes: 10,
          ...identity,
        },
      });
      return {
        ok: true,
        data: { status: 'started', operationId: payload.operationId, ...identity },
      };
    }
    if (payload.command.includes('CIDE_BACKGROUND_A')) {
      operationLogs.set(payload.operationId, 'alpha background log\\nsecond line\\n');
      operations.set(payload.operationId, { state: 'running', ...identity });
      return {
        ok: true,
        data: { status: 'started', operationId: payload.operationId, ...identity },
      };
    }
    if (payload.command.includes('CIDE_BACKGROUND_B')) {
      operationLogs.set(payload.operationId, 'beta background log\\n');
      operations.set(payload.operationId, { state: 'running', ...identity });
      setTimeout(() => operations.set(payload.operationId, {
        state: 'complete',
        operationId: payload.operationId,
        ...identity,
        result: {
          exitCode: 0,
          output: 'beta background log\\n',
          outputTruncated: false,
          timedOut: false,
          signal: null,
          ...identity,
        },
      }), 30);
      return {
        ok: true,
        data: { status: 'started', operationId: payload.operationId, ...identity },
      };
    }
    const result = payload.command.includes('CIDE_BRIDGE_FAIL')
      ? {
          exitCode: 7,
          output: 'bridge-fail\\n',
          outputTruncated: false,
          timedOut: false,
          signal: null,
          ...identity,
        }
      : {
          exitCode: 0,
          output: 'bridge-ok\\n',
          outputTruncated: false,
          timedOut: false,
          signal: null,
          ...identity,
        };
    if (payload.command.includes('CIDE_BRIDGE_UNKNOWN')) {
      operations.set(payload.operationId, { state: 'missing' });
    } else {
      operations.set(payload.operationId, { state: 'running', ...identity });
      setTimeout(() => operations.set(payload.operationId, {
        state: 'complete',
        operationId: payload.operationId,
        ...identity,
        result,
      }), 30);
    }
    return {
      ok: true,
      data: { status: 'started', operationId: payload.operationId, ...identity },
    };
  },
  getExecStatus(operationId) {
    return operations.get(operationId) ?? { state: 'missing' };
  },
  async waitExecStatus(operationId, maximumWaitMs) {
    const deadline = Date.now() + maximumWaitMs;
    while (true) {
      const status = operations.get(operationId) ?? { state: 'missing' };
      if (status.state !== 'running' || Date.now() >= deadline) return status;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  },
  readExecLog({ operationId, offset, maxBytes }) {
    const bytes = new TextEncoder().encode(operationLogs.get(operationId) ?? '');
    const chunk = bytes.slice(offset, offset + maxBytes);
    let binary = '';
    for (const byte of chunk) binary += String.fromCharCode(byte);
    return {
      offset,
      nextOffset: offset + chunk.length,
      totalBytes: bytes.length,
      contentBase64: btoa(binary),
      complete: offset + chunk.length === bytes.length,
    };
  },
  cancelExec({ operationId }) {
    const status = operations.get(operationId);
    if (!status || status.state !== 'running') return { status };
    const result = {
      exitCode: 130,
      output: operationLogs.get(operationId) ?? '',
      outputTruncated: false,
      timedOut: false,
      cancelled: true,
      signal: 'SIGTERM',
      bridgeInstanceId: status.bridgeInstanceId,
      processId: status.processId,
    };
    operations.set(operationId, {
      state: 'complete',
      operationId,
      bridgeInstanceId: status.bridgeInstanceId,
      processId: status.processId,
      result,
    });
    return { status: 'cancelled', result };
  },
};
window.__CIDE_TRANSFER_BRIDGE__ = bridge;
document.documentElement.dataset.cideTransferBridge = bridge.marker;
</script>`;
  const outer = createServer((req, res) => {
    if (req.url.startsWith('/exec-event')) {
      execEvents.push(new URL(req.url, 'http://localhost').searchParams.get('action'));
      res.writeHead(204).end();
    } else if (req.url.startsWith('/bridge')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(bridge);
    } else if (req.url.startsWith('/editor')) {
      const folder = new URL(req.url, 'http://localhost').searchParams.get('folder');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(
        `<title>cloud-ide-bridge-test</title>`
        + `<iframe src="/bridge?folder=${encodeURIComponent(folder)}"></iframe>`
        + `<iframe src="http://localhost:${inner.address().port}/editor?folder=${encodeURIComponent(folder)}"></iframe>`,
      );
    } else {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end('<title>foreground</title>');
    }
  }).listen(0, '127.0.0.1');
  await once(outer, 'listening');
  const execEvents = [];
  const origin = `http://127.0.0.1:${outer.address().port}`;
  const chrome = spawn(browserPath, [
    '--headless=new', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
    '--no-first-run', `--user-data-dir=${profile}`, `${origin}/foreground`,
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  let browser;
  let driver;
  try {
    const endpoint = await new Promise((resolve, reject) => {
      chrome.stderr.on('data', chunk => {
        const found = String(chunk).match(/DevTools listening on (ws:\/\/\S+)/);
        if (found) resolve(found[1]);
      });
      chrome.once('error', reject);
      chrome.once('exit', code => reject(new Error(`Chrome exited: ${code}`)));
    });
    browser = await puppeteer.connect({ browserWSEndpoint: endpoint, defaultViewport: null });
    const [foreground] = await browser.pages();
    await foreground.waitForFunction(() => document.title === 'foreground');

    driver = createPuppeteerDriver({
      fixture: true,
      entryUrl: `${origin}/editor?folder=%2Ffixture`,
      endpoints: [endpoint],
    });
    const alpha = { taskId: 'alpha', root: '/cloud/alpha' };
    const beta = { taskId: 'beta', root: '/cloud/beta' };
    await Promise.all([driver.ensureTask(alpha), driver.ensureTask(beta)]);

    const runStartedAt = performance.now();
    const [alphaResult, betaResult] = await Promise.all([
      driver.run({
        ...alpha, command: "printf 'alpha\\n'; sleep 0.35; exit 0", timeoutMs: 10_000,
      }),
      driver.run({
        ...beta, command: "printf 'beta\\n'; sleep 0.08; exit 7", timeoutMs: 10_000,
      }),
    ]);
    assert.equal(alphaResult.exitCode, 0);
    assert.equal(alphaResult.output, 'alpha\n');
    assert.equal(betaResult.exitCode, 7);
    assert.equal(betaResult.output, 'beta\n');
    assert.notEqual(alphaResult.tty, betaResult.tty);
    assert.notEqual(alphaResult.pid, betaResult.pid);
    const [alphaStart, alphaEnd, betaStart] = await Promise.all([
      waitForFixtureEvent(fixtureEvents,
        event => event.at > runStartedAt &&
          event.type === 'start' && event.tty === alphaResult.tty,
        'alpha start'),
      waitForFixtureEvent(fixtureEvents,
        event => event.at > runStartedAt &&
          event.type === 'end' && event.tty === alphaResult.tty,
        'alpha end'),
      waitForFixtureEvent(fixtureEvents,
        event => event.at > runStartedAt &&
          event.type === 'start' && event.tty === betaResult.tty,
        'beta start'),
    ]);
    assert.equal(betaStart.at < alphaEnd.at, true, JSON.stringify(fixtureEvents));
    assert.equal(await foreground.evaluate(() => document.visibilityState), 'visible');

    const bridgeResult = await driver.executeCommand({
      ...alpha,
      command: 'CIDE_BRIDGE_OK',
      operationId: 'bridge-ok',
      timeoutMs: 5_000,
    });
    assert.equal(bridgeResult.exitCode, 0);
    assert.equal(bridgeResult.output, 'bridge-ok\n');
    assert.equal(bridgeResult.tty, null);
    assert.equal(bridgeResult.pid, null);
    assert.equal(bridgeResult.bridgeInstanceId,
      `bridge-instance-${encodeURIComponent('/cloud/alpha')}`);
    assert.equal(Number.isSafeInteger(bridgeResult.processId), true);
    assert.deepEqual(execEvents, ['run']);

    const alphaPage = await browser.targets()
      .find(target => target._targetId === alphaResult.targetId)
      .page();
    const alphaBridgeFrame = alphaPage.frames()
      .find(frame => frame.url().includes('/bridge'));
    await alphaBridgeFrame.goto(
      `${origin}/bridge?folder=${encodeURIComponent('/cloud/mismatch')}`,
      { waitUntil: 'domcontentloaded' },
    );
    await assert.rejects(
      driver.executeCommand({
        ...alpha,
        command: 'CIDE_BRIDGE_OK',
        operationId: 'bridge-workspace-mismatch',
        timeoutMs: 5_000,
      }),
      error => error.code === 'workspace_mismatch' &&
        error.details?.submitted === false &&
        error.details?.phase === 'bridge_preflight',
    );
    assert.deepEqual(execEvents, ['run']);
    await alphaBridgeFrame.goto(
      `${origin}/bridge?folder=${encodeURIComponent('/cloud/alpha')}`,
      { waitUntil: 'domcontentloaded' },
    );

    const backgroundA = await driver.startBackgroundCommand({
      ...alpha,
      command: 'CIDE_BACKGROUND_A',
      operationId: 'background-a',
      timeoutMs: 60_000,
    });
    const backgroundB = await driver.startBackgroundCommand({
      ...beta,
      command: 'CIDE_BACKGROUND_B',
      operationId: 'background-b',
      timeoutMs: 60_000,
    });
    assert.equal(backgroundA.status, 'running');
    assert.equal(backgroundA.targetId, alphaResult.targetId);
    assert.equal(backgroundA.bridgeInstanceId, bridgeResult.bridgeInstanceId);
    assert.equal(Number.isSafeInteger(backgroundA.processId), true);
    assert.equal(backgroundB.status, 'running');
    assert.equal(backgroundB.targetId, betaResult.targetId);
    assert.equal(backgroundB.bridgeInstanceId,
      `bridge-instance-${encodeURIComponent('/cloud/beta')}`);
    assert.notEqual(backgroundA.processId, backgroundB.processId);

    await assert.rejects(
      driver.startBackgroundCommand({
        ...alpha,
        command: 'CIDE_BACKGROUND_RPC_LOST',
        operationId: 'background-rpc-lost',
        timeoutMs: 60_000,
      }),
      error => error.code === 'submission_unknown' &&
        error.retryable === false &&
        error.operationId === 'background-rpc-lost',
    );

    const backgroundError = await driver.startBackgroundCommand({
      ...alpha,
      command: 'CIDE_BACKGROUND_ERROR',
      operationId: 'background-error',
      timeoutMs: 60_000,
    });
    assert.equal(backgroundError.status, 'running');
    await new Promise(resolve => setTimeout(resolve, 20));
    const errorStatus = await driver.commandStatus({
      taskId: 'alpha',
      operationId: 'background-error',
    });
    assert.equal(errorStatus.status, 'unknown');
    assert.equal(errorStatus.exitCode, null);
    assert.equal(errorStatus.error.code, 'job_state_unknown');

    await driver.startBackgroundCommand({
      ...alpha,
      command: 'CIDE_BACKGROUND_FAIL',
      operationId: 'background-fail',
      timeoutMs: 60_000,
    });
    const failedStatus = await driver.commandStatus({
      taskId: 'alpha',
      operationId: 'background-fail',
    });
    assert.equal(failedStatus.status, 'command_failed');
    assert.equal(failedStatus.exitCode, 7);

    await driver.startBackgroundCommand({
      ...alpha,
      command: 'CIDE_BACKGROUND_TIMEOUT',
      operationId: 'background-timeout',
      timeoutMs: 60_000,
    });
    const timedOutStatus = await driver.commandStatus({
      taskId: 'alpha',
      operationId: 'background-timeout',
    });
    assert.equal(timedOutStatus.status, 'timed_out');
    assert.equal(timedOutStatus.exitCode, 124);
    assert.equal(timedOutStatus.timedOut, true);

    const logChunks = [];
    let logOffset = 0;
    do {
      const chunk = await driver.commandLogs({
        taskId: 'alpha',
        operationId: 'background-a',
        offset: logOffset,
        maxBytes: 9,
      });
      const bytes = Buffer.from(chunk.contentBase64, 'base64');
      logChunks.push(bytes);
      logOffset = chunk.nextOffset;
      if (chunk.complete) break;
    } while (logOffset < 32);
    assert.equal(
      Buffer.concat(logChunks).toString('utf8'),
      'alpha background log\nsecond line\n',
    );

    const cancelledBackground = await driver.cancelBackgroundCommand({
      taskId: 'alpha',
      operationId: 'background-a',
    });
    assert.equal(cancelledBackground.status, 'cancelled');
    assert.equal(cancelledBackground.cancelled, true);
    assert.equal(cancelledBackground.exitCode, 130);

    let betaBackground;
    const betaDeadline = performance.now() + 2_000;
    do {
      betaBackground = await driver.commandStatus({
        taskId: 'beta',
        operationId: 'background-b',
      });
      if (betaBackground.status !== 'running') break;
      await new Promise(resolve => setTimeout(resolve, 20));
    } while (performance.now() < betaDeadline);
    assert.equal(betaBackground.status, 'succeeded');
    assert.equal(betaBackground.output, 'beta background log\n');

    await assert.rejects(
      driver.transferDownload({
        ...alpha,
        operationId: 'bridge-download-truncated',
        files: ['truncated.bin'],
        onFile() {
          throw new Error('truncated content must not be written');
        },
      }),
      error => error.code === 'transfer_incomplete' && error.retryable === true,
    );

    await assert.rejects(
      driver.transferDownload({
        ...alpha,
        operationId: 'bridge-download-rpc-lost',
        files: ['cdp-lost.bin'],
        onFile() {
          throw new Error('lost download must not be written');
        },
      }),
      error => error.code === 'transfer_incomplete' &&
        error.retryable === true &&
        error.details?.downloadIncomplete === true,
    );

    await assert.rejects(
      driver.transferDownload({
        ...alpha,
        operationId: 'bridge-download-coded-rpc-lost',
        files: ['cdp-protocol-error.bin'],
        onFile() {
          throw new Error('lost download must not be written');
        },
      }),
      error => error.code === 'transfer_incomplete' &&
        error.retryable === true &&
        error.details?.downloadIncomplete === true,
    );

    await assert.rejects(
      driver.executeCommand({
        ...alpha,
        command: 'CIDE_BRIDGE_UNKNOWN',
        operationId: 'bridge-unknown',
        timeoutMs: 5_000,
      }),
      error => error.code === 'submission_unknown' &&
        error.operationId === 'bridge-unknown' &&
        error.retryable === false,
    );

    await assert.rejects(
      driver.run({
        ...beta,
        command: "# CIDE_VANISH\nprintf 'vanish\\n'; sleep 0.2",
        timeoutMs: 500,
        operationId: 'after-submit',
      }),
      error => error.code === 'submission_unknown' &&
        error.operationId === 'after-submit' &&
        error.retryable === false,
    );

    const source = join(profile, 'bridge-upload-lost.bin');
    await writeFile(source, 'upload');
    await assert.rejects(
      driver.transferUpload({
        ...alpha,
        operationId: 'bridge-upload-lost',
        sources: [{
          name: 'bridge-upload-lost.bin',
          path: 'bridge-upload-lost.bin',
          localPath: source,
          size: 6,
          hash: '1'.repeat(64),
        }],
      }),
      error => error.code === 'submission_unknown' &&
        error.operationId === 'bridge-upload-lost' &&
        error.retryable === false,
    );

    const alphaState = await driver.ensureTask(alpha);
    const betaBeforeRecovery = (await driver.status()).tasks.find(task =>
      task.taskId === 'beta');
    assert.equal(typeof alphaState.ownershipToken, 'string');
    const restartedDriver = createPuppeteerDriver({
      fixture: true,
      entryUrl: `${origin}/editor?folder=%2Ffixture`,
      endpoints: [endpoint],
    });
    const reattached = await restartedDriver.ensureTask({
      ...alpha,
      ...alphaState,
    });
    assert.equal(reattached.targetId, alphaState.targetId);
    assert.equal(reattached.ownershipToken, alphaState.ownershipToken);
    assert.equal(reattached.recovery, 'attached');

    const admin = await browser.target().createCDPSession();
    const pagesBeforeTerminalFailure = (await admin.send('Target.getTargets')).targetInfos
      .filter(target => target.type === 'page')
      .map(target => target.targetId)
      .sort();
    await assert.rejects(
      driver.ensureTask({
        taskId: 'terminal-failure',
        root: '/cloud/terminal-failure',
        requiresTerminal: true,
      }),
      error => error.code === 'terminal_missing',
    );
    let pagesAfterTerminalFailure;
    const targetCleanupDeadline = performance.now() + 5_000;
    do {
      pagesAfterTerminalFailure = (await admin.send('Target.getTargets')).targetInfos
        .filter(target => target.type === 'page')
        .map(target => target.targetId)
        .sort();
      if (JSON.stringify(pagesAfterTerminalFailure) ===
          JSON.stringify(pagesBeforeTerminalFailure)) {
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 20));
    } while (performance.now() < targetCleanupDeadline);
    assert.deepEqual(pagesAfterTerminalFailure, pagesBeforeTerminalFailure);
    assert.equal(
      (await driver.status()).tasks.some(task => task.taskId === 'terminal-failure'),
      false,
    );
    const unrelated = await admin.send('Target.createTarget', {
      url: `${origin}/foreground`,
      background: true,
    });
    await assert.rejects(
      driver.closeOwnedTask({
        taskId: 'not-alpha',
        root: '/cloud/not-alpha',
        targetId: unrelated.targetId,
        ownershipToken: 'not-the-owner',
      }),
      error => error.code === 'target_mismatch',
    );
    const targetsAfterRefusedClose = await admin.send('Target.getTargets');
    assert.equal(targetsAfterRefusedClose.targetInfos.some(target =>
      target.targetId === unrelated.targetId && target.type === 'page'), true);
    await admin.send('Target.closeTarget', { targetId: unrelated.targetId });

    const nonTaskUrl = `${origin}/foreground`;
    await alphaPage.goto(nonTaskUrl, { waitUntil: 'domcontentloaded' });
    const { targetInfo: navigatedTarget } = await admin.send('Target.getTargetInfo', {
      targetId: alphaState.targetId,
    });
    assert.equal(navigatedTarget.url, nonTaskUrl);

    await assert.rejects(
      driver.closeOwnedTask({ ...alpha, ...alphaState }),
      { code: 'target_mismatch' },
    );
    const { targetInfos: targetsAfterNavigationClose } = await admin.send('Target.getTargets');
    const remainingTarget = targetsAfterNavigationClose.find(target =>
      target.targetId === alphaState.targetId);
    assert.equal(remainingTarget?.url, nonTaskUrl,
      'closing a task must leave its target open after navigation to a non-task page');

    const closedAlpha = await admin.send('Target.closeTarget', { targetId: alphaState.targetId });
    assert.equal(closedAlpha.success, true);
    // The close acknowledgement can arrive before Chrome removes the target.
    // Start recovery only after the browser's own listing confirms its absence.
    const closeDeadline = performance.now() + 5_000;
    let alphaStillListed;
    do {
      const { targetInfos } = await admin.send('Target.getTargets');
      alphaStillListed = targetInfos.some(target => target.targetId === alphaState.targetId);
      if (!alphaStillListed) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    } while (performance.now() < closeDeadline);
    assert.equal(alphaStillListed, false, 'Chrome must remove alpha before recovery');
    const recovered = await driver.ensureTask(alpha);
    assert.notEqual(recovered.targetId, alphaState.targetId);
    assert.equal(recovered.previousTargetId, alphaState.targetId);
    assert.equal(recovered.recovery, 'replaced_closed_target');
    const betaAfterRecovery = (await driver.status()).tasks.find(task =>
      task.taskId === 'beta');
    assert.equal(betaAfterRecovery.targetId, betaBeforeRecovery.targetId);
    const betaAfterCommand = await driver.executeCommand({
      ...beta,
      command: 'CIDE_BRIDGE_OK',
      operationId: 'beta-after-alpha-recovery',
      timeoutMs: 5_000,
    });
    assert.equal(betaAfterCommand.output, 'bridge-ok\n');

    const workerDirectory = await mkdtemp(join(tmpdir(), 'cide-worker-restart-'));
    const socketPath = join(workerDirectory, 'worker.sock');
    const firstWorker = await createWorker({ driver, socketPath });
    const startedJob = await requestWorker(socketPath, {
      op: 'run',
      taskId: 'beta',
      root: '/cloud/beta',
      command: 'CIDE_BACKGROUND_B',
      timeoutMs: 60_000,
      background: true,
    });
    assert.equal(startedJob.ok, true, JSON.stringify(startedJob));
    assert.equal(startedJob.data.status, 'running');
    await firstWorker.close();

    const resumedDriver = createPuppeteerDriver({
      fixture: true,
      entryUrl: `${origin}/editor?folder=%2Ffixture`,
      endpoints: [endpoint],
    });
    const resumedWorker = await createWorker({
      driver: resumedDriver,
      socketPath,
    });
    try {
      let resumedJob;
      const resumedDeadline = performance.now() + 2_000;
      do {
        resumedJob = await requestWorker(socketPath, {
          op: 'job.status',
          taskId: 'beta',
          root: '/cloud/beta',
          operationId: startedJob.data.operationId,
        });
        if (resumedJob.data?.status === 'succeeded') break;
        await new Promise(resolve => setTimeout(resolve, 20));
      } while (performance.now() < resumedDeadline);
      assert.equal(resumedJob.ok, true, JSON.stringify(resumedJob));
      assert.equal(resumedJob.data.status, 'succeeded');
      assert.equal(resumedJob.data.output, 'beta background log\n');
    } finally {
      await resumedWorker.close();
      await rm(workerDirectory, { recursive: true, force: true });
    }
    await restartedDriver.close();
  } finally {
    if (driver) await driver.close();
    if (browser) await browser.close();
    else chrome.kill();
    inner.closeAllConnections();
    outer.closeAllConnections();
    inner.close();
    outer.close();
    await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
test('Bridge update recovers an unconfirmed write after worker restart', {
  timeout: BROWSER_BUDGET_MS,
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-write-'));
  const root = join(directory, 'cloud');
  const socketPath = join(directory, 'worker.sock');
  const journalPath = join(directory, 'tasks.json');
  const path = 'notes.txt';
  const destination = join(root, path);
  const before = 'original\n';
  const after = 'committed\n';
  const hash = content => createHash('sha256').update(content).digest('hex');
  const originalHash = hash(before);
  const committedHash = hash(after);
  const unexpected = 'unexpected read-back\n';
  const wrongHash = hash(unexpected);
  const updates = [];
  const writes = [];
  const reads = [];
  let scenario;
  let worker;
  let browser;
  let chrome;
  const server = createServer(async (req, res) => {
    if (req.method === 'POST' && req.url === '/file') {
      try {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const message = JSON.parse(Buffer.concat(chunks));
        assert.equal(message.path, path);
        const bytes = await readFile(destination);
        let reply;
        if (message.action === 'update') {
          updates.push(message.operationId);
          if (message.expectedHash !== hash(bytes)) {
            reply = { ok: false, error: { code: 'stale_file', message: 'file changed' } };
          } else {
            const replacement = join(root, 'replacement');
            await writeFile(replacement, Buffer.from(message.contentBase64, 'base64'));
            await rename(replacement, destination);
            writes.push(message.operationId);
            if (scenario.rpcError) {
              res.writeHead(503).end(scenario.message);
              return;
            }
            reply = scenario.ack;
          }
        } else {
          assert.ok(['stat', 'read'].includes(message.action));
          reads.push(message.action);
          reply = { ok: true, data: {
            exists: true, path, hash: hash(bytes), contentBase64: bytes.toString('base64'),
          } };
        }
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(reply));
      } catch (error) {
        res.writeHead(500).end(error.message);
      }
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(`
      <!doctype html><main class="monaco-workbench"></main><script>
      window.__CIDE_TRANSFER_BRIDGE__ = {
        marker: 'cide-transfer-bridge-v1',
        workspace() {
          return { root: new URLSearchParams(location.search).get('folder'), instanceId: 'file-fixture' };
        },
        async file(message) {
          const response = await fetch('/file', { method: 'POST', body: JSON.stringify(message) });
          if (!response.ok) throw new Error(await response.text());
          return response.json();
        },
      };
      </script>`);
  });
  try {
    await mkdir(root);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = `http://127.0.0.1:${server.address().port}`;
    const browserPath = process.env.CIDE_CHROME ??
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    chrome = spawn(browserPath, [
      '--headless=new', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
      '--no-first-run', `--user-data-dir=${join(directory, 'profile')}`, 'about:blank',
    ], { stdio: ['ignore', 'ignore', 'pipe'] });
    const endpoint = await new Promise((resolve, reject) => {
      chrome.stderr.on('data', chunk => {
        const found = String(chunk).match(/DevTools listening on (ws:\/\/\S+)/);
        if (found) resolve(found[1]);
      });
      chrome.once('error', reject);
      chrome.once('exit', code => reject(new Error(`Chrome exited: ${code}`)));
    });
    browser = await puppeteer.connect({ browserWSEndpoint: endpoint, defaultViewport: null });
    const startWorker = () => createWorker({
      socketPath,
      journalPath,
      driver: createPuppeteerDriver({
        fixture: true,
        entryUrl: `${origin}/editor?folder=%2Ffixture`,
        endpoints: [browser.wsEndpoint()],
      }),
    });
    const request = (op, fields) => requestWorker(socketPath, {
      op, taskId: 'alpha', root, ...fields,
    });
    const rejectedAcks = [
      { code: 'EIO', message: 'could not read the replacement from disk' },
      { code: 'file_verification_failed', message: 'updated file failed read-back', details: {
        expectedHash: committedHash, actualHash: wrongHash,
      } },
      { code: 'transfer_bridge_unavailable', message: 'bridge failed after replacement' },
    ];
    for (const outcome of [
      ...rejectedAcks.map(error => ({ ...error, name: error.code, ack: { ok: false, error } })),
      { name: 'missing ACK', ack: null, code: 'file_operation_failed',
        message: 'file bridge returned no result' },
      { name: 'missing success payload', ack: { ok: true }, code: 'file_operation_failed',
        message: 'file bridge returned no verified result' },
      { name: 'empty success payload', ack: { ok: true, data: {} }, code: 'file_operation_failed',
        message: 'file bridge returned no verified result' },
      { name: 'wrong hash in success payload', ack: { ok: true, data: { verified: true, hash: wrongHash } },
        code: 'file_operation_failed', message: 'file bridge returned no verified result',
        details: { expectedHash: committedHash, actualHash: wrongHash } },
      { name: 'RPC exception', rpcError: true, message: 'response failed after replacement' },
      { name: 'verified success payload', ack: { ok: true, data: { verified: true, hash: committedHash } },
        succeeded: true },
    ]) {
      await t.test(outcome.name, async () => {
        scenario = outcome;
        updates.length = 0;
        writes.length = 0;
        reads.length = 0;
        await writeFile(destination, before);
        worker = await startWorker();
        try {
          const stale = await request('file.update', { path, content: after, expectedHash: wrongHash });
          assert.equal(stale.error?.code, 'stale_file', JSON.stringify(stale));
          assert.deepEqual(writes, []);
          const updated = await request('file.update', { path, content: after, expectedHash: originalHash });
          assert.equal(await readFile(destination, 'utf8'), after);
          assert.equal(writes.length, 1);
          const [operationId] = writes;
          assert.ok(operationId);
          if (outcome.succeeded) {
            assert.equal(updated.data?.status, 'succeeded', JSON.stringify(updated));
            assert.equal(updated.data.operationId, operationId);
            assert.equal(updated.data.hash, committedHash);
            assert.equal((await request('file.read', { path })).data?.content, after);
            return;
          }
          assert.equal(updated.ok, false);
          assert.equal(updated.error.code, 'submission_unknown');
          assert.equal(updated.error.operationId, operationId);
          assert.ok(updated.error.message.includes(outcome.message), updated.error.message);
          assert.equal(updated.error.details?.causeCode, outcome.code);
          for (const [key, value] of Object.entries(outcome.details ?? {})) {
            assert.equal(updated.error.details[key], value);
          }
          const blocked = await request('file.read', { path });
          assert.equal(blocked.error?.code, 'task_blocked', JSON.stringify(blocked));
          assert.deepEqual(reads, []);
          await worker.close();
          worker = null;

          const journal = JSON.parse(await readFile(journalPath, 'utf8'));
          assert.equal(journal.tasks[0].blocked?.unknownState.operationId, operationId);
          worker = await startWorker();
          const stillBlocked = await request('file.read', { path });
          assert.equal(stillBlocked.error?.code, 'task_blocked', JSON.stringify(stillBlocked));
          assert.deepEqual(reads, []);
          const statChecks = ['stat'];
          if (outcome.code === 'file_verification_failed') {
            await writeFile(destination, unexpected);
            const mismatch = await request('file.check', { operationId });
            assert.equal(mismatch.data?.status, 'content_mismatch', JSON.stringify(mismatch));
            assert.equal(mismatch.data.hash, wrongHash);
            const readWhileUnresolved = await request('file.read', { path });
            assert.equal(readWhileUnresolved.error?.code, 'task_blocked');
            statChecks.push('stat');
            await writeFile(destination, after);
          }
          const checked = await request('file.check', { operationId });
          assert.equal(checked.data?.status, 'verified_applied', JSON.stringify(checked));
          assert.equal(checked.data.unknownOperationId, operationId);
          assert.equal(checked.data.hash, committedHash);
          const resumed = await request('file.read', { path });
          assert.equal(resumed.data?.content, after, JSON.stringify(resumed));
          assert.deepEqual(reads, [...statChecks, 'read']);
          assert.deepEqual(writes, [operationId]);
          assert.deepEqual(updates, [stale.error.operationId, operationId]);
        } finally {
          await worker?.close();
          worker = null;
          await rm(journalPath, { force: true });
        }
      });
    }
  } finally {
    if (browser) await browser.close();
    else chrome?.kill();
    server.closeAllConnections();
    server.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

const loginPage = `<!doctype html><title>CIDE SSO</title>
<main class="sso-login">
  <h1>Sign in to your cloud IDE</h1>
  <img id="qr" alt="SSO QR code" width="180" height="180"
    src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==">
</main>`;

// The command bridge records every started command, which is how the test counts
// write attempts: a refusal must leave the count at zero.
const loginBridge = `<script>
const bridgeRoot = new URLSearchParams(location.search).get('folder') ?? '/cloud/login';
const operations = new Map();
let processId = 9000;
window.__CIDE_TRANSFER_BRIDGE__ = {
  marker: 'cide-transfer-bridge-v1',
  workspace() {
    return { root: bridgeRoot, instanceId: 'login-bridge-instance' };
  },
  async startExec({ operationId, command }) {
    await fetch('/exec-event?command=' + encodeURIComponent(command));
    const identity = { bridgeInstanceId: 'login-bridge-instance', processId: processId++ };
    operations.set(operationId, {
      state: 'complete',
      operationId,
      ...identity,
      result: {
        exitCode: 0,
        output: '',
        outputTruncated: false,
        timedOut: false,
        signal: null,
        ...identity,
      },
    });
    return { ok: true, data: { status: 'started', operationId, ...identity } };
  },
  getExecStatus(operationId) {
    return operations.get(operationId) ?? { state: 'missing' };
  },
  waitExecStatus(operationId) {
    return this.getExecStatus(operationId);
  },
  discardExec(operationId) {
    operations.delete(operationId);
    return true;
  },
};
</script>`;

function pngDimensions(bytes) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (bytes.length < 24 || !bytes.subarray(0, 8).equals(signature)) return null;
  if (bytes.subarray(12, 16).toString('latin1') !== 'IHDR') return null;
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

test('login hands back the SSO viewport and a refused write retries once', {
  timeout: BROWSER_BUDGET_MS,
}, async () => {
  const browserPath = process.env.CIDE_CHROME ??
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const profile = await mkdtemp(join(tmpdir(), 'cide-login-profile-'));
  const directory = await mkdtemp(join(tmpdir(), 'cide-login-state-'));
  const stateDir = join(directory, 'state');
  const loginDir = join(stateDir, 'login');
  const socketPath = join(stateDir, 'worker.sock');
  await mkdir(stateDir, { recursive: true });
  // Readiness is fixture state, never a sleep: the server decides which page it serves.
  const fixture = { workbench: false };
  const events = [];
  const writeAttempts = () => events.filter(event => event.command.includes('notes.txt'));
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/event' || url.pathname === '/exec-event') {
      events.push({
        type: url.pathname.slice(1),
        command: url.searchParams.get('command') ?? '',
        at: performance.now(),
      });
      res.writeHead(204).end();
      return;
    }
    if (url.pathname === '/login' || !fixture.workbench) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(loginPage);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(
      editor.replaceAll('FIXTURE_TTY', '5150').replaceAll('FIXTURE_PID', '5150')
        + loginBridge,
    );
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  // The renderer flags `browser launch` passes, so the fixture drives Chrome the same way the
  // dedicated profile is launched rather than a plain command line.
  const chrome = spawn(browserPath, [
    '--headless=new', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
    '--no-first-run', '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
    `--user-data-dir=${profile}`, `${origin}/login`,
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  let browser;
  let driver;
  let worker;
  try {
    const endpoint = await new Promise((resolve, reject) => {
      chrome.stderr.on('data', chunk => {
        const found = String(chunk).match(/DevTools listening on (ws:\/\/\S+)/);
        if (found) resolve(found[1]);
      });
      chrome.once('error', reject);
      chrome.once('exit', code => reject(new Error(`Chrome exited: ${code}`)));
    });
    browser = await puppeteer.connect({ browserWSEndpoint: endpoint, defaultViewport: null });
    const loginTarget = await browser.waitForTarget(
      candidate => candidate.type() === 'page',
      { timeout: 30_000 },
    );
    const loginTab = await loginTarget.page();
    await loginTab.waitForFunction(() => document.title === 'CIDE SSO', { timeout: 30_000 });
    driver = createPuppeteerDriver({
      fixture: true,
      entryUrl: `${origin}/editor?folder=%2Ffixture`,
      endpoints: [endpoint],
      loginDir,
      // The 30 s workbench wait is production behaviour; this case is about refusal semantics,
      // so it waits the fixture's shorter budget instead of spending the whole test on it.
      workbenchTimeoutMs: 1_500,
    });
    worker = await createWorker({ driver, socketPath });

    const loginStartedAt = performance.now();
    const refusedLogin = await requestWorker(socketPath, { op: 'login' });
    const loginElapsed = performance.now() - loginStartedAt;
    assert.equal(refusedLogin.ok, true, JSON.stringify(refusedLogin));
    assert.equal(refusedLogin.data.status, 'login_required');
    assert.match(refusedLogin.data.hint, /signing in through the CIDE Chrome window/);
    // The workbench wait belongs to business verbs; this verb must not touch it.
    assert.ok(loginElapsed < 10_000, `login took ${Math.round(loginElapsed)}ms`);
    const screenshot = refusedLogin.data.screenshot;
    assert.equal(typeof screenshot, 'string');
    assert.equal(screenshot.startsWith(`${loginDir}/`), true, screenshot);
    const dimensions = pngDimensions(await readFile(screenshot));
    assert.notEqual(dimensions, null, 'the capture is not a PNG');
    // The QR lives in a cross-origin SSO frame, so only a composited viewport shot contains
    // it: the PNG must be the size of the page, not the 180x180 <img> inside it.
    const viewport = await loginTab.evaluate(() => ({ width: innerWidth, height: innerHeight }));
    assert.deepEqual(dimensions, viewport,
      `expected a ${viewport.width}x${viewport.height} viewport capture`);
    assert.equal(dimensions.width > 180, true, 'the capture is the QR element, not the viewport');
    assert.deepEqual(await readdir(loginDir), [screenshot.slice(loginDir.length + 1)]);

    const write = {
      op: 'run',
      taskId: 'login-task',
      root: '/cloud/login',
      command: "printf 'login-retry\\n' >> notes.txt",
      timeoutMs: 10_000,
    };
    const refusedWrite = await requestWorker(socketPath, write, { timeoutMs: 60_000 });
    assert.equal(refusedWrite.ok, false, JSON.stringify(refusedWrite));
    assert.equal(refusedWrite.error.code, 'login_required');
    assert.equal(refusedWrite.error.retryable, true);
    const refusalShot = refusedWrite.error.details?.screenshot;
    assert.equal(typeof refusalShot, 'string', JSON.stringify(refusedWrite));
    const refusalDimensions = pngDimensions(await readFile(refusalShot));
    assert.notEqual(refusalDimensions, null);
    assert.equal(refusalDimensions.width > 180, true,
      `the refused write captured an element, not the viewport: ${JSON.stringify(refusalDimensions)}`);
    // The refusal is pre-submission: the fixture has seen no write attempt at all.
    assert.deepEqual(writeAttempts(), []);

    fixture.workbench = true;
    const startOfRetry = performance.now();
    const retriedWrite = await requestWorker(socketPath, write, { timeoutMs: 60_000 });
    assert.equal(retriedWrite.ok, true, JSON.stringify(retriedWrite));
    assert.equal(retriedWrite.data.exitCode, 0);
    assert.equal(retriedWrite.data.status, 'succeeded');
    const attempts = writeAttempts();
    assert.equal(attempts.length, 1, JSON.stringify(attempts));
    assert.equal(attempts[0].at > startOfRetry, true);

    const screenshotsBeforeReady = (await readdir(loginDir)).length;
    const readyLogin = await requestWorker(socketPath, { op: 'login' });
    assert.equal(readyLogin.ok, true, JSON.stringify(readyLogin));
    assert.equal(readyLogin.data.status, 'ready');
    assert.equal(typeof readyLogin.data.targetId, 'string');
    assert.equal(readyLogin.data.targetId, retriedWrite.data.targetId);
    assert.equal((await readdir(loginDir)).length, screenshotsBeforeReady);
  } finally {
    if (worker) await worker.close();
    if (driver) await driver.close();
    if (browser) await browser.close();
    chrome.kill();
    server.closeAllConnections();
    server.close();
    await rm(directory, { recursive: true, force: true });
    await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

// The incident this test locks down: the portal refused to redirect, showed a "session is gone"
// dialog, and the tool spent its whole workbench budget before calling it `login_required` —
// with a screenshot of the error dialog, not of a QR code. Now the dialog is clicked and the
// page is walked to the login surface before anything is reported.
const portalDialogPage = `<!doctype html><title>Cloud IDE portal</title>
<body>
  <custom-dialog open id="session" title="登录失效">是否去SSO重新登录？</custom-dialog>
  <script>
    const root = document.getElementById('session').attachShadow({ mode: 'open' });
    root.innerHTML = '<div class="dialog-footer"><button id="confirm">确认</button></div>';
    root.getElementById('confirm').addEventListener('click', () => {
      navigator.sendBeacon('/event?command=confirm');
      location.href = '/sso';
    });
  </script>
</body>`;

async function withFixtureBrowser({ profilePrefix, handler, initialPath }, fn) {
  const browserPath = process.env.CIDE_CHROME ??
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const profile = await mkdtemp(join(tmpdir(), profilePrefix));
  const server = createServer(handler).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const initialUrl = initialPath ? `${origin}${initialPath}` : 'about:blank';
  const chrome = spawn(browserPath, [
    '--headless=new', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
    '--no-first-run', '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
    `--user-data-dir=${profile}`, initialUrl,
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  const drivers = [];
  const createDriver = options => {
    const driver = createPuppeteerDriver({
      fixture: true,
      endpoints: [endpoint],
      ...options,
    });
    drivers.push(driver);
    return driver;
  };
  let endpoint;
  try {
    endpoint = await new Promise((resolve, reject) => {
      chrome.stderr.on('data', chunk => {
        const found = String(chunk).match(/DevTools listening on (ws:\/\/\S+)/);
        if (found) resolve(found[1]);
      });
      chrome.once('error', reject);
      chrome.once('exit', code => reject(new Error(`Chrome exited: ${code}`)));
    });
    return await fn({ origin, endpoint, createDriver });
  } finally {
    for (const driver of drivers) {
      await driver?.close().catch(() => {});
    }
    chrome.kill('SIGKILL');
    server.close();
    await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

test('a logged-out portal is clicked through to its QR code, not reported as a bare timeout',
  { timeout: BROWSER_BUDGET_MS }, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cide-portal-state-'));
    const loginDir = join(directory, 'login');
    await mkdir(loginDir, { recursive: true });
    const events = [];
    try {
      await withFixtureBrowser({
        profilePrefix: 'cide-portal-profile-',
        initialPath: '/portal',
        handler: (req, res) => {
          const url = new URL(req.url, 'http://localhost');
          if (url.pathname === '/event') {
            events.push(url.searchParams.get('command') ?? '');
            res.writeHead(204).end();
            return;
          }
          if (url.pathname === '/sso') {
            events.push('sso');
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(loginPage);
            return;
          }
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(portalDialogPage);
        },
      }, async ({ origin, createDriver }) => {
        const driver = createDriver({
          adapter: 'custom-sso-example',
          entryUrl: `${origin}/portal?folder=%2Ffixture`,
          loginDir,
          workbenchTimeoutMs: 1_500,
        });
        const error = await driver.ensureTask({ taskId: 'portal', root: '/fixture' })
          .then(() => null, caught => caught);
        assert.notEqual(error, null, 'the refusal must not be silent');
        assert.equal(error.code, 'login_required');
        assert.equal(error.details.reason, 'sso_expired');
        assert.ok(events.includes('confirm'), 'the dialog was never clicked');
        assert.ok(events.includes('sso'), 'the page never reached the login surface');
        const dimensions = pngDimensions(await readFile(error.details.screenshot));
        assert.notEqual(dimensions, null, 'the capture is not a PNG');
        assert.ok(dimensions.width > 400, 'a viewport shot, not a thumbnail');
      });
    } finally {
      await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

test('custom adapter isWorkbenchFrame is honored during workbench detection',
  { timeout: BROWSER_BUDGET_MS }, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cide-adapter-wb-state-'));
    const adapterPath = join(directory, 'custom-wb-adapter.mjs');
    await writeFile(adapterPath, `
      export default {
        validateEntryUrl: url => url,
        buildTaskUrl: (entryUrl, root, owner) => entryUrl + '?folder=' + root + '&cide_owner=' + owner,
        verifyTargetUrl: () => true,
        isWorkbenchFrame: frame => frame?.state?.title === 'Custom Workbench',
        verifyFrameOrigin: () => true,
        classifyPortalState: () => ({ kind: 'login_required', evidence: {} }),
        advanceLoginSurface: async () => null,
      };
    `);
    try {
      await withFixtureBrowser({
        profilePrefix: 'cide-adapter-wb-profile-',
        initialPath: '/ide',
        handler: (_req, res) => {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
            .end('<!doctype html><title>Custom Workbench</title><body><div id="custom-ide">ready</div></body>');
        },
      }, async ({ origin, createDriver }) => {
        const driver = createDriver({
          adapter: adapterPath,
          entryUrl: `${origin}/ide?folder=%2Ffixture`,
          workbenchTimeoutMs: 2_000,
        });
        const result = await driver.login();
        assert.equal(result.status, 'ready');
      });
    } finally {
      await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

for (const delayed of [false, true]) {
  const title = delayed ? 'first command opens a Bridge that appears late in the status bar' :
    'first command opens the Bridge through the status bar label';
  test(title, { timeout: BROWSER_BUDGET_MS }, async () => {
    const commands = [];
    let showStatus;
    const statusReady = new Promise(resolve => { showStatus = resolve; });
    await withFixtureBrowser({
      profilePrefix: 'cide-status-bridge-profile-',
      handler: (req, res) => {
        const url = new URL(req.url, 'http://localhost');
        if (url.pathname === '/exec-event') {
          commands.push(url.searchParams.get('command'));
          res.writeHead(204).end();
          return;
        }
        if (url.pathname === '/status-ready') {
          statusReady.then(() => res.writeHead(204).end());
          return;
        }
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        if (url.pathname === '/bridge') {
          res.end(`<!doctype html>${loginBridge}`);
          return;
        }
        res.end(`<!doctype html><title>fixture — code-server</title>
          <main class="monaco-workbench">
            <button class="command-center-quick-pick" hidden>Command Center</button>
            <script>
              function showStatus() {
                const item = document.createElement('div');
                item.className = 'statusbar-item';
                item.setAttribute('aria-label', 'CIDE Bridge');
                item.innerHTML = '<a class="statusbar-item-label" role="button">CIDE Bridge</a>';
                item.firstElementChild.addEventListener('click', () => {
                  const panel = document.createElement('iframe');
                  panel.src = '/bridge' + location.search;
                  document.body.append(panel);
                });
                document.querySelector('.monaco-workbench').append(item);
              }
              ${delayed ? `fetch('/status-ready').then(showStatus);` : 'showStatus();'}
            </script>
          </main>`);
      },
    }, async ({ origin, createDriver }) => {
      const driver = createDriver({ fixture: false, entryUrl: `${origin}/?folder=%2Ffixture` });
      const task = { taskId: 'status-bridge', root: '/fixture' };
      await driver.ensureTask({ ...task, requiresTerminal: false });
      const command = 'printf bridge-ready';
      // Publish the item after startup has had time to exhaust its first status-bar probe.
      const timer = delayed ? setTimeout(showStatus, 5_000) : undefined;
      try {
        const result = await driver.executeCommand({ ...task, command, operationId: 'first-run' });
        assert.equal(result.exitCode, 0);
        assert.equal(result.bridgeInstanceId, 'login-bridge-instance');
        assert.deepEqual(commands, [command]);
      } finally {
        clearTimeout(timer);
        showStatus();
      }
    });
  });
}

test('first command falls back to xterm when the Bridge is not installed',
  { timeout: BROWSER_BUDGET_MS }, async () => {
    const commands = [];
    await withFixtureBrowser({
      profilePrefix: 'cide-terminal-fallback-profile-',
      handler: (req, res) => {
        const url = new URL(req.url, 'http://localhost');
        if (url.pathname === '/event') {
          if (url.searchParams.get('type') === 'start') commands.push(url.searchParams.get('command'));
          res.writeHead(204).end();
          return;
        }
        const page = editor
          .replace('<main class="monaco-workbench">', `<title>fixture — code-server</title>
            <main class="monaco-workbench">
            <button class="command-center-quick-pick"
              onclick="document.querySelector('.quick-input-widget').hidden = false">Commands</button>`)
          .replace('FIXTURE_TTY', '10')
          .replace('FIXTURE_PID', '4242');
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(page);
      },
    }, async ({ origin, createDriver }) => {
      const driver = createDriver({ fixture: false, entryUrl: `${origin}/?folder=%2Ffixture` });
      const task = { taskId: 'terminal-fallback', root: '/fixture' };
      await driver.ensureTask({ ...task, requiresTerminal: false });
      const command = "printf 'fallback-ok\\n';";
      const result = await driver.executeCommand({ ...task, command, operationId: 'fallback-run' });
      assert.equal(result.exitCode, 0);
      assert.equal(result.output, 'fallback-ok\n');
      assert.equal(result.tty, '/dev/pts/10');
      assert.equal(result.pid, '4242');
      assert.equal(commands.filter(value => value === command).length, 1);
    });
  });

test('workspace trust modal returns workspace_trust_required without clicking trust',
  { timeout: BROWSER_BUDGET_MS }, async () => {
    const events = [];
    await withFixtureBrowser({
      profilePrefix: 'cide-trust-profile-',
      handler: (req, res) => {
        if (req.url.startsWith('/trust-clicked')) {
          events.push('trust-clicked');
          res.writeHead(204).end();
          return;
        }
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(`<!doctype html>
          <main class="monaco-workbench">
            <div class="monaco-dialog-box">
              <div class="dialog-message-row">Do you trust the authors of the files in this folder?</div>
              <div class="dialog-buttons-row">
                <button id="trust-btn" onclick="fetch('/trust-clicked')">Yes, I trust the authors</button>
                <button id="restrict-btn">No, I don't trust the authors</button>
              </div>
            </div>
          </main>`);
      },
    }, async ({ origin, createDriver }) => {
      const driver = createDriver({
        entryUrl: `${origin}/?folder=%2Ffixture`,
        workbenchTimeoutMs: 2_000,
      });
      const error = await driver.ensureTask({ taskId: 'trust-en', root: '/fixture' })
        .then(() => null, caught => caught);
      assert.notEqual(error, null);
      assert.equal(error.code, 'workspace_trust_required');
      assert.deepEqual(events, [], 'CIDE must never click the Trust button');
    });
  });

test('Chinese workspace trust modal blocking command palette returns workspace_trust_required',
  { timeout: BROWSER_BUDGET_MS }, async () => {
    const events = [];
    await withFixtureBrowser({
      profilePrefix: 'cide-trust-zh-profile-',
      handler: (req, res) => {
        if (req.url.startsWith('/trust-clicked')) {
          events.push('trust-clicked');
          res.writeHead(204).end();
          return;
        }
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(`<!doctype html>
          <main class="monaco-workbench">
            <script>
              document.querySelector('.monaco-workbench').addEventListener('keydown', event => {
                if (event.key !== 'F1' || document.querySelector('.monaco-dialog-box')) return;
                const box = document.createElement('div');
                box.className = 'monaco-dialog-box';
                box.innerHTML = '<div class="dialog-message-row">是否信任此文件夹中文件的作者？(受限模式)</div>' +
                  '<div class="dialog-buttons-row">' +
                  '<button id="trust-zh" onclick="fetch(\\'/trust-clicked\\')">是，我信任此作者</button>' +
                  '<button>否，我不信任此作者</button></div>';
                document.querySelector('.monaco-workbench').append(box);
              });
            </script>
          </main>`);
      },
    }, async ({ origin, createDriver }) => {
      const driver = createDriver({
        entryUrl: `${origin}/?folder=%2Ffixture`,
        workbenchTimeoutMs: 2_000,
      });
      const error = await driver.ensureTask({ taskId: 'trust-zh', root: '/fixture' })
        .then(() => null, caught => caught);
      assert.notEqual(error, null);
      assert.equal(error.code, 'workspace_trust_required');
      assert.deepEqual(events, [], 'CIDE must never click the Chinese Trust button');
    });
  });

test('workspace trust modal blocking Transfer Bridge activation returns workspace_trust_required',
  { timeout: BROWSER_BUDGET_MS }, async () => {
    const events = [];
    await withFixtureBrowser({
      profilePrefix: 'cide-trust-bridge-profile-',
      handler: (req, res) => {
        if (req.url.startsWith('/trust-clicked')) {
          events.push('trust-clicked');
          res.writeHead(204).end();
          return;
        }
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(`<!doctype html>
          <main class="monaco-workbench">
            <script>
              document.querySelector('.monaco-workbench').addEventListener('keydown', event => {
                if (event.key !== 'F1' || document.querySelector('.monaco-dialog-box')) return;
                const box = document.createElement('div');
                box.className = 'monaco-dialog-box';
                box.innerHTML = '<div class="dialog-message-row">Restricted Mode: Workspace Trust required</div>' +
                  '<div class="dialog-buttons-row">' +
                  '<button onclick="fetch(\\'/trust-clicked\\')">Trust folder and enable features</button></div>';
                document.querySelector('.monaco-workbench').append(box);
              });
            </script>
          </main>`);
      },
    }, async ({ origin, createDriver }) => {
      const driver = createDriver({
        entryUrl: `${origin}/?folder=%2Ffixture`,
        workbenchTimeoutMs: 2_000,
      });
      await driver.ensureTask({ taskId: 'trust-bridge', root: '/fixture', requiresTerminal: false });
      const error = await driver.transferInspect({
        taskId: 'trust-bridge',
        files: ['a.txt'],
      }).then(() => null, caught => caught);
      assert.notEqual(error, null);
      assert.equal(error.code, 'workspace_trust_required');
      assert.deepEqual(events, [], 'CIDE must never click the Trust button during bridge activation');
    });
  });

test('xterm file reads and downloads retain complete receipts in a bounded viewport', {
  timeout: BROWSER_BUDGET_MS,
}, async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'cide-xterm-receipt-')));
  const root = join(directory, 'cloud');
  const destination = join(directory, 'download');
  const socketPath = join(directory, 'worker.sock');
  const path = 'sample.txt';
  const chunkBytes = 32 * 1024;
  const content = Buffer.from('xterm-receipt!!!'.repeat(2_100));
  const operationId = '00000000-0000-0000-0000-000000000000';
  try {
    await mkdir(root);
    await mkdir(destination);
    await writeFile(join(root, path), content);
    const run = command => execFileSync('sh', ['-c', command], { encoding: 'utf8' });
    const file = { root, operationId, path };
    const inspect = run(buildTransferCommand({ ...file, action: 'inspect', files: [path] }));
    const { fingerprint } = parseTransferResponse(inspect, operationId).data.files[0];
    const replies = {
      'inspect:0': inspect,
      'read:128': run(buildFileCommand({ ...file, action: 'read', maxBytes: 128 })),
    };
    for (const offset of [0, chunkBytes]) {
      replies[`read:${offset}`] = run(buildFileCommand({ ...file, action: 'read', offset }));
      replies[`read-chunk:${offset}`] = run(buildTransferCommand({
        ...file, action: 'read-chunk', offset,
        maxBytes: Math.min(chunkBytes, content.length - offset), fingerprint,
      }));
    }
    const page = editor.replace('FIXTURE_TTY', '10').replace('FIXTURE_PID', '4242') + `<script>
      const replies = ${JSON.stringify(replies)};
      const fixedDimensions = 'Terminal: Set Fixed Dimensions';
      const widget = input.closest('.quick-input-widget');
      const list = widget.querySelector('.quick-input-list');
      const label = list.querySelector('.label-name');
      let columns = 80, rows = 41, nextColumns;
      let showForeignPrompt = false;
      const layouts = [];
      const submissions = window.fixtureSubmissions = [];
      window.fixtureAfterTerminalPaste = line => {
        const payload = line.match(/printf '%s' '([A-Za-z0-9+/=]+)'/);
        if (!payload || !atob(payload[1]).includes('CIDE_PROMPT_AFTER_PASTE')) return;
        input.placeholder = 'Ask for a different value';
        input.value = 'still pending';
        widget.hidden = false;
        input.focus();
      };
      workbench.addEventListener('keydown', event => {
        if (event.key !== 'F1') return;
        input.placeholder = '';
        input.value = '>';
        list.hidden = false;
        input.focus();
      });
      input.addEventListener('input', () => {
        if (!input.placeholder) label.textContent = input.value.slice(1);
      });
      list.querySelector('.monaco-list-row').addEventListener('click', () => {
        if (input.value !== '>' + fixedDimensions || document.activeElement !== input) return;
        input.placeholder = showForeignPrompt
          ? 'Ask for a different value'
          : 'Enter a number of columns or leave empty for automatic width';
        input.value = showForeignPrompt ? 'keep this input' : '';
        showForeignPrompt = false;
        list.hidden = true;
      });
      input.addEventListener('keydown', event => {
        if (event.key === 'Escape') widget.hidden = true;
        if (event.key !== 'Enter') return;
        if (input.placeholder.includes('number of rows')) {
          columns = nextColumns;
          rows = Number(input.value) || 41;
          layouts.push([columns, rows]);
          const terminal = document.querySelector('.xterm[data-cide-terminal]');
          terminal.classList.toggle('fixed-dims', Boolean(input.value));
          if (input.value) terminal.style.width = '1260px';
          else setTimeout(() => { terminal.style.width = ''; }, 250);
          const viewport = terminal.querySelector('.xterm-accessibility-tree');
          viewport.replaceChildren(...Array.from({ length: rows }, () => document.createElement('div')));
          widget.hidden = true;
        } else if (input.placeholder.includes('number of columns')) {
          nextColumns = Number(input.value) || 80;
          input.placeholder = 'Enter a number of rows or leave empty for automatic height';
          input.value = '';
        } else {
          widget.hidden = true;
        }
      });
      window.fixtureTerminalOutput = command => {
        if (command === 'CIDE_NEXT_FOREIGN_PROMPT') showForeignPrompt = true;
        if (command === 'CIDE_EXISTING_FIXED_SIZE' || command === 'CIDE_AUTO_SIZE') {
          const fixed = command === 'CIDE_EXISTING_FIXED_SIZE';
          [columns, rows] = fixed ? [180, 480] : [80, 41];
          document.querySelector('.xterm[data-cide-terminal]').classList.toggle('fixed-dims', fixed);
        }
        if (command === 'CIDE_VIEWPORT_STATE') {
          const width = document.querySelector('.xterm[data-cide-terminal]').style.width;
          return JSON.stringify({ columns, rows, width, layouts, submissions });
        }
      };
      window.fixtureHandleTerminalCommand = async ({ command, op, root, tty, pid, out }) => {
        const lostStart = command === 'CIDE_LOST_STRUCTURED_START';
        const payload = command.match(/'([A-Za-z0-9+/=]+)'$/)?.[1];
        if (!lostStart && !payload) return false;
        const { action, offset = 0, maxBytes } = payload ? JSON.parse(atob(payload)) : {};
        const key = lostStart ? 'lost-start' : action + ':' + (maxBytes === 128 ? 128 : offset);
        submissions.push(key);
        const response = lostStart
          ? 'unobserved structured output\\n'.repeat(600)
          : replies[key].replaceAll('${operationId}', op);
        const receipt = [
          '__CIDE_START_' + op + '__',
          '__CIDE_TTY_' + op + '__ ' + tty,
          '__CIDE_PID_' + op + '__ ' + pid,
          '__CIDE_TIME_' + op + '__ ' + Date.now(),
          '__CIDE_CWD_' + op + '__ ' + await sha256Prefix(root),
          response,
          '__CIDE_END_' + op + '__ ' + Date.now() + ' 0',
          '',
        ];
        const wrap = new RegExp('.{1,' + columns + '}', 'g');
        out.textContent = receipt.join('\\n').split('\\n')
          .flatMap(line => line.match(wrap) ?? ['']).slice(-rows).join('\\n');
        return true;
      };
      </script>`;
    await withFixtureBrowser({
      profilePrefix: 'cide-xterm-receipt-profile-',
      handler: (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(page);
      },
    }, async ({ origin, endpoint, createDriver }) => {
      const driver = createDriver({ entryUrl: origin });
      const worker = await createWorker({
        driver: {
          ...driver,
          fileOperation: undefined,
          transferUpload: undefined,
        },
        socketPath,
      });
      try {
        const task = { taskId: 'xterm-receipt', root };
        const read = await requestWorker(socketPath, { op: 'file.read', ...task, path }, {
          timeoutMs: 35_000,
        });
        assert.equal(read.ok, true, JSON.stringify(read.error));
        assert.equal(read.data.bytesRead, chunkBytes);
        const hash = createHash('sha256').update(content).digest('hex');
        assert.equal(read.data.hash, hash);
        assert.deepEqual(Buffer.from(read.data.contentBase64, 'base64'), content.subarray(0, chunkBytes));
        const small = await requestWorker(socketPath, { op: 'file.read', ...task, path, maxBytes: 128 });
        assert.equal(small.ok, true, JSON.stringify(small.error));
        assert.equal(small.data.hash, hash);
        assert.deepEqual(Buffer.from(small.data.contentBase64, 'base64'), content.subarray(0, 128));
        const tail = await requestWorker(socketPath, {
          op: 'file.read', ...task, path, offset: chunkBytes,
        });
        assert.equal(tail.ok, true, JSON.stringify(tail.error));
        assert.deepEqual(Buffer.from(tail.data.contentBase64, 'base64'), content.subarray(chunkBytes));
        const download = await requestWorker(socketPath, {
          op: 'transfer.download', ...task, files: [path], destination,
        });
        assert.equal(download.ok, true, JSON.stringify(download.error));
        assert.deepEqual(await readFile(join(destination, path)), content);
        await assert.rejects(driver.run({
          ...task,
          command: 'CIDE_LOST_STRUCTURED_START',
          operationId: 'structured-lost-start',
          structuredReceipt: true,
          timeoutMs: 250,
        }), error => error.code === 'submission_unknown' && !error.retryable &&
          error.operationId === 'structured-lost-start');
        const state = await driver.run({ ...task, command: 'CIDE_VIEWPORT_STATE' });
        const viewport = JSON.parse(state.output);
        assert.deepEqual([viewport.columns, viewport.rows], [80, 41]);
        assert.equal(viewport.width, '');
        assert.deepEqual(viewport.submissions, [
          'read:0', 'read:128', 'read:32768', 'inspect:0', 'read-chunk:0', 'read-chunk:32768',
          'lost-start',
        ]);
        assert.deepEqual(viewport.layouts, viewport.submissions.flatMap(() => [[180, 480], [80, 41]]));

        await driver.run({ ...task, command: 'CIDE_EXISTING_FIXED_SIZE' });
        const fixedRead = await requestWorker(socketPath, { op: 'file.read', ...task, path });
        assert.equal(fixedRead.ok, true, JSON.stringify(fixedRead));
        const fixedState = JSON.parse((await driver.run({ ...task, command: 'CIDE_VIEWPORT_STATE' })).output);
        assert.deepEqual([fixedState.columns, fixedState.rows], [180, 480]);
        assert.deepEqual(fixedState.layouts, viewport.layouts);

        await driver.run({ ...task, command: 'CIDE_AUTO_SIZE' });
        await driver.run({ ...task, command: 'CIDE_NEXT_FOREIGN_PROMPT' });
        const interrupted = await requestWorker(socketPath, { op: 'file.read', ...task, path });
        assert.equal(interrupted.error?.code, 'terminal_unverified', JSON.stringify(interrupted));
        const browser = await puppeteer.connect({ browserWSEndpoint: endpoint, defaultViewport: null });
        try {
          const [workbench] = (await browser.pages()).filter(page => page.url().startsWith(origin));
          const untouched = await workbench.evaluate(() => ({
            pendingInput: document.querySelector('.quick-input-widget:not([hidden]) input')?.value,
            submissions: window.fixtureSubmissions,
          }));
          assert.equal(untouched.pendingInput, 'keep this input');
          assert.deepEqual(untouched.submissions, fixedState.submissions);
          await workbench.evaluate(() => { document.querySelector('.quick-input-widget').hidden = true; });
          await assert.rejects(driver.run({
            ...task,
            command: 'CIDE_PROMPT_AFTER_PASTE',
            operationId: 'structured-input-pending',
            structuredReceipt: true,
          }), error => error.code === 'submission_unknown' && !error.retryable &&
            error.operationId === 'structured-input-pending');
          const pending = await workbench.evaluate(() => ({
            pendingInput: document.querySelector('.quick-input-widget:not([hidden]) input')?.value,
            submissions: window.fixtureSubmissions,
            terminalId: document.querySelector('.xterm[data-cide-terminal]')?.dataset.cideTerminal,
          }));
          assert.equal(pending.pendingInput, 'still pending');
          assert.deepEqual(pending.submissions, fixedState.submissions);
          await workbench.evaluate(() => { document.querySelector('.quick-input-widget').hidden = true; });
          const recovered = await driver.run({ ...task, command: "printf 'new terminal\\n';" });
          assert.equal(recovered.output, 'new terminal\n');
          const terminalId = await workbench.$eval('.xterm[data-cide-terminal]', node => node.dataset.cideTerminal);
          assert.notEqual(terminalId, pending.terminalId);
        } finally {
          await browser.disconnect();
        }
      } finally {
        await worker.close();
      }
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('xterm retries only when Enter was not dispatched, not when a start marker was lost', {
  timeout: BROWSER_BUDGET_MS,
}, async () => {
  const workerDir = await mkdtemp(join(tmpdir(), 'cide-terminal-submission-'));
  const effect = join(workerDir, 'executed');
  const socketPath = join(workerDir, 'worker.sock');
  let worker;
  try {
    await withFixtureBrowser({
      profilePrefix: 'cide-terminal-submission-profile-',
      handler: async (req, res) => {
        if (req.url === '/proof-of-execution' && req.method === 'POST') {
          await writeFile(effect, 'ran\n', { flag: 'a' });
          res.writeHead(204).end();
          return;
        }
        const page = editor.replace('FIXTURE_TTY', '10').replace('FIXTURE_PID', '4242') + `<script>
          window.fixtureAfterTerminalPaste = (line, input) => {
            const payload = line.match(/printf '%s' '([A-Za-z0-9+/=]+)'/);
            if (payload && atob(payload[1]).includes('CIDE_NO_ENTER')) input.remove();
          };
          window.fixtureHandleTerminalCommand = async ({ command, op, root, tty, pid, out }) => {
            if (!command.includes('CIDE_LOST_START')) return false;
            const cwd = await sha256Prefix(root);
            await fetch('/proof-of-execution', { method: 'POST' });
            out.textContent += [
              '', '__CIDE_START_' + op + '__',
              '__CIDE_TTY_' + op + '__ ' + tty,
              '__CIDE_PID_' + op + '__ ' + pid,
              '__CIDE_TIME_' + op + '__ ' + Date.now(),
              '__CIDE_CWD_' + op + '__ ' + cwd,
              'ordinary fixture output\\n'.repeat(6_000),
              '__CIDE_END_' + op + '__ ' + Date.now() + ' 0', '',
            ].join('\\n');
            return true;
          };
        </script>`;
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(page);
      },
    }, async ({ origin, createDriver }) => {
      const driver = createDriver({ entryUrl: origin });
      worker = await createWorker({ driver: { ...driver, executeCommand: undefined }, socketPath });
      const run = (command, timeoutMs = 2_000) => requestWorker(socketPath, {
        op: 'run', taskId: 'alpha', root: '/fixture', command, timeoutMs,
      });
      const noEnter = await run("printf 'not dispatched\\n'; # CIDE_NO_ENTER");
      assert.equal(noEnter.error?.code, 'terminal_unverified', JSON.stringify(noEnter));
      assert.equal(noEnter.error.retryable, true);
      await assert.rejects(readFile(effect), { code: 'ENOENT' });

      const recovered = await run("printf 'recovered\\n';");
      assert.equal(recovered.ok, true, JSON.stringify(recovered));
      assert.equal(recovered.data.output, 'recovered\n');

      const lost = await run("printf 'harmless\\n'; # CIDE_LOST_START", 800);
      assert.equal(await readFile(effect, 'utf8'), 'ran\n');
      assert.equal(lost.error?.code, 'submission_unknown', JSON.stringify(lost));
      assert.equal(lost.error.retryable, false);
      assert.equal((await run("printf 'must not run\\n';")).error?.code, 'task_blocked');
      assert.equal(await readFile(effect, 'utf8'), 'ran\n');
    });
  } finally {
    await worker?.close().catch(() => {});
    await rm(workerDir, { recursive: true, force: true });
  }
});

test('transfer_bridge_unavailable error message includes --extensions-dir and --user-data-dir hint',
  { timeout: BROWSER_BUDGET_MS }, async () => {
    await withFixtureBrowser({
      profilePrefix: 'cide-no-bridge-profile-',
      handler: (_req, res) => {
        const page = editor
          .replace('FIXTURE_TTY', '10')
          .replace('FIXTURE_PID', '4242');
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(page);
      },
    }, async ({ origin, createDriver }) => {
      const driver = createDriver({
        entryUrl: `${origin}/?folder=%2Ffixture`,
        workbenchTimeoutMs: 2_000,
      });
      await driver.ensureTask({ taskId: 'no-bridge-task', root: '/fixture', requiresTerminal: false });
      const error = await driver.transferInspect({
        taskId: 'no-bridge-task',
        files: ['a.txt'],
      }).then(() => null, caught => caught);
      assert.notEqual(error, null);
      assert.equal(error.code, 'transfer_bridge_unavailable');
      assert.match(error.message, /--extensions-dir/);
      assert.match(error.message, /--user-data-dir/);
    });
  });
