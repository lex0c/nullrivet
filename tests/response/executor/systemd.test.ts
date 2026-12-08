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

  test('kills a busctl that does not end, and holds the unit pending', async () => {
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
    // Ended, but not answered: systemd may still carry the freeze out.
    expect(control.pending('web.service')).toBe(true);
    expect(control.busy()).toBe(true);
  });

  test('holds a FreezeUnit that got no answer pending until a later ThawUnit was answered the late time ago', async () => {
    // busctl's own timeout for a freeze, an answer for a thaw; the method is the eighth argument.
    const busctl = script(
      'busctl',
      `if [ "$8" = FreezeUnit ]; then echo 'Call failed: Connection timed out' >&2; exit 1; fi`,
    );
    let now = 0;
    const control = new SystemdControl(
      busctl,
      script('systemctl', 'exit 0'),
      { ...LIMITS, lateMs: 1000 },
      5000,
      () => now,
    );
    expect(await control.freeze('web.service')).toEqual({
      ok: false,
      error: 'FreezeUnit failed: Call failed: Connection timed out',
    });
    expect(control.pending('web.service')).toBe(true);
    now = 5000;
    expect(control.pending('web.service')).toBe(true);
    expect(await control.thaw('web.service')).toEqual({ ok: true });
    now = 5999;
    expect(control.busy()).toBe(true);
    now = 6000;
    expect(control.pending('web.service')).toBe(false);
    expect(control.busy()).toBe(false);
  });

  test('holds a unit taken as having a call with no answer pending as one it sent itself', async () => {
    let now = 0;
    const control = new SystemdControl(
      script('busctl', 'exit 0'),
      script('systemctl', 'exit 0'),
      { ...LIMITS, lateMs: 1000 },
      5000,
      () => now,
    );
    control.assumeUnanswered('web.service');
    expect(control.pending('web.service')).toBe(true);
    expect(await control.thaw('web.service')).toEqual({ ok: true });
    now = 999;
    expect(control.pending('web.service')).toBe(true);
    now = 1000;
    expect(control.pending('web.service')).toBe(false);
  });

  test('holds a ThawUnit that got no answer pending as a FreezeUnit, until a later read was answered the late time ago', async () => {
    writeFileSync(join(dir, 'shown'), SHOWN);
    let now = 0;
    const control = new SystemdControl(
      script('busctl', "echo 'Call failed: Connection timed out' >&2; exit 1"),
      script('systemctl', `cat '${dir}/shown'`),
      { ...LIMITS, lateMs: 1000 },
      5000,
      () => now,
    );
    expect(await control.thaw('web.service')).toMatchObject({ ok: false });
    expect(control.pending('web.service')).toBe(true);
    now = 10;
    expect(await control.show('web.service')).toMatchObject({ ok: true });
    now = 1009;
    expect(control.pending('web.service')).toBe(true);
    now = 1010;
    expect(control.pending('web.service')).toBe(false);
  });

  test('takes no answer to a call sent before one that got none as the end of its wait', async () => {
    // The thaw is sent first and answered last; the freeze, sent after it, gets no answer.
    const busctl = script(
      'busctl',
      `if [ "$8" = ThawUnit ]; then sleep 0.3; exit 0; fi; echo 'Call failed: Connection timed out' >&2; exit 1`,
    );
    let now = 0;
    const control = new SystemdControl(
      busctl,
      script('systemctl', 'exit 0'),
      { ...LIMITS, answerMs: 2000, lateMs: 1000 },
      5000,
      () => now,
    );
    const thaw = control.thaw('web.service');
    now = 1;
    expect(await control.freeze('web.service')).toMatchObject({ ok: false });
    expect(await thaw).toEqual({ ok: true });
    now = 5000;
    expect(control.pending('web.service')).toBe(true);
  });

  test('takes a call refused as not carried out, and not as an answer that ends a wait', async () => {
    let now = 0;
    const busctl = script('busctl', "echo 'Call failed: Access denied' >&2; exit 1");
    const control = new SystemdControl(
      busctl,
      script('systemctl', 'exit 0'),
      { ...LIMITS, lateMs: 1000 },
      5000,
      () => now,
    );
    expect(await control.freeze('sshd.service')).toMatchObject({ ok: false });
    expect(control.pending('sshd.service')).toBe(false);
    control.assumeUnanswered('web.service');
    expect(await control.thaw('web.service')).toMatchObject({ ok: false });
    now = 5000;
    expect(control.pending('web.service')).toBe(true);
  });

  test('answers at the grace a busctl not seen to end once killed, and holds it pending', async () => {
    // A process of another session keeps the call's stderr open past the kill of its group.
    const busctl = script('busctl', 'setsid sleep 1 & sleep 5');
    const control = new SystemdControl(busctl, script('systemctl', 'exit 0'), LIMITS);
    expect(await control.thaw('web.service')).toEqual({
      ok: false,
      error: 'ThawUnit got no answer in 0.3 seconds, and busctl was not seen to end once killed',
    });
    expect(control.pending('web.service')).toBe(true);
    expect(control.busy()).toBe(true);
    // Once it ended, the call it may have sent is still waited for.
    await Bun.sleep(1500);
    expect(control.pending('web.service')).toBe(true);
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
