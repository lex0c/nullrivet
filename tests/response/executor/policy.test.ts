import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadExecutorPolicy, parseExecutorPolicy } from '../../../src/response/executor/policy.ts';
import type { PolicyUsers } from '../../../src/response/policy.ts';

const USERS: PolicyUsers = {
  uidOf: (name) =>
    ({ 'nullrivet-response': 990, root: 0, executor: 991, nobody: 65_534 })[name] ?? null,
  ownUid: 991,
  overflowUid: 65_534,
};

const POLICY = {
  v: 1,
  broker: 'nullrivet-response',
  units: ['web.service', 'worker@1.service'],
  maxActive: 2,
  maxSeconds: 3600,
};

const parse = (changes: Record<string, unknown>) =>
  parseExecutorPolicy(JSON.stringify({ ...POLICY, ...changes }), USERS);

describe('parseExecutorPolicy', () => {
  test('reads the broker, the units and the longest freeze', () => {
    expect(parseExecutorPolicy(JSON.stringify(POLICY), USERS)).toEqual({
      ok: true,
      value: {
        broker: { user: 'nullrivet-response', uid: 990 },
        units: ['web.service', 'worker@1.service'],
        maxActive: 2,
        maxSeconds: 3600,
      },
    });
  });

  test.each<[Record<string, unknown>, string]>([
    [{ v: 2 }, 'v: must be 1'],
    [{ extra: true }, 'the policy: unknown field "extra"'],
    [{ broker: 'nobody-here' }, 'broker: names no user: nobody-here'],
    [{ broker: 'root' }, 'broker: is root; the broker runs as a user of its own'],
    [{ broker: 'executor' }, "broker: is the executor's own user"],
    [
      { broker: 'nobody' },
      'broker: is the overflow user, which the kernel gives the processes of other user namespaces',
    ],
    [{ units: [] }, 'units: must list 1 to 256 units'],
    [
      { units: ['web.*'] },
      'units[0]: must be the exact name of a service, as web.service or worker@1.service',
    ],
    [
      { units: ['worker@.service'] },
      'units[0]: must be the exact name of a service, as web.service or worker@1.service',
    ],
    [
      { units: ['session-3.scope'] },
      'units[0]: must be the exact name of a service, as web.service or worker@1.service',
    ],
    [
      { units: ['-web.service'] },
      'units[0]: must be the exact name of a service, as web.service or worker@1.service',
    ],
    [
      { units: ['web.service', 'sshd.service'] },
      'units[1]: is sshd.service, which the executor never freezes',
    ],
    [
      { units: ['systemd-journald.service'] },
      'units[0]: is systemd-journald.service, which the executor never freezes',
    ],
    [
      { units: ['nullrivet-response.service'] },
      'units[0]: is nullrivet-response.service, which the executor never freezes',
    ],
    ...[
      'ssh.service',
      'sshd@3-10.0.0.5:22-10.0.0.9:51234.service',
      'getty@tty1.service',
      'serial-getty@ttyS0.service',
      'console-getty.service',
    ].map((unit): [Record<string, unknown>, string] => [
      { units: [unit] },
      `units[0]: is ${unit}, which the executor never freezes`,
    ]),
    [{ units: ['web.service', 'web.service'] }, 'units: repeats web.service'],
    [{ maxSeconds: 30 }, 'maxSeconds: must be an integer from 60 to 86400'],
    [{ maxActive: 0 }, 'maxActive: must be an integer from 1 to 2'],
    [{ maxActive: 3 }, 'maxActive: must be an integer from 1 to 2'],
    [{ maxActive: undefined }, 'maxActive: must be an integer from 1 to 2'],
  ])('refuses %j', (changes, error) => {
    expect(parse(changes)).toEqual({ ok: false, error });
  });

  test('refuses a field written twice', () => {
    expect(parseExecutorPolicy('{"v":1,"v":1}', USERS)).toEqual({
      ok: false,
      error: 'the field "v" appears twice in one object',
    });
  });
});

describe('loadExecutorPolicy', () => {
  let dir = '';
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test('reads a file of its owner that its group cannot write, and names the file it refuses', async () => {
    dir = mkdtempSync(join(tmpdir(), 'executor-policy-'));
    const path = join(dir, 'policy.json');
    const owner = process.getuid?.() as number;
    writeFileSync(path, JSON.stringify(POLICY), { mode: 0o640 });
    expect(await loadExecutorPolicy(path, owner, USERS)).toMatchObject({ ok: true });
    chmodSync(path, 0o660);
    expect(await loadExecutorPolicy(path, owner, USERS)).toEqual({
      ok: false,
      error: `the policy ${path} can be written by its group or by others`,
    });
    chmodSync(path, 0o640);
    writeFileSync(path, JSON.stringify({ ...POLICY, v: 2 }));
    expect(await loadExecutorPolicy(path, owner, USERS)).toEqual({
      ok: false,
      error: `the policy ${path}: v: must be 1`,
    });
  });
});
