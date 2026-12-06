#!/usr/bin/env node

import { chmod, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { DEFAULT_MAX_ACTIVE_TASKS, readConfig } from '../src/config.mjs';
import { daemonPaths } from '../src/daemon-control.mjs';
import { loginDirectory } from '../src/login.mjs';
import { createPuppeteerDriver } from '../src/puppeteer-driver.mjs';
import { createWorker } from '../src/worker.mjs';

const { values } = parseArgs({
  options: {
    config: { type: 'string' },
    'state-dir': { type: 'string' },
  },
});
if (!values.config || !values['state-dir']) {
  throw new Error('worker requires --config and --state-dir');
}

// The capacity limit is fixed for the life of the process: a config edit is only visible after a
// restart, which is why status/doctor report the running value next to the configured one.
let maxActiveTasks = DEFAULT_MAX_ACTIVE_TASKS;
try {
  maxActiveTasks = (await readConfig(values.config)).maxActiveTasks;
} catch (error) {
  // A malformed limit must not silently degrade to the default; only "there is no config yet"
  // is allowed to fall back, and the driver reports that per request anyway.
  if (error.code !== 'not_configured') throw error;
}

const paths = daemonPaths(values['state-dir']);
const configPath = resolve(values.config);
const driver = createPuppeteerDriver({
  configPath,
  loginDir: loginDirectory(paths.stateDir),
});
const worker = await createWorker({
  driver,
  socketPath: paths.socketPath,
  logPath: paths.logPath,
  maxActiveTasks,
  configPath,
});
await chmod(paths.socketPath, 0o600);
await writeFile(paths.pidPath, `${process.pid}\n`, { mode: 0o600 });

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  await worker.close().catch(error => console.error(error));
  await rm(paths.pidPath, { force: true });
  process.exit(0);
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
