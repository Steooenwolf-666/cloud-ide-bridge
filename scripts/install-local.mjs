#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { cp, lstat, mkdir, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { RUNTIME_ENTRIES } from './install-surface.mjs';

const defaultSource = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const defaultTarget = join(process.env.HOME ?? '', '.local', 'share', 'cide');

function fail(code, message) {
  process.stderr.write(`${JSON.stringify({ ok: false, error: { code, message } })}\n`);
  process.exit(1);
}

function git(sourceRoot, ...args) {
  const result = spawnSync('git', args, { cwd: sourceRoot, encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : null;
}

function inside(parent, child) {
  const base = parent.endsWith(sep) ? parent : `${parent}${sep}`;
  return child === parent || child.startsWith(base);
}

function overlaps(left, right) {
  return inside(left, right) || inside(right, left);
}

async function canonicalPath(path) {
  try {
    return await realpath(path);
  } catch (error) {
    if (error.code !== 'ENOENT' || dirname(path) === path) throw error;
    const entry = await lstat(path).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (entry) throw error;
    return join(await canonicalPath(dirname(path)), basename(path));
  }
}

async function canonicalEntry(path) {
  return join(await canonicalPath(dirname(path)), basename(path));
}

async function hasSkillLink(path, destination) {
  const entry = await canonicalEntry(path);
  let link;
  try {
    link = await readlink(path);
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    if (error.code !== 'EINVAL') throw error;
  }
  // Resolve parent aliases without following the final link. Alma must point at Magpie's entry.
  const direct = link && (isAbsolute(link) ? link : `${dirname(entry)}${sep}${link}`);
  if (direct && await canonicalEntry(direct) === await canonicalEntry(destination)) return true;
  fail('skill_path_conflict', `refusing to replace ${path}; expected a symlink to ${destination}`);
}

async function preflightSkillLinks(skill, skillSource, target, installDependencies) {
  try {
    const paths = [skill.target, skill.link];
    const [library, agent] = await Promise.all(paths.map(canonicalEntry));
    if (overlaps(skill.target, skill.link) || overlaps(library, agent)) {
      fail('skill_path_conflict', `skill paths overlap: ${skill.target} and ${skill.link}`);
    }

    const source = await realpath(skillSource);
    const runtime = await canonicalPath(target);
    const runtimeEntries = [...RUNTIME_ENTRIES, '.cide-source.json'];
    if (installDependencies) runtimeEntries.push('node_modules');
    const links = [
      { path: skill.target, destination: skillSource, entry: library },
      { path: skill.link, destination: skill.target, entry: agent },
    ];
    for (const { path, destination, entry } of links) {
      if (overlaps(entry, source) || inside(path, target) || inside(entry, runtime) ||
          runtimeEntries.some((name) => overlaps(path, join(target, name)) ||
            overlaps(entry, join(runtime, name)))) {
        fail('skill_path_conflict', `skill path overlaps the skill source or runtime copy: ${path}`);
      }
      await hasSkillLink(path, destination);
    }
    return links;
  } catch (error) {
    fail('skill_path_conflict', `cannot check skill paths: ${error.message}`);
  }
}

async function createSkillLink({ path, destination, entry }) {
  try {
    if (await canonicalEntry(path) !== entry) {
      fail('skill_path_conflict', `skill path changed after preflight: ${path}`);
    }
    await mkdir(dirname(entry), { recursive: true });
    await symlink(destination, entry).catch(async (error) => {
      if (error.code !== 'EEXIST' || !await hasSkillLink(path, destination)) throw error;
    });
  } catch (error) {
    fail('skill_path_conflict', `cannot link ${path} to ${destination}: ${error.message}`);
  }
}

function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, stdio: 'inherit' });
  if (result.status !== 0) fail('command_failed', `${command} ${args.join(' ')} failed in ${cwd}`);
}

async function main() {
  const { values } = parseArgs({
    options: {
      source: { type: 'string' },
      target: { type: 'string' },
      'skill-target': { type: 'string' },
      'link-path': { type: 'string' },
      'install-skill': { type: 'boolean' },
      'allow-dirty': { type: 'boolean' },
      'no-link': { type: 'boolean' },
      'skip-install': { type: 'boolean' },
    },
  });

  const sourceRoot = resolve(values.source ?? defaultSource);
  const requestedTarget = resolve(values.target ?? defaultTarget);
  if (!existsSync(join(sourceRoot, 'package.json'))) {
    fail('invalid_source', `no package.json at ${sourceRoot}`);
  }
  const source = await realpath(sourceRoot);
  const target = await canonicalPath(requestedTarget).catch(error =>
    fail('invalid_target', `cannot resolve install target: ${error.message}`));
  if (inside(source, target)) {
    fail('invalid_target', `refusing to install inside the source tree: ${target}`);
  }
  if (inside(target, source)) {
    fail('invalid_target', `refusing a target that contains the source tree: ${target}`);
  }

  // A source that is not a git checkout has an unknown revision and an unknown dirty state;
  // reporting "clean" there would be an invented fact.
  const insideGit = git(sourceRoot, 'rev-parse', '--is-inside-work-tree') === 'true';
  const status = insideGit ? git(sourceRoot, 'status', '--porcelain') : null;
  const revision = insideGit ? git(sourceRoot, 'rev-parse', 'HEAD') : null;
  const dirty = insideGit ? Boolean(status) : null;
  if (dirty === true && !values['allow-dirty']) {
    fail('dirty_source', 'source tree has uncommitted changes; commit them or pass --allow-dirty');
  }

  let skill = null;
  let skillLinks = [];
  const skillSource = join(sourceRoot, 'skill');
  if (values['install-skill']) {
    if (!existsSync(skillSource)) fail('invalid_source', `no skill/ directory at ${sourceRoot}`);
    skill = {
      target: resolve(values['skill-target'] ??
        join(process.env.HOME ?? '', '.config', 'magpie', 'library', 'skills', 'cide')),
      link: resolve(values['link-path'] ??
        join(process.env.HOME ?? '', '.config', 'alma', 'skills', 'cide')),
    };
    skillLinks = await preflightSkillLinks(skill, skillSource, target, !values['skip-install']);
  }

  await mkdir(target, { recursive: true, mode: 0o755 });
  for (const entry of RUNTIME_ENTRIES) {
    const from = join(sourceRoot, entry);
    if (!existsSync(from)) continue;
    const to = join(target, entry);
    await rm(to, { recursive: true, force: true });
    await cp(from, to, { recursive: true, preserveTimestamps: true });
  }
  await writeFile(
    join(target, '.cide-source.json'),
    `${JSON.stringify({
      source: sourceRoot,
      revision,
      dirty,
      installedAt: new Date().toISOString(),
    }, null, 2)}\n`,
    { mode: 0o644 },
  );

  if (!values['skip-install']) run('npm', ['ci'], target);
  if (!values['no-link']) run('npm', ['link'], target);

  let doctor = null;
  if (existsSync(join(target, 'bin', 'cide.mjs'))) {
    const result = spawnSync(process.execPath, [join(target, 'bin', 'cide.mjs'), 'doctor'], {
      cwd: target,
      encoding: 'utf8',
    });
    if (result.status !== 0) {
      fail('doctor_failed', `the installed copy failed to start: ${result.stderr || result.stdout}`);
    }
    try {
      doctor = JSON.parse(result.stdout).data ?? null;
    } catch {
      // A copy without a doctor verb still synced; report the target without its diagnostics.
      doctor = null;
    }
  }
  // Magpie's registered skill stays linked to the source so edits reach Alma.
  for (const link of skillLinks) await createSkillLink(link);

  process.stdout.write(`${JSON.stringify({
    ok: true,
    data: {
      target: requestedTarget,
      installPath: doctor?.installPath ?? null,
      sourceRevision: doctor?.sourceRevision ?? revision,
      defaultRoot: doctor?.defaultRoot ?? null,
      maxActiveTasks: doctor?.maxActiveTasks ?? null,
      linked: !values['no-link'],
      skill,
    },
  }, null, 2)}\n`);
}

await main();
