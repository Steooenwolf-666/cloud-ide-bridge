import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { rotateLog } from '../src/daemon-control.mjs';

// worker.log is also the worker's stdout, so the worker cannot rename it out from under itself:
// the earlier rotation did, and the worker kept writing into worker.log.1 for the rest of its
// life while the fresh file stayed short. Rotation therefore happens at boot, before the child
// inherits the file, which is what this covers.
test('the worker log rotates once, before it is opened for the child', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cide-daemon-log-'));
  const logPath = join(directory, 'worker.log');
  try {
    await writeFile(logPath, 'old\n'.repeat(256 * 1024));
    const size = (await stat(logPath)).size;
    assert.deepEqual(await rotateLog(logPath), { rotated: true, size });
    assert.equal((await readFile(`${logPath}.1`, 'utf8')).length, size);
    // The next worker.log is created by the append fd that the spawn opens right after this, so
    // nothing stands in its place yet.
    await assert.rejects(stat(logPath), { code: 'ENOENT' });

    await writeFile(logPath, 'small\n');
    assert.deepEqual(await rotateLog(logPath), { rotated: false, size: 6 });
    assert.equal(await readFile(logPath, 'utf8'), 'small\n');

    // A cold start has no log at all, and that is not a reason to fail the spawn.
    assert.deepEqual(await rotateLog(join(directory, 'absent.log')),
      { rotated: false, size: 0 });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
