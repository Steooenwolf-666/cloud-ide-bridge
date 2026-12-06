'use strict';

const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const fileSystem = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const vscode = require('vscode');

const COMMAND = 'cide.openTransferBridge';
const MAX_FILES = 20;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_CHUNK_BYTES = 1024 * 1024;
const MAX_COMMAND_OUTPUT = 65_536;
const MAX_COMMAND_LOG_CHUNK = 1024 * 1024;
const MIN_COMMAND_TIMEOUT_MS = 100;
const MAX_COMMAND_TIMEOUT_MS = 3_600_000;
const PANELS = new Set();
let statusItem;

class BridgeFailure extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

function hash(content) {
  return crypto.createHash('sha256').update(content).digest('hex');
}

function hashFile(pathname) {
  return new Promise((resolve, reject) => {
    const digest = crypto.createHash('sha256');
    const stream = fileSystem.createReadStream(pathname);
    stream.on('data', chunk => digest.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(digest.digest('hex')));
  });
}

function inside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function checkedRelative(value) {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0')) {
    throw new BridgeFailure('invalid_path', 'transfer path must be a non-empty string');
  }
  const normalized = path.posix.normalize(value);
  if (normalized === '..' || normalized.startsWith('../') || path.posix.isAbsolute(normalized)) {
    throw new BridgeFailure('invalid_path', `transfer path escapes the workspace: ${value}`);
  }
  return normalized;
}

function workspaceRoot() {
  const folders = vscode.workspace.workspaceFolders ?? [];
  if (folders.length !== 1 || folders[0].uri.scheme !== 'file') {
    throw new BridgeFailure(
      'workspace_mismatch',
      'the transfer bridge requires one file-system workspace folder',
    );
  }
  return folders[0].uri.fsPath;
}

async function existingFile(root, relative) {
  const normalized = checkedRelative(relative);
  const candidate = path.join(root, normalized);
  let canonical;
  try {
    canonical = await fs.realpath(candidate);
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new BridgeFailure('path_not_found', `cloud file does not exist: ${relative}`);
    }
    throw error;
  }
  if (!inside(root, canonical)) {
    throw new BridgeFailure('path_outside_root', `path resolves outside the workspace: ${relative}`);
  }
  const info = await fs.stat(canonical);
  if (!info.isFile()) {
    throw new BridgeFailure('not_a_file', `cloud path is not a file: ${relative}`);
  }
  return { normalized, candidate, canonical, uri: vscode.Uri.file(canonical), info };
}

async function missingFile(root, relative) {
  const normalized = checkedRelative(relative);
  const candidate = path.join(root, normalized);
  let parent;
  try {
    parent = await fs.realpath(path.dirname(candidate));
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new BridgeFailure(
        'path_not_found',
        `parent directory does not exist: ${path.dirname(relative)}`,
      );
    }
    throw error;
  }
  if (!inside(root, parent)) {
    throw new BridgeFailure('path_outside_root', `path parent is outside the workspace: ${relative}`);
  }
  const canonical = path.join(parent, path.basename(candidate));
  try {
    await fs.lstat(canonical);
    throw new BridgeFailure('file_exists', `cloud destination already exists: ${relative}`);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return { normalized, canonical, uri: vscode.Uri.file(canonical) };
}

async function fileAbsent(uri) {
  try {
    await vscode.workspace.fs.stat(uri);
    return false;
  } catch (error) {
    if (error instanceof vscode.FileSystemError && error.code === 'FileNotFound') return true;
    if (error.code === 'FileNotFound' || error.code === 'ENOENT') return true;
    throw error;
  }
}

function cleanOptional(value) {
  if (value === undefined) return undefined;
  if (typeof value === 'string') return value.slice(0, 4_000);
  if (value && typeof value === 'object') return value;
  return String(value).slice(0, 4_000);
}

function errorPayload(error) {
  return {
    code: error?.code ?? 'transfer_operation_failed',
    message: String(error?.message ?? error).slice(0, 4_000),
    ...(cleanOptional(error?.details) === undefined
      ? {}
      : { details: cleanOptional(error.details) }),
  };
}

function html(nonce) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy"
    content="default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}';">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>CIDE Transfer Bridge</title>
  <style nonce="${nonce}">
    body { color: var(--vscode-foreground); background: var(--vscode-editor-background);
      font-family: var(--vscode-font-family); padding: 16px; }
    code { color: var(--vscode-textLink-foreground); }
    #files { display: none; }
  </style>
</head>
<body data-ready="true">
  <h1>CIDE Transfer Bridge</h1>
  <p id="status">Ready. CIDE will use this panel for verified transfers.</p>
  <input id="files" type="file" multiple>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const pending = new Map();
    const operations = new Map();
    let requestSequence = 0;

    function encodeBase64(bytes) {
      let binary = '';
      const block = 0x8000;
      for (let offset = 0; offset < bytes.length; offset += block) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + block));
      }
      return btoa(binary);
    }

    function decodeBase64(value) {
      const binary = atob(value);
      const bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index += 1) {
        bytes[index] = binary.charCodeAt(index);
      }
      return bytes;
    }

    function request(type, payload = {}) {
      const requestId = String(++requestSequence);
      return new Promise((resolve, reject) => {
        pending.set(requestId, { resolve, reject });
        vscode.postMessage({ type, requestId, ...payload });
      });
    }

    async function hashHex(buffer) {
      const digest = await crypto.subtle.digest('SHA-256', buffer);
      return [...new Uint8Array(digest)].map(value =>
        value.toString(16).padStart(2, '0')).join('');
    }

    function setStatus(operationId, value) {
      operations.set(operationId, { ...operations.get(operationId), ...value });
    }

    async function uploadSelected(operationId, manifest, files) {
      try {
        const byName = new Map(files.map(file => [file.name, file]));
        if (byName.size !== files.length || files.length !== manifest.files.length) {
          throw Object.assign(new Error('selected files do not match the upload manifest'), {
            code: 'transfer_incomplete',
          });
        }
        for (const [fileIndex, expected] of manifest.files.entries()) {
          const file = byName.get(expected.name);
          if (!file) {
            throw Object.assign(new Error('selected upload file is missing: ' + expected.name), {
              code: 'transfer_incomplete',
            });
          }
          const content = await file.arrayBuffer();
          const actualHash = await hashHex(content);
          if (content.byteLength !== expected.size || actualHash !== expected.expectedHash) {
            throw Object.assign(new Error('local source changed during transfer: ' + expected.name), {
              code: 'source_changed',
              details: {
                path: expected.name,
                expectedHash: expected.expectedHash,
                actualHash,
                expectedSize: expected.size,
                actualSize: content.byteLength,
              },
            });
          }
          await request('upload.begin', {
            operationId,
            fileIndex,
            path: expected.path,
            name: expected.name,
            size: expected.size,
            expectedHash: expected.expectedHash,
          });
          for (let offset = 0; offset < content.byteLength; offset += ${MAX_CHUNK_BYTES}) {
            const bytes = new Uint8Array(
              content,
              offset,
              Math.min(${MAX_CHUNK_BYTES}, content.byteLength - offset),
            );
            await request('upload.chunk', {
              operationId,
              fileIndex,
              offset,
              contentBase64: encodeBase64(bytes),
            });
          }
          await request('upload.end', { operationId, fileIndex });
        }
        const result = await request('upload.commit', { operationId });
        setStatus(operationId, { state: 'complete', result });
        document.getElementById('status').textContent =
          'Upload verified: ' + result.files.length + ' file(s)';
      } catch (error) {
        let cleanupError;
        try {
          await request('upload.abort', { operationId });
        } catch (abortError) {
          cleanupError = abortError;
        }
        const reportedError = cleanupError ?? error;
        setStatus(operationId, {
          state: 'error',
          error: {
            code: reportedError.code || 'transfer_operation_failed',
            message: String(reportedError.message || reportedError),
            ...(reportedError.details === undefined
              ? {}
              : { details: reportedError.details }),
            ...(cleanupError === undefined
              ? {}
              : {
                cleanupFailedFor: {
                  code: error.code || 'transfer_operation_failed',
                  message: String(error.message || error),
                },
              }),
          },
        });
        document.getElementById('status').textContent =
          'Upload failed: ' + reportedError.message;
      }
    }

    const bridge = {
      marker: 'cide-transfer-bridge-v1',
      prepareUpload(manifest) {
        const operationId = manifest.operationId;
        const input = document.getElementById('files');
        input.value = '';
        setStatus(operationId, { state: 'choosing', direction: 'upload' });
        input.onchange = () => {
          const selected = [...input.files];
          uploadSelected(operationId, manifest, selected);
        };
        input.click();
        return true;
      },
      getStatus(operationId) {
        return operations.get(operationId) || { state: 'missing' };
      },
      async inspect(paths) {
        return request('inspect', { paths });
      },
      workspace() {
        return request('workspace');
      },
      async file(payload) {
        try {
          return { ok: true, data: await request('file.operation', payload) };
        } catch (error) {
          return {
            ok: false,
            error: {
              code: error.code || 'file_operation_failed',
              message: String(error.message || error),
              ...(error.details === undefined ? {} : { details: error.details }),
            },
          };
        }
      },
      async exec(payload) {
        try {
          return { ok: true, data: await request('exec', payload) };
        } catch (error) {
          return {
            ok: false,
            error: {
              code: error.code || 'command_failed',
              message: String(error.message || error),
              ...(error.details === undefined ? {} : { details: error.details }),
            },
          };
        }
      },
      async runExec(payload) {
        try {
          return { ok: true, data: await request('exec.run', payload) };
        } catch (error) {
          return {
            ok: false,
            error: {
              code: error.code || 'command_failed',
              message: String(error.message || error),
              ...(error.details === undefined ? {} : { details: error.details }),
            },
          };
        }
      },
      async startExec(payload) {
        try {
          const data = await request('exec.start', payload);
          return { ok: true, data };
        } catch (error) {
          return {
            ok: false,
            error: {
              code: error.code || 'command_failed',
              message: String(error.message || error),
              ...(error.details === undefined ? {} : { details: error.details }),
            },
          };
        }
      },
      async getExecStatus(operationId) {
        return request('exec.status', { operationId });
      },
      async waitExecStatus(operationId, maximumWaitMs) {
        return request('exec.wait', { operationId, maximumWaitMs });
      },
      async discardExec(operationId) {
        return request('exec.discard', { operationId });
      },
      readExecLog(payload) {
        return request('exec.log', payload);
      },
      cancelExec(payload) {
        return request('exec.cancel', payload);
      },
      async openDownload(file) {
        return request('download.open', file);
      },
      async readDownloadChunk(operationId, fileIndex, offset, maxBytes) {
        const response = await request('download.chunk', {
          operationId, fileIndex, offset, maxBytes,
        });
        return {
          ...response,
          bytes: decodeBase64(response.contentBase64),
        };
      },
      closeDownload(operationId, fileIndex) {
        return request('download.close', { operationId, fileIndex });
      },
    };

    Object.defineProperty(window, '__CIDE_TRANSFER_BRIDGE__', {
      value: bridge,
      configurable: true,
    });
    document.documentElement.dataset.cideTransferBridge = bridge.marker;

    window.addEventListener('message', event => {
      const message = event.data;
      if (!message || message.type !== 'ack' || !message.requestId) return;
      const handler = pending.get(message.requestId);
      if (!handler) return;
      pending.delete(message.requestId);
      if (message.ok) handler.resolve(message.data);
      else handler.reject(Object.assign(
        new Error(message.error?.message || 'transfer bridge request failed'),
        { code: message.error?.code, details: message.error?.details },
      ));
    });
  </script>
</body>
</html>`;
}

function createBridge(panel) {
  const uploads = new Map();
  const downloads = new Map();
  const executions = new Map();
  let canonicalRoot;
  const bridgeRoot = () => {
    canonicalRoot ??= fs.realpath(workspaceRoot());
    return canonicalRoot;
  };
  const instanceIdentity = async root => crypto.createHash('sha256')
    .update(`cide-transfer-bridge-v1\0${root}`)
    .digest('hex');
  const executionRecordPath = (root, operationId) =>
    path.join(root, '.cide-jobs', `${operationId}.json`);
  async function writeExecutionRecord(root, status) {
    const recordPath = executionRecordPath(root, status.operationId);
    const temporary = `${recordPath}.${crypto.randomUUID()}.tmp`;
    await fs.mkdir(path.dirname(recordPath), { recursive: true });
    await fs.writeFile(temporary, `${JSON.stringify({ version: 1, status })}\n`, {
      mode: 0o600,
    });
    await fs.rename(temporary, recordPath);
  }
  async function readExecutionRecord(root, operationId) {
    let raw;
    try {
      raw = await fs.readFile(executionRecordPath(root, operationId), 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
    try {
      const record = JSON.parse(raw);
      if (record?.version !== 1 || record.status?.operationId !== operationId ||
          typeof record.status?.state !== 'string') {
        return null;
      }
      return record.status;
    } catch {
      return null;
    }
  }
  const MAX_READ_BYTES = 32 * 1024;
  const MAX_LIST_ENTRIES = 150;

  async function cleanupUpload(operationId) {
    const operation = uploads.get(operationId);
    if (!operation) return;
    const settled = await Promise.allSettled(operation.files
      .filter(file => file.stageUri)
      .map(file => vscode.workspace.fs.delete(
        file.stageUri,
        { recursive: false, useTrash: false },
      ).catch(error => {
        if (error?.code !== 'FileNotFound') throw error;
      })));
    const failures = settled
      .filter(result => result.status === 'rejected')
      .map(result => String(result.reason?.message ?? result.reason));
    if (failures.length > 0) {
      throw new BridgeFailure(
        'transfer_incomplete',
        'upload staging cleanup failed',
        { failures },
      );
    }
    uploads.delete(operationId);
  }

  async function inspect(paths, root) {
    if (!Array.isArray(paths) || paths.length === 0 || paths.length > MAX_FILES) {
      throw new BridgeFailure('invalid_limit', 'inspect requires between 1 and 20 paths');
    }
    const files = [];
    for (const requested of paths) {
      let file;
      try {
        file = await existingFile(root, requested);
      } catch (error) {
        if (error.code === 'path_not_found') {
          files.push({ path: requested, exists: false });
          continue;
        }
        throw error;
      }
      const size = file.info.size;
      if (size > MAX_FILE_BYTES) {
        throw new BridgeFailure(
          'content_too_large',
          `${requested} exceeds the ${MAX_FILE_BYTES}-byte transfer limit`,
        );
      }
      const content = await vscode.workspace.fs.readFile(file.uri);
      files.push({
        path: requested,
        canonicalPath: file.canonical,
        exists: true,
        type: 'file',
        size: content.byteLength,
        hash: hash(content),
      });
    }
    return { files };
  }

  async function list(message, root) {
    const requested = checkedRelative(message.path ?? '.');
    const candidate = path.join(root, requested);
    let canonical;
    try {
      canonical = await fs.realpath(candidate);
    } catch (error) {
      if (error.code === 'ENOENT') {
        throw new BridgeFailure('path_not_found', `cloud directory does not exist: ${requested}`);
      }
      throw error;
    }
    if (!inside(root, canonical)) {
      throw new BridgeFailure('path_outside_root', `path resolves outside the workspace: ${requested}`);
    }
    if (!(await fs.stat(canonical)).isDirectory()) {
      throw new BridgeFailure('not_a_directory', `cloud path is not a directory: ${requested}`);
    }
    const maximum = Number.isInteger(message.maxEntries)
      ? Math.min(Math.max(message.maxEntries, 1), MAX_LIST_ENTRIES)
      : 100;
    const offset = Number.isInteger(message.offset) && message.offset > 0 ? message.offset : 0;
    const entries = (await fs.readdir(canonical, { withFileTypes: true }))
      .sort((left, right) => left.name.localeCompare(right.name));
    const page = entries.slice(offset, offset + maximum);
    const result = [];
    for (const entry of page) {
      const itemPath = requested === '.' ? `./${entry.name}` : path.posix.join(requested, entry.name);
      const itemCandidate = path.join(canonical, entry.name);
      const info = await fs.lstat(itemCandidate);
      const type = info.isSymbolicLink()
        ? 'symlink'
        : info.isDirectory()
          ? 'directory'
          : info.isFile()
            ? 'file'
            : 'other';
      const item = {
        name: entry.name,
        path: itemPath,
        type,
        size: info.size,
      };
      if (type === 'symlink') {
        try {
          const target = await fs.realpath(itemCandidate);
          const targetWithinRoot = inside(root, target);
          item.targetWithinRoot = targetWithinRoot;
          item.canonicalTarget = targetWithinRoot ? target : null;
        } catch {
          item.targetWithinRoot = false;
          item.canonicalTarget = null;
        }
      }
      result.push(item);
    }
    return {
      path: requested,
      canonicalPath: canonical,
      symlink: await fs.lstat(candidate).then(info => info.isSymbolicLink()).catch(() => false),
      entries: result,
      offset,
      nextOffset: offset + page.length,
      truncated: offset + page.length < entries.length,
    };
  }

  async function read(message, root) {
    const file = await existingFile(root, message.path);
    const offset = Number.isInteger(message.offset) && message.offset > 0 ? message.offset : 0;
    const maximum = Number.isInteger(message.maxBytes)
      ? Math.min(Math.max(message.maxBytes, 1), MAX_READ_BYTES)
      : MAX_READ_BYTES;
    const descriptor = await fs.open(file.canonical, 'r');
    let content;
    try {
      const buffer = Buffer.alloc(maximum);
      const { bytesRead } = await descriptor.read(buffer, 0, maximum, offset);
      content = buffer.subarray(0, bytesRead);
    } finally {
      await descriptor.close();
    }
    return {
      path: file.normalized,
      canonicalPath: file.canonical,
      symlink: await fs.lstat(file.candidate).then(info => info.isSymbolicLink()).catch(() => false),
      exists: true,
      size: file.info.size,
      offset,
      bytesRead: content.length,
      nextOffset: offset + content.length,
      eof: offset + content.length >= file.info.size,
      hash: await hashFile(file.canonical),
      contentBase64: content.toString('base64'),
    };
  }

  async function stat(message, root) {
    let file;
    try {
      file = await existingFile(root, message.path);
    } catch (error) {
      if (error.code !== 'path_not_found') throw error;
      const missing = await missingFile(root, message.path);
      return {
        path: missing.normalized,
        canonicalPath: missing.canonical,
        exists: false,
      };
    }
    const kind = file.info.isFile()
      ? 'file'
      : file.info.isDirectory()
        ? 'directory'
        : 'other';
    return {
      path: file.normalized,
      canonicalPath: file.canonical,
      symlink: await fs.lstat(file.candidate).then(info => info.isSymbolicLink()).catch(() => false),
      exists: true,
      type: kind,
      size: file.info.size,
      hash: kind === 'file' ? await hashFile(file.canonical) : null,
    };
  }

  async function atomicWrite(target, content, exclusive) {
    const temporary = path.join(
      path.dirname(target),
      `.cide-${crypto.randomBytes(8).toString('hex')}.tmp`,
    );
    let descriptor;
    try {
      descriptor = await fs.open(temporary, 'wx', 0o600);
      await descriptor.writeFile(content);
      await descriptor.sync();
      await descriptor.close();
      descriptor = null;
      if (exclusive) {
        await fs.link(temporary, target);
      } else {
        const mode = (await fs.stat(target)).mode & 0o777;
        await fs.chmod(temporary, mode);
        await fs.rename(temporary, target);
      }
    } finally {
      if (descriptor) await descriptor.close().catch(() => {});
      await fs.unlink(temporary).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
    }
  }

  async function create(message, root) {
    const content = Buffer.from(message.contentBase64, 'base64');
    if (content.length > MAX_READ_BYTES ||
        typeof message.newHash !== 'string' ||
        hash(content) !== message.newHash) {
      throw new BridgeFailure('invalid_content', 'create content or hash is invalid');
    }
    const file = await missingFile(root, message.path);
    await atomicWrite(file.canonical, content, true);
    const actualHash = await hashFile(file.canonical);
    if (actualHash !== message.newHash) {
      throw new BridgeFailure('file_verification_failed', 'created file failed read-back', {
        expectedHash: message.newHash,
        actualHash,
      });
    }
    return {
      path: file.normalized,
      canonicalPath: file.canonical,
      symlink: false,
      hash: actualHash,
      size: content.length,
      verified: true,
    };
  }

  async function update(message, root) {
    const content = Buffer.from(message.contentBase64, 'base64');
    if (content.length > MAX_READ_BYTES ||
        typeof message.expectedHash !== 'string' ||
        !/^[0-9a-f]{64}$/.test(message.expectedHash) ||
        typeof message.newHash !== 'string' ||
        !/^[0-9a-f]{64}$/.test(message.newHash)) {
      throw new BridgeFailure('invalid_content', 'update content or expected hash is invalid');
    }
    const file = await existingFile(root, message.path);
    const previousHash = await hashFile(file.canonical);
    if (previousHash !== message.expectedHash) {
      throw new BridgeFailure('stale_file', 'file content changed before the operation', {
        expectedHash: message.expectedHash,
        actualHash: previousHash,
      });
    }
    await atomicWrite(file.canonical, content, false);
    const actualHash = await hashFile(file.canonical);
    if (actualHash !== message.newHash) {
      throw new BridgeFailure('file_verification_failed', 'updated file failed read-back', {
        expectedHash: message.newHash,
        actualHash,
      });
    }
    return {
      path: file.normalized,
      canonicalPath: file.canonical,
      symlink: await fs.lstat(file.candidate).then(info => info.isSymbolicLink()).catch(() => false),
      previousHash,
      hash: actualHash,
      size: content.length,
      verified: true,
    };
  }

  async function remove(message, root) {
    const file = await existingFile(root, message.path);
    const actualHash = await hashFile(file.canonical);
    if (actualHash !== message.expectedHash) {
      throw new BridgeFailure('stale_file', 'file content changed before the operation', {
        expectedHash: message.expectedHash,
        actualHash,
      });
    }
    await fs.unlink(file.candidate);
    return {
      path: file.normalized,
      canonicalPath: file.canonical,
      symlink: await Promise.resolve(false),
      deletedHash: actualHash,
      verified: true,
    };
  }

  function commandOperationId(message) {
    if (typeof message.operationId !== 'string' ||
        !/^[a-zA-Z0-9-]+$/.test(message.operationId)) {
      throw new BridgeFailure('invalid_action', 'command operation ID is invalid');
    }
    return message.operationId;
  }

  async function removeExecutionLog(root, logPath) {
    await fs.rm(logPath, { force: true });
    await fs.rmdir(path.join(root, '.cide-jobs')).catch(() => {});
  }

  function signalExecution(operation, signal) {
    if (!operation.child?.pid) return false;
    try {
      process.kill(-operation.child.pid, signal);
    } catch {
      try {
        operation.child.kill(signal);
      } catch {
        return false;
      }
    }
    return true;
  }

  async function startExecution(message, root, bridgeInstanceId) {
    if (typeof message.command !== 'string' || message.command.length === 0) {
      throw new BridgeFailure('invalid_command', 'command must be a non-empty string');
    }
    const timeoutMs = Number(message.timeoutMs);
    if (!Number.isFinite(timeoutMs) ||
        timeoutMs < MIN_COMMAND_TIMEOUT_MS || timeoutMs > MAX_COMMAND_TIMEOUT_MS) {
      throw new BridgeFailure('invalid_timeout', 'command timeout is outside the allowed range');
    }
    const operationId = commandOperationId(message);
    const existing = executions.get(message.operationId);
    if (existing) {
      return {
        status: 'started',
        operationId: message.operationId,
        alreadyStarted: true,
        bridgeInstanceId: existing.bridgeInstanceId,
        processId: existing.processId,
      };
    }
    const durable = await readExecutionRecord(await bridgeRoot(), operationId);
    if (durable) {
      return {
        status: 'started',
        operationId,
        alreadyStarted: true,
        bridgeInstanceId: durable.bridgeInstanceId,
        processId: durable.processId,
      };
    }
    const jobsRoot = path.join(root, '.cide-jobs');
    await fs.mkdir(jobsRoot, { recursive: true });
    const logPath = path.join(jobsRoot, `${operationId}.log`);
    const logStream = fileSystem.createWriteStream(logPath, {
      flags: 'wx',
      mode: 0o600,
    });
    await new Promise((resolve, reject) => {
      logStream.once('open', resolve);
      logStream.once('error', reject);
    }).catch(async error => {
      await fs.rm(logPath, { force: true });
      throw error;
    });
    let resolveDone;
    const done = new Promise(resolve => { resolveDone = resolve; });
    const operation = {
      state: 'running',
      operationId,
      startedAt: Date.now(),
      bridgeInstanceId,
      processId: null,
      child: null,
      logPath: path.posix.join('.cide-jobs', `${operationId}.log`),
      logStream,
      logBytes: 0,
      logError: null,
      timedOut: false,
      cancelled: false,
      done,
      resolveDone,
    };
    executions.set(operationId, operation);
    await writeExecutionRecord(await bridgeRoot(), {
      state: 'starting',
      operationId,
      startedAt: operation.startedAt,
      bridgeInstanceId,
      processId: null,
      logPath: operation.logPath,
      logBytes: 0,
    });
    let childClosed = false;
    let logEnded = false;
    const finishIfReady = () => {
      if (!childClosed || operation.resolveDone === null) return;
      if (operation.result) operation.state = 'complete';
      if (operation.result && operation.recordedCompletion !== true) {
        operation.recordedCompletion = true;
        operation.recordPromise = writeExecutionRecord(root, {
          state: 'complete',
          operationId,
          result: operation.result,
          logPath: operation.logPath,
          logBytes: operation.logBytes,
        }).catch(() => {});
      }
      operation.resolveDone();
      operation.resolveDone = null;
    };
    logStream.once('error', error => {
      operation.logError = String(error?.message ?? error);
      finishIfReady();
    });
    const endLog = () => {
      if (logEnded) return;
      logEnded = true;
      logStream.once('finish', () => {
        if (operation.result) operation.result.logComplete = !operation.logError;
        finishIfReady();
      });
      logStream.end();
      if (operation.logError) finishIfReady();
    };
    try {
      const child = spawn('bash', ['-lc', message.command], {
        cwd: root,
        env: process.env,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      operation.child = child;
      operation.processId = child.pid;
      await writeExecutionRecord(await bridgeRoot(), {
        state: 'running',
        operationId,
        startedAt: operation.startedAt,
        bridgeInstanceId,
        processId: child.pid,
        logPath: operation.logPath,
        logBytes: 0,
      }).catch(error => {
        operation.logError = String(error?.message ?? error);
      });
      const stdout = [];
      const stderr = [];
      let captured = 0;
      let outputTruncated = false;
      let timedOut = false;
      let settled = false;
      let timer;
      const capture = (target, state) => chunk => {
        const content = Buffer.from(chunk);
        operation.logBytes += content.length;
        logStream.write(content);
        captured += content.length;
        if (captured > MAX_COMMAND_OUTPUT) outputTruncated = true;
        target.push(content);
        state.bytes += content.length;
        while (state.bytes > MAX_COMMAND_OUTPUT) {
          const excess = state.bytes - MAX_COMMAND_OUTPUT;
          const first = target[0];
          if (first.length <= excess) {
            target.shift();
            state.bytes -= first.length;
          } else {
            target[0] = first.subarray(excess);
            state.bytes -= excess;
          }
        }
      };
      const stdoutState = { bytes: 0 };
      const stderrState = { bytes: 0 };
      child.stdout.on('data', capture(stdout, stdoutState));
      child.stderr.on('data', capture(stderr, stderrState));
      child.once('error', error => {
        if (settled) return;
        settled = true;
        childClosed = true;
        clearTimeout(timer);
        operation.child = null;
        operation.state = 'error';
        operation.error = errorPayload(
          new BridgeFailure('command_failed', String(error.message ?? error)),
        );
        void bridgeRoot().then(root => writeExecutionRecord(root, {
          state: 'error',
          operationId,
          error: operation.error,
          logPath: operation.logPath,
          logBytes: operation.logBytes,
        })).catch(() => {});
        endLog();
        finishIfReady();
      });
      timer = setTimeout(() => {
        timedOut = true;
        operation.timedOut = true;
        signalExecution(operation, 'SIGTERM');
        setTimeout(() => {
          signalExecution(operation, 'SIGKILL');
        }, 500).unref();
      }, timeoutMs);
      child.once('close', (exitCode, signal) => {
        clearTimeout(timer);
        if (settled) return;
        settled = true;
        childClosed = true;
        const output = Buffer.concat([
          Buffer.concat(stdout),
          Buffer.concat(stderr),
        ]);
        const truncated = outputTruncated || output.length > MAX_COMMAND_OUTPUT;
        operation.child = null;
        operation.state = 'finalizing';
        operation.result = {
          exitCode: operation.cancelled ? 130 :
            timedOut ? 124 : Number.isInteger(exitCode) ? exitCode : 124,
          output: (truncated ? output.subarray(-MAX_COMMAND_OUTPUT) : output).toString('utf8'),
          outputTruncated: truncated,
          timedOut,
          cancelled: operation.cancelled,
          signal: signal ?? null,
          bridgeInstanceId,
          processId: operation.processId,
          logPath: operation.logPath,
          logBytes: operation.logBytes,
          logComplete: false,
        };
        endLog();
      });
      return {
        status: 'started',
        operationId,
        startedAt: operation.startedAt,
        bridgeInstanceId,
        processId: child.pid,
        logPath: operation.logPath,
        logBytes: 0,
      };
    } catch (error) {
      executions.delete(operationId);
      logStream.destroy();
      await fs.rm(executionRecordPath(root, operationId), { force: true });
      await removeExecutionLog(root, logPath);
      throw error;
    }
  }

  async function cancelExecution(message) {
    const operationId = commandOperationId(message);
    const operation = executions.get(operationId);
    if (!operation) {
      const durable = await readExecutionRecord(await bridgeRoot(), operationId);
      if (!durable) return { state: 'missing' };
      if (durable.state === 'complete') {
        return {
          status: durable.result?.cancelled ? 'cancelled' : 'complete',
          operationId,
          result: durable.result,
        };
      }
      if (durable.state === 'error') {
        return { status: 'error', operationId, error: durable.error };
      }
      return {
        state: 'unknown',
        status: 'unknown',
        operationId,
      };
    }
    if (operation.state === 'complete') {
      return {
        status: operation.result?.cancelled ? 'cancelled' : 'complete',
        operationId,
        result: operation.result,
      };
    }
    if (operation.state === 'error') {
      return { status: 'error', operationId, error: operation.error };
    }
    if (operation.state === 'running' && operation.child) {
      if (signalExecution(operation, 'SIGTERM')) {
        operation.cancelled = true;
        setTimeout(() => signalExecution(operation, 'SIGKILL'), 500).unref();
      }
    }
    let timeout;
    await Promise.race([
      operation.done,
      new Promise(resolve => {
        timeout = setTimeout(resolve, 2_000);
        timeout.unref();
      }),
    ]);
    clearTimeout(timeout);
    await operation.recordPromise;
    return {
      status: operation.state === 'complete' && operation.result?.cancelled
        ? 'cancelled'
        : operation.state,
      operationId,
      ...(operation.result === undefined ? {} : { result: operation.result }),
    };
  }

  async function readExecutionLog(message) {
    const operationId = commandOperationId(message);
    const operation = executions.get(operationId);
    const logPath = operation?.logPath ?? path.posix.join('.cide-jobs', `${operationId}.log`);
    if (!operation && !await fs.stat(path.join(await bridgeRoot(), logPath))
      .then(() => true, () => false)) {
      throw new BridgeFailure('job_not_found', `background job ${operationId} is not known`);
    }
    const offset = Number(message.offset);
    const maxBytes = Number(message.maxBytes);
    if (!Number.isSafeInteger(offset) || offset < 0 ||
        !Number.isSafeInteger(maxBytes) || maxBytes < 1 ||
        maxBytes > MAX_COMMAND_LOG_CHUNK) {
      throw new BridgeFailure('invalid_limit', 'background log bounds are invalid');
    }
    const file = await fs.open(path.join(await bridgeRoot(), logPath), 'r');
    try {
      const info = await file.stat();
      const length = Math.max(0, Math.min(maxBytes, info.size - offset));
      const content = Buffer.alloc(length);
      if (length > 0) await file.read(content, 0, length, offset);
      return {
        offset,
        nextOffset: offset + length,
        totalBytes: info.size,
        contentBase64: content.toString('base64'),
        complete: offset + length === info.size,
      };
    } finally {
      await file.close();
    }
  }

  async function executionStatus(message, root = null) {
    const operationId = commandOperationId(message);
    const operation = executions.get(message.operationId);
    if (!operation) {
      const durable = await readExecutionRecord(root ?? await bridgeRoot(), operationId);
      return durable ?? { state: 'missing' };
    }
    if (operation.state === 'running') {
      return {
        state: 'running',
        operationId: operation.operationId,
        startedAt: operation.startedAt,
        bridgeInstanceId: operation.bridgeInstanceId,
        processId: operation.processId,
        logPath: operation.logPath,
        logBytes: operation.logBytes,
      };
    }
    if (operation.state === 'finalizing') {
      return {
        state: 'running',
        operationId: operation.operationId,
        startedAt: operation.startedAt,
        bridgeInstanceId: operation.bridgeInstanceId,
        processId: operation.processId,
        logPath: operation.logPath,
        logBytes: operation.logBytes,
        finalizing: true,
      };
    }
    if (operation.state === 'error') {
      return {
        state: 'error',
        operationId: operation.operationId,
        error: operation.error,
        logPath: operation.logPath,
        logBytes: operation.logBytes,
      };
    }
    return {
      state: 'complete',
      operationId: operation.operationId,
      bridgeInstanceId: operation.bridgeInstanceId,
      processId: operation.processId,
      result: operation.result,
      logPath: operation.logPath,
      logBytes: operation.logBytes,
    };
  }

  async function waitExecutionStatus(message) {
    const maximumWaitMs = Number(message.maximumWaitMs);
    if (!Number.isFinite(maximumWaitMs) ||
        maximumWaitMs < 1 || maximumWaitMs > 5_000) {
      throw new BridgeFailure('invalid_timeout', 'command wait duration is outside the limit');
    }
    const deadline = Date.now() + maximumWaitMs;
    while (true) {
      const status = await executionStatus(message, await bridgeRoot());
      if (status.state !== 'running' || Date.now() >= deadline) return status;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  }

  async function discardExecution(message, root) {
    if (typeof message.operationId !== 'string' ||
        !/^[a-zA-Z0-9-]+$/.test(message.operationId)) {
      throw new BridgeFailure('invalid_action', 'command operation ID is invalid');
    }
    const operation = executions.get(message.operationId);
    if (operation && ['running', 'finalizing'].includes(operation.state)) {
      return { discarded: false };
    }
    if (!operation) {
      const durable = await readExecutionRecord(root, message.operationId);
      if (!durable || ['running', 'starting'].includes(durable.state)) {
        return { discarded: false };
      }
    }
    const logPath = operation?.logPath
      ? path.join(root, operation.logPath)
      : path.join(root, '.cide-jobs', `${message.operationId}.log`);
    executions.delete(message.operationId);
    await fs.rm(executionRecordPath(root, message.operationId), { force: true });
    await removeExecutionLog(root, logPath);
    return { discarded: true };
  }

  async function execute(message, root, bridgeInstanceId) {
    const started = await startExecution({
      ...message,
      operationId: message.operationId ?? `legacy-${crypto.randomUUID()}`,
    }, root, bridgeInstanceId);
    while (true) {
      const status = await executionStatus({ operationId: started.operationId }, root);
      if (status.state === 'complete') return status.result;
      if (status.state === 'error') {
        throw new BridgeFailure(status.error.code, status.error.message, status.error.details);
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }

  async function uploadBegin(message, root) {
    let operation = uploads.get(message.operationId);
    if (!operation) {
      operation = { files: [], buffers: new Map() };
      uploads.set(message.operationId, operation);
    }
    if (!Number.isInteger(message.fileIndex) || message.fileIndex < 0 ||
        message.fileIndex >= MAX_FILES) {
      throw new BridgeFailure('invalid_limit', 'upload file index is out of range');
    }
    if (operation.files[message.fileIndex]) {
      throw new BridgeFailure('invalid_action', 'upload file was already opened');
    }
    if (typeof message.expectedHash !== 'string' ||
        !/^[0-9a-f]{64}$/.test(message.expectedHash)) {
      throw new BridgeFailure('invalid_hash', 'upload hash must be lowercase SHA-256');
    }
    if (!Number.isSafeInteger(message.size) || message.size < 0 ||
        message.size > MAX_FILE_BYTES) {
      throw new BridgeFailure('content_too_large', 'upload file exceeds the size limit');
    }
    const destination = await missingFile(root, message.path);
    operation.files[message.fileIndex] = {
      ...destination,
      expectedHash: message.expectedHash,
      expectedSize: message.size,
    };
    operation.buffers.set(message.fileIndex, []);
    return { offset: 0 };
  }

  function uploadChunk(message) {
    const operation = uploads.get(message.operationId);
    const parts = operation?.buffers.get(message.fileIndex);
    if (!parts) throw new BridgeFailure('invalid_action', 'upload file was not opened');
    let content;
    try {
      content = Buffer.from(message.contentBase64, 'base64');
    } catch {
      throw new BridgeFailure('invalid_content', 'upload chunk is not valid base64');
    }
    const current = parts.reduce((total, part) => total + part.length, 0);
    if (message.offset !== current || content.length > MAX_CHUNK_BYTES) {
      throw new BridgeFailure('transfer_incomplete', 'upload chunk offset or size is invalid', {
        expectedOffset: current,
        actualOffset: message.offset,
      });
    }
    const file = operation.files[message.fileIndex];
    if (current + content.length > file.expectedSize) {
      throw new BridgeFailure('transfer_incomplete', 'upload exceeds the declared file size');
    }
    parts.push(content);
    return { offset: current + content.length };
  }

  async function uploadEnd(message, root) {
    const operation = uploads.get(message.operationId);
    const file = operation?.files[message.fileIndex];
    const parts = operation?.buffers.get(message.fileIndex);
    if (!file || !parts) throw new BridgeFailure('invalid_action', 'upload file was not opened');
    const content = Buffer.concat(parts);
    if (content.length !== file.expectedSize || hash(content) !== file.expectedHash) {
      throw new BridgeFailure('source_changed', 'upload content did not match the planned source', {
        path: file.normalized,
        expectedHash: file.expectedHash,
        actualHash: hash(content),
        expectedSize: file.expectedSize,
        actualSize: content.length,
      });
    }
    const directory = path.posix.dirname(file.normalized);
    const stageName = `.__cide_transfer_upload_${message.operationId}_${message.fileIndex}`;
    const stageRelative = directory === '.' ? stageName : `${directory}/${stageName}`;
    const stage = path.join(root, stageRelative);
    if (!await fileAbsent(vscode.Uri.file(stage))) {
      throw new BridgeFailure('file_exists', `upload staging path already exists: ${stage}`);
    }
    await vscode.workspace.fs.writeFile(vscode.Uri.file(stage), content, {
      create: true,
      overwrite: false,
    });
    file.stageUri = vscode.Uri.file(stage);
    file.content = content;
    operation.buffers.delete(message.fileIndex);
    return { verified: true, hash: file.expectedHash, size: content.length };
  }

  async function uploadCommit(operationId, root) {
    const operation = uploads.get(operationId);
    if (!operation || operation.files.length === 0 ||
        operation.files.some(file => !file?.stageUri)) {
      throw new BridgeFailure('transfer_incomplete', 'not all upload files were staged');
    }
    const committed = [];
    try {
      for (const file of operation.files) {
        if (!await fileAbsent(file.uri)) {
          throw new BridgeFailure('file_exists', `cloud destination already exists: ${file.normalized}`);
        }
      }
      for (const file of operation.files) {
        await vscode.workspace.fs.rename(file.stageUri, file.uri, { overwrite: false });
        committed.push(file);
      }
      for (const file of operation.files) {
        const content = await vscode.workspace.fs.readFile(file.uri);
        const actualHash = hash(content);
        if (actualHash !== file.expectedHash || content.byteLength !== file.expectedSize) {
          throw new BridgeFailure('file_verification_failed', 'uploaded file failed read-back', {
            path: file.normalized,
            expectedHash: file.expectedHash,
            actualHash,
          });
        }
      }
    } catch (error) {
      const rollbackFailures = [];
      for (const file of committed.reverse()) {
        try {
          await vscode.workspace.fs.rename(file.uri, file.stageUri, { overwrite: false });
        } catch (rollbackError) {
          rollbackFailures.push({
            path: file.normalized,
            message: String(rollbackError?.message ?? rollbackError),
          });
        }
      }
      if (rollbackFailures.length > 0) {
        throw new BridgeFailure(
          'submission_unknown',
          'upload commit failed and could not be rolled back cleanly',
          { cause: String(error?.message ?? error), rollbackFailures },
        );
      }
      throw error;
    }
    const files = operation.files.map(file => ({
      path: file.normalized,
      canonicalPath: file.canonical,
      hash: file.expectedHash,
      size: file.expectedSize,
      verified: true,
    }));
    uploads.delete(operationId);
    return {
      status: 'succeeded',
      direction: 'upload',
      files,
      totalBytes: files.reduce((total, file) => total + file.size, 0),
    };
  }

  async function handle(message) {
    if (!message || typeof message.type !== 'string') {
      throw new BridgeFailure('invalid_action', 'transfer bridge message is invalid');
    }
    const root = await bridgeRoot();
    const bridgeInstanceId = await instanceIdentity(root);
    if (message.type === 'workspace') return { root, instanceId: bridgeInstanceId };
    if (message.type === 'inspect') return inspect(message.paths, root);
    if (message.type === 'file.operation') {
      if (message.action === 'list') return list(message, root);
      if (message.action === 'read') return read(message, root);
      if (message.action === 'stat') return stat(message, root);
      if (message.action === 'create') return create(message, root);
      if (message.action === 'update') return update(message, root);
      if (message.action === 'delete') return remove(message, root);
      throw new BridgeFailure('invalid_action', `unknown file action: ${message.action}`);
    }
    if (message.type === 'exec') return execute(message, root, bridgeInstanceId);
    if (message.type === 'exec.start') return startExecution(message, root, bridgeInstanceId);
    if (message.type === 'exec.run') {
      await startExecution(message, root, bridgeInstanceId);
      return waitExecutionStatus({
        operationId: message.operationId,
        maximumWaitMs: message.maximumWaitMs,
      });
    }
    if (message.type === 'exec.status') {
      return executionStatus(message, root);
    }
    if (message.type === 'exec.wait') return waitExecutionStatus(message);
    if (message.type === 'exec.discard') return discardExecution(message, root);
    if (message.type === 'exec.log') return readExecutionLog(message);
    if (message.type === 'exec.cancel') return cancelExecution(message);
    if (message.type === 'upload.begin') return uploadBegin(message, root);
    if (message.type === 'upload.chunk') return uploadChunk(message);
    if (message.type === 'upload.end') return uploadEnd(message, root);
    if (message.type === 'upload.commit') {
      return uploadCommit(message.operationId, root);
    }
    if (message.type === 'upload.abort') {
      await cleanupUpload(message.operationId);
      return { aborted: true };
    }
    if (message.type === 'download.open') {
      const requested = checkedRelative(message.path);
      const file = await existingFile(root, requested);
      if (file.info.size > MAX_FILE_BYTES) {
        throw new BridgeFailure(
          'content_too_large',
          `${requested} exceeds the ${MAX_FILE_BYTES}-byte transfer limit`,
        );
      }
      const content = await vscode.workspace.fs.readFile(file.uri);
      const key = `${message.operationId}:${message.fileIndex}`;
      downloads.set(key, { content, file, requested });
      return {
        path: requested,
        canonicalPath: file.canonical,
        size: content.byteLength,
        hash: hash(content),
      };
    }
    if (message.type === 'download.chunk') {
      const key = `${message.operationId}:${message.fileIndex}`;
      const download = downloads.get(key);
      if (!download) throw new BridgeFailure('invalid_action', 'download file was not opened');
      if (!Number.isSafeInteger(message.offset) || message.offset < 0 ||
          !Number.isSafeInteger(message.maxBytes) || message.maxBytes < 1 ||
          message.maxBytes > MAX_CHUNK_BYTES) {
        throw new BridgeFailure('invalid_limit', 'download chunk bounds are invalid');
      }
      const content = download.content.subarray(
        message.offset,
        Math.min(message.offset + message.maxBytes, download.content.length),
      );
      return {
        offset: message.offset,
        bytesRead: content.length,
        nextOffset: message.offset + content.length,
        contentBase64: content.toString('base64'),
      };
    }
    if (message.type === 'download.close') {
      downloads.delete(`${message.operationId}:${message.fileIndex}`);
      return { closed: true };
    }
    if (message.type === 'download.abort') {
      for (const key of downloads.keys()) {
        if (key.startsWith(`${message.operationId}:`)) downloads.delete(key);
      }
      return { aborted: true };
    }
    throw new BridgeFailure('invalid_action', `unknown transfer bridge message: ${message.type}`);
  }

  panel.webview.onDidReceiveMessage(async message => {
    if (!message || typeof message.requestId !== 'string') return;
    try {
      const data = await handle(message);
      await panel.webview.postMessage({ type: 'ack', requestId: message.requestId, ok: true, data });
    } catch (error) {
      await panel.webview.postMessage({
        type: 'ack',
        requestId: message.requestId,
        ok: false,
        error: errorPayload(error),
      });
    }
  });

  panel.onDidDispose(() => {
    for (const operationId of uploads.keys()) cleanupUpload(operationId).catch(() => {});
    uploads.clear();
    downloads.clear();
    executions.clear();
    PANELS.delete(panel);
  });
}

function activate(context) {
  const command = vscode.commands.registerCommand(COMMAND, () => {
    const nonce = crypto.randomBytes(18).toString('base64');
    const panel = vscode.window.createWebviewPanel(
      'cide.transferBridge',
      'CIDE Transfer Bridge',
      vscode.ViewColumn.Beside,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
      },
    );
    PANELS.add(panel);
    panel.webview.html = html(nonce);
    createBridge(panel);
    return { status: 'opened' };
  });
  statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusItem.name = 'CIDE Transfer Bridge';
  statusItem.text = '$(arrow-swap) CIDE Bridge';
  statusItem.tooltip = 'Open the CIDE transfer bridge';
  statusItem.command = COMMAND;
  statusItem.show();
  context.subscriptions.push(command, statusItem);
}

function deactivate() {
  for (const panel of PANELS) panel.dispose();
  PANELS.clear();
  statusItem?.dispose();
  statusItem = undefined;
}

module.exports = { activate, deactivate };
