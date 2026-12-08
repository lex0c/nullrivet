import { spawn } from 'node:child_process';
import type { ProcessClaims, Result } from '../response/evidence.ts';
import { trustedExecutable } from '../sandbox/bwrap.ts';

// What the daemon reads of a unit a freeze is recommended for, and whether a freeze of it would be
// one a later executor could undo: the unit's own state, read from systemd when the recommendation
// is made, not what the task or the event says of it. The daemon reads the unit of an attestation
// alone, never one the model named, and only through systemctl show, which asks systemd for the
// unit's properties and changes nothing.

const SYSTEMCTL_LOCATIONS = [
  '/usr/bin/systemctl',
  '/bin/systemctl',
  '/run/current-system/sw/bin/systemctl',
];
const READ_TIMEOUT_MS = 5_000;
const MAX_OUTPUT_CHARS = 8192;

const PROPERTIES = [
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
const INVOCATION_ID = /^(?:[0-9a-f]{32})?$/;
const CONTROL_GROUP = /^(?:\/[\x21-\x7e]{0,1023})?$/;
const TASKS = /^[0-9]{1,15}$/;

export interface UnitProperties {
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

// Eligible: the unit runs the invocation the sensor observed, and none of its properties keeps a
// freeze from being undone. Ineligible: one does, as `reasons` say. Unknown: the unit could not be
// read, which is never taken as eligible.
export interface UnitEligibility {
  status: 'eligible' | 'ineligible' | 'unknown';
  reasons: string[];
  properties?: UnitProperties;
}

export type UnitReader = (unit: string) => Promise<Result<UnitProperties>>;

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

// Whether the unit of `claims`, as `read` found it, may be frozen and thawed again. A unit with a
// restart setting is refused: when its processes die while it is frozen, as another process of
// the same user may make them, systemd keeps it frozen and refuses to start, stop or thaw it until
// the host reboots. A delegated unit hands its control group to its own processes, and a process
// of root may undo what a freeze holds.
export const eligibilityOf = (
  claims: ProcessClaims,
  read: Result<UnitProperties>,
): UnitEligibility => {
  if (!read.ok) return { status: 'unknown', reasons: [read.error] };
  const unit = read.value;
  const reasons: string[] = [];
  if (unit.loadState !== 'loaded') reasons.push(`the unit is ${unit.loadState}`);
  if (unit.invocationId !== claims.invocationId) {
    reasons.push('the unit runs another invocation than the one the sensor observed');
  }
  if (unit.activeState !== 'active') {
    reasons.push(`the unit is ${unit.activeState} (${unit.subState})`);
  }
  if (unit.freezerState !== 'running') {
    reasons.push(`the unit's freezer state is ${unit.freezerState}`);
  }
  if (unit.restart !== undefined && unit.restart !== 'no') {
    reasons.push(
      `Restart=${unit.restart}: a frozen unit whose processes die stays frozen until the host reboots`,
    );
  }
  if (unit.delegate !== 'no') reasons.push('the unit delegates its control group');
  if (claims.uid === 0) reasons.push('the process observed runs as root');
  return { status: reasons.length === 0 ? 'eligible' : 'ineligible', reasons, properties: unit };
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

// A reader of units through `systemctl`, which the caller found trusted, each read given
// `timeoutMs` to end.
export const unitReader =
  (systemctl: string, timeoutMs = READ_TIMEOUT_MS): UnitReader =>
  async (unit) => {
    const shown = await show(systemctl, unit, timeoutMs);
    return shown.ok ? parseUnitProperties(shown.value, unit) : shown;
  };

// What `systemctl show` printed of the properties of `unit`, with the empty ones, or why not.
const show = (systemctl: string, unit: string, timeoutMs: number): Promise<Result<string>> =>
  new Promise((resolve) => {
    const child = spawn(
      systemctl,
      ['show', '--no-pager', '--all', `--property=${PROPERTIES.join(',')}`, '--', unit],
      { stdio: ['ignore', 'pipe', 'pipe'], env: { LC_ALL: 'C' } },
    );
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
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.once('error', (error) => {
      clearTimeout(timer);
      resolve({ ok: false, error: `systemctl could not run: ${error.message}` });
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (timedOut) {
        resolve({
          ok: false,
          error: `systemctl gave no answer within ${timeoutMs / 1000} s`,
        });
      } else if (overflow) {
        resolve({ ok: false, error: `systemctl printed more than ${MAX_OUTPUT_CHARS} characters` });
      } else if (code !== 0) {
        const first = stderr.trim().split('\n')[0]?.slice(0, 200) ?? '';
        resolve({ ok: false, error: `systemctl exited with ${code}: ${first}` });
      } else {
        resolve({ ok: true, value: stdout });
      }
    });
  });
