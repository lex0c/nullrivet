import { afterEach, describe, expect, test } from 'bun:test';
import {
  appendFileSync,
  chmodSync,
  closeSync,
  constants,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stableStringify } from '../../src/providers/canonical-json.ts';
import { sha256 } from '../../src/sandbox/evidence.ts';
import { preserveOutput, type ReportedOutput } from '../../src/sandbox/evidence-copy.ts';
import { callRecorder, EvidenceRecorder } from '../../src/sandbox/evidence-recorder.ts';
import { type EvidenceStore, openEvidenceStore } from '../../src/sandbox/evidence-store.ts';
import { verifyEvidence } from '../../src/sandbox/evidence-verify.ts';

// Descriptor-relative paths go through /proc/self/fd, which Linux has.
const linux = process.platform === 'linux';
const dirs: string[] = [];
const stores: EvidenceStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const scratch = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'nullrivet-store-')));
  dirs.push(dir);
  return dir;
};

const open = (dir: string, forbidden: string[] = []) => {
  const store = openEvidenceStore({
    dir,
    forbidden,
    engagementBytes: Buffer.from('{"scope":{}}'),
    onFailure: () => undefined,
    now: () => new Date('2026-11-20T12:00:00.123Z'),
  });
  if (!('error' in store)) stores.push(store);
  return store;
};

describe.if(linux)('the evidence directory', () => {
  test('is made private, with the engagement file kept and the log beside it', () => {
    const base = scratch();
    const store = open(join(base, 'evidence'));
    if ('error' in store) throw new Error(store.error);
    expect(statSync(join(base, 'evidence')).mode & 0o777).toBe(0o700);
    const name = `20261120T120000Z-${process.pid}`;
    expect(readdirSync(join(base, 'evidence')).sort()).toEqual([name, `${name}.jsonl`]);
    expect(store.path).toBe(join(base, 'evidence', `${name}.jsonl`));
    expect(statSync(store.path).mode & 0o777).toBe(0o600);
    const kept = readFileSync(join(base, 'evidence', name, 'engagement.json'));
    expect(sha256(kept)).toBe(sha256('{"scope":{}}'));
    // A second session in the same second gets names of its own.
    const second = open(join(base, 'evidence'));
    expect('error' in second ? second.error : second.path).toEndWith(`${name}-2.jsonl`);
  });

  test('is refused inside what the sandbox sees, by its real path', () => {
    const base = scratch();
    const project = join(base, 'project');
    mkdirSync(project);
    const inside = open(join(project, 'evidence'), [project]);
    expect('error' in inside ? inside.error : 'opened').toBe(
      `the evidence directory ${join(project, 'evidence')}: it is inside ${project}, which the sandbox sees`,
    );
    // Through a link to the project, the real path is the project's.
    symlinkSync(project, join(base, 'link'));
    const through = open(join(base, 'link', 'evidence'), [project]);
    expect('error' in through ? through.error : 'opened').toContain(`it is inside ${project}`);
  });

  test('is refused as a link, or writable by others than its owner', () => {
    const base = scratch();
    mkdirSync(join(base, 'real'), { mode: 0o700 });
    symlinkSync(join(base, 'real'), join(base, 'evidence'));
    const linked = open(join(base, 'evidence'));
    expect('error' in linked ? linked.error : 'opened').toStartWith(
      `the evidence directory ${join(base, 'evidence')}: `,
    );
    mkdirSync(join(base, 'shared'));
    chmodSync(join(base, 'shared'), 0o777);
    const shared = open(join(base, 'shared'));
    expect('error' in shared ? shared.error : 'opened').toBe(
      `the evidence directory ${join(base, 'shared')}: others than its owner can write to it`,
    );
  });
});

describe.if(linux)('the end of a session that never started', () => {
  test('writes nothing: an end alone would read as a corrupted log', async () => {
    const store = open(join(scratch(), 'evidence'));
    if ('error' in store) throw new Error(store.error);
    stores.splice(stores.indexOf(store), 1);
    const summary = await new EvidenceRecorder(store).close({ outcome: 'not started' });
    expect(summary.entries).toBe(0);
    expect(readFileSync(store.path, 'utf8')).toBe('');
  });
});

describe.if(linux)('the end of a session', () => {
  test('waits for a copy that started after an earlier wait, before its end', async () => {
    const store = open(join(scratch(), 'evidence'));
    if ('error' in store) throw new Error(store.error);
    stores.splice(stores.indexOf(store), 1);
    const recorder = new EvidenceRecorder(store);
    recorder.sessionStarted({});
    recorder.toolStarted('c1', {});
    await recorder.drain();
    // A result that comes in after the first wait starts a copy, whose outcome goes in first.
    void recorder.track(
      new Promise<void>((resolve) =>
        setTimeout(() => {
          recorder.toolFinished('c1', {});
          resolve();
        }, 100),
      ),
    );
    await recorder.close();
    const types = readFileSync(store.path, 'utf8')
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => (JSON.parse(line) as { type: string }).type);
    expect(types).toEqual(['session.started', 'tool.started', 'tool.finished', 'session.ended']);
  });
});

describe.if(linux)('the jobs of a sandbox that ended', () => {
  test('are lost with it unless their end was reported, which keeps that end once its log is copied', async () => {
    const store = open(join(scratch(), 'evidence'));
    if ('error' in store) throw new Error(store.error);
    stores.splice(stores.indexOf(store), 1);
    const recorder = new EvidenceRecorder(store);
    recorder.sessionStarted({});
    recorder.toolStarted('c1', {});
    recorder.toolFinished('c1', {});
    for (const job of ['j1', 'j2', 'j3']) recorder.jobStarted(job, 'c1');
    recorder.jobEnding('j1');
    recorder.jobFinished('j1', { status: 'completed' });
    // The end of j2 came; its log is still being copied when the sandbox ends.
    recorder.jobEnding('j2');
    recorder.jobsLost('the worker exited on SIGKILL');
    recorder.jobsLost('the sandbox was closed');
    recorder.jobFinished('j2', { status: 'completed' });
    await recorder.close();
    const entries = readFileSync(store.path, 'utf8')
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((entry) => entry.type === 'job.finished' || entry.type === 'job.lost')
      .map(({ type, jobId, reason }) => [type, jobId, reason ?? null]);
    expect(entries).toEqual([
      ['job.finished', 'j1', null],
      ['job.lost', 'j3', 'the worker exited on SIGKILL'],
      ['job.finished', 'j2', null],
    ]);
  });
});

describe.if(linux)("the record of the proxy's decisions", () => {
  test('keeps twenty refusals a second one by one, and counts the rest, written at the end too', async () => {
    const base = scratch();
    const store = open(join(base, 'evidence'));
    if ('error' in store) throw new Error(store.error);
    stores.splice(stores.indexOf(store), 1);
    const at = { now: new Date('2026-11-20T12:00:00.100Z') };
    const recorder = new EvidenceRecorder(store, () => at.now);
    recorder.sessionStarted({});
    for (let refusal = 0; refusal < 25; refusal += 1) {
      recorder.proxy({ type: 'refused', reason: `refusal ${refusal}` });
    }
    recorder.proxy({ type: 'authorized', host: 'app.test', port: 443, address: '198.51.100.7' });
    await recorder.close();
    const types = readFileSync(store.path, 'utf8')
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as { type: string; count?: number });
    expect(types.filter((entry) => entry.type === 'proxy.refused')).toHaveLength(20);
    expect(types.find((entry) => entry.type === 'proxy.refused.omitted')?.count).toBe(5);
    expect(types.filter((entry) => entry.type === 'proxy.authorized')).toHaveLength(1);
    expect(types.at(-1)?.type).toBe('session.ended');
  });
});

describe.if(linux)('the copies of outputs', () => {
  // A root as the sandbox's would be, with a part in its /tmp as the output code names it.
  const sandboxRoot = (parts: Record<string, string>) => {
    const root = scratch();
    mkdirSync(join(root, 'tmp', 'nullrivet-7-4242-AbCdEf'), { recursive: true });
    for (const [name, content] of Object.entries(parts)) {
      writeFileSync(join(root, 'tmp', 'nullrivet-7-4242-AbCdEf', name), content);
    }
    return { root, fd: openSync(root, constants.O_RDONLY | constants.O_DIRECTORY) };
  };
  const reported = (name: string, content: string): ReportedOutput => ({
    stream: 'stdout',
    receivedBytes: content.length,
    receivedSha256: sha256(content),
    savedBytes: content.length,
    savedSha256: sha256(content),
    parts: [`/tmp/nullrivet-7-4242-AbCdEf/${name}`],
  });

  test('share the copies limit at once: two that would pass it together do not both pass', async () => {
    const six = 'x'.repeat(6 * 1024);
    const { fd } = sandboxRoot({ '1-bash-stdout.001.txt': six, '2-bash-stdout.001.txt': six });
    const store = open(join(scratch(), 'evidence'));
    if ('error' in store) throw new Error(store.error);
    const context = { store, partBytes: 10 * 1024 * 1024, budget: { left: 8 * 1024 } };
    const place = { kind: 'calls' as const, rootFd: fd };
    const [first, second] = await Promise.all([
      preserveOutput(reported('1-bash-stdout.001.txt', six), 'c1', place, context),
      preserveOutput(reported('2-bash-stdout.001.txt', six), 'c2', place, context),
    ]);
    const kinds = [first.record.preservation, second.record.preservation].sort();
    expect(kinds).toEqual(['omitted', 'parts']);
    expect(context.budget.left).toBe(2 * 1024);
    expect([first.fatal, second.fatal]).toEqual([null, null]);
    closeSync(fd);
  });

  test('refuse a part that grows while it is copied, and keep only what was reserved', async () => {
    const { root, fd } = sandboxRoot({ '1-bash-stdout.001.txt': 'x'.repeat(1024) });
    const store = open(join(scratch(), 'evidence'));
    if ('error' in store) throw new Error(store.error);
    const part = join(root, 'tmp', 'nullrivet-7-4242-AbCdEf', '1-bash-stdout.001.txt');
    // The part grows past its size as soon as its copy is made: the sandbox's own doing.
    const growing = {
      ...store,
      createFile: (name: string) => {
        appendFileSync(part, 'y'.repeat(8 * 1024 * 1024));
        return store.createFile(name);
      },
    };
    const budget = { left: 4 * 1024 };
    const { record, fatal } = await preserveOutput(
      reported('1-bash-stdout.001.txt', 'x'.repeat(1024)),
      'c1',
      { kind: 'calls', rootFd: fd },
      { store: growing, partBytes: 10 * 1024 * 1024, budget },
    );
    expect(record).toMatchObject({ preservation: 'omitted' });
    expect(String(record.omitted)).toContain('grew while it was copied');
    expect(fatal).toBeNull();
    expect(budget.left).toBe(4 * 1024);
    closeSync(fd);
  });

  test('record an output the worker reported without its hashes as not preserved, which the verification accepts', async () => {
    const { fd } = sandboxRoot({ '1-bash-stdout.001.txt': 'output' });
    const store = open(join(scratch(), 'evidence'));
    if ('error' in store) throw new Error(store.error);
    stores.splice(stores.indexOf(store), 1);
    const context = { store, partBytes: 1024, budget: { left: 1024 } };
    const place = { kind: 'calls' as const, rootFd: fd };
    const { receivedSha256: _, ...saved } = reported('1-bash-stdout.001.txt', 'output');
    const { savedSha256: __, ...copied } = reported('1-bash-stdout.001.txt', 'output');
    const inline = { ...saved, parts: [] };
    const records = [];
    for (const output of [inline, saved, copied]) {
      const { record, problem, fatal } = await preserveOutput(output, 'c1', place, context);
      expect(record).toMatchObject({
        preservation: 'omitted',
        omitted: 'the worker did not report its hashes',
        matchesSaved: null,
      });
      expect(problem).toBe('an output was not preserved: the worker did not report its hashes');
      expect(fatal).toBeNull();
      records.push(record);
    }
    expect(context.budget.left).toBe(1024);
    const recorder = new EvidenceRecorder(store);
    const scope = { allow: [], deny: [] };
    recorder.sessionStarted({
      engagement: { sha256: sha256('{"scope":{}}') },
      scope,
      scopeSha256: sha256(stableStringify(scope)),
    });
    recorder.toolStarted('c1', {});
    recorder.toolFinished('c1', { outputs: records });
    await recorder.close();
    // Incomplete, for the outputs not preserved whole; not corrupted.
    expect(verifyEvidence(store.path).status).toBe('incomplete');
    closeSync(fd);
  });

  test('fail the evidence when the evidence directory cannot take a copy', async () => {
    const { fd } = sandboxRoot({ '1-bash-stdout.001.txt': 'output' });
    const store = open(join(scratch(), 'evidence'));
    if ('error' in store) throw new Error(store.error);
    // The copy's file can be made but not written, as on a full disk.
    const unwritable = { ...store, createFile: () => openSync('/dev/null', constants.O_RDONLY) };
    const { record, problem, fatal } = await preserveOutput(
      reported('1-bash-stdout.001.txt', 'output'),
      'c1',
      { kind: 'calls', rootFd: fd },
      { store: unwritable, partBytes: 1024, budget: { left: 1024 } },
    );
    expect(record).toMatchObject({ preservation: 'omitted', matchesSaved: null });
    expect(problem).toBeNull();
    expect(fatal).toStartWith(
      'the copy of /tmp/nullrivet-7-4242-AbCdEf/1-bash-stdout.001.txt cannot be written',
    );
    closeSync(fd);
  });
});

describe.if(linux)('the start of a call', () => {
  test('says how a call in ask mode was approved, and says nothing of it otherwise', async () => {
    const store = open(join(scratch(), 'evidence'));
    if ('error' in store) throw new Error(store.error);
    stores.splice(stores.indexOf(store), 1);
    const recorder = new EvidenceRecorder(store);
    const scope = { allow: [], deny: [] };
    recorder.sessionStarted({
      engagement: { sha256: sha256('{"scope":{}}') },
      scope,
      scopeSha256: sha256(stableStringify(scope)),
    });
    const calls = callRecorder(
      recorder,
      [],
      async () => ({}),
      () => undefined,
    );
    const call = { id: 'toolu_1', name: 'bash', input: { command: 'id' } };
    const details = { agent: 'main', cwd: '/work', runsOnHost: false };
    for (const [callId, approval] of [
      ['c1', { by: 'operator', scope: 'call' }],
      ['c2', { by: 'session', scope: 'call' }],
      ['c3', undefined],
    ] as const) {
      expect(
        calls.started(callId, call, {
          ...details,
          ...(approval === undefined ? {} : { approval }),
        }),
      ).toBe(true);
      calls.finished(callId, call, 'main', { content: 'uid=1000', isError: false });
    }
    await recorder.close();
    const starts = readFileSync(store.path, 'utf8')
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as { type: string; approval?: unknown })
      .filter((entry) => entry.type === 'tool.started');
    expect(starts.map((entry) => entry.approval)).toEqual([
      { by: 'operator', scope: 'call' },
      { by: 'session', scope: 'call' },
      undefined,
    ]);
    expect(verifyEvidence(store.path).status).toBe('complete');
  });
});
