import { randomUUID } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';

const VERSION = 2;

export async function readTaskJournal(path) {
  let raw;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return { tasks: [], jobs: [], abandonedOperations: [] };
    throw error;
  }
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error(`CIDE task journal is invalid JSON: ${path}`);
  }
  const abandonedOperations = value?.version === 1
    ? []
    : value?.abandonedOperations;
  if ((value?.version !== 1 && value?.version !== VERSION) ||
      !Array.isArray(value.tasks) || !Array.isArray(value.jobs) ||
      !Array.isArray(abandonedOperations)) {
    throw new Error(`CIDE task journal has an unsupported format: ${path}`);
  }
  return { tasks: value.tasks, jobs: value.jobs, abandonedOperations };
}

export function createTaskJournal(path) {
  let tail = Promise.resolve();
  return {
    write({ tasks, jobs, abandonedOperations = [] }) {
      const value = {
        version: VERSION,
        tasks,
        jobs,
        abandonedOperations,
      };
      const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
      const current = tail.catch(() => {}).then(async () => {
        await writeFile(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600 });
        await rename(temporary, path);
      });
      tail = current;
      return current;
    },
  };
}
