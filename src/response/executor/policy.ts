import { fail, Invalid, integer, matching, object } from '../../config-fields.ts';
import { errorMessage } from '../../errors.ts';
import { repeatedKey } from '../../json-keys.ts';
import { USER_NAME } from '../../users.ts';
import { MAX_RESPONSE_SECONDS, MIN_RESPONSE_SECONDS } from '../actions.ts';
import { MAX_UNIT_NAME, type Result } from '../evidence.ts';
import { type PolicyUser, type PolicyUsers, readPolicyFile, systemUsers } from '../policy.ts';
import { neverFrozen, SERVICE_NAME } from '../unit-state.ts';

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
