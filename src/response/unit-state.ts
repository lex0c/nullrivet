import { type ChildProcess, spawn } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { trustedExecutable } from '../trusted-file.ts';
import type { ProcessClaims, Result } from './evidence.ts';

// What is read of the unit a freeze falls on, and whether a freeze of it could be undone: the unit's
// own state, read from systemd, not what the task or the event says of it. The daemon reads it of a
// freeze it recommends, and the broker of a freeze it is asked for, each the unit of an attestation
// alone, never one the model named, and only through systemctl show, which asks systemd for the
// unit's properties and changes nothing.

export const SYSTEMCTL_LOCATIONS = [
  '/usr/bin/systemctl',
  '/bin/systemctl',
  '/run/current-system/sw/bin/systemctl',
];
const READ_TIMEOUT_MS = 5_000;
const MAX_OUTPUT_CHARS = 8192;
// The states of /proc/<pid>/stat of a process that ended: a zombie, and a dead one, which older
// kernels write in lower case.
const ENDED_STATES = new Set(['Z', 'X', 'x']);
// A systemctl killed at its timeout that has not ended, as one held in an uninterruptible wait, is
// counted until it ends: past this many, no other is started.
const MAX_UNENDED_READS = 4;

const PROPERTIES = [
  'Id',
  'LoadState',
  'ActiveState',
  'SubState',
  'FreezerState',
  'Restart',
  'Delegate',
  'TasksCurrent',
  'InvocationID',
  'ControlGroup',
] as const;

const STATE = /^[a-z-]{1,32}$/;
const UNIT_ID = /^[A-Za-z0-9:_.\\@-]{1,255}$/;
const INVOCATION_ID = /^(?:[0-9a-f]{32})?$/;
const CONTROL_GROUP = /^(?:\/[\x21-\x7e]{0,1023})?$/;
const TASKS = /^[0-9]{1,15}$/;

export interface UnitProperties {
  // The unit's own name: of an alias, the name of the unit it stands for.
  id: string;
  loadState: string;
  activeState: string;
  subState: string;
  freezerState: string;
  // Absent of a scope, which has no restart setting.
  restart?: string;
  delegate: string;
  // Absent when systemd does not count the unit's tasks.
  tasks?: number;
  // Empty while the unit does not run.
  invocationId: string;
  controlGroup: string;
}

// Eligible: the unit runs the invocation the sensor observed, the process observed still runs in
// the control group it was observed in, and none of the unit's properties keeps a freeze from being
// undone. Ineligible: one of these fails, as `reasons` say. Unknown: the unit or the process could
// not be read, and nothing else was found against the freeze; it is never taken as eligible.
export interface UnitEligibility {
  status: 'eligible' | 'ineligible' | 'unknown';
  reasons: string[];
  properties?: UnitProperties;
}

// A service by its exact name, an instance of a template included: no pattern, no template itself,
// and no name an option could be taken for.
export const SERVICE_NAME = /^[A-Za-z0-9:_.\\][A-Za-z0-9:_.\\-]*(?:@[A-Za-z0-9:_.\\-]+)?\.service$/;

// Units whose freeze would cut the host off from its administrators, by SSH or a console, from the
// executor and the broker, or from the bus and the authorizations every thaw goes through. The
// prefixes take systemd's own units and the instances of a template: sshd@ is the unit of a
// connection when sshd is started by its socket, ssh is sshd's name on Debian and Ubuntu.
const NEVER_FROZEN = [
  'nullrivet-response.service',
  'nullrivet-response-executor.service',
  'dbus.service',
  'dbus-broker.service',
  'polkit.service',
  'sshd.service',
  'ssh.service',
  'console-getty.service',
];
const NEVER_FROZEN_PREFIXES = ['systemd-', 'sshd@', 'ssh@', 'getty@', 'serial-getty@'];

export const neverFrozen = (unit: string): boolean =>
  NEVER_FROZEN.includes(unit) || NEVER_FROZEN_PREFIXES.some((prefix) => unit.startsWith(prefix));

export type UnitReader = (unit: string) => Promise<Result<UnitProperties>>;

// What became of the process an attestation names: it runs in the control group it was observed
// in, it ended, or it runs in another.
export type ProcessFate = 'running' | 'ended' | 'moved';

// What names the process an attestation observed, and the run of the unit it ran in.
export type ProcessIdentity = Pick<
  ProcessClaims,
  'bootId' | 'pid' | 'starttime' | 'uid' | 'cgroupId' | 'unit' | 'invocationId'
>;

export type ProcessReader = (claims: ProcessIdentity) => Promise<Result<ProcessFate>>;

// The properties `systemctl show` printed of `unit`, or what is wrong with them.
export const parseUnitProperties = (text: string, unit: string): Result<UnitProperties> => {
  const values = new Map<string, string>();
  for (const line of text.split('\n')) {
    if (line === '') continue;
    const equals = line.indexOf('=');
    const name = equals < 0 ? line : line.slice(0, equals);
    if (!(PROPERTIES as readonly string[]).includes(name)) {
      return {
        ok: false,
        error: `systemctl printed a property not asked for: ${name.slice(0, 64)}`,
      };
    }
    if (values.has(name)) return { ok: false, error: `systemctl printed ${name} twice` };
    values.set(name, line.slice(equals + 1));
  }
  const required = PROPERTIES.filter((name) => name !== 'Restart' || unit.endsWith('.service'));
  const missing = required.find((name) => !values.has(name));
  if (missing !== undefined) return { ok: false, error: `systemctl did not print ${missing}` };
  const get = (name: (typeof PROPERTIES)[number]): string => values.get(name) ?? '';
  for (const name of [
    'LoadState',
    'ActiveState',
    'SubState',
    'FreezerState',
    'Delegate',
  ] as const) {
    if (!STATE.test(get(name))) return { ok: false, error: `systemctl printed an invalid ${name}` };
  }
  const restart = values.get('Restart');
  if (restart !== undefined && !STATE.test(restart)) {
    return { ok: false, error: 'systemctl printed an invalid Restart' };
  }
  if (!UNIT_ID.test(get('Id'))) return { ok: false, error: 'systemctl printed an invalid Id' };
  if (!INVOCATION_ID.test(get('InvocationID'))) {
    return { ok: false, error: 'systemctl printed an invalid InvocationID' };
  }
  if (!CONTROL_GROUP.test(get('ControlGroup'))) {
    return { ok: false, error: 'systemctl printed an invalid ControlGroup' };
  }
  // systemd prints "[not set]", or on older versions the largest 64-bit number, when it does not
  // count the unit's tasks.
  const tasks = get('TasksCurrent');
  return {
    ok: true,
    value: {
      id: get('Id'),
      loadState: get('LoadState'),
      activeState: get('ActiveState'),
      subState: get('SubState'),
      freezerState: get('FreezerState'),
      ...(restart === undefined ? {} : { restart }),
      delegate: get('Delegate'),
      ...(TASKS.test(tasks) ? { tasks: Number(tasks) } : {}),
      invocationId: get('InvocationID'),
      controlGroup: get('ControlGroup'),
    },
  };
};

// Whether the unit of `claims`, as `read` found it, may be frozen and thawed again, in the freezer
// state `freezer`: running before a freeze, frozen once it was carried out. A unit with a
// restart setting is refused: when its processes die while it is frozen, as another process of
// the same user may make them, systemd keeps it frozen and refuses to start, stop or thaw it until
// the host reboots. A delegated unit hands its control group to its own processes, and a process
// of root may undo what a freeze holds.
export const eligibilityOf = (
  claims: ProcessIdentity,
  read: Result<UnitProperties>,
  process: Result<ProcessFate>,
  freezer: 'running' | 'frozen' = 'running',
): UnitEligibility => {
  if (!read.ok) return { status: 'unknown', reasons: [read.error] };
  const unit = read.value;
  const reasons: string[] = [];
  if (process.ok && process.value === 'ended') reasons.push('the process observed ended');
  if (process.ok && process.value === 'moved') {
    reasons.push('the process observed left the control group it was observed in');
  }
  if (unit.loadState !== 'loaded') reasons.push(`the unit is ${unit.loadState}`);
  // A freeze falls on the unit systemd names, which an alias does not: the attestation's name
  // would not be the unit frozen.
  if (unit.id !== claims.unit) reasons.push(`the unit's name is an alias of ${unit.id}`);
  if (unit.invocationId !== claims.invocationId) {
    reasons.push('the unit runs another invocation than the one the sensor observed');
  }
  if (unit.activeState !== 'active') {
    reasons.push(`the unit is ${unit.activeState} (${unit.subState})`);
  }
  if (unit.freezerState !== freezer) {
    reasons.push(`the unit's freezer state is ${unit.freezerState}`);
  }
  if (unit.restart !== undefined && unit.restart !== 'no') {
    reasons.push(
      `Restart=${unit.restart}: a frozen unit whose processes die stays frozen until the host reboots`,
    );
  }
  if (unit.delegate !== 'no') reasons.push('the unit delegates its control group');
  if (claims.uid === 0) reasons.push('the process observed runs as root');
  if (reasons.length > 0) return { status: 'ineligible', reasons, properties: unit };
  if (!process.ok) return { status: 'unknown', reasons: [process.error], properties: unit };
  return { status: 'eligible', reasons, properties: unit };
};

// A reader of the process of an attestation through `/proc` and the cgroup file system, which it
// only reads. The process is the one observed when its pid has the start observed, in the boot
// observed; its control group, when the group it is in now has the inode observed: a group removed
// and made again under the same path has another.
export const processReader =
  (proc = '/proc', cgroups = '/sys/fs/cgroup'): ProcessReader =>
  async (claims) => {
    try {
      const boot = (await readFile(`${proc}/sys/kernel/random/boot_id`, 'utf8')).trim();
      if (boot !== claims.bootId) return { ok: true, value: 'ended' };
      // With hidepid, a process of another user is missing from /proc as one that ended is: the
      // first process, root's, tells the two apart.
      if (!(await exists(`${proc}/1/stat`))) {
        return {
          ok: false,
          error: `this user cannot see the processes of other users in ${proc}`,
        };
      }
      if ((await liveStart(proc, claims.pid)) !== claims.starttime) {
        return { ok: true, value: 'ended' };
      }
      const group = await cgroupOf(proc, claims.pid);
      const inode = group === null ? null : await inodeOf(`${cgroups}${group}`);
      // The same start after: the group read was the process's, not another's that took its pid.
      if ((await liveStart(proc, claims.pid)) !== claims.starttime) {
        return { ok: true, value: 'ended' };
      }
      return { ok: true, value: inode === claims.cgroupId ? 'running' : 'moved' };
    } catch (error) {
      return { ok: false, error: `the process could not be read: ${errorText(error)}` };
    }
  };

export const missing = (error: unknown): boolean =>
  error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ESRCH');

export const errorText = (error: unknown): string =>
  error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200);

export const exists = async (path: string): Promise<boolean> => {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (missing(error)) return false;
    throw error;
  }
};

// The start of process `pid` in clock ticks since the boot, the 22nd field of its stat, read after
// the last ")" since the command name before it may hold any character; null once it ended. A
// zombie keeps its entry, with its start, until its parent reaps it: its state, the third field,
// says it ended.
export const liveStart = async (proc: string, pid: number): Promise<string | null> => {
  let text: string;
  try {
    text = await readFile(`${proc}/${pid}/stat`, 'utf8');
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
  const fields = text.slice(text.lastIndexOf(')') + 2).split(' ');
  if (ENDED_STATES.has(fields[0] ?? '')) return null;
  return fields[19] ?? null;
};

// The control group of process `pid` in the unified hierarchy; null once it ended.
export const cgroupOf = async (proc: string, pid: number): Promise<string | null> => {
  let text: string;
  try {
    text = await readFile(`${proc}/${pid}/cgroup`, 'utf8');
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
  const line = text.split('\n').find((entry) => entry.startsWith('0::'));
  return line === undefined ? null : line.slice(3);
};

// The inode of the control group at `path`, as a decimal string; null once it was removed.
export const inodeOf = async (path: string): Promise<string | null> => {
  try {
    return (await stat(path, { bigint: true })).ino.toString();
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
};

// A reader of units through the systemctl at one of `locations` owned by root, or one that says
// there is none.
export const systemctlReader = (locations: readonly string[] = SYSTEMCTL_LOCATIONS): UnitReader => {
  const systemctl = locations.map(trustedExecutable).find((found) => found !== null) ?? null;
  if (systemctl === null) {
    const error = `no systemctl owned by root in ${locations.join(', ')}`;
    return async () => ({ ok: false, error });
  }
  return unitReader(systemctl);
};

// A reader of units through `systemctl`, which the caller found trusted, each read answered within
// `timeoutMs`.
export const unitReader = (systemctl: string, timeoutMs = READ_TIMEOUT_MS): UnitReader => {
  const unended = new Set<ChildProcess>();
  return async (unit) => {
    if (unended.size >= MAX_UNENDED_READS) {
      return {
        ok: false,
        error: `${unended.size} reads of systemctl killed at their timeout have not ended`,
      };
    }
    const shown = await show(systemctl, unit, timeoutMs, unended);
    return shown.ok ? parseUnitProperties(shown.value, unit) : shown;
  };
};

// What `systemctl show` printed of the properties of `unit`, with the empty ones, or why not. The
// answer is given at the timeout, without waiting for the process to end: it stays in `unended`
// until it does.
const show = (
  systemctl: string,
  unit: string,
  timeoutMs: number,
  unended: Set<ChildProcess>,
): Promise<Result<string>> =>
  new Promise((resolve) => {
    const child = spawn(
      systemctl,
      ['show', '--no-pager', '--all', `--property=${PROPERTIES.join(',')}`, '--', unit],
      { stdio: ['ignore', 'pipe', 'pipe'], env: { LC_ALL: 'C' } },
    );
    unended.add(child);
    let stdout = '';
    let stderr = '';
    let overflow = false;
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
      if (stdout.length > MAX_OUTPUT_CHARS) {
        overflow = true;
        child.kill('SIGKILL');
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 1024) stderr += chunk.toString();
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve({ ok: false, error: `systemctl gave no answer within ${timeoutMs / 1000} s` });
    }, timeoutMs);
    child.once('error', (error) => {
      clearTimeout(timer);
      unended.delete(child);
      resolve({ ok: false, error: `systemctl could not run: ${error.message}` });
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      unended.delete(child);
      if (overflow) {
        resolve({ ok: false, error: `systemctl printed more than ${MAX_OUTPUT_CHARS} characters` });
      } else if (code !== 0) {
        const first = stderr.trim().split('\n')[0]?.slice(0, 200) ?? '';
        resolve({ ok: false, error: `systemctl exited with ${code}: ${first}` });
      } else {
        resolve({ ok: true, value: stdout });
      }
    });
  });
