import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/check-skill.mjs', import.meta.url));

const EXIT_TABLE = `const exitCodes = {
  usage: 2,
  task_busy: 4,
};
`;

const WORKER = `const toolErrorCodes = new Set([
  'task_busy',
]);

function requestLog(stateDir) {
  return join(stateDir, 'worker.log');
}
`;

const REFERENCE = `# cide reference

| code | exit | meaning | your move |
| --- | ---: | --- | --- |
| \`usage\` | 2 | the parser rejected the arguments | re-read the usage line |
| \`task_busy\` | 4 | the queue had no room | retry once it returns |
`;

// The check derives everything from the tree it sits in, so a fixture is a whole tree with the
// real script copied into it — the only way to prove the check can go red at all.
async function fixture({ skill, worker = WORKER, cli = EXIT_TABLE, reference = REFERENCE }) {
  const directory = await mkdtemp(join(tmpdir(), 'cide-check-skill-'));
  for (const path of ['bin', 'scripts', 'skill', 'src']) {
    await mkdir(join(directory, path), { recursive: true });
  }
  await cp(script, join(directory, 'scripts', 'check-skill.mjs'));
  await writeFile(join(directory, 'bin', 'cide.mjs'), cli);
  await writeFile(join(directory, 'src', 'worker.mjs'), worker);
  await writeFile(join(directory, 'skill', 'SKILL.md'), skill);
  await writeFile(join(directory, 'skill', 'reference.md'), reference);
  const result = spawnSync(process.execPath, [join(directory, 'scripts', 'check-skill.mjs')], {
    encoding: 'utf8',
  });
  await rm(directory, { recursive: true, force: true });
  const reply = JSON.parse(result.stdout || result.stderr);
  return { status: result.status, reply };
}

const SKILL = '# cide\n\nRead `~/.local/state/cide/worker.log` once when a call wedges.\n';

test('check:skill names a worker error code that no exit table row classifies', async () => {
  const { status, reply } = await fixture({
    skill: SKILL,
    worker: `const toolErrorCodes = new Set([\n  'task_busy',\n  'task_capacity',\n]);\n`,
  });
  assert.equal(status, 1);
  const problems = reply.error.details.problems;
  assert.equal(problems.some(problem => problem.includes('"task_capacity"')
    && problem.includes('no exit code')), true, problems.join('\n'));
  assert.equal(problems.some(problem => problem.includes('"task_capacity"')
    && problem.includes('no row')), true, problems.join('\n'));
});

test('check:skill names a documented exit that disagrees with the table', async () => {
  const { status, reply } = await fixture({
    skill: SKILL,
    reference: REFERENCE.replace('| `task_busy` | 4 |', '| `task_busy` | 1 |'),
  });
  assert.equal(status, 1);
  assert.equal(reply.error.details.problems.some(problem => problem.includes('"task_busy"')
    && problem.includes('shows exit 1')), true, reply.error.details.problems.join('\n'));
});

test('check:skill names a state file the skill reads but nothing writes', async () => {
  const unbacked = await fixture({
    skill: SKILL,
    worker: WORKER.replace("join(stateDir, 'worker.log')", 'requestLogPath(stateDir)'),
  });
  assert.equal(unbacked.status, 1);
  assert.equal(unbacked.reply.error.details.problems.some(problem =>
    problem.includes('~/.local/state/cide/worker.log')), true,
  unbacked.reply.error.details.problems.join('\n'));

  const backed = await fixture({ skill: SKILL });
  assert.equal(backed.status, 0, JSON.stringify(backed.reply));
});
