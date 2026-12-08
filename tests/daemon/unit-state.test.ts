import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  eligibilityOf,
  parseUnitProperties,
  systemctlReader,
  unitReader,
} from '../../src/daemon/unit-state.ts';
import type { ProcessClaims } from '../../src/response/evidence.ts';

const SHOWN = [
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

  test('takes a running unit of the invocation observed, with no restart setting and no delegation', () => {
    expect(eligibilityOf(claims, read)).toMatchObject({ status: 'eligible', reasons: [] });
  });

  test('gives every reason a freeze of the unit could not be undone', () => {
    const shown = SHOWN.replace('Restart=no', 'Restart=always')
      .replace('Delegate=no', 'Delegate=yes')
      .replace('FreezerState=running', 'FreezerState=frozen');
    expect(
      eligibilityOf({ ...claims, uid: 0 }, parseUnitProperties(shown, claims.unit)),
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

  test('is unknown, never eligible, of a unit that could not be read', () => {
    expect(
      eligibilityOf(claims, { ok: false, error: 'systemctl gave no answer within 5 s' }),
    ).toEqual({
      status: 'unknown',
      reasons: ['systemctl gave no answer within 5 s'],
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
      '--property=LoadState,ActiveState,SubState,FreezerState,Restart,Delegate,TasksCurrent,InvocationID,ControlGroup',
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
});
