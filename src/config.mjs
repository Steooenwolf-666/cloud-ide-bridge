import { createHash } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { basename, dirname, posix, resolve } from 'node:path';
import { DEFAULT_ADAPTER, getBuiltinAdapter, loadAdapter } from './adapter.mjs';
import { parseWildcardOrigin } from './origin.mjs';

export const PROFILE_PREFIX = 'cloud-ide-bridge-';
export const DEFAULT_CLOUD_ROOT = '/workspace';
export const DEFAULT_MAX_ACTIVE_TASKS = 2;
export const MIN_ACTIVE_TASKS = 2;
export const MAX_ACTIVE_TASKS = 4;

export function parseCloudRoot(root) {
  if (typeof root !== 'string' || !root.startsWith('/') || root.split('/').includes('..')) {
    throw new Error('cloud root must be an absolute normalized directory');
  }
  const normalized = posix.normalize(root).replace(/\/+$/, '') || '/';
  if (normalized === '/') {
    throw new Error('cloud root must be a non-root normalized directory');
  }
  return normalized;
}

function parseDefaultRoot(value) {
  const message = 'defaultRoot must be an absolute normalized cloud directory';
  let canonical;
  try {
    canonical = parseCloudRoot(value);
  } catch {
    throw new Error(message);
  }
  if (canonical !== value) throw new Error(message);
  return canonical;
}

function parseMaxActiveTasks(value) {
  if (!Number.isInteger(value) || value < MIN_ACTIVE_TASKS || value > MAX_ACTIVE_TASKS) {
    throw new Error(
      `maxActiveTasks must be an integer between ${MIN_ACTIVE_TASKS} and ${MAX_ACTIVE_TASKS}`,
    );
  }
  return value;
}

function parseWildcardAllowedOrigin(origin) {
  return parseWildcardOrigin(origin)?.normalized ?? null;
}

function parseAllowedOrigins(value, entryUrl) {
  if (value === undefined) {
    return [new URL(entryUrl).origin];
  }
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error('allowedOrigins must be a non-empty array of origin strings');
  }
  return value.map(origin => {
    if (typeof origin !== 'string') {
      throw new Error('allowedOrigins entries must be origin strings');
    }
    if (origin.includes('*')) {
      const wildcard = parseWildcardAllowedOrigin(origin);
      if (!wildcard) {
        throw new Error(`invalid allowedOrigins entry: ${origin}`);
      }
      return wildcard;
    }
    let parsed;
    try {
      parsed = new URL(origin);
    } catch {
      throw new Error(`invalid allowedOrigins entry: ${origin}`);
    }
    if (parsed.origin !== origin) {
      throw new Error(`allowedOrigins entry must be an origin without path or query: ${origin}`);
    }
    return parsed.origin;
  });
}

// The canonical root is the only thing a caller is guaranteed to know, so the derived id is a
// pure function of it: every process, session and worker restart lands on the same task.
export function deriveTaskId(root) {
  return `s-${createHash('sha256').update(parseCloudRoot(root)).digest('hex').slice(0, 10)}`;
}

export function cloudRootsOverlap(left, right) {
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

export function parseConfig(raw, { adapter } = {}) {
  if (!raw || raw.version !== 1 || !Array.isArray(raw.profiles) || raw.profiles.length < 1) {
    throw new Error('config must contain version 1 and at least one profile');
  }
  const adapterName = raw.adapter ?? DEFAULT_ADAPTER;
  if (typeof adapterName !== 'string' || !adapterName.trim()) {
    throw new Error('adapter must be a non-empty string');
  }
  const activeAdapter = adapter ?? getBuiltinAdapter(adapterName);

  const ids = new Set();
  const paths = new Set();
  const profiles = raw.profiles.map(profile => {
    if (!profile || typeof profile.id !== 'string' ||
        !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$/.test(profile.id)) {
      throw new Error('profile id must contain only letters, digits, dot, underscore, or dash');
    }
    if (typeof profile.path !== 'string' || !profile.path.startsWith('/')) {
      throw new Error('profile path must be absolute');
    }
    const path = resolve(profile.path);
    if (!basename(path).startsWith(PROFILE_PREFIX)) {
      throw new Error(`profile directory must use the ${PROFILE_PREFIX}* namespace`);
    }
    if (ids.has(profile.id) || paths.has(path)) {
      throw new Error('profile ids and paths must be unique');
    }
    ids.add(profile.id);
    paths.add(path);
    return { id: profile.id, path };
  });

  const tentativeAllowed = raw.allowedOrigins === undefined
    ? undefined
    : parseAllowedOrigins(raw.allowedOrigins, raw.entryUrl);
  const entryUrl = activeAdapter.validateEntryUrl(raw.entryUrl, {
    ...raw,
    allowedOrigins: tentativeAllowed,
  });
  const allowedOrigins = parseAllowedOrigins(raw.allowedOrigins, entryUrl);

  return {
    version: 1,
    adapter: adapterName,
    entryUrl,
    allowedOrigins,
    defaultRoot: parseDefaultRoot(
      raw.defaultRoot === undefined ? DEFAULT_CLOUD_ROOT : raw.defaultRoot,
    ),
    maxActiveTasks: parseMaxActiveTasks(
      raw.maxActiveTasks === undefined ? DEFAULT_MAX_ACTIVE_TASKS : raw.maxActiveTasks,
    ),
    profiles,
  };
}

export function buildTaskUrl(entryUrl, root, ownerToken, adapter = getBuiltinAdapter(DEFAULT_ADAPTER)) {
  return adapter.buildTaskUrl(entryUrl, parseCloudRoot(root), ownerToken);
}

export async function readConfig(configPath) {
  let raw;
  try {
    raw = JSON.parse(await readFile(configPath, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') {
      const missing = new Error(`cloud-ide-bridge config not found: ${configPath}`);
      missing.code = 'not_configured';
      throw missing;
    }
    throw error;
  }
  try {
    const adapter = await loadAdapter(raw?.adapter ?? DEFAULT_ADAPTER, {
      baseDir: dirname(resolve(configPath)),
    });
    return parseConfig(raw, { adapter });
  } catch (error) {
    error.code = 'invalid_config';
    throw error;
  }
}

export async function writeConfig(configPath, config) {
  const adapter = await loadAdapter(config?.adapter ?? DEFAULT_ADAPTER, {
    baseDir: dirname(resolve(configPath)),
  });
  const checked = parseConfig(config, { adapter });
  const temporaryPath = `${configPath}.${process.pid}.tmp`;
  await writeFile(temporaryPath, `${JSON.stringify(checked, null, 2)}\n`, { mode: 0o600 });
  await rename(temporaryPath, configPath);
  return checked;
}

export async function resolveProfileEndpoint(profilePath) {
  let raw;
  try {
    raw = await readFile(resolve(profilePath, 'DevToolsActivePort'), 'utf8');
  } catch {
    const unavailable = new Error(`dedicated Chrome is not available for ${profilePath}`);
    unavailable.code = 'browser_disconnected';
    unavailable.retryable = true;
    throw unavailable;
  }
  const [port, endpoint] = raw.trim().split('\n');
  if (!/^\d+$/.test(port ?? '') || !/^\/devtools\/browser\/[\w-]+$/.test(endpoint ?? '')) {
    throw new Error(`invalid DevToolsActivePort in ${profilePath}`);
  }
  return `ws://127.0.0.1:${port}${endpoint}`;
}

export function defaultPaths(environment = process.env) {
  const home = environment.HOME;
  if (!home) throw new Error('HOME is not set');
  return {
    config: environment.CIDE_CONFIG ?? resolve(home, '.config/cide/config.json'),
    stateDir: environment.CIDE_STATE_DIR ?? resolve(home, '.local/state/cide'),
  };
}
