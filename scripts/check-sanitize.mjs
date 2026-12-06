#!/usr/bin/env node

import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', '.scratch', '.runtime']);
const SKIP_FILES = new Set([
  '.pstack-herdr-models.json',
  'docs/VERIFICATION.md',
  'scripts/check-sanitize.mjs',
]);
const PRIVATE_LOCATION = /\/(?:Users|home)\/(?!you\/|example\/)[\w.-]+\/|\/var\/folders\/[\w-]+\/[\w-]+\/|https?:\/\/(?:[\w-]+\.)+(?:internal|corp)(?![\w.-])/i;

const matches = [];

async function scan(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    const rel = relative(root, full).replace(/\\/g, '/');
    if (entry.isDirectory()) {
      await scan(full);
      continue;
    }
    if (SKIP_FILES.has(rel) || !/\.(?:mjs|js|json|md|yml|yaml|sh)$/.test(entry.name)) continue;
    const text = await readFile(full, 'utf8');
    const lines = text.split('\n');
    lines.forEach((line, index) => {
      if (PRIVATE_LOCATION.test(line)) matches.push(`${rel}:${index + 1}`);
    });
  }
}

await scan(root);

if (matches.length > 0) {
  process.stderr.write(`${JSON.stringify({
    ok: false,
    error: {
      code: 'sanitize_violation',
      message: `${matches.length} private location(s) found`,
      details: { matches },
    },
  }, null, 2)}\n`);
  process.exit(1);
}

process.stdout.write(`${JSON.stringify({ ok: true, data: { status: 'clean' } })}\n`);
