import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CAPTURE_FIRST_MS, CAPTURE_RETRY_MS, captureViewport } from '../src/puppeteer-driver.mjs';

// No Chrome, no network: a page stub answers Page.captureScreenshot on cue, so what is asserted
// here is the order and the budget — the capture itself is proven by the launch probe.
function stubPage(answers) {
  const events = [];
  let index = 0;
  const page = {
    events,
    isClosed: () => false,
    createCDPSession: async () => ({
      send: async (method, params) => {
        assert.equal(method, 'Page.captureScreenshot');
        // The default surface is the only one that works on this configuration.
        assert.equal(params.fromSurface, undefined);
        events.push(`capture:${index}`);
        const answer = answers[Math.min(index, answers.length - 1)];
        index += 1;
        return answer(params);
      },
      detach: async () => {},
    }),
  };
  return page;
}

const shot = text => () => ({ data: Buffer.from(text).toString('base64') });
const boom = () => {
  throw new Error('Unable to capture screenshot');
};
const parked = () => new Promise(() => {});

async function loginDir(t) {
  const directory = await mkdtemp(join(tmpdir(), 'cide-capture-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return join(directory, 'login');
}

function activationLog(page) {
  const calls = [];
  const activate = async () => {
    page.events.push('activate');
    calls.push('activate');
  };
  return { activate, calls };
}

test('a capture that works never raises the browser', async t => {
  const page = stubPage([shot('first')]);
  const { activate, calls } = activationLog(page);
  const path = await captureViewport(page, await loginDir(t), activate);

  assert.deepEqual(page.events, ['capture:0']);
  assert.deepEqual(calls, []);
  assert.equal(await readFile(path, 'utf8'), 'first');
});

test('a capture that fails raises the browser once and returns the retry', async t => {
  const page = stubPage([boom, shot('second')]);
  const { activate, calls } = activationLog(page);
  const path = await captureViewport(page, await loginDir(t), activate);

  assert.deepEqual(page.events, ['capture:0', 'activate', 'capture:1']);
  assert.equal(calls.length, 1);
  assert.equal(await readFile(path, 'utf8'), 'second');
});

test('two failed captures return no screenshot and never throw', async t => {
  const page = stubPage([boom, boom]);
  const { activate, calls } = activationLog(page);
  const directory = await loginDir(t);

  assert.equal(await captureViewport(page, directory, activate), null);
  assert.deepEqual(page.events, ['capture:0', 'activate', 'capture:1']);
  assert.equal(calls.length, 1);
  // The refusal this screenshot was meant to illustrate is not replaced by a file.
  await assert.rejects(readdir(directory));
});

test('a capture that never settles is abandoned on the short budget, then retried', async t => {
  const page = stubPage([parked, shot('after-wait')]);
  const { activate, calls } = activationLog(page);
  const started = performance.now();
  const path = await captureViewport(page, await loginDir(t), activate);
  const elapsed = performance.now() - started;

  assert.deepEqual(page.events, ['capture:0', 'activate', 'capture:1']);
  assert.equal(calls.length, 1);
  assert.equal(await readFile(path, 'utf8'), 'after-wait');
  // The parked renderer cost the short budget, not the retry's budget and not both.
  assert.ok(elapsed >= CAPTURE_FIRST_MS - 250, `gave up after ${elapsed}ms, too early`);
  assert.ok(elapsed < CAPTURE_FIRST_MS + 2_000, `took ${elapsed}ms, past its total budget`);
  assert.ok(elapsed < CAPTURE_FIRST_MS + CAPTURE_RETRY_MS);
});

test('a page with no login directory is not touched at all', async () => {
  const page = stubPage([shot('never')]);
  const { activate, calls } = activationLog(page);
  assert.equal(await captureViewport(page, null, activate), null);
  assert.deepEqual(page.events, []);
  assert.deepEqual(calls, []);
});
