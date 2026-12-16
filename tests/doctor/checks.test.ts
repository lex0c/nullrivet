import { describe, expect, test } from 'bun:test';
import {
  type CheckResult,
  configurationFails,
  type DoctorIntent,
  type DoctorProbes,
  runChecks,
} from '../../src/doctor/checks.ts';
import type { LimitedStart } from '../../src/sandbox/limits.ts';
import type { GuestHost } from '../../src/sandbox/vm/launch.ts';

const GIB = 1024 ** 3;

const cgroup: LimitedStart = {
  how: 'cgroup',
  prefix: () => [],
  env: {},
  warnings: [],
  memoryBytes: 8 * GIB,
};

const guest = {
  qemu: '/usr/bin/qemu-system-x86_64',
  qemuVersion: '10.1.0',
  slirpVersion: '4.9.1',
  kernel: { release: '6.12.0', path: '/lib/modules/6.12.0/vmlinuz' },
  fixedByOperator: [],
  firmware: { directories: ['/usr/share/qemu'], files: [] },
  processor: { smt: 'off', vulnerabilities: {} },
} as unknown as GuestHost;
const MIB = 1024 ** 2;

// A Linux host with every part a configuration can need.
const probes = (overrides: Partial<DoctorProbes> = {}): DoctorProbes => ({
  version: '1.9.0',
  platform: 'linux',
  arch: 'x64',
  uid: 1000,
  executable: '/home/user/.local/bin/nullrivet',
  compiled: true,
  onPath: (name) => `/usr/bin/${name}`,
  isDirectory: async () => true,
  notDumpable: () => null,
  sandboxHost: () => ({ bwrap: '/usr/bin/bwrap', arch: 'x64', version: [0, 11, 0] }),
  limits: async () => cgroup,
  sandboxProject: async (cwd) => ({ root: cwd }),
  trialStart: async () => null,
  runtimeDirectory: () => '/run/user/1000',
  projectFilesystem: () => null,
  networkTools: () => ({
    unshare: '/usr/bin/unshare',
    nsenter: '/usr/bin/nsenter',
    nft: '/usr/bin/nft',
    pasta: '/usr/bin/pasta',
    sh: '/bin/sh',
    mount: '/usr/bin/mount',
    mkdir: '/usr/bin/mkdir',
  }),
  coreScheduling: () => null,
  guestHost: () => guest,
  guestResources: () => ({ memoryMiB: 4096, cpus: 4 }),
  updateTarget: () => ({ real: '/home/user/.local/bin/nullrivet' }),
  gh: async () => ({ gh: '/usr/bin/gh', version: '2.62' }),
  latestRelease: async () => ({
    installed: '1.9.0',
    latest: '1.9.0',
    available: false,
    message: 'nullrivet 1.9.0 is the latest release',
  }),
  ...overrides,
});

const intent = (overrides: Partial<DoctorIntent> = {}): DoctorIntent => ({
  model: undefined,
  overrides: {},
  sandbox: undefined,
  unattended: undefined,
  mode: 'auto',
  interactive: false,
  vm: false,
  vmKernel: undefined,
  vmQemuFixed: [],
  checkUpdate: false,
  cwd: '/work/project',
  settingProblems: [],
  env: {},
  ...overrides,
});

const run = (given: Partial<DoctorIntent> = {}, host: Partial<DoctorProbes> = {}) =>
  runChecks(intent(given), probes(host), () => undefined, new AbortController().signal);

const find = (results: readonly CheckResult[], id: string): CheckResult => {
  const found = results.find((result) => result.id === id);
  if (found === undefined) throw new Error(`no check ${id} in ${results.map((r) => r.id)}`);
  return found;
};

describe('the checks', () => {
  test('of a host with every part, in a stable order, find nothing missing', async () => {
    const results = await run({ model: 'ollama/qwen2.5-coder:7b' });
    expect(results.map((result) => result.id)).toEqual([
      'runtime.executable',
      'runtime.user',
      'runtime.cwd',
      'runtime.bash',
      'runtime.git',
      'runtime.not-dumpable',
      'environment.settings',
      'models.anthropic',
      'models.openai',
      'models.ollama',
      'models.openrouter',
      'models.google',
      'models.xai',
      'models.selected',
      'sandbox.bubblewrap',
      'sandbox.limits',
      'sandbox.project',
      'sandbox.inspect',
      'sandbox.workspace',
      'sandbox.security',
      'sandbox.core-scheduling',
      'vm.host',
      'update.executable',
      'update.gh',
    ]);
    expect(results.filter((result) => result.status === 'failed')).toEqual([]);
    expect(configurationFails(results)).toBe(false);
  });

  test('are told as each ends, in the order returned', async () => {
    const told: string[] = [];
    const results = await runChecks(
      intent(),
      probes(),
      (result) => told.push(result.id),
      new AbortController().signal,
    );
    expect(told).toEqual(results.map((result) => result.id));
  });

  test('say how far each goes: only the starts and the limits are functional', async () => {
    const results = await run();
    expect(
      results.filter((result) => result.verification === 'functional').map((result) => result.id),
    ).toEqual(['runtime.not-dumpable', 'sandbox.limits', 'sandbox.inspect']);
    expect(find(results, 'sandbox.workspace').verification).toBe('prerequisites');
    expect(find(results, 'sandbox.security').verification).toBe('prerequisites');
    expect(find(results, 'vm.host').verification).toBe('prerequisites');
  });
});

describe('a missing part', () => {
  test('is an unavailable feature until the configuration names it, then a failure', async () => {
    const host = { sandboxHost: () => 'sandbox profiles need Bubblewrap (bwrap)' };
    const inventory = await run({}, host);
    expect(find(inventory, 'sandbox.bubblewrap')).toMatchObject({
      status: 'unavailable',
      required: false,
    });
    expect(configurationFails(inventory)).toBe(false);

    const workspace = await run({ sandbox: 'workspace' }, host);
    expect(find(workspace, 'sandbox.bubblewrap')).toMatchObject({
      status: 'failed',
      required: true,
    });
    expect(configurationFails(workspace)).toBe(true);
  });

  test('skips what depends on it, once, instead of failing each', async () => {
    const results = await run(
      { sandbox: 'security' },
      { sandboxHost: () => 'sandbox profiles need Bubblewrap (bwrap)' },
    );
    expect(results.filter((result) => result.status === 'failed').map((r) => r.id)).toEqual([
      'sandbox.bubblewrap',
    ]);
    for (const id of ['sandbox.inspect', 'sandbox.workspace', 'sandbox.security']) {
      expect(find(results, id).status).toBe('skipped');
    }
    expect(find(results, 'sandbox.security').required).toBe(true);
    expect(find(results, 'sandbox.workspace').required).toBe(false);
  });

  test('that a configuration needs, left unchecked, still stops it', () => {
    const skipped: CheckResult = {
      id: 'sandbox.security',
      status: 'skipped',
      verification: 'prerequisites',
      required: true,
      message: 'it needs an inspect sandbox to start',
    };
    expect(configurationFails([skipped])).toBe(true);
    expect(configurationFails([{ ...skipped, required: false }])).toBe(false);
  });
});

describe('the runtime', () => {
  test('needs bash, git and the working directory', async () => {
    const results = await run(
      { cwd: '/gone' },
      {
        onPath: (name) => (name === 'git' ? null : `/usr/bin/${name}`),
        isDirectory: async () => null,
      },
    );
    expect(find(results, 'runtime.git')).toMatchObject({ status: 'failed', required: true });
    expect(find(results, 'runtime.git').message).toContain('git is not on PATH');
    expect(find(results, 'runtime.bash').status).toBe('ok');
    expect(find(results, 'runtime.cwd')).toMatchObject({
      status: 'failed',
      message: '--cwd does not exist: /gone',
    });
    expect(find(results, 'sandbox.project').status).toBe('skipped');
  });

  test('warns of root, which the daemon and the virtual machine refuse', async () => {
    const results = await run({}, { uid: 0 });
    expect(find(results, 'runtime.user').status).toBe('warning');
    expect(configurationFails(results)).toBe(false);
  });

  test('warns when commands can read the environment that holds the keys', async () => {
    const results = await run({}, { notDumpable: () => 'prctl(PR_SET_DUMPABLE, 0) failed' });
    expect(find(results, 'runtime.not-dumpable')).toMatchObject({ status: 'warning' });
  });
});

describe('the settings of the environment', () => {
  test('that a run would refuse fail, each named; one a given option replaces warns', async () => {
    const results = await run({
      settingProblems: [
        {
          variable: 'NULLRIVET_TIMEOUT',
          message: "NULLRIVET_TIMEOUT got '10d'",
          overridden: false,
        },
        { variable: 'NULLRIVET_EFFORT', message: "NULLRIVET_EFFORT got 'x'", overridden: true },
      ],
    });
    const settings = find(results, 'environment.settings');
    expect(settings).toMatchObject({ status: 'failed', required: true });
    expect(settings.message).toContain("NULLRIVET_TIMEOUT got '10d'");
    expect(settings.message).toContain("NULLRIVET_EFFORT got 'x', and the option given");

    const overridden = await run({
      settingProblems: [
        { variable: 'NULLRIVET_EFFORT', message: "NULLRIVET_EFFORT got 'x'", overridden: true },
      ],
    });
    expect(find(overridden, 'environment.settings')).toMatchObject({
      status: 'warning',
      required: false,
    });
    expect(configurationFails(overridden)).toBe(false);
  });
});

describe('the permission mode', () => {
  test('ask is told only where a run would open the interactive session', async () => {
    const session = await run({ mode: 'ask', interactive: true });
    expect(find(session, 'environment.permission')).toMatchObject({
      status: 'ok',
      verification: 'configuration',
      required: true,
    });
    expect(find(session, 'environment.permission').hint).toBeUndefined();

    // As with --json, or outside a terminal: a run would be refused, the doctor still exits with 0.
    const outside = await run({ mode: 'ask', interactive: false });
    expect(find(outside, 'environment.permission')).toMatchObject({
      status: 'warning',
      message: expect.stringContaining('ask needs the interactive session'),
      hint: expect.stringContaining('choose auto or readonly'),
    });
    expect(configurationFails(outside)).toBe(false);
  });

  test('auto and readonly need nothing to be checked', async () => {
    for (const mode of ['auto', 'readonly'] as const) {
      const results = await run({ mode, interactive: false });
      expect(results.some((result) => result.id === 'environment.permission')).toBe(false);
    }
  });
});

describe('the models', () => {
  test('tell which families have a key, without the key', async () => {
    const results = await run({}, {});
    expect(find(results, 'models.anthropic')).toMatchObject({
      status: 'unavailable',
      message: 'ANTHROPIC_API_KEY is not set, for https://api.anthropic.com',
    });
    const keyed = await run({ env: { ANTHROPIC_API_KEY: 'sk-key-of-the-test' } });
    expect(find(keyed, 'models.anthropic').status).toBe('ok');
    expect(JSON.stringify(keyed)).not.toContain('sk-key-of-the-test');
  });

  test('show an endpoint by its origin alone: a path or a user can hold a credential', async () => {
    const results = await run({
      model: 'anthropic/claude-sonnet-5-5',
      env: {
        ANTHROPIC_API_KEY: 'sk-key-of-the-test',
        NULLRIVET_ANTHROPIC_BASE_URL:
          'https://name:pass-word@proxy.example/token-in-path/v1?q=query-secret',
      },
    });
    const told = JSON.stringify(results);
    for (const secret of ['sk-key-of-the-test', 'pass-word', 'token-in-path', 'query-secret']) {
      expect(told).not.toContain(secret);
    }
    expect(find(results, 'models.selected').message).toContain('https://proxy.example');
  });

  test('need the selected model to resolve, offline', async () => {
    const missingKey = await run({ model: 'anthropic/claude-sonnet-5-5' });
    expect(find(missingKey, 'models.selected')).toMatchObject({ status: 'failed', required: true });
    expect(find(missingKey, 'models.selected').message).toContain('ANTHROPIC_API_KEY is not set');

    const invalid = await run({ model: 'claude' });
    expect(find(invalid, 'models.selected')).toMatchObject({
      status: 'failed',
      message: expect.stringContaining('the model id is not of the form <family>/<model>'),
    });

    const outside = await run({ model: 'ollama/some-local-model' });
    expect(find(outside, 'models.selected')).toMatchObject({ status: 'ok' });
    expect(find(outside, 'models.selected').message).toContain('not in the catalog');
  });

  test('do not repeat a model id they refuse, which can be an endpoint set by mistake', async () => {
    for (const model of ['https://user:id-secret@example.invalid/x', 'id-secret', 'id-secret/']) {
      const results = await run({ model });
      expect(find(results, 'models.selected')).toMatchObject({ status: 'failed', required: true });
      expect(JSON.stringify(results)).not.toContain('id-secret');
    }
    const family = await run({ model: 'https://user:id-secret@example.invalid/x' });
    expect(find(family, 'models.selected').message).toBe(
      'the family of the model id, before its first slash, is none of anthropic, google, ollama, openai, openrouter, xai',
    );
  });

  test('warn of a key sent over plain HTTP to another machine', async () => {
    const results = await run({
      model: 'openai/gpt-5.5',
      env: { OPENAI_API_KEY: 'sk-test', NULLRIVET_OPENAI_BASE_URL: 'http://10.0.0.5:8000/v1' },
    });
    expect(find(results, 'models.selected').status).toBe('warning');
    expect(find(results, 'models.selected').message).toContain('sent unencrypted');
  });

  test('need a model for an unattended task, which keeps no session to take it from', async () => {
    expect(find(await run(), 'models.selected')).toMatchObject({
      status: 'unavailable',
      required: false,
    });
    const unattended = await run({ unattended: 'monitor', sandbox: 'inspect' });
    expect(find(unattended, 'models.selected')).toMatchObject({ status: 'failed', required: true });
  });

  test('warn of an endpoint variable that is not a URL', async () => {
    const results = await run({ env: { NULLRIVET_XAI_BASE_URL: 'not a url' } });
    expect(find(results, 'models.xai')).toMatchObject({
      status: 'warning',
      message: 'NULLRIVET_XAI_BASE_URL must be an http or https URL',
    });
  });
});

describe('the sandbox', () => {
  test('is tried with the project a run would expose, or with its own where there is none', async () => {
    const asked: (string | null)[] = [];
    const trialStart = async (cwd: string | null) => {
      asked.push(cwd);
      return null;
    };
    await run({ cwd: '/work/project' }, { trialStart });
    await run(
      { cwd: '/home/user' },
      {
        trialStart,
        sandboxProject: async () => ({ error: 'the sandbox cannot expose /home/user' }),
      },
    );
    expect(asked).toEqual(['/work/project', null]);
  });

  test('that has no project to be tried with is skipped, not failed', async () => {
    const results = await run(
      {},
      {
        sandboxProject: async () => ({ error: 'the sandbox cannot expose /home/user' }),
        trialStart: async () => ({
          untried: 'no project to start it with: the sandbox cannot expose /dev/shm/x',
        }),
      },
    );
    expect(find(results, 'sandbox.inspect')).toMatchObject({
      status: 'skipped',
      verification: 'functional',
      required: false,
      message: 'no project to start it with: the sandbox cannot expose /dev/shm/x',
    });
    expect(find(results, 'sandbox.workspace').status).toBe('skipped');
    expect(configurationFails(results)).toBe(false);
  });

  test('that does not start is told with what refused it, and the profiles after it skipped', async () => {
    const said = 'bwrap: setting up uid map: Permission denied';
    const results = await run(
      { sandbox: 'inspect' },
      { trialStart: async () => ({ error: said }) },
    );
    expect(find(results, 'sandbox.inspect')).toMatchObject({
      status: 'failed',
      verification: 'functional',
      message: `an inspect sandbox did not start: ${said}`,
    });
    expect(find(results, 'sandbox.inspect').hint).toContain('user.max_user_namespaces');
    expect(find(results, 'sandbox.workspace').status).toBe('skipped');
    expect(find(results, 'sandbox.security').status).toBe('skipped');
  });

  test('gives no hint of namespaces for another cause', async () => {
    const results = await run(
      {},
      { trialStart: async () => ({ error: 'the worker was not ready within 10s' }) },
    );
    expect(find(results, 'sandbox.inspect').status).toBe('unavailable');
    expect(find(results, 'sandbox.inspect').hint).toBeUndefined();
  });

  test('starts no sandbox for the trial without Bubblewrap', async () => {
    let tried = false;
    await run(
      {},
      {
        sandboxHost: () => 'sandbox profiles need Bubblewrap (bwrap)',
        trialStart: async () => {
          tried = true;
          return null;
        },
      },
    );
    expect(tried).toBe(false);
  });

  test('tells the overlays and the security network apart from the inspect profile', async () => {
    const old = await run(
      { sandbox: 'workspace' },
      { sandboxHost: () => ({ bwrap: '/usr/bin/bwrap', arch: 'x64', version: [0, 9, 0] }) },
    );
    expect(find(old, 'sandbox.inspect').status).toBe('ok');
    expect(find(old, 'sandbox.workspace')).toMatchObject({ status: 'failed', required: true });
    expect(find(old, 'sandbox.workspace').message).toContain('Bubblewrap 0.10.0 or later');
    expect(find(old, 'sandbox.security').status).toBe('unavailable');

    const noPasta = await run(
      { sandbox: 'security' },
      {
        networkTools: () =>
          'the network scope needs passt (pasta), installed in a system directory',
      },
    );
    expect(find(noPasta, 'sandbox.security')).toMatchObject({ status: 'failed', required: true });
    expect(find(noPasta, 'sandbox.security').message).toContain('needs passt (pasta)');
  });

  test('of the workspace and security profiles needs a runtime directory, and a project it can mount', async () => {
    const runtime = await run(
      { sandbox: 'workspace' },
      { runtimeDirectory: () => ({ error: 'XDG_RUNTIME_DIR /x must be on a tmpfs' }) },
    );
    expect(find(runtime, 'sandbox.workspace')).toMatchObject({
      status: 'failed',
      message: 'XDG_RUNTIME_DIR /x must be on a tmpfs',
    });
    expect(find(runtime, 'sandbox.security')).toMatchObject({
      status: 'unavailable',
      message: 'XDG_RUNTIME_DIR /x must be on a tmpfs',
    });
    const network = await run({}, { projectFilesystem: () => 'the project is on NFS' });
    expect(find(network, 'sandbox.workspace').message).toBe('the project is on NFS');
  });

  test('of the security profile needs a cgroup, where the others warn without one', async () => {
    const rlimit: LimitedStart = {
      how: 'rlimit',
      prefix: () => [],
      env: {},
      warnings: ["the sandbox's memory and CPU are not limited, only its processes: no manager"],
    };
    const results = await run({ sandbox: 'security' }, { limits: async () => rlimit });
    expect(find(results, 'sandbox.limits')).toMatchObject({ status: 'warning', required: false });
    expect(find(results, 'sandbox.security')).toMatchObject({ status: 'failed' });
    expect(find(results, 'sandbox.security').message).toContain('needs the limits of a cgroup');
  });

  test('refuses a project the sandbox cannot expose only where a profile is named', async () => {
    const host = {
      sandboxProject: async () => ({ error: 'the sandbox cannot expose /home/user' }),
    };
    expect(find(await run({}, host), 'sandbox.project').status).toBe('unavailable');
    expect(find(await run({ sandbox: 'inspect' }, host), 'sandbox.project').status).toBe('failed');
  });

  test('needs Linux', async () => {
    const results = await run(
      { sandbox: 'inspect' },
      {
        platform: 'darwin',
        sandboxHost: () => 'sandbox profiles need Linux, where they use Bubblewrap',
      },
    );
    expect(find(results, 'sandbox.bubblewrap').status).toBe('failed');
    expect(results.some((result) => result.id === 'runtime.not-dumpable')).toBe(false);
    for (const id of ['sandbox.limits', 'sandbox.project', 'sandbox.core-scheduling']) {
      expect(find(results, id).status).toBe('skipped');
    }
    expect(find(results, 'vm.host').status).toBe('unavailable');
  });
});

describe('the virtual machine', () => {
  test('is checked with the kernel and the fixes the operator gives', async () => {
    const asked: { kernel?: string; qemuFixed: readonly string[] }[] = [];
    await run(
      {
        sandbox: 'security',
        vm: true,
        vmKernel: '/boot/vmlinuz',
        vmQemuFixed: ['CVE-2026-0001'],
      },
      {
        guestHost: (options) => {
          asked.push(options);
          return guest;
        },
      },
    );
    expect(asked).toEqual([{ kernel: '/boot/vmlinuz', qemuFixed: ['CVE-2026-0001'] }]);
  });

  test('fails where --vm needs it, and is unavailable otherwise', async () => {
    const host = { guestHost: () => ({ error: 'this host has no /dev/kvm' }) };
    expect(find(await run({}, host), 'vm.host')).toMatchObject({
      status: 'unavailable',
      message: 'this host has no /dev/kvm',
    });
    const vm = await run({ sandbox: 'security', vm: true }, host);
    expect(find(vm, 'vm.host')).toMatchObject({ status: 'failed', required: true });
  });

  test("needs room for the guest in the sandbox's memory, after pasta's and the proxy's", async () => {
    const asked: number[] = [];
    const fits = (limit: number) => (bytes: number) => {
      asked.push(bytes);
      return bytes >= limit
        ? { memoryMiB: 1024, cpus: 2 }
        : { error: `the sandbox's memory, ${bytes / MIB} MiB, holds less than the guest needs` };
    };
    const ample = await run({ sandbox: 'security', vm: true }, { guestResources: fits(0) });
    // As the security start takes them: pasta's 256 MiB, and the proxy's 256 MiB more.
    expect(asked).toEqual([8 * GIB - 256 * MIB, 8 * GIB - 512 * MIB]);
    expect(find(ample, 'vm.host').status).toBe('ok');

    const withoutProxy = await run(
      { sandbox: 'security', vm: true },
      { guestResources: fits(8 * GIB - 256 * MIB) },
    );
    expect(find(withoutProxy, 'vm.host')).toMatchObject({ status: 'warning', required: true });
    expect(find(withoutProxy, 'vm.host').message).toContain(
      'with an engagement that names hosts reached through the proxy',
    );
    expect(configurationFails(withoutProxy)).toBe(false);

    const none = await run({ sandbox: 'security', vm: true }, { guestResources: fits(8 * GIB) });
    expect(find(none, 'vm.host')).toMatchObject({
      status: 'failed',
      message: `the sandbox's memory, ${8 * 1024 - 256} MiB, holds less than the guest needs`,
    });
  });

  test('warns of what a start warns of: the fixes the operator vouches for, and the processor', async () => {
    const vouched = await run(
      { sandbox: 'security', vm: true, vmQemuFixed: ['CVE-2026-0001'] },
      { guestHost: () => ({ ...guest, fixedByOperator: ['CVE-2026-0001'] }) },
    );
    expect(find(vouched, 'vm.host').status).toBe('warning');
    expect(find(vouched, 'vm.host').message).toContain(
      'the operator says QEMU 10.1.0 holds the fix of CVE-2026-0001',
    );

    const smt = {
      smt: 'on',
      vulnerabilities: { mds: 'Mitigation: Clear CPU buffers; SMT vulnerable' },
    };
    const open = await run({}, { guestHost: () => ({ ...guest, processor: smt }) });
    expect(find(open, 'vm.host').status).toBe('warning');
    expect(find(open, 'vm.host').message).toContain('its kernel reports mds open between them');
    const unscheduled = await run(
      {},
      {
        guestHost: () => ({ ...guest, processor: smt }),
        coreScheduling: () => 'the kernel was built without core scheduling',
      },
    );
    expect(find(unscheduled, 'vm.host').message).toContain(
      'but the kernel was built without core scheduling',
    );

    const firmware = await run(
      {},
      {
        guestHost: () => ({
          ...guest,
          firmware: { directories: [], files: [{ name: 'bios-256k.bin', missing: 'not found' }] },
        }),
      },
    );
    expect(find(firmware, 'vm.host').message).toContain("QEMU's firmware bios-256k.bin");
  });
});

describe('the update', () => {
  test('asks for the latest release only with --check-update', async () => {
    let asked = 0;
    const latestRelease = async () => {
      asked += 1;
      return {
        installed: '1.9.0',
        latest: '1.9.0',
        available: false,
        message: 'nullrivet 1.9.0 is the latest release',
      };
    };
    const offline = await run({}, { latestRelease });
    expect(offline.some((result) => result.id === 'update.latest')).toBe(false);
    expect(asked).toBe(0);

    const results = await run({ checkUpdate: true }, { latestRelease });
    expect(asked).toBe(1);
    expect(results.at(-1)).toEqual({
      id: 'update.latest',
      status: 'ok',
      verification: 'functional',
      required: false,
      message: 'nullrivet 1.9.0 is the latest release',
      release: { installed: '1.9.0', latest: '1.9.0', available: false },
    });
  });

  test('tells of a later release, or of no answer, without failing', async () => {
    const later = async () => ({
      installed: '1.9.0',
      latest: '1.10.0',
      available: true,
      message: 'nullrivet 1.9.0 is installed; 1.10.0 is the latest release',
    });
    const available = await run({ checkUpdate: true }, { latestRelease: later });
    expect(find(available, 'update.latest')).toMatchObject({
      status: 'warning',
      hint: 'nullrivet --update installs it',
      release: { installed: '1.9.0', latest: '1.10.0', available: true },
    });
    expect(configurationFails(available)).toBe(false);

    // Where --update cannot replace the executable, update.executable says why; the hint would fail.
    const unreplaceable = await run(
      { checkUpdate: true },
      {
        latestRelease: later,
        updateTarget: () => ({ problem: 'the directory of the executable is writable by others' }),
      },
    );
    expect(find(unreplaceable, 'update.latest').status).toBe('warning');
    expect(find(unreplaceable, 'update.latest').hint).toBeUndefined();

    const unreachable = await run(
      { checkUpdate: true },
      {
        latestRelease: async () => ({
          error: 'the search for the latest release did not finish within 60 s',
        }),
      },
    );
    expect(find(unreachable, 'update.latest')).toMatchObject({
      status: 'warning',
      required: false,
      message:
        'the latest release cannot be read: the search for the latest release did not finish within 60 s',
    });
    // No answer carries no versions: what tells it from a later release.
    expect(find(unreachable, 'update.latest').release).toBeUndefined();
    expect(configurationFails(unreachable)).toBe(false);
  });

  test('skips the latest release of an executable that is not a release', async () => {
    const results = await run(
      { checkUpdate: true },
      { latestRelease: async () => ({ untried: 'nullrivet runs from source' }) },
    );
    expect(find(results, 'update.latest')).toMatchObject({
      status: 'skipped',
      required: false,
      message: 'nullrivet runs from source',
    });
    expect(configurationFails(results)).toBe(false);
  });

  test('is unavailable from source, and its gh then unchecked', async () => {
    let asked = false;
    const results = await run(
      {},
      {
        updateTarget: () => ({ problem: 'nullrivet runs from source' }),
        gh: async () => {
          asked = true;
          return { gh: '/usr/bin/gh', version: '2.62' };
        },
      },
    );
    expect(find(results, 'update.executable').status).toBe('unavailable');
    expect(find(results, 'update.gh').status).toBe('skipped');
    expect(asked).toBe(false);
  });

  test('says what --update does without a usable gh', async () => {
    const results = await run(
      {},
      { gh: async () => ({ reason: 'the GitHub CLI (gh) is not installed' }) },
    );
    expect(find(results, 'update.gh')).toMatchObject({ status: 'unavailable' });
    expect(find(results, 'update.gh').hint).toContain('--allow-unverified');
  });

  test('is never required', async () => {
    const results = await run({ sandbox: 'inspect' }, { gh: async () => ({ reason: 'none' }) });
    expect(find(results, 'update.gh').required).toBe(false);
    expect(configurationFails(results)).toBe(false);
  });
});

describe('an interrupt', () => {
  test('during the start of the sandbox ends the checks there', async () => {
    const controller = new AbortController();
    const results = await runChecks(
      intent(),
      probes({
        trialStart: async () => {
          controller.abort();
          return { error: 'interrupted' };
        },
      }),
      () => undefined,
      controller.signal,
    );
    expect(results.at(-1)?.id).toBe('sandbox.project');
  });

  test('while the latest release is asked ends the checks there', async () => {
    const controller = new AbortController();
    const results = await runChecks(
      intent({ checkUpdate: true }),
      probes({
        latestRelease: async () => {
          controller.abort();
          return { error: 'interrupted' };
        },
      }),
      () => undefined,
      controller.signal,
    );
    expect(results.at(-1)?.id).toBe('update.gh');
  });
});
