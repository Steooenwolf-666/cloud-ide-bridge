import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/install-local.mjs', import.meta.url));
const packageRoot = fileURLToPath(new URL('..', import.meta.url));

function install(arguments_) {
  return spawnSync(process.execPath, [script, ...arguments_], { encoding: 'utf8' });
}

async function fakeSource(entries) {
  const directory = await mkdtemp(join(tmpdir(), 'cide-install-src-'));
  for (const [path, content] of Object.entries(entries)) {
    const full = join(directory, path);
    await mkdir(join(full, '..'), { recursive: true });
    await writeFile(full, content);
  }
  return directory;
}

test('a sync copies only the runtime surface and records the revision', async () => {
  const source = await mkdtemp(join(tmpdir(), 'cide-install-src-'));
  const target = join(await mkdtemp(join(tmpdir(), 'cide-install-dst-')), 'copy');
  try {
    await mkdir(join(source, 'bin'), { recursive: true });
    await mkdir(join(source, 'src'), { recursive: true });
    await mkdir(join(source, 'test'), { recursive: true });
    await mkdir(join(source, 'dist'), { recursive: true });
    await mkdir(join(source, 'node_modules', 'dep'), { recursive: true });
    await writeFile(join(source, 'bin', 'cide.mjs'), '// bin\n');
    await writeFile(join(source, 'src', 'worker.mjs'), '// src\n');
    await writeFile(join(source, 'test', 'worker.test.mjs'), '// test\n');
    await writeFile(join(source, 'dist', 'bundle.vsix'), 'binary');
    await writeFile(join(source, 'node_modules', 'dep', 'index.js'), '// dep\n');
    await writeFile(join(source, 'package.json'), '{}\n');
    await writeFile(join(source, 'package-lock.json'), '{}\n');
    execFileSync('git', ['init', '-q'], { cwd: source });
    execFileSync('git', ['add', '.'], { cwd: source });
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t',
      'commit', '-qm', 'source'], { cwd: source });

    const result = install(['--source', source, '--target', target,
      '--skip-install', '--no-link']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).data.target, target);
    assert.equal(existsSync(join(target, 'bin', 'cide.mjs')), true);
    assert.equal(existsSync(join(target, 'src', 'worker.mjs')), true);
    assert.equal(existsSync(join(target, 'test')), false);
    assert.equal(existsSync(join(target, 'dist')), false);
    assert.equal(existsSync(join(target, 'node_modules')), false);
    const marker = JSON.parse(await readFile(join(target, '.cide-source.json'), 'utf8'));
    assert.equal(marker.dirty, false);
    assert.equal(marker.revision.length >= 7, true);
  } finally {
    await rm(source, { recursive: true, force: true });
    await rm(join(target, '..'), { recursive: true, force: true });
  }
});

test('a sync keeps everything outside the runtime surface untouched', async () => {
  const source = await fakeSource({ 'package.json': '{}\n', 'bin/cide.mjs': '// bin\n' });
  const target = join(await mkdtemp(join(tmpdir(), 'cide-install-dst-')), 'copy');
  try {
    execFileSync('git', ['init', '-q'], { cwd: source });
    execFileSync('git', ['add', '.'], { cwd: source });
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t',
      'commit', '-qm', 'source'], { cwd: source });
    assert.equal(install(['--source', source, '--target', target,
      '--skip-install', '--no-link']).status, 0);
    await writeFile(join(target, 'state-marker'), 'keep me\n');
    const again = install(['--source', source, '--target', target,
      '--skip-install', '--no-link']);
    assert.equal(again.status, 0, again.stderr);
    assert.equal(await readFile(join(target, 'state-marker'), 'utf8'), 'keep me\n');
  } finally {
    await rm(source, { recursive: true, force: true });
    await rm(join(target, '..'), { recursive: true, force: true });
  }
});

test('an install inside the source tree is refused', async () => {
  const source = await fakeSource({ 'package.json': '{}\n' });
  try {
    execFileSync('git', ['init', '-q'], { cwd: source });
    const result = install(['--source', source, '--target', join(source, 'inside'),
      '--skip-install', '--no-link']);
    assert.notEqual(result.status, 0);
    assert.equal(JSON.parse(result.stderr).error.code, 'invalid_target');
    assert.match(JSON.parse(result.stderr).error.message, /inside the source tree/);
    assert.equal(existsSync(join(source, 'inside')), false);
  } finally {
    await rm(source, { recursive: true, force: true });
  }
});

test('an install targeting an alias of the source preserves the source files', async t => {
  const source = await fakeSource({ 'package.json': '{}\n', 'skill/SKILL.md': 'keep\n' });
  const directory = await mkdtemp(join(tmpdir(), 'cide-install-alias-'));
  t.after(async () => {
    await rm(directory, { recursive: true, force: true });
    await rm(source, { recursive: true, force: true });
  });
  const target = join(directory, 'runtime');
  await symlink(source, target);
  const result = install(['--source', source, '--target', target, '--skip-install', '--no-link']);
  assert.equal(await readFile(join(source, 'package.json'), 'utf8'), '{}\n');
  assert.equal(await readFile(join(source, 'skill/SKILL.md'), 'utf8'), 'keep\n');
  assert.equal(result.status, 1, result.stdout);
  assert.equal(JSON.parse(result.stderr).error.code, 'invalid_target');
});

test('an uncommitted source tree needs --allow-dirty and is recorded', async () => {
  const source = await fakeSource({ 'package.json': '{}\n', 'bin/cide.mjs': '// bin\n' });
  const target = join(await mkdtemp(join(tmpdir(), 'cide-install-dst-')), 'copy');
  try {
    execFileSync('git', ['init', '-q'], { cwd: source });
    execFileSync('git', ['add', '.'], { cwd: source });
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t',
      'commit', '-qm', 'source'], { cwd: source });
    await writeFile(join(source, 'bin', 'cide.mjs'), '// local edit\n');

    const refused = install(['--source', source, '--target', target,
      '--skip-install', '--no-link']);
    assert.notEqual(refused.status, 0);
    assert.equal(JSON.parse(refused.stderr).error.code, 'dirty_source');
    assert.equal(existsSync(target), false);

    const allowed = install(['--source', source, '--target', target,
      '--allow-dirty', '--skip-install', '--no-link']);
    assert.equal(allowed.status, 0, allowed.stderr);
    const marker = JSON.parse(await readFile(join(target, '.cide-source.json'), 'utf8'));
    assert.equal(marker.dirty, true);
  } finally {
    await rm(source, { recursive: true, force: true });
    await rm(join(target, '..'), { recursive: true, force: true });
  }
});

test('a synced copy reports its own install path and revision', async () => {
  const target = join(await mkdtemp(join(tmpdir(), 'cide-install-dst-')), 'copy');
  try {
    // The development tree this test runs from may itself be mid-edit; the copy is what
    // matters here, so an explicit dirty allowance keeps the case about doctor's output.
    const result = install(['--target', target, '--allow-dirty', '--skip-install', '--no-link']);
    assert.equal(result.status, 0, result.stderr);
    const doctor = spawnSync(process.execPath, [join(target, 'bin', 'cide.mjs'), 'doctor'], {
      encoding: 'utf8',
    });
    assert.equal(doctor.status, 0, doctor.stderr);
    const data = JSON.parse(doctor.stdout).data;
    assert.equal(await realpath(data.installPath), await realpath(target));
    assert.equal(typeof data.sourceRevision, 'string');
    assert.equal(data.sourceRevision.length >= 7, true);
  } finally {
    await rm(join(target, '..'), { recursive: true, force: true });
  }
});

test('the real tree carries the sync entry point', async () => {
  const manifest = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'));
  assert.equal(manifest.scripts['install:local'], 'node scripts/install-local.mjs');
});

test('a source without git records an unknown revision instead of a clean one', async () => {
  const source = await fakeSource({ 'package.json': '{}\n', 'bin/cide.mjs': '// bin\n' });
  const target = join(await mkdtemp(join(tmpdir(), 'cide-install-dst-')), 'copy');
  try {
    const result = install(['--source', source, '--target', target,
      '--skip-install', '--no-link']);
    assert.equal(result.status, 0, result.stderr);
    const marker = JSON.parse(await readFile(join(target, '.cide-source.json'), 'utf8'));
    assert.equal(marker.revision, null);
    assert.equal(marker.dirty, null);
  } finally {
    await rm(source, { recursive: true, force: true });
    await rm(join(target, '..'), { recursive: true, force: true });
  }
});

test('--install-skill links the skill source and links it where the agent looks', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-install-skill-'));
  const target = join(directory, 'copy');
  const skillTarget = join(directory, 'magpie', 'skills', 'cide');
  const linkPath = join(directory, 'alma', 'skills', 'cide');
  try {
    const result = install(['--target', target, '--skip-install', '--no-link',
      '--allow-dirty', '--install-skill', '--skill-target', skillTarget,
      '--link-path', linkPath]);
    assert.equal(result.status, 0, result.stderr);
    const data = JSON.parse(result.stdout).data;
    assert.deepEqual(data.skill, { target: skillTarget, link: linkPath });
    assert.equal(existsSync(join(skillTarget, 'SKILL.md')), true);
    // The library target stays a link back to the source, so magpie's registered folder stays the
    // only copy and skill/ edits reach agents without reinstalling.
    assert.equal((await lstat(skillTarget)).isSymbolicLink(), true);
    assert.equal(await realpath(skillTarget), await realpath(join(packageRoot, 'skill')));
    assert.equal((await lstat(linkPath)).isSymbolicLink(), true);
    assert.equal(await readlink(linkPath), skillTarget);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

async function skillFixture(t) {
  const source = await fakeSource({ 'package.json': '{}\n', 'skill/SKILL.md': 'skill\n' });
  const directory = await mkdtemp(join(tmpdir(), 'cide-install-skill-'));
  t.after(async () => {
    await rm(source, { recursive: true, force: true });
    await rm(directory, { recursive: true, force: true });
  });
  const target = join(directory, 'copy');
  const skillTarget = join(directory, 'magpie', 'cide');
  const linkPath = join(directory, 'alma', 'cide');
  await mkdir(join(skillTarget, '..'));
  await mkdir(join(linkPath, '..'));
  return { source, directory, target, skillTarget, linkPath };
}

function installSkill({ source, target, skillTarget, linkPath }) {
  return install(['--source', source, '--target', target, '--skip-install', '--no-link',
    '--install-skill', '--skill-target', skillTarget, '--link-path', linkPath]);
}

function assertSkillConflict(result, path) {
  assert.equal(result.status, 1, result.stdout);
  const { error } = JSON.parse(result.stderr);
  assert.equal(error.code, 'skill_path_conflict');
  assert.ok(error.message.includes(path), error.message);
}

test('--install-skill preserves expected symlinks on a repeat install', async (t) => {
  const fixture = await skillFixture(t);
  const { source, skillTarget, linkPath } = fixture;
  const sourceAlias = join(fixture.directory, 'source-alias');
  await symlink(source, sourceAlias);
  await symlink('../source-alias/skill', skillTarget);
  await symlink('../magpie/cide', linkPath);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const result = installSkill(fixture);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(await readlink(skillTarget), '../source-alias/skill');
    assert.equal(await readlink(linkPath), '../magpie/cide');
  }
});

test('--install-skill refuses conflicts at either path before writing the runtime', async (t) => {
  for (const location of ['skillTarget', 'linkPath']) {
    for (const kind of ['file', 'directory', 'foreign symlink', 'dangling symlink']) {
      await t.test(`${kind} at ${location}`, async (t) => {
        const fixture = await skillFixture(t);
        const occupied = fixture[location];
        const other = location === 'skillTarget' ? fixture.linkPath : fixture.skillTarget;
        const foreign = join(fixture.directory, 'other');
        if (kind === 'file') await writeFile(occupied, 'keep me');
        if (kind === 'directory') {
          await mkdir(occupied);
          await writeFile(join(occupied, 'marker'), 'keep me');
        }
        if (kind === 'foreign symlink') await writeFile(foreign, 'keep me');
        if (kind.endsWith('symlink')) await symlink(foreign, occupied);

        assertSkillConflict(installSkill(fixture), occupied);
        assert.equal(existsSync(fixture.target), false);
        assert.equal(existsSync(other), false);
        if (kind === 'file') assert.equal(await readFile(occupied, 'utf8'), 'keep me');
        if (kind === 'directory') assert.equal(await readFile(join(occupied, 'marker'), 'utf8'), 'keep me');
        if (kind.endsWith('symlink')) assert.equal(await readlink(occupied), foreign);
        if (kind === 'foreign symlink') assert.equal(await readFile(foreign, 'utf8'), 'keep me');
      });
    }
  }
});

test('--install-skill refuses aliased or nested paths before writing the runtime', async (t) => {
  const fixture = await skillFixture(t);
  const alias = join(fixture.directory, 'alias');
  await symlink(join(fixture.skillTarget, '..'), alias);
  const aliased = join(alias, 'cide');
  for (const linkPath of [aliased, join(fixture.skillTarget, 'nested'), join(fixture.target, 'skill')]) {
    assertSkillConflict(installSkill({ ...fixture, linkPath }), linkPath);
    assert.equal(existsSync(fixture.target), false);
    assert.equal(existsSync(fixture.skillTarget), false);
  }
});

test('--install-skill preserves paths occupied after preflight', async (t) => {
  const fixture = await skillFixture(t);
  const { source, skillTarget } = fixture;
  await mkdir(join(source, 'bin'));
  await writeFile(join(source, 'bin', 'cide.mjs'), `
    import { writeFileSync } from 'node:fs';
    writeFileSync(${JSON.stringify(skillTarget)}, 'arrived after preflight', { flag: 'wx' });
    console.log('{}');
  `);

  assertSkillConflict(installSkill(fixture), skillTarget);
  assert.equal(await readFile(skillTarget, 'utf8'), 'arrived after preflight');
  assert.equal(existsSync(fixture.linkPath), false);
});

test('--install-skill refuses parent aliases introduced after preflight', async (t) => {
  const fixture = await skillFixture(t);
  const { directory, source } = fixture;
  const parent = join(directory, 'pending');
  const skillSource = join(source, 'skill');
  await mkdir(join(source, 'bin'));
  await writeFile(join(source, 'bin', 'cide.mjs'), `
    import { symlinkSync } from 'node:fs';
    symlinkSync(${JSON.stringify(skillSource)}, ${JSON.stringify(parent)});
    console.log('{}');
  `);

  const linkPath = join(parent, 'cide');
  assertSkillConflict(installSkill({ ...fixture, linkPath }), linkPath);
  assert.equal(await readlink(parent), skillSource);
  assert.equal(existsSync(join(skillSource, 'cide')), false);
});
