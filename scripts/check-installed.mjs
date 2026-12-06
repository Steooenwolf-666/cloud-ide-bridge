#!/usr/bin/env node

// An acceptance run is only evidence if it ran the code you just wrote. Twice during the
// portal-recovery work the installed copy was a commit behind — `install:local` refuses a dirty
// tree, the shell chain swallowed the refusal, and the run tested the old binary. This compares
// the revision the installer recorded with the working tree it was built from.

import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RUNTIME_ENTRIES } from './install-surface.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const installPath = process.env.CIDE_INSTALL_PATH ?? join(homedir(), '.local/share/cide');

function git(...args) {
  try {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  } catch {
    return null;
  }
}

// Only the entries the installer copies can make the installed copy stale: a deletion under
// `.scratch/` or a stray local file elsewhere changes nothing about what was installed, and a
// check that fails for a reason it cannot fix is a check that gets bypassed.
function changedPaths(status) {
  return status
    .split('\n')
    .filter(line => line.length > 3)
    .map(line => line.slice(3).trim())
    .map(entry => entry.split(' -> ').pop());
}

const head = git('rev-parse', 'HEAD')?.trim() ?? null;
const published = changedPaths(git('status', '--porcelain', '--', ...RUNTIME_ENTRIES) ?? '');
let recorded = null;
try {
  recorded = JSON.parse(await readFile(join(installPath, '.cide-source.json'), 'utf8'));
} catch {
  process.stderr.write(`no installed copy at ${installPath}; run npm run install:local\n`);
  process.exit(1);
}

const problems = [];
if (recorded.revision !== head) {
  problems.push(`installed revision ${String(recorded.revision).slice(0, 12)} != working tree ${String(head).slice(0, 12)}`);
}
if (published.length > 0) {
  problems.push(`the installed copy cannot match unpublished changes in ${published.join(', ')}`);
}

if (problems.length > 0) {
  process.stderr.write(`${JSON.stringify({
    ok: false,
    error: {
      code: 'stale_install',
      message: problems.join('; '),
      details: { installPath, head, recorded: recorded.revision, publishedChanges: published },
    },
  }, null, 2)}\n`);
  process.exit(1);
}

process.stdout.write(`${JSON.stringify({
  ok: true,
  data: { installPath, revision: head.slice(0, 12), publishedChanges: [] },
}, null, 2)}\n`);
