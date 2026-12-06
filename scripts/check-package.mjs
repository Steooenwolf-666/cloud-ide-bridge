import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const extension = JSON.parse(await readFile(join(root, 'extension/package.json'), 'utf8'));
const vsix = `dist/${extension.publisher}.${extension.name}-${extension.version}.vsix`;
const directory = await mkdtemp(join(tmpdir(), 'cide-pack-'));
try {
  const npm = process.env.npm_execpath;
  const packArgs = ['pack', '--json', '--pack-destination', directory];
  const output = npm
    ? execFileSync(process.execPath, [npm, ...packArgs], { cwd: root, encoding: 'utf8' })
    : execFileSync('npm', packArgs, { cwd: root, encoding: 'utf8' });
  const [packed] = JSON.parse(output);
  const paths = new Set(packed.files.map(file => file.path));
  for (const required of ['LICENSE', 'bin/cide.mjs', 'bin/cide-worker.mjs', vsix]) {
    assert.ok(paths.has(required), `package is missing ${required}`);
  }
  for (const path of paths) {
    assert.ok(!path.startsWith('.scratch/') && path !== '.pstack-herdr-models.json' &&
      path !== 'docs/VERIFICATION.md', `package contains local material: ${path}`);
  }
  assert.deepEqual([...paths].filter(path => path.endsWith('.vsix')), [vsix]);
  const archive = join(directory, packed.filename);
  assert.ok((await stat(archive)).size > 0);
  const license = await readFile(join(root, 'LICENSE'));
  assert.deepEqual(execFileSync('tar', ['-xOf', archive, 'package/LICENSE']), license);
  const vsixMember = `package/${vsix}`;
  execFileSync('tar', ['-xf', archive, '-C', directory, vsixMember]);
  const vsixPath = join(directory, vsixMember);
  const licensePath = 'extension/LICENSE.txt';
  assert.deepEqual(execFileSync('unzip', ['-p', vsixPath, licensePath]), license);
  const manifest = execFileSync('unzip', ['-p', vsixPath, 'extension.vsixmanifest'], { encoding: 'utf8' });
  assert.ok(manifest.includes(`<License>${licensePath}</License>`), 'VSIX manifest must link to its license');
  assert.ok(manifest.includes(`Type="Microsoft.VisualStudio.Services.Content.License" Path="${licensePath}"`),
    'VSIX manifest must declare the license asset');
  process.stdout.write(`${JSON.stringify({ ok: true, data: { archive: packed.filename, vsix } })}\n`);
} finally {
  await rm(directory, { recursive: true, force: true });
}
