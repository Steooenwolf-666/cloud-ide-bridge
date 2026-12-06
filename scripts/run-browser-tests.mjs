#!/usr/bin/env node

// The browser fixture drives a real Chrome, so its wall clock follows the host, not the code.
// This wrapper makes that visible instead of letting it masquerade as a regression: it reports
// the load it ran under, and retries once **only** when the failure was a timeout — an assertion
// failure is never retried, because that is the signal this file exists to carry.

import { spawnSync } from 'node:child_process';
import { loadavg } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const budget = process.env.CIDE_BROWSER_BUDGET_MS ?? '90000';

function run() {
  const result = spawnSync(process.execPath, ['--test', 'test/browser.test.mjs'], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, CIDE_BROWSER_BUDGET_MS: budget },
  });
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  return {
    status: result.status,
    output,
    timedOut: /test timed out after/.test(output),
    failed: [...output.matchAll(/^not ok \d+ - (.+)$/gm)].map(match => match[1]),
    passed: [...output.matchAll(/^ok \d+ - (.+)$/gm)].length,
  };
}

const startedLoad = loadavg()[0].toFixed(1);
const first = run();
const endedLoad = loadavg()[0].toFixed(1);

if (first.status === 0) {
  process.stdout.write(`browser fixture: ${first.passed} passed (load ${startedLoad} → ${endedLoad})\n`);
  process.exit(0);
}

if (!first.timedOut) {
  process.stderr.write(first.output);
  process.stderr.write(`\nbrowser fixture: assertion failure under load ${startedLoad} → ${endedLoad}; not retried\n`);
  process.exit(1);
}

process.stderr.write(
  `browser fixture: timed out under load ${startedLoad} → ${endedLoad} ` +
  `(budget ${Number(budget) / 1000}s); retrying once\n`,
);
const retry = run();
if (retry.status === 0) {
  process.stdout.write(
    `browser fixture: ${retry.passed} passed on retry (load ${loadavg()[0].toFixed(1)}). ` +
    'The host, not the diff, caused the first timeout.\n',
  );
  process.exit(0);
}

process.stderr.write(retry.output);
process.stderr.write(
  `\nbrowser fixture: failed twice — ${retry.timedOut ? 'timeout again' : 'assertion failure on retry'}; ` +
  `load ${loadavg()[0].toFixed(1)}, budget ${Number(budget) / 1000}s. ` +
  'Raise CIDE_BROWSER_BUDGET_MS on a loaded host; investigate a repeated assertion failure.\n',
);
process.exit(1);
