import { afterAll, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { engagementChanged, loadConfig } from '../../src/daemon/config.ts';

const base = realpathSync(mkdtempSync(join(tmpdir(), 'nullrivet-daemon-config-')));
afterAll(() => rmSync(base, { recursive: true, force: true }));
let made = 0;

// A directory with a project and a configuration file beside it, outside the project.
const setUp = (config: unknown, raw?: string) => {
  made += 1;
  const dir = join(base, `case-${made}`);
  const project = join(dir, 'project');
  mkdirSync(project, { recursive: true });
  const path = join(dir, 'daemon.json');
  writeFileSync(path, raw ?? JSON.stringify(config), { mode: 0o600 });
  return { dir, project, path };
};

const rule = (extra: Record<string, unknown> = {}) => ({
  id: 'ssh-alerts',
  source: 'wazuh',
  preset: 'monitor',
  cwd: './project',
  model: 'ollama/qwen3-coder',
  objective: 'Classify the alerts in the input.',
  maxTokens: 100_000,
  ...extra,
});

const valid = (rules: unknown[] = [rule()], extra: Record<string, unknown> = {}) => ({
  budget: { sessionsPerHour: 30, tokensPerHour: 2_000_000 },
  rules,
  ...extra,
});

const refusal = async (config: unknown, raw?: string): Promise<string> => {
  const { path } = setUp(config, raw);
  const loaded = await loadConfig(path);
  return loaded.ok ? 'accepted' : loaded.error.slice(loaded.error.indexOf(': ') + 2);
};

describe('loadConfig', () => {
  test('reads a configuration, with the defaults of what it leaves out', async () => {
    const { path, project } = setUp(valid([rule()], { output: './results.jsonl' }));
    const loaded = await loadConfig(path);
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.value).toMatchObject({
      path,
      concurrency: 1,
      queue: 256,
      output: join(path, '..', 'results.jsonl'),
    });
    expect(loaded.value.rules[0]).toEqual({
      id: 'ssh-alerts',
      source: 'wazuh',
      preset: 'monitor',
      cwd: project,
      model: 'ollama/qwen3-coder',
      objective: 'Classify the alerts in the input.',
      batch: { events: 1, seconds: 60, bytes: 65_536 },
      dedupSeconds: 0,
      timeoutMs: 1_800_000,
      maxTokens: 100_000,
      vm: false,
    });
  });

  test('refuses what it does not know or cannot use, naming the item', async () => {
    const cases: [unknown, string][] = [
      [{ ...valid(), socket: '/run/x.sock' }, 'the configuration: unknown field "socket"'],
      [{ rules: [rule()] }, 'budget: is required'],
      [valid([]), 'rules: must list 1 to 100 rules'],
      [
        valid([rule({ preset: 'auditor' })]),
        'rules[0].preset: must be monitor, defensive or offensive',
      ],
      [
        valid([rule({ model: 'acme/model' })]),
        'rules[0].model: must be <family>/<model>, of a known family',
      ],
      [valid([rule({ effort: 'extreme' })]), 'rules[0].effort: must be one of'],
      [valid([rule({ objective: ' ' })]), 'rules[0].objective: must be a non-empty text'],
      [valid([rule({ objective: 'ok\u001b[2J' })]), 'rules[0].objective: must not hold control'],
      [
        valid([rule({ batch: { seconds: 0 } })]),
        'rules[0].batch.seconds: must be an integer from 1 to 3600',
      ],
      [valid([rule({ timeout: 'soon' })]), 'rules[0].timeout: must be a duration'],
      [
        valid([rule({ maxTokens: 3_000_000 })]),
        'rules[0].maxTokens: is more than budget.tokensPerHour',
      ],
      [valid([rule({ source: 'Wazuh' })]), 'rules[0].source: must be 1 to 64 lower-case'],
      [valid([rule(), rule()]), 'rules[1].id: repeats ssh-alerts'],
      [
        valid([rule({ engagement: './e.json' })]),
        'rules[0].engagement: is given only with the offensive preset',
      ],
      [valid([rule({ preset: 'offensive' })]), 'rules[0].environment: must be "lab"'],
      [
        valid([rule({ preset: 'offensive', environment: 'lab' })]),
        'rules[0].engagement: is required by the offensive preset',
      ],
      [valid([rule({ cwd: './missing' })]), 'rules[0].cwd: cannot be resolved'],
      [
        valid([rule()], { output: './project/results.jsonl' }),
        'rules[0].cwd: the directory its sandbox exposes',
      ],
      [valid([rule()], { output: '/usr/results.jsonl' }), 'output: is under /usr'],
    ];
    for (const [config, expected] of cases) {
      expect(await refusal(config)).toContain(expected);
    }
    expect(
      await refusal(null, '{"budget":{"sessionsPerHour":1,"sessionsPerHour":2},"rules":[]}'),
    ).toContain('the field "sessionsPerHour" appears twice in one object');
  });

  test('takes an offensive rule only with an engagement that has a window', async () => {
    const { dir, path } = setUp(null, '{}');
    writeFileSync(join(dir, 'open.json'), JSON.stringify({ scope: {} }));
    writeFileSync(
      join(dir, 'bounded.json'),
      JSON.stringify({
        scope: {},
        window: { from: '2026-01-01T00:00:00Z', until: '2026-01-02T00:00:00Z' },
      }),
    );
    const offensive = (engagement: string) =>
      valid([rule({ preset: 'offensive', environment: 'lab', engagement })]);
    writeFileSync(path, JSON.stringify(offensive('./open.json')), { mode: 0o600 });
    const open = await loadConfig(path);
    expect(open.ok ? 'accepted' : open.error).toContain('must have a window');
    writeFileSync(path, JSON.stringify(offensive('./bounded.json')), { mode: 0o600 });
    const bounded = await loadConfig(path);
    expect(bounded.ok && bounded.value.rules[0]?.engagement?.until.toISOString()).toBe(
      '2026-01-02T00:00:00.000Z',
    );
    // A session runs only with the engagement as it was validated.
    const lab = bounded.ok ? bounded.value.rules[0] : undefined;
    if (lab === undefined) throw new Error('no rule');
    expect(await engagementChanged(lab)).toBeNull();
    writeFileSync(
      join(dir, 'bounded.json'),
      JSON.stringify({
        scope: {},
        window: { from: '2026-01-01T00:00:00Z', until: '2027-01-02T00:00:00Z' },
      }),
    );
    expect(await engagementChanged(lab)).toContain('changed since the daemon read it');
  });

  test("refuses an offensive rule whose evidence another rule's sandbox would show", async () => {
    const { dir, path } = setUp(null, '{}');
    writeFileSync(
      join(dir, 'lab.json'),
      JSON.stringify({
        scope: {},
        window: { from: '2026-01-01T00:00:00Z', until: '2026-01-02T00:00:00Z' },
        evidence: { dir: './project/evidence' },
      }),
    );
    writeFileSync(
      path,
      JSON.stringify(
        valid([
          rule({ id: 'lab', preset: 'offensive', environment: 'lab', engagement: './lab.json' }),
          rule({ id: 'mon', cwd: './project' }),
        ]),
      ),
      { mode: 0o600 },
    );
    const loaded = await loadConfig(path);
    expect(loaded.ok ? 'accepted' : loaded.error).toContain(
      'holds the evidence directory of the rule lab',
    );
  });

  test('refuses, as a run would, a records file its group or others can read', async () => {
    const { dir, path } = setUp(valid([rule()], { output: './records.jsonl' }));
    writeFileSync(join(dir, 'records.jsonl'), '', { mode: 0o644 });
    chmodSync(join(dir, 'records.jsonl'), 0o644);
    const loaded = await loadConfig(path);
    expect(loaded.ok ? 'accepted' : loaded.error).toContain(
      'can be read or written by its group or by others',
    );
  });

  test('refuses a configuration file others can change, a link to one, or one with two names', async () => {
    const writable = setUp(valid());
    chmodSync(writable.path, 0o620);
    expect((await loadConfig(writable.path)).ok).toBe(false);
    const target = setUp(valid());
    const linked = join(target.dir, 'link.json');
    symlinkSync(target.path, linked);
    expect((await loadConfig(linked)).ok).toBe(false);
    const named = setUp(valid());
    linkSync(named.path, join(named.dir, 'second.json'));
    const twice = await loadConfig(named.path);
    expect(twice.ok ? 'accepted' : twice.error).toContain('has more than one link');
  });

  test('refuses a working directory whose exposed directory has a mount point below it', async () => {
    // /dev holds /dev/pts, a mount point of every Linux system.
    const loaded = await loadConfig(setUp(valid([rule({ cwd: '/dev' })])).path);
    expect(loaded.ok ? 'accepted' : loaded.error).toContain('has a mount point below it');
  });

  test('checks the directory its sandbox exposes, the repository around the working directory', async () => {
    // The rule works in src/ of a repository whose root holds the configuration and the records:
    // the sandbox shows the whole repository.
    const { dir, path } = setUp(null, '{}');
    mkdirSync(join(dir, '.git'));
    mkdirSync(join(dir, 'src'));
    writeFileSync(path, JSON.stringify(valid([rule({ cwd: './src' })])), { mode: 0o600 });
    const loaded = await loadConfig(path);
    expect(loaded.ok ? 'accepted' : loaded.error).toContain(
      `rules[0].cwd: the directory its sandbox exposes, ${dir}, holds the configuration`,
    );
  });

  test('refuses a configuration inside the working directory of a rule', async () => {
    const { project } = setUp(valid());
    const inside = join(project, 'daemon.json');
    writeFileSync(inside, JSON.stringify(valid([rule({ cwd: '.' })])), { mode: 0o600 });
    const loaded = await loadConfig(inside);
    expect(loaded.ok ? 'accepted' : loaded.error).toContain('holds the configuration');
  });
});
