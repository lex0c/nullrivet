import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProcessClaims } from '../../src/response/evidence.ts';
import {
  eligibilityOf,
  parseUnitProperties,
  processReader,
  systemctlReader,
  unitReader,
} from '../../src/response/unit-state.ts';

const SHOWN = [
  'Id=batch-worker.service',
  'LoadState=loaded',
  'ActiveState=active',
  'SubState=running',
  'FreezerState=running',
  'Restart=no',
  'Delegate=no',
  'TasksCurrent=3',
  'InvocationID=d130ee06d6054a7ab209d417989ae883',
  'ControlGroup=/system.slice/batch-worker.service',
  '',
].join('\n');

const claims = {
  role: 'process',
  uid: 1001,
  unit: 'batch-worker.service',
  invocationId: 'd130ee06d6054a7ab209d417989ae883',
} as ProcessClaims;

describe('parseUnitProperties', () => {
  test('reads the properties systemctl show printed of a service', () => {
    expect(parseUnitProperties(SHOWN, 'batch-worker.service')).toEqual({
      ok: true,
      value: {
        id: 'batch-worker.service',
        loadState: 'loaded',
        activeState: 'active',
        subState: 'running',
        freezerState: 'running',
        restart: 'no',
        delegate: 'no',
        tasks: 3,
        invocationId: 'd130ee06d6054a7ab209d417989ae883',
        controlGroup: '/system.slice/batch-worker.service',
      },
    });
  });

  test('takes a scope without a restart setting, and tasks systemd does not count', () => {
    const scope = SHOWN.replace('Restart=no\n', '').replace(
      'TasksCurrent=3',
      'TasksCurrent=[not set]',
    );
    const read = parseUnitProperties(scope, 'session-3.scope');
    expect(read.ok && read.value.restart).toBeUndefined();
    expect(read.ok && read.value.tasks).toBeUndefined();
    const old = parseUnitProperties(
      SHOWN.replace('TasksCurrent=3', 'TasksCurrent=18446744073709551615'),
      'batch-worker.service',
    );
    expect(old.ok && old.value.tasks).toBeUndefined();
    // A unit not running has no invocation and no control group.
    const stopped = parseUnitProperties(
      SHOWN.replace(/InvocationID=.*/, 'InvocationID=').replace(/ControlGroup=.*/, 'ControlGroup='),
      'batch-worker.service',
    );
    expect(stopped.ok && stopped.value).toMatchObject({ invocationId: '', controlGroup: '' });
  });

  test.each([
    [SHOWN.replace('Restart=no\n', ''), 'systemctl did not print Restart'],
    [SHOWN.replace('FreezerState=running\n', ''), 'systemctl did not print FreezerState'],
    [SHOWN.replace('Id=batch-worker.service\n', ''), 'systemctl did not print Id'],
    [
      SHOWN.replace('Id=batch-worker.service', 'Id=batch worker'),
      'systemctl printed an invalid Id',
    ],
    [`${SHOWN}MainPID=1842\n`, 'systemctl printed a property not asked for: MainPID'],
    [`${SHOWN}Delegate=yes\n`, 'systemctl printed Delegate twice'],
    [SHOWN.replace('Restart=no', 'Restart=on failure'), 'systemctl printed an invalid Restart'],
    [
      SHOWN.replace('ActiveState=active', 'ActiveState='),
      'systemctl printed an invalid ActiveState',
    ],
    [
      SHOWN.replace(/InvocationID=.*/, 'InvocationID=xyz'),
      'systemctl printed an invalid InvocationID',
    ],
    [
      SHOWN.replace(/ControlGroup=.*/, 'ControlGroup=system.slice'),
      'systemctl printed an invalid ControlGroup',
    ],
  ])('refuses what it cannot read: %#', (text, error) => {
    expect(parseUnitProperties(text, 'batch-worker.service')).toEqual({ ok: false, error });
  });
});

describe('eligibilityOf', () => {
  const read = parseUnitProperties(SHOWN, 'batch-worker.service');
  const running = { ok: true, value: 'running' } as const;

  test('takes a running unit of the invocation observed, with no restart setting and no delegation', () => {
    expect(eligibilityOf(claims, read, running)).toMatchObject({ status: 'eligible', reasons: [] });
  });

  test('gives every reason a freeze of the unit could not be undone', () => {
    const shown = SHOWN.replace('Restart=no', 'Restart=always')
      .replace('Delegate=no', 'Delegate=yes')
      .replace('FreezerState=running', 'FreezerState=frozen');
    expect(
      eligibilityOf({ ...claims, uid: 0 }, parseUnitProperties(shown, claims.unit), running),
    ).toMatchObject({
      status: 'ineligible',
      reasons: [
        "the unit's freezer state is frozen",
        'Restart=always: a frozen unit whose processes die stays frozen until the host reboots',
        'the unit delegates its control group',
        'the process observed runs as root',
      ],
    });
  });

  test('takes no alias: the unit frozen would be another than the one attested', () => {
    const alias = parseUnitProperties(
      SHOWN.replace('Id=batch-worker.service', 'Id=sshd.service'),
      claims.unit,
    );
    expect(eligibilityOf(claims, alias, running)).toMatchObject({
      status: 'ineligible',
      reasons: ["the unit's name is an alias of sshd.service"],
    });
  });

  test('takes no unit whose process observed ended or left its control group', () => {
    expect(eligibilityOf(claims, read, { ok: true, value: 'ended' })).toMatchObject({
      status: 'ineligible',
      reasons: ['the process observed ended'],
    });
    expect(eligibilityOf(claims, read, { ok: true, value: 'moved' })).toMatchObject({
      status: 'ineligible',
      reasons: ['the process observed left the control group it was observed in'],
    });
  });

  test('is unknown, never eligible, of a unit or a process that could not be read', () => {
    expect(
      eligibilityOf(claims, { ok: false, error: 'systemctl gave no answer within 5 s' }, running),
    ).toEqual({
      status: 'unknown',
      reasons: ['systemctl gave no answer within 5 s'],
    });
    const hidden = {
      ok: false,
      error: 'this user cannot see the processes of other users',
    } as const;
    expect(eligibilityOf(claims, read, hidden)).toMatchObject({
      status: 'unknown',
      reasons: [hidden.error],
      properties: { invocationId: claims.invocationId },
    });
    // A reason against the freeze, found in the unit, makes it ineligible all the same.
    const restarting = parseUnitProperties(
      SHOWN.replace('Restart=no', 'Restart=always'),
      claims.unit,
    );
    expect(eligibilityOf(claims, restarting, hidden).status).toBe('ineligible');
  });
});

describe('processReader', () => {
  let dir: string;
  const BOOT = 'd915e035-1f2a-4c3b-9d4e-5f6a7b8c9d0e';
  const GROUP = '/system.slice/batch-worker.service';
  // A /proc and a cgroup file system of the test's own, with process 1842 in GROUP.
  const host = (): { proc: string; cgroups: string; observed: ProcessClaims } => {
    const proc = join(dir, 'proc');
    const cgroups = join(dir, 'cgroup');
    mkdirSync(join(proc, 'sys/kernel/random'), { recursive: true });
    writeFileSync(join(proc, 'sys/kernel/random/boot_id'), `${BOOT}\n`);
    for (const [pid, start] of [
      ['1', '2'],
      ['1842', '12938742'],
    ] as const) {
      mkdirSync(join(proc, pid));
      // The command name holds ") " as a process may name itself.
      writeFileSync(join(proc, pid, 'stat'), `${pid} (k) S) S ${'0 '.repeat(18)}${start} 0 0\n`);
      writeFileSync(join(proc, pid, 'cgroup'), `0::${pid === '1' ? '/init.scope' : GROUP}\n`);
    }
    mkdirSync(join(cgroups, GROUP), { recursive: true });
    const cgroupId = statSync(join(cgroups, GROUP), { bigint: true }).ino.toString();
    const observed = {
      ...claims,
      bootId: BOOT,
      pid: 1842,
      starttime: '12938742',
      cgroupId,
    } as ProcessClaims;
    return { proc, cgroups, observed };
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'process-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test('finds the process observed running in the control group observed', async () => {
    const { proc, cgroups, observed } = host();
    expect(await processReader(proc, cgroups)(observed)).toEqual({ ok: true, value: 'running' });
  });

  test('takes a process gone, another of its pid, or one of another boot, as ended', async () => {
    const { proc, cgroups, observed } = host();
    const read = processReader(proc, cgroups);
    expect(await read({ ...observed, starttime: '12938741' })).toEqual({
      ok: true,
      value: 'ended',
    });
    expect(await read({ ...observed, bootId: 'e915e035-1f2a-4c3b-9d4e-5f6a7b8c9d0e' })).toEqual({
      ok: true,
      value: 'ended',
    });
    rmSync(join(proc, '1842'), { recursive: true });
    expect(await read(observed)).toEqual({ ok: true, value: 'ended' });
  });

  test('takes a zombie, which keeps its entry and its start until it is reaped, as ended', async () => {
    const { proc, cgroups, observed } = host();
    const stat = join(proc, '1842', 'stat');
    writeFileSync(stat, readFileSync(stat, 'utf8').replace(') S ', ') Z '));
    expect(await processReader(proc, cgroups)(observed)).toEqual({ ok: true, value: 'ended' });
    writeFileSync(stat, readFileSync(stat, 'utf8').replace(') Z ', ') X '));
    expect(await processReader(proc, cgroups)(observed)).toEqual({ ok: true, value: 'ended' });
  });

  test('takes a group made again under the same path as another', async () => {
    const { proc, cgroups, observed } = host();
    rmSync(join(cgroups, GROUP), { recursive: true });
    // Another directory first, so that the new one cannot take the inode the old one had.
    mkdirSync(join(cgroups, 'other'));
    mkdirSync(join(cgroups, GROUP));
    expect(await processReader(proc, cgroups)(observed)).toEqual({ ok: true, value: 'moved' });
    rmSync(join(cgroups, GROUP), { recursive: true });
    expect(await processReader(proc, cgroups)(observed)).toEqual({ ok: true, value: 'moved' });
  });

  test('says when /proc hides the processes of others, which would pass for ended', async () => {
    const { proc, cgroups, observed } = host();
    rmSync(join(proc, '1'), { recursive: true });
    expect(await processReader(proc, cgroups)(observed)).toEqual({
      ok: false,
      error: `this user cannot see the processes of other users in ${proc}`,
    });
  });
});

describe('systemctlReader', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'unit-state-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  // A systemctl of the test's own, which runs `body` as a shell script.
  const systemctl = (body: string): string => {
    const path = join(dir, 'systemctl');
    writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return path;
  };

  test('runs no systemctl that root does not own', async () => {
    const fake = systemctl('exit 0');
    expect(await systemctlReader([fake])('batch-worker.service')).toEqual({
      ok: false,
      error: `no systemctl owned by root in ${fake}`,
    });
  });

  test('asks for the properties of the unit alone, in the C locale, and reads them', async () => {
    writeFileSync(join(dir, 'shown'), SHOWN);
    const fake = systemctl(
      `printf '%s\\n' "$@" > '${dir}/args'; env > '${dir}/env'; cat '${dir}/shown'`,
    );
    expect(await unitReader(fake)('batch-worker.service')).toEqual(
      parseUnitProperties(SHOWN, 'batch-worker.service'),
    );
    expect(readFileSync(join(dir, 'args'), 'utf8').split('\n')).toEqual([
      'show',
      '--no-pager',
      '--all',
      '--property=Id,LoadState,ActiveState,SubState,FreezerState,Restart,Delegate,TasksCurrent,InvocationID,ControlGroup',
      '--',
      'batch-worker.service',
      '',
    ]);
    // Of the daemon's environment, nothing: the shell adds what it keeps of its own.
    const environment = readFileSync(join(dir, 'env'), 'utf8')
      .split('\n')
      .filter((line) => line !== '' && !/^(PWD|OLDPWD|SHLVL|_)=/.test(line));
    expect(environment).toEqual(['LC_ALL=C']);
  });

  test('tells why a unit could not be read', async () => {
    const failed = systemctl("echo 'Failed to get properties: Access denied' >&2; exit 1");
    expect(await unitReader(failed)('batch-worker.service')).toEqual({
      ok: false,
      error: 'systemctl exited with 1: Failed to get properties: Access denied',
    });
    expect(await unitReader(systemctl('exec head -c 9000 /dev/zero'))('a.service')).toEqual({
      ok: false,
      error: 'systemctl printed more than 8192 characters',
    });
    expect(await unitReader(systemctl('exec sleep 10'), 100)('a.service')).toEqual({
      ok: false,
      error: 'systemctl gave no answer within 0.1 s',
    });
    const missing = await unitReader(join(dir, 'missing'))('a.service');
    expect(missing.ok).toBe(false);
    expect(missing.ok ? '' : missing.error).toStartWith('systemctl could not run: ');
  });

  test('answers at the timeout though the process does not end, and starts no fifth', async () => {
    // A process the kill does not end at once, as one in an uninterruptible wait: the child that
    // holds its output open keeps the read from closing for 2 seconds.
    const held = systemctl('sleep 2 & wait');
    const read = unitReader(held, 100);
    const started = Date.now();
    const answers = await Promise.all([1, 2, 3, 4].map(() => read('a.service')));
    expect(Date.now() - started).toBeLessThan(1_500);
    for (const answer of answers) {
      expect(answer).toEqual({ ok: false, error: 'systemctl gave no answer within 0.1 s' });
    }
    expect(await read('a.service')).toEqual({
      ok: false,
      error: '4 reads of systemctl killed at their timeout have not ended',
    });
  });
});
