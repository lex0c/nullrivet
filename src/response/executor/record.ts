import {
  closeSync,
  constants,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';
import { tryLock } from '../../sandbox/changeset/dirfd.ts';
import { utcTime } from '../../utc-time.ts';
import { BOOT_ID, MAX_UNIT_NAME } from '../evidence.ts';
import { fileProblem, syncDirectory } from '../journal.ts';
import { REQUEST_ID } from '../protocol.ts';

// The executor's record: each freeze it carries out, written and synced to the disk before it asks
// systemd for it, the thaw asked of it before systemd is asked for that, and its end once systemd
// was read back thawed. It is what the executor thaws from when it starts, whatever the broker
// holds: a freeze of the record that is not thawed ends at its time, the broker running or not,
// and one whose thaw was asked is thawed. A freeze is in the record before it can exist, and its
// thaw before it is sent, so that no crash leaves a freeze the executor does not know of, nor
// holds one whose revert was asked.

export interface HeldFreeze {
  id: string;
  unit: string;
  endsAt: number;
  // The boot it was carried out in: a freeze does not outlive its boot.
  bootId: string;
  // Whether systemd was read back holding it, not only asked for it.
  frozen: boolean;
  // Why its thaw was asked, or null while it holds.
  ending: string | null;
}

export type RecordEntry =
  | { type: 'freezing'; id: string; unit: string; endsAt: number; bootId: string }
  | { type: 'frozen'; id: string }
  | { type: 'thawing'; id: string; why: string }
  | { type: 'thawed'; id: string; why: string };

export interface OpenedRecord {
  record: FreezeRecord;
  held: HeldFreeze[];
  // Why the record could not be read whole: a line, before a last one a crash cut off, that is not
  // an entry in its place. The freezes it holds are then not known.
  problem: string | null;
  // Whether a last line cut off by a crash in its write was left out: its entry was never acted
  // on, since every entry is synced before the executor acts on it.
  torn: boolean;
}

const RECORD = 'record.jsonl';
const MAX_WHY_CHARS = 500;

const iso = (time: number): string => new Date(time).toISOString();

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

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
  const { id } = value;
  if (typeof id !== 'string' || !REQUEST_ID.test(id)) return null;
  const keys = Object.keys(value).sort().join(',');
  switch (value.type) {
    case 'freezing': {
      const { unit, endsAt, bootId } = value;
      const end = utcTime(endsAt);
      if (keys !== 'at,bootId,endsAt,id,type,unit,v') return null;
      if (typeof unit !== 'string' || unit === '' || unit.length > MAX_UNIT_NAME) return null;
      if (end === null || typeof bootId !== 'string' || !BOOT_ID.test(bootId)) return null;
      return { type: 'freezing', id, unit, endsAt: end, bootId };
    }
    case 'frozen':
      return keys === 'at,id,type,v' ? { type: 'frozen', id } : null;
    case 'thawing':
    case 'thawed': {
      const { type, why } = value;
      if (keys !== 'at,id,type,v,why') return null;
      return typeof why === 'string' && why.length <= MAX_WHY_CHARS ? { type, id, why } : null;
    }
    default:
      return null;
  }
};

// The freezes `lines` hold not thawed, or the first line that is not an entry in its place.
const replay = (lines: readonly string[]): { held: HeldFreeze[]; problem: string | null } => {
  const held = new Map<string, HeldFreeze>();
  for (const [index, line] of lines.entries()) {
    const entry = readEntry(line);
    const known = entry === null ? undefined : held.get(entry.id);
    const fits =
      entry !== null &&
      (entry.type === 'freezing'
        ? known === undefined
        : entry.type === 'frozen'
          ? known !== undefined && !known.frozen && known.ending === null
          : entry.type === 'thawing'
            ? known !== undefined && known.ending === null
            : known !== undefined);
    if (entry === null || !fits) {
      return {
        held: [...held.values()],
        problem: `line ${index + 1} is not an entry the executor writes in its place`,
      };
    }
    if (entry.type === 'freezing') {
      const { id, unit, endsAt, bootId } = entry;
      held.set(id, { id, unit, endsAt, bootId, frozen: false, ending: null });
    } else if (entry.type === 'frozen') {
      held.set(entry.id, { ...(known as HeldFreeze), frozen: true });
    } else if (entry.type === 'thawing') {
      held.set(entry.id, { ...(known as HeldFreeze), ending: entry.why });
    } else {
      held.delete(entry.id);
    }
  }
  return { held: [...held.values()], problem: null };
};

const writeAll = (fd: number, text: string): void => {
  const bytes = Buffer.from(text, 'utf8');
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
      let created = false;
      try {
        lstatSync(path);
      } catch {
        created = true;
      }
      fd = openFile(path);
      if (created) syncDirectory(directory);
      let text: string;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(fd));
      } catch {
        return {
          record: new FreezeRecord(directory, lock, fd),
          held: [],
          problem: `${path} is not UTF-8`,
          torn: false,
        };
      }
      const end = text.lastIndexOf('\n') + 1;
      const torn = end < text.length;
      const lines = end === 0 ? [] : text.slice(0, end - 1).split('\n');
      const { held, problem } = replay(lines);
      return {
        record: new FreezeRecord(directory, lock, fd),
        held,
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
    writeAll(this.fd, lineOf(entry, now));
    fsyncSync(this.fd);
  }

  // Puts in the record's place one that holds `held` alone, synced before it replaces the other: a
  // crash leaves one record or the other, whole.
  rewrite(held: readonly HeldFreeze[], now: number): void {
    const next = `${this.path}.next`;
    const fd = openSync(
      next,
      constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      for (const freeze of held) {
        const { id, unit, endsAt, bootId } = freeze;
        writeAll(fd, lineOf({ type: 'freezing', id, unit, endsAt, bootId }, now));
        if (freeze.frozen) writeAll(fd, lineOf({ type: 'frozen', id }, now));
        if (freeze.ending !== null) {
          writeAll(fd, lineOf({ type: 'thawing', id, why: freeze.ending }, now));
        }
      }
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(next, this.path);
    syncDirectory(this.directory);
    this.reopen();
  }

  // Keeps the record that could not be read, under another name for a person to read, and puts an
  // empty one in its place. Returns the name it is kept under.
  setAside(now: number): string {
    const kept = `${this.path}.unreadable-${now}`;
    renameSync(this.path, kept);
    this.reopen();
    syncDirectory(this.directory);
    return kept;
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
