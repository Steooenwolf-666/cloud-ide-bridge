#!/usr/bin/env node

// "From zero" has to mean from zero. Twice during the portal-recovery work an acceptance run
// was reported as cold-start while a live browser and a stale runtime were still in place:
// `xargs -r` does not exist on macOS, so the teardown silently killed nothing. This is that
// teardown as a program, so the next run cannot get it subtly wrong.

import { execFileSync } from 'node:child_process';
import { readdir, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { stopWorker } from '../src/daemon-control.mjs';

const stateDir = process.env.CIDE_STATE_DIR ?? join(homedir(), '.local/state/cide');
const profilesDir = join(stateDir, 'profiles');

async function profilePaths() {
  try {
    const entries = await readdir(profilesDir, { withFileTypes: true });
    return entries.filter(entry => entry.isDirectory()).map(entry => join(profilesDir, entry.name));
  } catch {
    return [];
  }
}

function processesUsing(path) {
  let listing = '';
  try {
    listing = execFileSync('ps', ['-Ao', 'pid=,command='], { encoding: 'utf8' });
  } catch {
    return [];
  }
  return listing.split('\n')
    .map(line => line.trim())
    .filter(line => line.includes(path))
    .map(line => Number(line.split(/\s+/)[0]))
    .filter(pid => Number.isInteger(pid) && pid > 1);
}

const worker = await stopWorker({
  pidPath: join(stateDir, 'worker.pid'),
  socketPath: join(stateDir, 'worker.sock'),
}).catch(error => ({ status: 'error', message: error.message }));

const profiles = await profilePaths();
const killed = [];
for (const profile of profiles) {
  for (const pid of processesUsing(profile)) {
    try {
      process.kill(pid, 'SIGKILL');
      killed.push(pid);
    } catch {}
  }
  await rm(join(profile, 'DevToolsActivePort'), { force: true }).catch(() => {});
}

// Give the kernel a moment so the next command cannot connect to a dying browser.
await new Promise(resolve => setTimeout(resolve, 1_000));

const remaining = profiles.flatMap(profile => processesUsing(profile));
process.stdout.write(`${JSON.stringify({
  ok: remaining.length === 0,
  data: {
    worker: worker.status,
    profiles: profiles.length,
    killed,
    remaining,
    portFilesRemoved: profiles.map(profile => join(profile, 'DevToolsActivePort')),
  },
}, null, 2)}\n`);
if (remaining.length > 0) process.exit(1);
