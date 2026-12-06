import assert from 'node:assert/strict';
import { test } from 'node:test';
import customSsoExample from '../adapters/custom-sso-example.mjs';
import genericCodeserver from '../adapters/generic-codeserver.mjs';
import { classify, describe } from '../src/portal.mjs';

const frame = state => ({ url: state.href ?? '', state });

test('a workbench in any frame wins over everything else on the page', () => {
  const verdict = classify({
    frames: [
      frame({ href: 'https://portal/x', text: 'Sign in again', workbench: false, dialogOpen: true }),
      frame({ href: 'https://vscode/x', text: '', workbench: true, dialogOpen: false }),
    ],
  });
  assert.equal(verdict.kind, 'workbench');
});

test('generic-codeserver routes any non-workbench non-error non-blank page to login_required', () => {
  const verdict = classify({
    adapter: genericCodeserver,
    frames: [frame({
      href: 'https://ide.example.com/login',
      text: 'Please sign in to continue',
      workbench: false,
      dialogOpen: false,
    })],
  });
  assert.equal(verdict.kind, 'login_required');
  assert.match(describe(verdict.kind, verdict.evidence), /login/i);
});

test('custom-sso-example classifies an open session-expired dialog as sso_expired', () => {
  const verdict = classify({
    adapter: customSsoExample,
    frames: [frame({
      href: 'https://portal/x',
      text: 'Session expired. Re-login?',
      workbench: false,
      dialogOpen: true,
      dialogTitle: 'Session Expired',
      buttons: ['Confirm'],
    })],
  });
  assert.equal(verdict.kind, 'sso_expired');
  assert.match(describe(verdict.kind, verdict.evidence), /Session Expired/);
});

test('a portal that answers with an error page is named as one', () => {
  const verdict = classify({
    frames: [frame({
      href: 'https://portal/x',
      text: 'Error: <!doctype html>\n<html>…',
      workbench: false,
      dialogOpen: false,
    })],
  });
  assert.equal(verdict.kind, 'portal_error');
});

test('frames that answered nothing are a blank page, not a guess', () => {
  const verdict = classify({
    frames: [frame({ href: 'about:blank', text: '', workbench: false, dialogOpen: false })],
  });
  assert.equal(verdict.kind, 'blank');
});

test('a wedged renderer contributes no state and cannot fake a workbench', () => {
  const verdict = classify({
    frames: [{ url: 'https://portal/x', state: null, frame: {} }],
  });
  assert.equal(verdict.kind, 'blank');
  assert.equal(verdict.evidence.answered, 0);
});

test('custom-sso-example classifies a login page as sso_page', () => {
  const verdict = classify({
    adapter: customSsoExample,
    frames: [frame({
      href: 'https://sso.example.com/login?to=portal',
      text: 'Scan QR code to sign in',
      workbench: false,
      dialogOpen: false,
    })],
  });
  assert.equal(verdict.kind, 'sso_page');
});
