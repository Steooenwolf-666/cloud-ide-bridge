import { mkdir, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export const LOGIN_HINT =
  'finish signing in through the CIDE Chrome window, then re-run the same command';

export const LOGIN_SCREENSHOT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1_000;

// Only names this feature writes are ever pruned, so a file the user put in the
// directory by hand survives no matter how old it is.
const SCREENSHOT_NAME = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}\.png$/;

export function loginDirectory(stateDir) {
  return join(stateDir, 'login');
}

export function screenshotFileName(date = new Date()) {
  return `${date.toISOString().replace(/[:.]/g, '-').replace(/Z$/, '')}.png`;
}

export async function writeLoginScreenshot(directory, data, { now = new Date() } = {}) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = resolve(directory, screenshotFileName(now));
  await writeFile(path, data, { mode: 0o600 });
  return path;
}

export async function pruneLoginScreenshots(directory, {
  now = Date.now(),
  maxAgeMs = LOGIN_SCREENSHOT_MAX_AGE_MS,
} = {}) {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return { removed: [] };
    throw error;
  }
  const removed = [];
  for (const entry of entries) {
    if (!entry.isFile() || !SCREENSHOT_NAME.test(entry.name)) continue;
    const path = join(directory, entry.name);
    let modifiedAt;
    try {
      modifiedAt = (await stat(path)).mtimeMs;
    } catch {
      continue;
    }
    if (now - modifiedAt <= maxAgeMs) continue;
    try {
      await unlink(path);
      removed.push(entry.name);
    } catch {}
  }
  return { removed };
}
