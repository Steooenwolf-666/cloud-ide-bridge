import { createHash, randomUUID } from 'node:crypto';
import { basename, posix } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import puppeteer from 'puppeteer-core';
import { endpointReady, ensureProfileBrowser, probeEndpoint } from './browser-launch.mjs';
import { BRIDGE_EXTENSIONS_DIR_HINT } from './bridge-diagnostics.mjs';
import { DEFAULT_ADAPTER, getBuiltinAdapter, loadAdapter } from './adapter.mjs';
import { buildTaskUrl, readConfig, resolveProfileEndpoint } from './config.mjs';
import { isKnownPreMutationFileError } from './file-operations.mjs';
import { LOGIN_HINT, writeLoginScreenshot } from './login.mjs';
import {
  classify, describe as describePortal, inspectFrame,
} from './portal.mjs';
import {
  MAX_STRUCTURED_OUTPUT_CHARS, buildCommand, mergeTerminalSnapshots, readReceipt,
} from './receipt.mjs';
import { uploadReceiptMatchesManifest } from './transfer-operations.mjs';

const connections = new Map();
const chooserQueues = new Map();
const BRIDGE_COMMAND = 'CIDE: Open Transfer Bridge';
const TERMINAL_DIMENSIONS_COMMAND = 'Terminal: Set Fixed Dimensions';
const STRUCTURED_TERMINAL_COLUMNS = '180';
const STRUCTURED_TERMINAL_ROWS = '480';
const COLUMN_PROMPT = 'Enter a number of columns or leave empty for automatic width';
const ROW_PROMPT = 'Enter a number of rows or leave empty for automatic height';
const BRIDGE_MARKER = 'cide-transfer-bridge-v1';
const NO_BRIDGE_FRAME = Symbol('no bridge frame before dispatch');
const BRIDGE_CHUNK_BYTES = 1024 * 1024;
const TERMINAL_SNAPSHOT_CHARS = 100_000;
// `status` is the command an agent runs *because* something is wedged, so its probe may never be
// the slow part: a half-dead Chrome accepts the connection and then says nothing, and
// puppeteer.connect has no handshake timeout of its own. One endpoint attempt — the /json/version
// probe plus the upgrade it authorises — has to fit here, in parallel with every other endpoint.
const STATUS_PROBE_MS = 1_500;
// Every other caller keeps the old allowance: they are doing real work, not diagnosing one.
const CONNECT_TIMEOUT_MS = 15_000;

function failure(code, message, { retryable = false, operationId, details } = {}) {
  const error = new Error(message);
  error.code = code;
  error.retryable = retryable;
  if (operationId) error.operationId = operationId;
  if (details !== undefined) error.details = details;
  return error;
}

async function until(check, description, timeoutMs, intervalMs = 80) {
  const deadline = performance.now() + timeoutMs;
  let lastError;
  do {
    try {
      const result = await check();
      if (result) return result;
    } catch (error) {
      lastError = error;
    }
    await sleep(intervalMs);
  } while (performance.now() < deadline);
  const suffix = lastError ? `: ${lastError.message}` : '';
  throw new Error(`${description}${suffix}`);
}

const asJavaScript = (fn, ...args) =>
  `(${fn})(${args.map(value => JSON.stringify(value)).join(',')})`;

function commandPaletteUi(action, label, { exact = false, dimension, ownedPrompts = [] } = {}) {
  const isShown = node => Boolean(node?.getClientRects().length && node.offsetHeight);
  const quickInput = () => [...document.querySelectorAll('.quick-input-widget input')].find(isShown);
  const hasPrompt = (input, prompt) => input.placeholder === prompt ||
    input.getAttribute('aria-placeholder') === prompt;
  if (action === 'open') {
    const workbench = document.querySelector('.monaco-workbench');
    if (!workbench || (exact && quickInput())) return false;
    workbench.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'F1', code: 'F1', keyCode: 112, which: 112, bubbles: true, cancelable: true,
    }));
    return true;
  }
  if (action === 'ready') {
    return Boolean(quickInput());
  }
  if (action === 'fill') {
    const input = quickInput();
    if (!input || (exact && (input !== document.activeElement || !input.value.startsWith('>')))) return false;
    input.value = `>${label}`;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  }
  if (action === 'choose') {
    const input = quickInput();
    const rows = [...document.querySelectorAll('.quick-input-list .monaco-list-row')];
    const row = rows.find(candidate =>
      candidate.querySelector('.label-name')?.textContent.trim() === label);
    if (!input || !row) return false;
    if (exact) {
      if (input !== document.activeElement || input.value !== `>${label}` || !isShown(row)) return false;
      row.click();
    } else if (row.classList.contains('focused')) {
      input.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true,
      }));
    } else {
      row.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      row.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
      row.click();
    }
    return true;
  }
  if (action === 'submit-dimension') {
    const input = quickInput();
    const matchesPrompt = () => input && input === document.activeElement && isShown(input) &&
      hasPrompt(input, label);
    if (!matchesPrompt()) return false;
    input.value = dimension;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    if (!matchesPrompt()) return false;
    input.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true,
    }));
    return true;
  }
  if (action === 'close') {
    const target = exact ? quickInput() : document.querySelector('.monaco-workbench');
    if (!target) return false;
    if (exact && (target !== document.activeElement || (
      target.value !== `>${label}` && target.value !== '>' &&
      !ownedPrompts.some(prompt => hasPrompt(target, prompt))
    ))) return false;
    target.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true,
    }));
    return true;
  }
  if (action === 'open-status') {
    const item = [...document.querySelectorAll('.statusbar-item')].find(candidate =>
      `${candidate.getAttribute('aria-label') ?? ''} ${candidate.textContent ?? ''}`
        .includes('CIDE Bridge'));
    if (!item) return false;
    (item.querySelector('.statusbar-item-label') ?? item).click();
    return true;
  }
  return false;
}

function bridgeUi(action, ...args) {
  const bridge = window.__CIDE_TRANSFER_BRIDGE__;
  if (!bridge || bridge.marker !== 'cide-transfer-bridge-v1') return null;
  if (action === 'marker') return bridge.marker;
  if (action === 'workspace') return bridge.workspace();
  if (action === 'capabilities') {
    return {
      exec: typeof bridge.exec === 'function',
      execAsync: typeof bridge.startExec === 'function' &&
        typeof bridge.waitExecStatus === 'function',
      execRun: typeof bridge.runExec === 'function' &&
        typeof bridge.waitExecStatus === 'function',
      execLog: typeof bridge.readExecLog === 'function',
      execCancel: typeof bridge.cancelExec === 'function',
      file: typeof bridge.file === 'function',
      transfer: typeof bridge.prepareUpload === 'function' &&
        typeof bridge.inspect === 'function' &&
        typeof bridge.openDownload === 'function' &&
        typeof bridge.readDownloadChunk === 'function',
    };
  }
  if (action === 'status') return bridge.getStatus(args[0]);
  if (action === 'inspect') return bridge.inspect(args[0]);
  if (action === 'file') return bridge.file(args[0]);
  if (action === 'exec') return bridge.exec(args[0]);
  if (action === 'exec-run') return bridge.runExec(args[0]);
  if (action === 'exec-start') return bridge.startExec(args[0]);
  if (action === 'exec-status') return bridge.getExecStatus(args[0]);
  if (action === 'exec-wait') return bridge.waitExecStatus(args[0], args[1]);
  if (action === 'exec-discard') return bridge.discardExec(args[0]);
  if (action === 'read-exec-log') return bridge.readExecLog(args[0]);
  if (action === 'cancel-exec') return bridge.cancelExec(args[0]);
  if (action === 'prepare-upload') return bridge.prepareUpload(args[0]);
  if (action === 'open-download') return bridge.openDownload(args[0]);
  if (action === 'download-chunk') {
    return bridge.readDownloadChunk(args[0], args[1], args[2], args[3])
      .then(({ bytes, ...result }) => result);
  }
  if (action === 'close-download') {
    return bridge.closeDownload(args[0], args[1]);
  }
  return null;
}

function terminalUi(action, terminalId, value, structuredReceipt) {
  const isShown = node => Boolean(node?.getClientRects().length && node.offsetHeight);
  const textarea = node => node?.querySelector('.xterm-helper-textarea');
  if (action === 'mark-existing') {
    for (const node of document.querySelectorAll('.terminal-editor .xterm')) {
      node.dataset.cideExisting = '1';
    }
    return true;
  }
  if (action === 'open-palette') {
    const workbench = document.querySelector('.monaco-workbench');
    if (!workbench) return false;
    workbench.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'F1', code: 'F1', keyCode: 112, which: 112, bubbles: true, cancelable: true,
    }));
    return true;
  }
  if (action === 'fill-palette') {
    const input = [...document.querySelectorAll('.quick-input-widget input')].find(isShown);
    if (!input) return false;
    input.value = '>Terminal: Create New Terminal in Editor Area';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  }
  if (action === 'focus-palette') {
    const input = [...document.querySelectorAll('.quick-input-widget input')].find(isShown);
    if (!input) return false;
    input.focus();
    return true;
  }
  if (action === 'palette-state') {
    const input = [...document.querySelectorAll('.quick-input-widget input')].find(isShown);
    return {
      input: input ? {
        value: input.value,
        focused: document.activeElement === input,
      } : null,
      rows: [...document.querySelectorAll('.quick-input-list .monaco-list-row')]
        .slice(0, 10)
        .map(row => ({
          label: row.querySelector('.label-name')?.textContent.trim() ?? '',
          focused: row.classList.contains('focused'),
        })),
      visibility: document.visibilityState,
    };
  }
  if (action === 'choose-palette') {
    const input = [...document.querySelectorAll('.quick-input-widget input')].find(isShown);
    const rows = [...document.querySelectorAll('.quick-input-list .monaco-list-row')];
    const row = rows.find(candidate =>
      candidate.querySelector('.label-name')?.textContent.trim() ===
        'Terminal: Create New Terminal in Editor Area');
    if (!input || !row) return false;
    if (row.classList.contains('focused')) {
      input.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true,
      }));
    } else {
      row.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      row.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
      row.click();
    }
    return true;
  }
  if (action === 'bind-new') {
    const candidates = [...document.querySelectorAll('.terminal-editor .xterm')].filter(node =>
      !node.dataset.cideExisting && textarea(node) && isShown(node));
    if (candidates.length !== 1) return false;
    candidates[0].dataset.cideTerminal = terminalId;
    return true;
  }
  const node = [...document.querySelectorAll('.xterm')]
    .find(candidate => candidate.dataset.cideTerminal === terminalId);
  if (!node) return null;
  if (action === 'read') {
    return node.querySelector('.xterm-accessibility-tree')?.innerText.slice(-value) ?? '';
  }
  if (action === 'viewport') {
    const tree = node.querySelector('.xterm-accessibility-tree');
    return {
      rows: tree?.children.length ?? 0,
      width: Math.round(tree?.parentElement.getBoundingClientRect().width ?? 0),
      editorWidth: Math.round(node.closest('.terminal-editor')?.getBoundingClientRect().width ?? 0),
      fixed: Boolean(node.closest('.fixed-dims')),
    };
  }
  if (action === 'state') {
    const output = node.querySelector('.xterm-accessibility-tree')?.innerText ?? '';
    return {
      present: true,
      characters: output.length,
      visible: isShown(node),
    };
  }
  if (action === 'all-state') {
    return [...document.querySelectorAll('.terminal-editor .xterm')].map(node => ({
      existing: node.dataset.cideExisting === '1',
      bound: node.dataset.cideTerminal === terminalId,
      visible: isShown(node),
      accessChars: node.querySelector('.xterm-accessibility-tree')?.innerText.length ?? 0,
      rowChars: node.querySelector('.xterm-rows')?.innerText.length ?? 0,
    }));
  }
  if (action === 'ready') {
    const output = node.querySelector('.xterm-accessibility-tree')?.innerText ??
      node.querySelector('.xterm-rows')?.innerText ??
      '';
    return output.trim().length > 0;
  }
  const input = textarea(node);
  if (!input) return null;
  if (structuredReceipt && (action === 'paste' || action === 'enter') &&
      [...document.querySelectorAll('.quick-input-widget input')].some(isShown)) return 'quick-input-open';
  input.focus();
  if (action === 'focus') return document.activeElement === input;
  if (action === 'paste') {
    const transfer = new DataTransfer();
    transfer.setData('text/plain', value);
    input.dispatchEvent(new ClipboardEvent('paste', {
      clipboardData: transfer, bubbles: true, cancelable: true,
    }));
  } else if (action === 'enter') {
    input.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true,
    }));
  } else if (action === 'interrupt') {
    input.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'c', code: 'KeyC', keyCode: 67, which: 67, ctrlKey: true,
      bubbles: true, cancelable: true,
    }));
  }
  return true;
}

// protocolTimeout covers CDP commands *after* connect, not the WebSocket upgrade: an endpoint that
// answers /json/version and then stalls the handshake would otherwise hang the caller forever.
// The race below is that missing cap; a connect that lands after we stopped waiting is dropped
// rather than cached, so it cannot leak a browser nobody holds.
async function connectEndpoint(endpoint, { timeoutMs = CONNECT_TIMEOUT_MS } = {}) {
  let entry = connections.get(endpoint);
  if (entry?.browser?.connected) return entry;
  if (entry?.promise) return entry.promise;
  if (!/^ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[\w-]+$/.test(endpoint)) {
    throw failure('browser_disconnected', 'CDP endpoint must be a local loopback browser endpoint');
  }
  const connecting = puppeteer.connect({
    browserWSEndpoint: endpoint,
    defaultViewport: null,
    protocolTimeout: CONNECT_TIMEOUT_MS,
  });
  let timer;
  const handshake = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(failure(
      'state_unknown',
      `CDP handshake did not complete within ${timeoutMs}ms: the endpoint accepted the connection `
        + 'and then stopped answering, so the page state cannot be read',
      { retryable: true, details: { endpoint, waitedMs: timeoutMs } },
    )), timeoutMs);
    timer.unref?.();
  });
  const promise = Promise.race([
    connecting.then(async browser => {
      const cdp = await browser.target().createCDPSession();
      const connected = { browser, cdp };
      connections.set(endpoint, connected);
      return connected;
    }),
    handshake,
  ]).finally(() => clearTimeout(timer)).catch(error => {
    connections.delete(endpoint);
    if (error.code === 'state_unknown') {
      connecting.then(browser => browser.disconnect(), () => {});
      throw error;
    }
    throw failure('browser_disconnected', `cannot connect dedicated Chrome: ${error.message}`, {
      retryable: true,
    });
  });
  connections.set(endpoint, { promise });
  return promise;
}

async function frameHasWorkbench(frame, adapter = getBuiltinAdapter(DEFAULT_ADAPTER)) {
  const state = await frame.evaluate(() => ({
    href: location.href,
    title: document.title,
    workbench: Boolean(document.querySelector('.monaco-workbench')),
  })).catch(() => null);
  if (!state) return false;
  return Boolean(await adapter.isWorkbenchFrame({ url: frame.url(), frame, state }));
}

async function workbenchFrame(page, timeoutMs = 30_000, adapter = getBuiltinAdapter(DEFAULT_ADAPTER)) {
  return until(async () => {
    const found = [];
    for (const frame of page.frames()) {
      const isWorkbench = await frameHasWorkbench(frame, adapter);
      if (isWorkbench) found.push(frame);
    }
    if (found.length > 1) throw new Error('more than one VS Code workbench in task tab');
    return found[0];
  }, 'login_required: VS Code workbench did not load; complete normal SSO', timeoutMs, 120)
    .catch(error => {
      if (error.message.startsWith('login_required:')) {
        throw failure('login_required', error.message.slice('login_required: '.length), {
          retryable: true,
        });
      }
      throw error;
    });
}

// A task tab is created in the background, and a tab nobody looks at stops producing
// compositor frames, so Page.captureScreenshot would wait for a frame that never arrives.
async function activateTarget(task) {
  const cdp = task?.connection?.cdp;
  if (!cdp || !task.targetId) return;
  await cdp.send('Target.activateTarget', { targetId: task.targetId });
}

// An alert() stops the page from answering CDP until somebody accepts it, and every later command
// waits on that page. Accept and record on every page this driver touches.
function attachDialogGuard(page) {
  if (!page || page.__cideDialogs) return page;
  page.__cideDialogs = [];
  page.on('dialog', dialog => {
    page.__cideDialogs.push({ type: dialog.type(), message: dialog.message().slice(0, 500) });
    dialog.accept().catch(() => {});
  });
  return page;
}

function withDeadline(promise, ms, label) {
  return Promise.race([
    promise,
    sleep(ms).then(() => {
      throw new Error(`${label} timed out after ${ms}ms`);
    }),
  ]);
}

// What is on this page, asked once, with a per-frame deadline: a wedged renderer must not be able
// to turn a status report into a hang.
async function probePage(page, entryUrl, adapter = getBuiltinAdapter(DEFAULT_ADAPTER)) {
  attachDialogGuard(page);
  let frames = [];
  try {
    frames = page.frames();
  } catch {
    frames = [];
  }
  const seen = [];
  for (const frame of frames) {
    let state = null;
    try {
      state = await withDeadline(frame.evaluate(inspectFrame), 5_000, 'frame probe');
    } catch {
      state = null;
    }
    seen.push({ url: frame.url(), frame, state });
  }
  return { ...classify({ frames: seen, entryUrl, adapter }), seen, dialogs: [...(page.__cideDialogs ?? [])] };
}

async function clickInFrame(verdict, action, label) {
  const frame = verdict.frame?.frame ?? verdict.frame;
  if (!frame) return null;
  try {
    return await withDeadline(frame.evaluate(action), 5_000, label);
  } catch {
    return null;
  }
}

// Walking a dead session back to a QR code is the only recovery this tool offers, so it is one
// path with evidence at the end of it, never a timeout dressed up as a diagnosis.
async function resolveWorkbench(task, { loginDir, entryUrl, adapter = getBuiltinAdapter(DEFAULT_ADAPTER) } = {}) {
  const budget = task.driverOptions?.workbenchTimeoutMs ?? 30_000;
  attachDialogGuard(task.page);

  const refuse = async (probe, kind, extra = {}) => {
    const screenshot = await captureViewport(
      task.page,
      loginDir,
      () => activateTarget(task),
    );
    const details = {
      reason: kind,
      ...probe.evidence,
      dialogs: probe.dialogs,
      screenshot,
      ...extra,
    };
    const unknown = kind === 'blank' || kind === 'unknown';
    // Both refusals are safe to retry: nothing was submitted. `login_required` additionally
    // needs the human, which `code` and the screenshot say; `retryable` stays true so the skill
    // can tell the agent "run it again after the scan" instead of "give up".
    throw failure(
      unknown ? 'state_unknown' : 'login_required',
      describePortal(kind, probe.evidence),
      { retryable: true, details },
    );
  };

  const walkToLogin = async (probe, kind) => {
    const frame = probe.frame?.frame ?? probe.frame;
    const step = await adapter.advanceLoginSurface(frame, {
      clickInFrame: (targetFrame, fn, label) => clickInFrame({ frame: targetFrame }, fn, label),
    }).catch(() => null);
    if (step) {
      await sleep(2_000);
      return refuse(await probePage(task.page, entryUrl, adapter), kind, { loginStep: step });
    }
    return refuse(probe, kind);
  };

  // Give a healthy tab the first two seconds untouched: stealing focus from a working tab would
  // be a behaviour change nobody asked for. Only a tab that fails to render gets activated.
  try {
    return await workbenchFrame(task.page, Math.min(2_000, budget), adapter);
  } catch {}
  await activateTarget(task).catch(() => {});
  try {
    return await workbenchFrame(task.page, Math.max(0, budget - 2_000), adapter);
  } catch {}

  const first = await probePage(task.page, entryUrl, adapter);
  if (first.kind === 'workbench') {
    try {
      return await workbenchFrame(task.page, 5_000, adapter);
    } catch {}
  }
  if (first.kind === 'sso_expired' || first.kind === 'sso_page' || first.kind === 'login_required') {
    return walkToLogin(first, first.kind);
  }

  // A blank or errored portal is often a stale tab; one reload is cheap and fixes it.
  if (first.kind === 'portal_error' || first.kind === 'blank') {
    try {
      await withDeadline(
        task.page.reload({ waitUntil: 'domcontentloaded', timeout: 20_000 }),
        22_000,
        'portal reload',
      );
    } catch {}
    try {
      return await workbenchFrame(task.page, Math.min(budget, 20_000), adapter);
    } catch {}
    const second = await probePage(task.page, entryUrl, adapter);
    if (second.kind === 'sso_expired' || second.kind === 'sso_page' || second.kind === 'login_required') {
      return walkToLogin(second, second.kind);
    }
    return refuse(second, second.kind, { reloaded: true });
  }

  return refuse(first, first.kind);
}

// The SSO dialog can live in a cross-origin iframe, so the QR code only exists in a
// composited viewport shot. Prefer a tab on the login path, then the tab an CIDE task owns,
// then the entry page. Used by the `login` verb, which starts from the browser, not from a task.
function loginPageScore(page, entryUrl) {
  let url;
  try {
    url = new URL(page.url());
  } catch {
    return -1;
  }
  if (url.protocol === 'about:') return 0;
  let score = 1;
  if (/\/login\b/.test(url.pathname)) score += 8;
  if (url.searchParams.get('cide_owner')) score += 4;
  try {
    if (entryUrl && url.origin === new URL(entryUrl).origin) score += 2;
  } catch {}
  return score;
}

// The launch flags keep a background tab compositing, so no capture asks for the screen: measured
// on this machine, a screenshot of a background tab in an unfocused (behind another app) window
// came back byte-identical to the active one. `fromSurface: false` is not a way out — it fails
// outright on this configuration.
export const CAPTURE_FIRST_MS = 3_000;
export const CAPTURE_RETRY_MS = 10_000;

function captureShot(cdp, timeoutMs) {
  // A parked renderer can stall this indefinitely; the refusal it illustrates must still land.
  return Promise.race([
    cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }),
    sleep(timeoutMs).then(() => {
      throw new Error(`login screenshot timed out after ${timeoutMs}ms`);
    }),
  ]);
}

export async function captureViewport(page, loginDir, activate) {
  if (!loginDir || !page || page.isClosed()) return null;
  let cdp = null;
  try {
    cdp = await page.createCDPSession();
    let shot;
    try {
      shot = await captureShot(cdp, CAPTURE_FIRST_MS);
    } catch {
      // Raising Chrome interrupts whatever the user is doing, so it is the fallback for a
      // renderer that has parked — never the entry fee of every refusal.
      if (!activate) return null;
      await activate().catch(() => {});
      shot = await captureShot(cdp, CAPTURE_RETRY_MS);
    }
    return await writeLoginScreenshot(loginDir, Buffer.from(shot.data, 'base64'));
  } catch {
    // A page whose renderer is gone cannot be captured; a failed capture never
    // hides the refusal it was meant to illustrate.
    return null;
  } finally {
    await cdp?.detach().catch(() => {});
  }
}

async function evaluateTask(task, action, value = null, structuredReceipt = false) {
  const result = await task.frame.evaluate(asJavaScript(terminalUi, action, task.terminalId, value, structuredReceipt));
  return result;
}

async function withChooserLock(endpoint, operation) {
  const previous = chooserQueues.get(endpoint) ?? Promise.resolve();
  const current = previous.catch(() => {}).then(operation);
  chooserQueues.set(endpoint, current);
  try {
    return await current;
  } finally {
    if (chooserQueues.get(endpoint) === current) chooserQueues.delete(endpoint);
  }
}

async function bridgeFrame(page) {
  return until(async () => {
    const matches = [];
    for (const frame of page.frames()) {
      if (frame.isDetached()) continue;
      const marker = await frame.evaluate(asJavaScript(bridgeUi, 'marker')).catch(() => null);
      if (marker === BRIDGE_MARKER) matches.push(frame);
    }
    if (matches.length > 1) {
      throw new Error('more than one CIDE transfer bridge is open in the task tab');
    }
    return matches[0];
  }, 'transfer bridge did not become ready', 8_000, 100);
}

async function ensureBridge(task) {
  let lastError;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (task.bridgeFrame && !task.bridgeFrame.isDetached()) {
      const marker = await evaluateBridge(task, 'marker').catch(() => null);
      if (marker === BRIDGE_MARKER) return task.bridgeFrame;
    }
    try {
      if (attempt > 0) {
        task.frame = await resolveWorkbench(task, {
          loginDir: task.driverOptions?.loginDir,
          entryUrl: task.driverOptions?.entryUrl,
        });
        task.bridgeFrame = null;
      }
      if (task.driverOptions.fixture) {
        await task.frame.evaluate(asJavaScript(commandPaletteUi, 'open', BRIDGE_COMMAND));
      } else if (attempt === 0) {
        await until(
          () => task.frame.evaluate(asJavaScript(commandPaletteUi, 'open-status')),
          'CIDE status bar command did not become available',
          3_000,
          80,
        );
      } else if (!(await task.frame.evaluate(asJavaScript(commandPaletteUi, 'open-status')))) {
        await task.frame.click('.command-center-quick-pick');
        await until(
          () => task.frame.evaluate(asJavaScript(commandPaletteUi, 'ready', BRIDGE_COMMAND)),
          'command palette did not become ready for the transfer bridge',
          5_000,
          80,
        );
        await task.frame.evaluate(asJavaScript(commandPaletteUi, 'fill', BRIDGE_COMMAND));
        await until(
          () => task.frame.evaluate(asJavaScript(commandPaletteUi, 'choose', BRIDGE_COMMAND)),
          'CIDE transfer bridge command was not selectable',
          8_000,
          80,
        );
      }
      task.bridgeFrame = await bridgeFrame(task.page);
      return task.bridgeFrame;
    } catch (error) {
      lastError = error;
      if (error.code === 'workspace_trust_required') throw error;
      await assertWorkspaceTrusted(task.frame);
      await sleep(250);
      try {
        task.bridgeFrame = await bridgeFrame(task.page);
        return task.bridgeFrame;
      } catch {}
      await task.frame.evaluate(asJavaScript(commandPaletteUi, 'close', BRIDGE_COMMAND))
        .catch(() => {});
    }
  }
  if (lastError?.code) throw lastError;
  throw failure(
    'transfer_bridge_unavailable',
    `CIDE Transfer Bridge is unavailable in this workspace: ${lastError?.message ?? 'unknown error'}. ${BRIDGE_EXTENSIONS_DIR_HINT}`,
    { retryable: false },
  );
}

async function evaluateBridge(task, action, ...args) {
  if (!task.bridgeFrame || task.bridgeFrame.isDetached()) {
    const error = failure('transfer_bridge_unavailable', 'task does not have a transfer bridge');
    error[NO_BRIDGE_FRAME] = true;
    throw error;
  }
  return task.bridgeFrame.evaluate(asJavaScript(bridgeUi, action, ...args));
}

async function ensureBridgeSupports(task, capability, description) {
  let capabilities;
  try {
    await ensureBridge(task);
    capabilities = await evaluateBridge(task, 'capabilities');
  } catch (error) {
    if (error.code) throw error;
    throw failure(
      'transfer_bridge_unavailable',
      `${description} capability check failed: ${error.message}`,
      { retryable: true },
    );
  }
  let workspace;
  try {
    workspace = await evaluateBridge(task, 'workspace');
  } catch (error) {
    throw failure(
      'transfer_bridge_unavailable',
      `${description} workspace proof failed: ${error.message}`,
      { retryable: true },
    );
  }
  if (!workspace || typeof workspace.root !== 'string' ||
      typeof workspace.instanceId !== 'string' ||
      workspace.instanceId.length === 0) {
    throw failure(
      'transfer_bridge_unavailable',
      'the open CIDE transfer bridge did not prove its workspace and instance identity',
      { retryable: true },
    );
  }
  if (workspace.root !== task.root) {
    throw failure(
      'workspace_mismatch',
      `bridge workspace ${workspace.root} does not match task root ${task.root}`,
      {
        retryable: false,
        details: {
          submitted: false,
          phase: 'bridge_preflight',
          expectedRoot: task.root,
          actualRoot: workspace.root,
        },
      },
    );
  }
  if (task.bridgeInstanceId && task.bridgeInstanceId !== workspace.instanceId) {
    throw failure(
      'workspace_mismatch',
      'bridge instance identity changed before the request was submitted',
      {
        retryable: false,
        details: {
          submitted: false,
          phase: 'bridge_preflight',
          reason: 'instance_mismatch',
          expectedInstanceId: task.bridgeInstanceId,
          actualInstanceId: workspace.instanceId,
        },
      },
    );
  }
  task.bridgeInstanceId = workspace.instanceId;
  if (capabilities?.[capability] !== true) {
    throw failure(
      'transfer_bridge_unavailable',
      `the open CIDE transfer bridge does not support ${description}`,
      { retryable: true },
    );
  }
  return capabilities;
}

async function waitForBridgeStatus(task, operationId, timeoutMs) {
  const deadline = performance.now() + timeoutMs;
  do {
    if (task.page.isClosed()) throw new Error('task tab closed while the bridge was running');
    const status = await evaluateBridge(task, 'status', operationId);
    if (status?.state === 'complete') return status.result;
    if (status?.state === 'error') {
      throw failure(
        status.error?.code ?? 'transfer_operation_failed',
        status.error?.message ?? 'transfer bridge failed',
        { operationId, details: status.error?.details },
      );
    }
    await sleep(50);
  } while (performance.now() < deadline);
  throw new Error(`no verified transfer result within ${timeoutMs}ms`);
}

async function consumeExecStatus(task, operationId, status) {
  if (status?.state === 'complete' && status.operationId === operationId) {
    await evaluateBridge(task, 'exec-discard', operationId).catch(() => {});
    return status.result;
  }
  if (status?.state === 'error' && status.operationId === operationId) {
    await evaluateBridge(task, 'exec-discard', operationId).catch(() => {});
    throw failure(
      status.error?.code ?? 'command_failed',
      status.error?.message ?? 'command bridge failed',
      { operationId, details: status.error?.details },
    );
  }
  if (status?.state === 'missing' || !status) {
    throw new Error(`command bridge lost operation ${operationId}`);
  }
  return undefined;
}

async function waitForExecStatus(task, operationId, timeoutMs, initialStatus) {
  const deadline = performance.now() + timeoutMs + 10_000;
  let readErrors = 0;
  if (initialStatus !== undefined) {
    const initialResult = await consumeExecStatus(task, operationId, initialStatus);
    if (initialResult !== undefined) return initialResult;
  }
  do {
    if (task.page.isClosed()) throw new Error('task tab closed while the command was running');
    let status;
    try {
      status = await evaluateBridge(
        task,
        'exec-wait',
        operationId,
        Math.min(5_000, Math.max(25, Math.round(deadline - performance.now()))),
      );
      readErrors = 0;
    } catch (error) {
      readErrors += 1;
      if (readErrors >= 3) throw error;
      await sleep(100);
      continue;
    }
    const result = await consumeExecStatus(task, operationId, status);
    if (result !== undefined) return result;
  } while (performance.now() < deadline);
  throw new Error(`no command result within ${timeoutMs}ms`);
}

async function createTerminal(task) {
  try {
    try {
      await evaluateTask(task, 'mark-existing');
    } catch {
      task.frame = await resolveWorkbench(task, {
        loginDir: task.driverOptions?.loginDir,
        entryUrl: task.driverOptions?.entryUrl,
      });
      await evaluateTask(task, 'mark-existing');
    }
    await sleep(500);
    await evaluateTask(task, 'mark-existing');
    if (task.rebindAfterStructured &&
        await task.frame.evaluate(asJavaScript(commandPaletteUi, 'ready'))) throw quickInputOpen();
    if (task.driverOptions.fixture) {
      if (!await evaluateTask(task, 'open-palette')) {
        throw new Error('command palette could not be opened');
      }
    } else {
      await task.frame.click('.command-center-quick-pick');
    }
    await until(() => evaluateTask(task, 'focus-palette'),
      'command palette did not become ready', 10_000, 80);
    await evaluateTask(task, 'fill-palette');
    try {
      await until(() => evaluateTask(task, 'choose-palette'),
        'editor-area terminal command was not selectable', 12_000, 80);
    } catch (error) {
      const state = await evaluateTask(task, 'palette-state').catch(() => null);
      error.message = `${error.message}; palette=${JSON.stringify(state)}`;
      throw error;
    }
    await until(() => evaluateTask(task, 'bind-new'),
      'new editor-area terminal could not be bound', 15_000, 80);
    await until(() => evaluateTask(task, 'ready'),
      'new editor-area terminal did not reach a shell prompt', 2_000, 100)
      .catch(() => {});
  } catch (error) {
    if (['terminal_missing', 'terminal_unverified', 'workspace_trust_required'].includes(error.code)) throw error;
    await assertWorkspaceTrusted(task.frame);
    throw failure('terminal_missing', error.message, { retryable: true });
  }
}

function verifyFrame(task) {
  if (task.driverOptions.fixture) return;
  const adapter = task.adapter ?? getBuiltinAdapter(DEFAULT_ADAPTER);
  const frameUrl = task.frame.url();
  const originConfig = task.config ?? {
    entryUrl: task.driverOptions.entryUrl,
    allowedOrigins: task.driverOptions.allowedOrigins,
  };
  if (!adapter.verifyFrameOrigin(frameUrl, originConfig)) {
    throw failure('login_required', 'unexpected workbench host; normal login is required', {
      retryable: true,
    });
  }
}

function hasWorkspaceTrustUi() {
  if (document.getElementById('status.workspaceTrust')) return true;
  const isShown = node => Boolean(node?.getClientRects().length && node.offsetHeight);
  const indicators = [
    'trust the authors',
    'workspace trust',
    'restricted mode',
    'trust folder',
    '信任此文件夹',
    '信任此作者',
    '工作区信任',
    '受限模式',
    '是否信任',
  ];
  return [...document.querySelectorAll('.monaco-dialog-box')].some(box => {
    if (!isShown(box)) return false;
    const text = (box.textContent ?? '').toLowerCase();
    return indicators.some(indicator => text.includes(indicator));
  });
}

async function assertWorkspaceTrusted(frame) {
  if (!frame) return;
  const blocked = await frame.evaluate(asJavaScript(hasWorkspaceTrustUi)).catch(() => false);
  if (blocked) {
    throw failure('workspace_trust_required',
      'trust only the dedicated CIDE test workspace in this Chrome profile', { retryable: true });
  }
}

function verifyOwnedTarget(targetUrl, task) {
  const adapter = task.adapter ?? getBuiltinAdapter(DEFAULT_ADAPTER);
  let url;
  try {
    url = new URL(targetUrl);
  } catch {
    throw failure('target_mismatch', 'CIDE task target has an invalid URL', {
      retryable: false,
    });
  }
  if (!adapter.verifyTargetUrl(targetUrl, task.root, task.ownershipToken)) {
    throw failure(
      'target_mismatch',
      `target ${task.targetId} is not the persisted CIDE target for task ${task.taskId} ` +
        `(expectedFolder=${JSON.stringify(task.root)}, ` +
        `expectedOwner=${JSON.stringify(task.ownershipToken)}, ` +
        `(folder=${JSON.stringify(url.searchParams.get('folder'))}, ` +
        `owner=${JSON.stringify(url.searchParams.get('cide_owner'))})`,
      {
        retryable: false,
        details: {
          targetId: task.targetId,
          expectedRoot: task.root,
          expectedOwnershipToken: task.ownershipToken,
          actualRoot: url.searchParams.get('folder'),
          actualOwnershipToken: url.searchParams.get('cide_owner'),
          actualUrl: url.href,
        },
      },
    );
  }
}

async function openTaskTab(options, endpoint, task) {
  const adapter = task.adapter ?? getBuiltinAdapter(DEFAULT_ADAPTER);
  const { browser, cdp } = await connectEndpoint(endpoint);
  const marker = randomUUID();
  const blank = `about:blank#cide-${marker}`;
  const { targetId } = await cdp.send('Target.createTarget', { url: blank, background: true });
  task.endpoint = endpoint;
  task.targetId = targetId;
  task.connection = { browser, cdp };
  const target = await browser.waitForTarget(candidate => candidate.url() === blank, {
    timeout: 10_000,
  });
  const page = await target.page();
  if (!page) throw failure('browser_disconnected', 'background tab has no page', { retryable: true });
  task.page = page;
  if (options.fixture) {
    const taskUrl = new URL(options.entryUrl);
    taskUrl.searchParams.set('folder', task.root);
    taskUrl.searchParams.set('cide_owner', task.ownershipToken);
    task.url = taskUrl.href;
  } else {
    task.url = buildTaskUrl(options.entryUrl, task.root, task.ownershipToken, adapter);
  }
  await page.goto(task.url, { waitUntil: 'domcontentloaded', timeout: 25_000 });
  verifyOwnedTarget(page.url(), task);
  task.background = await page.evaluate(() => document.visibilityState === 'hidden');
  task.frame = await resolveWorkbench(task, {
    loginDir: options.loginDir,
    entryUrl: options.entryUrl,
    adapter,
  });
  verifyFrame(task);
  await assertWorkspaceTrusted(task.frame);
  if (!options.fixture) {
    await task.frame.client.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  }
}

function quickInputOpen(operationId) {
  return failure('terminal_unverified', 'quick input is open on the bound terminal', {
    retryable: true,
    operationId,
  });
}

async function submitAndRead(task, command, timeoutMs, operationId, structuredReceipt = false) {
  const pasted = await evaluateTask(task, 'paste', buildCommand({
    operationId,
    root: task.root,
    command,
  }), structuredReceipt);
  if (pasted === 'quick-input-open') throw quickInputOpen(operationId);
  if (!pasted) {
    throw failure('terminal_missing', 'terminal disappeared before paste', { retryable: true });
  }
  await sleep(60);
  let entered;
  try {
    entered = await evaluateTask(task, 'enter', null, structuredReceipt);
  } catch (error) {
    throw failure(
      'submission_unknown',
      `cannot confirm the Enter submission: ${error.message}`,
      { retryable: false, operationId },
    );
  }
  if (entered === 'quick-input-open') {
    task.terminalId = null;
    task.identity = null;
    task.rebindAfterStructured = true;
    throw failure('submission_unknown', 'command is still pasted behind quick input; do not replay this operation', {
      operationId,
    });
  }
  if (!entered) {
    await evaluateTask(task, 'interrupt').catch(() => {});
    task.terminalId = null;
    task.identity = null;
    throw failure('terminal_unverified', 'terminal input disappeared before Enter was dispatched',
      { retryable: true, operationId });
  }

  try {
    const deadline = performance.now() + timeoutMs;
    const snapshotLimit = structuredReceipt
      ? MAX_STRUCTURED_OUTPUT_CHARS + TERMINAL_SNAPSHOT_CHARS
      : TERMINAL_SNAPSHOT_CHARS;
    let observed = '';
    let submitted = false;
    do {
      const text = await evaluateTask(task, 'read', snapshotLimit);
      if (text === null) {
        throw failure('terminal_missing', 'bound terminal disappeared after submission');
      }
      observed = mergeTerminalSnapshots(observed, text);
      if (structuredReceipt) observed = observed.slice(-snapshotLimit);
      const receipt = readReceipt(observed, operationId, {
        expectedRoot: task.root,
        expectedTty: task.identity?.tty,
        expectedPid: task.identity?.pid,
        structuredReceipt,
      });
      if (receipt.submitted) submitted = true;
      if (receipt.state === 'complete') return receipt;
      if (receipt.state === 'workspace_mismatch') {
        throw failure('workspace_mismatch',
          `terminal cwd ${receipt.identity.cwd} does not equal ${task.root}`);
      }
      if (receipt.state === 'terminal_identity_mismatch') {
        throw failure('terminal_identity_mismatch', 'terminal TTY or shell PID changed');
      }
      await sleep(60);
    } while (performance.now() < deadline);
    const missing = submitted ? 'completion receipt' : 'verified start receipt after Enter';
    throw failure('submission_unknown',
      `no ${missing} within ${timeoutMs}ms; do not replay this operation`, {
        retryable: false,
        operationId,
      });
  } catch (error) {
    if ([
      'submission_unknown',
      'workspace_mismatch',
      'terminal_identity_mismatch',
    ].includes(error.code)) {
      throw error;
    }
    throw failure(
      'submission_unknown',
      `command was submitted but its result could not be read: ${error.message}`,
      { retryable: false, operationId },
    );
  }
}

async function withStructuredTerminalDimensions(task, operationId, submit) {
  const bound = { frame: task.frame, terminalId: task.terminalId };
  const initialViewport = await evaluateTask(bound, 'viewport');
  const palette = (...args) => bound.frame.evaluate(asJavaScript(commandPaletteUi, ...args));
  const closed = async () => !await palette('ready');
  let needsRestore = false;

  async function resize(columns, rows) {
    if (!await closed()) throw quickInputOpen(operationId);
    if (!await evaluateTask(bound, 'focus') || !await palette('open', null, { exact: true })) return false;
    let commandSelected = false;
    try {
      await until(() => palette('fill', TERMINAL_DIMENSIONS_COMMAND, { exact: true }),
        'terminal dimension palette did not open', 2_000);
      await until(() => palette('choose', TERMINAL_DIMENSIONS_COMMAND, { exact: true }),
        'fixed terminal dimensions command is unavailable', 2_000);
      commandSelected = true;
      // The columns can apply even if the rows prompt is interrupted.
      await until(async () => {
        const accepted = await palette('submit-dimension', COLUMN_PROMPT, { dimension: columns })
          .catch(error => {
            if (columns) needsRestore = true;
            throw error;
          });
        if (accepted && columns) needsRestore = true;
        return accepted;
      }, 'terminal column prompt did not open', 2_000);
      await until(() => palette('submit-dimension', ROW_PROMPT, { dimension: rows }),
        'terminal row prompt did not open', 2_000);
      await until(closed, 'terminal dimension prompt did not close', 2_000);
      if (rows) {
        await until(async () => (await evaluateTask(bound, 'viewport'))?.rows >= Number(rows),
          'terminal viewport did not expand', 2_000);
      } else {
        // VS Code can remove the fixed-size class before xterm updates its rendered width.
        await until(async () => {
          const viewport = await evaluateTask(bound, 'viewport');
          return viewport && !viewport.fixed && (viewport.editorWidth !== initialViewport?.editorWidth ||
            viewport.width === initialViewport.width);
        }, 'terminal sizing did not reset', 2_000);
        needsRestore = false;
      }
      return true;
    } catch {
      if (!await closed()) {
        const canceled = await palette('close', TERMINAL_DIMENSIONS_COMMAND, {
          exact: true,
          ownedPrompts: commandSelected ? [COLUMN_PROMPT, ROW_PROMPT] : [],
        });
        if (!canceled) throw quickInputOpen(operationId);
        await until(closed, 'terminal dimension palette did not close', 2_000)
          .catch(() => { throw quickInputOpen(operationId); });
      }
      return false;
    }
  }

  if (!await closed()) throw quickInputOpen(operationId);
  if (initialViewport?.fixed) return submit();
  try {
    const resized = await resize(STRUCTURED_TERMINAL_COLUMNS, STRUCTURED_TERMINAL_ROWS);
    if (!resized && needsRestore && !await resize('', '')) {
      throw failure('terminal_unverified', 'terminal dimensions could not be reset before submission', {
        retryable: true,
        operationId,
      });
    }
    return await submit();
  } finally {
    if (needsRestore && !await resize('', '').catch(() => false) && task.terminalId === bound.terminalId) {
      // Keep the operation's receipt or error. Later work must bind a new terminal.
      task.terminalId = null;
      task.identity = null;
      task.rebindAfterStructured = true;
    }
  }
}

export function createPuppeteerDriver(options = {}) {
  const driverOptions = {
    fixture: options.fixture === true,
    adapter: options.adapter,
    allowedOrigins: options.allowedOrigins,
    entryUrl: options.entryUrl,
    endpoints: options.endpoints,
    configPath: options.configPath,
    chrome: options.chrome,
    loginDir: options.loginDir ?? null,
    workbenchTimeoutMs: options.workbenchTimeoutMs ?? 30_000,
  };
  const tasks = new Map();
  const setupQueues = new Map();
  const usedBrowsers = new Set();
  let endpointCursor = 0;

  async function config() {
    if (driverOptions.entryUrl && driverOptions.endpoints) {
      const adapter = await loadAdapter(driverOptions.adapter ?? DEFAULT_ADAPTER);
      return {
        entryUrl: driverOptions.entryUrl,
        allowedOrigins: driverOptions.allowedOrigins ?? [new URL(driverOptions.entryUrl).origin],
        adapter,
        endpoints: driverOptions.endpoints.map(endpoint => ({ endpoint })),
      };
    }
    if (!driverOptions.configPath) throw new Error('CIDE config path is required');
    const loaded = await readConfig(driverOptions.configPath);
    const adapter = await loadAdapter(loaded.adapter, {
      baseDir: new URL('.', `file://${driverOptions.configPath}`).pathname,
    });
    const endpoints = await Promise.all(loaded.profiles.map(async profile => {
      try {
        return {
          profileId: profile.id,
          endpoint: await resolveProfileEndpoint(profile.path),
        };
      } catch (error) {
        return { profileId: profile.id, error };
      }
    }));
    return {
      entryUrl: loaded.entryUrl,
      allowedOrigins: loaded.allowedOrigins,
      adapter,
      endpoints,
    };
  }

  async function endpointCandidates({ profileId = null, allowLaunch = false } = {}) {
    const preferred = loaded => loaded.endpoints.filter(candidate =>
      candidate.endpoint &&
      (profileId === null ||
        candidate.profileId === undefined ||
        candidate.profileId === profileId));
    let loaded = await config();
    let candidates = preferred(loaded);
    // A port file outlives the browser that wrote it. Trust the socket, not the file.
    const live = [];
    for (const candidate of candidates) {
      if (await endpointReady(candidate.endpoint)) live.push(candidate);
    }
    candidates = live;
    if (candidates.length === 0 && allowLaunch && driverOptions.configPath) {
      // Launching Chrome is per-endpoint setup like any other: two concurrent logins must not
      // race the same --user-data-dir.
      const key = `launch:${profileId ?? 'any'}`;
      const previous = setupQueues.get(key) ?? Promise.resolve();
      const current = previous.catch(() => {}).then(() => ensureProfileBrowser({
        configPath: driverOptions.configPath,
        profileId,
        chrome: driverOptions.chrome,
      }));
      setupQueues.set(key, current);
      try {
        await current;
      } finally {
        if (setupQueues.get(key) === current) setupQueues.delete(key);
      }
      loaded = await config();
      candidates = preferred(loaded);
    }
    if (candidates.length === 0) {
      for (const candidate of loaded.endpoints.filter(c => c.endpoint)) {
        if (await endpointReady(candidate.endpoint)) candidates.push(candidate);
      }
    }
    return {
      candidates,
      entryUrl: loaded.entryUrl,
      allowedOrigins: loaded.allowedOrigins,
      adapter: loaded.adapter,
      error: loaded.endpoints.find(candidate => candidate.error)?.error ?? null,
    };
  }

  // Ask the browser which page targets still exist before touching any of them: a
  // closed target lingers in the client-side list and asking it for a page stalls.
  async function openPages(connection) {
    const { targetInfos } = await connection.cdp.send('Target.getTargets');
    const live = new Set(targetInfos
      .filter(info => info.type === 'page')
      .map(info => info.targetId));
    const pages = [];
    for (const target of connection.browser.targets()) {
      if (target.type() !== 'page' || !live.has(target._targetId)) continue;
      const page = await target.page().catch(() => null);
      if (!page || page.isClosed()) continue;
      attachDialogGuard(page);
      pages.push({ targetId: target._targetId, page });
    }
    return pages;
  }

  async function workbenchPage(pages, adapter = getBuiltinAdapter(DEFAULT_ADAPTER)) {
    for (const { targetId, page } of pages) {
      let frames;
      try {
        frames = page.frames();
      } catch {
        continue;
      }
      for (const frame of frames) {
        if (await frameHasWorkbench(frame, adapter)) return { targetId, page };
      }
    }
    return null;
  }

  // Only the `login` verb captures from a page it did not open itself: it has no task and so
  // no failure site to capture at. Everywhere else the refusal is illustrated in place.
  async function captureLoginViewport(pages, entryUrl, connection, loginDir) {
    if (!loginDir) return null;
    const ordered = [...pages].sort((left, right) =>
      loginPageScore(right.page, entryUrl) - loginPageScore(left.page, entryUrl));
    for (const { targetId, page } of ordered) {
      const path = await captureViewport(
        page,
        loginDir,
        () => connection.cdp.send('Target.activateTarget', { targetId }),
      );
      if (path) return path;
    }
    return null;
  }

  // Walks the most promising page to its QR code before photographing it: the portal refuses to
  // redirect on its own, so an untouched screenshot is a picture of the error, not of a login.
  async function loginRecovery(pages, entryUrl, connection, loginDir, adapter = getBuiltinAdapter(DEFAULT_ADAPTER)) {
    const ordered = [...pages].sort((left, right) =>
      loginPageScore(right.page, entryUrl) - loginPageScore(left.page, entryUrl));
    for (const { targetId, page } of ordered.slice(0, 2)) {
      const before = await probePage(page, entryUrl, adapter).catch(() => null);
      if (before?.kind === 'sso_expired' || before?.kind === 'sso_page') {
        const frame = before.frame?.frame ?? before.frame;
        await adapter.advanceLoginSurface(frame, {
          clickInFrame: (targetFrame, fn, label) => clickInFrame({ frame: targetFrame }, fn, label),
        }).catch(() => null);
        await sleep(2_000);
      }
      const screenshot = await captureViewport(
        page,
        loginDir,
        () => connection.cdp.send('Target.activateTarget', { targetId }),
      );
      if (screenshot) {
        return {
          screenshot,
          reason: before?.kind === 'sso_expired' ? 'sso_expired' : (before?.kind ?? 'unknown'),
          evidence: before?.evidence ?? null,
        };
      }
    }
    return null;
  }

  // A freshly launched Chrome reports about:blank for a moment. Probing that instant would
  // screenshot an empty page and call it a login problem, so wait for the entry page to exist.
  async function waitForEntryPage(connection, entryUrl, timeoutMs = 20_000) {
    const deadline = performance.now() + timeoutMs;
    let pages = await openPages(connection);
    let probe = null;
    do {
      for (const { page } of pages) {
        const url = page.url();
        if (url === 'about:blank' || url.startsWith('chrome://')) continue;
        probe = await probePage(page, entryUrl).catch(() => null);
        if (probe && probe.kind !== 'blank') break;
      }
      if (probe && probe.kind !== 'blank') return pages;
      await sleep(500);
      pages = await openPages(connection);
    } while (performance.now() < deadline);
    return pages;
  }

  // Answers "can I work right now?" without waiting: no polling, no task, no queue slot.
  async function login({ profileId = null, loginDir = driverOptions.loginDir } = {}) {
    const { candidates, entryUrl, adapter, error } = await endpointCandidates({
      profileId,
      allowLaunch: true,
    });
    let lastError = error;
    let firstLogin = null;
    for (const candidate of candidates) {
      try {
        const connection = await connectEndpoint(candidate.endpoint);
        usedBrowsers.add(connection.browser);
        const pages = await waitForEntryPage(connection, entryUrl);
        const ready = await workbenchPage(pages, adapter);
        if (ready) {
          return {
            status: 'ready',
            profileId: candidate.profileId ?? null,
            targetId: ready.targetId,
          };
        }
        // One expired profile must not hide a ready one, so remember this page and keep going.
        // The screenshot is taken *after* walking the page to its QR tab, otherwise the user is
        // handed a picture of an error dialog and told to scan it.
        if (!firstLogin) {
          const recovered = await loginRecovery(pages, entryUrl, connection, loginDir, adapter)
            .catch(() => null);
          firstLogin = {
            profileId: candidate.profileId ?? null,
            screenshot: recovered?.screenshot ?? null,
            reason: recovered?.reason ?? 'unknown',
            evidence: recovered?.evidence ?? null,
          };
        }
      } catch (caught) {
        lastError = caught;
      }
    }
    if (firstLogin) {
      return {
        status: 'login_required',
        profileId: firstLogin.profileId,
        screenshot: firstLogin.screenshot,
        hint: LOGIN_HINT,
        reason: firstLogin.reason,
        evidence: firstLogin.evidence,
      };
    }
    throw lastError ?? failure(
      'browser_disconnected',
      'no Chrome CDP endpoint is configured',
      { retryable: true },
    );
  }

  function recoveredIdentity(task) {
    if (task.identity) return task.identity;
    if (typeof task.tty !== 'string' || !Number.isInteger(task.pid) ||
        typeof task.cwd !== 'string') {
      return null;
    }
    return { tty: task.tty, pid: task.pid, cwd: task.cwd };
  }

  async function prepareAttachedTask(task, candidate, target, loaded = {}) {
    const page = await target.page();
    if (!page || page.isClosed()) return false;
    const connection = await connectEndpoint(candidate.endpoint);
    usedBrowsers.add(connection.browser);
    const managedTask = {
      ...task,
      driverOptions,
      adapter: loaded.adapter,
      config: loaded,
      endpoint: candidate.endpoint,
      profileId: candidate.profileId,
      page,
      connection,
      frame: null,
      bridgeFrame: null,
      bridgeInstanceId: task.bridgeInstanceId ?? null,
      identity: recoveredIdentity(task),
      recovery: 'attached',
    };
    verifyOwnedTarget(page.url(), managedTask);
    managedTask.frame = await resolveWorkbench(managedTask, {
      loginDir: driverOptions.loginDir,
      entryUrl: loaded.entryUrl ?? driverOptions.entryUrl,
      adapter: loaded.adapter,
    });
    verifyFrame(managedTask);
    await assertWorkspaceTrusted(managedTask.frame);
    if (!driverOptions.fixture) {
      await managedTask.frame.client.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    }
    managedTask.background = await page.evaluate(() =>
      document.visibilityState === 'hidden');
    tasks.set(managedTask.taskId, managedTask);
    return managedTask;
  }

  async function targetExists(task) {
    if (!task.targetId || !task.connection?.cdp) return false;
    const { targetInfos } = await task.connection.cdp.send('Target.getTargets');
    return targetInfos.some(info =>
      info.targetId === task.targetId && info.type === 'page');
  }

  async function attachOwnedTask(task, loaded) {
    if (!task.targetId || !task.ownershipToken) return null;
    const candidates = loaded.endpoints.filter(candidate =>
      candidate.endpoint &&
      (task.profileId === undefined || candidate.profileId === task.profileId));
    if (candidates.length === 0) {
      throw failure(
        'browser_disconnected',
        `the Chrome profile for task ${task.taskId} is no longer configured`,
        { retryable: true, details: { profileId: task.profileId ?? null } },
      );
    }
    for (const candidate of candidates) {
      let connection;
      try {
        connection = await connectEndpoint(candidate.endpoint);
      } catch (error) {
        if (candidates.length === 1) throw error;
        continue;
      }
      usedBrowsers.add(connection.browser);
      const { targetInfos } = await connection.cdp.send('Target.getTargets');
      if (!targetInfos.some(info =>
        info.targetId === task.targetId && info.type === 'page')) {
        continue;
      }
      const target = connection.browser.targets().find(candidateTarget =>
        candidateTarget._targetId === task.targetId);
      if (!target) continue;
      const attached = await prepareAttachedTask(task, candidate, target, loaded);
      if (!attached) continue;
      if (!await targetExists(attached)) {
        tasks.delete(attached.taskId);
        continue;
      }
      return attached;
    }
    return null;
  }

  async function createTaskTarget(task, loaded, { previousTargetId = null } = {}) {
    const available = loaded.endpoints.filter(candidate => candidate.endpoint);
    if (available.length === 0) {
      throw loaded.endpoints[0]?.error ??
        failure('browser_disconnected', 'no Chrome CDP endpoint is configured', {
          retryable: true,
        });
    }
    const preferred = available.find(candidate =>
      (task.profileId !== undefined && candidate.profileId === task.profileId) ||
      (task.profileId === undefined && task.endpoint === candidate.endpoint));
    const selected = preferred ?? available[endpointCursor++ % available.length];
    const managedTask = {
      ...task,
      driverOptions,
      adapter: loaded.adapter,
      config: loaded,
      endpoint: selected.endpoint,
      profileId: selected.profileId,
      ownershipToken: task.ownershipToken ?? randomUUID(),
      bridgeInstanceId: task.bridgeInstanceId ?? null,
      terminalId: task.terminalId ?? null,
      identity: recoveredIdentity(task),
      targetId: null,
      page: null,
      connection: null,
      bridgeFrame: null,
      previousTargetId,
      recovery: previousTargetId === null ? 'created' : 'replaced_closed_target',
    };
    tasks.set(task.taskId, managedTask);
    try {
      const connection = await connectEndpoint(selected.endpoint);
      usedBrowsers.add(connection.browser);
      const previousSetup = setupQueues.get(selected.endpoint) ?? Promise.resolve();
      const currentSetup = previousSetup.catch(() => {}).then(() =>
        openTaskTab({
          ...driverOptions,
          entryUrl: loaded.entryUrl,
        }, selected.endpoint, managedTask));
      setupQueues.set(selected.endpoint, currentSetup);
      try {
        await currentSetup;
      } finally {
        if (setupQueues.get(selected.endpoint) === currentSetup) {
          setupQueues.delete(selected.endpoint);
        }
      }
      if (!driverOptions.fixture) {
        const title = await managedTask.frame.evaluate(() => document.title);
        if (!title.includes(basename(task.root) + ' — code-server')) {
          throw failure('target_mismatch',
            `workbench title ${JSON.stringify(title)} does not match ${basename(task.root)}`);
        }
      }
      return managedTask;
    } catch (error) {
      await discardCreatedTask(managedTask);
      throw error;
    }
  }

  async function discardCreatedTask(task) {
    const targetId = task.targetId;
    const cdp = task.connection?.cdp;
    tasks.delete(task.taskId);
    if (!targetId || !cdp) return;
    await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
  }

  async function ensureTerminal(task) {
    if (!task.requiresTerminal) return;
    if (task.identity) {
      const present = await evaluateTask(task, 'state').catch(() => null);
      if (present?.present) return;
      task.identity = null;
      task.terminalId = null;
    }
    try {
      await bindTerminal(task);
      task.rebindAfterStructured = false;
    } catch (error) {
      if (['terminal_missing', 'terminal_unverified', 'workspace_trust_required'].includes(error.code)) throw error;
      throw failure('terminal_missing', error.message, { retryable: true });
    }
  }

  async function ensureTask(task) {
    const requiresTerminal = task.requiresTerminal !== false;
    let current = tasks.get(task.taskId);
    let brokenTask = null;
    if (current) {
      current.requiresTerminal ||= requiresTerminal;
      // A closed target surfaces its page close event asynchronously, so a live
      // page object is not proof that the target still exists. Ask the browser.
      const targetAlive = current.connection?.browser?.connected === true &&
        await targetExists(current).catch(() => false);
      if (targetAlive) {
        try {
          await ensureTerminal(current);
          return taskState(current);
        } catch (error) {
          if (await targetExists(current).catch(() => false)) throw error;
        }
      }
      brokenTask = current;
      tasks.delete(current.taskId);
      current = null;
    }

    const loaded = await config();
    const savedTask = {
      ...brokenTask,
      ...current,
      ...task,
      requiresTerminal,
      ownershipToken: task.ownershipToken ??
        current?.ownershipToken ??
        brokenTask?.ownershipToken ??
        randomUUID(),
      targetId: task.targetId ?? current?.targetId ?? brokenTask?.targetId ?? null,
    };
    const attached = await attachOwnedTask(savedTask, loaded);
    if (attached) {
      attached.requiresTerminal ||= requiresTerminal;
      // A task that fails its terminal setup must not stay in the map just because it was
      // attached to an existing target rather than created with a new one.
      try {
        await ensureTerminal(attached);
      } catch (error) {
        await discardCreatedTask(attached);
        throw error;
      }
      return taskState(attached);
    }

    const previousTargetId = savedTask.targetId ?? null;
    const created = await createTaskTarget(savedTask, loaded, { previousTargetId });
    try {
      await ensureTerminal(created);
      return taskState(created);
    } catch (error) {
      await discardCreatedTask(created);
      throw error;
    }
  }

  function taskState(task) {
    return {
      taskId: task.taskId,
      root: task.root,
      endpoint: task.endpoint,
      profileId: task.profileId,
      targetId: task.targetId,
      ownershipToken: task.ownershipToken,
      bridgeInstanceId: task.bridgeInstanceId,
      recovery: task.recovery,
      ...(task.previousTargetId === undefined
        ? {}
        : { previousTargetId: task.previousTargetId }),
      terminalId: task.terminalId,
      ...(task.identity
        ? {
            tty: task.identity.tty,
            pid: task.identity.pid,
            cwd: task.identity.cwd,
          }
        : {}),
      background: task.background,
    };
  }

  async function bindTerminal(task) {
    if (task.identity) return;
    task.terminalId ??= randomUUID();
    await createTerminal(task);
    const operationId = `bind-${randomUUID()}`;
    const bound = await submitAndRead(
      task,
      "printf '__CIDE_BOUND__\\n'",
      60_000,
      operationId,
    );
    if (bound.exitCode !== 0) {
      throw failure('terminal_missing', `terminal binding command exited ${bound.exitCode}`, {
        retryable: true,
      });
    }
    task.identity = bound.identity;
  }

  async function run({
    taskId,
    command,
    timeoutMs = 120_000,
    operationId = randomUUID(),
    structuredReceipt = false,
  }) {
    const task = tasks.get(taskId);
    if (!task) throw failure('terminal_missing', `task ${taskId} is not prepared`, {
      retryable: true,
    });
    if (!task.terminalId && task.requiresTerminal) await ensureTerminal(task);
    const startedAt = performance.now();
    const submit = () => submitAndRead(task, command, timeoutMs, operationId, structuredReceipt);
    const receipt = structuredReceipt
      ? await withStructuredTerminalDimensions(task, operationId, submit)
      : await submit();
    if (task.terminalId && !task.identity) task.identity = receipt.identity;
    return {
      exitCode: receipt.exitCode,
      output: receipt.output,
      outputTruncated: receipt.truncated,
      tty: receipt.identity.tty,
      pid: receipt.identity.pid,
      cwd: receipt.identity.cwd,
      targetId: task.targetId,
      durationMs: Math.round(performance.now() - startedAt),
    };
  }

  async function transferUpload({
    taskId,
    operationId,
    sources,
    timeoutMs = 120_000,
  }) {
    const task = tasks.get(taskId);
    if (!task) throw failure('terminal_missing', `task ${taskId} is not prepared`, {
      retryable: true,
    });
    const startedAt = performance.now();
    let accepted = false;
    let bridgeResultRequested = false;
    try {
      await ensureBridgeSupports(task, 'transfer', 'file transfer');
      const manifest = {
        operationId,
        files: sources.map(source => ({
          name: source.name,
          path: source.path,
          size: source.size,
          expectedHash: source.hash,
        })),
      };
      await withChooserLock(task.endpoint, async () => {
        const chooserPromise = task.page.waitForFileChooser({ timeout: 10_000 });
        const prepared = await evaluateBridge(task, 'prepare-upload', manifest);
        if (!prepared) throw new Error('webview did not open its file picker');
        const chooser = await chooserPromise;
        accepted = true;
        await chooser.accept(sources.map(source => source.localPath));
      });
      bridgeResultRequested = true;
      const result = await waitForBridgeStatus(task, operationId, timeoutMs);
      if (!uploadReceiptMatchesManifest(result, sources.map(source => ({
        path: source.path,
        hash: source.hash,
        size: source.size,
      })))) {
        throw new Error('transfer bridge returned an incomplete upload result');
      }
      return {
        ...result,
        targetId: task.targetId,
        bridgeInstanceId: task.bridgeInstanceId,
        durationMs: Math.round(performance.now() - startedAt),
      };
    } catch (error) {
      const knownStatusFailure = bridgeResultRequested &&
        typeof error?.code === 'string' &&
        error.code !== 'transfer_bridge_unavailable' &&
        error.code !== 'driver_error';
      if (accepted && !knownStatusFailure) {
        throw failure(
          'submission_unknown',
          `upload entered the transfer bridge but its result is unknown: ${error.message}`,
          { retryable: false, operationId },
        );
      }
      throw error;
    }
  }

  async function transferInspect({ taskId, files }) {
    const task = tasks.get(taskId);
    if (!task) throw failure('terminal_missing', `task ${taskId} is not prepared`, {
      retryable: true,
    });
    await ensureBridgeSupports(task, 'transfer', 'file transfer');
    const result = await evaluateBridge(task, 'inspect', files);
    if (!result || !Array.isArray(result.files)) {
      throw failure('transfer_operation_failed', 'transfer bridge returned no inspection result');
    }
    return result;
  }

  async function transferStatus({ taskId, operationId }) {
    const task = tasks.get(taskId);
    if (!task) throw failure('terminal_missing', `task ${taskId} is not prepared`, {
      retryable: true,
    });
    await ensureBridgeSupports(task, 'transfer', 'file transfer');
    const result = await evaluateBridge(task, 'status', operationId);
    if (!result || typeof result.state !== 'string') {
      throw failure('transfer_operation_failed', 'transfer bridge returned no operation state');
    }
    return result;
  }

  async function fileOperation({
    taskId,
    operationId,
    action,
    path: requestedPath,
    content,
    expectedHash,
    newHash,
    offset,
    maxBytes,
    maxEntries,
  }) {
    const task = tasks.get(taskId);
    if (!task) throw failure('terminal_missing', `task ${taskId} is not prepared`, {
      retryable: true,
    });
    await ensureBridgeSupports(task, 'file', 'file operations');
    const mutation = action === 'create' || action === 'update' || action === 'delete';
    const unknownMutation = error => failure(
      'submission_unknown',
      `file mutation may have entered the transfer bridge: ${error?.message ?? String(error)}`,
      {
        operationId,
        details: { ...error?.details, ...(error?.code ? { causeCode: error.code } : {}) },
      },
    );
    let result;
    try {
      result = await evaluateBridge(task, 'file', {
        operationId,
        action,
        path: requestedPath,
        ...(content === undefined ? {} : {
          contentBase64: Buffer.from(content, 'utf8').toString('base64'),
        }),
        ...(expectedHash === undefined ? {} : { expectedHash }),
        ...(newHash === undefined ? {} : { newHash }),
        ...(offset === undefined ? {} : { offset }),
        ...(maxBytes === undefined ? {} : { maxBytes }),
        ...(maxEntries === undefined ? {} : { maxEntries }),
      });
    } catch (error) {
      if (!mutation || error?.[NO_BRIDGE_FRAME]) throw error;
      throw unknownMutation(error);
    }
    if (result?.ok === true) {
      const { data } = result;
      if (!mutation) return data;
      const expectedReceiptHash = action === 'delete' ? expectedHash : newHash;
      const actualReceiptHash = action === 'delete' ? data?.deletedHash : data?.hash;
      if (data?.verified === true && typeof expectedReceiptHash === 'string' &&
          actualReceiptHash === expectedReceiptHash) {
        return data;
      }
      throw unknownMutation(failure('file_operation_failed', 'file bridge returned no verified result', {
        details: { expectedHash: expectedReceiptHash, actualHash: actualReceiptHash ?? null },
      }));
    }

    const error = failure(
      result?.error?.code ?? 'file_operation_failed',
      result?.error?.message ?? 'file bridge returned no result',
      { operationId, details: result?.error?.details },
    );
    // Only an explicit refusal can prove that a dispatched mutation never wrote.
    if (mutation && !(result?.ok === false && isKnownPreMutationFileError(error.code))) {
      throw unknownMutation(error);
    }
    throw error;
  }

  function backgroundStatus(task, operationId, status) {
    const base = {
      operationId,
      targetId: task.targetId,
      bridgeInstanceId: task.bridgeInstanceId,
      cwd: task.root,
      logPath: status?.logPath ?? `.cide-jobs/${operationId}.log`,
      logBytes: Number.isSafeInteger(status?.logBytes) ? status.logBytes : 0,
    };
    if (status?.state === 'running') {
      return {
        ...base,
        status: 'running',
        startedAt: status.startedAt ?? null,
        processId: Number.isSafeInteger(status.processId) ? status.processId : null,
        exitCode: null,
      };
    }
    if (status?.state === 'complete' && status.operationId === operationId) {
      const result = status.result;
      if (!result || !Number.isInteger(result.exitCode) ||
          typeof result.output !== 'string' ||
          !Number.isSafeInteger(result.processId) ||
          result.bridgeInstanceId !== task.bridgeInstanceId) {
        return {
          ...base,
          status: 'unknown',
          exitCode: null,
          error: {
            code: 'job_state_unknown',
            message: 'command bridge returned an incomplete background result',
          },
        };
      }
      if (result.logComplete === false) {
        return {
          ...base,
          ...result,
          status: 'unknown',
          error: {
            code: 'job_state_unknown',
            message: 'background job completed but its full log could not be retained',
          },
        };
      }
      return {
        ...base,
        ...result,
        status: result.cancelled === true
          ? 'cancelled'
          : result.timedOut === true ? 'timed_out'
            : result.exitCode === 0 ? 'succeeded' : 'command_failed',
      };
    }
    if (status?.state === 'error' && status.operationId === operationId) {
      return {
        ...base,
        status: 'unknown',
        exitCode: null,
        error: {
          code: 'job_state_unknown',
          message: status.error?.message ??
            `command bridge failed after starting background operation ${operationId}`,
        },
      };
    }
    return {
      ...base,
      status: 'unknown',
      exitCode: null,
      error: {
        code: 'job_state_unknown',
        message: `command bridge lost background operation ${operationId}`,
      },
    };
  }

  async function startBackgroundCommand({
    taskId,
    root,
    command,
    operationId,
    timeoutMs = 120_000,
  }) {
    const task = tasks.get(taskId);
    if (!task) throw failure('terminal_missing', `task ${taskId} is not prepared`, {
      retryable: true,
    });
    const capabilities = await ensureBridgeSupports(
      task,
      'execAsync',
      'asynchronous command execution',
    );
    if (capabilities.execLog !== true || capabilities.execCancel !== true) {
      throw failure(
        'background_job_unavailable',
        'the open CIDE transfer bridge does not support background logs and cancellation',
      );
    }
    let started;
    try {
      started = await evaluateBridge(task, 'exec-start', {
        operationId,
        command,
        timeoutMs,
      });
    } catch (error) {
      throw failure(
        'submission_unknown',
        `background command may have entered the bridge: ${error.message}`,
        { retryable: false, operationId },
      );
    }
    if (!started || started.ok !== true ||
        started.data?.status !== 'started' ||
        started.data?.operationId !== operationId ||
        !Number.isSafeInteger(started.data?.processId) ||
        started.data?.bridgeInstanceId !== task.bridgeInstanceId) {
      if (started?.error?.code) {
        throw failure(
          started.error.code,
          started.error.message ?? 'command bridge rejected the background command',
          { operationId, details: started.error.details },
        );
      }
      throw failure(
        'submission_unknown',
        'command bridge did not acknowledge the background command start',
        { retryable: false, operationId },
      );
    }
    return {
      status: 'running',
      submitted: true,
      startedAt: started.data.startedAt ?? Date.now(),
      bridgeInstanceId: task.bridgeInstanceId,
      processId: started.data.processId,
      tty: null,
      pid: null,
      cwd: root,
      targetId: task.targetId,
      logPath: started.data.logPath ?? `.cide-jobs/${operationId}.log`,
      logBytes: started.data.logBytes ?? 0,
      exitCode: null,
    };
  }

  async function commandStatus({ taskId, operationId }) {
    const task = tasks.get(taskId);
    if (!task) {
      return {
        operationId,
        status: 'unknown',
        exitCode: null,
        error: {
          code: 'job_state_unknown',
          message: `task ${taskId} is not attached to this worker`,
        },
      };
    }
    try {
      await ensureBridgeSupports(task, 'execAsync', 'asynchronous command execution');
      const status = await evaluateBridge(task, 'exec-status', operationId);
      return backgroundStatus(task, operationId, status);
    } catch (error) {
      return {
        operationId,
        targetId: task.targetId,
        bridgeInstanceId: task.bridgeInstanceId,
        cwd: task.root,
        logPath: `.cide-jobs/${operationId}.log`,
        logBytes: 0,
        status: 'unknown',
        exitCode: null,
        error: {
          code: error.code ?? 'job_state_unknown',
          message: error.message,
        },
      };
    }
  }

  async function commandLogs({ taskId, operationId, offset, maxBytes }) {
    const task = tasks.get(taskId);
    if (!task) throw failure('job_state_unknown', `task ${taskId} is not attached`, {
      retryable: false,
      operationId,
    });
    await ensureBridgeSupports(task, 'execLog', 'background job logs');
    const result = await evaluateBridge(task, 'read-exec-log', {
      operationId,
      offset,
      maxBytes,
    });
    if (!result || result.offset !== offset ||
        !Number.isSafeInteger(result.nextOffset) ||
        !Number.isSafeInteger(result.totalBytes) ||
        typeof result.contentBase64 !== 'string') {
      throw failure('job_state_unknown', 'command bridge returned an invalid log chunk', {
        operationId,
      });
    }
    return result;
  }

  async function cancelBackgroundCommand({ taskId, operationId }) {
    const task = tasks.get(taskId);
    if (!task) throw failure('job_state_unknown', `task ${taskId} is not attached`, {
      retryable: false,
      operationId,
    });
    await ensureBridgeSupports(task, 'execCancel', 'background job cancellation');
    const cancelled = await evaluateBridge(task, 'cancel-exec', { operationId });
    if (cancelled?.status === 'cancelled' && cancelled.result) {
      return backgroundStatus(task, operationId, {
        state: 'complete',
        operationId,
        result: cancelled.result,
      });
    }
    return backgroundStatus(
      task,
      operationId,
      await evaluateBridge(task, 'exec-status', operationId),
    );
  }

  async function executeCommand({
    taskId,
    root,
    command,
    operationId,
    timeoutMs = 120_000,
  }) {
    const task = tasks.get(taskId);
    if (!task) throw failure('terminal_missing', `task ${taskId} is not prepared`, {
      retryable: true,
    });
    const startedAt = performance.now();
    let capabilities;
    try {
      capabilities = await ensureBridgeSupports(
        task,
        'execAsync',
        'asynchronous command execution',
      );
    } catch (error) {
      if (error.code !== 'transfer_bridge_unavailable') throw error;
      await ensureTask({ taskId, root, requiresTerminal: true });
      return run({ taskId, command, timeoutMs, operationId });
    }
    let result;
    try {
      let initialStatus;
      if (capabilities.execRun) {
        const response = await evaluateBridge(task, 'exec-run', {
          operationId,
          command,
          timeoutMs,
          maximumWaitMs: 5_000,
        });
        if (!response || response.ok !== true) {
          if (response?.error?.code) {
            throw failure(
              response.error.code,
              response.error.message ?? 'command bridge rejected the command',
              { operationId, details: response.error.details },
            );
          }
          throw new Error('command bridge did not acknowledge command start');
        }
        initialStatus = response.data;
      } else {
        const started = await evaluateBridge(task, 'exec-start', {
          operationId,
          command,
          timeoutMs,
        });
        if (!started || started.ok !== true ||
            started.data?.status !== 'started' ||
            started.data?.operationId !== operationId) {
          if (started?.error?.code) {
            throw failure(
              started.error.code,
              started.error.message ?? 'command bridge rejected the command',
              { operationId, details: started.error.details },
            );
          }
          throw new Error('command bridge did not acknowledge command start');
        }
      }
      result = await waitForExecStatus(task, operationId, timeoutMs, initialStatus);
      if (!result || !Number.isInteger(result.exitCode) ||
          typeof result.output !== 'string' ||
          !Number.isSafeInteger(result.processId) ||
          result.bridgeInstanceId !== task.bridgeInstanceId) {
        throw new Error('command bridge returned an incomplete result');
      }
    } catch (error) {
      if (error.code) throw error;
      throw failure(
        'submission_unknown',
        `command entered the transfer bridge but its result is unknown: ${error.message}`,
        { retryable: false, operationId },
      );
    }
    return {
      ...result,
      tty: null,
      pid: null,
      cwd: task.root,
      targetId: task.targetId,
      bridgeInstanceId: task.bridgeInstanceId,
      processId: result.processId,
      durationMs: Math.round(performance.now() - startedAt),
    };
  }

  async function transferDownload({
    taskId,
    operationId,
    files,
    onFile,
    timeoutMs = 120_000,
  }) {
    const task = tasks.get(taskId);
    if (!task) throw failure('terminal_missing', `task ${taskId} is not prepared`, {
      retryable: true,
    });
    await ensureBridgeSupports(task, 'transfer', 'file transfer');
    const startedAt = performance.now();
    const deadline = performance.now() + timeoutMs;
    const completed = [];
    const incomplete = (path, description, error) => failure(
      'transfer_incomplete',
      `${description} ${path}: ${error?.message ?? 'unknown bridge failure'}`,
      {
        retryable: true,
        operationId,
        details: {
          path,
          downloadIncomplete: true,
          ...(error?.code ? { causeCode: error.code } : {}),
        },
      },
    );
    for (const [fileIndex, path] of files.entries()) {
      let opened = false;
      try {
        let metadata;
        try {
          metadata = await evaluateBridge(task, 'open-download', {
            operationId,
            fileIndex,
            path,
          });
        } catch (error) {
          throw incomplete(path, 'failed to open download', error);
        }
        opened = true;
        if (!metadata || metadata.path !== posix.normalize(path) ||
            !Number.isSafeInteger(metadata.size) ||
            metadata.size < 0 || typeof metadata.hash !== 'string') {
          throw failure(
            'transfer_incomplete',
            `transfer bridge returned invalid download metadata for ${path}`,
            { retryable: true, operationId, details: { path, downloadIncomplete: true } },
          );
        }
        const digest = createHash('sha256');
        const chunks = [];
        let offset = 0;
        while (offset < metadata.size) {
          if (performance.now() >= deadline) {
            throw failure(
              'transfer_incomplete',
              `download ${path} exceeded ${timeoutMs}ms`,
              { retryable: true, operationId, details: { path, downloadIncomplete: true } },
            );
          }
          let chunk;
          try {
            chunk = await evaluateBridge(task, 'download-chunk', operationId, fileIndex,
              offset, Math.min(BRIDGE_CHUNK_BYTES, metadata.size - offset));
          } catch (error) {
            throw incomplete(path, 'download chunk failed for', error);
          }
          if (!chunk || chunk.offset !== offset ||
              !Number.isSafeInteger(chunk.bytesRead) || chunk.bytesRead < 1 ||
              typeof chunk.contentBase64 !== 'string') {
            throw failure(
              'transfer_incomplete',
              `transfer bridge returned an invalid chunk for ${path}`,
              { retryable: true, operationId, details: { path, downloadIncomplete: true } },
            );
          }
          const content = Buffer.from(chunk.contentBase64, 'base64');
          if (content.length !== chunk.bytesRead || chunk.bytesRead > BRIDGE_CHUNK_BYTES) {
            throw failure(
              'transfer_incomplete',
              `transfer bridge returned a truncated chunk for ${path}`,
              { retryable: true, operationId, details: { path, downloadIncomplete: true } },
            );
          }
          chunks.push(content);
          digest.update(content);
          offset += content.length;
        }
        const content = Buffer.concat(chunks, metadata.size);
        const actualHash = digest.digest('hex');
        if (content.length !== metadata.size || actualHash !== metadata.hash) {
          throw failure(
            'file_verification_failed',
            `download bridge hash ${actualHash} does not match ${metadata.hash}`,
            {
              operationId,
              details: {
                path,
                expectedHash: metadata.hash,
                actualHash,
                expectedSize: metadata.size,
                actualSize: content.length,
              },
            },
          );
        }
        const written = await onFile(metadata, content);
        completed.push({
          path,
          hash: actualHash,
          size: content.length,
          ...(written && typeof written === 'object' ? written : {}),
        });
      } finally {
        if (opened) {
          await evaluateBridge(task, 'close-download', operationId, fileIndex).catch(() => {});
        }
      }
    }
    return {
      status: 'succeeded',
      direction: 'download',
      files: completed,
      totalBytes: completed.reduce((total, file) => total + file.size, 0),
      targetId: task.targetId,
      bridgeInstanceId: task.bridgeInstanceId,
      durationMs: Math.round(performance.now() - startedAt),
    };
  }

  async function status(taskHints = []) {
    const loaded = await config();
    const connected = new Set();
    // One shape for every endpoint verdict, so a profile that fails for a new reason cannot be
    // reported with a field missing or one invented.
    const endpointState = (candidate, state, message, details) => ({
      profileId: candidate.profileId,
      ...(candidate.endpoint ? { endpoint: candidate.endpoint } : {}),
      status: state,
      ...(message ? { message } : {}),
      ...(details !== undefined ? { details } : {}),
    });
    // Probed in parallel and capped per endpoint, so the report costs one probe no matter how
    // many profiles are configured. An endpoint that does not answer is reported, never waited on.
    const endpoints = await Promise.all(loaded.endpoints.map(async candidate => {
      if (!candidate.endpoint) {
        return endpointState(
          candidate,
          candidate.error.code ?? 'browser_disconnected',
          candidate.error.message,
        );
      }
      const probe = await probeEndpoint(candidate.endpoint, STATUS_PROBE_MS);
      if (!probe.ok) {
        // A refused socket is a Chrome that is gone; a probe that ran out of time is a Chrome
        // that accepted the connection and went quiet, and its state cannot be read.
        return probe.stalled
          ? endpointState(candidate, 'state_unknown', `${probe.message}: the page state cannot be `
            + 'read', { endpoint: candidate.endpoint, waitedMs: STATUS_PROBE_MS })
          : endpointState(candidate, 'browser_disconnected', probe.message);
      }
      try {
        const connection = await connectEndpoint(candidate.endpoint, {
          timeoutMs: STATUS_PROBE_MS,
        });
        usedBrowsers.add(connection.browser);
        connected.add(candidate.endpoint);
        return endpointState(candidate, 'connected');
      } catch (error) {
        return endpointState(candidate, error.code ?? 'browser_disconnected', error.message,
          error.details);
      }
    }));
    const taskStates = [];
    // Only endpoints that actually connected are worth attaching to: an endpoint whose probe
    // passed and whose upgrade failed has nothing to offer, and the diagnostic must not spend
    // its budget waiting on the same stalled socket the fault is about.
    const reachable = {
      ...loaded,
      endpoints: loaded.endpoints.filter(candidate =>
        candidate.endpoint && connected.has(candidate.endpoint)),
    };
    for (const hint of taskHints) {
      if (tasks.has(hint.taskId)) continue;
      try {
        const attached = await attachOwnedTask(hint, reachable);
        if (!attached) {
          taskStates.push({
            taskId: hint.taskId,
            root: hint.root,
            endpoint: hint.endpoint,
            targetId: hint.targetId,
            status: 'target_closed',
            recovery: hint.targetId ? 'replaced_closed_target' : 'missing',
          });
        }
      } catch (error) {
        taskStates.push({
          taskId: hint.taskId,
          root: hint.root,
          endpoint: hint.endpoint,
          targetId: hint.targetId,
          status: error.code ?? 'browser_disconnected',
          message: error.message,
        });
      }
    }
    for (const task of tasks.values()) {
      let state;
      try {
        if (!task.connection.browser.connected) {
          state = 'browser_disconnected';
        } else if (task.page.isClosed()) {
          state = 'target_closed';
        } else if (!task.terminalId) {
          state = 'ready';
        } else {
          const terminal = await evaluateTask(task, 'state');
          state = terminal ? 'ready' : 'terminal_missing';
        }
      } catch {
        let workbenchVisible = false;
        for (const frame of task.page.frames()) {
          if (await frameHasWorkbench(frame)) {
            workbenchVisible = true;
            break;
          }
        }
        state = workbenchVisible ? 'terminal_missing' : 'login_required';
      }
      taskStates.push({
        taskId: task.taskId,
        root: task.root,
        endpoint: task.endpoint,
        targetId: task.targetId,
        terminalId: task.terminalId,
        bridgeInstanceId: task.bridgeInstanceId,
        tty: task.identity?.tty,
        pid: task.identity?.pid,
        cwd: task.identity?.cwd,
        background: task.background,
        status: state,
      });
    }
    return { endpoints, tasks: taskStates };
  }

  async function closeTask(taskId) {
    const task = tasks.get(taskId);
    if (!task) return { taskId, status: 'not_found' };
    const { cdp } = task.connection;
    const { targetInfo } = await cdp.send('Target.getTargetInfo', { targetId: task.targetId });
    verifyOwnedTarget(targetInfo.url, task);
    const result = await cdp.send('Target.closeTarget', { targetId: task.targetId });
    if (!result.success) throw failure('target_close_failed', `Chrome refused to close ${task.targetId}`);
    tasks.delete(taskId);
    return { taskId, targetId: task.targetId, status: 'closed' };
  }

  async function closeOwnedTask(taskHint) {
    const current = tasks.get(taskHint.taskId);
    if (current?.connection?.browser?.connected && !current.page?.isClosed()) {
      return closeTask(taskHint.taskId);
    }
    if (!taskHint.targetId || !taskHint.ownershipToken) {
      return {
        taskId: taskHint.taskId,
        targetId: taskHint.targetId ?? null,
        status: 'already_closed',
      };
    }
    const loaded = await config();
    const attached = await attachOwnedTask(taskHint, loaded);
    if (!attached) {
      return {
        taskId: taskHint.taskId,
        targetId: taskHint.targetId,
        status: 'already_closed',
      };
    }
    return closeTask(taskHint.taskId);
  }

  async function close() {
    for (const task of tasks.values()) {
      if (task.connection?.browser) usedBrowsers.add(task.connection.browser);
    }
    await Promise.allSettled([...usedBrowsers].map(browser => browser.disconnect()));
    usedBrowsers.clear();
    tasks.clear();
  }

  return {
    login,
    ensureTask,
    run,
    transferUpload,
    transferInspect,
    transferStatus,
    transferDownload,
    fileOperation,
    executeCommand,
    startBackgroundCommand,
    commandStatus,
    commandLogs,
    cancelBackgroundCommand,
    status,
    closeTask,
    closeOwnedTask,
    close,
  };
}
