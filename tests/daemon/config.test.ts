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
import {
  daemonSecrets,
  engagementChanged,
  loadConfig,
  mcpChanged,
} from '../../src/daemon/config.ts';
import { inertText } from '../../src/daemon/notifications.ts';
import { sandboxHost } from '../../src/sandbox/bwrap.ts';
import { sandboxTestsRun } from '../helpers/sandbox.ts';

const CONFIG_MODULE = join(import.meta.dir, '../../src/daemon/config.ts');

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

// The daemon runs on Linux only: its configuration is checked against what a sandbox would
// expose, which reads the mount table.
describe.if(process.platform === 'linux')('loadConfig', () => {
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
    writeFileSync(join(dir, 'open.json'), JSON.stringify({ scope: {} }), { mode: 0o600 });
    writeFileSync(
      join(dir, 'bounded.json'),
      JSON.stringify({
        scope: {},
        window: { from: '2026-01-01T00:00:00Z', until: '2026-01-02T00:00:00Z' },
      }),
      { mode: 0o600 },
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

  // An unattended offensive task goes where its engagement says: the file is held as the MCP file
  // is, when the configuration is read and before each session.
  test('refuses an engagement file another user could have written, or reached by a link', async () => {
    const { dir, path } = setUp(null, '{}');
    const engagement = join(dir, 'lab.json');
    const window = { from: '2026-01-01T00:00:00Z', until: '2026-01-02T00:00:00Z' };
    writeFileSync(engagement, JSON.stringify({ scope: {}, window }), { mode: 0o600 });
    const lab = (file: string) =>
      valid([rule({ preset: 'offensive', environment: 'lab', engagement: file })]);
    writeFileSync(path, JSON.stringify(lab('./lab.json')), { mode: 0o600 });
    const loaded = await loadConfig(path);
    if (!loaded.ok) throw new Error(loaded.error);
    const rule0 = loaded.value.rules[0];
    if (rule0 === undefined) throw new Error('no rule');
    chmodSync(engagement, 0o620);
    const writable = await loadConfig(path);
    expect(writable.ok ? 'accepted' : writable.error).toContain(
      `rules[0].engagement: the engagement file ${engagement} can be written by its group or by others`,
    );
    expect(await engagementChanged(rule0)).toBe(
      `the engagement file ${engagement} can be written by its group or by others`,
    );
    chmodSync(engagement, 0o600);
    linkSync(engagement, join(dir, 'second.json'));
    expect(await engagementChanged(rule0)).toBe(
      `the engagement file ${engagement} has more than one link`,
    );
    rmSync(join(dir, 'second.json'));
    symlinkSync(engagement, join(dir, 'linked.json'));
    writeFileSync(path, JSON.stringify(lab('./linked.json')), { mode: 0o600 });
    const linked = await loadConfig(path);
    expect(linked.ok ? 'accepted' : linked.error).toContain('cannot read the engagement file');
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
      { mode: 0o600 },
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

  test('takes a budget file beside the configuration, and refuses one a task or another user could change', async () => {
    const budget = (file: string) => ({
      budget: { sessionsPerHour: 30, tokensPerHour: 2_000_000, file },
    });
    const { path } = setUp(valid([rule()], budget('./budget.json')));
    const loaded = await loadConfig(path);
    expect(loaded.ok ? loaded.value.budget.file : loaded.error).toBe(
      join(path, '..', 'budget.json'),
    );
    const cases: [Record<string, unknown>, string][] = [
      [valid([rule()], budget('./project/budget.json')), 'holds the budget file'],
      [valid([rule()], budget('/usr/budget.json')), 'budget.file: is under /usr'],
      [valid([rule()], budget('./missing/budget.json')), 'budget.file: its directory'],
      [valid([rule()], budget('./daemon.json')), 'budget.file: is the configuration'],
      [
        valid([rule()], { ...budget('./records.jsonl'), output: './records.jsonl' }),
        'budget.file: is the records file',
      ],
    ];
    for (const [config, expected] of cases) {
      expect(await refusal(config)).toContain(expected);
    }
    const shared = setUp(valid([rule()], budget('./shared/budget.json')));
    mkdirSync(join(shared.dir, 'shared'), { mode: 0o777 });
    chmodSync(join(shared.dir, 'shared'), 0o777);
    const open = await loadConfig(shared.path);
    expect(open.ok ? 'accepted' : open.error).toContain('can be written by its group or by others');
    // A file the daemon could not have written is kept aside when it starts, not refused here.
    const readable = setUp(valid([rule()], budget('./budget.json')));
    writeFileSync(join(readable.dir, 'budget.json'), '', { mode: 0o644 });
    chmodSync(join(readable.dir, 'budget.json'), 0o644);
    expect((await loadConfig(readable.path)).ok).toBe(true);
    // Nor may it be a rule's engagement file, which the daemon would replace.
    const lab = setUp(
      valid([rule({ preset: 'offensive', environment: 'lab', engagement: './lab.json' })], {
        ...budget('./lab.json'),
      }),
    );
    const window = { from: '2026-01-01T00:00:00Z', until: '2026-01-02T00:00:00Z' };
    writeFileSync(join(lab.dir, 'lab.json'), JSON.stringify({ scope: {}, window }), {
      mode: 0o600,
    });
    const engagement = await loadConfig(lab.path);
    expect(engagement.ok ? 'accepted' : engagement.error).toContain(
      'budget.file: is the engagement file of rules[0]',
    );
    // Its lock neither.
    expect(
      await refusal(valid([rule()], { ...budget('./events.sock'), socket: './events.sock.lock' })),
    ).toContain('budget.file: its lock ');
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

  // The configuration read in a mount namespace of its own, with `mounts` made in it: what loading
  // it says.
  const loadWithMounts = (path: string, mounts: string[]): string => {
    const bwrap = sandboxHost();
    if (typeof bwrap === 'string') throw new Error(bwrap);
    const read = Bun.spawnSync(
      [
        bwrap.bwrap,
        '--unshare-user',
        '--dev-bind',
        '/',
        '/',
        ...mounts,
        process.execPath,
        '-e',
        `const { loadConfig } = await import(${JSON.stringify(CONFIG_MODULE)});
         const loaded = await loadConfig(process.env.CONFIG_PATH);
         console.log(loaded.ok ? 'accepted' : loaded.error);`,
      ],
      { env: { ...process.env, CONFIG_PATH: path }, stderr: 'pipe' },
    );
    expect(read.stderr.toString()).toBe('');
    return read.stdout.toString();
  };

  // A tmpfs mounted below the project: no directory a sandbox may expose has a mount below it on
  // every system.
  test.if(sandboxTestsRun)(
    'refuses a working directory whose exposed directory has a mount point below it',
    () => {
      const { project, path } = setUp(valid());
      const mounted = join(project, 'mounted');
      mkdirSync(mounted);
      expect(loadWithMounts(path, ['--tmpfs', mounted])).toContain(
        `the directory its sandbox exposes, ${project}, has a mount point below it, ${mounted}`,
      );
    },
  );

  // A bind mount shows the configuration's directory at a second path, which names alone do not
  // tell from another directory.
  test.if(sandboxTestsRun)(
    "refuses a working directory that is the configuration's directory under another path",
    () => {
      const { dir, path } = setUp(null, '{}');
      const alias = `${dir}-alias`;
      mkdirSync(alias);
      writeFileSync(path, JSON.stringify(valid([rule({ cwd: alias })])), { mode: 0o600 });
      expect(loadWithMounts(path, ['--bind', dir, alias])).toContain(
        `rules[0].cwd: the directory its sandbox exposes, ${alias}, holds the configuration`,
      );
    },
  );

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

describe.if(process.platform === 'linux')('loadConfig notifications', () => {
  const env = {
    SIEM_HMAC: 'k'.repeat(32),
    NTFY_TOKEN: 'tk_phone_token',
    TELEGRAM_BOT_TOKEN: '123456:telegram-bot-token',
  };
  const channels = [
    { id: 'siem', type: 'webhook', url: 'https://siem.example/in', secretEnv: 'SIEM_HMAC' },
    { id: 'phone', type: 'ntfy', url: 'https://ntfy.example/base/sec', tokenEnv: 'NTFY_TOKEN' },
    { id: 'tg', type: 'telegram', tokenEnv: 'TELEGRAM_BOT_TOKEN', chat: '-100123' },
  ];
  const routes = [
    { events: ['finding'], minSeverity: 'high', channels: ['siem', 'phone', 'tg'] },
  ] as const;
  const load = async (
    notifications: unknown,
    rules: unknown[] = [rule()],
    given: Record<string, string> = env,
  ) => loadConfig(setUp(valid(rules, { notifications })).path, given);
  const refused = async (notifications: unknown, given: Record<string, string> = env) => {
    const loaded = await load(notifications, [rule()], given);
    return loaded.ok ? 'accepted' : loaded.error.slice(loaded.error.indexOf(': ') + 2);
  };

  test('reads channels and routes, with the credentials their variables hold', async () => {
    const loaded = await load({ channels, routes }, [rule({ maxSeverity: 'medium' })]);
    expect(loaded.ok ? 'accepted' : loaded.error).toBe('accepted');
    if (!loaded.ok) return;
    expect(loaded.value.rules[0]?.maxSeverity).toBe('medium');
    expect(loaded.value.notifications).toEqual({
      channels: [
        {
          id: 'siem',
          type: 'webhook',
          url: 'https://siem.example/in',
          secret: env.SIEM_HMAC,
          perMinute: 10,
        },
        // The topic is posted in the body, to the server.
        {
          id: 'phone',
          type: 'ntfy',
          url: 'https://ntfy.example/base/',
          topic: 'sec',
          secret: env.NTFY_TOKEN,
          perMinute: 10,
        },
        {
          id: 'tg',
          type: 'telegram',
          url: 'https://api.telegram.org/',
          secret: env.TELEGRAM_BOT_TOKEN,
          chat: '-100123',
          perMinute: 10,
        },
      ],
      routes: [{ events: ['finding'], minSeverity: 'high', channels: ['siem', 'phone', 'tg'] }],
    });
  });

  test('refuses a channel it cannot reach safely or without its credential, naming the item', async () => {
    const cases: [unknown, string][] = [
      [
        [{ ...channels[0], url: 'http://siem.example/in' }],
        'notifications.channels[0].url: must be an https:// URL, or an http:// one of this host',
      ],
      [
        [{ ...channels[0], url: 'https://user:pass@siem.example/in' }],
        'notifications.channels[0].url: must not hold a user or a password',
      ],
      [
        [{ ...channels[0], secretEnv: undefined }],
        'notifications.channels[0].secretEnv: is required',
      ],
      [
        [{ ...channels[0], secretEnv: 'UNSET_VARIABLE' }],
        'notifications.channels[0].secretEnv: the variable UNSET_VARIABLE is not set',
      ],
      [
        [{ ...channels[0], secretEnv: 'NTFY_TOKEN' }],
        'notifications.channels[0].secretEnv: must name a key of at least 16 characters',
      ],
      // A variable the daemon gives its tasks would take the credential to them.
      [
        [{ ...channels[1], tokenEnv: 'NULLRIVET_OLLAMA_TOKEN' }],
        'notifications.channels[0].tokenEnv: names NULLRIVET_OLLAMA_TOKEN, which the daemon gives its tasks',
      ],
      [[{ ...channels[1], tokenEnv: 'ANTHROPIC_API_KEY' }], 'which the daemon gives its tasks'],
      [
        [{ ...channels[1], url: 'https://ntfy.example/' }],
        'notifications.channels[0].url: must end with its topic',
      ],
      [
        [{ ...channels[1], chat: '-1' }],
        'notifications.channels[0].chat: is not a field of a ntfy channel',
      ],
      [[{ ...channels[2], chat: 'everyone' }], 'notifications.channels[0].chat: must be a chat id'],
      [
        [{ ...channels[2], tokenEnv: 'NTFY_TOKEN' }],
        'notifications.channels[0].tokenEnv: must name a bot token',
      ],
      [
        [{ ...channels[2], type: 'slack' }],
        'notifications.channels[0].type: must be webhook, ntfy or telegram',
      ],
      [[channels[0], channels[0]], 'notifications.channels[1].id: repeats siem'],
      [
        [{ ...channels[0], modelText: 'no' }],
        'notifications.channels[0].modelText: must be true or false',
      ],
    ];
    for (const [given, expected] of cases) {
      const routed = { channels: given, routes: [{ events: ['finding'], channels: ['siem'] }] };
      expect(await refused(routed)).toContain(expected);
    }
    // The value of a variable is never part of an error.
    const short = await refused(
      { channels: [{ ...channels[0], secretEnv: 'NTFY_TOKEN' }], routes },
      env,
    );
    expect(short).not.toContain(env.NTFY_TOKEN);
  });

  test('takes HTTP to this host, for a receiver beside the daemon', async () => {
    const local = [{ ...channels[0], url: 'http://127.0.0.1:8080/in' }];
    expect(
      await refused({ channels: local, routes: [{ events: ['finding'], channels: ['siem'] }] }),
    ).toBe('accepted');
  });

  test('refuses an HTTP channel of this host a proxy would take, unless NO_PROXY names it', async () => {
    const local = {
      channels: [{ ...channels[0], url: 'http://127.0.0.1:8080/in' }],
      routes: [{ events: ['finding'], channels: ['siem'] }],
    };
    const proxied = { ...env, HTTP_PROXY: 'http://proxy.example:3128' };
    expect(await refused(local, proxied)).toContain(
      'notifications.channels[0].url: goes through the proxy of HTTP_PROXY in clear; add 127.0.0.1 to NO_PROXY',
    );
    expect(await refused(local, { ...proxied, NO_PROXY: 'localhost, 127.0.0.1' })).toBe('accepted');
    expect(await refused(local, { ...env, ALL_PROXY: 'http://proxy.example:3128' })).toContain(
      'goes through the proxy of ALL_PROXY in clear',
    );
    // HTTPS goes through the proxy as a tunnel, its content unread.
    expect(await refused({ channels, routes }, proxied)).toBe('accepted');
  });

  test('refuses a route to a channel it does not have, or of a failed notification', async () => {
    expect(
      await refused({ channels, routes: [{ events: ['finding'], channels: ['pager'] }] }),
    ).toContain('notifications.routes[0].channels[0]: must be the id of a channel');
    expect(
      await refused({ channels, routes: [{ events: ['notification.failed'], channels: ['tg'] }] }),
    ).toContain('notifications.routes[0].events[0]: is never routed');
    expect(
      await refused({
        channels,
        routes: [{ events: ['finding'], minSeverity: 'urgent', channels: ['tg'] }],
      }),
    ).toContain(
      'notifications.routes[0].minSeverity: must be one of info, low, medium, high, critical',
    );
    expect(await refused({ channels, routes: [] })).toContain(
      'notifications.routes: must list 1 to 64 routes',
    );
  });
});

describe.if(process.platform === 'linux')('loadConfig heartbeat', () => {
  // A ping URL: its path is the check's credential, and no error may show it.
  const CHECK = '0f8e7d6c-id-of-the-check';
  const env = {
    HEARTBEAT_URL: `https://checks.example/ping/${CHECK}`,
    HEARTBEAT_HMAC: 'h'.repeat(32),
    SHORT_KEY: 'short-key',
  };
  const load = (heartbeat: unknown, given: Record<string, string> = env) =>
    loadConfig(setUp(valid([rule()], { heartbeat })).path, given);

  test('reads the URL and the key from their variables, with a beat a minute by default', async () => {
    const signed = await load({ urlEnv: 'HEARTBEAT_URL', secretEnv: 'HEARTBEAT_HMAC' });
    expect(signed.ok ? signed.value.heartbeat : signed.error).toEqual({
      url: env.HEARTBEAT_URL,
      secret: env.HEARTBEAT_HMAC,
      intervalMs: 60_000,
    });
    const plain = await load({ urlEnv: 'HEARTBEAT_URL', intervalSeconds: 300 });
    expect(plain.ok ? plain.value.heartbeat : plain.error).toEqual({
      url: env.HEARTBEAT_URL,
      intervalMs: 300_000,
    });
  });

  test('refuses a heartbeat it cannot send safely, naming the item and never the URL', async () => {
    const at = (url: string) => ({ ...env, HEARTBEAT_URL: url });
    const cases: [unknown, Record<string, string>, string][] = [
      [{}, env, 'heartbeat.urlEnv: is required'],
      [
        { urlEnv: 'UNSET_VARIABLE' },
        env,
        'heartbeat.urlEnv: the variable UNSET_VARIABLE is not set',
      ],
      [
        { urlEnv: 'HEARTBEAT_URL' },
        at(`http://checks.example/ping/${CHECK}`),
        'heartbeat.urlEnv (HEARTBEAT_URL): must be an https:// URL, or an http:// one of this host',
      ],
      [
        { urlEnv: 'HEARTBEAT_URL' },
        at(`https://user:${CHECK}@checks.example/`),
        "heartbeat.urlEnv (HEARTBEAT_URL): must not hold a user or a password: the URL is the check's credential, and basic authentication is not supported",
      ],
      [{ urlEnv: 'HEARTBEAT_URL' }, at(CHECK), 'heartbeat.urlEnv (HEARTBEAT_URL): must be a URL'],
      [
        { urlEnv: 'HEARTBEAT_URL' },
        at(`https://checks.example/ping/${CHECK}#x`),
        'heartbeat.urlEnv (HEARTBEAT_URL): must not hold a fragment',
      ],
      // A variable the daemon gives its tasks would take the check's credential to them.
      [
        { urlEnv: 'ANTHROPIC_API_KEY' },
        { ...env, ANTHROPIC_API_KEY: env.HEARTBEAT_URL },
        'heartbeat.urlEnv: names ANTHROPIC_API_KEY, which the daemon gives its tasks',
      ],
      [
        { urlEnv: 'HEARTBEAT_URL', secretEnv: 'SHORT_KEY' },
        env,
        'heartbeat.secretEnv: must name a key of at least 16 characters',
      ],
      [
        { urlEnv: 'HEARTBEAT_URL', intervalSeconds: 10 },
        env,
        'heartbeat.intervalSeconds: must be an integer from 30 to 3600',
      ],
      [{ urlEnv: 'HEARTBEAT_URL', url: env.HEARTBEAT_URL }, env, 'heartbeat: unknown field "url"'],
    ];
    for (const [heartbeat, given, expected] of cases) {
      const loaded = await load(heartbeat, given);
      const problem = loaded.ok ? 'accepted' : loaded.error;
      expect(problem).toContain(expected);
      expect(problem).not.toContain(CHECK);
    }
  });

  test("counts the heartbeat's URL and key among the secrets kept out of what the daemon tells", async () => {
    const loaded = await load({ urlEnv: 'HEARTBEAT_URL', secretEnv: 'HEARTBEAT_HMAC' });
    if (!loaded.ok) throw new Error(loaded.error);
    const secrets = daemonSecrets(loaded.value, env);
    expect(secrets).toContainEqual({ value: env.HEARTBEAT_URL, what: 'URL of the heartbeat' });
    expect(secrets).toContainEqual({ value: env.HEARTBEAT_HMAC, what: 'key of the heartbeat' });
  });
});

describe.if(process.platform === 'linux')('loadConfig telemetry', () => {
  // A token in the endpoint's path, as some receivers take one: no error may show it.
  const PATH_TOKEN = 'b7c6d5e4-path-token';
  const TOKEN = 'otlp-token-0123456789';
  const env = {
    OTLP_ENDPOINT: `https://otel.example:4318/ingest/${PATH_TOKEN}`,
    OTLP_TOKEN: TOKEN,
    OTLP_TENANT: 'tenant-7',
  };
  const load = (telemetry: unknown, given: Record<string, string> = env) =>
    loadConfig(setUp(valid([rule()], { telemetry })).path, given);
  const minimal = (extra: Record<string, unknown> = {}) => ({
    endpointEnv: 'OTLP_ENDPOINT',
    metrics: {},
    ...extra,
  });

  test('reads the endpoint and the headers from their variables, with protobuf every minute by default', async () => {
    const loaded = await load(
      minimal({
        headers: {
          Authorization: { scheme: 'Bearer', valueEnv: 'OTLP_TOKEN' },
          'X-Scope-OrgID': { valueEnv: 'OTLP_TENANT' },
        },
        resource: { 'deployment.environment.name': 'production', 'host.name': 'vm-prod-01' },
      }),
    );
    expect(loaded.ok ? loaded.value.telemetry : loaded.error).toEqual({
      endpoint: env.OTLP_ENDPOINT,
      metricsUrl: `https://otel.example:4318/ingest/${PATH_TOKEN}/v1/metrics`,
      tracesUrl: `https://otel.example:4318/ingest/${PATH_TOKEN}/v1/traces`,
      protocol: 'http/protobuf',
      timeoutMs: 10_000,
      headers: {
        Authorization: { scheme: 'Bearer', value: TOKEN },
        'X-Scope-OrgID': { value: 'tenant-7' },
      },
      metrics: { intervalMs: 60_000 },
      resource: { 'deployment.environment.name': 'production', 'host.name': 'vm-prod-01' },
    });
    const json = await load(
      minimal({ protocol: 'http/json', timeoutSeconds: 5, metrics: { intervalSeconds: 15 } }),
      { OTLP_ENDPOINT: 'http://127.0.0.1:4318/' },
    );
    expect(json.ok ? json.value.telemetry : json.error).toEqual({
      endpoint: 'http://127.0.0.1:4318/',
      metricsUrl: 'http://127.0.0.1:4318/v1/metrics',
      tracesUrl: 'http://127.0.0.1:4318/v1/traces',
      protocol: 'http/json',
      timeoutMs: 5_000,
      headers: {},
      metrics: { intervalMs: 15_000 },
      resource: {},
    });
    const without = await loadConfig(setUp(valid()).path, env);
    expect(without.ok && without.value.telemetry).toBeUndefined();
  });

  test('exports the metrics, the traces or both, all the sessions traced by default', async () => {
    const traced = async (telemetry: unknown) => {
      const loaded = await load(telemetry);
      if (!loaded.ok) throw new Error(loaded.error);
      return loaded.value.telemetry;
    };
    const only = await traced({ endpointEnv: 'OTLP_ENDPOINT', traces: {} });
    expect(only?.traces).toEqual({ sampleRate: 1 });
    expect(only?.metrics).toBeUndefined();
    // The interval is not checked against the timeout without the metrics it paces.
    expect(
      await traced({
        endpointEnv: 'OTLP_ENDPOINT',
        timeoutSeconds: 60,
        traces: { sampleRate: 0.1 },
      }),
    ).toMatchObject({ traces: { sampleRate: 0.1 }, timeoutMs: 60_000 });
    const both = await traced(minimal({ traces: { sampleRate: 0.25 } }));
    expect(both).toMatchObject({ metrics: { intervalMs: 60_000 }, traces: { sampleRate: 0.25 } });
  });

  test('refuses a telemetry it cannot export safely, naming the item and never a credential', async () => {
    const at = (url: string) => ({ ...env, OTLP_ENDPOINT: url });
    const cases: [unknown, Record<string, string>, string][] = [
      [{ metrics: {} }, env, 'telemetry.endpointEnv: is required'],
      [minimal({ endpointEnv: 'UNSET_VARIABLE' }), env, 'the variable UNSET_VARIABLE is not set'],
      [
        minimal(),
        at(`http://otel.example/${PATH_TOKEN}`),
        'telemetry.endpointEnv (OTLP_ENDPOINT): must be an https:// URL, or an http:// one of this host',
      ],
      [
        minimal(),
        at(`https://user:${PATH_TOKEN}@otel.example/`),
        'must not hold a user or a password: a credential goes in telemetry.headers',
      ],
      [minimal(), at(`https://otel.example/?key=${PATH_TOKEN}`), 'must not hold a query'],
      // Empty, they are in neither URL.search nor URL.hash, but the path would land after them.
      [minimal(), at(`https://otel.example/${PATH_TOKEN}?`), 'must not hold a query'],
      [minimal(), at(`https://otel.example/${PATH_TOKEN}#`), 'must not hold a fragment'],
      [minimal(), at(`https://otel.example/${PATH_TOKEN}#x`), 'must not hold a fragment'],
      [minimal(), at(PATH_TOKEN), 'telemetry.endpointEnv (OTLP_ENDPOINT): must be a URL'],
      [
        minimal(),
        { ...env, OTLP_ENDPOINT: 'http://127.0.0.1:4318', HTTP_PROXY: 'http://proxy.example:3128' },
        'goes through the proxy of HTTP_PROXY in clear; add 127.0.0.1 to NO_PROXY',
      ],
      [
        minimal({ endpointEnv: 'ANTHROPIC_API_KEY' }),
        { ...env, ANTHROPIC_API_KEY: env.OTLP_ENDPOINT },
        'telemetry.endpointEnv: names ANTHROPIC_API_KEY, which the daemon gives its tasks',
      ],
      // The traces alone hold their credentials as the metrics do.
      [
        { endpointEnv: 'ANTHROPIC_API_KEY', traces: {} },
        { ...env, ANTHROPIC_API_KEY: env.OTLP_ENDPOINT },
        'telemetry.endpointEnv: names ANTHROPIC_API_KEY, which the daemon gives its tasks',
      ],
      [
        {
          endpointEnv: 'OTLP_ENDPOINT',
          traces: {},
          headers: { Authorization: { valueEnv: 'OPENAI_API_KEY' } },
        },
        { ...env, OPENAI_API_KEY: TOKEN },
        'names OPENAI_API_KEY, which the daemon gives its tasks',
      ],
      [
        minimal({ protocol: 'grpc' }),
        env,
        'telemetry.protocol: must be http/protobuf or http/json',
      ],
      [
        minimal({ timeoutSeconds: 0 }),
        env,
        'telemetry.timeoutSeconds: must be an integer from 1 to 60',
      ],
      [
        { endpointEnv: 'OTLP_ENDPOINT' },
        env,
        'telemetry: must name what the daemon exports: metrics, traces or both',
      ],
      [
        minimal({ metrics: { intervalSeconds: 5 } }),
        env,
        'telemetry.metrics.intervalSeconds: must be an integer from 10 to 3600',
      ],
      [
        minimal({ timeoutSeconds: 30, metrics: { intervalSeconds: 20 } }),
        env,
        'telemetry.metrics.intervalSeconds: must be at least telemetry.timeoutSeconds (30)',
      ],
      [
        minimal({ metrics: { intervalSeconds: 60, temporality: 'delta' } }),
        env,
        'telemetry.metrics: unknown field "temporality"',
      ],
      ...[0, -0.5, 1.5, '0.5', null].map(
        (sampleRate): [unknown, Record<string, string>, string] => [
          minimal({ traces: { sampleRate } }),
          env,
          'telemetry.traces.sampleRate: must be a number above 0 and at most 1',
        ],
      ),
      [
        minimal({ traces: { sampleRate: 1, sampler: 'parent' } }),
        env,
        'telemetry.traces: unknown field "sampler"',
      ],
      [minimal({ endpoint: env.OTLP_ENDPOINT }), env, 'telemetry: unknown field "endpoint"'],
      [minimal({ headers: [] }), env, 'telemetry.headers: must be an object'],
      [
        minimal({ headers: { 'Bad Header': { valueEnv: 'OTLP_TOKEN' } } }),
        env,
        'telemetry.headers.Bad Header: must be named as an HTTP header',
      ],
      [
        minimal({ headers: { 'Content-Type': { valueEnv: 'OTLP_TOKEN' } } }),
        env,
        'telemetry.headers.Content-Type: is a header the transport sets',
      ],
      [
        minimal({ headers: { Host: { valueEnv: 'OTLP_TOKEN' } } }),
        env,
        'telemetry.headers.Host: is a header the transport sets',
      ],
      [
        minimal({
          headers: { 'X-Key': { valueEnv: 'OTLP_TOKEN' }, 'x-key': { valueEnv: 'OTLP_TENANT' } },
        }),
        env,
        'telemetry.headers.x-key: repeats a header in another case',
      ],
      [
        minimal({
          headers: Object.fromEntries(
            Array.from({ length: 9 }, (_, index) => [`X-H${index}`, { valueEnv: 'OTLP_TOKEN' }]),
          ),
        }),
        env,
        'telemetry.headers: must name at most 8 headers',
      ],
      [
        minimal({ headers: { Authorization: { scheme: 'Bearer' } } }),
        env,
        'telemetry.headers.Authorization.valueEnv: is required',
      ],
      [
        minimal({ headers: { Authorization: { value: TOKEN } } }),
        env,
        'telemetry.headers.Authorization: unknown field "value"',
      ],
      [
        minimal({ headers: { Authorization: { scheme: 'Bearer x', valueEnv: 'OTLP_TOKEN' } } }),
        env,
        'telemetry.headers.Authorization.scheme: must be a scheme such as Bearer',
      ],
      // A value with a space would be a scheme and a credential in one variable; the scheme is
      // given apart.
      [
        minimal({ headers: { Authorization: { valueEnv: 'OTLP_TOKEN' } } }),
        { ...env, OTLP_TOKEN: `Bearer ${TOKEN}` },
        'the variable OTLP_TOKEN must hold printable characters only, without spaces',
      ],
      [
        minimal({ headers: { Authorization: { valueEnv: 'OPENAI_API_KEY' } } }),
        { ...env, OPENAI_API_KEY: TOKEN },
        'telemetry.headers.Authorization.valueEnv: names OPENAI_API_KEY, which the daemon gives its tasks',
      ],
      [
        minimal({ resource: { 'host.ip': '10.0.0.1' } }),
        env,
        'telemetry.resource: unknown field "host.ip"',
      ],
      [
        minimal({ resource: { 'service.name': 'other' } }),
        env,
        'telemetry.resource: unknown field "service.name"',
      ],
      [
        minimal({ resource: { 'host.name': ' vm-prod-01' } }),
        env,
        'telemetry.resource.host.name: must be printable text of at most 255 characters',
      ],
      [
        minimal({ resource: { 'host.name': 'vm\nprod' } }),
        env,
        'telemetry.resource.host.name: must be printable text of at most 255 characters',
      ],
    ];
    for (const [telemetry, given, expected] of cases) {
      const loaded = await load(telemetry, given);
      const problem = loaded.ok ? 'accepted' : loaded.error;
      expect(problem).toContain(expected);
      expect(problem).not.toContain(PATH_TOKEN);
      expect(problem).not.toContain(TOKEN);
    }
  });

  test("appends v1/metrics to the endpoint's path, whatever its form", async () => {
    const cases: [string, string][] = [
      ['https://otel.example/base', 'https://otel.example/base/v1/metrics'],
      ['https://otel.example/base/', 'https://otel.example/base/v1/metrics'],
      ['https://otel.example', 'https://otel.example/v1/metrics'],
      ['HTTPS://OTEL.example:443', 'https://otel.example/v1/metrics'],
      ['https://otel.example:4318/a/b', 'https://otel.example:4318/a/b/v1/metrics'],
      ['http://[::1]:4318', 'http://[::1]:4318/v1/metrics'],
    ];
    for (const [given, expected] of cases) {
      const loaded = await load(minimal(), { ...env, OTLP_ENDPOINT: given });
      expect(loaded.ok ? loaded.value.telemetry?.metricsUrl : loaded.error).toBe(expected);
      expect(new URL(expected).pathname.endsWith('/v1/metrics')).toBe(true);
    }
  });

  test('cannot route its records to a channel', async () => {
    const loaded = await loadConfig(
      setUp(
        valid([rule()], {
          telemetry: minimal(),
          notifications: {
            channels: [
              {
                id: 'siem',
                type: 'webhook',
                url: 'https://siem.example/in',
                secretEnv: 'WEBHOOK_KEY',
              },
            ],
            routes: [{ events: ['telemetry.failed'], channels: ['siem'] }],
          },
        }),
      ).path,
      { ...env, WEBHOOK_KEY: 'w'.repeat(32) },
    );
    expect(loaded.ok ? 'accepted' : loaded.error).toContain(
      'notifications.routes[0].events[0]: must be one of',
    );
  });

  test('takes an endpoint of this host in clear when each exemption list names it', async () => {
    const proxied = {
      ...env,
      OTLP_ENDPOINT: 'http://127.0.0.1:4318',
      http_proxy: 'http://proxy.example:3128',
    };
    expect((await load(minimal(), proxied)).ok).toBe(false);
    expect((await load(minimal(), { ...proxied, no_proxy: '127.0.0.1' })).ok).toBe(true);
    // An https:// endpoint reaches a proxy through a tunnel, its headers inside it.
    const tunnelled = await load(minimal(), { ...env, HTTPS_PROXY: 'http://proxy.example:3128' });
    expect(tunnelled.ok).toBe(true);
  });

  test("counts the endpoint and the headers' values among the secrets kept out of what the daemon tells", async () => {
    const loaded = await load(
      minimal({ headers: { Authorization: { scheme: 'Bearer', valueEnv: 'OTLP_TOKEN' } } }),
    );
    if (!loaded.ok) throw new Error(loaded.error);
    const secrets = daemonSecrets(loaded.value, env);
    for (const signal of ['metrics', 'traces']) {
      expect(secrets).toContainEqual({
        value: `https://otel.example:4318/ingest/${PATH_TOKEN}/v1/${signal}`,
        what: 'endpoint of the telemetry',
      });
    }
    expect(secrets).toContainEqual({ value: TOKEN, what: 'header Authorization of the telemetry' });
    expect(inertText(`the receiver said ${TOKEN} is not valid`, secrets)).not.toContain(TOKEN);
  });

  test('takes the endpoint out of a text that holds it as given or as a URL writes it', async () => {
    // As given: no path appended. As a URL writes it: the host in lower case, the default port
    // left out.
    const given = `HTTPS://OTEL.example:443/ingest/${PATH_TOKEN}`;
    const loaded = await load(minimal(), { ...env, OTLP_ENDPOINT: given });
    if (!loaded.ok) throw new Error(loaded.error);
    const secrets = daemonSecrets(loaded.value, env);
    for (const text of [
      `the collector at ${given} refused the export`,
      `fetch https://otel.example/ingest/${PATH_TOKEN} failed`,
      `POST https://otel.example/ingest/${PATH_TOKEN}/v1/metrics: 503`,
    ]) {
      expect(inertText(text, secrets)).not.toContain(PATH_TOKEN);
    }
  });
});

describe.if(process.platform === 'linux')('loadConfig canaries', () => {
  // Ping URLs: their paths are the checks' credentials, and no error may show them.
  const CHECK = '5a4b3c2d-id-of-the-check';
  const env = {
    TETRAGON_URL: `https://checks.example/ping/${CHECK}`,
    FIM_URL: 'https://checks.example/ping/fim-check',
    CANARY_HMAC: 'c'.repeat(32),
    SHORT_KEY: 'short-key',
  };
  const tetragon = (extra: Record<string, unknown> = {}) => ({
    source: 'canary.tetragon',
    key: 'vm-prod-01',
    urlEnv: 'TETRAGON_URL',
    ...extra,
  });
  const load = (
    canaries: unknown,
    extra: Record<string, unknown> = {},
    given: Record<string, string> = env,
  ) => loadConfig(setUp(valid([rule()], { canaries, ...extra })).path, given);

  test('reads each check, its URL and key from their variables, and its age limit', async () => {
    const loaded = await load([
      tetragon({ secretEnv: 'CANARY_HMAC' }),
      { source: 'canary.fim', key: 'vm-prod-01', urlEnv: 'FIM_URL', maxAgeSeconds: 3600 },
    ]);
    expect(loaded.ok ? loaded.value.canaries : loaded.error).toEqual([
      {
        source: 'canary.tetragon',
        key: 'vm-prod-01',
        url: env.TETRAGON_URL,
        secret: env.CANARY_HMAC,
        maxAgeMs: 600_000,
      },
      { source: 'canary.fim', key: 'vm-prod-01', url: env.FIM_URL, maxAgeMs: 3_600_000 },
    ]);
  });

  test('refuses a check it cannot tell apart or send to safely, naming the item and never the URL', async () => {
    const cases: [unknown, string][] = [
      [[], 'canaries: must list 1 to 256 checks'],
      [{}, 'canaries: must list 1 to 256 checks'],
      [
        [tetragon({ source: 'tetragon' })],
        'canaries[0].source: must be canary. followed by 1 to 57 lower-case letters',
      ],
      [[tetragon({ key: '' })], 'canaries[0].key: must be a non-empty text'],
      [[tetragon({ key: undefined })], 'canaries[0].key: must be a non-empty text'],
      [
        [tetragon(), tetragon({ urlEnv: 'FIM_URL' })],
        'canaries[1]: repeats the source and the key of canaries[0]',
      ],
      [[tetragon({ urlEnv: undefined })], 'canaries[0].urlEnv: is required'],
      [
        [tetragon({ secretEnv: 'SHORT_KEY' })],
        'canaries[0].secretEnv: must name a key of at least 16 characters',
      ],
      [
        [tetragon({ maxAgeSeconds: 30 })],
        'canaries[0].maxAgeSeconds: must be an integer from 60 to 86400',
      ],
      [[tetragon({ url: env.TETRAGON_URL })], 'canaries[0]: unknown field "url"'],
      // Through one URL, the canaries of one host would renew the check of another.
      [
        [tetragon(), tetragon({ key: 'vm-prod-02' })],
        'canaries[1].urlEnv: holds the URL of canaries[0].urlEnv: each check needs a URL of its own',
      ],
    ];
    for (const [canaries, expected] of cases) {
      const loaded = await load(canaries);
      const problem = loaded.ok ? 'accepted' : loaded.error;
      expect(problem).toContain(expected);
      expect(problem).not.toContain(CHECK);
    }
  });

  test("refuses a check whose URL is the heartbeat's, which would renew it", async () => {
    const loaded = await load([tetragon()], { heartbeat: { urlEnv: 'TETRAGON_URL' } });
    expect(loaded.ok ? 'accepted' : loaded.error).toContain(
      'canaries[0].urlEnv: holds the URL of heartbeat.urlEnv: each check needs a URL of its own',
    );
  });

  test("refuses a check, the heartbeat's too, whose URL is a channel's, without showing it", async () => {
    const notifications = {
      channels: [{ id: 'siem', type: 'webhook', url: env.TETRAGON_URL, secretEnv: 'CANARY_HMAC' }],
      routes: [{ events: ['finding'], channels: ['siem'] }],
    };
    for (const [canaries, extra, expected] of [
      [[tetragon()], {}, 'canaries[0].urlEnv'],
      [
        [tetragon({ urlEnv: 'FIM_URL' })],
        { heartbeat: { urlEnv: 'TETRAGON_URL' } },
        'heartbeat.urlEnv',
      ],
    ] as const) {
      const loaded = await load(canaries, { notifications, ...extra });
      const problem = loaded.ok ? 'accepted' : loaded.error;
      expect(problem).toContain(
        `${expected}: holds the URL of the channel siem: its notifications would renew the check`,
      );
      expect(problem).not.toContain(CHECK);
    }
  });

  test("refuses a rule of a canary's source: the daemon takes those events as canaries", async () => {
    expect(await refusal(valid([rule({ source: 'canary.tetragon' })]))).toBe(
      'rules[0].source: must not begin with canary.: the daemon takes those as canaries',
    );
  });

  test("counts each check's URL and key among the secrets kept out of what the daemon tells", async () => {
    const loaded = await load([tetragon({ secretEnv: 'CANARY_HMAC' })]);
    if (!loaded.ok) throw new Error(loaded.error);
    const secrets = daemonSecrets(loaded.value, env);
    expect(secrets).toContainEqual({
      value: env.TETRAGON_URL,
      what: 'URL of the check of canary.tetragon vm-prod-01',
    });
    expect(secrets).toContainEqual({
      value: env.CANARY_HMAC,
      what: 'key of the check of canary.tetragon vm-prod-01',
    });
  });
});

describe.if(process.platform === 'linux')('loadConfig inputs', () => {
  test('reads a socket and a periodic rule', async () => {
    const { dir, path } = setUp(null, '{}');
    writeFileSync(
      path,
      JSON.stringify(
        valid([rule(), rule({ id: 'recheck', source: undefined, every: '24h' })], {
          socket: './run/daemon.sock',
        }),
      ),
      { mode: 0o600 },
    );
    const loaded = await loadConfig(path);
    expect(loaded.ok ? 'accepted' : loaded.error).toBe('accepted');
    if (!loaded.ok) return;
    expect(loaded.value.socket).toBe(join(dir, 'run', 'daemon.sock'));
    expect(loaded.value.rules[1]).toMatchObject({ id: 'recheck', everyMs: 86_400_000 });
    expect(loaded.value.rules[1]?.source).toBeUndefined();
  });

  test('refuses a rule with both or neither of source and every, or with what only a source takes', async () => {
    const cases: [unknown, string][] = [
      [valid([rule({ every: '1h' })]), 'rules[0]: must have either a source'],
      [valid([rule({ source: undefined })]), 'rules[0]: must have either a source'],
      [
        valid([rule({ source: undefined, every: '1h', batch: { events: 2 } })]),
        'rules[0].batch: is given only with a source',
      ],
      [valid([rule({ source: undefined, every: '30s' })]), 'rules[0].every: must be at least 1m'],
      [valid([rule({ source: undefined, every: 'daily' })]), 'rules[0].every: must be a duration'],
      [valid([rule({ agentsMd: 'yes' })]), 'rules[0].agentsMd: must be true or false'],
      // An empty duration is no duration: the default is had by leaving the field out.
      [valid([rule({ timeout: '' })]), 'rules[0].timeout: must be a duration'],
    ];
    for (const [config, expected] of cases) expect(await refusal(config)).toContain(expected);
  });

  test('refuses a socket a sandbox would show, in a directory others can enter, or with too long a path', async () => {
    // In the rule's project, a task could give the daemon events.
    const inProject = setUp(valid([rule()], { socket: './project/daemon.sock' }));
    chmodSync(inProject.project, 0o700);
    const exposed = await loadConfig(inProject.path);
    expect(exposed.ok ? 'accepted' : exposed.error).toContain("holds the socket's directory");
    const { dir, path } = setUp(valid([rule()], { socket: './shared/daemon.sock' }));
    mkdirSync(join(dir, 'shared'), { mode: 0o755 });
    chmodSync(join(dir, 'shared'), 0o755);
    const shared = await loadConfig(path);
    expect(shared.ok ? 'accepted' : shared.error).toContain("socket: the socket's directory");
    expect(shared.ok ? '' : shared.error).toContain('give it mode 0700');
    expect(await refusal(valid([rule()], { socket: `/tmp/${'s'.repeat(120)}.sock` }))).toContain(
      'socket: must be at most 107 bytes',
    );
    // The socket is made at a longer name of its directory first.
    expect(await refusal(valid([rule()], { socket: `/tmp/${'d'.repeat(95)}/s` }))).toContain(
      'in a directory of at most 94',
    );
  });
});

describe.if(process.platform === 'linux')('loadConfig MCP', () => {
  const env = { RECORDS_TOKEN: 'records-token-1', NTFY_TOKEN: 'tk_phone_token' };
  const records = {
    url: 'https://records.example.com/mcp',
    tokenEnv: 'RECORDS_TOKEN',
    sandboxes: ['inspect'],
    tools: { lookup: { effect: 'read', sha256: 'a'.repeat(64) } },
  };
  // A configuration whose rule names an MCP file beside it, or `where` in its directory.
  const withMcp = (
    servers: Record<string, unknown> = { records },
    extra: Record<string, unknown> = {},
    where = 'mcp.json',
  ) => {
    const made = setUp(valid([rule({ mcp: { file: `./${where}`, ...extra } })]));
    const file = join(made.dir, where);
    writeFileSync(file, JSON.stringify({ servers }), { mode: 0o600 });
    return { ...made, file };
  };
  const refused = async (made: { path: string }) => {
    const loaded = await loadConfig(made.path, env);
    return loaded.ok ? 'accepted' : loaded.error.slice(loaded.error.indexOf(': ') + 2);
  };

  test('refuses a budget file that is the MCP file of a rule', async () => {
    const made = setUp(
      valid([rule({ mcp: { file: './mcp.json' } })], {
        budget: { sessionsPerHour: 30, tokensPerHour: 2_000_000, file: './mcp.json' },
      }),
    );
    writeFileSync(join(made.dir, 'mcp.json'), JSON.stringify({ servers: { records } }), {
      mode: 0o600,
    });
    expect(await refused(made)).toContain('budget.file: is the MCP file of rules[0]');
  });

  test('reads the file of a rule, the credentials it names and the calls a session may make', async () => {
    const made = withMcp();
    const loaded = await loadConfig(made.path, env);
    if (!loaded.ok) throw new Error(loaded.error);
    expect(loaded.value.rules[0]?.mcp).toEqual({
      path: made.file,
      sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      variables: ['RECORDS_TOKEN'],
      maxCalls: 50,
    });
    const limited = await loadConfig(withMcp({ records }, { maxCalls: 5 }).path, env);
    expect(limited.ok && limited.value.rules[0]?.mcp?.maxCalls).toBe(5);
  });

  test('refuses a file the preset cannot take or the daemon would not read, naming the item', async () => {
    const offensive = setUp(valid([rule({ preset: 'offensive', mcp: { file: './mcp.json' } })]));
    expect(await refused(offensive)).toStartWith(
      "rules[0].mcp: is refused with the offensive preset: its engagement limits the sandbox's network",
    );
    expect(await refused(withMcp({ records: { ...records, sandboxes: undefined } }))).toContain(
      'rules[0].mcp.file: servers.records: is not opted in to the inspect sandbox',
    );
    expect(
      await refused(withMcp({ local: { command: [process.execPath], tools: records.tools } })),
    ).toContain('rules[0].mcp.file: servers.local: a stdio server runs on this machine');
    expect(await refused(withMcp({ records }, { maxCalls: 0 }))).toBe(
      'rules[0].mcp.maxCalls: must be an integer from 1 to 10000',
    );
    expect(await refused(withMcp({ records }, { calls: 5 }))).toBe(
      'rules[0].mcp: unknown field "calls"',
    );
    const linked = withMcp();
    linkSync(linked.file, join(linked.dir, 'second-name.json'));
    expect(await refused(linked)).toContain('rules[0].mcp.file: the MCP file');
    expect(await refused(linked)).toContain('has more than one link');
  });

  test('takes an hourly budget of MCP calls, which must hold a session of each rule', async () => {
    const budgeted = (calls: number, maxCalls: number | null = 20) => {
      const made = setUp({
        ...valid([
          rule({ mcp: { file: './mcp.json', ...(maxCalls === null ? {} : { maxCalls }) } }),
        ]),
        budget: { sessionsPerHour: 30, tokensPerHour: 2_000_000, mcpCallsPerHour: calls },
      });
      writeFileSync(join(made.dir, 'mcp.json'), JSON.stringify({ servers: { records } }), {
        mode: 0o600,
      });
      return made;
    };
    const loaded = await loadConfig(budgeted(100).path, env);
    expect(loaded.ok && loaded.value.budget.mcpCallsPerHour).toBe(100);
    expect(await refused(budgeted(10))).toBe(
      'rules[0].mcp.maxCalls: is more than budget.mcpCallsPerHour, which could never hold a session',
    );
    // A rule that leaves maxCalls out is given no more than the budget holds.
    const defaulted = await loadConfig(budgeted(10, null).path, env);
    expect(defaulted.ok && defaulted.value.rules[0]?.mcp?.maxCalls).toBe(10);
  });

  test("refuses a file the rule's sandbox would show", async () => {
    const inside = withMcp({ records }, {}, 'project/mcp.json');
    expect(await refused(inside)).toContain('holds the MCP file of the rule ssh-alerts');
  });

  test('refuses a channel credential that a rule gives its tasks', async () => {
    const made = setUp(
      valid([rule({ mcp: { file: './mcp.json' } })], {
        notifications: {
          channels: [
            {
              id: 'phone',
              type: 'ntfy',
              url: 'https://ntfy.example/sec',
              tokenEnv: 'RECORDS_TOKEN',
            },
          ],
          routes: [{ events: ['finding'], channels: ['phone'] }],
        },
      }),
    );
    writeFileSync(join(made.dir, 'mcp.json'), JSON.stringify({ servers: { records } }), {
      mode: 0o600,
    });
    expect(await refused(made)).toBe(
      'notifications.channels[0].tokenEnv: names RECORDS_TOKEN, which the MCP file of a rule gives its tasks; name a variable of its own',
    );
  });

  test('counts the credentials of the file among the secrets kept out of notifications', async () => {
    const loaded = await loadConfig(withMcp().path, env);
    if (!loaded.ok) throw new Error(loaded.error);
    const secrets = daemonSecrets(loaded.value, env);
    expect(secrets).toContainEqual({
      value: 'records-token-1',
      what: 'credential of the MCP file of the rule ssh-alerts',
    });
    expect(inertText('Token records-token-1 found in config.yml', secrets)).not.toContain(
      'records-token-1',
    );
  });

  test('refuses a heartbeat variable that a rule gives its tasks', async () => {
    const made = setUp(
      valid([rule({ mcp: { file: './mcp.json' } })], { heartbeat: { urlEnv: 'RECORDS_TOKEN' } }),
    );
    writeFileSync(join(made.dir, 'mcp.json'), JSON.stringify({ servers: { records } }), {
      mode: 0o600,
    });
    expect(await refused(made)).toBe(
      'heartbeat.urlEnv: names RECORDS_TOKEN, which the MCP file of a rule gives its tasks; name a variable of its own',
    );
  });

  test('refuses a telemetry header whose variable a rule gives its tasks', async () => {
    const made = setUp(
      valid([rule({ mcp: { file: './mcp.json' } })], {
        telemetry: {
          endpointEnv: 'OTLP_ENDPOINT',
          headers: { Authorization: { scheme: 'Bearer', valueEnv: 'RECORDS_TOKEN' } },
          metrics: {},
        },
      }),
    );
    writeFileSync(join(made.dir, 'mcp.json'), JSON.stringify({ servers: { records } }), {
      mode: 0o600,
    });
    const loaded = await loadConfig(made.path, { ...env, OTLP_ENDPOINT: 'https://otel.example' });
    expect(loaded.ok ? 'accepted' : loaded.error).toContain(
      'telemetry.headers.Authorization.valueEnv: names RECORDS_TOKEN, which the MCP file of a rule gives its tasks; name a variable of its own',
    );
  });

  test('tells a file changed since it was read', async () => {
    const made = withMcp();
    const loaded = await loadConfig(made.path, env);
    if (!loaded.ok) throw new Error(loaded.error);
    const [read] = loaded.value.rules;
    if (read === undefined) throw new Error('no rule');
    expect(await mcpChanged(read, env)).toBeNull();
    writeFileSync(made.file, JSON.stringify({ servers: { records, other: records } }));
    expect(await mcpChanged(read, env)).toBe(
      `the MCP file ${made.file} changed since the daemon read it; restart the daemon to take the new one`,
    );
  });
});
