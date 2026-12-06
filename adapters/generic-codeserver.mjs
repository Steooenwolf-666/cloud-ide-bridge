import { posix } from 'node:path';
import { parseWildcardOrigin } from '../src/origin.mjs';

const ERROR_TEXT = /^Error:|<!doctype html>|Internal Server Error|502 Bad Gateway|503 Service/i;

function isOriginAllowed(parsedUrl, allowedOrigins) {
  return allowedOrigins.some(pattern => {
    if (typeof pattern !== 'string') return false;
    if (!pattern.includes('*')) {
      return parsedUrl.origin === pattern;
    }
    const wildcard = parseWildcardOrigin(pattern);
    if (!wildcard) return false;
    return parsedUrl.protocol === wildcard.protocol
      && parsedUrl.port === wildcard.port
      && parsedUrl.hostname.endsWith(`.${wildcard.baseHost}`);
  });
}

function normalizeRoot(root) {
  if (typeof root !== 'string' || !root.startsWith('/') || root.split('/').includes('..')) {
    throw new Error('cloud root must be an absolute normalized directory');
  }
  const normalized = posix.normalize(root).replace(/\/+$/, '') || '/';
  if (normalized === '/') {
    throw new Error('cloud root must be a non-root normalized directory');
  }
  return normalized;
}

function summarize(frames) {
  return {
    url: frames[0]?.state?.href ?? null,
    title: frames[0]?.state?.title ?? null,
    text: (frames.find(frame => frame.state?.text?.trim())?.state.text ?? '').trim().slice(0, 400),
    frames: frames.length,
    answered: frames.filter(frame => frame.state).length,
    workbench: frames.some(frame => frame.state?.workbench === true),
    dialog: frames.find(frame => frame.state?.dialogOpen)?.state?.dialogTitle ?? null,
  };
}

export function validateEntryUrl(url, config = {}) {
  let entry;
  try {
    entry = new URL(url);
  } catch {
    throw new Error('entryUrl is invalid');
  }
  if (!['http:', 'https:'].includes(entry.protocol) || entry.username || entry.password) {
    throw new Error('entryUrl must be an http(s) URL without embedded credentials');
  }
  const allowedOrigins = Array.isArray(config.allowedOrigins) && config.allowedOrigins.length > 0
    ? config.allowedOrigins
    : [entry.origin];
  if (!isOriginAllowed(entry, allowedOrigins)) {
    throw new Error(`entryUrl origin ${entry.origin} is not in allowedOrigins`);
  }
  if (entry.searchParams.has('folder')) {
    normalizeRoot(entry.searchParams.get('folder') ?? '');
  }
  return entry.href;
}

export function buildTaskUrl(entryUrl, root, ownerToken) {
  const normalized = normalizeRoot(root);
  const taskUrl = new URL(validateEntryUrl(entryUrl));
  taskUrl.searchParams.set('folder', normalized);
  if (ownerToken) taskUrl.searchParams.set('cide_owner', ownerToken);
  return taskUrl.href;
}

export function verifyTargetUrl(targetUrl, root, ownerToken) {
  let parsed;
  try {
    parsed = new URL(targetUrl);
  } catch {
    return false;
  }
  const normalized = normalizeRoot(root);
  if (parsed.searchParams.get('folder') !== normalized) return false;
  if (ownerToken && parsed.searchParams.get('cide_owner') !== ownerToken) return false;
  return true;
}

export function isWorkbenchFrame(frame) {
  return Boolean(frame?.state?.workbench);
}

export function verifyFrameOrigin(frameUrl, config = {}) {
  let parsed;
  try {
    parsed = new URL(frameUrl);
  } catch {
    return false;
  }
  const allowed = Array.isArray(config.allowedOrigins) && config.allowedOrigins.length > 0
    ? config.allowedOrigins
    : (config.entryUrl ? [new URL(config.entryUrl).origin] : []);
  return isOriginAllowed(parsed, allowed);
}

export function classifyPortalState(frames, _entryUrl) {
  const answered = frames.filter(frame => frame.state);
  const workbench = answered.find(frame => isWorkbenchFrame(frame));
  if (workbench) {
    return { kind: 'workbench', frame: workbench, evidence: summarize(answered) };
  }
  const errored = answered.find(frame => ERROR_TEXT.test((frame.state.text ?? '').trim()));
  if (errored) {
    return { kind: 'portal_error', frame: errored, evidence: summarize(answered) };
  }
  if (answered.every(frame => (frame.state.text ?? '').trim() === '')) {
    return { kind: 'blank', evidence: summarize(answered) };
  }
  // Generic code-server: any non-workbench page goes straight to screenshot login_required.
  return { kind: 'login_required', frame: answered[0], evidence: summarize(answered) };
}

export async function advanceLoginSurface(_frame) {
  return null;
}

export default {
  name: 'generic-codeserver',
  validateEntryUrl,
  buildTaskUrl,
  verifyTargetUrl,
  isWorkbenchFrame,
  verifyFrameOrigin,
  classifyPortalState,
  advanceLoginSurface,
};
