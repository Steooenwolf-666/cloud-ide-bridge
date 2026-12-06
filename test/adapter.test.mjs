import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import customSsoExample from '../adapters/custom-sso-example.mjs';
import genericCodeserver from '../adapters/generic-codeserver.mjs';
import { loadAdapter, REQUIRED_ADAPTER_METHODS } from '../src/adapter.mjs';
import { readConfig } from '../src/config.mjs';

test('built-in adapters implement all required interface methods', async () => {
  for (const name of ['generic-codeserver', 'custom-sso-example']) {
    const adapter = await loadAdapter(name);
    for (const method of REQUIRED_ADAPTER_METHODS) {
      assert.equal(typeof adapter[method], 'function', `${name} missing ${method}`);
    }
  }
});

test('generic-codeserver builds and verifies task URLs with folder and cide_owner', () => {
  const url = genericCodeserver.buildTaskUrl('https://ide.example.com/', '/workspace/app', 'own-42');
  const parsed = new URL(url);
  assert.equal(parsed.searchParams.get('folder'), '/workspace/app');
  assert.equal(parsed.searchParams.get('cide_owner'), 'own-42');

  assert.equal(genericCodeserver.verifyTargetUrl(url, '/workspace/app', 'own-42'), true);
  assert.equal(genericCodeserver.verifyTargetUrl(url, '/workspace/other', 'own-42'), false);
  assert.equal(genericCodeserver.verifyTargetUrl(url, '/workspace/app', 'wrong-owner'), false);
});

test('generic-codeserver verifies frame origins against entryUrl and allowedOrigins', () => {
  const config = {
    entryUrl: 'https://ide.example.com/',
    allowedOrigins: ['https://ide.example.com', 'https://cdn.example.com'],
  };
  assert.equal(genericCodeserver.verifyFrameOrigin('https://ide.example.com/?folder=/workspace', config), true);
  assert.equal(genericCodeserver.verifyFrameOrigin('https://cdn.example.com/frame', config), true);
  assert.equal(genericCodeserver.verifyFrameOrigin('https://evil.example.com/frame', config), false);
  assert.equal(genericCodeserver.isWorkbenchFrame({ state: { workbench: true } }), true);
  assert.equal(genericCodeserver.isWorkbenchFrame({ state: { workbench: false } }), false);
});

test('generic-codeserver supports constrained wildcard origins in validateEntryUrl and verifyFrameOrigin', () => {
  const config = {
    entryUrl: 'https://pod-1.example.com/?folder=/workspace',
    allowedOrigins: ['https://*.example.com', 'https://*.example.com:8443', 'https://sso.example.org'],
  };

  assert.equal(genericCodeserver.validateEntryUrl(config.entryUrl, config), 'https://pod-1.example.com/?folder=/workspace');
  assert.throws(() => genericCodeserver.validateEntryUrl('https://example.com/', config), /allowedOrigins/);

  assert.equal(genericCodeserver.verifyFrameOrigin('https://a.example.com/frame', config), true);
  assert.equal(genericCodeserver.verifyFrameOrigin('https://a.b.example.com/frame', config), true);
  assert.equal(genericCodeserver.verifyFrameOrigin('https://a.example.com:8443/frame', config), true);
  assert.equal(genericCodeserver.verifyFrameOrigin('https://sso.example.org/auth', config), true);

  assert.equal(genericCodeserver.verifyFrameOrigin('https://example.com/frame', config), false);
  assert.equal(genericCodeserver.verifyFrameOrigin('https://badexample.com/frame', config), false);
  assert.equal(genericCodeserver.verifyFrameOrigin('http://a.example.com/frame', config), false);
  assert.equal(genericCodeserver.verifyFrameOrigin('https://a.example.com:9443/frame', config), false);
  assert.equal(genericCodeserver.verifyFrameOrigin('https://a.example.com/frame', {
    allowedOrigins: ['https://*.example.com:8443'],
  }), false);
  assert.equal(genericCodeserver.verifyFrameOrigin('https://foo.com/frame', {
    allowedOrigins: ['https://*.com', 'https://*', '*'],
  }), false);

  assert.equal(genericCodeserver.verifyFrameOrigin('https://a.example.com/frame', {
    allowedOrigins: ['https://*.example.com:443'],
  }), true);
  assert.equal(genericCodeserver.verifyFrameOrigin('https://a.example.com:443/frame', {
    allowedOrigins: ['https://*.example.com:443'],
  }), true);
  assert.equal(genericCodeserver.verifyFrameOrigin('http://a.example.com/frame', {
    allowedOrigins: ['http://*.example.com:80'],
  }), true);
  assert.equal(genericCodeserver.verifyFrameOrigin('https://A.Example.COM/frame', {
    allowedOrigins: ['https://*.Example.COM'],
  }), true);
  assert.equal(genericCodeserver.verifyFrameOrigin('https://a.example.com/frame', {
    allowedOrigins: ['https://*.example.com/'],
  }), false);
});

test('generic-codeserver advanceLoginSurface is a safe no-op', async () => {
  assert.equal(await genericCodeserver.advanceLoginSurface({}), null);
});

test('custom-sso-example advanceLoginSurface confirms dialog or switches QR tab', async () => {
  const clicked = [];
  const result = await customSsoExample.advanceLoginSurface({ id: 'fake-frame' }, {
    clickInFrame: async (_frame, _fn, label) => {
      clicked.push(label);
      return label === 'sso dialog confirm' ? 'Confirm' : null;
    },
  });
  assert.deepEqual(result, { action: 'dialog_confirm', label: 'Confirm' });
  assert.deepEqual(clicked, ['sso dialog confirm']);
});

test('loadAdapter loads an external .mjs adapter module relative to configPath', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-adapter-test-'));
  try {
    const adapterFile = join(directory, 'my-adapter.mjs');
    await writeFile(adapterFile, `
      export default {
        validateEntryUrl: url => url,
        buildTaskUrl: (entryUrl, root, owner) => entryUrl + '?folder=' + root + '&cide_owner=' + owner,
        verifyTargetUrl: () => true,
        isWorkbenchFrame: frame => Boolean(frame?.state?.workbench),
        verifyFrameOrigin: () => true,
        classifyPortalState: () => ({ kind: 'workbench', evidence: {} }),
        advanceLoginSurface: async () => null,
      };
    `);
    const configPath = join(directory, 'config.json');
    await writeFile(configPath, JSON.stringify({
      version: 1,
      adapter: './my-adapter.mjs',
      entryUrl: 'https://custom.example.com/ide',
      profiles: [{ id: 'one', path: join(directory, 'cloud-ide-bridge-one') }],
    }));
    const loaded = await readConfig(configPath);
    assert.equal(loaded.adapter, './my-adapter.mjs');
    const adapter = await loadAdapter(loaded.adapter, { baseDir: directory });
    assert.equal(adapter.validateEntryUrl('https://custom.example.com/ide'), 'https://custom.example.com/ide');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('loadAdapter rejects modules missing required methods', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-adapter-bad-'));
  try {
    const badFile = join(directory, 'bad.mjs');
    await writeFile(badFile, 'export default { validateEntryUrl: x => x };\n');
    await assert.rejects(loadAdapter(badFile), /missing required method/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
