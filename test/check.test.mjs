import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

test('npm run check reports a syntax error in the second file of a glob', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-check-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await copyFile(new URL('../package.json', import.meta.url), join(directory, 'package.json'));

  const secondFile = join(directory, 'src', '02-second.mjs');
  for (const file of [
    join(directory, 'bin', 'cli.mjs'),
    join(directory, 'src', '01-first.mjs'),
    secondFile,
    join(directory, 'scripts', 'check.mjs'),
    join(directory, 'scripts', 'validation', 'validate.mjs'),
    join(directory, 'extension', 'extension.js'),
    join(directory, 'test', 'fixture.test.mjs'),
  ]) {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, '// Valid JavaScript\n');
  }

  const check = () => spawnSync('npm', ['run', '--silent', 'check'], {
    cwd: directory,
    encoding: 'utf8',
  });
  const valid = check();
  assert.ifError(valid.error);
  assert.equal(valid.status, 0, valid.stderr);

  await writeFile(secondFile, 'const broken = ;\n');
  const invalid = check();
  assert.ifError(invalid.error);
  assert.equal(invalid.signal, null);
  assert.notEqual(invalid.status, 0, 'npm run check should reject src/02-second.mjs');
  assert.match(invalid.stderr, /\/src\/02-second\.mjs:1$/m);
  assert.match(invalid.stderr, /SyntaxError:/);
});
