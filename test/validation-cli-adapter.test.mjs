import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createCliAdapter } from '../scripts/validation/cli-adapter.mjs';
import { VERDICT, classifyOperation } from '../scripts/validation/policy.mjs';

async function fixture(t, source) {
  const directory = await mkdtemp(join(tmpdir(), 'cide-cli-adapter-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const entrypoint = join(directory, 'fixture.mjs');
  await writeFile(entrypoint, source);
  return entrypoint;
}

test('CLI adapter retains a valid reply and stderr diagnostics', async t => {
  const entrypoint = await fixture(t, `
process.stderr.write('fixture diagnostic\\n');
process.stdout.write(JSON.stringify({
  ok: true,
  data: { status: 'succeeded', operationId: 'operation-a' },
}) + '\\n');
`);
  const invoke = createCliAdapter({ cliEntry: entrypoint });
  const call = await invoke(['run'], 2_000);

  assert.equal(call.adapterFailure, null);
  assert.equal(call.exitCode, 0);
  assert.equal(call.reply.data.status, 'succeeded');
  assert.equal(call.stderr, 'fixture diagnostic\n');
  assert.equal(call.processStarted, true);
});

test('CLI adapter classifies malformed and missing replies as unknown', async t => {
  const malformedEntry = await fixture(t, `
process.stderr.write('partial diagnostic\\n');
process.stdout.write('{"ok":');
`);
  const malformed = await createCliAdapter({
    cliEntry: malformedEntry,
  })(['run'], 2_000);
  assert.equal(malformed.adapterFailure.kind, 'malformed_reply');
  assert.equal(malformed.stdout, '{"ok":');
  assert.equal(malformed.stderr, 'partial diagnostic\n');
  assert.equal(classifyOperation({
    taskId: 'task-a',
    operationId: 'operation-a',
    kind: 'command',
    adapterFailure: malformed.adapterFailure,
    cliExitCode: malformed.exitCode,
  }).verdict, VERDICT.UNKNOWN);

  const missingEntry = await fixture(t, 'process.exitCode = 3;\n');
  const missing = await createCliAdapter({
    cliEntry: missingEntry,
  })(['run'], 2_000);
  assert.equal(missing.adapterFailure.kind, 'missing_reply');
  assert.equal(missing.exitCode, 3);
});

test('CLI adapter keeps timeout evidence and hard-kills an unresponsive process', async t => {
  const entrypoint = await fixture(t, `
process.on('SIGTERM', () => {});
process.stdout.write('{"ok":');
setInterval(() => {}, 1_000);
`);
  // The budget must outlast a cold Node start on a loaded host, otherwise SIGTERM can
  // arrive before the fixture installs its handler and the default action ends the process.
  const call = await createCliAdapter({
    cliEntry: entrypoint,
  })(['run'], 500);

  assert.equal(call.timedOut, true);
  assert.equal(call.hardKilled, true);
  assert.equal(call.adapterFailure.kind, 'timeout');
  assert.equal(call.stdout, '{"ok":');
  assert.equal(call.reply, null);
  assert.equal(classifyOperation({
    taskId: 'task-a',
    operationId: 'operation-a',
    kind: 'command',
    adapterFailure: call.adapterFailure,
    cliExitCode: call.exitCode,
  }).verdict, VERDICT.UNKNOWN);
});

test('CLI adapter proves spawn failure before the process started', async () => {
  const call = await createCliAdapter({
    executable: join(tmpdir(), 'cide-command-that-does-not-exist'),
  })(['run'], 2_000);

  assert.equal(call.adapterFailure.kind, 'spawn_error');
  assert.equal(call.adapterFailure.processStarted, false);
  assert.equal(classifyOperation({
    taskId: 'task-a',
    operationId: 'operation-a',
    kind: 'command',
    adapterFailure: call.adapterFailure,
    cliExitCode: call.exitCode,
  }).verdict, VERDICT.KNOWN_REFUSAL);
});

test('CLI adapter keeps a fixed hard-kill grace', () => {
  assert.throws(
    () => createCliAdapter({ hardKillGraceMs: 1 }),
    /fixed two-second hard-kill grace/,
  );
});

