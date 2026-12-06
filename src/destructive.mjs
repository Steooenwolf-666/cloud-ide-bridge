// Conservative classification of command text an agent must announce before running it.
// This only labels a receipt; it never blocks, delays or reorders execution, so a false
// positive costs one sentence of explanation and a false negative is the defect.

const DESTRUCTIVE_PATTERNS = [
  // Unbounded truncation or overwrite of a block device.
  {
    pattern: />\s*\/dev\/(?:sd|hd|vd|nvme|disk|mmcblk)/,
  },
  {
    pattern: /\bdd\b[^\n;&|]*\bof=\s*\/dev\//,
  },
  {
    pattern: /\btruncate\b[^\n;&|]*\s(?:-s|--size[= ])\s*0\b/,
  },
  {
    pattern: /(?:^|[;&|()\n])\s*:\s*>/,
  },
  // Database destruction.
  {
    pattern: /\b(?:drop\s+(?:table|database|schema)|truncate\s+table)\b/i,
  },
  // Filesystem creation and format operations.
  {
    pattern: /\b(?:mkfs(?:\.\w+)?|wipefs)\b/,
  },
  // Process and host disruption.
  {
    pattern: /\b(?:shutdown|reboot)\b/,
  },
  {
    pattern: /\b(?:kill|pkill|killall)\b(?:\s+-{1,2}[a-zA-Z0-9][\w-]*)+\s+-1\b/,
  },
  // History rewrites.
  {
    pattern: /\bgit\s+reset\b[^\n;&|]*--hard\b/,
  },
  {
    pattern: /\bgit\s+clean\b[^\n;&|]*\s-[a-zA-Z]*f[a-zA-Z]*\b/,
  },
  // Recursive deletion through find.
  {
    pattern: /(?:^|[\s;&|()])find\s+[^\n;&|]*-delete\b/,
  },
];

const RM_INVOCATION = /(?:^|[\s;&|()=])rm\s+([^\n;&|]*)/g;
const RECURSIVE_FLAG = /^-[a-zA-Z]*[rR]/;

function removesRecursively(text) {
  for (const match of text.matchAll(RM_INVOCATION)) {
    const flags = match[1].split(/\s+/).filter(token => token.startsWith('-'));
    if (flags.some(flag => flag === '--recursive' || RECURSIVE_FLAG.test(flag))) return true;
  }
  return false;
}

export function isDestructiveCommand(command) {
  if (typeof command !== 'string' || command.length === 0) return false;
  if (removesRecursively(command)) return true;
  return DESTRUCTIVE_PATTERNS.some(({ pattern }) => pattern.test(command));
}
