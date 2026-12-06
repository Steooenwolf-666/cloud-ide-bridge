import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cliCallSucceeded } from '../scripts/validation/observe.mjs';

test('CLI control-plane success rejects a timed-out parsed success receipt', () => {
  const call = {
    exitCode: 0,
    reply: {
      ok: true,
      data: { taskId: 'task-a', status: 'closed' },
    },
    timedOut: true,
    adapterFailure: {
      kind: 'timeout',
      message: 'close timed out after a parsed reply',
      processStarted: true,
    },
  };

  assert.equal(cliCallSucceeded(call), false);
  assert.equal(cliCallSucceeded({
    exitCode: 0,
    reply: { ok: true },
    adapterFailure: null,
  }), true);
});

test('CLI control-plane success rejects a timed-out parsed task status snapshot', () => {
  const call = {
    exitCode: 0,
    reply: {
      ok: true,
      data: {
        tasks: [{ taskId: 'task-a', bridgeInstanceId: 'bridge-a' }],
      },
    },
    timedOut: true,
    adapterFailure: {
      kind: 'timeout',
      message: 'status timed out after a parsed reply',
      processStarted: true,
    },
  };

  assert.equal(cliCallSucceeded(call), false);
  assert.equal(cliCallSucceeded({
    ...call,
    timedOut: false,
    adapterFailure: null,
  }), true);
});

test('CLI control-plane success requires exit zero and an ok reply', () => {
  assert.equal(cliCallSucceeded(null), false);
  assert.equal(cliCallSucceeded({ exitCode: 0, reply: null }), false);
  assert.equal(cliCallSucceeded({ exitCode: 5, reply: { ok: true } }), false);
  assert.equal(cliCallSucceeded({ exitCode: 0, reply: { ok: false } }), false);
});
