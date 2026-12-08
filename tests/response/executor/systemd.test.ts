import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SystemdControl } from '../../../src/response/executor/systemd.ts';

let dir = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'systemd-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const script = (name: string, body: string): string => {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return path;
};

const SHOWN = [
  'Id=web.service',
  'LoadState=loaded',
  'ActiveState=active',
  'SubState=running',
  'FreezerState=frozen',
  'Restart=no',
  'Delegate=no',
  'TasksCurrent=3',
  'InvocationID=d130ee06d6054a7ab209d417989ae883',
  'ControlGroup=/system.slice/web.service',
].join('\n');

const LIMITS = { answerMs: 200, killMs: 100, graceMs: 100 };

describe('SystemdControl', () => {
  test('calls FreezeUnit and ThawUnit of the manager alone, in the C locale, with systemd’s time to answer', async () => {
    const busctl = script('busctl', `printf '%s\\n' "$@" >> '${dir}/args'; env > '${dir}/env'`);
    const control = new SystemdControl(busctl, script('systemctl', 'exit 0'), { answerMs: 25_000 });
    expect(await control.freeze('web.service')).toEqual({ ok: true });
    expect(await control.thaw('web.service')).toEqual({ ok: true });
    const call = (method: string) => [
      '--system',
      '--timeout=25',
      '--',
      'call',
      'org.freedesktop.systemd1',
      '/org/freedesktop/systemd1',
      'org.freedesktop.systemd1.Manager',
      method,
      's',
      'web.service',
    ];
    expect(readFileSync(join(dir, 'args'), 'utf8').split('\n')).toEqual([
      ...call('FreezeUnit'),
      ...call('ThawUnit'),
      '',
    ]);
    expect(readFileSync(join(dir, 'env'), 'utf8')).toContain('LC_ALL=C');
    expect(control.busy()).toBe(false);
  });

  test('tells the first line busctl wrote of a call systemd refused', async () => {
    const busctl = script('busctl', "echo 'Call failed: Access denied' >&2; echo more >&2; exit 1");
    const control = new SystemdControl(busctl, script('systemctl', 'exit 0'));
    expect(await control.freeze('sshd.service')).toEqual({
      ok: false,
      error: 'FreezeUnit failed: Call failed: Access denied',
    });
  });

  test('kills a busctl that does not end, and holds the unit pending until it is seen to end', async () => {
    const control = new SystemdControl(
      script('busctl', 'exec sleep 5'),
      script('systemctl', 'exit 0'),
      LIMITS,
    );
    const call = control.freeze('web.service');
    expect(control.pending('web.service')).toBe(true);
    expect(control.pending('report.service')).toBe(false);
    expect(await call).toEqual({
      ok: false,
      error: 'FreezeUnit got no answer in 0.3 seconds, and busctl was killed',
    });
    expect(control.busy()).toBe(false);
  });

  test('answers at the grace a busctl not seen to end once killed, and holds it pending until it ends', async () => {
    // A process of another session keeps the call's stderr open past the kill of its group.
    const busctl = script('busctl', 'setsid sleep 1 & sleep 5');
    const control = new SystemdControl(busctl, script('systemctl', 'exit 0'), LIMITS);
    expect(await control.thaw('web.service')).toEqual({
      ok: false,
      error: 'ThawUnit got no answer in 0.3 seconds, and busctl was not seen to end once killed',
    });
    expect(control.pending('web.service')).toBe(true);
    expect(control.busy()).toBe(true);
    const end = Date.now() + 3000;
    while (control.pending('web.service') && Date.now() < end) await Bun.sleep(20);
    expect(control.pending('web.service')).toBe(false);
  });

  test('reads a unit through systemctl show', async () => {
    writeFileSync(join(dir, 'shown'), SHOWN);
    const control = new SystemdControl(
      script('busctl', 'exit 0'),
      script('systemctl', `cat '${dir}/shown'`),
    );
    expect(await control.show('web.service')).toMatchObject({
      ok: true,
      value: { id: 'web.service', freezerState: 'frozen', tasks: 3 },
    });
  });
});
