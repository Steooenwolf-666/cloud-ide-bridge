import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isDestructiveCommand } from '../src/destructive.mjs';

const destructive = {
  'recursive deletion': [
    'rm -rf build',
    'rm -fr /workspace/tmp',
    'rm -r -f logs',
    'rm -Rf .cache',
    'cd /workspace && rm -rf ./lane-a',
    'sudo rm -rf /var/tmp/staging',
    "find /workspace -name '*.log' -delete",
  ],
  'unbounded truncation or overwrite': [
    'dd if=/dev/zero of=/dev/sda bs=1M',
    'cat image.iso > /dev/sdb',
    'truncate -s 0 results.csv',
    ': > measurements.log',
    'echo "" | dd of=/dev/nvme0n1',
  ],
  'database destruction': [
    "psql -c 'drop table users'",
    'mysql -e "DROP DATABASE production"',
    'TRUNCATE TABLE events;',
    'sqlplus -s app <<< "drop database appdb"',
  ],
  'filesystem or format operations': [
    'mkfs.ext4 /dev/sdb1',
    'wipefs -a /dev/sdc',
    'sudo mkfs -t xfs /dev/sdd1',
  ],
  'process or host disruption': [
    'shutdown -h now',
    'sudo reboot',
    'kill -9 -1',
  ],
  'history rewrites': [
    'git reset --hard origin/main',
    'git clean -fdx',
    'cd repo && git reset --hard HEAD~3 && git clean -fd',
  ],
};

const ordinary = [
  'pytest -q',
  'git status',
  'python x.py > out.log',
  'python -m pytest tests/ -k "not slow"',
  'git log --oneline -5',
  'ls -la',
  'pip install -r requirements.txt',
  'cat results.json | jq ".items | length"',
  'nvidia-smi',
  'git commit -m "add tests"',
  'tail -n 100 train.log',
  'python train.py --epochs 3 > train.out 2>&1',
  '',
];

for (const [family, commands] of Object.entries(destructive)) {
  test(`destructive matcher covers ${family}`, () => {
    for (const command of commands) {
      assert.equal(isDestructiveCommand(command), true, command);
    }
  });
}

test('destructive matcher leaves ordinary commands alone', () => {
  for (const command of ordinary) {
    assert.equal(isDestructiveCommand(command), false, command);
  }
});

test('destructive matcher tolerates non-string input without throwing', () => {
  for (const value of [undefined, null, 42, {}, []]) {
    assert.equal(isDestructiveCommand(value), false, String(value));
  }
});
