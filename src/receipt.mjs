import { createHash } from 'node:crypto';

const MAX_OUTPUT_CHARS = 65_536;
// A 32 KiB file chunk expands to about 60,000 characters after two base64
// encodings and per-line receipt markers. Leave room for wrapping and metadata.
export const MAX_STRUCTURED_OUTPUT_CHARS = 512 * 1024;

function quoteShell(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

export function buildCommand({ operationId, root, command }) {
  if (typeof operationId !== 'string' || !/^[a-zA-Z0-9-]+$/.test(operationId)) {
    throw new Error('operationId must be marker-safe');
  }
  const payload = Buffer.from(command, 'utf8').toString('base64');
  const start = `__CIDE_START_${operationId}__`;
  const tty = `__CIDE_TTY_${operationId}__`;
  const pid = `__CIDE_PID_${operationId}__`;
  const time = `__CIDE_TIME_${operationId}__`;
  const cwd = `__CIDE_CWD_${operationId}__`;
  const end = `__CIDE_END_${operationId}__`;
  const target = quoteShell(root);
  return `( printf '\\n${start}\\n'; printf '${tty} %s\\n' "$(tty)"; `
    + `printf '${pid} %s\\n' "$$"; printf '${time} %s\\n' "$(date +%s%N)"; `
    + `printf '${cwd} %s\\n' "$(printf '%s' "$PWD" | sha256sum | cut -c1-40)"; `
    + `if cd -P -- ${target} && [ "$PWD" = ${target} ]; then `
    + `printf '%s' '${payload}' | base64 -d | bash; rc=$?; else rc=125; fi; `
    + `printf '\\n${end} %s %s\\n' "$(date +%s%N)" "$rc" )`;
}

function cleanTerminalText(text) {
  return String(text ?? '')
    .replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, '')
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\r/g, '');
}

function joinWrappedMarkers(text, operationId) {
  let joined = text;
  for (const marker of [
    `__CIDE_START_${operationId}__`,
    `__CIDE_TTY_${operationId}__`,
    `__CIDE_PID_${operationId}__`,
    `__CIDE_TIME_${operationId}__`,
    `__CIDE_CWD_${operationId}__`,
    `__CIDE_END_${operationId}__`,
  ]) {
    const wrapped = marker.split('').map(character =>
      character.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\n*');
    joined = joined.replace(new RegExp(wrapped, 'g'), marker);
  }
  return joined;
}

export function mergeTerminalSnapshots(previous, current) {
  const before = String(previous ?? '');
  const after = String(current ?? '');
  if (!before) return after;
  if (!after) return before;
  if (after.includes(before)) return after;
  if (before.includes(after)) return before;

  const beforeLines = before.split('\n');
  const afterLines = after.split('\n');
  const maximum = Math.min(beforeLines.length, afterLines.length);
  for (let overlap = maximum; overlap > 0; overlap -= 1) {
    for (let beforeStart = beforeLines.length - overlap; beforeStart >= 0; beforeStart -= 1) {
      let matches = true;
      for (let index = 0; index < overlap; index += 1) {
        if (beforeLines[beforeStart + index] !== afterLines[index]) {
          matches = false;
          break;
        }
      }
      if (matches) {
        return [
          ...beforeLines.slice(0, beforeStart + overlap),
          ...afterLines.slice(overlap),
        ].join('\n');
      }
    }
  }
  return `${before}\n${after}`;
}

export function readReceipt(text, operationId, {
  expectedRoot,
  expectedTty,
  expectedPid,
  structuredReceipt = false,
} = {}) {
  const cleaned = joinWrappedMarkers(cleanTerminalText(text), operationId);
  const start = `__CIDE_START_${operationId}__`;
  const ttyMarker = `__CIDE_TTY_${operationId}__`;
  const pidMarker = `__CIDE_PID_${operationId}__`;
  const timeMarker = `__CIDE_TIME_${operationId}__`;
  const cwdMarker = `__CIDE_CWD_${operationId}__`;
  const controlPattern = new RegExp(
    `${start}\\s+${ttyMarker}\\s+([\\s\\S]*?)\\s+`
    + `${pidMarker}\\s+([\\s\\S]*?)\\s+${timeMarker}\\s+([\\s\\S]*?)\\s+`
    + `${cwdMarker}\\s+([0-9a-f](?:\\n?[0-9a-f]){39})`,
    'g',
  );
  let control;
  for (const match of cleaned.matchAll(controlPattern)) {
    const fields = match.slice(1, 4).map(value => value.replace(/[\s\u00a0]+/g, ''));
    if (/^\/dev\/pts\/\d+$/.test(fields[0]) &&
        /^\d+$/.test(fields[1]) && /^\d+$/.test(fields[2])) {
      control = { match, fields };
    }
  }
  const endPattern = new RegExp(
    `__CIDE_END_${operationId}__\\s+(\\d(?:\\n?\\d)*)\\s+(-?\\d+)`,
    'g',
  );
  let end;
  for (const match of cleaned.matchAll(endPattern)) {
    if (!control || match.index > control.match.index) end = match;
  }
  let identity;
  let outputStart = 0;
  if (control) {
    const cwd = control.match[4].replaceAll('\n', '');
    identity = {
      tty: control.fields[0],
      pid: control.fields[1],
      cwd: expectedRoot &&
        cwd === createHash('sha256').update(expectedRoot).digest('hex').slice(0, 40)
        ? expectedRoot
        : `<sha256:${cwd}>`,
    };
    outputStart = control.match.index + control.match[0].length;
  } else {
    return { state: 'waiting', submitted: false };
  }
  if ((expectedRoot && identity.cwd !== expectedRoot) ||
      (expectedTty && identity.tty !== expectedTty) ||
      (expectedPid && identity.pid !== expectedPid)) {
    return {
      state: identity.cwd !== expectedRoot ? 'workspace_mismatch' : 'terminal_identity_mismatch',
      submitted: true,
      identity,
      expected: { root: expectedRoot, tty: expectedTty, pid: expectedPid },
    };
  }
  if (!end) return { state: 'running', submitted: true, identity };

  const commandOutput = cleaned.slice(outputStart, end.index)
    .replace(/^\n/, '')
    .replace(/\n$/, '')
    .replace(/\u00a0+$/, '');
  const outputLimit = structuredReceipt ? MAX_STRUCTURED_OUTPUT_CHARS : MAX_OUTPUT_CHARS;
  const truncated = commandOutput.length > outputLimit;
  return {
    state: 'complete',
    submitted: true,
    identity,
    exitCode: Number(end[2]),
    endedAt: end[1].replaceAll('\n', ''),
    output: truncated ? commandOutput.slice(-outputLimit) : commandOutput,
    truncated,
  };
}
