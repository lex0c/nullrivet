import { isObject } from '../../config-fields.ts';
import { utcTime } from '../../utc-time.ts';
import {
  BOOT_ID,
  INVOCATION_ID,
  isU64,
  MAX_PID,
  MAX_UNIT_NAME,
  type Result,
  UNIT_NAME,
} from '../evidence.ts';
import { REQUEST_ID } from '../protocol.ts';
import type { ExecutorReading, FreezeAnswer, FreezeOrder, ThawAnswer } from './executor.ts';

// The executor's socket, which the broker alone reaches: the broker writes one line, a request of
// JSON, and is answered with one line. `freeze` carries out the freeze of an approved request,
// `thaw` the revert of requests, `clear` the emergency stop, and `read` tells the freezes the
// executor holds. Times are UTC, as ISO 8601 writes them.

export type ExecutorRequest =
  | { type: 'freeze'; order: FreezeOrder }
  | { type: 'thaw'; ids: string[] }
  | { type: 'clear' }
  | { type: 'read' };

const MAX_IDS = 4096;
const MAX_UID = 4_294_967_294;

const refused = (error: string): { ok: false; error: string } => ({ ok: false, error });

const fieldsAre = (value: Record<string, unknown>, keys: readonly string[]): boolean =>
  Object.keys(value).sort().join(',') === [...keys].sort().join(',');

const readProcess = (value: unknown): Result<FreezeOrder['process']> => {
  if (!isObject(value)) return refused('process must be an object');
  const fields = ['bootId', 'pid', 'starttime', 'uid', 'cgroupId', 'invocationId'];
  if (!fieldsAre(value, fields)) return refused(`process must hold ${fields.join(', ')} alone`);
  const { bootId, pid, starttime, uid, cgroupId, invocationId } = value;
  if (typeof bootId !== 'string' || !BOOT_ID.test(bootId)) {
    return refused('process.bootId must be a boot id');
  }
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid < 1 || pid > MAX_PID) {
    return refused(`process.pid must be an integer from 1 to ${MAX_PID}`);
  }
  if (typeof uid !== 'number' || !Number.isInteger(uid) || uid < 0 || uid > MAX_UID) {
    return refused(`process.uid must be an integer from 0 to ${MAX_UID}`);
  }
  if (!isU64(starttime) || !isU64(cgroupId)) {
    return refused('process.starttime and process.cgroupId must be decimal text of 64-bit numbers');
  }
  if (typeof invocationId !== 'string' || !INVOCATION_ID.test(invocationId)) {
    return refused('process.invocationId must be 32 lower-case hexadecimal digits');
  }
  return { ok: true, value: { bootId, pid, starttime, uid, cgroupId, invocationId } };
};

export const readExecutorRequest = (value: unknown): Result<ExecutorRequest> => {
  if (!isObject(value)) return refused('a request must be an object');
  if (value.v !== 1) return refused('v must be 1');
  switch (value.type) {
    case 'freeze': {
      if (!fieldsAre(value, ['v', 'type', 'id', 'unit', 'endsAt', 'process'])) {
        return refused('a freeze holds v, type, id, unit, endsAt and process alone');
      }
      const { id, unit, endsAt } = value;
      if (typeof id !== 'string' || !REQUEST_ID.test(id)) return refused('id must be a UUID');
      if (typeof unit !== 'string' || unit.length > MAX_UNIT_NAME || !UNIT_NAME.test(unit)) {
        return refused('unit must be the name of a systemd service');
      }
      const end = utcTime(endsAt);
      if (end === null) return refused('endsAt must be a UTC time');
      const process = readProcess(value.process);
      if (!process.ok) return process;
      return {
        ok: true,
        value: { type: 'freeze', order: { id, unit, endsAt: end, process: process.value } },
      };
    }
    case 'thaw': {
      if (!fieldsAre(value, ['v', 'type', 'ids']))
        return refused('a thaw holds v, type and ids alone');
      const { ids } = value;
      if (!Array.isArray(ids) || ids.length < 1 || ids.length > MAX_IDS) {
        return refused(`ids must list 1 to ${MAX_IDS} UUIDs`);
      }
      const bad = ids.findIndex((id) => typeof id !== 'string' || !REQUEST_ID.test(id));
      if (bad !== -1) return refused(`ids[${bad}] must be a UUID`);
      return { ok: true, value: { type: 'thaw', ids: ids as string[] } };
    }
    case 'clear':
    case 'read':
      if (!fieldsAre(value, ['v', 'type']))
        return refused(`a ${value.type} holds v and type alone`);
      return { ok: true, value: { type: value.type } };
    default:
      return refused('type must be freeze, thaw, clear or read');
  }
};

const iso = (time: number): string => new Date(time).toISOString();

// The line that answers a request, or one the executor could not read.
export const answerLine = (
  answer:
    | FreezeAnswer
    | ThawAnswer
    | ExecutorReading
    | { state: 'refused'; refusal: 'malformed'; reasons: string[] },
): string =>
  JSON.stringify(
    'freezes' in answer
      ? {
          v: 1,
          state: 'read',
          freezes: answer.freezes.map((freeze) => ({ ...freeze, endsAt: iso(freeze.endsAt) })),
          busy: answer.busy,
          problem: answer.problem,
        }
      : { v: 1, ...answer },
  );
