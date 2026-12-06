import { execFile, spawn } from 'node:child_process';
import { access, mkdir, rm } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { readConfig, resolveProfileEndpoint } from './config.mjs';

export const DEFAULT_CHROME_PATH =
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

// Every osascript on this path is a courtesy, never a dependency: a denied Automation permission,
// a slow System Events or a dead window server means "no action", never a failed launch.
const OSASCRIPT_TIMEOUT_MS = 2_000;
// Chrome raises its window a beat after `DevToolsActivePort` lands — the two happened ~1.4s after
// spawn in the run that motivated this, in no fixed order — so the front app is sampled for a
// moment instead of read once. The whole watch is one osascript process, still under the bound.
const FRONT_SAMPLES = 12;
const FRONT_SAMPLE_DELAY = '0.1';

function osascript(script, timeoutMs = OSASCRIPT_TIMEOUT_MS) {
  return new Promise(done => {
    execFile('/usr/bin/osascript', ['-e', script], {
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
      encoding: 'utf8',
    }, (error, stdout) => {
      if (error) {
        done(null);
        return;
      }
      const name = stdout.trim();
      done(name === '' ? null : name);
    });
  });
}

async function frontmostApp() {
  if (process.platform !== 'darwin') return null;
  return osascript(
    'tell application "System Events" to name of first process whose frontmost is true',
  );
}

// Which app, if any, this launch owes the screen back to. A name we never learned, an osascript
// that failed, a browser that never came up, or a human who has since moved to another app all
// mean "keep your hands off": only a browser that is frontmost *now* was displaced by us.
export function displacedApp({ focusedBefore, frontmostNow, browserApp }) {
  if (!focusedBefore || !frontmostNow) return null;
  if (frontmostNow !== browserApp) return null;
  if (focusedBefore === browserApp) return null;
  return focusedBefore;
}

function frontWatchScript(browserApp) {
  return [
    'tell application "System Events"',
    `  repeat ${FRONT_SAMPLES} times`,
    '    set frontApp to name of first process whose frontmost is true',
    `    if frontApp = ${JSON.stringify(browserApp)} then return frontApp`,
    `    delay ${FRONT_SAMPLE_DELAY}`,
    '  end repeat',
    '  return frontApp',
    'end tell',
  ].join('\n');
}

function codedError(code, message, { retryable = false } = {}) {
  const error = new Error(message);
  error.code = code;
  error.retryable = retryable;
  return error;
}

// "Chrome is gone" and "Chrome accepted the connection and said nothing" are different failures
// and only the second one means the state cannot be read: a probe that never answers is a
// `state_unknown` to report with its evidence, not a `browser_disconnected` to retry.
export async function probeEndpoint(endpoint, timeoutMs = 1_000) {
  try {
    const url = new URL(endpoint);
    const response = await fetch(`http://127.0.0.1:${url.port}/json/version`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      return { ok: false, stalled: false, message: `/json/version answered ${response.status}` };
    }
    return { ok: true };
  } catch (error) {
    const stalled = error.name === 'TimeoutError' || error.name === 'AbortError';
    return {
      ok: false,
      stalled,
      message: stalled
        ? `no CDP answer within ${timeoutMs}ms`
        : `CDP endpoint is not listening: ${error.cause?.code ?? error.message}`,
    };
  }
}

export async function endpointReady(endpoint, timeoutMs = 1_000) {
  return (await probeEndpoint(endpoint, timeoutMs)).ok;
}

// `browser launch` and the `login` verb start Chrome through this one path so a
// second caller cannot invent a different profile or a non-loopback endpoint.
export async function ensureProfileBrowser({
  configPath,
  profileId,
  stateDir,
  chrome,
}) {
  const config = await readConfig(configPath);
  const profile = profileId
    ? config.profiles.find(candidate => candidate.id === profileId)
    : config.profiles[0];
  if (!profile) throw codedError('usage', 'configured profile not found');
  try {
    const endpoint = await resolveProfileEndpoint(profile.path);
    if (!await endpointReady(endpoint)) throw new Error('stale endpoint');
    return {
      status: 'already_running',
      profileId: profile.id,
      endpoint,
    };
  } catch {
    // The file names a browser that is gone; leaving it behind makes every later call believe
    // there is an endpoint and skip the launch that would fix it.
    await rm(resolve(profile.path, 'DevToolsActivePort'), { force: true }).catch(() => {});
  }

  await mkdir(profile.path, { recursive: true, mode: 0o700 });
  if (stateDir) await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const chromePath = chrome ?? process.env.CIDE_CHROME ?? DEFAULT_CHROME_PATH;
  await access(chromePath);
  const chromeArguments = [
    `--user-data-dir=${profile.path}`,
    '--remote-debugging-address=127.0.0.1',
    '--remote-debugging-port=0',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    config.entryUrl,
  ];
  // macOS activates a newly launched app no matter what `open -g` asks for: measured on this
  // machine, `open -gna` still left Google Chrome frontmost. `-g` stays (it still helps when
  // Chrome is already running), but the activation it does not prevent is undone below.
  const browserApp = process.platform === 'darwin' ? basename(chromePath) : null;
  const focusedBefore = browserApp ? await frontmostApp() : null;
  const watchFocus = Boolean(focusedBefore) && focusedBefore !== browserApp;
  const child = process.platform === 'darwin'
    ? spawn('/usr/bin/open', ['-gna', chromePath, '--args', ...chromeArguments], {
      stdio: 'ignore',
    })
    : spawn(chromePath, chromeArguments, { detached: true, stdio: 'ignore' });
  child.unref();

  // Give the screen back to whoever had it, and only when the browser took it: a human who moved
  // to another app while Chrome was starting is never yanked back.
  const giveFocusBack = async () => {
    if (!watchFocus) return;
    const frontmostNow = await osascript(frontWatchScript(browserApp));
    const restore = displacedApp({ focusedBefore, frontmostNow, browserApp });
    if (restore) await osascript(`tell application ${JSON.stringify(restore)} to activate`);
  };

  const deadline = performance.now() + 20_000;
  while (performance.now() < deadline) {
    try {
      const endpoint = await resolveProfileEndpoint(profile.path);
      await giveFocusBack().catch(() => {});
      return { status: 'launched', profileId: profile.id, endpoint };
    } catch {
      await sleep(150);
    }
  }
  throw codedError('browser_disconnected', 'dedicated Chrome did not expose its CDP port');
}
