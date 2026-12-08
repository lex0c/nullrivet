import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  liveProcessReader,
  type Pidfds,
  populatedReader,
  processProblems,
  systemPidfds,
} from '../../../src/response/executor/process.ts';
import type { ProcessIdentity, UnitProperties } from '../../../src/response/unit-state.ts';

const OWN = process.getuid?.() as number;

let child: ReturnType<typeof Bun.spawn> | null = null;
afterEach(() => {
  child?.kill('SIGKILL');
  child = null;
});

// A process of this user, and its identity as a sensor would have observed it.
const observed = (): ProcessIdentity => {
  child = Bun.spawn(['sleep', '30']);
  const pid = child.pid;
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  const starttime = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] as string;
  const cgroup = (readFileSync(`/proc/${pid}/cgroup`, 'utf8').match(/^0::(.*)$/m) as string[])[1];
  return {
    bootId: readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(),
    pid,
    starttime,
    uid: OWN,
    cgroupId: statSync(`/sys/fs/cgroup${cgroup}`, { bigint: true }).ino.toString(),
    unit: 'web.service',
    invocationId: 'd130ee06d6054a7ab209d417989ae883',
  };
};

const cgroupOf = (pid: number): string =>
  (readFileSync(`/proc/${pid}/cgroup`, 'utf8').match(/^0::(.*)$/m) as string[])[1] as string;

describe.if(process.platform === 'linux')('liveProcessReader', () => {
  test('reads the uids and the control group of the process the order names', async () => {
    const identity = observed();
    expect(await liveProcessReader()(identity)).toEqual({
      ok: true,
      value: { fate: 'running', uids: [OWN, OWN, OWN, OWN], cgroup: cgroupOf(identity.pid) },
    });
  });

  test('takes another start, another boot or an ended process as the process ended', async () => {
    const identity = observed();
    const read = liveProcessReader();
    expect(await read({ ...identity, starttime: '1' })).toEqual({
      ok: true,
      value: { fate: 'ended' },
    });
    expect(await read({ ...identity, bootId: '00000000-1111-4222-8333-444444444444' })).toEqual({
      ok: true,
      value: { fate: 'ended' },
    });
    child?.kill('SIGKILL');
    await child?.exited;
    expect(await read(identity)).toEqual({ ok: true, value: { fate: 'ended' } });
  });

  test('tells a process in another control group than the one observed', async () => {
    const identity = observed();
    expect(await liveProcessReader()({ ...identity, cgroupId: '1' })).toMatchObject({
      ok: true,
      value: { fate: 'moved' },
    });
  });

  test('takes nothing it read of a process whose pidfd says it ended during the reads', async () => {
    const identity = observed();
    const system = systemPidfds();
    const endedMeanwhile: Pidfds = { ...system, ended: () => true };
    expect(await liveProcessReader('/proc', '/sys/fs/cgroup', endedMeanwhile)(identity)).toEqual({
      ok: true,
      value: { fate: 'ended' },
    });
    const gone: Pidfds = { ...system, open: () => null };
    expect(await liveProcessReader('/proc', '/sys/fs/cgroup', gone)(identity)).toEqual({
      ok: true,
      value: { fate: 'ended' },
    });
  });

  test('tells a pidfd that cannot be opened', async () => {
    const identity = observed();
    const failing: Pidfds = {
      ...systemPidfds(),
      open: () => {
        throw new Error('pidfd_open failed with errno 24');
      },
    };
    expect(await liveProcessReader('/proc', '/sys/fs/cgroup', failing)(identity)).toEqual({
      ok: false,
      error: 'the process could not be read: pidfd_open failed with errno 24',
    });
  });
});

describe('processProblems', () => {
  const identity: ProcessIdentity = {
    bootId: '3f1c9d2e-8a4b-4c6d-9e0f-1a2b3c4d5e6f',
    pid: 1842,
    starttime: '1203384',
    uid: 1001,
    cgroupId: '7421',
    unit: 'web.service',
    invocationId: 'd130ee06d6054a7ab209d417989ae883',
  };
  const unit = { controlGroup: '/system.slice/web.service' } as UnitProperties;
  const live = (uids: number[], cgroup = '/system.slice/web.service') => ({ uids, cgroup });

  test('takes a process of the uid observed in the unit or a group below it', () => {
    expect(processProblems(identity, live([1001, 1001, 1001, 1001]), unit)).toEqual([]);
    expect(
      processProblems(
        identity,
        live([1001, 1001, 1001, 1001], '/system.slice/web.service/worker'),
        unit,
      ),
    ).toEqual([]);
  });

  test('refuses a uid of root, another effective uid, and a group outside the unit', () => {
    expect(processProblems(identity, live([1001, 1001, 0, 1001]), unit)).toEqual([
      'the process observed runs with the uid of root',
    ]);
    expect(processProblems(identity, live([1002, 1002, 1002, 1002]), unit)).toEqual([
      'the process observed runs as uid 1002, not the uid 1001 observed',
    ]);
    expect(
      processProblems(
        identity,
        live([1001, 1001, 1001, 1001], '/system.slice/web.service-other'),
        unit,
      ),
    ).toEqual(['the process observed is not in the control group of web.service']);
    expect(
      processProblems(identity, live([1001, 1001, 1001, 1001]), {
        controlGroup: '',
      } as UnitProperties),
    ).toEqual(['the process observed is not in the control group of web.service']);
  });
});

describe.if(process.platform === 'linux')('populatedReader', () => {
  let root = '';
  afterEach(() => {
    if (root !== '') rmSync(root, { recursive: true, force: true });
    root = '';
  });

  test('reads populated from cgroup.events, and takes a group removed or unnamed as empty', async () => {
    root = mkdtempSync(join(tmpdir(), 'cgroups-'));
    mkdirSync(join(root, 'system.slice/web.service'), { recursive: true });
    const events = join(root, 'system.slice/web.service/cgroup.events');
    const read = populatedReader(root);
    writeFileSync(events, 'populated 1\nfrozen 1\n');
    expect(await read('/system.slice/web.service')).toEqual({ ok: true, value: true });
    writeFileSync(events, 'populated 0\nfrozen 1\n');
    expect(await read('/system.slice/web.service')).toEqual({ ok: true, value: false });
    expect(await read('/system.slice/gone.service')).toEqual({ ok: true, value: false });
    expect(await read('')).toEqual({ ok: true, value: false });
    writeFileSync(events, 'frozen 1\n');
    expect(await read('/system.slice/web.service')).toEqual({
      ok: false,
      error: `${events} holds no populated line`,
    });
    expect(await read('/system.slice/../../etc')).toMatchObject({ ok: false });
    expect(await read('system.slice/web.service')).toMatchObject({ ok: false });
  });

  test('reads the group of this process as holding one', async () => {
    expect(await populatedReader()(cgroupOf(process.pid))).toEqual({ ok: true, value: true });
  });
});
