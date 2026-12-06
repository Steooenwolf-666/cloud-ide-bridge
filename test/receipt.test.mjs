import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  MAX_STRUCTURED_OUTPUT_CHARS, buildCommand, mergeTerminalSnapshots, readReceipt,
} from '../src/receipt.mjs';

test('one terminal submission carries a unique completion marker and encoded command', () => {
  const command = buildCommand({
    operationId: 'op-123',
    root: "/cloud/team's project",
    command: "printf 'hello\\n'\nexit 7\n",
  });
  assert.equal(command.includes('\n'), false);
  assert.match(command, /__CIDE_START_op-123__/);
  assert.match(command, /__CIDE_END_op-123__/);
  assert.match(command, /cHJpbnRmICdoZWxsb1xuJwpleGl0IDcK/);
  assert.match(command, /\/cloud\/team'\\''s project/);
});

test('receipt distinguishes waiting, unknown, bound completion, and wrong workspace', () => {
  const waiting = readReceipt('$ ', 'op-1');
  assert.equal(waiting.state, 'waiting');

  const started = readReceipt([
    '__CIDE_START_op-1__',
    '__CIDE_TTY_op-1__ /dev/pts/31',
    '__CIDE_PID_op-1__ 8101',
    '__CIDE_TIME_op-1__ 1760000000000000000',
    '__CIDE_CWD_op-1__ 0000000000000000000000000000000000000000',
  ].join('\n'), 'op-1', { expectedRoot: '/cloud/a', expectedTty: '/dev/pts/31', expectedPid: '8101' });
  assert.equal(started.state, 'workspace_mismatch');
  assert.equal(started.submitted, true);

  const complete = readReceipt([
    '__CIDE_START_op-1__',
    '__CIDE_TTY_op-1__ /dev/pts/31',
    '__CIDE_PID_op-1__ 8101',
    '__CIDE_TIME_op-1__ 1760000000000000000',
    '__CIDE_CWD_op-1__ 43fcca918e199e7bd79dea67b1a320847633b13c',
    'hello',
    '',
    '__CIDE_END_op-1__ 1760000001000000000 7',
  ].join('\r\n'), 'op-1', { expectedRoot: '/cloud/a', expectedTty: '/dev/pts/31', expectedPid: '8101' });
  assert.equal(complete.state, 'complete');
  assert.equal(complete.exitCode, 7);
  assert.equal(complete.output, 'hello\n');
  assert.equal(complete.identity.tty, '/dev/pts/31');
  assert.equal(complete.identity.pid, '8101');
});

test('receipt rejoins control markers wrapped by a narrow terminal without changing output', () => {
  const complete = readReceipt([
    '__CIDE_START_op-wrap',
    'ped__',
    '__CIDE_TTY_op-wrap',
    'ped__ /dev/pts/31',
    '__CIDE_PID_op-wrap',
    'ped__ 8101',
    '__CIDE_TIME_op-wrap',
    'ped__ 1760000000000000000',
    '__CIDE_CWD_op-wrap',
    'ped__ 43fcca918e199e7',
    'bd79dea67b1a320847633b13c',
    'first line',
    'second line',
    '__CIDE_END',
    '_op-wrap',
    'ped__ 176000000100000',
    '0000 0',
  ].join('\n'), 'op-wrapped', {
    expectedRoot: '/cloud/a',
    expectedTty: '/dev/pts/31',
    expectedPid: '8101',
  });
  assert.equal(complete.state, 'complete');
  assert.equal(complete.exitCode, 0);
  assert.equal(complete.output, 'first line\nsecond line');
});

test('structured receipts have a separate output limit from command display', () => {
  const operationId = 'op-limits';
  const snapshot = output => [
    '__CIDE_START_op-limits__',
    '__CIDE_TTY_op-limits__ /dev/pts/31',
    '__CIDE_PID_op-limits__ 8101',
    '__CIDE_TIME_op-limits__ 1760000000000000000',
    '__CIDE_CWD_op-limits__ 43fcca918e199e7bd79dea67b1a320847633b13c',
    output,
    '__CIDE_END_op-limits__ 1760000001000000000 0',
  ].join('\n');
  const output = 'prefix\n' + 'x'.repeat(130_000);
  const display = readReceipt(snapshot(output), operationId);
  assert.equal(display.state, 'complete');
  assert.equal(display.truncated, true);
  assert.equal(display.output, output.slice(-65_536));
  const options = { structuredReceipt: true };
  const structured = readReceipt(snapshot(output), operationId, options);
  assert.equal(structured.truncated, false);
  assert.equal(structured.output, output);
  const overflow = 'x'.repeat(MAX_STRUCTURED_OUTPUT_CHARS + 1);
  const capped = readReceipt(snapshot(overflow), operationId, options);
  assert.equal(capped.truncated, true);
  assert.equal(capped.output.length, MAX_STRUCTURED_OUTPUT_CHARS);
});

test('terminal snapshots preserve markers after they scroll out of the xterm viewport', () => {
  const first = [
    '$ command echo',
    '__CIDE_START_op-scroll__',
    '__CIDE_TTY_op-scroll__ /dev/pts/31',
    '__CIDE_PID_op-scroll__ 8101',
    '__CIDE_TIME_op-scroll__ 1760000000000000000',
    '__CIDE_CWD_op-scroll__ 43fcca918e199e7bd79dea67b1a320847633b13c',
  ].join('\n');
  const second = [
    '__CIDE_START_op-scroll__',
    '__CIDE_TTY_op-scroll__ /dev/pts/31',
    '__CIDE_PID_op-scroll__ 8101',
    '__CIDE_TIME_op-scroll__ 1760000000000000000',
    '__CIDE_CWD_op-scroll__ 43fcca918e199e7bd79dea67b1a320847633b13c',
    '__CIDE_FILE_START_op-scroll__',
  ].join('\n');
  const third = [
    '__CIDE_CWD_op-scroll__ 43fcca918e199e7bd79dea67b1a320847633b13c',
    '__CIDE_FILE_START_op-scroll__',
    'result',
    '__CIDE_END_op-scroll__ 1760000001000000000 0',
  ].join('\n');

  const observed = mergeTerminalSnapshots(
    mergeTerminalSnapshots(first, second),
    third,
  );
  const complete = readReceipt(observed, 'op-scroll', {
    expectedRoot: '/cloud/a',
    expectedTty: '/dev/pts/31',
    expectedPid: '8101',
  });
  assert.equal(complete.state, 'complete');
  assert.equal(complete.output, [
    '__CIDE_FILE_START_op-scroll__',
    'result',
  ].join('\n'));
});

test('terminal snapshots bridge a scrolling viewport whose partially rendered tail changes', () => {
  const observed = mergeTerminalSnapshots([
    'one',
    'two',
    'three',
    'partial',
  ].join('\n'), [
    'two',
    'three',
    'complete-next-line',
  ].join('\n'));
  assert.equal(observed, [
    'one',
    'two',
    'three',
    'complete-next-line',
  ].join('\n'));
});

test('receipt waits for complete control fields when tty, pid, and time wrap', () => {
  const complete = readReceipt([
    '__CIDE_START_op-fields__',
    '__CIDE_TTY_op-fields__ /d',
    'ev/pts/125',
    '__CIDE_PID_op-fields__ 16618',
    '37',
    '__CIDE_TIME_op-fields__ 179485',
    '1313945245450',
    '__CIDE_CWD_op-fields__',
    ' f5001851e6b61d943486c9d',
    '87911fc499540fe9c',
    'ok',
    '',
    '__CIDE_END_op-fields__ 1794851313950709968 0',
  ].join('\n'), 'op-fields', {
    expectedRoot: '/cloud/a',
    expectedTty: '/dev/pts/125',
    expectedPid: '1661837',
  });
  assert.equal(complete.state, 'workspace_mismatch');
  assert.equal(complete.identity.tty, '/dev/pts/125');
  assert.equal(complete.identity.pid, '1661837');
});

test('receipt does not infer terminal identity from an orphaned completion', () => {
  const orphaned = readReceipt([
    'tail of long output',
    '__CIDE_END_op-tail__ 1794851313950709968 0',
  ].join('\n'), 'op-tail', {
    expectedRoot: '/cloud/a',
    expectedTty: '/dev/pts/125',
    expectedPid: '1661837',
  });
  assert.equal(orphaned.state, 'waiting');
  assert.equal(orphaned.submitted, false);
});
