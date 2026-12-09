import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  lstatSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { errorMessage } from '../errors.ts';
import { tryLock } from '../sandbox/changeset/dirfd.ts';
import { USER_NAME } from '../users.ts';
import { utcTime } from '../utc-time.ts';
import type { AdapterName } from './adapters/adapter.ts';
import { type AutomaticReason, isAutomaticReason } from './automatic.ts';
import { TOKEN } from './evidence.ts';
import { type BrokerRequest, REQUEST_ID, readRequest } from './protocol.ts';

// The broker's journal: what it was asked, what was decided and by whom, and what it carried out,
// one JSON line an entry, each written and synced to the disk before the broker acts on it or
// answers. The broker rebuilds from it, when it starts, every request still of use: the
// observations already consumed, the requests and their ids, and the responses that count against
// the policy's limits. Each line names the SHA-256 of the line before it, so that a line changed,
// removed or put between two others breaks the chain. A write that fails is recorded in a file
// beside the journal, which holds the broker until a person removes it: the journal alone cannot
// tell, after a restart, a line whose sync failed from one written whole.

// Who asked or decided: the uid the kernel gave the connection, and the user the policy names.
export interface Party {
  uid: number;
  user: string;
}

// What approved a response with no administrator: the broker's automatic policy, by the hash of
// its text, on the evidence of this issuer's detection.
export interface Authorization {
  mode: 'automatic';
  policyHash: string;
  issuer: string;
  rule: string;
}

export type JournalEntry =
  // The first entry of a journal: the adapter its responses are carried out by. A journal of the
  // dry run, whose responses changed nothing, is never taken as one of blocks in force.
  | { type: 'opened'; adapter: AdapterName }
  | { type: 'requested'; client: Party; request: BrokerRequest; expiresAt: number }
  // Written before the response is carried out: an approval with no outcome after it is one whose
  // outcome is not known. An administrator approved it, `by`, or the broker's automatic policy,
  // `authorization`: never both.
  | { type: 'approved'; id: string; by: Party; endsAt: number }
  | { type: 'approved'; id: string; authorization: Authorization; endsAt: number }
  // A request evaluated by the automatic policy in its shadow, written before it waits for an
  // administrator: what the automatic mode would have done, which approves nothing.
  | {
      type: 'shadow-evaluated';
      id: string;
      eligible: boolean;
      reason: AutomaticReason;
      policyHash: string;
    }
  // A request of a client that allows the automatic mode, which the automatic policy did not
  // approve: it waits for an administrator.
  | { type: 'automatic-declined'; id: string; reason: AutomaticReason; policyHash: string }
  // The automatic approvals are suspended until an administrator rearms them: by the breaker, by
  // an administrator, `by`, or by the emergency stop, whose own entry holds it.
  | { type: 'tripped'; why: string; by?: Party }
  | { type: 'rearmed'; by: Party }
  | { type: 'applied'; id: string }
  | { type: 'failed'; id: string; error: string }
  | { type: 'denied'; id: string; by: Party }
  // A response an administrator ended before its end: written before its block is removed, which
  // the broker then removes until it is read back gone.
  | { type: 'reverted'; id: string; by: Party }
  // A response the firewall no longer held before its end, with no decision of the broker's, as
  // after a reload of the firewall: it is not carried out again.
  | { type: 'lost'; id: string }
  // A response the firewall no longer held at its end, as the kernel removed it.
  | { type: 'ended'; id: string }
  // A request no one decided before its evidence grew too old: written once the broker sees it,
  // so that no clock set back after a restart makes it pending again.
  | { type: 'expired'; id: string }
  // A response ended, as its action may leave it on the host, that a reading first showed undone:
  // its block removed or its unit thawed. The broker keeps the request for its horizon past it,
  // whatever restarts between, so that a client following it is told it undone.
  | { type: 'undone'; id: string }
  // The stop holds from when it was asked, `askedAt`; its entry is written once the operation under
  // way ends, and its `at` is that time, so that the journal's times never go back. A stop its file
  // held and the journal did not, as after a crash before its entry, is written once the broker
  // reads the file, with who asked it when the file names them.
  | { type: 'stopped'; by?: Party; askedAt: number }
  | { type: 'resumed'; by: Party };

export interface JournalRecord {
  seq: number;
  at: number;
  entry: JournalEntry;
}

const GENESIS = '0'.repeat(64);
const MAX_ERROR_CHARS = 500;

const hashOf = (line: string): string => createHash('sha256').update(line, 'utf8').digest('hex');

const iso = (time: number): string => new Date(time).toISOString();

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const partyOf = (value: unknown): Party | null =>
  isObject(value) &&
  Object.keys(value).length === 2 &&
  typeof value.uid === 'number' &&
  Number.isSafeInteger(value.uid) &&
  value.uid >= 0 &&
  typeof value.user === 'string' &&
  USER_NAME.test(value.user)
    ? { uid: value.uid, user: value.user }
    : null;

const idOf = (value: unknown): string | null =>
  typeof value === 'string' && REQUEST_ID.test(value) ? value : null;

const isPolicyHash = (value: unknown): value is string =>
  typeof value === 'string' && /^sha256:[0-9a-f]{64}$/.test(value);

const authorizationOf = (value: unknown): Authorization | null =>
  isObject(value) &&
  Object.keys(value).sort().join(',') === 'issuer,mode,policyHash,rule' &&
  value.mode === 'automatic' &&
  isPolicyHash(value.policyHash) &&
  typeof value.issuer === 'string' &&
  TOKEN.test(value.issuer) &&
  typeof value.rule === 'string' &&
  TOKEN.test(value.rule)
    ? { mode: 'automatic', policyHash: value.policyHash, issuer: value.issuer, rule: value.rule }
    : null;

// The fields of an entry as its line writes them, besides v, seq, at and prev.
const fieldsOf = (entry: JournalEntry): Record<string, unknown> => {
  switch (entry.type) {
    case 'requested': {
      // The request as its client wrote it, so that a replay reads it as the broker did.
      const { id, evidence, ...request } = entry.request;
      return {
        type: entry.type,
        id,
        client: entry.client,
        request: { ...request, evidence: { v: 1, ...evidence } },
        expiresAt: iso(entry.expiresAt),
      };
    }
    case 'approved':
      return 'by' in entry
        ? { type: entry.type, id: entry.id, by: entry.by, endsAt: iso(entry.endsAt) }
        : {
            type: entry.type,
            id: entry.id,
            authorization: entry.authorization,
            endsAt: iso(entry.endsAt),
          };
    case 'tripped':
      return {
        type: entry.type,
        why: entry.why.slice(0, MAX_ERROR_CHARS),
        ...(entry.by === undefined ? {} : { by: entry.by }),
      };
    case 'failed':
      return { type: entry.type, id: entry.id, error: entry.error.slice(0, MAX_ERROR_CHARS) };
    case 'stopped':
      return {
        type: entry.type,
        ...(entry.by === undefined ? {} : { by: entry.by }),
        askedAt: iso(entry.askedAt),
      };
    default:
      return entry;
  }
};

// Reads the entry of a line's fields, or null when they are not one.
const readEntry = (fields: Record<string, unknown>): JournalEntry | null => {
  const keys = Object.keys(fields).sort().join(',');
  const id = idOf(fields.id);
  switch (fields.type) {
    case 'requested': {
      const client = partyOf(fields.client);
      const expiresAt = utcTime(fields.expiresAt);
      if (keys !== 'client,expiresAt,id,request,type' || client === null || expiresAt === null) {
        return null;
      }
      if (!isObject(fields.request)) return null;
      const request = readRequest({ v: 1, type: 'request', id: fields.id, ...fields.request });
      return request.ok ? { type: 'requested', client, request: request.value, expiresAt } : null;
    }
    case 'approved': {
      const endsAt = utcTime(fields.endsAt);
      if (id === null || endsAt === null) return null;
      if (keys === 'authorization,endsAt,id,type') {
        const authorization = authorizationOf(fields.authorization);
        return authorization === null ? null : { type: 'approved', id, authorization, endsAt };
      }
      const by = partyOf(fields.by);
      return keys === 'by,endsAt,id,type' && by !== null
        ? { type: 'approved', id, by, endsAt }
        : null;
    }
    case 'shadow-evaluated':
      return keys === 'eligible,id,policyHash,reason,type' &&
        id !== null &&
        typeof fields.eligible === 'boolean' &&
        isAutomaticReason(fields.reason) &&
        fields.eligible === (fields.reason === 'policy-satisfied') &&
        isPolicyHash(fields.policyHash)
        ? {
            type: 'shadow-evaluated',
            id,
            eligible: fields.eligible,
            reason: fields.reason,
            policyHash: fields.policyHash,
          }
        : null;
    case 'automatic-declined':
      return keys === 'id,policyHash,reason,type' &&
        id !== null &&
        isAutomaticReason(fields.reason) &&
        fields.reason !== 'policy-satisfied' &&
        isPolicyHash(fields.policyHash)
        ? {
            type: 'automatic-declined',
            id,
            reason: fields.reason,
            policyHash: fields.policyHash,
          }
        : null;
    case 'tripped': {
      if (typeof fields.why !== 'string') return null;
      if (keys === 'type,why') return { type: 'tripped', why: fields.why };
      const by = partyOf(fields.by);
      return keys === 'by,type,why' && by !== null
        ? { type: 'tripped', why: fields.why, by }
        : null;
    }
    case 'rearmed': {
      const by = partyOf(fields.by);
      return keys === 'by,type' && by !== null ? { type: 'rearmed', by } : null;
    }
    case 'opened':
      return keys === 'adapter,type' &&
        (fields.adapter === 'nftables' || fields.adapter === 'dry-run')
        ? { type: 'opened', adapter: fields.adapter }
        : null;
    case 'applied':
    case 'expired':
    case 'lost':
    case 'ended':
    case 'undone':
      return keys === 'id,type' && id !== null ? { type: fields.type, id } : null;
    case 'failed':
      return keys === 'error,id,type' && id !== null && typeof fields.error === 'string'
        ? { type: 'failed', id, error: fields.error }
        : null;
    case 'denied':
    case 'reverted': {
      const by = partyOf(fields.by);
      return keys === 'by,id,type' && id !== null && by !== null
        ? { type: fields.type, id, by }
        : null;
    }
    case 'stopped': {
      const askedAt = utcTime(fields.askedAt);
      if (askedAt === null) return null;
      if (keys === 'askedAt,type') return { type: 'stopped', askedAt };
      const by = partyOf(fields.by);
      return keys === 'askedAt,by,type' && by !== null ? { type: 'stopped', by, askedAt } : null;
    }
    case 'resumed': {
      const by = partyOf(fields.by);
      return keys === 'by,type' && by !== null ? { type: 'resumed', by } : null;
    }
    default:
      return null;
  }
};

// Syncs a directory, so that a file made, renamed or removed in it stays so after a crash.
export const syncDirectory = (directory: string): void => {
  const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
};

// The file that records a write of the journal at `path` that failed.
const failurePath = (path: string): string => `${path}.failed`;

// Records a write that failed, synced with its directory before it returns. The file's presence is
// what holds the broker; its content tells the person what failed, and may not fit on the full
// disk that made the write fail: why it was left out is returned, or null.
const recordFailure = (
  marker: string,
  failure: { at: string; seq: number; error: string },
): string | null => {
  const fd = openSync(
    marker,
    constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW,
    0o600,
  );
  let left: string | null = null;
  try {
    writeSync(fd, `${JSON.stringify({ v: 1, ...failure })}\n`);
    fsyncSync(fd);
  } catch (error) {
    left = errorMessage(error);
  } finally {
    closeSync(fd);
  }
  syncDirectory(dirname(marker));
  return left;
};

// What a record of a failed write says failed, or null when it does not say.
const failedWrite = (text: string): string | null => {
  try {
    const failure: unknown = JSON.parse(text);
    return isObject(failure) &&
      typeof failure.seq === 'number' &&
      typeof failure.at === 'string' &&
      typeof failure.error === 'string'
      ? `the write of entry ${failure.seq} failed at ${failure.at}: ${failure.error}`
      : null;
  } catch {
    return null;
  }
};

// The failed write a run before recorded, as the reason the journal takes no entry, or null. A
// record that cannot be read holds the broker as well.
const failureOf = (marker: string): string | null => {
  let text: string;
  try {
    const fd = openSync(marker, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      text = readFileSync(fd, 'utf8');
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    text = '';
  }
  return `${failedWrite(text) ?? 'a write failed'}; ${marker} holds the broker until it is removed`;
};

// A file of this user that neither its group nor others can open, with one link.
export const fileProblem = (fd: number, path: string): string | null => {
  const info = fstatSync(fd);
  return !info.isFile()
    ? `${path} is not a regular file`
    : info.uid !== process.getuid?.()
      ? `${path} belongs to another user`
      : (info.mode & 0o077) !== 0
        ? `${path} can be opened by its group or by others`
        : info.nlink !== 1
          ? `${path} has more than one link`
          : null;
};

export interface OpenedJournal {
  journal: Journal;
  // The entries of the lines before the first that breaks the chain, all of them when none does.
  records: JournalRecord[];
  // An entry whose writing a crash cut off, which the broker never acted on and which is removed:
  // what was cut, for the broker to tell.
  repaired: string | null;
}

export class Journal {
  private closed = false;

  private constructor(
    private readonly fd: number,
    private readonly path: string,
    private last: { seq: number; hash: string },
    private broken: string | null,
  ) {}

  // Opens the journal at `path`, made when it does not exist, and reads it whole. A last line
  // without its line break is a write a crash cut off, before it was synced and before the broker
  // acted on it: it is removed, unless a failed write was recorded, whose remains a person reads.
  // Any other line that is not an entry in its place in the chain breaks the journal, as a failed
  // write recorded does, and it then takes no entry: the broker takes no request until a person
  // looks at it. The journal is locked while it is open: a second broker on it would cut off the
  // line the first is writing, or write a chain of its own into the same file.
  static open(path: string): OpenedJournal {
    let created = false;
    try {
      lstatSync(path);
    } catch {
      created = true;
    }
    const fd = openSync(
      path,
      constants.O_RDWR | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      const problem = fileProblem(fd, path);
      if (problem !== null) throw new Error(problem);
      if (!tryLock(fd)) throw new Error(`${path} is held by another broker`);
      if (created) syncDirectory(dirname(path));
      const failure = failureOf(failurePath(path));
      const bytes = readFileSync(fd);
      let text: string;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      } catch {
        return {
          journal: new Journal(
            fd,
            path,
            { seq: 0, hash: GENESIS },
            failure ?? `${path} is not UTF-8`,
          ),
          records: [],
          repaired: null,
        };
      }
      let repaired: string | null = null;
      const end = text.lastIndexOf('\n') + 1;
      if (end < text.length && failure === null) {
        const kept = Buffer.byteLength(text.slice(0, end));
        repaired = `the last ${bytes.length - kept} bytes of ${path}, an entry a crash cut off before it was synced, were removed`;
        ftruncateSync(fd, kept);
        fsyncSync(fd);
      }
      text = text.slice(0, end);
      const records: JournalRecord[] = [];
      let last = { seq: 0, hash: GENESIS };
      let broken: string | null = null;
      const lines = text === '' ? [] : text.slice(0, -1).split('\n');
      for (const [index, line] of lines.entries()) {
        const read = Journal.readLine(line, last);
        if (!read.ok) {
          broken = `${path} line ${index + 1}: ${read.error}`;
          break;
        }
        records.push(read.value);
        last = { seq: read.value.seq, hash: hashOf(line) };
      }
      return { journal: new Journal(fd, path, last, failure ?? broken), records, repaired };
    } catch (error) {
      closeSync(fd);
      throw error;
    }
  }

  private static readLine(
    line: string,
    last: { seq: number; hash: string },
  ): { ok: true; value: JournalRecord } | { ok: false; error: string } {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      return { ok: false, error: 'not JSON' };
    }
    if (!isObject(value)) return { ok: false, error: 'not an object' };
    const { v, seq, at, prev, ...fields } = value;
    if (v !== 1) return { ok: false, error: 'v must be 1' };
    if (seq !== last.seq + 1) return { ok: false, error: `seq must be ${last.seq + 1}` };
    if (prev !== last.hash) return { ok: false, error: 'prev is not the hash of the line before' };
    const time = utcTime(at);
    if (time === null) return { ok: false, error: 'at must be a UTC time' };
    const entry = readEntry(fields);
    if (entry === null) return { ok: false, error: 'not an entry the broker writes' };
    return { ok: true, value: { seq: seq as number, at: time, entry } };
  }

  // Why the journal takes no entry, or null.
  problem(): string | null {
    return this.broken;
  }

  // Writes `entry` and syncs it to the disk before it returns. A write that fails breaks the
  // journal, and is recorded so that a restart does not take the file as it finds it: what
  // reached the disk is not known, and no later entry may follow it.
  append(entry: JournalEntry, now: number): JournalRecord {
    if (this.broken !== null) throw new Error(`the journal takes no entry: ${this.broken}`);
    const seq = this.last.seq + 1;
    const line = JSON.stringify({
      v: 1,
      seq,
      at: iso(now),
      prev: this.last.hash,
      ...fieldsOf(entry),
    });
    try {
      const bytes = Buffer.from(`${line}\n`, 'utf8');
      let written = 0;
      while (written < bytes.length) written += writeSync(this.fd, bytes, written);
      fsyncSync(this.fd);
    } catch (error) {
      const marker = failurePath(this.path);
      this.broken = `the write of entry ${seq} failed: ${errorMessage(error)}`;
      try {
        const left = recordFailure(marker, {
          at: iso(now),
          seq,
          error: errorMessage(error).slice(0, MAX_ERROR_CHARS),
        });
        this.broken += `; ${marker} holds the broker until it is removed`;
        if (left !== null) this.broken += `, without what failed, which it could not hold: ${left}`;
      } catch (recording) {
        this.broken += `; ${marker} could not be made, and a restart may not know of the failure: ${errorMessage(recording)}`;
      }
      throw error;
    }
    this.last = { seq, hash: hashOf(line) };
    return { seq, at: now, entry };
  }

  // Closes the file once: a second close could close another file that took the descriptor since.
  close(): void {
    if (this.closed) return;
    this.closed = true;
    closeSync(this.fd);
  }
}

// The emergency stop, kept in a file of its own beside the journal: it holds when the journal is
// broken, and a stop that cannot be read is taken as one.
export const isStopped = (path: string): boolean => {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
};

// Who asked the stop its file holds, and when, or null when the file does not say: it was left
// empty by a full disk, or made by hand.
export const readStop = (path: string): { by: Party; at: number } | null => {
  let text: string;
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.size > 4096) return null;
      text = readFileSync(fd, 'utf8');
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
  let fields: unknown;
  try {
    fields = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObject(fields) || fields.v !== 1) return null;
  const by = partyOf(fields.by);
  const at = utcTime(fields.at);
  return by === null || at === null ? null : { by, at };
};

// Writes the stop and syncs its directory before it returns. The file's presence is the stop, and
// it is made before anything is written in it, so that a disk with no room left for its content
// still keeps it: who stopped it and when, which the journal holds too, may then be left out, and
// why is returned, or null.
export const writeStop = (path: string, by: Party, now: number): string | null => {
  const fd = openSync(
    path,
    constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW,
    0o600,
  );
  let left: string | null = null;
  try {
    writeSync(fd, `${JSON.stringify({ v: 1, at: iso(now), by })}\n`);
    fsyncSync(fd);
  } catch (error) {
    left = errorMessage(error);
  } finally {
    closeSync(fd);
  }
  syncDirectory(dirname(path));
  return left;
};

export const clearStop = (path: string): void => {
  try {
    unlinkSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  syncDirectory(dirname(path));
};
