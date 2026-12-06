#!/usr/bin/env node

// The skill is the only thing an agent reads before driving this CLI, so a template that drifts
// from the parser, or an error code that no longer exists, is a bug with no other symptom.
// Everything here is derived from the source of truth it checks against; nothing is hardcoded.

import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const problems = [];

async function readModules(directory) {
  const names = await readdir(join(root, directory));
  const files = await Promise.all(names
    .filter(name => name.endsWith('.mjs'))
    .map(name => readFile(join(root, directory, name), 'utf8')));
  return files.join('\n');
}

const [skill, reference, cli, sources, binaries] = await Promise.all([
  readFile(join(root, 'skill', 'SKILL.md'), 'utf8'),
  readFile(join(root, 'skill', 'reference.md'), 'utf8'),
  readFile(join(root, 'bin', 'cide.mjs'), 'utf8'),
  readModules('src'),
  readModules('bin'),
]);

// --- flags the parser really accepts -------------------------------------------------------
const options = new Set();
for (const match of cli.matchAll(/^\s*(?:'([a-z][a-z-]*)'|([a-z][a-z-]*)):\s*\{\s*type:/gm)) {
  options.add(`--${match[1] ?? match[2]}`);
}

const shipped = [...skill.matchAll(/--[a-z][a-z-]*/g)].map(match => match[0]);
for (const flag of new Set(shipped)) {
  if (!options.has(flag)) {
    problems.push(`SKILL.md uses ${flag}, which bin/cide.mjs does not accept`);
  }
}

// --- verbs the dispatcher really handles ---------------------------------------------------
const verbs = new Set();
for (const usage of cli.matchAll(/usage: cide ([^'\n]+)/g)) {
  for (const part of usage[1].split('|')) verbs.add(part.trim().split(/\s+/)[0]);
}
for (const line of skill.split('\n')) {
  const match = line.match(/^\s*(?:node bin\/cide\.mjs|cide)\s+([a-z][a-z-]*)/);
  if (!match) continue;
  if (!verbs.has(match[1])) {
    problems.push(`SKILL.md runs "cide ${match[1]}", which the dispatcher does not handle`);
  }
}

// --- error codes the code really raises ----------------------------------------------------
const codes = new Set();
const collect = (text, pattern) => {
  for (const match of text.matchAll(pattern)) codes.add(match[1]);
};
collect(sources, /^\s{2}'([a-z][a-z_]*)',$/gm);
collect(sources, /failure\('([a-z][a-z_]*)'/g);
collect(sources, /ToolError\('([a-z][a-z_]*)'/g);
collect(sources, /\bcode: '([a-z][a-z_]*)'/g);
// A few documented values are result statuses rather than failures (`content_mismatch`).
collect(sources, /\bstatus\s*=\s*'([a-z][a-z_]*)'/g);
collect(cli, /\bcode: '([a-z][a-z_]*)'/g);
codes.add('not_configured');

// --- exit codes: one table, and it has to cover every code ----------------------------------
// `exitCodes[code] ?? 1` turns a missing row into "the caller's arguments were wrong", which is
// how a retryable queue refusal shipped as a bad-argument error. Both halves are checked: every
// code the worker declares has an exit, and every code the CLI can print has the row the skill
// reads instead of the source. The documented exit is compared with the mapped one, so the table
// an agent reads cannot drift from the table that decides.
const exitTable = cli.match(/const exitCodes = \{([\s\S]*?)\n\};/)?.[1] ?? '';
const exitCodes = new Map(
  [...exitTable.matchAll(/([a-z][a-z0-9_]*):\s*(\d+),/g)].map(match => [match[1], Number(match[2])]),
);

const toolCodes = new Set(
  [...(sources.match(/const toolErrorCodes = new Set\(\[([\s\S]*?)\]\);/)?.[1] ?? '')
    .matchAll(/'([a-z][a-z0-9_]*)'/g)].map(match => match[1]),
);

// Everything the CLI can print as an error code: the worker's declared failures, every literal a
// raise names, every code assigned onto an error object, and the codes the CLI builds itself.
const emitted = new Set([...exitCodes.keys(), ...toolCodes]);
const raises = [
  /ToolError\(\s*'([a-z][a-z0-9_]*)'/g,
  /\bfailure\(\s*'([a-z][a-z0-9_]*)'/g,
  // The remote scripts raise from Python, where the literal can sit on the next line.
  /(?:File|Transfer|Remote)Failure\(\s*["']([a-z][a-z0-9_]*)["']/g,
  /\.code = '([a-z][a-z0-9_]*)'/g,
];
for (const text of [sources, binaries]) {
  for (const pattern of raises) {
    for (const match of text.matchAll(pattern)) emitted.add(match[1]);
  }
}
// The CLI also spells a raise as an object literal (`{ code: 'usage' }`). Under src/ that shape is
// a blocked-reason tag, which never reaches the caller as an error code, so it is not collected.
for (const match of cli.matchAll(/code: '([a-z][a-z0-9_]*)'/g)) emitted.add(match[1]);
// `readInputFile(file, 'command-file')` names its code after the flag it failed to read.
for (const match of cli.matchAll(/readInputFile\([^,]+,\s*'([a-z-]+)'\)/g)) {
  emitted.add(`${match[1].replace(/-/g, '_')}_unreadable`);
}

// A documented row is the code in the first column and the exit it produces in the second.
const documented = new Map();
for (const match of reference.matchAll(/^\|\s*`([a-z][a-z0-9_]*)`\s*\|\s*([^|]*?)\s*\|/gm)) {
  documented.set(match[1], /^\d+$/.test(match[2]) ? Number(match[2]) : null);
}

for (const code of documented.keys()) {
  if (!codes.has(code) && !emitted.has(code)) {
    problems.push(`reference.md documents "${code}", which no source file raises`);
  }
}
for (const code of toolCodes) {
  if (!exitCodes.has(code)) {
    problems.push(`src/worker.mjs declares "${code}", which bin/cide.mjs maps to no exit code`
      + ' (it would fall through to exit 1, "local input or argument error")');
  }
}
for (const code of emitted) {
  if (!documented.has(code)) {
    problems.push(`the CLI can print "${code}", which skill/reference.md has no row for`);
  }
}
for (const [code, shown] of documented) {
  const actual = exitCodes.get(code) ?? null;
  if (shown !== actual) {
    problems.push(`reference.md shows exit ${shown ?? 'nothing'} for "${code}", which`
      + ` bin/cide.mjs answers with ${actual ?? 'no tool exit code'}`);
  }
}

// --- state paths the skill reads must have a writer ------------------------------------------
// The skill told agents to tail ~/.local/state/cide/worker.log for two days while nothing wrote a
// byte to it: an empty file answers nothing, and an agent reading it concludes there is no
// problem. A name counts as backed when it appears as a quoted literal under src/ or bin/, which
// is where its writer spells it.
const stateNames = new Set();
for (const text of [skill, reference]) {
  for (const match of text.matchAll(/~\/\.local\/state\/cide\/([A-Za-z0-9._-]+)/g)) {
    stateNames.add(match[1]);
  }
}
for (const name of stateNames) {
  const literal = new RegExp(`['"\`]${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"\`]`);
  if (!literal.test(sources) && !literal.test(binaries)) {
    problems.push(`the skill points an agent at ~/.local/state/cide/${name}, which nothing`
      + ' under src/ or bin/ opens or writes');
  }
}

// --- the skill must not point at this development tree -------------------------------------
for (const [name, text] of [['SKILL.md', skill], ['reference.md', reference]]) {
  if (/\/Users\/[A-Za-z0-9._-]+\//.test(text)) {
    problems.push(`${name} contains an absolute development-tree path`);
  }
}

if (problems.length > 0) {
  process.stderr.write(`${JSON.stringify({
    ok: false,
    error: {
      code: 'skill_drift',
      message: `${problems.length} skill/source mismatch(es)`,
      details: { problems },
    },
  }, null, 2)}\n`);
  process.exit(1);
}

process.stdout.write(`${JSON.stringify({
  ok: true,
  data: {
    flags: shipped.length,
    verbs: verbs.size,
    documentedCodes: documented.size,
    exitCodes: exitCodes.size,
    statePaths: stateNames.size,
  },
}, null, 2)}\n`);
