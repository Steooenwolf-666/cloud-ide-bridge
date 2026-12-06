import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const cideRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const extensionRoot = join(cideRoot, 'extension');
const licensePath = 'extension/LICENSE.txt';
const packageJson = JSON.parse(await readFile(join(extensionRoot, 'package.json'), 'utf8'));
const output = resolve(
  process.argv[2] ?? join(cideRoot, 'dist', `${packageJson.publisher}.${packageJson.name}-${packageJson.version}.vsix`),
);
const staging = await mkdtemp(join(tmpdir(), 'cide-transfer-bridge-'));
const archiveTimestamp = new Date('1980-01-01T00:00:00.000Z');

function run(command, args, options = {}) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(command, args, { stdio: 'inherit', ...options });
    child.once('error', reject);
    child.once('exit', code => {
      if (code === 0) resolveRun();
      else reject(new Error(`${command} exited ${code}`));
    });
  });
}

async function normalizeTimestamps(path) {
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const entryPath = join(path, entry.name);
    if (entry.isDirectory()) {
      await normalizeTimestamps(entryPath);
    }
    await utimes(entryPath, archiveTimestamp, archiveTimestamp);
  }
  await utimes(path, archiveTimestamp, archiveTimestamp);
}

try {
  await mkdir(join(staging, 'extension'), { recursive: true });
  await cp(extensionRoot, join(staging, 'extension'), {
    recursive: true,
    filter: source => basename(source) !== 'node_modules',
  });
  await cp(join(cideRoot, 'LICENSE'), join(staging, licensePath));
  await writeFile(join(staging, '[Content_Types].xml'), `<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="json" ContentType="application/json"/>
  <Default Extension="js" ContentType="application/javascript"/>
  <Default Extension="md" ContentType="text/markdown"/>
  <Default Extension="txt" ContentType="text/plain"/>
  <Default Extension="vsixmanifest" ContentType="text/xml"/>
</Types>
`);
  await writeFile(join(staging, 'extension.vsixmanifest'), `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011">
  <Metadata>
    <Identity Language="en-US" Id="${packageJson.name}" Version="${packageJson.version}"
      Publisher="${packageJson.publisher}"/>
    <DisplayName>${packageJson.displayName}</DisplayName>
    <Description xml:space="preserve">${packageJson.description}</Description>
    <Tags>cide,transfer</Tags>
    <Categories>Other</Categories>
    <GalleryFlags>Public</GalleryFlags>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="${packageJson.engines.vscode}"/>
    </Properties>
    <License>${licensePath}</License>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code"/>
  </Installation>
  <Dependencies/>
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json"
      Addressable="true"/>
    <Asset Type="Microsoft.VisualStudio.Services.Content.License" Path="${licensePath}"
      Addressable="true"/>
  </Assets>
</PackageManifest>
`);
  await normalizeTimestamps(staging);
  await mkdir(dirname(output), { recursive: true });
  await rm(output, { force: true });
  await run('zip', ['-X', '-q', '-r', output, '.'], {
    cwd: staging,
    env: { ...process.env, TZ: 'UTC' },
  });
  const info = await stat(output);
  if (info.size > 24 * 1024) {
    throw new Error(`VSIX is ${info.size} bytes; automatic bootstrap limit is 24576 bytes`);
  }
  process.stdout.write(`${JSON.stringify({
    ok: true,
    data: {
      status: 'built',
      output,
      bytes: info.size,
      sha256: createHash('sha256').update(await readFile(output)).digest('hex'),
    },
  })}\n`);
} finally {
  await rm(staging, { recursive: true, force: true });
}
