import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const DEFAULT_CLI_ENTRY = fileURLToPath(new URL('../../bin/cide.mjs', import.meta.url));
const HARD_KILL_GRACE_MS = 2_000;

function parseReply(stdout) {
  if (stdout.trim().length === 0) {
    return { reply: null, failure: 'missing_reply', error: 'CIDE CLI returned no JSON reply' };
  }
  try {
    return { reply: JSON.parse(stdout.trim()), failure: null, error: null };
  } catch (error) {
    return {
      reply: null,
      failure: 'malformed_reply',
      error: `CIDE CLI returned invalid JSON: ${error.message}`,
    };
  }
}

export function createCliAdapter(options = {}) {
  if (Object.hasOwn(options, 'hardKillGraceMs')) {
    throw new TypeError(
      'the CLI adapter uses a fixed two-second hard-kill grace',
    );
  }
  const executable = options.executable ?? process.execPath;
  const cliEntry = options.cliEntry ?? DEFAULT_CLI_ENTRY;
  const spawnProcess = options.spawnProcess ?? spawn;
  if (typeof spawnProcess !== 'function') {
    throw new TypeError('spawnProcess must be a function');
  }

  return async function invokeCli(arguments_, timeoutMs) {
    if (!Array.isArray(arguments_) ||
        !arguments_.every(value => typeof value === 'string')) {
      throw new TypeError('CLI arguments must be an array of strings');
    }
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new TypeError('the CLI total timeout must be a positive number');
    }

    const startedAt = performance.now();
    let child;
    try {
      child = spawnProcess(executable, [cliEntry, ...arguments_], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      return {
        exitCode: null,
        reply: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        hardKilled: false,
        processStarted: false,
        durationMs: Math.round(performance.now() - startedAt),
        adapterFailure: {
          kind: 'spawn_error',
          message: error.message,
          processStarted: false,
        },
      };
    }

    return await new Promise(resolve => {
      let stdout = '';
      let stderr = '';
      let processStarted = false;
      let timedOut = false;
      let hardKilled = false;
      let settled = false;
      let hardKillTimer;
      const timeoutTimer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill('SIGTERM');
        } catch {
          // The close event remains the only completion path.
        }
        hardKillTimer = setTimeout(() => {
          hardKilled = true;
          try {
            child.kill('SIGKILL');
          } catch {
            // The close event remains the only completion path.
          }
        }, HARD_KILL_GRACE_MS);
        hardKillTimer.unref?.();
      }, timeoutMs);
      timeoutTimer.unref?.();

      const finish = (exitCode, adapterFailure) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutTimer);
        clearTimeout(hardKillTimer);
        const parsed = parseReply(stdout);
        const failure = adapterFailure ?? (parsed.failure
          ? {
              kind: parsed.failure,
              message: parsed.error,
              processStarted,
            }
          : null);
        resolve({
          exitCode,
          reply: parsed.reply,
          stdout,
          stderr,
          timedOut,
          hardKilled,
          processStarted,
          durationMs: Math.round(performance.now() - startedAt),
          adapterFailure: failure,
        });
      };

      child.once('spawn', () => {
        processStarted = true;
      });
      child.stdout?.on('data', chunk => {
        stdout += chunk;
      });
      child.stderr?.on('data', chunk => {
        stderr += chunk;
      });
      child.once('error', error => {
        finish(null, {
          kind: 'spawn_error',
          message: error.message,
          processStarted,
        });
      });
      child.once('close', (exitCode, signal) => {
        const failure = timedOut
          ? {
              kind: 'timeout',
              message: `CIDE CLI timed out after ${timeoutMs}ms` +
                `${hardKilled ? ' and required SIGKILL' : ''}`,
              processStarted,
              hardKilled,
            }
          : null;
        finish(signal === null ? exitCode : null, failure);
      });
    });
  };
}

