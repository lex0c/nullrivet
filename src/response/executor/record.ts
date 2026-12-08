import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';
import { tryLock } from '../../sandbox/changeset/dirfd.ts';
import { utcTime } from '../../utc-time.ts';
import { BOOT_ID, INVOCATION_ID, MAX_UNIT_NAME } from '../evidence.ts';
import { fileProblem, syncDirectory } from '../journal.ts';
import { REQUEST_ID } from '../protocol.ts';

// The executor's record: each freeze it carries out, written and synced to the disk before it asks
// systemd for it, the thaw asked of it before systemd is asked for that, and its end once systemd
// was read back thawed. It is what the executor thaws from when it starts, whatever the broker
// holds: a freeze of the record that is not thawed ends at its time, the broker running or not,
// and one whose thaw was asked is thawed. A freeze is in the record before it can exist, and its
// thaw before it is sent, so that no crash leaves a freeze the executor does not know of, nor
// holds one whose revert was asked. The units a record that could not be read may have held
// frozen are in the record that takes its place until each is read back thawed.

export interface HeldFreeze {
  id: string;
  unit: string;
  endsAt: number;
  // The boot it was carried out in: a freeze does not outlive its boot.
  bootId: string;
  // The run of the unit it froze: a freeze does not outlive the run either.
  invocationId: string;
  // Whether systemd was read back holding it, not only asked for it.
  frozen: boolean;
  // Why its thaw was asked, or null while it holds.
  ending: string | null;
}

export type RecordEntry =
  | {
      type: 'freezing';
      id: string;
      unit: string;
      endsAt: number;
      bootId: string;
      invocationId: string;
    }
  | { type: 'frozen'; id: string }
  | { type: 'thawing'; id: string; why: string }
  | { type: 'thawed'; id: string; why: string }
  // A unit a record that could not be read may have held frozen, and its thaw, read back done.
  | { type: 'unaccounted'; unit: string }
  | { type: 'accounted'; unit: string };

export interface OpenedRecord {
  record: FreezeRecord;
  held: HeldFreeze[];
  // The units a record that could not be read may have held frozen, not read back thawed yet.
  unaccounted: string[];
  // Why the record could not be read whole: a line, before a last one a crash cut off, that is not
  // an entry in its place. The freezes it holds are then not known.
  problem: string | null;
  // Whether a last line cut off by a crash in its write was left out: its entry was never acted
  // on, since every entry is synced before the executor acts on it.
  torn: boolean;
}

const RECORD = 'record.jsonl';
const MAX_WHY_CHARS = 500;
// The names a record that could not be read is kept under, tried in turn.
const MAX_KEPT_NAMES = 100;

const iso = (time: number): string => new Date(time).toISOString();

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isUnit = (unit: unknown): unit is string =>
  typeof unit === 'string' && unit !== '' && unit.length <= MAX_UNIT_NAME;

// A reason the reader takes: a longer one is cut, without the half of a surrogate pair.
const clipped = (why: string): string =>
  why.length <= MAX_WHY_CHARS
    ? why
    : `${why.slice(0, MAX_WHY_CHARS - 1).replace(/[\uD800-\uDBFF]$/, '')}…`;

const lineOf = (entry: RecordEntry, now: number): string => {
  const fields =
    entry.type === 'freezing'
      ? { ...entry, endsAt: iso(entry.endsAt) }
      : entry.type === 'thawing' || entry.type === 'thawed'
        ? { ...entry, why: clipped(entry.why) }
        : { ...entry };
  return `${JSON.stringify({ v: 1, at: iso(now), ...fields })}\n`;
};

const readEntry = (line: string): RecordEntry | null => {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isObject(value) || value.v !== 1 || utcTime(value.at) === null) return null;
  const keys = Object.keys(value).sort().join(',');
  const { id, unit } = value;
  const isId = typeof id === 'string' && REQUEST_ID.test(id);
  switch (value.type) {
    case 'freezing': {
      const { endsAt, bootId, invocationId } = value;
      const end = utcTime(endsAt);
      if (keys !== 'at,bootId,endsAt,id,invocationId,type,unit,v' || !isId || !isUnit(unit)) {
        return null;
      }
      if (end === null || typeof bootId !== 'string' || !BOOT_ID.test(bootId)) return null;
      if (typeof invocationId !== 'string' || !INVOCATION_ID.test(invocationId)) return null;
      return { type: 'freezing', id, unit, endsAt: end, bootId, invocationId };
    }
    case 'frozen':
      return keys === 'at,id,type,v' && isId ? { type: 'frozen', id } : null;
    case 'thawing':
    case 'thawed': {
      const { type, why } = value;
      if (keys !== 'at,id,type,v,why' || !isId) return null;
      return typeof why === 'string' && why.length <= MAX_WHY_CHARS ? { type, id, why } : null;
    }
    case 'unaccounted':
    case 'accounted':
      return keys === 'at,type,unit,v' && isUnit(unit) ? { type: value.type, unit } : null;
    default:
      return null;
  }
};

interface Replayed {
  held: HeldFreeze[];
  unaccounted: string[];
  problem: string | null;
}

// The freezes and the units `lines` hold, or the first line that is not an entry in its place.
const replay = (lines: readonly string[]): Replayed => {
  const held = new Map<string, HeldFreeze>();
  const unaccounted = new Set<string>();
  const fits = (entry: RecordEntry): boolean => {
    if (entry.type === 'unaccounted') return !unaccounted.has(entry.unit);
    if (entry.type === 'accounted') return unaccounted.has(entry.unit);
    const known = held.get(entry.id);
    switch (entry.type) {
      case 'freezing':
        return known === undefined;
      case 'frozen':
        return known !== undefined && !known.frozen && known.ending === null;
      case 'thawing':
        return known !== undefined && known.ending === null;
      case 'thawed':
        return known !== undefined;
    }
  };
  for (const [index, line] of lines.entries()) {
    const entry = readEntry(line);
    if (entry === null || !fits(entry)) {
      return {
        held: [...held.values()],
        unaccounted: [...unaccounted],
        problem: `line ${index + 1} is not an entry the executor writes in its place`,
      };
    }
    switch (entry.type) {
      case 'freezing': {
        const { id, unit, endsAt, bootId, invocationId } = entry;
        held.set(id, { id, unit, endsAt, bootId, invocationId, frozen: false, ending: null });
        break;
      }
      case 'frozen':
        held.set(entry.id, { ...(held.get(entry.id) as HeldFreeze), frozen: true });
        break;
      case 'thawing':
        held.set(entry.id, { ...(held.get(entry.id) as HeldFreeze), ending: entry.why });
        break;
      case 'thawed':
        held.delete(entry.id);
        break;
      case 'unaccounted':
        unaccounted.add(entry.unit);
        break;
      case 'accounted':
        unaccounted.delete(entry.unit);
        break;
    }
  }
  return { held: [...held.values()], unaccounted: [...unaccounted], problem: null };
};

// The lines of a record that holds `held` and `unaccounted` alone.
const linesOf = (
  held: readonly HeldFreeze[],
  unaccounted: readonly string[],
  now: number,
): string =>
  [
    ...unaccounted.map((unit) => lineOf({ type: 'unaccounted', unit }, now)),
    ...held.flatMap((freeze) => {
      const { id, unit, endsAt, bootId, invocationId } = freeze;
      return [
        lineOf({ type: 'freezing', id, unit, endsAt, bootId, invocationId }, now),
        ...(freeze.frozen ? [lineOf({ type: 'frozen', id }, now)] : []),
        ...(freeze.ending === null
          ? []
          : [lineOf({ type: 'thawing', id, why: freeze.ending }, now)]),
      ];
    }),
  ].join('');

const writeAll = (fd: number, bytes: Uint8Array): void => {
  let written = 0;
  while (written < bytes.length) written += writeSync(fd, bytes, written);
};

const openFile = (path: string): number => {
  const fd = openSync(
    path,
    constants.O_RDWR | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW,
    0o600,
  );
  const problem = fileProblem(fd, path);
  if (problem !== null) {
    closeSync(fd);
    throw new Error(problem);
  }
  return fd;
};

// Writes `bytes` to a new file at `path`, synced before it returns.
const writeNew = (path: string, bytes: Uint8Array, flags = constants.O_EXCL): void => {
  const fd = openSync(
    path,
    constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | flags,
    0o600,
  );
  try {
    writeAll(fd, bytes);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
};

const readAll = (fd: number): Buffer => {
  const bytes = Buffer.alloc(fstatSync(fd).size);
  let offset = 0;
  while (offset < bytes.length) {
    const read = readSync(fd, bytes, offset, bytes.length - offset, offset);
    if (read === 0) break;
    offset += read;
  }
  return bytes.subarray(0, offset);
};

const exists = (path: string): boolean => {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
};

// The descriptor of a record that could not be opened again after it was replaced.
const NOT_OPEN = -1;

export class FreezeRecord {
  private closed = false;

  private constructor(
    private readonly directory: string,
    private readonly lock: number,
    private fd: number,
  ) {}

  private get path(): string {
    return join(this.directory, RECORD);
  }

  // Opens the record in `directory`, made when it does not exist, and reads it whole. The directory
  // is locked while it is open: a second executor would carry out freezes the first does not know
  // of, and write over its record.
  static open(directory: string): OpenedRecord {
    const lock = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY);
    let fd: number | null = null;
    try {
      if (!tryLock(lock)) throw new Error(`${directory} is held by another executor`);
      const path = join(directory, RECORD);
      const created = !exists(path);
      fd = openFile(path);
      if (created) syncDirectory(directory);
      const record = new FreezeRecord(directory, lock, fd);
      let text: string;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(fd));
      } catch {
        return { record, held: [], unaccounted: [], problem: `${path} is not UTF-8`, torn: false };
      }
      const end = text.lastIndexOf('\n') + 1;
      const torn = end < text.length;
      const lines = end === 0 ? [] : text.slice(0, end - 1).split('\n');
      const { held, unaccounted, problem } = replay(lines);
      return {
        record,
        held,
        unaccounted,
        problem: problem === null ? null : `${path} ${problem}`,
        torn,
      };
    } catch (error) {
      if (fd !== null) closeSync(fd);
      closeSync(lock);
      throw error;
    }
  }

  // Writes `entry` and syncs it to the disk before it returns; it throws when it cannot.
  append(entry: RecordEntry, now: number): void {
    if (this.closed) throw new Error('the record is closed');
    if (this.fd === NOT_OPEN) throw new Error(`${this.path} could not be opened again`);
    writeAll(this.fd, Buffer.from(lineOf(entry, now), 'utf8'));
    fsyncSync(this.fd);
  }

  // Puts in the record's place one that holds `held` and `unaccounted` alone, synced before it
  // replaces the other: a crash leaves one record or the other, whole.
  rewrite(held: readonly HeldFreeze[], unaccounted: readonly string[], now: number): void {
    this.replace(linesOf(held, unaccounted, now));
  }

  // Keeps a copy of the record that could not be read, for a person to read, then puts in its
  // place one that holds `units` as unaccounted: a crash before leaves the record that could not be
  // read, to be recovered again, and one after leaves the units to thaw. Returns the copy's name.
  recover(units: readonly string[], now: number): string {
    if (this.fd === NOT_OPEN) throw new Error(`${this.path} could not be opened again`);
    const bytes = readAll(this.fd);
    let kept: string | null = null;
    for (let index = 0; kept === null && index < MAX_KEPT_NAMES; index += 1) {
      const name = `${this.path}.unreadable-${now}${index === 0 ? '' : `-${index}`}`;
      if (!exists(name)) kept = name;
    }
    if (kept === null) throw new Error(`no name is left to keep ${this.path} under`);
    writeNew(kept, bytes);
    this.replace(linesOf([], units, now));
    return kept;
  }

  private replace(text: string): void {
    const next = `${this.path}.next`;
    writeNew(next, Buffer.from(text, 'utf8'), constants.O_TRUNC);
    renameSync(next, this.path);
    syncDirectory(this.directory);
    this.reopen();
  }

  // Opens the file now at the record's path. One that cannot be opened leaves no descriptor: the
  // old one names the file replaced, and its number may be given to another file once closed.
  private reopen(): void {
    if (this.fd !== NOT_OPEN) closeSync(this.fd);
    this.fd = NOT_OPEN;
    this.fd = openFile(this.path);
  }

  // Closes the record once: a second close could close another file that took the descriptor.
  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.fd !== NOT_OPEN) closeSync(this.fd);
    closeSync(this.lock);
  }
}
