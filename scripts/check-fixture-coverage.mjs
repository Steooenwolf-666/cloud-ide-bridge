#!/usr/bin/env node

// The portal-recovery bugs all lived in states the fixtures never served: an alert, a
// "session is gone" dialog, an error page, a blank tab. Every one of them was green in CI and
// red in production. This keeps the fixture honest by requiring a test for each state the
// classifier can name, and a declared charset on every HTML fixture (mojibake made a Chinese
// button label unmatchable, which cost a debugging round).

import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PORTAL_KINDS } from '../src/portal.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tests = ['test/browser.test.mjs', 'test/portal.test.mjs'];
const problems = [];

const sources = await Promise.all(tests.map(async file => {
  try {
    return { file, text: await readFile(join(root, file), 'utf8') };
  } catch {
    return { file, text: '' };
  }
}));

for (const kind of PORTAL_KINDS) {
  const covered = sources.some(({ text }) => text.includes(`'${kind}'`));
  if (!covered) problems.push(`portal state "${kind}" has no test asserting it`);
}

for (const { file, text } of sources) {
  const lines = text.split('\n');
  lines.forEach((line, index) => {
    if (!/['"]content-type['"]\s*:\s*['"]text\/html['"]/.test(line)) return;
    problems.push(`${file}:${index + 1} serves text/html without a charset`);
  });
}

if (problems.length > 0) {
  process.stderr.write(`${JSON.stringify({
    ok: false,
    error: {
      code: 'fixture_coverage',
      message: `${problems.length} fixture gap(s)`,
      details: { problems },
    },
  }, null, 2)}\n`);
  process.exit(1);
}

process.stdout.write(`${JSON.stringify({
  ok: true,
  data: { kinds: PORTAL_KINDS.length, files: tests.length },
}, null, 2)}\n`);
