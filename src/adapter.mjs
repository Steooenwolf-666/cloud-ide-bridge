import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import genericCodeserver from '../adapters/generic-codeserver.mjs';
import customSsoExample from '../adapters/custom-sso-example.mjs';

export const DEFAULT_ADAPTER = 'generic-codeserver';

export const REQUIRED_ADAPTER_METHODS = [
  'validateEntryUrl',
  'buildTaskUrl',
  'verifyTargetUrl',
  'isWorkbenchFrame',
  'verifyFrameOrigin',
  'classifyPortalState',
  'advanceLoginSurface',
];

const BUILTIN_ADAPTERS = new Map([
  ['generic-codeserver', genericCodeserver],
  ['custom-sso-example', customSsoExample],
]);

export function validateAdapter(candidate, label = 'adapter') {
  if (!candidate || typeof candidate !== 'object') {
    throw new Error(`${label} must export an object`);
  }
  for (const method of REQUIRED_ADAPTER_METHODS) {
    if (typeof candidate[method] !== 'function') {
      throw new Error(`${label} is missing required method: ${method}`);
    }
  }
  return candidate;
}

export async function loadAdapter(spec = DEFAULT_ADAPTER, { baseDir = process.cwd() } = {}) {
  if (typeof spec !== 'string' || !spec.trim()) {
    throw new Error('adapter must be a non-empty string');
  }
  const builtin = BUILTIN_ADAPTERS.get(spec);
  if (builtin) return validateAdapter(builtin, spec);

  const resolved = isAbsolute(spec) ? spec : resolve(baseDir, spec);
  let loaded;
  try {
    loaded = await import(pathToFileURL(resolved).href);
  } catch (error) {
    throw new Error(`failed to load adapter ${spec}: ${error.message}`);
  }
  const candidate = loaded.default && typeof loaded.default === 'object' ? loaded.default : loaded;
  return validateAdapter(candidate, spec);
}

export function getBuiltinAdapter(name = DEFAULT_ADAPTER) {
  const builtin = BUILTIN_ADAPTERS.get(name);
  if (!builtin) {
    throw new Error(`unknown built-in adapter: ${name}`);
  }
  return validateAdapter(builtin, name);
}

export const adaptersDirectory = resolve(dirname(fileURLToPath(import.meta.url)), '../adapters');
