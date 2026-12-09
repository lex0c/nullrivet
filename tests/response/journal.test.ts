import { afterEach, describe, expect, test } from 'bun:test';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  clearStop,
  isStopped,
  Journal,
  type JournalEntry,
  writeStop,
} from '../../src/response/journal.ts';
import type { BrokerRequest } from '../../src/response/protocol.ts';
import { failWrites } from './fixtures.ts';

const T0 = Date.parse('2026-12-07T13:00:00Z');
const ID = '0b0e3c1e-8f6a-4c1e-9a43-2a9b1f6f0c11';

const request: BrokerRequest = {
  id: ID,
  action: 'firewall.block_ip',
  address: '203.0.113.77',
  seconds: 900,
  rule: 'inbound',
  session: '1a2b3c4d5e6f',
  finding: 1,
  rationale: 'Path traversal from this address.',
  evidence: {
    payload: Buffer.from('{"claims":"as signed"}').toString('base64url'),
    keyId: 'suricata-2026-12',
    signature: Buffer.alloc(64, 7).toString('base64url'),
  },
};

const ENTRIES: JournalEntry[] = [
  {
    type: 'requested',
    client: { uid: 1001, user: 'secops' },
    request,
    expiresAt: T0 + 900_000,
  },
  { type: 'approved', id: ID, by: { uid: 0, user: 'root' }, endsAt: T0 + 960_000 },
  { type: 'applied', id: ID },
  { type: 'stopped', by: { uid: 1002, user: 'alice' }, askedAt: T0 + 2_500 },
];

let directory = '';
afterEach(() => {
  if (directory !== '') rmSync(directory, { recursive: true, force: true });
  directory = '';
});

const fresh = (): string => {
  directory = mkdtempSync(join(tmpdir(), 'journal-'));
  return join(directory, 'journal.jsonl');
};

const written = (path: string): JournalEntry[] => {
  const opened = Journal.open(path);
  for (const [index, entry] of ENTRIES.entries()) opened.journal.append(entry, T0 + index * 1000);
  opened.journal.close();
  return ENTRIES;
};

describe.if(process.platform === 'linux')('Journal', () => {
  test('gives back after a restart every entry it wrote, in order and as written', () => {
    const path = fresh();
    written(path);
    const opened = Journal.open(path);
    expect(opened.journal.problem()).toBeNull();
    expect(opened.repaired).toBeNull();
    expect(opened.records).toEqual(
      ENTRIES.map((entry, index) => ({ seq: index + 1, at: T0 + index * 1000, entry })),
    );
    // A later entry follows the chain where it left off.
    expect(opened.journal.append({ type: 'resumed', by: { uid: 0, user: 'root' } }, T0).seq).toBe(
      5,
    );
    opened.journal.close();
    expect(Journal.open(path).records).toHaveLength(5);
    // Only its user may open it.
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  test('gives back the expiry of a request', () => {
    const path = fresh();
    const opened = Journal.open(path);
    opened.journal.append(ENTRIES[0] as JournalEntry, T0);
    opened.journal.append({ type: 'expired', id: ID }, T0 + 901_000);
    opened.journal.close();
    expect(Journal.open(path).records.map((record) => record.entry)).toEqual([
      ENTRIES[0] as JournalEntry,
      { type: 'expired', id: ID },
    ]);
  });

  test('gives back when a response ended was read back undone', () => {
    const path = fresh();
    const opened = Journal.open(path);
    for (const [index, entry] of ENTRIES.slice(0, 3).entries()) {
      opened.journal.append(entry, T0 + index * 1000);
    }
    opened.journal.append({ type: 'ended', id: ID }, T0 + 960_000);
    opened.journal.append({ type: 'undone', id: ID }, T0 + 990_000);
    opened.journal.close();
    expect(Journal.open(path).records.slice(-2)).toEqual([
      { seq: 4, at: T0 + 960_000, entry: { type: 'ended', id: ID } },
      { seq: 5, at: T0 + 990_000, entry: { type: 'undone', id: ID } },
    ]);
  });

  test('gives back the decisions of the automatic policy, apart from those of administrators', () => {
    const path = fresh();
    const hash = `sha256:${'a'.repeat(64)}`;
    const other = '5d1f0c2a-3b4e-4f6a-8b7c-9d0e1f2a3b4c';
    const entries: JournalEntry[] = [
      {
        type: 'requested',
        client: { uid: 1001, user: 'secops' },
        request: { ...request, mode: 'automatic' },
        expiresAt: T0 + 900_000,
      },
      {
        type: 'approved',
        id: ID,
        authorization: {
          mode: 'automatic',
          policyHash: hash,
          issuer: 'suricata-vm01',
          rule: '1000001:1',
        },
        endsAt: T0 + 300_000,
      },
      {
        type: 'requested',
        client: { uid: 1001, user: 'secops' },
        request: { ...request, id: other },
        expiresAt: T0 + 900_000,
      },
      { type: 'shadow-evaluated', id: other, eligible: false, reason: 'renewal', policyHash: hash },
      { type: 'automatic-declined', id: other, reason: 'hourly', policyHash: hash },
      { type: 'tripped', why: '3 responses failed in a row' },
      { type: 'tripped', why: 'suspended by root', by: { uid: 0, user: 'root' } },
      { type: 'rearmed', by: { uid: 0, user: 'root' } },
    ];
    const opened = Journal.open(path);
    for (const [index, entry] of entries.entries()) opened.journal.append(entry, T0 + index);
    opened.journal.close();
    expect(Journal.open(path).records.map((record) => record.entry)).toEqual(entries);
  });

  test.each([
    [
      'an approval by an administrator and the automatic policy at once',
      (line: Record<string, unknown>) => ({ ...line, by: { uid: 0, user: 'root' } }),
    ],
    [
      'an automatic approval of another mode',
      (line: Record<string, unknown>) => ({
        ...line,
        authorization: { ...(line.authorization as object), mode: 'approval' },
      }),
    ],
    [
      'an automatic approval with no policy hash',
      (line: Record<string, unknown>) => ({
        ...line,
        authorization: { ...(line.authorization as object), policyHash: 'sha256:00' },
      }),
    ],
  ])('breaks at %s', (_name, change) => {
    const path = fresh();
    const opened = Journal.open(path);
    opened.journal.append(ENTRIES[0] as JournalEntry, T0);
    opened.journal.append(
      {
        type: 'approved',
        id: ID,
        authorization: {
          mode: 'automatic',
          policyHash: `sha256:${'b'.repeat(64)}`,
          issuer: 'suricata-vm01',
          rule: '1000001:1',
        },
        endsAt: T0 + 300_000,
      },
      T0 + 1,
    );
    opened.journal.close();
    const lines = readFileSync(path, 'utf8').trimEnd().split('\n');
    const { v, seq, at, prev, ...line } = JSON.parse(lines[1] as string);
    lines[1] = JSON.stringify({ v, seq, at, prev, ...change(line) });
    writeFileSync(path, `${lines.join('\n')}\n`);
    expect(Journal.open(path).journal.problem()).toBe(
      `${path} line 2: not an entry the broker writes`,
    );
  });

  test('breaks at a shadow evaluation whose eligibility its reason contradicts', () => {
    const path = fresh();
    const opened = Journal.open(path);
    opened.journal.append(ENTRIES[0] as JournalEntry, T0);
    opened.journal.append(
      {
        type: 'shadow-evaluated',
        id: ID,
        eligible: false,
        reason: 'policy-satisfied',
        policyHash: `sha256:${'c'.repeat(64)}`,
      },
      T0 + 1,
    );
    opened.journal.close();
    expect(Journal.open(path).journal.problem()).toBe(
      `${path} line 2: not an entry the broker writes`,
    );
  });

  test('chains each line to the one before by its hash', () => {
    const path = fresh();
    written(path);
    const lines = readFileSync(path, 'utf8').trimEnd().split('\n');
    const first = JSON.parse(lines[0] as string);
    const second = JSON.parse(lines[1] as string);
    expect(first).toMatchObject({ v: 1, seq: 1, prev: '0'.repeat(64), type: 'requested' });
    const hash = new Bun.CryptoHasher('sha256').update(lines[0] as string).digest('hex');
    expect(second.prev).toBe(hash);
  });

  test('removes the last entry a crash cut off before its line ended, and goes on after it', () => {
    const path = fresh();
    written(path);
    const whole = statSync(path).size;
    const torn = '{"v":1,"seq":5,"at":"2026-12-07T13:';
    appendFileSync(path, torn);
    const opened = Journal.open(path);
    expect(opened.repaired).toContain(`the last ${torn.length} bytes`);
    expect(opened.journal.problem()).toBeNull();
    expect(opened.records).toHaveLength(4);
    expect(statSync(path).size).toBe(whole);
    opened.journal.append({ type: 'resumed', by: { uid: 0, user: 'root' } }, T0);
    opened.journal.close();
    expect(Journal.open(path).records).toHaveLength(5);
  });

  test.each([
    [
      'a line changed',
      (lines: string[]) => {
        lines[0] = (lines[0] as string).replace('203.0.113.77', '203.0.113.78');
      },
      'line 2: prev is not the hash of the line before',
    ],
    [
      'a line removed',
      (lines: string[]) => {
        lines.splice(1, 1);
      },
      'line 2: seq must be 2',
    ],
    [
      'a line repeated',
      (lines: string[]) => {
        lines.splice(2, 0, lines[1] as string);
      },
      'line 3: seq must be 3',
    ],
    [
      'a line that is not JSON',
      (lines: string[]) => {
        lines[3] = 'garbage';
      },
      'line 4: not JSON',
    ],
    [
      'an entry the broker does not write',
      (lines: string[]) => {
        lines[3] = (lines[3] as string).replace('"type":"stopped"', '"type":"approved-all"');
      },
      'line 4: not an entry the broker writes',
    ],
  ])('breaks at %s, and then takes no entry', (_name, change, problem) => {
    const path = fresh();
    written(path);
    const lines = readFileSync(path, 'utf8').trimEnd().split('\n');
    change(lines);
    writeFileSync(path, `${lines.join('\n')}\n`);
    const opened = Journal.open(path);
    expect(opened.journal.problem()).toBe(`${path} ${problem}`);
    expect(() =>
      opened.journal.append({ type: 'stopped', by: { uid: 0, user: 'root' }, askedAt: T0 }, T0),
    ).toThrow('the journal takes no entry');
    opened.journal.close();
  });

  test('is held by one broker at a time', () => {
    const path = fresh();
    const first = Journal.open(path);
    expect(() => Journal.open(path)).toThrow(`${path} is held by another broker`);
    first.journal.close();
    Journal.open(path).journal.close();
  });

  test('records a write that failed, and holds the entries until the record is removed', () => {
    const path = fresh();
    const opened = Journal.open(path);
    opened.journal.append(ENTRIES[0] as JournalEntry, T0);
    failWrites(path);
    expect(() => opened.journal.append(ENTRIES[1] as JournalEntry, T0 + 1000)).toThrow('ENOSPC');
    expect(opened.journal.problem()).toBe(
      `the write of entry 2 failed: ENOSPC: no space left on device, write; ${path}.failed holds the broker until it is removed`,
    );
    opened.journal.close();
    expect(JSON.parse(readFileSync(`${path}.failed`, 'utf8'))).toEqual({
      v: 1,
      at: '2026-12-07T13:00:01.000Z',
      seq: 2,
      error: 'ENOSPC: no space left on device, write',
    });
    expect(statSync(`${path}.failed`).mode & 0o777).toBe(0o600);
    // What the failed write left is kept for the person who reads it, a torn line as well.
    appendFileSync(path, '{"v":1,"seq":2,');
    const after = Journal.open(path);
    expect(after.journal.problem()).toBe(
      `the write of entry 2 failed at 2026-12-07T13:00:01.000Z: ENOSPC: no space left on device, write; ${path}.failed holds the broker until it is removed`,
    );
    expect(after.repaired).toBeNull();
    expect(after.records).toHaveLength(1);
    expect(readFileSync(path, 'utf8').endsWith('{"v":1,"seq":2,')).toBe(true);
    expect(() =>
      after.journal.append({ type: 'stopped', by: { uid: 0, user: 'root' }, askedAt: T0 }, T0),
    ).toThrow('the journal takes no entry');
    after.journal.close();
    // A record that cannot be read holds the journal as well.
    writeFileSync(`${path}.failed`, 'garbage');
    const unreadable = Journal.open(path);
    expect(unreadable.journal.problem()).toBe(
      `a write failed; ${path}.failed holds the broker until it is removed`,
    );
    unreadable.journal.close();
    rmSync(`${path}.failed`);
    const cleared = Journal.open(path);
    expect(cleared.journal.problem()).toBeNull();
    expect(cleared.repaired).toContain('were removed');
    expect(existsSync(`${path}.failed`)).toBe(false);
    cleared.journal.close();
  });

  test('says when a write that failed could not be recorded', () => {
    const path = fresh();
    const opened = Journal.open(path);
    mkdirSync(`${path}.failed`);
    failWrites(path);
    expect(() => opened.journal.append(ENTRIES[0] as JournalEntry, T0)).toThrow('ENOSPC');
    expect(opened.journal.problem()).toStartWith(
      `the write of entry 1 failed: ENOSPC: no space left on device, write; ${path}.failed could not be made, and a restart may not know of the failure: `,
    );
    opened.journal.close();
  });

  test('refuses a journal its group or others can open', () => {
    const path = fresh();
    written(path);
    chmodSync(path, 0o640);
    expect(() => Journal.open(path)).toThrow('can be opened by its group or by others');
  });
});

describe.if(process.platform === 'linux')('the emergency stop', () => {
  test('holds until it is cleared, across restarts, and when it cannot be read', () => {
    directory = mkdtempSync(join(tmpdir(), 'stop-'));
    const path = join(directory, 'stopped');
    expect(isStopped(path)).toBe(false);
    writeStop(path, { uid: 0, user: 'root' }, T0);
    expect(isStopped(path)).toBe(true);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
      v: 1,
      at: '2026-12-07T13:00:00.000Z',
      by: { uid: 0, user: 'root' },
    });
    clearStop(path);
    expect(isStopped(path)).toBe(false);
    // Whatever is at its path is a stop.
    mkdirSync(path);
    expect(isStopped(path)).toBe(true);
  });
});
