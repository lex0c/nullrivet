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
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import {
  daemonSecrets,
  engagementChanged,
  loadConfig,
  mcpChanged,
} from '../../src/daemon/config.ts';
import { inertText } from '../../src/daemon/notifications.ts';
import { sandboxHost } from '../../src/sandbox/bwrap.ts';
import { producerUser } from '../helpers/producer-user.ts';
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

describe.if(producerUser !== undefined)('loadConfig response', () => {
  const producer = producerUser as { name: string; uid: number };
  const response = (
    extra: Record<string, unknown> = {},
    attestations: Record<string, unknown> = {},
  ) => ({
    response: {
      asset: 'vm-prod-01',
      attestations: {
        socket: './attest/attest.sock',
        producers: [{ user: producer.name, sources: ['suricata'] }],
        ...attestations,
      },
      ...extra,
    },
  });
  // The directory root would make for the attestation socket, of this user, with mode 2750.
  const attestDirectory = (dir: string, mode = 0o2750): void => {
    mkdirSync(join(dir, 'attest'));
    chmodSync(join(dir, 'attest'), mode);
  };

  test('reads the asset, the attestation socket and its producers, with their uids', async () => {
    const { dir, path } = setUp(valid([rule()], response()));
    attestDirectory(dir);
    const loaded = await loadConfig(path);
    expect(loaded.ok ? loaded.value.response : loaded.error).toEqual({
      asset: 'vm-prod-01',
      attestations: {
        socket: join(dir, 'attest', 'attest.sock'),
        producers: [{ user: producer.name, uid: producer.uid, sources: ['suricata'] }],
      },
    });
  });

  test('refuses a response that names no asset or no producer, or a producer it cannot trust', async () => {
    const own = userInfo().username;
    const cases: [unknown, string][] = [
      [valid([rule()], { response: { attestations: {} } }), 'response.asset: is required'],
      [valid([rule()], response({ asset: 'VM-1' })), 'response.asset: must be 1 to 128 lower-case'],
      [valid([rule()], { response: { asset: 'vm' } }), 'response.attestations: is required'],
      [valid([rule()], response({ mode: 'automatic' })), 'response: unknown field "mode"'],
      [valid([rule()], response({}, { producers: [] })), 'producers: must list 1 to 16 producers'],
      [
        valid(
          [rule()],
          response({}, { producers: [{ user: 'nullrivet-no-such-user', sources: ['s'] }] }),
        ),
        'producers[0].user: names no user: nullrivet-no-such-user',
      ],
      [
        valid([rule()], response({}, { producers: [{ user: '-x', sources: ['s'] }] })),
        'producers[0].user: must be a user name',
      ],
      [
        valid([rule()], response({}, { producers: [{ user: 'root', sources: ['s'] }] })),
        'producers[0].user: is root',
      ],
      [
        valid([rule()], response({}, { producers: [{ user: own, sources: ['s'] }] })),
        "producers[0].user: is the daemon's own user",
      ],
      [
        valid([rule()], response({}, { producers: [{ user: producer.name, sources: [] }] })),
        'producers[0].sources: must list 1 to 64 sources',
      ],
      [
        valid(
          [rule()],
          response({}, { producers: [{ user: producer.name, sources: ['canary.x'] }] }),
        ),
        "producers[0].sources[0]: is a canary's source",
      ],
      [
        valid(
          [rule()],
          response({}, { producers: [{ user: producer.name, sources: ['s', 's'] }] }),
        ),
        'producers[0].sources: repeats s',
      ],
      [
        valid(
          [rule()],
          response(
            {},
            {
              producers: [
                { user: producer.name, sources: ['a'] },
                { user: producer.name, sources: ['b'] },
              ],
            },
          ),
        ),
        'producers[1].user: names a user another producer names',
      ],
    ];
    for (const [config, expected] of cases) expect(await refusal(config)).toContain(expected);
  });

  const ruleResponse = (actions: Record<string, unknown> = {}) => ({
    mode: 'recommend',
    actions: {
      'firewall.block_ip': {
        maxSeconds: 1800,
        minSourceSeverity: 'high',
        maxEventAgeSeconds: 300,
        ...actions,
      },
    },
  });

  test("reads the responses a rule's tasks may propose", async () => {
    const { dir, path } = setUp(
      valid([rule({ source: 'suricata', response: ruleResponse() })], response()),
    );
    attestDirectory(dir);
    const loaded = await loadConfig(path);
    expect(loaded.ok ? loaded.value.rules[0]?.response : loaded.error).toEqual({
      mode: 'recommend',
      actions: {
        'firewall.block_ip': {
          maxSeconds: 1800,
          minSourceSeverity: 'high',
          maxEventAgeSeconds: 300,
        },
      },
    });
  });

  test.each(['approval', 'automatic'])(
    'reads the %s mode, which asks the response broker at its socket',
    async (mode) => {
      const { dir, path } = setUp(
        valid(
          [rule({ source: 'suricata', response: { ...ruleResponse(), mode } })],
          response({ broker: { socket: '/run/nullrivet-response/client/broker.sock' } }),
        ),
      );
      attestDirectory(dir);
      const loaded = await loadConfig(path);
      if (!loaded.ok) throw new Error(loaded.error);
      expect(loaded.value.rules[0]?.response?.mode).toBe(mode);
      expect(loaded.value.response?.broker).toEqual({
        socket: '/run/nullrivet-response/client/broker.sock',
      });
    },
  );

  test('reads a freeze of the recommend and approval modes, and refuses it in the automatic mode', async () => {
    const limits = { maxSeconds: 3600, minSourceSeverity: 'critical', maxEventAgeSeconds: 120 };
    const freeze = { mode: 'recommend', actions: { 'systemd.freeze_unit': limits } };
    const broker = response({ broker: { socket: '/run/nullrivet-response/client/broker.sock' } });
    const read = setUp(valid([rule({ source: 'suricata', response: freeze })], response()));
    attestDirectory(read.dir);
    const loaded = await loadConfig(read.path);
    expect(loaded.ok ? loaded.value.rules[0]?.response : loaded.error).toEqual(freeze as never);
    // A block and a freeze both recommended.
    const both = { mode: 'recommend', actions: { ...ruleResponse().actions, ...freeze.actions } };
    const mixed = setUp(valid([rule({ source: 'suricata', response: both })], response()));
    attestDirectory(mixed.dir);
    expect((await loadConfig(mixed.path)).ok).toBe(true);
    for (const response of [
      { ...freeze, mode: 'approval' },
      { ...both, mode: 'approval' },
    ]) {
      const { dir, path } = setUp(valid([rule({ source: 'suricata', response })], broker));
      attestDirectory(dir);
      const loaded = await loadConfig(path);
      expect(loaded.ok ? loaded.value.rules[0]?.response?.mode : loaded.error).toBe('approval');
    }
    // Never one action asked in the approval mode in place of the mode written: the whole rule is
    // refused.
    for (const response of [
      { ...freeze, mode: 'automatic' },
      { ...both, mode: 'automatic' },
    ]) {
      const { dir, path } = setUp(valid([rule({ source: 'suricata', response })], broker));
      attestDirectory(dir);
      const refused = await loadConfig(path);
      expect(refused.ok ? 'accepted' : refused.error).toContain(
        'rules[0].response.mode: is "automatic", but systemd.freeze_unit is approved by an administrator alone: the response broker never approves it on its own policy',
      );
    }
  });

  test("refuses a rule's responses its tasks could not rest on an attested event, or out of their limits", async () => {
    const at = 'rules[0].response';
    const suricata = (extra: Record<string, unknown>) => rule({ source: 'suricata', ...extra });
    const cases: [unknown, string][] = [
      [valid([suricata({ response: ruleResponse() })]), `${at}: needs response.attestations`],
      [
        valid([rule({ response: ruleResponse() })], response()),
        `${at}: needs a producer of the source wazuh`,
      ],
      [
        valid([rule({ source: undefined, every: '1h', response: ruleResponse() })], response()),
        `${at}: is given only with a source`,
      ],
      [
        valid([suricata({ response: { ...ruleResponse(), mode: 'unattended' } })], response()),
        `${at}.mode: must be "recommend", "approval" or "automatic"`,
      ],
      [
        valid([suricata({ response: { ...ruleResponse(), mode: 'automatic' } })], response()),
        `${at}.mode: is "automatic", which needs response.broker`,
      ],
      [
        valid([suricata({ response: { ...ruleResponse(), mode: 'approval' } })], response()),
        `${at}.mode: is "approval", which needs response.broker`,
      ],
      [
        valid(
          [suricata({ response: ruleResponse() })],
          response({ broker: { socket: `/${'b'.repeat(120)}/broker.sock` } }),
        ),
        'response.broker.socket: must be at most 107 bytes',
      ],
      [
        valid([suricata({ response: ruleResponse() })], response({ broker: {} })),
        'response.broker.socket: is required',
      ],
      [
        valid([suricata({ response: { mode: 'recommend' } })], response()),
        `${at}.actions: is required`,
      ],
      [
        valid([suricata({ response: { mode: 'recommend', actions: {} } })], response()),
        `${at}.actions: must name one or more of firewall.block_ip`,
      ],
      [
        valid(
          [suricata({ response: { mode: 'recommend', actions: { 'host.isolate': {} } } })],
          response(),
        ),
        `${at}.actions: unknown field "host.isolate"`,
      ],
      [
        valid([suricata({ response: ruleResponse({ maxSeconds: 86_401 }) })], response()),
        `${at}.actions.firewall.block_ip.maxSeconds: must be an integer from 60 to 86400`,
      ],
      [
        valid([suricata({ response: ruleResponse({ minSourceSeverity: undefined }) })], response()),
        `${at}.actions.firewall.block_ip.minSourceSeverity: is required`,
      ],
      [
        valid([suricata({ response: ruleResponse({ maxEventAgeSeconds: 0 }) })], response()),
        `${at}.actions.firewall.block_ip.maxEventAgeSeconds: must be an integer from 1 to 86400`,
      ],
    ];
    for (const [config, expected] of cases) {
      const { dir, path } = setUp(config);
      attestDirectory(dir);
      const loaded = await loadConfig(path);
      expect(loaded.ok ? 'accepted' : loaded.error).toContain(expected);
    }
  });

  test('refuses an attestation directory root did not make for this user and the producers alone', async () => {
    const cases: [number | null, string][] = [
      [null, 'does not exist; make it with mode 2750'],
      [0o0750, 'does not have the set-group-id bit'],
      [0o2770, 'must be entered by its group alone'],
      [0o2751, 'must be entered by its group alone'],
      [0o2700, 'must be entered by its group alone'],
    ];
    for (const [mode, expected] of cases) {
      const { dir, path } = setUp(valid([rule()], response()));
      if (mode !== null) attestDirectory(dir, mode);
      const loaded = await loadConfig(path);
      expect(loaded.ok ? 'accepted' : loaded.error).toContain(
        `response.attestations.socket: the attestation socket's directory`,
      );
      expect(loaded.ok ? '' : loaded.error).toContain(expected);
    }
  });

  test("refuses a response broker's socket a sandbox would show, and takes one not made yet", async () => {
    const inProject = setUp(
      valid([rule()], response({ broker: { socket: './project/broker/broker.sock' } })),
    );
    attestDirectory(inProject.dir);
    mkdirSync(join(inProject.project, 'broker'));
    const exposed = await loadConfig(inProject.path);
    expect(exposed.ok ? 'accepted' : exposed.error).toContain(
      "holds the response broker's socket directory",
    );
    // A broker not installed yet stops no session: its directory is checked once it exists.
    const absent = setUp(
      valid([rule()], response({ broker: { socket: '/nonexistent/broker/broker.sock' } })),
    );
    attestDirectory(absent.dir);
    const loaded = await loadConfig(absent.path);
    expect(loaded.ok ? 'accepted' : loaded.error).toBe('accepted');
  });

  test("takes the broker's follow file beside the configuration, and refuses one a task or another user could change", async () => {
    const follow = (followFile: string, extra: Record<string, unknown> = {}) =>
      valid([rule()], {
        ...response({ broker: { socket: '/nonexistent/broker/broker.sock', followFile } }),
        ...extra,
      });
    // The configuration's refusal, with a directory `shared` of mode `shared` beside it.
    const refused = async (config: Record<string, unknown>, shared?: number): Promise<string> => {
      const { dir, path } = setUp(config);
      attestDirectory(dir);
      if (shared !== undefined) {
        mkdirSync(join(dir, 'shared'), { mode: shared });
        chmodSync(join(dir, 'shared'), shared);
      }
      const loaded = await loadConfig(path);
      return loaded.ok ? `accepted ${loaded.value.response?.broker?.followFile}` : loaded.error;
    };
    const { dir, path } = setUp(follow('./follow.json'));
    attestDirectory(dir);
    const loaded = await loadConfig(path);
    expect(loaded.ok ? loaded.value.response?.broker?.followFile : loaded.error).toBe(
      join(path, '..', 'follow.json'),
    );
    const at = 'response.broker.followFile';
    const budget = { sessionsPerHour: 30, tokensPerHour: 2_000_000, file: './budget.json' };
    const cases: [Record<string, unknown>, string][] = [
      [follow('./project/follow.json'), 'holds the follow file'],
      [follow('/usr/follow.json'), `${at}: is under /usr`],
      [follow('./missing/follow.json'), `${at}: its directory`],
      [follow('./daemon.json'), `${at}: is the configuration`],
      [follow('./budget.json', { budget }), 'budget.file: is the follow file'],
      [follow('./budget.json.lock', { budget }), 'budget.file: its lock'],
      [
        follow('./follow.json', { budget: { ...budget, file: './follow.json.lock' } }),
        'budget.file: is the lock of the follow file',
      ],
    ];
    for (const [config, expected] of cases) expect(await refused(config)).toContain(expected);
    expect(await refused(follow('./shared/follow.json'), 0o770)).toContain(
      'can be written by its group or by others',
    );
    expect(
      await refusal(
        valid([rule()], {
          ...response({ broker: { socket: '/run/b.sock', followFile: './f.json', other: 1 } }),
        }),
      ),
    ).toContain('response.broker: unknown field "other"');
  });

  test('refuses an attestation socket a sandbox would show, the budget file, or too long a path', async () => {
    const inProject = setUp(
      valid([rule()], response({}, { socket: './project/attest/attest.sock' })),
    );
    chmodSync(inProject.project, 0o700);
    attestDirectory(inProject.project);
    const exposed = await loadConfig(inProject.path);
    expect(exposed.ok ? 'accepted' : exposed.error).toContain(
      "holds the attestation socket's directory",
    );
    const budgetIsSocket = setUp(
      valid([rule()], {
        ...response(),
        budget: { sessionsPerHour: 30, tokensPerHour: 2_000_000, file: './attest/attest.sock' },
      }),
    );
    attestDirectory(budgetIsSocket.dir);
    const budget = await loadConfig(budgetIsSocket.path);
    expect(budget.ok ? 'accepted' : budget.error).toContain(
      'budget.file: is the attestation socket',
    );
    expect(
      await refusal(valid([rule()], response({}, { socket: `/tmp/${'s'.repeat(120)}.sock` }))),
    ).toContain('response.attestations.socket: must be at most 107 bytes');
  });
});
