import assert from 'node:assert/strict';
import { test } from 'node:test';
import { displacedApp } from '../src/browser-launch.mjs';

// `open -g` alone does not hold: macOS still activated the launched Chrome in the run that
// motivated this. The restore is therefore a decision, and it is the decision that is tested
// here — the launch only ever gives the screen back to an app the browser displaced.

test('a browser that is frontmost after launch gets the previous app restored', () => {
  assert.equal(displacedApp({
    focusedBefore: 'Antigravity',
    frontmostNow: 'Google Chrome',
    browserApp: 'Google Chrome',
  }), 'Antigravity');
});

test('a human who switched to another app during the launch is never yanked back', () => {
  assert.equal(displacedApp({
    focusedBefore: 'Antigravity',
    frontmostNow: 'Finder',
    browserApp: 'Google Chrome',
  }), null);
});

test('an unreadable frontmost app is not a reason to move the screen', () => {
  assert.equal(displacedApp({
    focusedBefore: 'Antigravity',
    frontmostNow: null,
    browserApp: 'Google Chrome',
  }), null);
  assert.equal(displacedApp({
    focusedBefore: null,
    frontmostNow: 'Google Chrome',
    browserApp: 'Google Chrome',
  }), null);
});

test('a browser that already had the screen is not something to restore', () => {
  assert.equal(displacedApp({
    focusedBefore: 'Google Chrome',
    frontmostNow: 'Google Chrome',
    browserApp: 'Google Chrome',
  }), null);
});

test('the restore follows the browser this profile actually launches', () => {
  assert.equal(displacedApp({
    focusedBefore: 'iTerm2',
    frontmostNow: 'Chromium',
    browserApp: 'Chromium',
  }), 'iTerm2');
  // Chrome coming up is not this profile's browser, so its arrival is not ours to undo.
  assert.equal(displacedApp({
    focusedBefore: 'iTerm2',
    frontmostNow: 'Google Chrome',
    browserApp: 'Chromium',
  }), null);
});
