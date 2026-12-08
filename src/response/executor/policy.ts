import { fail, Invalid, integer, matching, object } from '../../config-fields.ts';
import { errorMessage } from '../../errors.ts';
import { repeatedKey } from '../../json-keys.ts';
import { USER_NAME } from '../../users.ts';
import { MAX_RESPONSE_SECONDS, MIN_RESPONSE_SECONDS } from '../actions.ts';
import { MAX_UNIT_NAME, type Result } from '../evidence.ts';
import { type PolicyUser, type PolicyUsers, readPolicyFile, systemUsers } from '../policy.ts';

// The executor's policy: the one user whose requests it takes, the broker's, the units it may
// freeze, by their exact names, how many of them may be frozen at once, and the longest freeze.
// Root writes it, apart from the broker's policy, and the executor reads it when it starts:
// whatever the broker asks, no unit outside this list is frozen, and none for longer. systemd
// checks the same units again, by the polkit rule root writes for the executor's user.

export interface ExecutorPolicy {
  broker: PolicyUser;
  units: readonly string[];
  maxActive: number;
  maxSeconds: number;
}

export const EXECUTOR_POLICY_PATH = '/etc/nullrivet-response-executor/policy.json';

const MAX_UNITS = 256;

// A service by its exact name, an instance of a template included: no pattern, no template itself,
// and no name an option could be taken for.
const SERVICE_NAME = /^[A-Za-z0-9:_.\\][A-Za-z0-9:_.\\-]*(?:@[A-Za-z0-9:_.\\-]+)?\.service$/;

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

const neverFrozen = (unit: string): boolean =>
  NEVER_FROZEN.includes(unit) || NEVER_FROZEN_PREFIXES.some((prefix) => unit.startsWith(prefix));

export const parseExecutorPolicy = (
  text: string,
  users: PolicyUsers = systemUsers(),
): Result<ExecutorPolicy> => {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return { ok: false, error: `not JSON: ${errorMessage(error)}` };
  }
  const repeated = repeatedKey(text);
  if (repeated !== null) {
    return { ok: false, error: `the field "${repeated}" appears twice in one object` };
  }
  try {
    const root = object(value, 'the policy', ['v', 'broker', 'units', 'maxActive', 'maxSeconds']);
    if (root.v !== 1) fail('v', 'must be 1');
    const user = matching(root.broker, 'broker', USER_NAME, 'a user name');
    let uid: number | null;
    try {
      uid = users.uidOf(user);
    } catch (error) {
      return fail('broker', `cannot be resolved: ${errorMessage(error)}`);
    }
    if (uid === null) fail('broker', `names no user: ${user}`);
    if (uid === 0) fail('broker', 'is root; the broker runs as a user of its own');
    if (uid === users.ownUid) fail('broker', "is the executor's own user");
    if (uid === users.overflowUid) {
      fail(
        'broker',
        'is the overflow user, which the kernel gives the processes of other user namespaces',
      );
    }
    if (!Array.isArray(root.units) || root.units.length < 1 || root.units.length > MAX_UNITS) {
      fail('units', `must list 1 to ${MAX_UNITS} units`);
    }
    const units = (root.units as unknown[]).map((unit, index) => {
      const at = `units[${index}]`;
      if (typeof unit !== 'string' || unit.length > MAX_UNIT_NAME || !SERVICE_NAME.test(unit)) {
        fail(at, 'must be the exact name of a service, as web.service or worker@1.service');
      }
      if (neverFrozen(unit as string)) {
        fail(at, `is ${unit}, which the executor never freezes`);
      }
      return unit as string;
    });
    const twice = units.find((unit, index) => units.indexOf(unit) !== index);
    if (twice !== undefined) fail('units', `repeats ${twice}`);
    const maxActive = integer(root.maxActive, 'maxActive', 1, units.length);
    const maxSeconds = integer(
      root.maxSeconds,
      'maxSeconds',
      MIN_RESPONSE_SECONDS,
      MAX_RESPONSE_SECONDS,
    );
    return {
      ok: true,
      value: { broker: { user, uid: uid as number }, units, maxActive, maxSeconds },
    };
  } catch (error) {
    if (error instanceof Invalid) return { ok: false, error: error.message };
    throw error;
  }
};

export const loadExecutorPolicy = async (
  path: string,
  owner = 0,
  users: PolicyUsers = systemUsers(),
): Promise<Result<ExecutorPolicy>> => {
  const text = await readPolicyFile(path, owner);
  if (!text.ok) return text;
  const policy = parseExecutorPolicy(text.value, users);
  return policy.ok ? policy : { ok: false, error: `the policy ${path}: ${policy.error}` };
};
