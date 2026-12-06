import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  buildTaskUrl,
  cloudRootsOverlap,
  DEFAULT_CLOUD_ROOT,
  parseCloudRoot,
  parseConfig,
  readConfig,
} from '../src/config.mjs';
import { createPuppeteerDriver } from '../src/puppeteer-driver.mjs';

const entryUrl = 'https://ide.example.com/?folder=%2Fworkspace%2Fcide-demo';

test('config accepts only dedicated CIDE profiles and derives task URLs', () => {
  const config = parseConfig({
    version: 1,
    entryUrl,
    profiles: [
      { id: 'one', path: '/tmp/cloud-ide-bridge-one' },
      { id: 'two', path: '/tmp/cloud-ide-bridge-two' },
    ],
  });
  assert.equal(config.profiles.length, 2);
  assert.equal(config.adapter, 'generic-codeserver');
  assert.deepEqual(config.allowedOrigins, ['https://ide.example.com']);
  const taskUrl = new URL(buildTaskUrl(config.entryUrl, '/workspace/cide-demo/lane-a', 'tok-1'));
  assert.equal(taskUrl.searchParams.get('folder'), '/workspace/cide-demo/lane-a');
  assert.equal(taskUrl.searchParams.get('cide_owner'), 'tok-1');
});

test('cloud roots canonicalize trailing slashes before overlap checks', () => {
  const parent = parseCloudRoot('/cloud/project/');
  assert.equal(parent, '/cloud/project');
  assert.equal(cloudRootsOverlap(parent, '/cloud/project/lane-b'), true);
});

test('config rejects profiles outside cloud-ide-bridge-* and invalid entry URLs', () => {
  assert.throws(() => parseConfig({
    version: 1,
    entryUrl,
    profiles: [{ id: 'old', path: '/Users/example/Library/Application Support/other/old' }],
  }), /cloud-ide-bridge-/);

  assert.throws(() => parseConfig({
    version: 1,
    entryUrl: 'ftp://ide.example.com/workspace',
    profiles: [{ id: 'one', path: '/tmp/cloud-ide-bridge-one' }],
  }), /http\(s\) URL/);

  assert.throws(() => parseConfig({
    version: 1,
    entryUrl,
    allowedOrigins: ['https://trusted.example.com'],
    profiles: [{ id: 'one', path: '/tmp/cloud-ide-bridge-one' }],
  }), /allowedOrigins/);
});

test('config applies defaults for absent fields', () => {
  const config = parseConfig({
    version: 1,
    entryUrl,
    profiles: [{ id: 'one', path: '/tmp/cloud-ide-bridge-one' }],
  });
  assert.equal(config.defaultRoot, DEFAULT_CLOUD_ROOT);
  assert.equal(config.defaultRoot, '/workspace');
  assert.equal(config.maxActiveTasks, 2);
  assert.equal(config.adapter, 'generic-codeserver');
});

test('config keeps an explicit canonical defaultRoot, allowedOrigins, and concurrent limit', () => {
  const config = parseConfig({
    version: 1,
    entryUrl,
    allowedOrigins: ['https://ide.example.com', 'https://sso.example.com'],
    defaultRoot: '/workspace/lane-a',
    maxActiveTasks: 4,
    profiles: [{ id: 'one', path: '/tmp/cloud-ide-bridge-one' }],
  });
  assert.equal(config.defaultRoot, '/workspace/lane-a');
  assert.equal(config.maxActiveTasks, 4);
  assert.deepEqual(config.allowedOrigins, ['https://ide.example.com', 'https://sso.example.com']);
});

test('config accepts valid constrained wildcard origins in allowedOrigins', () => {
  const config = parseConfig({
    version: 1,
    entryUrl: 'https://pod-1.example.com/?folder=%2Fworkspace%2Fcide-demo',
    allowedOrigins: [
      'https://*.example.com',
      'https://*.example.com:8443',
      'https://*.example.com:443',
      'http://*.example.com:80',
      'https://*.Example.COM',
      'https://sso.example.com',
    ],
    profiles: [{ id: 'one', path: '/tmp/cloud-ide-bridge-one' }],
  });
  assert.deepEqual(config.allowedOrigins, [
    'https://*.example.com',
    'https://*.example.com:8443',
    'https://*.example.com',
    'http://*.example.com',
    'https://*.example.com',
    'https://sso.example.com',
  ]);
});

test('config rejects overly broad or malformed wildcard patterns in allowedOrigins', () => {
  const invalidPatterns = [
    'https://*.com',
    'https://*',
    '*',
    'https://*.example.com/',
    'https://*.example.com:443/',
    'https://*.example.com/path',
    'https://*.example.com?q=1',
    'https://*.example.com#hash',
    'https://user:pass@*.example.com',
    'https://*.*.example.com',
    'https://foo*.example.com',
    'ftp://*.example.com',
  ];
  for (const pattern of invalidPatterns) {
    assert.throws(() => parseConfig({
      version: 1,
      entryUrl,
      allowedOrigins: [pattern],
      profiles: [{ id: 'one', path: '/tmp/cloud-ide-bridge-one' }],
    }), /invalid allowedOrigins|allowedOrigins entry/, pattern);
  }
});

test('config rejects a concurrent limit outside two to four', () => {
  for (const maxActiveTasks of [1, 5, 0, 2.5, '3', null]) {
    assert.throws(() => parseConfig({
      version: 1,
      entryUrl,
      maxActiveTasks,
      profiles: [{ id: 'one', path: '/tmp/cloud-ide-bridge-one' }],
    }), /maxActiveTasks must be an integer between 2 and 4/, String(maxActiveTasks));
  }
});

test('config rejects a defaultRoot that is not already canonical', () => {
  for (const defaultRoot of ['/workspace/', 'workspace', '../workspace',
    '/workspace/../workspace', '/', 42]) {
    assert.throws(() => parseConfig({
      version: 1,
      entryUrl,
      defaultRoot,
      profiles: [{ id: 'one', path: '/tmp/cloud-ide-bridge-one' }],
    }), /defaultRoot must be an absolute normalized cloud directory/, String(defaultRoot));
  }
});

test('readConfig rejects invalid settings as invalid_config', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-config-test-'));
  try {
    const configPath = join(directory, 'over-limit.json');
    await writeFile(configPath, JSON.stringify({
      version: 1,
      entryUrl,
      maxActiveTasks: 5,
      profiles: [{ id: 'one', path: join(directory, 'cloud-ide-bridge-one') }],
    }));
    await assert.rejects(readConfig(configPath), error => {
      assert.equal(error.code, 'invalid_config');
      assert.match(error.message, /maxActiveTasks must be an integer between 2 and 4/);
      return true;
    });

    const trailingRoot = join(directory, 'trailing-root.json');
    await writeFile(trailingRoot, JSON.stringify({
      version: 1,
      entryUrl,
      defaultRoot: '/workspace/',
      profiles: [{ id: 'one', path: join(directory, 'cloud-ide-bridge-one') }],
    }));
    await assert.rejects(readConfig(trailingRoot), error => {
      assert.equal(error.code, 'invalid_config');
      assert.match(error.message, /defaultRoot must be an absolute normalized cloud directory/);
      return true;
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('status reports an endpoint that never answers a probe as state_unknown', {
  timeout: 10_000,
}, async () => {
  const accepted = new Set();
  const server = createServer(socket => { accepted.add(socket); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  const endpoint = `ws://127.0.0.1:${port}/devtools/browser/half-dead`;
  const driver = createPuppeteerDriver({ entryUrl, endpoints: [endpoint] });
  try {
    const started = performance.now();
    const state = await driver.status();
    const elapsed = performance.now() - started;
    assert.equal(state.endpoints.length, 1);
    assert.equal(state.endpoints[0].status, 'state_unknown');
    assert.equal(state.endpoints[0].endpoint, endpoint);
    assert.deepEqual(state.endpoints[0].details, { endpoint, waitedMs: 1_500 });
    assert.ok(elapsed < 3_000, `status took ${Math.round(elapsed)}ms`);
  } finally {
    await driver.close();
    for (const socket of accepted) socket.destroy();
    server.close();
  }
});

test('status caps a stalled CDP upgrade instead of hanging on it', { timeout: 10_000 }, async () => {
  const accepted = new Set();
  const server = createHttpServer((request, response) => {
    if (request.url === '/json/version') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ Browser: 'Chrome/stalled', 'Protocol-Version': '1.3' }));
      return;
    }
    response.writeHead(404);
    response.end();
  });
  server.on('upgrade', (request, socket) => { accepted.add(socket); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  const endpoint = `ws://127.0.0.1:${port}/devtools/browser/stalled`;
  const driver = createPuppeteerDriver({ entryUrl, endpoints: [endpoint] });
  try {
    const started = performance.now();
    const state = await driver.status();
    const elapsed = performance.now() - started;
    assert.equal(state.endpoints.length, 1);
    assert.equal(state.endpoints[0].status, 'state_unknown');
    assert.equal(state.endpoints[0].endpoint, endpoint);
    assert.deepEqual(state.endpoints[0].details, { endpoint, waitedMs: 1_500 });
    assert.ok(elapsed < 3_000, `status took ${Math.round(elapsed)}ms`);
  } finally {
    await driver.close();
    for (const socket of accepted) socket.destroy();
    server.close();
  }
});

test('status reports a closed port as browser_disconnected', { timeout: 10_000 }, async () => {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  const endpoint = `ws://127.0.0.1:${port}/devtools/browser/closed`;
  const driver = createPuppeteerDriver({ entryUrl, endpoints: [endpoint] });
  try {
    const state = await driver.status();
    assert.equal(state.endpoints.length, 1);
    assert.equal(state.endpoints[0].status, 'browser_disconnected');
    assert.equal(state.endpoints[0].endpoint, endpoint);
    assert.equal(state.endpoints[0].details, undefined);
  } finally {
    await driver.close();
  }
});

test('status reports an unavailable profile as an endpoint failure', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-config-test-'));
  const configPath = join(directory, 'config.json');
  const driver = createPuppeteerDriver({ configPath });
  try {
    await writeFile(configPath, JSON.stringify({
      version: 1,
      entryUrl,
      profiles: [{ id: 'missing', path: join(directory, 'cloud-ide-bridge-missing') }],
    }));
    const state = await driver.status();
    assert.equal(state.endpoints.length, 1);
    assert.equal(state.endpoints[0].profileId, 'missing');
    assert.equal(state.endpoints[0].status, 'browser_disconnected');
    assert.deepEqual(state.tasks, []);
  } finally {
    await driver.close();
    await rm(directory, { recursive: true, force: true });
  }
});
