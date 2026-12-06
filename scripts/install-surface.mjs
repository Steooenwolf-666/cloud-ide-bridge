// One list, two readers: the installer copies exactly these entries, and the installed-copy check
// scopes its dirty test to them. A second hand-copied list is how that check started failing on
// paths the install never publishes — a warning it cannot act on is a warning that gets ignored.

// The runtime surface only: tests, build output, dependencies and every profile or state
// directory live outside the copy, so syncing can never carry a machine's identity with it.
export const RUNTIME_ENTRIES = [
  'adapters',
  'bin',
  'src',
  'extension',
  'scripts',
  'skill',
  'package.json',
  'package-lock.json',
  'README.md',
  'docs',
];
