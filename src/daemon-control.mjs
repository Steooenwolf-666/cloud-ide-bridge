import { spawn } from 'node:child_process';
import { open, mkdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { requestWorker } from './client.mjs';

const workerEntry = fileURLToPath(new URL('../bin/cide-worker.mjs', import.meta.url));
const LOG_ROTATE_BYTES = 1024 * 1024;

export function daemonPaths(stateDir) {
  return {
    stateDir,
    socketPath: join(stateDir, 'worker.sock'),
    pidPath: join(stateDir, 'worker.pid'),
    startLockPath: join(stateDir, 'worker.start.lock'),
    logPath: join(stateDir, 'worker.log'),
  };
}

// Rotation belongs here, at boot, because this is the only moment when worker.log has no live
// writer: the spawned worker inherits this file as its stdout and stderr, so rotating it later
// (from inside the worker) would move that fd and the worker would keep writing into worker.log.1
// while the fresh file stayed short. One generation is kept; a process that outlives 1 MiB keeps
// appending, and `worker restart` is what starts a new file.
export async function rotateLog(logPath) {
  const size = await stat(logPath).then(info => info.size, () => 0);
  if (size < LOG_ROTATE_BYTES) return { rotated: false, size };
  await rename(logPath, `${logPath}.1`);
  return { rotated: true, size };
}

export function assertWorkerConfig(worker, configPath) {
  if (worker.configPath === configPath) return;
  const message = worker.configPath
    ? 'the running worker is bound to another configuration; use a separate --state-dir'
    : 'the running worker does not report its configuration; stop it and start the current version';
  throw Object.assign(new Error(message), { code: 'worker_config_mismatch' });
}

async function ping(paths, configPath) {
  let reply;
  try {
    reply = await requestWorker(paths.socketPath, { op: 'ping' }, { timeoutMs: 500 });
  } catch {
    return false;
  }
  if (!reply.ok || reply.data?.status !== 'ok') return false;
  if (configPath !== undefined) assertWorkerConfig(reply.data, configPath);
  return true;
}

async function waitForWorker(paths, configPath, timeoutMs) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (await ping(paths, configPath)) return;
    await sleep(75);
  }
  let log = '';
  try {
    log = (await readFile(paths.logPath, 'utf8')).slice(-2_000);
  } catch {}
  throw new Error(`worker did not become ready${log ? `: ${log.trim()}` : ''}`);
}

async function acquireStartLock(paths) {
  try {
    return await open(paths.startLockPath, 'wx', 0o600);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    try {
      const ageMs = Date.now() - (await stat(paths.startLockPath)).mtimeMs;
      if (ageMs > 15_000) await rm(paths.startLockPath, { force: true });
    } catch {}
    return null;
  }
}

export async function ensureWorker(paths, configPath) {
  configPath = resolve(configPath);
  await mkdir(paths.stateDir, { recursive: true, mode: 0o700 });
  if (await ping(paths, configPath)) return paths;
  const lock = await acquireStartLock(paths);
  if (!lock) {
    await waitForWorker(paths, configPath, 15_000);
    return paths;
  }

  try {
    if (await ping(paths, configPath)) return paths;
    await rm(paths.pidPath, { force: true });
    await rm(paths.socketPath, { force: true });
    // Before the append fd below exists: see rotateLog.
    await rotateLog(paths.logPath).catch(() => {});
    const log = await open(paths.logPath, 'a', 0o600);
    const child = spawn(process.execPath, [
      workerEntry,
      '--config', configPath,
      '--state-dir', paths.stateDir,
    ], {
      detached: true,
      stdio: ['ignore', log.fd, log.fd],
      env: process.env,
    });
    child.unref();
    await log.close();
    await waitForWorker(paths, configPath, 15_000);
    return paths;
  } finally {
    await lock.close();
    await rm(paths.startLockPath, { force: true });
  }
}

export async function stopWorker(paths) {
  let pid;
  try {
    pid = Number((await readFile(paths.pidPath, 'utf8')).trim());
  } catch {
    return { status: 'not_running' };
  }
  if (!Number.isInteger(pid) || pid < 2) return { status: 'invalid_pid_file' };
  try {
    process.kill(pid, 'SIGTERM');
  } catch (error) {
    if (error.code === 'ESRCH') {
      await rm(paths.pidPath, { force: true });
      await rm(paths.socketPath, { force: true });
      return { status: 'not_running' };
    }
    throw error;
  }
  const deadline = performance.now() + 5_000;
  while (performance.now() < deadline) {
    if (!await ping(paths)) return { status: 'stopped', pid };
    await sleep(75);
  }
  return { status: 'stop_requested', pid };
}
