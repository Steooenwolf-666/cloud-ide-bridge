import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createTaskJournal, readTaskJournal } from '../src/task-journal.mjs';

test('task journal upgrades v1 state and retains abandoned operations', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-journal-test-'));
  const path = join(directory, 'tasks.json');
  try {
    await writeFile(path, JSON.stringify({ version: 1, tasks: [], jobs: [] }));
    assert.deepEqual(await readTaskJournal(path), {
      tasks: [],
      jobs: [],
      abandonedOperations: [],
    });

    const abandonedOperations = [{
      taskId: 'alpha',
      root: '/cloud/alpha',
      operationId: 'operation-alpha',
      reason: 'task_close_cancel',
      unknownState: { kind: 'command', operationId: 'operation-alpha' },
    }];
    await createTaskJournal(path).write({
      tasks: [],
      jobs: [],
      abandonedOperations,
    });
    const saved = JSON.parse(await readFile(path, 'utf8'));
    assert.equal(saved.version, 2);
    assert.deepEqual(saved.abandonedOperations, abandonedOperations);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
