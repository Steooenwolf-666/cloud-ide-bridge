const WILDCARD_PLACEHOLDER = 'cide-wildcard.';

/**
 * Parse a constrained wildcard origin pattern (`http(s)://*.example.com[:port]`).
 * Allows explicit default ports and uppercase hostnames (normalized to lowercase),
 * while rejecting trailing slashes, paths, queries, hashes, credentials, `< 2` labels
 * after `*.`, extra wildcards, and bare `*`.
 *
 * @param {string} value
 * @returns {{ protocol: string, port: string, baseHost: string, normalized: string } | null}
 */
export function parseWildcardOrigin(value) {
  if (typeof value !== 'string') return null;
  const match = /^(https?):\/\/\*\.(.+)$/i.exec(value);
  if (!match) return null;
  const [, rawProtocol, rest] = match;
  if (rest.includes('*') || /[/?#@\s]/.test(rest) || rest.endsWith(':')) return null;
  const candidate = `${rawProtocol.toLowerCase()}://${WILDCARD_PLACEHOLDER}${rest}`;
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
    return null;
  }
  const baseHost = parsed.hostname.slice(WILDCARD_PLACEHOLDER.length);
  const labels = baseHost.split('.');
  if (labels.length < 2 || labels.some(label => label.length === 0)) return null;
  const port = parsed.port;
  const normalized = `${parsed.protocol}//*.${baseHost}${port ? `:${port}` : ''}`;
  return { protocol: parsed.protocol, port, baseHost, normalized };
}
