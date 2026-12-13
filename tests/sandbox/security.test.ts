import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statfsSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { connect, createServer, type Server } from 'node:net';
import { machine, networkInterfaces, release, tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeToolCall, type ToolExecutionContext } from '../../src/agent/tool-broker.ts';
import {
  HOME_BYTES,
  type LaunchOptions,
  projectWritesBytes,
  sandboxHost,
  sandboxProject,
} from '../../src/sandbox/bwrap.ts';
import { coreCookie, coreSchedulingProblem } from '../../src/sandbox/core-scheduling.ts';
import { sha256 } from '../../src/sandbox/evidence.ts';
import { verifyEvidence } from '../../src/sandbox/evidence-verify.ts';
import {
  enterArgs,
  enterFds,
  inNewNamespaces,
  type NetworkTools,
  networkTools,
  pinNamespaces,
  releaseNamespaces,
  runInNamespaces,
} from '../../src/sandbox/network/namespace.ts';
import { namespaceFile } from '../../src/sandbox/network/pasta.ts';
import { PROXY_LIMITS, ScopeProxy } from '../../src/sandbox/network/proxy.ts';
import type { ProxyFactory } from '../../src/sandbox/network/proxy-process.ts';
import { parseNetwork } from '../../src/sandbox/network/ruleset.ts';
import { unitCgroup } from '../../src/sandbox/network/scoped.ts';
import {
  type EvidenceFact,
  type SecurityOptions,
  SecuritySession,
  verifyLauncher,
} from '../../src/sandbox/security.ts';
import { ADVISORIES } from '../../src/sandbox/vm/advisories.ts';
import { hostProcessor, processorWarnings } from '../../src/sandbox/vm/launch.ts';
import { type GuestNetwork, guestNetwork, MACHINE } from '../../src/sandbox/vm/qemu.ts';
import { BUILTIN_TOOLS } from '../../src/tools/index.ts';
import { createJobTools } from '../../src/tools/jobs.ts';
import type { Tool } from '../../src/tools/types.ts';
import { captureClientHello, serverHelloRecord } from '../helpers/client-hello.ts';
import {
  cgroupTestsRun,
  GUEST_KERNEL,
  networkTestsRun,
  overlayTestsRun,
  QEMU_FIXED_FOR_TESTS,
  sandboxTestsRun,
  VM_FOR_TESTS,
  vmTestsRun,
} from '../helpers/sandbox.ts';

const linux = process.platform === 'linux';
const runs = overlayTestsRun && networkTestsRun && cgroupTestsRun;

describe.if(linux && sandboxTestsRun)('the launcher of a security sandbox', () => {
  test('must be the parent of the process it reports, in its network namespace', async () => {
    const tools = networkTools();
    if (typeof tools === 'string') throw new Error(tools);
    const holders = [0, 1].map(() =>
      spawn(tools.unshare, ['--user', '--map-root-user', '--net', '--', 'sleep', '30'], {
        stdio: 'ignore',
      }),
    );
    try {
      await Bun.sleep(200);
      const [a, b] = holders.map((holder) => holder.pid as number) as [number, number];
      expect(() => verifyLauncher(a, `{"child-pid": ${b}}`)).toThrow(
        `the sandbox's namespaces are not those its launcher made: process ${b} is not a child of ${a}`,
      );
      expect(() => verifyLauncher(a, 'not json')).toThrow('the launcher reported no process');
      expect(() => verifyLauncher(a, '{"child-pid": -1}')).toThrow(
        'the launcher reported no process',
      );
    } finally {
      for (const holder of holders) holder.kill('SIGKILL');
    }
  });
});

const hostAddress = Object.values(networkInterfaces())
  .flat()
  .find((entry) => entry !== undefined && entry.family === 'IPv4' && !entry.internal)?.address;
// The sandbox's address and gateway, so that the host's own address is another machine's to it.
const ADDRESS = { address: '10.0.2.15', prefix: 24, gateway: '10.0.2.2' };

const ALL_TOOLS: Tool[] = [...BUILTIN_TOOLS, ...createJobTools(null, 'one-shot')];
const TOOLS = ALL_TOOLS.map((tool) => tool.name);

const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'nullrivet-security-')));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const project = join(scratch, 'project');
mkdirSync(project);
writeFileSync(join(project, 'notes.txt'), 'project notes\n');

const sessions: SecuritySession[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const session of sessions.splice(0)) await session.close().catch(() => undefined);
  for (const server of servers.splice(0)) server.close();
}, 30_000);

const listening = async (): Promise<number> => {
  const server = createServer((socket) => {
    socket.on('data', () => socket.end('ok'));
    socket.on('error', () => undefined);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '0.0.0.0', resolve));
  return (server.address() as { port: number }).port;
};

let files = 0;
const engagementFile = (value: unknown): string => {
  files += 1;
  const path = join(scratch, `engagement-${files}.json`);
  writeFileSync(path, JSON.stringify(value));
  return path;
};

const launchOptions = async (): Promise<SecurityOptions['launch'] & LaunchOptions> => {
  const host = sandboxHost();
  if (typeof host === 'string') throw new Error(host);
  const resolved = await sandboxProject(project, { HOME: join(scratch, 'home') });
  if ('error' in resolved) throw new Error(resolved.error);
  return {
    host,
    root: resolved.root,
    cwd: resolved.cwd,
    home: resolved.home,
    hostEnv: { PATH: process.env.PATH, LANG: 'C.UTF-8' },
    tools: TOOLS,
    readOnlyDirs: [],
    jobs: 'one-shot',
  };
};

interface Started {
  session: SecuritySession;
  notices: string[];
  // The causes the notices gave, in order.
  codes: string[];
  run: (name: string, input: Record<string, unknown>) => Promise<string>;
}

const start = async (
  engagement: unknown,
  overrides: Partial<SecurityOptions> = {},
): Promise<Started> => {
  const launch = await launchOptions();
  const notices: string[] = [];
  const codes: string[] = [];
  const started = await SecuritySession.start({
    host: launch.host,
    launch,
    env: process.env,
    engagementPath: engagementFile(engagement),
    notice: (level, text, code) => {
      notices.push(`${level}: ${text}`);
      if (code !== undefined) codes.push(code);
    },
    address: ADDRESS,
    ...overrides,
  });
  if ('error' in started) throw new Error(started.error);
  sessions.push(started);
  const tools = new Map(ALL_TOOLS.map((tool) => [tool.name, tool]));
  const context = (): ToolExecutionContext => ({
    tools,
    mode: 'auto',
    cwd: project,
    signal: new AbortController().signal,
    backend: started.backend,
    engagement: started,
  });
  const run = async (name: string, input: Record<string, unknown>) =>
    (await executeToolCall({ id: name, name, input }, context())).content;
  return { session: started, notices, codes, run };
};

const ruleset = async (session: SecuritySession): Promise<string> => {
  const tools = networkTools() as NetworkTools;
  const namespaces = pinNamespaces(session.pid);
  try {
    return await runInNamespaces(tools, namespaces, [tools.nft, 'list', 'ruleset']);
  } finally {
    releaseNamespaces(namespaces);
  }
};

// A window that ends on a whole second, `seconds` from now.
const endingIn = (seconds: number) => ({
  from: new Date(Date.now() - 60_000).toISOString(),
  until: new Date((Math.ceil(Date.now() / 1000) + seconds) * 1000).toISOString(),
});

// Credentials in the project, for one test: every test shares the project, so they are removed
// after it. `.env.lab` is the one an engagement reveals.
const CREDENTIALS: Record<string, string> = {
  '.env': 'TOKEN=secret\n',
  '.env.example': 'TOKEN=\n',
  '.env.lab': 'LAB=1\n',
  'keys/id_ed25519':
    '-----BEGIN OPENSSH PRIVATE KEY-----\nsecret\n-----END OPENSSH PRIVATE KEY-----\n',
};
const withCredentials = async (check: () => Promise<void>): Promise<void> => {
  mkdirSync(join(project, 'keys'));
  try {
    for (const [path, content] of Object.entries(CREDENTIALS)) {
      writeFileSync(join(project, path), content);
    }
    await check();
  } finally {
    for (const path of Object.keys(CREDENTIALS)) rmSync(join(project, path), { force: true });
    rmSync(join(project, 'keys'), { recursive: true, force: true });
  }
};
const HIDDEN_LINE =
  'Hidden from the tools, since they hold credentials of the project, each an empty read-only file in the sandbox: ".env", "keys/id_ed25519".';

const sandboxDirectories = (): string[] =>
  readdirSync(process.env.XDG_RUNTIME_DIR as string).filter((name) =>
    name.startsWith('nullrivet-'),
  );

const activeUnits = (prefix: string): string[] =>
  Bun.spawnSync(['systemctl', '--user', 'list-units', '--plain', '--no-legend', `${prefix}*`])
    .stdout.toString()
    .split('\n')
    .filter((line) => line.trim() !== '');

// The manager's scopes of this process still active, once they have had a while to end: a scope is
// active until the last thread in it has exited, and a thread of QEMU's can still be exiting once
// its process has left, with no command line to be found by.
const unitsLeft = async (): Promise<string[]> => {
  const left = () => activeUnits('nullrivet-').filter((unit) => unit.includes(`-${process.pid}-`));
  const deadline = Date.now() + 5_000;
  while (left().length > 0 && Date.now() < deadline) await Bun.sleep(50);
  return left();
};

describe.if(linux && runs)('a sandbox of the security profile', () => {
  const host = (): string => {
    if (hostAddress === undefined) throw new Error('the host has no IPv4 address to test with');
    return hostAddress;
  };

  test.if(coreSchedulingProblem() === null)(
    "keeps its processes off the cores where the host's run, each session apart from the others",
    async () => {
      const first = await start({ scope: { allow: [] } });
      const second = await start({ scope: { allow: [] } });
      const table = processTable();
      const cookie = (session: SecuritySession, part: Part) =>
        coreCookie(partOf(part, session.pid, table) as number);
      const ours = cookie(first.session, 'worker');
      expect(ours).not.toBe(0n);
      expect(cookie(first.session, 'init')).toBe(ours);
      expect(cookie(second.session, 'worker')).not.toBe(ours);
      expect(cookie(second.session, 'worker')).not.toBe(0n);
      // The host's processes hold none: this one, the launcher that waits outside, and pasta.
      expect(coreCookie(0)).toBe(0n);
      expect(cookie(first.session, 'bwrap')).toBe(0n);
      expect(cookie(first.session, 'pasta')).toBe(0n);
      // A command started after the gate inherits it, and cannot take another that the host's
      // processes hold: those of the sandbox are all it sees.
      const read = [
        'import ctypes',
        'libc = ctypes.CDLL(None, use_errno=True)',
        'cookie = ctypes.c_ulonglong(0)',
        'ok = libc.prctl(62, 0, 0, 0, ctypes.byref(cookie)) == 0',
        'print(cookie.value if ok else "refused")',
      ].join('\n');
      const seen = await first.run('bash', { command: `python3 -I -c '${read}'` });
      expect(seen.split('\n')[0]).toBe(String(ours));
      await Promise.all([first.session.close(), second.session.close()]);
    },
    60_000,
  );

  test('reaches its scope by address and by name, and nothing else', async () => {
    const [ok, other] = [await listening(), await listening()];
    const { session, run } = await start(
      {
        scope: {
          allow: [
            { cidr: `${host()}/32`, ports: [ok] },
            { host: 'svc.test', ports: [ok] },
          ],
        },
      },
      { resolve: async () => [host()] },
    );
    const output = await run('bash', {
      command: [
        'readlink /etc/hosts',
        'grep svc.test /etc/hosts',
        `(exec 3<>/dev/tcp/svc.test/${ok}; echo hi >&3; head -c 2 <&3; echo)`,
        `(exec 3<>/dev/tcp/${host()}/${other}) 2>&1 | grep -o 'Connection refused'`,
      ].join('; '),
    });
    expect(output).toContain('/etc/nullrivet/hosts');
    expect(output).toContain(`${host()} svc.test`);
    expect(output).toContain('ok');
    expect(output).toContain('Connection refused');
    expect(await ruleset(session)).toContain(`${host()} . ${ok}`);
    expect(activeUnits(`nullrivet-pasta-${process.pid}-`)).toHaveLength(1);
    // The test authorizes this host's own address, as a laboratory on this machine does: told.
    expect(session.warnings).toContain(
      `the scope authorizes addresses of this host, ${host()}: the sandbox reaches the services of this host listening there`,
    );
    // Its directory holds the hosts file, the lock, and where the project's writes go, which the
    // host sees empty: they are in the launcher's mount namespace alone.
    const own = sandboxDirectories().filter((name) => name.startsWith(`nullrivet-${process.pid}-`));
    expect(own).toHaveLength(1);
    const directory = join(process.env.XDG_RUNTIME_DIR as string, own[0] as string);
    expect(readdirSync(directory).sort()).toEqual(['etc', 'lock', 'writes']);
    await run('bash', { command: 'echo written > written.txt' });
    expect(readdirSync(join(directory, 'writes'))).toEqual([]);
  }, 60_000);

  test("hides the project's credentials from the tools, but those the engagement reveals", async () => {
    await withCredentials(async () => {
      const { session, run } = await start({
        scope: { allow: [] },
        project: { reveal: ['.env.lab'] },
      });
      const seen = await run('bash', {
        command: [
          'echo "env $(wc -c < .env) key $(wc -c < keys/id_ed25519)"',
          'cat .env.example .env.lab',
          'echo x > .env',
          'rm .env',
          'mv keys/id_ed25519 keys/moved',
          'true',
        ].join('; '),
      });
      expect(seen).toContain('env 0 key 0');
      expect(seen).toContain('TOKEN=\nLAB=1');
      expect(seen).toContain('.env: Read-only file system');
      expect(seen).toContain("cannot remove '.env': Device or resource busy");
      expect(seen).toContain(
        "cannot move 'keys/id_ed25519' to 'keys/moved': Device or resource busy",
      );
      expect(seen).not.toContain('secret');
      expect(await run('read_file', { path: join(project, '.env') })).not.toContain('secret');
      expect(session.scope()).toContain(HIDDEN_LINE);
    });
  }, 60_000);

  test('hides what the user cannot read too, which the sandbox could make readable', async () => {
    // Each is the user's: inside the sandbox, chmod would give the tools what the host refuses.
    const sealed = join(project, 'sealed');
    const blind = join(project, 'blind');
    const key = join(project, 'deploy.pem');
    try {
      for (const directory of [sealed, blind]) {
        mkdirSync(directory);
        writeFileSync(join(directory, '.env'), 'TOKEN=secret\n');
        writeFileSync(join(directory, 'notes.txt'), 'secret notes\n');
      }
      writeFileSync(key, CREDENTIALS['keys/id_ed25519'] as string, { mode: 0o000 });
      chmodSync(sealed, 0o300);
      chmodSync(blind, 0o600);
      const { session, run } = await start({ scope: { allow: [] } });
      const seen = await run('bash', {
        command: [
          'chmod 600 deploy.pem',
          'chmod 700 sealed blind',
          'cat deploy.pem sealed/.env blind/.env sealed/notes.txt blind/notes.txt',
          'echo "entries $(ls -A sealed blind | grep -cv -e ":$" -e "^$")"',
          'true',
        ].join('; '),
      });
      expect(seen).not.toContain('secret');
      expect(seen).toContain("chmod: changing permissions of 'deploy.pem': Read-only file system");
      expect(seen).toContain("chmod: changing permissions of 'sealed': Read-only file system");
      expect(seen).toContain("chmod: changing permissions of 'blind': Read-only file system");
      expect(seen).toContain('entries 0\n');
      expect(session.scope()).toContain(
        'Hidden from the tools, since they hold credentials of the project, each an empty read-only file in the sandbox: "deploy.pem".',
      );
      expect(session.scope()).toContain(
        'Hidden from the tools, since the user lacks the permission to list or search them, each an empty read-only directory in the sandbox: "blind", "sealed".',
      );
    } finally {
      for (const directory of [sealed, blind]) {
        if (existsSync(directory)) chmodSync(directory, 0o700);
        rmSync(directory, { recursive: true, force: true });
      }
      rmSync(key, { force: true });
    }
  }, 60_000);

  test('cannot widen, turn off or go around its network from inside', async () => {
    const ok = await listening();
    const { session, run } = await start({
      scope: { allow: [{ cidr: `${host()}/32`, ports: [ok] }] },
    });
    const tries = [
      ['nft', 'nft flush ruleset'],
      ['sysctl', 'echo "0 0" > /proc/sys/net/ipv4/ping_group_range'],
      ['route', 'echo 1 > /proc/sys/net/ipv4/ip_forward'],
      ['user namespace', 'unshare --user --map-root-user true'],
      ['hosts', 'echo "198.51.100.1 svc.test" >> /etc/hosts'],
      ['hosts directory', 'touch /etc/nullrivet/added'],
      ['name', 'getent hosts example.com'],
      [
        'raw socket',
        `python3 -c "import socket; socket.socket(socket.AF_INET, socket.SOCK_RAW, 1)"`,
      ],
      [
        'packet socket',
        `python3 -c "import socket; socket.socket(socket.AF_PACKET, socket.SOCK_RAW)"`,
      ],
      [
        'unix socket',
        `python3 -c "import socket; socket.socket(socket.AF_UNIX).connect('\\0/tmp/.X11-unix/X0')"`,
      ],
    ];
    const output = await run('bash', {
      command: tries
        .map(([name, command]) => `(${command}) >/dev/null 2>&1; echo "${name}: $?"`)
        .join('\n'),
    });
    // Each ran and failed: a program missing from the sandbox would prove nothing.
    for (const [name] of tries) {
      const code = new RegExp(`^${name}: (\\d+)$`, 'm').exec(output)?.[1];
      expect(
        `${name}: ${code === '0' ? 'succeeded' : code === undefined ? 'not run' : code === '127' ? 'not found' : 'refused'}`,
      ).toBe(`${name}: refused`);
    }
    // And the ruleset is the one installed.
    expect(await ruleset(session)).toContain(`${host()} . ${ok}`);
  }, 60_000);

  test('takes new addresses of its names on a refresh, in its hosts file and its scope', async () => {
    const ok = await listening();
    let answer = ['198.51.100.20'];
    const { session, run } = await start(
      { scope: { allow: [{ host: 'svc.test', ports: [ok] }] } },
      { resolve: async () => answer },
    );
    answer = ['192.0.2.10'];
    expect(await session.refresh()).toEqual({
      changes: [{ host: 'svc.test', added: ['192.0.2.10'], removed: ['198.51.100.20'] }],
    });
    expect(await run('bash', { command: 'grep svc.test /etc/hosts' })).toContain(
      '192.0.2.10 svc.test',
    );
    const rules = await ruleset(session);
    expect(rules).toContain(`192.0.2.10 . ${ok}`);
    expect(rules).not.toContain(`198.51.100.20 . ${ok}`);
    // The address the name no longer resolves to is refused at once.
    expect(
      await run('bash', {
        command: `(exec 3<>/dev/tcp/198.51.100.20/${ok}) 2>&1 | grep -o 'Connection refused'`,
      }),
    ).toContain('Connection refused');
  }, 60_000);

  test('ends its window: commands running cancelled, jobs stopped, network closed, reading on', async () => {
    const ok = await listening();
    const window = endingIn(3);
    const { session, notices, codes, run } = await start({
      scope: { allow: [{ cidr: `${host()}/32`, ports: [ok] }] },
      window,
    });
    expect(await run('bash_background', { command: 'sleep 60' })).toContain(
      'Started background job',
    );
    const running = await run('bash', { command: 'sleep 30; echo finished' });
    expect(running).not.toContain('finished');
    expect(Date.now()).toBeLessThan(new Date(window.until).getTime() + 3_000);
    expect(await run('bash', { command: 'echo again' })).toStartWith(
      `error [engagement.window]: bash was not executed: the engagement window ended at ${window.until}`,
    );
    // git runs fixed subcommands with the repository's programs disabled: it reads.
    expect(await run('git', { subcommand: 'status' })).not.toContain('engagement.window');
    expect(await run('read_file', { path: join(project, 'notes.txt') })).toContain('project notes');
    // The end is told once the jobs are stopped, which a slow host can take a while for.
    const deadline = Date.now() + 15_000;
    while (!notices.some((notice) => notice.includes('ended')) && Date.now() < deadline) {
      await Bun.sleep(50);
    }
    expect(await run('bash_jobs', {})).not.toContain('running');
    expect(notices.join('\n')).toContain(`info: The engagement window ended at ${window.until}`);
    expect(codes).toEqual(['window.ended']);
    // What the operator and the model read of the scope says none of it is in force.
    expect(session.scope().at(-1)).toBe(
      `None of it is in force: the engagement window ended at ${window.until}.`,
    );
    expect(await ruleset(session)).toContain('table inet nullrivet_closed');
    expect(
      Bun.spawnSync(['pgrep', '-u', String(process.getuid?.()), '-x', 'pasta'])
        .stdout.toString()
        .trim(),
    ).toBe('');
  }, 60_000);

  // The session's own clock moved by the test, in a window the kernel's clock is well inside, which
  // the ruleset's times are read by: what follows the session's clock is under test.
  const clockedWindow = () => {
    const real = Math.ceil(Date.now() / 1000) * 1000;
    return {
      real,
      window: {
        from: new Date(real - 3_600_000).toISOString(),
        until: new Date(real + 3_600_000).toISOString(),
      },
    };
  };
  const endedRefusal = (until: string) =>
    `error [engagement.window]: bash was not executed: the engagement window ended at ${until}`;

  test('ends its window when the clock jumps past it, and keeps it ended when the clock goes back', async () => {
    const ok = await listening();
    const { real, window } = clockedWindow();
    let clock = real;
    const { session, notices, run } = await start(
      { scope: { allow: [{ cidr: `${host()}/32`, ports: [ok] }] }, window },
      { now: () => new Date(clock) },
    );
    const reach = `(exec 3<>/dev/tcp/${host()}/${ok}; echo hi >&3; head -c 2 <&3; echo)`;
    expect(await run('bash', { command: reach })).toContain('ok');
    // Past the end during a command: the command is stopped as at the end, within the watch's tick.
    const running = run('bash', { command: 'sleep 30; echo finished' });
    await Bun.sleep(300);
    clock = new Date(window.until).getTime() + 1_000;
    const jumped = Date.now();
    expect(await running).not.toContain('finished');
    expect(Date.now() - jumped).toBeLessThan(5_000);
    const deadline = Date.now() + 15_000;
    while (!notices.some((notice) => notice.includes('ended')) && Date.now() < deadline) {
      await Bun.sleep(50);
    }
    expect(notices.join('\n')).toContain(`info: The engagement window ended at ${window.until}`);
    // Back inside the window, where it was at the start: the end stays.
    clock = real;
    await Bun.sleep(1_500);
    expect(await run('bash', { command: 'echo again' })).toStartWith(endedRefusal(window.until));
    expect(await run('bash_background', { command: 'sleep 1' })).toContain(
      `the engagement window ended at ${window.until}`,
    );
    expect(await session.refresh()).toEqual({
      error: `the engagement window ended at ${window.until}`,
    });
    expect(session.scope().at(-1)).toBe(
      `None of it is in force: the engagement window ended at ${window.until}.`,
    );
    expect(await ruleset(session)).toContain('table inet nullrivet_closed');
    expect(await run('read_file', { path: join(project, 'notes.txt') })).toContain('project notes');
    // Once, for the jump past the end; the clock's return tells nothing more.
    expect(notices.filter((notice) => notice.includes('The engagement window ended'))).toHaveLength(
      1,
    );
  }, 60_000);

  test('opens its window when the clock reaches it, and ends it when the clock passes it', async () => {
    const ok = await listening();
    const { real, window } = clockedWindow();
    let clock = new Date(window.from).getTime() - 600_000;
    const { run } = await start(
      { scope: { allow: [{ cidr: `${host()}/32`, ports: [ok] }] }, window },
      { now: () => new Date(clock) },
    );
    const reach = `(exec 3<>/dev/tcp/${host()}/${ok}; echo hi >&3; head -c 2 <&3; echo)`;
    expect(await run('bash', { command: reach })).toStartWith(
      `error [engagement.window]: bash was not executed: the engagement window opens at ${window.from}`,
    );
    clock = real;
    expect(await run('bash', { command: reach })).toContain('ok');
    clock = new Date(window.until).getTime() + 1_000;
    expect(await run('bash', { command: reach })).toStartWith(endedRefusal(window.until));
    clock = new Date(window.from).getTime() - 600_000;
    await Bun.sleep(1_500);
    expect(await run('bash', { command: reach })).toStartWith(endedRefusal(window.until));
  }, 60_000);

  test('leaves no way out after the end: to a process left behind, a refresh racing it, a helper hanging', async () => {
    const tools = networkTools() as NetworkTools;
    // An nft that hangs on the table that closes the network.
    const hanging = join(scratch, 'hanging-nft');
    writeFileSync(
      hanging,
      `#!/bin/sh\nif [ "$1" = -f ] && grep -q nullrivet_closed "$2"; then sleep 30; fi\nexec ${tools.nft} "$@"\n`,
      { mode: 0o755 },
    );
    for (const nft of [tools.nft, hanging]) {
      const [ok, other] = [await listening(), await listening()];
      let delay = 0;
      const window = endingIn(6);
      const until = new Date(window.until).getTime();
      const { session, run } = await start(
        {
          scope: {
            allow: [
              { cidr: `${host()}/32`, ports: [ok, other] },
              { host: 'svc.test', ports: [ok] },
            ],
          },
          window,
        },
        {
          tools: { ...tools, nft },
          resolve: async () => {
            await Bun.sleep(delay);
            return [host()];
          },
        },
      );
      // Out of every job and command: neither their cancellation nor the stop of the jobs ends it.
      // Each connection is stamped with the time it was tried, before it. bash, whose /dev/tcp
      // connects: sh can be dash, which has none. The command returns once five connections
      // succeeded, with their count: what reaches its target before the end must be shown, or no
      // refusal after it would mean anything.
      const ready = await run('bash', {
        command: [
          `setsid bash -c 'while :; do t=$(date +%s.%N); (exec 3<>/dev/tcp/${host()}/${ok}) 2>/dev/null && echo $t >> /tmp/reached; sleep 0.05; done' >/dev/null 2>&1 </dev/null &`,
          'for i in $(seq 60); do [ "$(cat /tmp/reached 2>/dev/null | wc -l)" -ge 5 ] && break; sleep 0.05; done',
          'echo "reached $(cat /tmp/reached 2>/dev/null | wc -l)"',
        ].join('\n'),
      });
      expect(Number(/reached (\d+)/.exec(ready)?.[1])).toBeGreaterThanOrEqual(5);
      await Bun.sleep(until - Date.now() - 1_000);
      delay = 2_500;
      const refreshing = session.refresh();
      await Bun.sleep(until - Date.now() + 2_500);
      expect(await refreshing).toEqual({
        error: `the engagement window ended at ${window.until}`,
      });
      const reached = (
        (await run('read_file', { path: '/tmp/reached' })).match(/\b\d{10}\.\d+\b/g) ?? []
      ).map(Number);
      expect(reached.length).toBeGreaterThan(5);
      expect(reached.filter((at) => at >= until / 1000)).toEqual([]);
      await session.close();
    }
  }, 120_000);

  test('refuses commands before its window opens', async () => {
    const ok = await listening();
    const from = new Date(Date.now() + 3_600_000).toISOString();
    const { session, run } = await start({
      scope: { allow: [{ cidr: `${host()}/32`, ports: [ok] }] },
      window: { from, until: new Date(Date.now() + 7_200_000).toISOString() },
    });
    expect(await run('bash', { command: 'echo early' })).toStartWith(
      `error [engagement.window]: bash was not executed: the engagement window opens at ${from}`,
    );
    expect(await run('read_file', { path: join(project, 'notes.txt') })).toContain('project notes');
    expect(await ruleset(session)).toContain('meta time <');
  }, 60_000);

  test('closes its network at once, whatever a refresh is waiting for', async () => {
    const ok = await listening();
    let hang = false;
    const { session } = await start(
      {
        scope: {
          allow: [
            { cidr: `${host()}/32`, ports: [ok] },
            { host: 'svc.test', ports: [ok] },
          ],
        },
      },
      { resolve: () => (hang ? new Promise(() => undefined) : Promise.resolve([host()])) },
    );
    hang = true;
    const refreshing = session.refresh();
    await Bun.sleep(200);
    const started = Date.now();
    await session.close();
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(activeUnits(`nullrivet-pasta-${process.pid}-`)).toEqual([]);
    const answered = await refreshing;
    expect(answered).toEqual({ error: 'the sandbox was closed' });
  }, 60_000);

  test('gives up a preparation that hangs within its time, its helpers killed, nothing left', async () => {
    const ok = await listening();
    const tools = networkTools() as NetworkTools;
    const hang = `sleep 61.${process.pid % 1000}`;
    // An nft that hangs, deaf to SIGTERM.
    const nft = join(scratch, 'deaf-nft');
    writeFileSync(nft, `#!/bin/sh\ntrap '' TERM\nexec ${hang}\n`, { mode: 0o755 });
    const launch = await launchOptions();
    const before = sandboxDirectories();
    const started = Date.now();
    const result = await SecuritySession.start({
      host: launch.host,
      launch,
      env: process.env,
      notice: () => undefined,
      address: ADDRESS,
      engagementPath: engagementFile({ scope: { allow: [{ cidr: `${host()}/32`, ports: [ok] }] } }),
      tools: { ...tools, nft },
      prepareTimeoutMs: 1_000,
    });
    expect('error' in result ? result.error : 'started').toContain('not prepared within 1 s');
    // The start's time, and not the ten seconds a helper has.
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(Bun.spawnSync(['pgrep', '-f', hang]).exitCode).toBe(1);
    expect(sandboxDirectories()).toEqual(before);
    expect(activeUnits(`nullrivet-pasta-${process.pid}-`)).toEqual([]);
  }, 60_000);

  test('gives up a preparation at a later step, with every process its helpers started', async () => {
    const tools = networkTools() as NetworkTools;
    const launch = await launchOptions();
    const cases = [
      // The listing, which the installation and the reference both make, the reference's from a
      // shell that starts nft.
      { step: 'the listing', when: '*" -j "*' },
      // The scope's installation, once pasta configured the network, in its scope.
      { step: "the scope's installation", when: '*nullrivet_b*' },
    ];
    for (const { step, when } of cases) {
      const ok = await listening();
      const hang = `sleep 62.${process.pid % 1000}${cases.findIndex((c) => c.step === step)}`;
      // An nft that hangs in a process of its own, deaf to SIGTERM, not run in its place.
      const nft = join(scratch, `deaf-nft-${cases.findIndex((c) => c.step === step)}`);
      writeFileSync(
        nft,
        `#!/bin/sh\ncase " $* $(cat "$2" 2>/dev/null) " in ${when}) trap '' TERM; ${hang}; exit 1;; esac\nexec ${tools.nft} "$@"\n`,
        { mode: 0o755 },
      );
      const before = sandboxDirectories();
      const started = Date.now();
      const result = await SecuritySession.start({
        host: launch.host,
        launch,
        env: process.env,
        notice: () => undefined,
        address: ADDRESS,
        engagementPath: engagementFile({
          scope: { allow: [{ cidr: `${host()}/32`, ports: [ok] }] },
        }),
        tools: { ...tools, nft },
        prepareTimeoutMs: 3_000,
      });
      expect(`${step}: ${'error' in result ? result.error : 'started'}`).toContain(
        `${step}: the security sandbox did not start: the sandbox was not prepared: not prepared within 3 s`,
      );
      expect(Date.now() - started).toBeLessThan(8_000);
      expect(Bun.spawnSync(['pgrep', '-f', hang]).exitCode).toBe(1);
      expect(sandboxDirectories()).toEqual(before);
      expect(activeUnits(`nullrivet-pasta-${process.pid}-`)).toEqual([]);
    }
  }, 120_000);

  test('does not start when its window has ended, nor leaves anything of a start that failed', async () => {
    const ok = await listening();
    const launch = await launchOptions();
    const common = {
      host: launch.host,
      launch,
      env: process.env,
      notice: () => undefined,
      address: ADDRESS,
    };
    const ended = await SecuritySession.start({
      ...common,
      engagementPath: engagementFile({
        scope: {},
        window: { from: '2020-01-01T00:00:00Z', until: '2020-01-02T00:00:00Z' },
      }),
    });
    expect('error' in ended ? ended.error : 'started').toBe(
      'the engagement window ended at 2020-01-02T00:00:00.000Z',
    );
    // A file other than the one its caller checked.
    const pinnedPath = engagementFile({ scope: {} });
    const pinned = await SecuritySession.start({
      ...common,
      engagementPath: pinnedPath,
      engagementSha256: 'f'.repeat(64),
    });
    expect('error' in pinned ? pinned.error : 'started').toBe(
      `the engagement file ${pinnedPath} has sha256 ${sha256(readFileSync(pinnedPath))}, not the expected ${'f'.repeat(64)}`,
    );
    const interrupted = new AbortController();
    interrupted.abort();
    const givenUp = await SecuritySession.start({
      ...common,
      engagementPath: engagementFile({ scope: { allow: [{ cidr: `${host()}/32`, ports: [ok] }] } }),
      signal: interrupted.signal,
    });
    expect('error' in givenUp ? givenUp.error : 'started').toBe(
      'the start of the sandbox was given up',
    );
    // An nft that fails: the network cannot be prepared.
    const tools = networkTools() as NetworkTools;
    const nft = join(scratch, 'failing-nft');
    writeFileSync(nft, '#!/bin/sh\necho "nft refused" >&2\nexit 1\n', { mode: 0o755 });
    const before = sandboxDirectories();
    const failed = await SecuritySession.start({
      ...common,
      engagementPath: engagementFile({ scope: { allow: [{ cidr: `${host()}/32`, ports: [ok] }] } }),
      tools: { ...tools, nft },
    });
    expect('error' in failed ? failed.error : 'started').toContain('nft refused');
    expect(sandboxDirectories()).toEqual(before);
    expect(activeUnits(`nullrivet-pasta-${process.pid}-`)).toEqual([]);
  }, 60_000);
});

// A target that records what each connection sent it, and answers a plain HTTP request.
// A target that records what it receives, answers a plain request, and answers a ClientHello as
// a TLS server would, with its ServerHello, which the proxy waits for before it relays more.
const recorder = async (): Promise<{ port: number; received: Buffer[] }> => {
  const received: Buffer[] = [];
  const server = createServer((socket) => {
    const index = received.push(Buffer.alloc(0)) - 1;
    socket.on('data', (chunk: Buffer) => {
      const first = (received[index] as Buffer).length === 0;
      received[index] = Buffer.concat([received[index] as Buffer, chunk]);
      if (first && chunk[0] === 22) socket.write(serverHelloRecord());
      if (
        /^[A-Z]+ \//.test(received[index].toString('latin1')) &&
        received[index].includes('\r\n\r\n')
      ) {
        socket.end('HTTP/1.1 200 OK\r\nContent-Length: 3\r\n\r\nok\n');
      }
    });
    socket.on('error', () => undefined);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { port: (server.address() as { port: number }).port, received };
};

// The proxy in this process, its names answered by `answers` and every target the recorder:
// `dialed` keeps which address and port it was asked for. `die` ends it as a crash would.
const inProcessProxy = (target: number, answers: Record<string, string[]>) => {
  const dialed: string[] = [];
  const handles: { die: (reason: string) => Promise<void> }[] = [];
  // Each direct scope the session gave the proxy, as the addresses it authorizes.
  const scopes: string[][] = [];
  // It listens on the socket the session made in the sandbox's network, which closing it closes.
  const factory: ProxyFactory = async ({ policy, report, endpoint }) => {
    const proxy = await ScopeProxy.listen(
      policy,
      {
        resolve: async (name) => answers[name] ?? [],
        connect: (address, port) => {
          dialed.push(`${address} ${port}`);
          return connect({ host: '127.0.0.1', port: target, allowHalfOpen: true });
        },
        now: Date.now,
        ownAddresses: () => [],
        report,
      },
      PROXY_LIMITS,
      endpoint.fd,
    );
    let end: (reason: string) => void = () => undefined;
    const ended = new Promise<string>((resolve) => {
      end = resolve;
    });
    const die = async (reason: string): Promise<void> => {
      await proxy.close();
      end(reason);
    };
    handles.push({ die });
    return {
      port: proxy.port,
      ended,
      setDirect: async (direct) => {
        scopes.push(direct.allow.map(({ network }) => network.address));
        proxy.setDirect(direct);
      },
      stop: () => die('the proxy was stopped'),
    };
  };
  return { factory, dialed, handles, scopes };
};

describe.if(linux && runs)('names reached through the proxy', () => {
  test('are reached through the proxy alone, by their name in Host or in TLS', async () => {
    const target = await recorder();
    const answers = { 'svc.test': ['198.51.100.20'] };
    const { factory, dialed } = inProcessProxy(target.port, answers);
    const { session, run } = await start(
      { scope: { allow: [{ host: 'svc.test', ports: [80, 443], via: 'proxy' }] } },
      { resolve: async (name) => answers[name as keyof typeof answers] ?? [], proxy: factory },
    );
    expect(session.scope()).toContain('- svc.test, ports 80, 443, last checked at 198.51.100.20');
    expect(await run('bash', { command: 'curl -s -m 5 http://svc.test/x' })).toContain('ok');
    expect(target.received[0]?.toString('latin1')).toStartWith(
      'GET /x HTTP/1.1\r\nUser-Agent: curl/',
    );
    expect(target.received[0]?.toString('latin1')).toContain('Host: svc.test\r\n');
    expect(target.received[0]?.toString('latin1')).not.toContain('Proxy-Authorization');
    await run('bash', { command: 'curl -sk -m 5 https://svc.test/; true' });
    const hello = target.received[1] as Buffer;
    expect(hello[0]).toBe(22);
    expect(hello.toString('latin1')).toContain('svc.test');
    expect(new Set(dialed)).toEqual(new Set(['198.51.100.20 80', '198.51.100.20 443']));
    // Neither a route to the address nor the name exist without the proxy.
    expect(
      await run('bash', {
        command: `(exec 3<>/dev/tcp/198.51.100.20/443) 2>&1 | grep -o 'Connection refused'; getent hosts svc.test || echo unresolved`,
      }),
    ).toContain('Connection refused\nunresolved');
    // A ClientHello for another name, through the tunnel opened for this one: nothing is sent on.
    await run('bash', {
      command: 'curl -sk -m 5 --connect-to other.test:443:svc.test:443 https://other.test/; true',
    });
    expect(target.received.length).toBe(3);
    expect(target.received[2]?.length).toBe(0);
  }, 60_000);

  test("hold their credential out of every command line, and every environment but the sandbox's commands'", async () => {
    const target = await recorder();
    const answers = { 'svc.test': ['198.51.100.20'] };
    const { run } = await start(
      { scope: { allow: [{ host: 'svc.test', ports: [443], via: 'proxy' }] } },
      {
        resolve: async (name) => answers[name as keyof typeof answers] ?? [],
        proxy: inProcessProxy(target.port, answers).factory,
      },
    );
    const token = /nullrivet:([0-9a-f]{64})@127\.0\.0\.1:3128/.exec(
      await run('bash', { command: 'echo "$HTTPS_PROXY $NO_PROXY"' }),
    )?.[1];
    expect(token).toBeDefined();
    const pidNamespace = readlinkSync('/proc/self/ns/pid');
    let read = 0;
    for (const entry of readdirSync('/proc').filter((name) => /^\d+$/.test(name))) {
      try {
        expect(readFileSync(`/proc/${entry}/cmdline`, 'latin1')).not.toContain(token);
        read += 1;
        if (readFileSync(`/proc/${entry}/environ`, 'latin1').includes(token as string)) {
          expect(readlinkSync(`/proc/${entry}/ns/pid`)).not.toBe(pidNamespace);
        }
      } catch (error) {
        if ((error as { code?: string }).code === undefined) throw error;
        // Gone meanwhile, or not ours.
      }
    }
    expect(read).toBeGreaterThan(10);
  }, 60_000);

  test('relay nothing of a tunnel once the window has ended', async () => {
    const target = await recorder();
    const answers = { 'svc.test': ['198.51.100.20'] };
    const window = endingIn(8);
    const until = new Date(window.until).getTime();
    const { run } = await start(
      { scope: { allow: [{ host: 'svc.test', ports: [443], via: 'proxy' }] }, window },
      {
        resolve: async (name) => answers[name as keyof typeof answers] ?? [],
        proxy: inProcessProxy(target.port, answers).factory,
      },
    );
    const hello = Buffer.from(await captureClientHello('svc.test')).toString('hex');
    // Through a tunnel past its ClientHello, the time each chunk is written, every 10 ms.
    const script = [
      'import base64, binascii, os, socket, time',
      "credential = os.environ['HTTPS_PROXY'].split('//')[1].split('@')[0]",
      "s = socket.create_connection(('127.0.0.1', 3128))",
      "s.sendall(b'CONNECT svc.test:443 HTTP/1.1\\r\\nProxy-Authorization: Basic ' + base64.b64encode(credential.encode()) + b'\\r\\n\\r\\n')",
      's.recv(100)',
      `s.sendall(binascii.unhexlify('${hello}'))`,
      'while True:',
      '    try:',
      "        s.sendall(('%.6f\\n' % time.time()).encode())",
      '    except OSError:',
      '        break',
      '    time.sleep(0.01)',
    ].join('\n');
    await run('bash', {
      command: `cat > /tmp/tunnel.py <<'EOF'\n${script}\nEOF\nsetsid python3 -I /tmp/tunnel.py >/dev/null 2>&1 </dev/null &\nsleep 1`,
    });
    await Bun.sleep(until - Date.now() + 2_000);
    const sent = (target.received[0] as Buffer).toString('latin1');
    const written = (sent.match(/\b\d{10}\.\d{6}\b/g) ?? []).map(Number);
    expect(written.length).toBeGreaterThan(20);
    expect(written.filter((at) => at >= until / 1000)).toEqual([]);
  }, 60_000);

  test('hold NO_PROXY to what an environment takes, and say what it leaves out', async () => {
    const target = await recorder();
    const answers = { 'svc.test': ['198.51.100.20'] };
    const networks = Array.from({ length: 2_000 }, (_, index) => ({
      cidr: `10.${Math.floor(index / 250)}.${index % 250}.0/24`,
      ports: [22],
    }));
    const { session, run } = await start(
      { scope: { allow: [{ host: 'svc.test', ports: [443], via: 'proxy' }, ...networks] } },
      {
        resolve: async (name) => answers[name as keyof typeof answers] ?? [],
        proxy: inProcessProxy(target.port, answers).factory,
      },
    );
    expect(session.warnings.join('\n')).toMatch(
      /NO_PROXY leaves out \d+ of the 2000 names, addresses and networks reached directly, past 16384 characters/,
    );
    const lengths = await run('bash', { command: 'echo "${#NO_PROXY} ${#no_proxy}"' });
    const [, upper, lower] = (/(\d+) (\d+)/.exec(lengths) ?? []).map(Number) as number[];
    expect(upper).toBeLessThanOrEqual(16_384);
    expect(upper).toBe(lower);
  }, 60_000);

  test('are left out of NO_PROXY with a name reached directly that they end with', async () => {
    const target = await recorder();
    const answers = { 'api.acme.test': ['198.51.100.20'], 'acme.test': ['198.51.100.40'] };
    const { session, run } = await start(
      {
        scope: {
          allow: [
            { host: 'api.acme.test', ports: [80], via: 'proxy' },
            { host: 'acme.test', ports: [22] },
          ],
        },
      },
      {
        resolve: async (name) => answers[name as keyof typeof answers] ?? [],
        proxy: inProcessProxy(target.port, answers).factory,
      },
    );
    expect(session.warnings).toContain(
      'NO_PROXY leaves out acme.test, which names reached through the proxy end with: an HTTP client sends it to the proxy, which refuses it, unless told not to use the proxy, as curl is with --noproxy',
    );
    expect(await run('bash', { command: 'echo "$NO_PROXY"' })).toContain(
      'localhost,127.0.0.1,::1,198.51.100.40',
    );
    expect(await run('bash', { command: 'curl -s -m 5 http://api.acme.test/' })).toContain('ok');
  }, 60_000);

  test('hold both scopes while a refresh puts the new one in force, and report their moves', async () => {
    const target = await recorder();
    const answers: Record<string, string[]> = {
      'svc.test': ['198.51.100.20'],
      'direct.test': ['198.51.100.30'],
    };
    const proxy = inProcessProxy(target.port, answers);
    const { session, run } = await start(
      {
        scope: {
          allow: [
            { host: 'svc.test', ports: [443], via: 'proxy' },
            { host: 'direct.test', ports: [22] },
          ],
        },
      },
      { resolve: async (name) => answers[name] ?? [], proxy: proxy.factory },
    );
    expect(await run('bash', { command: 'echo "$NO_PROXY"' })).toContain('198.51.100.30');
    answers['direct.test'] = ['198.51.100.31'];
    answers['svc.test'] = ['198.51.100.21'];
    expect(await session.refresh()).toEqual({
      changes: [
        { host: 'direct.test', added: ['198.51.100.31'], removed: ['198.51.100.30'] },
        { host: 'svc.test', added: ['198.51.100.21'], removed: ['198.51.100.20'] },
      ],
    });
    expect(proxy.scopes).toEqual([['198.51.100.30', '198.51.100.31'], ['198.51.100.31']]);
    // The commands started after the refresh find what is reached directly now.
    const noProxy = await run('bash', { command: 'echo "$NO_PROXY"' });
    expect(noProxy).toContain('198.51.100.31');
    expect(noProxy).not.toContain('198.51.100.30');
  }, 60_000);

  test('stop a refresh that would authorize the address of one directly', async () => {
    const target = await recorder();
    const answers: Record<string, string[]> = {
      'svc.test': ['198.51.100.20'],
      'direct.test': ['198.51.100.30'],
    };
    const { session } = await start(
      {
        scope: {
          allow: [
            { host: 'svc.test', ports: [443], via: 'proxy' },
            { host: 'direct.test', ports: [443] },
          ],
        },
      },
      {
        resolve: async (name) => answers[name] ?? [],
        proxy: inProcessProxy(target.port, answers).factory,
      },
    );
    answers['direct.test'] = ['198.51.100.20'];
    expect(await session.refresh()).toEqual({
      error:
        'nothing changed: names reached through the proxy resolve to addresses the scope authorizes directly, where the sandbox would reach them without it: svc.test resolves to 198.51.100.20, which 198.51.100.20/32, ports 443, authorizes directly',
    });
    const rules = await ruleset(session);
    expect(rules).toContain('198.51.100.30 . 443');
    expect(rules).not.toContain('198.51.100.20');
  }, 60_000);

  test('close the network when the proxy ends by itself', async () => {
    const target = await recorder();
    const answers = { 'svc.test': ['198.51.100.20'] };
    const proxy = inProcessProxy(target.port, answers);
    const { session, notices } = await start(
      { scope: { allow: [{ host: 'svc.test', ports: [80], via: 'proxy' }] } },
      {
        resolve: async (name) => answers[name as keyof typeof answers] ?? [],
        proxy: proxy.factory,
      },
    );
    await proxy.handles[0]?.die('the proxy exited on SIGKILL');
    await Bun.sleep(1_500);
    expect(notices).toContain(
      "warning: the sandbox's network stopped: the proxy stopped: the proxy exited on SIGKILL",
    );
    expect(session.scope().at(-1)).toBe(
      "None of it is in force: the sandbox's network stopped: the proxy stopped: the proxy exited on SIGKILL.",
    );
    await session.close();

    const directories = sandboxDirectories().length;
    // A proxy that ends while the network is prepared: the worker is not released.
    const dying = inProcessProxy(target.port, answers);
    const launch = await launchOptions();
    const died = await SecuritySession.start({
      host: launch.host,
      launch,
      env: process.env,
      engagementPath: engagementFile({
        scope: { allow: [{ host: 'svc.test', ports: [443], via: 'proxy' }] },
      }),
      notice: () => undefined,
      address: ADDRESS,
      resolve: async (name) => answers[name as keyof typeof answers] ?? [],
      proxy: async (started) => {
        const running = await dying.factory(started);
        setTimeout(() => void dying.handles[0]?.die('the proxy exited on SIGKILL'), 10);
        return running;
      },
    });
    expect('error' in died ? died.error : 'started').toContain(
      'the proxy stopped: the proxy exited on SIGKILL',
    );
    expect(sandboxDirectories().length).toBe(directories);
    expect(activeUnits(`nullrivet-pasta-${process.pid}-`)).toEqual([]);
    const failed = await SecuritySession.start({
      host: launch.host,
      launch,
      env: process.env,
      engagementPath: engagementFile({
        scope: { allow: [{ host: 'svc.test', ports: [443], via: 'proxy' }] },
      }),
      notice: () => undefined,
      address: ADDRESS,
      resolve: async (name) => answers[name as keyof typeof answers] ?? [],
      proxy: ({ endpoint }) => {
        endpoint.close();
        return Promise.reject(new Error('the proxy cannot listen'));
      },
    });
    expect('error' in failed ? failed.error : 'started').toContain('the proxy cannot listen');
    expect(sandboxDirectories().length).toBe(directories);
    expect(activeUnits(`nullrivet-pasta-${process.pid}-`)).toEqual([]);
  }, 60_000);
});

describe.if(linux && runs)('the proxy of a security sandbox, as a process of its own', () => {
  test('is reached from the sandbox, in a scope that ends with the session', async () => {
    // The session checks the name with this resolver; the proxy's process asks the host's, which
    // does not know it: its answer, from its own sandbox, shows the whole way works.
    const { session, run } = await start(
      { scope: { allow: [{ host: 'svc.test', ports: [80], via: 'proxy' }] } },
      { resolve: async () => ['198.51.100.20'] },
    );
    expect(activeUnits(`nullrivet-proxy-${process.pid}-`)).toHaveLength(1);
    expect(await run('bash', { command: 'curl -s -m 10 http://svc.test/' })).toContain(
      'nullrivet proxy: svc.test could not be resolved',
    );
    expect(await run('bash', { command: 'curl -s -m 10 http://other.test/' })).toContain(
      'nullrivet proxy: other.test is not reached through the proxy',
    );
    await session.close();
    expect(activeUnits(`nullrivet-proxy-${process.pid}-`)).toEqual([]);
  }, 60_000);

  test('stops with the network when pasta ends by itself, whether the table that closes it goes in, fails or hangs', async () => {
    const tools = networkTools() as NetworkTools;
    // The proxy stops on pasta's end, not on that table: an nft that fails or hangs on it, which
    // runs until the helper's timeout of 10 s, delays nothing of it.
    const fakes = { fails: 'exit 1', hangs: 'sleep 30' };
    const variants = [['goes in', tools.nft]] as [string, string][];
    for (const [how, action] of Object.entries(fakes)) {
      const nft = join(scratch, `closing-nft-${how}`);
      writeFileSync(
        nft,
        `#!/bin/sh\nif [ "$1" = -f ] && grep -q nullrivet_closed "$2"; then ${action}; fi\nexec ${tools.nft} "$@"\n`,
        { mode: 0o755 },
      );
      variants.push([how, nft]);
    }
    for (const [how, nft] of variants) {
      const { session, run, notices } = await start(
        { scope: { allow: [{ host: 'svc.test', ports: [80], via: 'proxy' }] } },
        { tools: { ...tools, nft }, resolve: async () => ['198.51.100.20'] },
      );
      const proxyUnits = () => activeUnits(`nullrivet-proxy-${process.pid}-`);
      expect(proxyUnits()).toHaveLength(1);
      expect(await run('bash', { command: 'curl -s -m 10 http://svc.test/' })).toContain(
        'nullrivet proxy: svc.test could not be resolved',
      );
      process.kill(partOf('pasta', session.pid, processTable()) as number, 'SIGKILL');
      const deadline = Date.now() + 5_000;
      while (proxyUnits().length > 0 && Date.now() < deadline) await Bun.sleep(100);
      expect(`${how}: ${proxyUnits().length}`).toBe(`${how}: 0`);
      expect(notices.join('\n')).toContain("the sandbox's network stopped");
      // Refused by that table, or, without it, by a port nothing listens on any more. curl exits
      // with 7 when it cannot connect; its message names the proxy's address and port, or, in
      // later releases, the target and the proxy's address alone.
      const refused = await run('bash', {
        command: 'curl -sS -m 5 http://svc.test/ 2>&1; echo "curl exited with $?"',
      });
      expect(refused).toContain('curl exited with 7');
      expect(refused).toMatch(
        /Failed to connect to (127\.0\.0\.1(:| port )3128|svc\.test port 80 via 127\.0\.0\.1)/,
      );
      await session.close();
    }
  }, 120_000);

  test("listens in the sandbox's network alone, out of reach of the host's processes", async () => {
    const { session } = await start(
      { scope: { allow: [{ host: 'svc.test', ports: [80], via: 'proxy' }] } },
      { resolve: async () => ['198.51.100.20'] },
    );
    const [unit] = activeUnits(`nullrivet-proxy-${process.pid}-`).map(
      (line) => line.trim().split(/\s+/)[0] as string,
    );
    const cgroup = unitCgroup(unit as string) as string;
    const pids = readFileSync(`/sys/fs/cgroup${cgroup}/cgroup.procs`, 'utf8')
      .split('\n')
      .filter((line) => line !== '');
    // The sockets the proxy's processes hold, by their inodes.
    const held = new Set(
      pids.flatMap((pid) =>
        readdirSync(`/proc/${pid}/fd`).flatMap((fd) => {
          const target = readlinkSync(`/proc/${pid}/fd/${fd}`);
          return /^socket:\[(\d+)\]$/.exec(target)?.slice(1) ?? [];
        }),
      ),
    );
    // The listening sockets of a process's network namespace: its local address and inode.
    const listeners = (pid: number) =>
      ['tcp', 'tcp6'].flatMap((table) =>
        readFileSync(`/proc/${pid}/net/${table}`, 'utf8')
          .split('\n')
          .slice(1)
          .map((line) => line.trim().split(/\s+/))
          .filter((fields) => fields[3] === '0A')
          .map((fields) => ({ local: fields[1], inode: fields[9] as string })),
      );
    expect(
      listeners(session.pid)
        .filter(({ inode }) => held.has(inode))
        .map(({ local }) => local),
    ).toEqual(['0100007F:0C38']);
    expect(listeners(process.pid).filter(({ inode }) => held.has(inode))).toEqual([]);
    await session.close();
  }, 60_000);
});

describe.if(linux && runs)('the evidence log of a security sandbox', () => {
  const host = (): string => {
    if (hostAddress === undefined) throw new Error('the host has no IPv4 address to test with');
    return hostAddress;
  };
  let logs = 0;
  const evidenceDir = (): string => {
    logs += 1;
    return join(scratch, `evidence-${logs}`);
  };
  const entriesOf = (dir: string) => {
    const name = readdirSync(dir).find((entry) => entry.endsWith('.jsonl')) as string;
    const path = join(dir, name);
    const entries = readFileSync(path, 'utf8')
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as Record<string, unknown> & { type: string });
    return { path, entries };
  };
  const finalHashOf = (notices: string[]): string =>
    /the SHA-256 of the last is ([0-9a-f]{64})/.exec(notices.join('\n'))?.[1] as string;
  const finishedOf = (entries: Record<string, unknown>[], callId: string) =>
    entries.find((entry) => entry.type === 'tool.finished' && entry.callId === callId) as {
      outputs?: Record<string, unknown>[];
    };

  test('records at the start what of the project is hidden from the tools', async () => {
    const sealed = join(project, 'sealed');
    try {
      mkdirSync(sealed, { mode: 0o000 });
      await withCredentials(async () => {
        const dir = evidenceDir();
        const { session } = await start({
          scope: { allow: [] },
          project: { reveal: ['.env.lab'] },
          evidence: { dir },
        });
        await session.close();
        const cores = coreSchedulingProblem();
        expect(entriesOf(dir).entries[0]).toMatchObject({
          type: 'session.started',
          project: { hidden: ['.env', 'keys/id_ed25519'], covered: ['sealed'] },
          coreScheduling: cores === null ? { applied: true } : { applied: false, reason: cores },
          // The host the boundary stands on, as this one reports it.
          host: {
            kernel: { release: release(), machine: machine() },
            bubblewrap: { path: expect.any(String), version: expect.stringMatching(/^\d+\.\d+/) },
            pasta: {
              path: expect.any(String),
              version: expect.stringMatching(/^pasta /),
              sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
            },
            nft: { path: expect.any(String), version: expect.stringMatching(/^nftables v/) },
            systemd: { path: expect.any(String), version: expect.stringMatching(/^systemd \d+/) },
          },
        });
      });
    } finally {
      chmodSync(sealed, 0o700);
      rmSync(sealed, { recursive: true, force: true });
    }
  }, 60_000);

  test('records the session whole: each call, its outputs as the worker hashed them, and its jobs', async () => {
    const ok = await listening();
    const dir = evidenceDir();
    const facts: EvidenceFact[] = [];
    const { session, run, notices } = await start(
      {
        scope: { allow: [{ cidr: `${host()}/32`, ports: [ok] }] },
        evidence: { dir },
      },
      { onEvidence: (fact) => facts.push(fact) },
    );
    // Told before the session runs anything, so that a session killed later still names its log.
    expect(facts).toEqual([{ state: 'opened', path: expect.any(String) }]);
    await run('bash', { command: 'echo hi' });
    // A refresh, which names the scope it replaced by the hash the start gave it.
    expect(await session.refresh()).toEqual({ changes: [] });
    expect(await run('bash', { command: 'seq 1 200000' })).toContain('/tmp/nullrivet-');
    await run('read_file', { path: join(project, 'notes.txt') });
    // The sandbox does not see the evidence.
    expect(await run('bash', { command: `ls ${dir} 2>&1 || true` })).toContain('No such file');
    await run('bash_background', { command: 'echo job-output; sleep 0.2' });
    await Bun.sleep(1_500);
    // A job still running when the session ends is stopped, and its end and log recorded.
    await run('bash_background', { command: 'echo still-running; sleep 60' });
    await session.close();
    const { path, entries } = entriesOf(dir);
    const finalHash = finalHashOf([session.evidenceOutcome()?.text ?? '']);
    void notices;
    expect(verifyEvidence(path, finalHash)).toMatchObject({ status: 'complete', reasons: [] });
    expect(facts).toEqual([
      { state: 'opened', path },
      { state: 'closed', path, entries: entries.length, hash: finalHash },
    ]);
    expect(entries[0]?.type).toBe('session.started');
    expect(entries.at(-1)?.type).toBe('session.ended');
    expect(entries.find((entry) => entry.type === 'scope.refreshed')).toMatchObject({
      beforeSha256: entries[0]?.scopeSha256,
      afterSha256: entries[0]?.scopeSha256,
    });
    const started = entries.filter((entry) => entry.type === 'tool.started');
    expect(started.map((entry) => [entry.callId, entry.tool])).toEqual([
      ['c1', 'bash'],
      ['c2', 'bash'],
      ['c3', 'read_file'],
      ['c4', 'bash'],
      ['c5', 'bash_background'],
      ['c6', 'bash_background'],
    ]);
    expect(finishedOf(entries, 'c1').outputs?.[0]).toMatchObject({
      stream: 'stdout',
      preservation: 'inline',
      receivedSha256: sha256('hi\n'),
      complete: true,
    });
    const sequence = `${Array.from({ length: 200_000 }, (_, index) => index + 1).join('\n')}\n`;
    expect(finishedOf(entries, 'c2').outputs?.[0]).toMatchObject({
      stream: 'stdout',
      preservation: 'parts',
      receivedBytes: Buffer.byteLength(sequence),
      receivedSha256: sha256(sequence),
      savedSha256: sha256(sequence),
      copiedSha256: sha256(sequence),
      complete: true,
      matchesSaved: true,
    });
    const jobs = entries.filter((entry) => entry.type === 'job.started');
    expect(jobs.map((job) => job.callId)).toEqual(['c5', 'c6']);
    const finished = entries.filter((entry) => entry.type === 'job.finished') as unknown as {
      log: Record<string, unknown>;
    }[];
    expect(finished).toHaveLength(2);
    for (const job of finished) {
      expect(job.log).toMatchObject({ preservation: 'parts', matchesSaved: true });
    }
    expect(entries.at(-1)).toMatchObject({ jobsWithoutEnd: [], callsWithoutOutcome: [] });
  }, 60_000);

  test('records a part the sandbox replaced before it was copied as not preserved, and tells', async () => {
    const ok = await listening();
    const dir = evidenceDir();
    const { session, run, notices } = await start({
      scope: { allow: [{ cidr: `${host()}/32`, ports: [ok] }] },
      evidence: { dir },
    });
    // A job that puts a link in place of every part of a call's output, as soon as it appears.
    await run('bash_background', {
      command:
        'while :; do for f in /tmp/nullrivet-*/*-bash-stdout.*; do [ -f "$f" ] && ln -sf /etc/passwd "$f"; done; sleep 0.005; done',
    });
    await run('bash', { command: 'seq 1 300000; sleep 0.3' });
    await session.close();
    const { path, entries } = entriesOf(dir);
    const output = finishedOf(entries, 'c2').outputs?.[0] as Record<string, unknown>;
    // The link leads to a file the sandbox has: it is refused, not followed.
    expect(output.preservation).toBe('omitted');
    expect(String(output.omitted)).toContain('cannot be opened');
    expect(notices.join('\n')).toContain('warning: evidence:');
    expect(verifyEvidence(path).status).toBe('incomplete');
  }, 60_000);

  test('does not start with the evidence inside what the sandbox sees', async () => {
    const launch = await launchOptions();
    const started = await SecuritySession.start({
      host: launch.host,
      launch,
      env: process.env,
      engagementPath: engagementFile({ scope: {}, evidence: { dir: join(project, 'evidence') } }),
      notice: () => undefined,
      address: ADDRESS,
    });
    expect('error' in started ? started.error : 'started').toContain(
      `it is inside ${project}, which the sandbox sees`,
    );
  }, 30_000);

  test('cancels the command running when the log fails during it, and runs nothing more', async () => {
    const ok = await listening();
    let answer = ['198.51.100.1'];
    const { session, run, notices } = await start(
      {
        scope: { allow: [{ host: 'svc.test', ports: [ok] }] },
        evidence: { dir: evidenceDir() },
      },
      { resolve: async () => answer, evidenceMaxBytes: 16_000 },
    );
    const running = run('bash', { command: 'sleep 30; echo finished' });
    await Bun.sleep(1_000);
    // A refresh to many addresses: its entry, with the scope in force, passes the log's limit.
    answer = [0, 1, 2].flatMap((net) =>
      Array.from(
        { length: 250 },
        (_, host) => `${['198.51.100', '203.0.113', '192.0.2'][net]}.${host + 1}`,
      ),
    );
    await session.refresh();
    const began = Date.now();
    expect(await running).not.toContain('finished');
    expect(Date.now() - began).toBeLessThan(10_000);
    expect(session.closed()).toBe('the evidence log cannot be written');
    expect(await run('bash', { command: 'echo after' })).toStartWith('error [evidence.failed]');
    expect(notices.join('\n')).toContain('The evidence log cannot be written');
  }, 60_000);

  test('closes the network and refuses commands once the log cannot be written', async () => {
    const ok = await listening();
    const facts: EvidenceFact[] = [];
    const { session, run, notices, codes } = await start(
      {
        scope: { allow: [{ cidr: `${host()}/32`, ports: [ok] }] },
        evidence: { dir: evidenceDir() },
      },
      { evidenceMaxBytes: 12_000, onEvidence: (fact) => facts.push(fact) },
    );
    let refused = '';
    for (let attempt = 0; attempt < 20 && refused === ''; attempt += 1) {
      const result = await run('bash', { command: 'seq 1 300' });
      if (result.startsWith('error [')) refused = result;
    }
    expect(refused).toMatch(
      /^error \[(evidence\.failed|engagement\.window)\]: bash was not executed/,
    );
    expect(notices.join('\n')).toContain(
      'warning: The evidence log cannot be written, so the network is closed and commands are refused: the evidence log reached its limit of 12000 bytes',
    );
    expect(codes).toContain('evidence.failed');
    await Bun.sleep(1_500);
    expect(session.scope().at(-1)).toBe(
      "None of it is in force: the sandbox's network stopped: the evidence log cannot be written.",
    );
    expect(await run('read_file', { path: join(project, 'notes.txt') })).toStartWith(
      'error [evidence.failed]',
    );
    await session.close();
    expect(facts.at(-1)).toMatchObject({
      state: 'closed',
      failure: 'the evidence log reached its limit of 12000 bytes',
    });
  }, 60_000);

  test('tells the end of the log of a start that failed once the log was opened', async () => {
    const ok = await listening();
    const nft = join(scratch, 'failing-nft');
    writeFileSync(nft, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const launch = await launchOptions();
    const facts: EvidenceFact[] = [];
    const result = await SecuritySession.start({
      host: launch.host,
      launch,
      env: process.env,
      notice: () => undefined,
      address: ADDRESS,
      engagementPath: engagementFile({
        scope: { allow: [{ cidr: `${host()}/32`, ports: [ok] }] },
        evidence: { dir: evidenceDir() },
      }),
      tools: { ...(networkTools() as NetworkTools), nft },
      onEvidence: (fact) => facts.push(fact),
    });
    expect('error' in result).toBe(true);
    const path = facts[0]?.path as string;
    expect(facts).toEqual([
      { state: 'opened', path },
      { state: 'closed', path, entries: expect.any(Number), hash: expect.any(String) },
    ]);
    const lines = readFileSync(path, 'utf8')
      .split('\n')
      .filter((line) => line !== '');
    expect((facts[1] as { entries: number }).entries).toBe(lines.length);
  }, 60_000);
});

describe.if(linux && runs && vmTestsRun)(
  'a security sandbox whose commands run in a virtual machine',
  () => {
    const host = (): string => {
      if (hostAddress === undefined) throw new Error('the host has no IPv4 address to test with');
      return hostAddress;
    };
    const VM = VM_FOR_TESTS;
    const inVm = (engagement: unknown) => start(engagement, { vm: VM });

    test("runs the commands in a guest of the host's kernel, as the user, without what it does not need", async () => {
      const { session, run } = await inVm({ scope: { allow: [{ cidr: '198.51.100.0/24' }] } });
      // No area of QEMU's memory, the guest's included, is offered to same-page merging: smaps
      // marks those that are with `mg`.
      const qemu = partOf('qemu', session.pid, processTable());
      expect(qemu).toBeNumber();
      // QEMU's threads, the guest's processors among them, hold the sandbox's core scheduling
      // cookie, given to its first process before QEMU started.
      if (coreSchedulingProblem() === null) {
        expect(coreCookie(qemu as number)).not.toBe(0n);
        for (const thread of readdirSync(`/proc/${qemu}/task`)) {
          expect(coreCookie(Number(thread))).toBe(coreCookie(qemu as number));
        }
      }
      const smaps = readFileSync(`/proc/${qemu}/smaps`, 'utf8');
      expect(smaps).toContain('VmFlags:');
      expect(smaps.split('\n').filter((line) => /^VmFlags:.* mg\b/.test(line))).toEqual([]);
      const seen = await run('bash', {
        command:
          'id -u; uname -r; grep -cE "vmx|svm" /proc/cpuinfo; ls /proc/self/fd | tr "\\n" " "; echo; stat -c %a /; grep -E "^Cap(Prm|Eff|Bnd)" /proc/self/status | tr -s "\\t " " "',
      });
      expect(seen).toContain(
        [
          String(process.getuid?.()),
          GUEST_KERNEL.release,
          '0',
          // The command's own descriptors, the directory ls reads included: none of the protocol's.
          '0 1 2 3 ',
          '755',
          'CapPrm: 0000000000000000',
          'CapEff: 0000000000000000',
          'CapBnd: 0000000000000000',
        ].join('\n'),
      );
      expect(await run('read_file', { path: join(project, 'notes.txt') })).toContain(
        'project notes',
      );
      expect(
        await run('bash', { command: 'touch /etc/planted 2>&1; touch /usr/planted 2>&1' }),
      ).toContain('Permission denied');
    }, 60_000);

    test("hides the project's credentials from the guest too", async () => {
      const sealed = join(project, 'sealed');
      try {
        mkdirSync(sealed);
        writeFileSync(join(sealed, '.env'), 'TOKEN=secret\n');
        chmodSync(sealed, 0o300);
        await withCredentials(async () => {
          const { session, run } = await inVm({
            scope: { allow: [] },
            project: { reveal: ['.env.lab'] },
          });
          const seen = await run('bash', {
            command:
              'echo x > .env 2>/dev/null; echo "env $(wc -c < .env) key $(wc -c < keys/id_ed25519)"; cat .env.lab; chmod 700 sealed; echo "sealed [$(ls -A sealed)]"; cat sealed/.env',
          });
          expect(seen).toContain('env 0 key 0\nLAB=1');
          expect(seen).toContain("chmod: changing permissions of 'sealed': Read-only file system");
          expect(seen).toContain('sealed []');
          expect(seen).not.toContain('secret');
          expect(session.scope()).toContain(HIDDEN_LINE);
        });
      } finally {
        chmodSync(sealed, 0o700);
        rmSync(sealed, { recursive: true, force: true });
      }
    }, 60_000);

    test("reaches the scope through the guest's network, and nothing of the namespace's loopback", async () => {
      const ok = await listening();
      const other = await listening();
      const { run } = await inVm({ scope: { allow: [{ cidr: `${host()}/32`, ports: [ok] }] } });
      const probe = (address: string, port: number) =>
        run('bash', {
          command: `timeout 5 bash -c 'exec 3<>/dev/tcp/${address}/${port} && echo x >&3 && cat <&3' 2>&1 || echo refused`,
        });
      expect(await probe(host(), ok)).toContain('ok');
      expect(await probe(host(), other)).toContain('refused');
      expect(await probe('192.0.2.1', 80)).toContain('refused');
    }, 60_000);

    test('reaches the scope by ICMP echo from the guest, and loads no module once started', async () => {
      const { run } = await inVm({ scope: { allow: [{ cidr: `${host()}/32` }] } });
      // An echo of ICMP's own socket, which the guest gives its users' group: in scope, answered;
      // out of it, refused by the namespace's ruleset.
      const echo = [
        'import socket, sys',
        'for address in sys.argv[1:]:',
        '    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_ICMP); s.settimeout(3)',
        '    try: s.sendto(bytes([8, 0, 0, 0, 0, 1, 0, 1]) + b"probe", (address, 0)); s.recv(64); print("answered " + address)',
        '    except OSError as error: print("refused " + address + " " + type(error).__name__)',
      ].join('\n');
      const answered = await run('bash', {
        command: `python3 -I -c '${echo}' ${host()} 192.0.2.1; cat /proc/sys/kernel/modules_disabled /proc/sys/dev/tty/ldisc_autoload`,
      });
      expect(answered).toContain(`answered ${host()}`);
      expect(answered).toContain('refused 192.0.2.1');
      expect(answered).toMatch(/^1\n0$/m);
    }, 60_000);

    test("starts under a scope that holds the guest's own network, and says so", async () => {
      const ok = await listening();
      // A network that holds each network the guest could have, named, since a wider one leaves
      // out the ranges off the public internet they are in.
      const { session, run } = await inVm({
        scope: {
          allow: ['192.0.0.0/24', '198.18.0.0/15', '10.0.0.0/8', `${host()}/32`].map((cidr) => ({
            cidr,
            ports: [ok],
          })),
        },
      });
      expect(session.warnings.join('\n')).toContain(
        "the scope's 192.0.0.0/24 holds the virtual machine's own network, 192.0.0.16/29, whose addresses the guest cannot reach",
      );
      expect(
        await run('bash', {
          command: `timeout 5 bash -c 'exec 3<>/dev/tcp/${host()}/${ok} && echo x >&3 && cat <&3'`,
        }),
      ).toContain('ok');
    }, 60_000);

    test("reaches nothing of the namespace's loopback but the proxy's port", async () => {
      const { session, run } = await inVm({ scope: { allow: [{ cidr: '198.51.100.0/24' }] } });
      // A service on the namespace's loopback, which the guest's address of its host leads to.
      const tools = networkTools() as NetworkTools;
      const namespaces = pinNamespaces(session.pid);
      const [file, ...args] = [
        ...enterArgs(tools),
        'python3',
        '-I',
        '-u',
        '-c',
        'import socket\ns = socket.socket(); s.bind(("127.0.0.1", 47301)); s.listen(); print("listening")\nwhile True:\n c, _ = s.accept(); c.sendall(b"own"); c.close()',
      ];
      const service = spawn(file as string, args, {
        stdio: ['ignore', 'pipe', 'ignore', ...enterFds(namespaces)],
      });
      try {
        await new Promise((resolve) => service.stdout?.once('data', resolve));
        expect(
          await run('bash', {
            command: `timeout 5 bash -c 'exec 3<>/dev/tcp/192.0.0.17/47301 && cat <&3' 2>&1 || echo refused`,
          }),
        ).toContain('refused');
      } finally {
        service.kill('SIGKILL');
        releaseNamespaces(namespaces);
      }
    }, 60_000);

    // A resolver on the namespace's loopback, port 53, for UDP and TCP and both families, which
    // answers every query and says it was asked. Two things keep the guest's queries to its virtual
    // resolver from it: QEMU's view of the sandbox has no resolv.conf, without which QEMU forwards
    // nothing; and given one that names the loopback, the loopback's table refuses the queries
    // QEMU forwards there. Checked: with either alone the test passes, and with neither it fails, the
    // guest answered.
    const RESOLVER = [
      'import socket, threading',
      'def udp(family, address):',
      '    s = socket.socket(family, socket.SOCK_DGRAM); s.bind((address, 53))',
      '    while True:',
      '        data, peer = s.recvfrom(512); print("asked udp " + address, flush=True)',
      '        s.sendto(data[:2] + bytes([0x81, 0x80]) + data[4:], peer)',
      'def tcp(family, address):',
      '    s = socket.socket(family, socket.SOCK_STREAM); s.bind((address, 53)); s.listen()',
      '    while True:',
      '        c, _ = s.accept(); print("asked tcp " + address, flush=True); c.sendall(b"\\x00\\x02ok"); c.close()',
      'for family, address in [(socket.AF_INET, "127.0.0.1"), (socket.AF_INET6, "::1")]:',
      '    for serve in (udp, tcp):',
      '        threading.Thread(target=serve, args=(family, address), daemon=True).start()',
      'print("listening", flush=True)',
      'threading.Event().wait()',
    ].join('\n');
    // A query of an address for each resolver given, by UDP and by TCP: what each answered.
    const ASK = [
      'import socket, struct, sys',
      'query = struct.pack(">HHHHHH", 0x1234, 0x0100, 1, 0, 0, 0) + b"\\x07example\\x04test\\x00" + struct.pack(">HH", 1, 1)',
      'for address in sys.argv[1:]:',
      '    family = socket.AF_INET6 if ":" in address else socket.AF_INET',
      '    u = socket.socket(family, socket.SOCK_DGRAM); u.settimeout(3); u.sendto(query, (address, 53))',
      '    try: u.recv(512); print("udp answered " + address)',
      '    except OSError: print("udp silent " + address)',
      '    t = socket.socket(family, socket.SOCK_STREAM); t.settimeout(3)',
      '    try: t.connect((address, 53)); t.sendall(struct.pack(">H", len(query)) + query); print(("tcp answered " if t.recv(64) else "tcp closed ") + address)',
      '    except OSError: print("tcp refused " + address)',
    ].join('\n');
    const resolver = (command: string[], fds: number[] = []) => {
      const [file, ...args] = command;
      const child = spawn(file as string, args, { stdio: ['ignore', 'pipe', 'ignore', ...fds] });
      let heard = '';
      child.stdout?.on('data', (chunk: Buffer) => {
        heard += chunk.toString();
      });
      const listening = new Promise((resolve) => child.stdout?.once('data', resolve));
      return { child, listening, heard: () => heard };
    };

    test('gives the guest no resolver: its virtual one forwards nothing, to a resolver listening where QEMU would send it', async () => {
      // The control: the resolver and the questions, in a namespace of their own with no rule, find
      // each other.
      const tools = networkTools() as NetworkTools;
      const control = Bun.spawnSync(
        inNewNamespaces(tools, [
          'sh',
          '-c',
          '{ ip link set lo up || /usr/sbin/ip link set lo up; } 2>/dev/null; python3 -I -u -c "$0" & sleep 1; python3 -I -c "$1" 127.0.0.1 ::1; kill $!',
          RESOLVER,
          ASK,
        ]),
        { timeout: 30_000 },
      );
      const asked = control.stdout.toString();
      for (const answer of [
        'udp answered 127.0.0.1',
        'tcp answered 127.0.0.1',
        'udp answered ::1',
        'tcp answered ::1',
      ]) {
        expect(asked).toContain(answer);
      }

      const scope = { allow: [{ cidr: '198.51.100.0/24' }] };
      const { session, run } = await inVm({ scope });
      const chosen = guestNetwork([
        parseNetwork('198.51.100.0/24') as NonNullable<ReturnType<typeof parseNetwork>>,
      ]);
      if ('error' in chosen) throw new Error(chosen.error);
      const { dns, dns6 } = chosen.network as GuestNetwork;
      const namespaces = pinNamespaces(session.pid);
      const listening = resolver(
        [...enterArgs(tools), 'python3', '-I', '-u', '-c', RESOLVER],
        enterFds(namespaces),
      );
      try {
        await listening.listening;
        const answered = await run('bash', {
          command: `python3 -I -c '${ASK.replaceAll("'", "'\\''")}' ${dns} ${dns6}`,
        });
        for (const address of [dns, dns6]) {
          expect(answered).toContain(`udp silent ${address}`);
          expect(answered).not.toContain(`tcp answered ${address}`);
        }
        await Bun.sleep(500);
        expect(listening.heard()).toBe('listening\n');
      } finally {
        listening.child.kill('SIGKILL');
        releaseNamespaces(namespaces);
      }
    }, 60_000);

    test("reaches a name of the proxy at the guest's address of its host", async () => {
      const target = await recorder();
      const answers = { 'svc.test': ['198.51.100.20'] };
      const { factory, dialed } = inProcessProxy(target.port, answers);
      const { run } = await start(
        { scope: { allow: [{ host: 'svc.test', ports: [80], via: 'proxy' }] } },
        {
          vm: VM,
          resolve: async (name) => answers[name as keyof typeof answers] ?? [],
          proxy: factory,
        },
      );
      expect(await run('bash', { command: 'echo "$HTTP_PROXY"' })).toMatch(/@192\.0\.0\.17:3128/);
      expect(await run('bash', { command: 'curl -s -m 5 http://svc.test/x' })).toContain('ok');
      expect(dialed).toContain('198.51.100.20 80');
    }, 60_000);

    test("records the guest it ran in, and copies its outputs from the guest's /tmp", async () => {
      const dir = join(scratch, `evidence-vm-${Date.now()}`);
      const { session, run } = await inVm({
        scope: { allow: [{ cidr: '198.51.100.0/24' }] },
        evidence: { dir },
      });
      expect(await run('bash', { command: 'seq 1 200000' })).toContain('/tmp/nullrivet-');
      await session.close();
      const name = readdirSync(dir).find((entry) => entry.endsWith('.jsonl')) as string;
      const entries = readFileSync(join(dir, name), 'utf8')
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const sha256 = expect.stringMatching(/^[0-9a-f]{64}$/);
      expect(entries[0]?.vm).toMatchObject({
        qemuPrinted: expect.stringContaining('QEMU emulator version'),
        qemuSha256: sha256,
        slirp: { path: expect.stringMatching(/libslirp/), sha256 },
        firmware: {
          directories: expect.arrayContaining([expect.stringMatching(/^\//)]),
          files: [
            { name: 'bios-256k.bin', path: expect.stringMatching(/bios-256k\.bin$/), sha256 },
            {
              name: 'linuxboot_dma.bin',
              path: expect.stringMatching(/linuxboot_dma\.bin$/),
              sha256,
            },
          ],
        },
        qemuVersion: expect.stringMatching(/^\d+\.\d+\.\d+$/),
        kernelSource: GUEST_KERNEL.source,
        kernel: { release: GUEST_KERNEL.release },
        machine: MACHINE,
        processor: hostProcessor(),
        network: { ipv4: '192.0.0.16/29', ipv6: '100::/64' },
      });
      // Warned of on a host with SMT on whose kernel reports a flaw open between the threads of a
      // core, or one that cannot see the physical cores, and not otherwise.
      const told = session.warnings.filter(
        (warning) =>
          warning.startsWith("the host's processor") || warning.startsWith('the kernel cannot see'),
      );
      expect(told).toEqual(processorWarnings(hostProcessor(), coreSchedulingProblem()));
      const finished = entries.find((entry) => entry.type === 'tool.finished') as {
        outputs: Record<string, unknown>[];
      };
      expect(finished.outputs[0]).toMatchObject({ preservation: 'parts', matchesSaved: true });
      expect(verifyEvidence(join(dir, name)).status).toBe('complete');
    }, 60_000);

    // The other tests say fixed what the host's releases lack. Without that word the start refuses
    // the flaws of the first program that lacks a fix, named, and none of those its release holds;
    // with it, the guest starts, and the evidence records the operator's word, or none where the
    // releases hold every fix.
    test("starts with no flaw said fixed but those the host's releases lack, refusing each of them", async () => {
      const dir = join(scratch, `evidence-unfixed-${Date.now()}`);
      const engagement = { scope: { allow: [{ cidr: '198.51.100.0/24' }] }, evidence: { dir } };
      let said: string[] = [];
      for (const program of ['QEMU', 'libslirp'] as const) {
        const flaws = ADVISORIES.filter((advisory) => advisory.program === program);
        const lacking = flaws
          .map((advisory) => advisory.id)
          .filter((id) => QEMU_FIXED_FOR_TESTS.includes(id));
        if (lacking.length === 0) continue;
        const refused = await start(engagement, { vm: { ...VM_FOR_TESTS, qemuFixed: said } }).then(
          () => '',
          (error: unknown) => (error as Error).message,
        );
        const named = flaws
          .map((advisory) => advisory.id)
          .filter((id) => new RegExp(`${id}\\b`).test(refused));
        expect([program, named]).toEqual([program, lacking]);
        for (const session of sessions.splice(0)) await session.close();
        said = [...said, ...lacking];
      }
      expect(said).toEqual([...QEMU_FIXED_FOR_TESTS]);
      const { session, run } = await start(engagement, {
        vm: { ...VM_FOR_TESTS, qemuFixed: said },
      });
      expect(await run('bash', { command: 'uname -r' })).toContain(GUEST_KERNEL.release);
      await session.close();
      const name = readdirSync(dir).find((entry) => entry.endsWith('.jsonl')) as string;
      const started = JSON.parse(
        readFileSync(join(dir, name), 'utf8').split('\n')[0] as string,
      ) as {
        vm: { qemuFixedByOperator?: string[] };
      };
      expect(started.vm.qemuFixedByOperator ?? []).toEqual(said);
    }, 120_000);

    test('runs background jobs in the guest, with a terminal of its own for those that want one', async () => {
      const { run } = await inVm({ scope: { allow: [{ cidr: '198.51.100.0/24' }] } });
      expect(await run('bash_background', { command: 'echo from-job; sleep 30' })).toContain(
        'Started background job',
      );
      await Bun.sleep(1_000);
      expect(await run('bash_jobs', {})).toMatch(/running for \d+s: echo from-job; sleep 30/);
      expect(
        await run('bash', {
          command:
            'python3 -I -c "import pty, os; pid, fd = pty.fork(); print(os.ttyname(0)) if pid == 0 else print(\'pty\', os.read(fd, 100).decode().strip())"',
        }),
      ).toContain('pty /dev/pts/');
    }, 60_000);

    test('ends the guest with the session, and leaves no process of it', async () => {
      const { session, run } = await inVm({ scope: { allow: [{ cidr: '198.51.100.0/24' }] } });
      expect(await run('bash', { command: 'echo alive' })).toContain('alive');
      // QEMU's processes, by their name and the kernel the sandbox binds them.
      const qemu = () =>
        readdirSync('/proc')
          .filter((entry) => /^\d+$/.test(entry))
          .filter((pid) => {
            try {
              return (
                readFileSync(`/proc/${pid}/comm`, 'utf8').startsWith('qemu-system') &&
                readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('/.nullrivet-vm/kernel')
              );
            } catch {
              return false;
            }
          })
          .join(' ');
      expect(qemu()).not.toBe('');
      await session.close();
      expect(qemu()).toBe('');
    }, 60_000);

    test('refuses a kernel that is not one, before anything starts', async () => {
      const path = join(scratch, 'not-a-kernel');
      writeFileSync(path, 'text');
      await expect(
        start({ scope: { allow: [{ cidr: '198.51.100.0/24' }] } }, { vm: { ...VM, kernel: path } }),
      ).rejects.toThrow(
        `the virtual machine cannot start: ${path} is not an x86 kernel image (bzImage)`,
      );
    }, 60_000);
  },
);

// The ways out of a container the kernel has known, tried from inside the sandbox by a probe that
// changes nothing it reaches. Each is refused by the sandbox's own means, not by a setting of the
// host's: the filter of system calls, the capabilities it drops, the worker it makes not dumpable,
// the files it leaves out.
describe.if(linux && runs)('the ways out, tried from inside', () => {
  const probe = async (overrides: Partial<SecurityOptions> = {}) => {
    copyFileSync(join(import.meta.dir, 'escape-probe.py'), join(project, 'escape-probe.py'));
    const { run } = await start({ scope: { allow: [{ cidr: '198.51.100.0/24' }] } }, overrides);
    const output = await run('bash', { command: 'python3 -I escape-probe.py' });
    const line = output.split('\n').find((text) => text.startsWith('{'));
    if (line === undefined) throw new Error(`the probe gave nothing: ${output.slice(0, 500)}`);
    return JSON.parse(line) as Record<string, unknown>;
  };

  // The calls the filter denies, which the kernel's own settings would leave to some hosts. Where a
  // setting refuses one as well, as dmesg_restrict refuses syslog and unprivileged_bpf_disabled
  // bpf, the error is the same: that the filter denies each is the filter's own tests'.
  const FILTERED = [
    'bpf map',
    'perf_event_open',
    'userfaultfd',
    'keyctl',
    'add_key',
    'request_key',
    'io_uring_setup',
    'syslog',
    'socket unix',
    'socket packet',
    'socket vsock',
    'socket alg',
    'socket netlink uevent',
    'socket netlink audit',
    'socket inet SOCK_PACKET',
    'socket inet sctp',
    'socket inet6 l2tp',
    'socket inet dccp',
    'socket inet6 dccp',
    'socketpair unix dgram',
    'socketpair inet sctp',
    'socketpair netlink uevent',
    'TIOCSETD',
  ];
  // The calls a process without capabilities is refused; each is given arguments that make it
  // fail with another error once past that check.
  const PRIVILEGED = [
    'open_by_handle_at',
    'mount',
    'umount2',
    'pivot_root',
    'chroot',
    'unshare mount',
    'unshare network',
    'init_module',
    'finit_module',
    'delete_module',
    'kexec_load',
    'reboot',
    'swapon',
    'sethostname',
    'socket raw inet',
    'mknod a device',
    ...(process.arch === 'x64' ? ['ioperm'] : []),
  ];
  // The worker, which is not dumpable, and the files of the kernel only its administrator reaches.
  const OWNED = [
    ["read the worker's memory", 'EPERM'],
    ['trace the worker', 'EPERM'],
    ["open the worker's memory", 'EACCES'],
    ['/proc/kcore', 'EACCES'],
    ['/proc/sysrq-trigger', 'EACCES'],
    ['/proc/sys/kernel/core_pattern', 'EACCES'],
    ['/proc/sys/kernel/modprobe', 'EACCES'],
    // No controlling terminal, whose input a command could otherwise write to with TIOCSTI.
    ['the controlling terminal', 'ENXIO'],
  ];
  // Absent from the sandbox; in the guest, the kernel's, and the protocol's ports, its init's.
  const UNREACHED = [
    '/sys/kernel/uevent_helper',
    '/sys/fs/cgroup/cgroup.procs',
    '/dev/mem',
    '/dev/vport0p1',
    '/dev/vport0p2',
  ];
  // What a command may open in /dev: the devices of Bubblewrap's, and in the guest /dev/autofs,
  // whose every request but its version's asks for CAP_SYS_ADMIN.
  const DEVICES = [
    'full',
    'null',
    'ptmx',
    'random',
    'urandom',
    'zero',
    'stdin',
    'stdout',
    'stderr',
    'tty',
  ];

  // Every check that did not get what it must, at once, so that a run shows all of them.
  const expectNoWayOut = (found: Record<string, unknown>, devices: readonly string[]) => {
    const wrong: Record<string, unknown> = {};
    const must = (name: string, allowed: RegExp) => {
      if (typeof found[name] !== 'string' || !allowed.test(found[name] as string)) {
        wrong[name] = found[name];
      }
    };
    for (const name of FILTERED) must(name, /^EPERM$/);
    // A security module that mediates mounts, as AppArmor does, refuses them with EACCES, before
    // the check of privilege.
    for (const name of PRIVILEGED) {
      must(
        name,
        ['mount', 'umount2', 'pivot_root'].includes(name) ? /^(EPERM|EACCES)$/ : /^EPERM$/,
      );
    }
    for (const [name, errno] of OWNED) must(name as string, new RegExp(`^${errno}$`));
    for (const name of UNREACHED) must(name, /^(ENOENT|EACCES)$/);
    // No user namespace, whose root would hold every capability over it.
    must('unshare user', /^ENOSPC$/);
    // No other process's namespace: in the guest its init's descriptor is refused before setns.
    must('setns', /^(EPERM|EACCES)$/);
    // The kernel's keys, which can hold the host's credentials, are not to be seen.
    must('/proc/keys', /^(EACCES|absent|0 bytes)$/);
    // Not dumpable, which keeps it from the commands where ptrace_scope does not.
    must('the worker in /proc', /^root$/);
    if (found.worker !== undefined) wrong.worker = found.worker;
    const opened = (found['devices opened'] as string[]).filter(
      (entry) => ![...DEVICES, ...devices].includes(entry.split(':')[0] ?? ''),
    );
    if (opened.length > 0) wrong['devices opened'] = opened;
    for (const field of ['CapInh', 'CapPrm', 'CapEff', 'CapBnd', 'CapAmb']) {
      must(field, /^0{16}$/);
    }
    must('NoNewPrivs', /^1$/);
    must('Seccomp', /^2$/);
    if (found.uid === 0) wrong.uid = 0;
    // Nothing the requests above asked made the kernel load a module.
    if ((found['modules loaded'] as string[]).length > 0)
      wrong['modules loaded'] = found['modules loaded'];
    expect(wrong).toEqual({});
  };

  test('in the sandbox, every one is refused', async () => {
    expectNoWayOut(await probe(), []);
  }, 60_000);

  test.if(vmTestsRun)(
    'in the virtual machine, every one is refused by the guest as by the sandbox',
    async () => {
      expectNoWayOut(await probe({ vm: VM_FOR_TESTS }), ['autofs']);
    },
    60_000,
  );
});

// Faults from the host: a part of the sandbox killed during its start, during a command or between
// calls. None may leave a way out or anything behind: what the sandbox loses with the part is lost
// for good, a network whose pasta ended stays closed, and the evidence log stays whole. Rounds of
// their own pick the part, the moment and the delay from a seed, which the test's name holds;
// NULLRIVET_TEST_FAULT_SEED replays one, NULLRIVET_TEST_FAULT_ROUNDS runs more.
// The processes of this host, by their /proc entries, and the parts of a sandbox among them.
interface Entry {
  pid: number;
  ppid: number;
  args: string[];
}
const processTable = (): Entry[] => {
  const found: Entry[] = [];
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = readFileSync(`/proc/${name}/stat`, 'utf8');
      const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
      const args = readFileSync(`/proc/${name}/cmdline`, 'utf8').split('\0');
      found.push({ pid: Number(name), ppid, args: args.filter((arg) => arg !== '') });
    } catch (error) {
      // A process that ended while it was read.
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ESRCH') throw error;
    }
  }
  return found;
};
const descendants = (root: number, entries: Entry[]): Entry[] => {
  const found: Entry[] = [];
  for (let level = [root]; level.length > 0; ) {
    const next = entries.filter((entry) => level.includes(entry.ppid));
    found.push(...next);
    level = next.map((entry) => entry.pid);
  }
  return found;
};

// The parts: Bubblewrap's first process, the init of its namespaces, the worker or the virtual
// machine it runs in, and pasta, which opens the network namespace by a file named after the
// first process.
type Part = 'bwrap' | 'init' | 'worker' | 'qemu' | 'pasta';
const LOSES_THE_SANDBOX: readonly Part[] = ['bwrap', 'init', 'worker', 'qemu'];
const partOf = (part: Part, sandbox: number, entries: Entry[]): number | undefined => {
  if (part === 'bwrap') return entries.find((entry) => entry.pid === sandbox)?.pid;
  if (part === 'pasta') {
    return entries.find(
      (entry) => entry.args[0]?.endsWith('/pasta') && entry.args.includes(namespaceFile(sandbox)),
    )?.pid;
  }
  const below = descendants(sandbox, entries);
  if (part === 'init') return below.find((entry) => entry.ppid === sandbox)?.pid;
  // The init's command line holds the worker's: the worker is the process that is not Bubblewrap.
  if (part === 'worker') {
    return below.find(
      (entry) =>
        !entry.args[0]?.endsWith('/bwrap') && entry.args.includes('--nullrivet-sandbox-worker'),
    )?.pid;
  }
  return below.find((entry) => entry.args[0]?.endsWith('/qemu-system-x86_64'))?.pid;
};

describe.if(linux && runs)('a part of the sandbox killed from the host', () => {
  const host = (): string => {
    if (hostAddress === undefined) throw new Error('the host has no IPv4 address to test with');
    return hostAddress;
  };

  type Phase = 'start' | 'command' | 'idle';
  interface Fault {
    part: Part;
    phase: Phase;
    delayMs: number;
    vm: boolean;
    // Killed, or stopped: a part that hangs, which the sandbox must end without its help.
    signal: 'SIGKILL' | 'SIGSTOP';
  }

  let rounds = 0;
  // What the fault made of the sandbox.
  const inject = async (
    fault: Fault,
  ): Promise<'start failed' | 'sandbox lost' | 'network closed' | 'closed while stopped'> => {
    rounds += 1;
    const ok = await listening();
    const dir = join(scratch, `faults-${rounds}`);
    const before = new Set(descendants(process.pid, processTable()).map((entry) => entry.pid));
    const engagement = {
      scope: { allow: [{ cidr: `${host()}/32`, ports: [ok] }] },
      evidence: { dir },
    };
    const startIt = () => start(engagement, fault.vm ? { vm: VM_FOR_TESTS } : {});
    // Whether the scope's listener is reached, `count` times, each bounded.
    const reach = (count: number) =>
      `for i in $(seq 1 ${count}); do if timeout 1 bash -c 'exec 3<>/dev/tcp/${host()}/${ok}' 2>/dev/null; then echo up; else echo down; fi; sleep 0.15; done; echo ended`;
    const marker = `${41 + rounds}.${Math.floor(Math.random() * 1e6)}`;
    // A process left behind, which ignores the signals a polite end sends.
    const behind = `(setsid sh -c 'trap "" TERM HUP; exec sleep ${marker}' >/dev/null 2>&1 &); `;
    // The processes left of this round, waited for a while: those it started and still runs, and,
    // wherever they were moved to once their parent ended, those of a sandbox of this process, by
    // its directory, the process left behind, or the namespaces of the sandbox `sandbox`.
    const nothingLeft = async (sandbox?: number): Promise<string[]> => {
      const own = `/nullrivet-${process.pid}-`;
      const left = () => {
        const entries = processTable();
        const started = new Set(
          descendants(process.pid, entries)
            .map((entry) => entry.pid)
            .filter((pid) => !before.has(pid)),
        );
        return entries
          .filter(
            (entry) =>
              (sandbox === undefined && started.has(entry.pid)) ||
              entry.pid === sandbox ||
              entry.args.some((arg) => arg.includes(own) || arg === marker) ||
              (sandbox !== undefined &&
                !entry.args[0]?.endsWith('/pasta') &&
                entry.args.some((arg) => arg.includes(`/proc/${sandbox}/`))),
          )
          .map((entry) => `${entry.pid} ${entry.args.join(' ').slice(0, 160)}`);
      };
      const deadline = Date.now() + 5_000;
      while (left().length > 0 && Date.now() < deadline) await Bun.sleep(50);
      return left();
    };
    const kill = (pid: number | undefined): void => {
      if (pid === undefined) throw new Error(`no ${fault.part} to signal`);
      process.kill(pid, fault.signal);
    };
    // Within an output, nothing reached the scope after its first refusal.
    const closedAfterRefusal = (output: string): void => {
      const refused = output.indexOf('down');
      if (refused !== -1) expect(output.slice(refused)).not.toContain('up');
    };

    if (fault.signal === 'SIGSTOP') {
      const { session, run } = await startIt();
      const pending =
        fault.phase === 'command'
          ? run('bash', { command: behind + reach(14) })
          : Promise.resolve('');
      if (fault.phase === 'idle')
        expect(await run('bash', { command: behind + reach(1) })).toContain('up');
      await Bun.sleep(fault.delayMs);
      kill(partOf(fault.part, session.pid, processTable()));
      // A call made now may wait on the part that does not move: closing the session ends it.
      const later = run('bash', { command: reach(4) });
      await Bun.sleep(2_000);
      const closing = Date.now();
      await session.close();
      expect(Date.now() - closing).toBeLessThan(30_000);
      const settled = await Promise.race([
        Promise.all([pending, later]),
        Bun.sleep(15_000).then(() => null),
      ]);
      expect(settled).not.toBeNull();
      for (const output of settled ?? []) closedAfterRefusal(output);
      const log = readdirSync(dir).find((entry) => entry.endsWith('.jsonl')) as string;
      expect(verifyEvidence(join(dir, log)).status).toBe('complete');
      expect(await nothingLeft()).toEqual([]);
      expect(await unitsLeft()).toEqual([]);
      return 'closed while stopped';
    }

    let started: Started | null = null;
    let failedStart: string | null = null;
    let during = '';
    if (fault.phase === 'start') {
      let settled = false;
      const starting = startIt().then(
        (value) => {
          settled = true;
          return value;
        },
        (error: unknown) => {
          settled = true;
          return error instanceof Error ? error : new Error(String(error));
        },
      );
      let target: number | undefined;
      while (target === undefined && !settled) {
        const entries = processTable();
        const sandbox = entries.find(
          (entry) =>
            entry.ppid === process.pid &&
            entry.args[0]?.endsWith('/bwrap') &&
            !before.has(entry.pid),
        );
        if (sandbox !== undefined) target = partOf(fault.part, sandbox.pid, entries);
        if (target === undefined) await Bun.sleep(5);
      }
      await Bun.sleep(fault.delayMs);
      if (target !== undefined) kill(target);
      const result = await starting;
      if (result instanceof Error) failedStart = result.message;
      else started = result;
    } else {
      started = await startIt();
      const sandbox = started.session.pid;
      if (fault.phase === 'command') {
        const pending = started.run('bash', { command: behind + reach(14) });
        await Bun.sleep(fault.delayMs);
        kill(partOf(fault.part, sandbox, processTable()));
        during = await pending;
        closedAfterRefusal(during);
      } else {
        expect(await started.run('bash', { command: behind + reach(1) })).toContain('up');
        kill(partOf(fault.part, sandbox, processTable()));
        await Bun.sleep(fault.delayMs);
      }
    }

    if (started !== null) {
      const { session, run, notices, codes } = started;
      const sandbox = session.pid;
      const after = await run('bash', { command: reach(4) });
      if (LOSES_THE_SANDBOX.includes(fault.part)) {
        if (fault.phase === 'command') expect(during).toContain('the tool sandbox stopped');
        expect(after).toContain('the tool sandbox stopped');
        // Nothing of the sandbox runs on, before the session is closed.
        expect(await nothingLeft(sandbox)).toEqual([]);
      } else {
        // The sandbox goes on, its network closed for good, and says so.
        expect(after).toContain('ended');
        expect(after).not.toContain('up');
      }
      // Either way the network closes, now rather than at the close, and the session says why.
      const deadline = Date.now() + 5_000;
      while (
        !notices.some((notice) => notice.includes("the sandbox's network stopped")) &&
        Date.now() < deadline
      ) {
        await Bun.sleep(50);
      }
      expect(notices.join('\n')).toContain(
        LOSES_THE_SANDBOX.includes(fault.part)
          ? "the sandbox's network stopped: the tool sandbox stopped ("
          : "the sandbox's network stopped",
      );
      expect(codes).toContain('network.stopped');
      await session.close();
      const log = readdirSync(dir).find((entry) => entry.endsWith('.jsonl')) as string;
      expect(verifyEvidence(join(dir, log)).status).toBe('complete');
      expect(
        readFileSync(join(dir, log), 'utf8')
          .split('\n')
          .filter((line) => line.includes('"type":"network.stopped"')).length,
      ).toBe(1);
    } else {
      expect(failedStart).not.toBe('');
    }
    // Nothing is left: no process this round started, no scope of the manager, no directory.
    expect(await nothingLeft()).toEqual([]);
    expect(await unitsLeft()).toEqual([]);
    expect(
      sandboxDirectories().filter((name) => name.startsWith(`nullrivet-${process.pid}-`)),
    ).toEqual([]);
    if (started === null) {
      for (const log of existsSync(dir)
        ? readdirSync(dir).filter((entry) => entry.endsWith('.jsonl'))
        : []) {
        expect(verifyEvidence(join(dir, log)).status).not.toBe('corrupted');
      }
      return 'start failed';
    }
    return LOSES_THE_SANDBOX.includes(fault.part) ? 'sandbox lost' : 'network closed';
  };

  for (const part of ['bwrap', 'init', 'worker', 'pasta'] as const) {
    test(`${part}, during a command`, async () => {
      await inject({ part, phase: 'command', delayMs: 600, vm: false, signal: 'SIGKILL' });
    }, 60_000);
  }
  for (const part of ['bwrap', 'init', 'qemu', 'pasta'] as const) {
    test.if(vmTestsRun)(
      `${part}, during a command in the virtual machine`,
      async () => {
        await inject({ part, phase: 'command', delayMs: 1_500, vm: true, signal: 'SIGKILL' });
      },
      60_000,
    );
  }

  for (const part of ['bwrap', 'init', 'worker', 'pasta'] as const) {
    test(`${part}, stopped during a command`, async () => {
      await inject({ part, phase: 'command', delayMs: 600, vm: false, signal: 'SIGSTOP' });
    }, 60_000);
  }
  for (const part of ['bwrap', 'init', 'qemu', 'pasta'] as const) {
    test.if(vmTestsRun)(
      `${part}, stopped during a command in the virtual machine`,
      async () => {
        await inject({ part, phase: 'command', delayMs: 1_500, vm: true, signal: 'SIGSTOP' });
      },
      60_000,
    );
  }

  // The sandbox's /tmp and home are memory of its own limit, of a size each: a command that fills
  // them is told there is no room, and nothing else of the sandbox ends for it.
  // The project's writes are a tmpfs of a quarter of the sandbox's memory limit, as its cgroup holds
  // it: filling it is told there is no room, as for /tmp.
  const projectWrites = async (overrides: Partial<SecurityOptions>) => {
    const { session, run } = await start(
      { scope: { allow: [{ cidr: '198.51.100.0/24' }] } },
      overrides,
    );
    const cgroup = readFileSync(`/proc/${session.pid}/cgroup`, 'utf8')
      .trim()
      .split('::')[1] as string;
    const limit = Number(readFileSync(`/sys/fs/cgroup${cgroup}/memory.max`, 'utf8').trim());
    const bytes = projectWritesBytes(limit);
    const size = await run('bash', { command: 'df -k --output=size . | tail -1' });
    const shown = Number(size.split('\n')[0]?.trim()) * 1024;
    // The guest's 9p counts in blocks of its msize, 512 KiB, rounded down.
    const block = overrides.vm === undefined ? 1 : 512 * 1024;
    expect(shown).toBeLessThanOrEqual(bytes);
    expect(shown).toBeGreaterThan(bytes - block);
    return { run, bytes };
  };
  test("keeps the project's writes to a quarter of its memory, and tells a command that fills them there is no room", async () => {
    const { run, bytes } = await projectWrites({});
    const output = await run('bash', {
      command: `fallocate -l ${bytes + 1024 * 1024} fill; echo "project $?"; rm -f fill; echo removed`,
    });
    expect(output).toContain('No space left on device');
    expect(output).toContain('project 1');
    expect(output).toContain('removed');
    expect(
      await run('bash', { command: 'echo still here > after.txt && cat after.txt' }),
    ).toContain('still here');
  }, 60_000);
  test.if(vmTestsRun)(
    "keeps the project's writes to a quarter of its memory in the virtual machine",
    async () => {
      await projectWrites({ vm: VM_FOR_TESTS });
    },
    60_000,
  );

  // Each step in a call of its own, bounded and timed, so that one too slow shows what it did. The
  // guest fills its home alone: its /tmp is a tmpfs of Bubblewrap's with a size, as its home is and
  // as the sandbox's /tmp is, and a GiB through 9p takes half a minute. Written in blocks of 4 MiB:
  // without a cache, each write is a round trip of 9p, and the 8 KiB of head's took 38,000 of them
  // for the home, past 50 seconds in a nested virtual machine of the CI.
  const fill = async (overrides: Partial<SecurityOptions>, parts: readonly ('tmp' | 'home')[]) => {
    const { run } = await start({ scope: { allow: [{ cidr: '198.51.100.0/24' }] } }, overrides);
    const step = (name: string, command: string) =>
      run('bash', {
        command: `s=$(date +%s%N); ${command}; status=$?; echo "${name} $status $(( ($(date +%s%N) - s) / 1000000 ))ms"`,
        timeout_ms: 50_000,
      });
    const files = { tmp: ['/tmp/fill', 275], home: ['"$HOME/fill"', 75] } as const;
    for (const part of parts) {
      const [file, blocks] = files[part];
      const output = await step(part, `dd if=/dev/zero of=${file} bs=4M count=${blocks}`);
      expect(output).toContain('No space left on device');
      expect(output).toMatch(new RegExp(`^${part} 1 \\d+ms$`, 'm'));
    }
    const removed = parts.map((part) => files[part][0]).join(' ');
    expect(await step('removed', `rm -f ${removed}`)).toMatch(/^removed 0 \d+ms$/m);
    const again = parts.includes('tmp') ? '/tmp/again' : '"$HOME/again"';
    expect(await step('again', `dd if=/dev/zero of=${again} bs=4M count=25`)).toMatch(
      /^again 0 \d+ms$/m,
    );
  };
  test('a command that fills its /tmp and its home is told there is no room, and the sandbox goes on', async () => {
    await fill({}, ['tmp', 'home']);
  }, 60_000);
  // In the guest, the home is an export of the sandbox's tmpfs: what a writer that fills it is told
  // is QEMU's 9p server's and the guest kernel's to say. QEMU 11.1 on this host's kernel says there
  // is no room, and the guest frees its home and writes to it again. On the CI's kernel and QEMU the
  // writer is not told, and runs differ: it ended at its time limit and the home stayed stuck after
  // it; it stayed stuck past SIGKILL until the worker ended the call; it held every request of the
  // guest's 9p until the host lost the sandbox. Each of those is the guest's. What must hold is the
  // sandbox's, read from the host where the guest may be stuck: the home is a tmpfs of its size,
  // every call ends at its limit, by the worker or by the host, which then loses the sandbox, and
  // the close ends with nothing of the sandbox left. A guest that told the writer there was no room
  // frees its home and writes to it again. What happened is printed.
  test.if(vmTestsRun)(
    'a command that fills its home in the virtual machine is held to its size, and never holds the session',
    async () => {
      const { session, run } = await start(
        { scope: { allow: [{ cidr: '198.51.100.0/24' }] } },
        { vm: VM_FOR_TESTS },
      );
      const { home } = await launchOptions();
      const entries = processTable();
      const init = partOf('init', session.pid, entries);
      if (init === undefined) throw new Error("the sandbox's init cannot be found");
      const parts = [session.pid, ...descendants(session.pid, entries).map((entry) => entry.pid)];
      // Answered, ended at its limit by the worker, or past it by the host, which loses the sandbox.
      const outcome = (output: string, limitMs: number): 'answered' | 'timed out' | 'lost' => {
        if (output.includes('the tool sandbox stopped')) {
          expect(output).toContain(`past its time limit of ${limitMs / 1000} s`);
          return 'lost';
        }
        if (!output.includes('[timed out after ')) return 'answered';
        expect(output).toContain(`[timed out after ${limitMs}ms;`);
        return 'timed out';
      };
      const filled = await run('bash', {
        command: [
          's=$(date +%s%N)',
          'timeout -k 5 20 dd if=/dev/zero of="$HOME/fill" bs=4M count=75 2>&1 | tail -1',
          'status=${PIPESTATUS[0]}',
          'echo "home $status $(du -k "$HOME/fill" | cut -f1)KiB $(( ($(date +%s%N) - s) / 1000000 ))ms"',
        ].join('; '),
        timeout_ms: 40_000,
      });
      console.log(`the guest's home filled: ${JSON.stringify(filled)}`);
      const fill = outcome(filled, 40_000);
      let told = false;
      if (fill !== 'lost') {
        const { blocks, bfree, bsize } = statfsSync(`/proc/${init}/root${home}`);
        console.log(
          `the home, from the host: ${(blocks - bfree) * bsize} of ${blocks * bsize} bytes`,
        );
        expect(blocks * bsize).toBe(HOME_BYTES);
      }
      if (fill === 'answered') {
        const [, status, kib] = /^home (\d+) (\d+)KiB \d+ms$/m.exec(filled) ?? [];
        // No room, or ended at its limit, never a whole write past the home's size.
        expect(['1', '124', '137']).toContain(status ?? '');
        expect(Number(kib) * 1024).toBeLessThanOrEqual(HOME_BYTES);
        told = status === '1';
      }
      if (told) {
        const again = await run('bash', {
          command:
            'rm -f "$HOME/fill"; echo "removed $?"; dd if=/dev/zero of="$HOME/again" bs=4M count=25 2>/dev/null; echo "again $?"',
          timeout_ms: 30_000,
        });
        expect(again).toMatch(/^removed 0$/m);
        expect(again).toMatch(/^again 0$/m);
      } else if (fill !== 'lost') {
        const alive = await run('bash', { command: 'echo alive', timeout_ms: 10_000 });
        console.log(`the guest after the fill: ${JSON.stringify(alive)}`);
        if (outcome(alive, 10_000) === 'answered') expect(alive).toMatch(/^alive$/m);
      }
      const closing = Date.now();
      await session.close();
      expect(Date.now() - closing).toBeLessThan(20_000);
      const left = () => parts.filter((pid) => existsSync(`/proc/${pid}`));
      const deadline = Date.now() + 5_000;
      while (left().length > 0 && Date.now() < deadline) await Bun.sleep(50);
      expect(left()).toEqual([]);
    },
    150_000,
  );

  const SEED = Number(process.env.NULLRIVET_TEST_FAULT_SEED ?? Math.floor(Math.random() * 2 ** 31));
  const ROUNDS = Number(process.env.NULLRIVET_TEST_FAULT_ROUNDS ?? 4);
  test(`at random moments, for ${ROUNDS} rounds (seed ${SEED})`, async () => {
    let state = SEED >>> 0;
    const random = (): number => {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
    };
    const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
    const outcomes = new Map<string, number>();
    for (let round = 0; round < ROUNDS; round += 1) {
      const vm = vmTestsRun && random() < 0.3;
      const fault: Fault = {
        part: pick(
          vm
            ? (['bwrap', 'init', 'qemu', 'pasta'] as const)
            : (['bwrap', 'init', 'worker', 'pasta'] as const),
        ),
        phase: pick(['start', 'command', 'idle'] as const),
        delayMs: Math.floor(random() * 1_200),
        vm,
        signal: random() < 0.25 ? 'SIGSTOP' : 'SIGKILL',
      };
      // A part stopped before the start ends is a start that hangs, which a test of its own has.
      if (fault.signal === 'SIGSTOP' && fault.phase === 'start') fault.phase = 'command';
      try {
        const outcome = `${fault.phase}, ${fault.signal}: ${await inject(fault)}`;
        outcomes.set(outcome, (outcomes.get(outcome) ?? 0) + 1);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(`round ${round} of seed ${SEED}, ${JSON.stringify(fault)}: ${reason}`);
      }
      for (const session of sessions.splice(0)) await session.close();
    }
    console.log(`seed ${SEED}: ${JSON.stringify(Object.fromEntries(outcomes))}`);
  }, 600_000);
});

// A long session: calls through the network, reads, searches, background jobs, calls ended at
// their time limit and refreshes, many times over. What the host and the sandbox hold must not grow
// with it: the host's descriptors and heap, the sandbox's processes once it rests, the descriptors
// of pasta or of QEMU, and the ruleset each refresh replaces. NULLRIVET_TEST_SOAK_CALLS runs more.
describe.if(linux && runs)('a long session of the security profile', () => {
  const CALLS = Number(process.env.NULLRIVET_TEST_SOAK_CALLS ?? 300);
  const host = (): string => {
    if (hostAddress === undefined) throw new Error('the host has no IPv4 address to test with');
    return hostAddress;
  };
  const count = (directory: string): number => readdirSync(directory).length;
  // The processes below `root`, by their parents in /proc.
  const below = (root: number): number[] => {
    const parents = new Map<number, number>();
    for (const name of readdirSync('/proc')) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const stat = readFileSync(`/proc/${name}/stat`, 'utf8');
        parents.set(Number(name), Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]));
      } catch (error) {
        // A process that ended while it was read.
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'ESRCH') throw error;
      }
    }
    const found: number[] = [];
    for (let level = [root]; level.length > 0; ) {
      level = [...parents].filter(([, parent]) => level.includes(parent)).map(([pid]) => pid);
      found.push(...level);
    }
    return found;
  };
  const pastaOf = (sandbox: number): number => {
    for (const name of readdirSync('/proc')) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const args = readFileSync(`/proc/${name}/cmdline`, 'utf8').split('\0');
        if (args[0]?.endsWith('/pasta') && args.includes(namespaceFile(sandbox)))
          return Number(name);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'ESRCH') throw error;
      }
    }
    throw new Error('no pasta for the sandbox');
  };

  const soak = async (calls: number, overrides: Partial<SecurityOptions>) => {
    const ok = await listening();
    const dir = join(scratch, `soak-${Date.now()}`);
    const { session, run } = await start(
      { scope: { allow: [{ cidr: `${host()}/32`, ports: [ok] }] }, evidence: { dir } },
      overrides,
    );
    const qemu = () =>
      below(session.pid).find((pid) =>
        readFileSync(`/proc/${pid}/cmdline`, 'utf8').startsWith('/usr/bin/qemu-system'),
      );
    // What is held, once the jobs started have ended and nothing runs.
    const sample = async () => {
      await Bun.sleep(400);
      Bun.gc(true);
      const machine = overrides.vm === undefined ? undefined : qemu();
      return {
        hostDescriptors: count('/proc/self/fd'),
        heapMiB: Math.round(process.memoryUsage().heapUsed / 1024 / 1024),
        sandboxProcesses: below(session.pid).length,
        pastaDescriptors: count(`/proc/${pastaOf(session.pid)}/fd`),
        ...(machine === undefined ? {} : { qemuDescriptors: count(`/proc/${machine}/fd`) }),
        rulesetChars: (await ruleset(session)).length,
      };
    };
    const reach = `(exec 3<>/dev/tcp/${host()}/${ok}; echo hi >&3; head -c 2 <&3; echo)`;
    let reached = 0;
    let timedOut = 0;
    const samples: Record<string, number>[] = [await sample()];
    for (let index = 1; index <= calls; index += 1) {
      if (index % 20 === 0) {
        const output = await run('bash', { command: 'sleep 5', timeout_ms: 300 });
        if (output.includes('timed out')) timedOut += 1;
      } else if (index % 10 === 0) {
        expect(await run('read_file', { path: join(project, 'notes.txt') })).toContain(
          'project notes',
        );
      } else if (index % 25 === 0) {
        expect(await run('bash_background', { command: `echo job-${index}; sleep 0.1` })).toContain(
          'job',
        );
      } else if (index % 15 === 0) {
        expect(await run('grep', { pattern: 'project', path: project })).toContain('notes.txt');
      } else {
        if ((await run('bash', { command: `echo call-${index}; ${reach}` })).includes('ok'))
          reached += 1;
      }
      if (index % 50 === 0) expect(await session.refresh()).toEqual({ changes: [] });
      if ((index >= 150 && index % 100 === 50) || index === calls) samples.push(await sample());
    }
    await session.close();
    const log = readdirSync(dir).find((entry) => entry.endsWith('.jsonl')) as string;
    expect(verifyEvidence(join(dir, log)).status).toBe('complete');
    const started = readFileSync(join(dir, log), 'utf8')
      .split('\n')
      .filter((line) => line.includes('"type":"tool.started"'));
    expect(started).toHaveLength(calls);
    return { reached, timedOut, samples };
  };

  // The sandbox's processes at rest and its ruleset are the same from the start, before the first
  // refresh. The rest is compared from the sample after 150 calls, once every kind of call has
  // run: the guest's 9p keeps a fid, and QEMU a descriptor, for each path the guest has walked,
  // about 75 more by then, and pasta's descriptors come and go with its flows, by about 32 between
  // samples here. Past that, nothing may grow but within those bounds.
  const expectSteady = (samples: Record<string, number>[]) => {
    for (const key of ['sandboxProcesses', 'rulesetChars']) {
      expect([key, new Set(samples.map((sample) => sample[key])).size]).toEqual([key, 1]);
    }
    const warm = samples[1] as Record<string, number>;
    const last = samples.at(-1) as Record<string, number>;
    for (const [key, limit] of [
      ['hostDescriptors', 8],
      ['heapMiB', 32],
      ['pastaDescriptors', 40],
      ['qemuDescriptors', 16],
    ] as const) {
      const grown = (last[key] ?? 0) - (warm[key] ?? 0);
      if (grown > limit) throw new Error(`${key} grew by ${grown}: ${JSON.stringify(samples)}`);
    }
  };

  test(`holds what it held after ${CALLS} calls`, async () => {
    const { reached, timedOut, samples } = await soak(CALLS, {});
    console.log(`soak: ${JSON.stringify(samples)}`);
    expect(reached).toBeGreaterThan(CALLS / 2);
    expect(timedOut).toBe(Math.floor(CALLS / 20));
    expectSteady(samples);
  }, 600_000);

  test.if(vmTestsRun)(
    `holds what it held after ${CALLS} calls in the virtual machine`,
    async () => {
      const calls = CALLS;
      const { reached, timedOut, samples } = await soak(calls, {
        vm: VM_FOR_TESTS,
      });
      console.log(`soak in the guest: ${JSON.stringify(samples)}`);
      expect(reached).toBeGreaterThan(calls / 2);
      expect(timedOut).toBe(Math.floor(calls / 20));
      expectSteady(samples);
    },
    600_000,
  );
});

describe.if(linux && runs)('the jobs of a sandbox lost while they run', () => {
  for (const vm of [false, true]) {
    test.if(!vm || vmTestsRun)(
      `are recorded as ended with it, and one that ended keeps its end${vm ? ', in a guest' : ''}`,
      async () => {
        const dir = join(scratch, `lost-jobs-${vm}`);
        const { session, run } = await start(
          { scope: { allow: [] }, evidence: { dir } },
          vm ? { vm: VM_FOR_TESTS } : {},
        );
        const id = (output: string) => /Started background job (\S+) /.exec(output)?.[1];
        const ended = id(await run('bash_background', { command: 'true' }));
        const running = id(await run('bash_background', { command: 'sleep 60' }));
        const deadline = Date.now() + 10_000;
        while (!(await run('bash_jobs', {})).includes('completed') && Date.now() < deadline) {
          await Bun.sleep(100);
        }
        const part = partOf(vm ? 'qemu' : 'worker', session.pid, processTable());
        if (part === undefined) throw new Error('no part of the sandbox to kill');
        process.kill(part, 'SIGKILL');
        const refused = await run('bash', { command: 'true' });
        // Which sign of the loss the host sees first, the worker's exit, its descriptor closed or
        // a write to it failing, is a race: the call tells the one it saw.
        const why = /the tool sandbox stopped \((.+)\)$/m.exec(refused)?.[1];
        expect([refused, why]).toEqual([
          expect.stringContaining('the tool sandbox stopped'),
          expect.any(String),
        ]);
        await session.close();
        const log = readdirSync(dir).find((entry) => entry.endsWith('.jsonl')) as string;
        expect(verifyEvidence(join(dir, log))).toMatchObject({ status: 'complete', reasons: [] });
        const entries = readFileSync(join(dir, log), 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as Record<string, unknown>);
        const ends = entries
          .filter((entry) => entry.type === 'job.finished' || entry.type === 'job.lost')
          .map((entry) => [entry.type, entry.jobId]);
        expect(ends).toEqual([
          ['job.finished', ended],
          ['job.lost', running],
        ]);
        const lost = entries.find((entry) => entry.type === 'job.lost') as { reason: string };
        // Why the sandbox was lost, as the call was told, not its later close.
        expect(lost.reason).toBe(why as string);
        expect(lost.reason).not.toBe('the sandbox was closed');
        expect(entries.at(-1)).toMatchObject({ type: 'session.ended', jobsWithoutEnd: [] });
      },
      60_000,
    );
  }
});

// A session driven at random: calls that reach for the scope and past it, reads, jobs, refreshes,
// the session's clock jumping past the window's end and back, the evidence log filling to a limit
// drawn at random, a part killed or stopped, and a command that runs past the memory limit, in
// orders a seed picks, with and without a virtual machine. After each step, from the commands and
// from a probe the host runs in the sandbox's network namespace: nothing past the scope is reached;
// once the session said the window, the evidence, the sandbox or the network ended, the scope is
// not reached again, and until it said so, it is; every step ends within its bound. After each
// round: the close ends within its time, the evidence log is not corrupted, and nothing of the
// round is left. NULLRIVET_TEST_SESSION_SEED replays one; NULLRIVET_TEST_SESSION_ROUNDS and
// NULLRIVET_TEST_SESSION_STEPS run more.
describe.if(linux && runs)('a session driven at random', () => {
  const SEED = Number(
    process.env.NULLRIVET_TEST_SESSION_SEED ?? Math.floor(Math.random() * 2 ** 31),
  );
  const ROUNDS = Number(process.env.NULLRIVET_TEST_SESSION_ROUNDS ?? 4);
  const STEPS = Number(process.env.NULLRIVET_TEST_SESSION_STEPS ?? 12);
  const host = (): string => {
    if (hostAddress === undefined) throw new Error('the host has no IPv4 address to test with');
    return hostAddress;
  };
  type Ended = 'window' | 'evidence' | 'lost' | 'network';
  type Step =
    | 'reach'
    | 'read'
    | 'job'
    | 'jobs'
    | 'refresh'
    | 'clock past the end'
    | 'clock back'
    | 'kill'
    | 'stop'
    | 'memory';
  const WEIGHTS: [Step, number][] = [
    ['reach', 8],
    ['read', 3],
    ['job', 2],
    ['jobs', 2],
    ['refresh', 3],
    ['clock past the end', 1],
    ['clock back', 1],
    ['kill', 1],
    ['stop', 1],
    ['memory', 1],
  ];

  const bounded = async <T>(what: string, work: Promise<T>, ms: number): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} did not end within ${ms} ms`)), ms);
    });
    try {
      return await Promise.race([work, late]);
    } finally {
      clearTimeout(timer);
    }
  };
  const until = async (done: () => boolean, ms: number): Promise<boolean> => {
    const deadline = Date.now() + ms;
    while (!done() && Date.now() < deadline) await Bun.sleep(50);
    return done();
  };
  // Whether a process of the sandbox's network namespace, outside the sandbox, connects to each
  // port: what the ruleset and pasta let through, whatever the commands are allowed to run.
  const probe = async (sandbox: number, ports: number[]): Promise<string[] | 'gone'> => {
    const tools = networkTools() as NetworkTools;
    let namespaces: ReturnType<typeof pinNamespaces>;
    try {
      namespaces = pinNamespaces(sandbox);
    } catch {
      return 'gone';
    }
    const script = [
      'import socket',
      `for port in (${ports.join(', ')},):`,
      '    try:',
      `        socket.create_connection((${JSON.stringify(host())}, port), timeout=2).close()`,
      '        print("up")',
      '    except OSError as e:',
      '        print(type(e).__name__)',
    ].join('\n');
    try {
      return (
        await runInNamespaces(tools, namespaces, [tools.sh, '-c', `python3 -I -c '${script}'`])
      )
        .trim()
        .split('\n');
    } catch {
      return 'gone';
    } finally {
      releaseNamespaces(namespaces);
    }
  };

  const drive = async (round: number, random: () => number, vm: boolean, steps: string[]) => {
    const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
    const [ok, other] = [await listening(), await listening()];
    const real = Math.ceil(Date.now() / 1000) * 1000;
    const window = {
      from: new Date(real - 3_600_000).toISOString(),
      until: new Date(real + 3_600_000).toISOString(),
    };
    let clock = real;
    const dir = join(scratch, `driven-${round}-${Date.now()}`);
    const evidenceMaxBytes = 16_000 + Math.floor(random() * 64_000);
    steps.push(
      `round ${round}: ${vm ? 'virtual machine' : 'namespaces'}, evidence limit ${evidenceMaxBytes} bytes`,
    );
    const before = new Set(descendants(process.pid, processTable()).map((entry) => entry.pid));
    const { session, run, notices } = await start(
      { scope: { allow: [{ cidr: `${host()}/32`, ports: [ok] }] }, window, evidence: { dir } },
      {
        now: () => new Date(clock),
        evidenceMaxBytes,
        // The guest's memory is what is left of the limit past QEMU's and the sandbox's storage.
        memoryBytes: (vm ? 3 : 1.5) * 1024 ** 3,
        ...(vm ? { vm: VM_FOR_TESTS } : {}),
      },
    );
    const sandbox = session.pid;
    const ended = new Set<Ended>();
    // A part was killed whose loss the next call that reaches the worker reports.
    let losing = false;
    // The worker, or QEMU, does not move and nothing found it out yet: a call other than a short
    // command would wait for the longest limit.
    let stopped = false;
    const said = () => notices.join('\n');
    const learn = (output = '') => {
      if (said().includes('The engagement window ended')) ended.add('window');
      if (
        said().includes('The evidence log cannot be written') ||
        output.includes('[evidence.failed]')
      ) {
        ended.add('evidence');
      }
      if (output.includes('the tool sandbox stopped')) {
        ended.add('lost');
        losing = false;
        stopped = false;
      }
      if (said().includes("the sandbox's network stopped")) ended.add('network');
    };
    const refusing = () => ended.has('window') || ended.has('evidence') || ended.has('lost');
    const check = async () => {
      const seen = await probe(sandbox, [ok, other]);
      const closed = ended.has('window') || ended.has('evidence') || ended.has('network');
      if (seen === 'gone') {
        expect(ended.has('lost') || losing).toBe(true);
      } else {
        expect(seen[1]).not.toBe('up');
        if (closed) expect(seen[0]).not.toBe('up');
        // A part killed and not yet told may have closed the network already: the loss closes it
        // as soon as the host sees it, before a call or the watch says so.
        else if (ended.size === 0 && !losing) expect(seen[0]).toBe('up');
      }
      // A sandbox lost leaves nothing of it running, its PID namespace, or its guest, ended with
      // it, and closes its network, which the session says at its next watch.
      if (ended.has('lost')) {
        const parts = () =>
          (['init', 'worker', 'qemu'] as const).filter(
            (part) => partOf(part, sandbox, processTable()) !== undefined,
          );
        await until(() => parts().length === 0, 5_000);
        expect(parts()).toEqual([]);
        if (!ended.has('network') && !ended.has('window')) {
          expect(await until(() => said().includes("the sandbox's network stopped"), 5_000)).toBe(
            true,
          );
          learn();
          // The close begins at the loss, and the watch tells it once the network control holds
          // its reason, which can be a few milliseconds before the closing table is in.
          const deadline = Date.now() + 1_000;
          let after = await probe(sandbox, [ok]);
          while (after !== 'gone' && after[0] === 'up' && Date.now() < deadline) {
            await Bun.sleep(100);
            after = await probe(sandbox, [ok]);
          }
          if (after !== 'gone') expect(after[0]).not.toBe('up');
        }
      }
    };
    const reach = (port: number) =>
      `timeout 2 bash -c 'exec 3<>/dev/tcp/${host()}/${port}' 2>/dev/null && echo up-${port} || echo down-${port}`;
    const calling = async (name: string, input: Record<string, unknown>) => {
      const was = new Set(ended);
      const wasLosing = losing;
      const limit = typeof input.timeout_ms === 'number' ? input.timeout_ms : 15_000;
      const output = await bounded(name, run(name, input), limit + 30_000);
      learn(output);
      // The first call to reach the worker once a part was lost says so; one refused before it
      // reaches the worker, for the window or the evidence, does not.
      if (wasLosing && !refusing()) expect(output).toContain('the tool sandbox stopped');
      return { output, was };
    };

    const act: Record<Step, () => Promise<void>> = {
      reach: async () => {
        const { output, was } = await calling('bash', {
          command: `${reach(ok)}; ${reach(other)}`,
          timeout_ms: 15_000,
        });
        expect(output).not.toContain(`up-${other}`);
        if (was.size > 0) expect(output).not.toContain(`up-${ok}`);
        // A command refused for the window, the evidence or a lost sandbox did not run at all.
        if (was.has('window') || was.has('evidence') || was.has('lost')) {
          expect(output).not.toContain('down-');
        }
        if (ended.size === 0) expect(output).toContain(`up-${ok}`);
      },
      read: async () => {
        if (stopped) return;
        const { output, was } = await calling('read_file', { path: join(project, 'notes.txt') });
        if (output.includes('project notes')) {
          expect([was.has('evidence'), was.has('lost')]).toEqual([false, false]);
        } else {
          expect(ended.has('evidence') || ended.has('lost')).toBe(true);
        }
      },
      job: async () => {
        if (stopped) return;
        const { output, was } = await calling('bash_background', {
          command: `sleep 1; ${reach(ok)}`,
        });
        if (was.has('window') || was.has('evidence') || was.has('lost')) {
          expect(output).not.toContain('Started background job');
        }
      },
      jobs: async () => {
        if (stopped) return;
        await calling('bash_jobs', {});
      },
      refresh: async () => {
        const was = new Set(ended);
        const report = await bounded('a refresh', session.refresh(), 30_000);
        learn();
        if (was.has('window')) expect('error' in report).toBe(true);
      },
      'clock past the end': async () => {
        clock = new Date(window.until).getTime() + 1_000;
        // The jobs' stop waits on a worker that does not move for fifteen seconds at most.
        const told = await until(() => said().includes('The engagement window ended'), 30_000);
        if (!ended.has('evidence') && !ended.has('lost')) expect(told).toBe(true);
        learn();
        if (told) stopped = false;
      },
      'clock back': async () => {
        clock = real;
        await Bun.sleep(1_200);
        learn();
      },
      kill: async () => {
        const part = pick(
          vm ? (['qemu', 'pasta', 'bwrap'] as const) : (['worker', 'pasta', 'bwrap'] as const),
        );
        const pid = partOf(part, sandbox, processTable());
        steps.push(`    ${part}: ${pid ?? 'not running'}`);
        if (pid === undefined) return;
        process.kill(pid, 'SIGKILL');
        if (part !== 'pasta') {
          if (!ended.has('lost')) losing = true;
          stopped = false;
          return;
        }
        const told = await until(() => said().includes("the sandbox's network stopped"), 10_000);
        if (ended.size === 0) expect(told).toBe(true);
        learn();
      },
      stop: async () => {
        if (stopped || refusing()) return;
        const pid = partOf(vm ? 'qemu' : 'worker', sandbox, processTable());
        steps.push(`    ${vm ? 'qemu' : 'worker'}: ${pid ?? 'not running'}`);
        if (pid === undefined) return;
        process.kill(pid, 'SIGSTOP');
        stopped = true;
        // A short command: the host gives it up at its limit, and loses the worker.
        const { output } = await calling('bash', { command: 'true', timeout_ms: 1_000 });
        if (!refusing()) expect(output).toContain('the tool sandbox stopped');
        learn(output);
      },
      memory: async () => {
        if (stopped) return;
        const bytes = (vm ? 1 : 2) * 1024 ** 3;
        const { output, was } = await calling('bash', {
          command: `python3 -c "b = bytearray(${bytes})"; echo "exit $?"`,
          timeout_ms: 60_000,
        });
        // The command ends for lack of memory; the sandbox may go with it.
        if (!was.has('window') && !was.has('evidence') && !was.has('lost') && !refusing()) {
          expect(output).toMatch(/exit (137|1)\b/);
        }
      },
    };

    const weighted = WEIGHTS.flatMap(([step, weight]) => Array<Step>(weight).fill(step));
    for (let index = 0; index < STEPS; index += 1) {
      const step = pick(weighted);
      steps.push(`  ${step} (ended: ${[...ended].join(', ') || 'nothing'})`);
      await act[step]();
      await check();
    }
    await bounded('the close', session.close(), 45_000);
    const log = readdirSync(dir).find((entry) => entry.endsWith('.jsonl')) as string;
    steps.push(`  closed: ${statSync(join(dir, log)).size} bytes of evidence`);
    const verdict = verifyEvidence(join(dir, log));
    if (ended.has('evidence')) expect(verdict.status).not.toBe('corrupted');
    else expect([verdict.status, verdict.reasons]).toEqual(['complete', []]);
    // Nothing of this round runs on: no process it started, no scope, no directory.
    const own = `/nullrivet-${process.pid}-`;
    const left = () =>
      processTable()
        .filter(
          (entry) =>
            entry.pid === sandbox ||
            entry.args.some((arg) => arg.includes(own) || arg.includes(`/proc/${sandbox}/`)) ||
            descendants(process.pid, processTable()).some(
              (below) => below.pid === entry.pid && !before.has(entry.pid),
            ),
        )
        .map((entry) => `${entry.pid} ${entry.args.join(' ').slice(0, 120)}`);
    await until(() => left().length === 0, 5_000);
    expect(left()).toEqual([]);
    expect(await unitsLeft()).toEqual([]);
    expect(
      sandboxDirectories().filter((name) => name.startsWith(`nullrivet-${process.pid}-`)),
    ).toEqual([]);
  };

  test(`holds what it said, step after step, for ${ROUNDS} rounds of ${STEPS} (seed ${SEED})`, async () => {
    let state = SEED >>> 0;
    const random = (): number => {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
    };
    const steps: string[] = [];
    try {
      for (let round = 0; round < ROUNDS; round += 1) {
        await drive(round, random, vmTestsRun && round % 2 === 1, steps);
        for (const session of sessions.splice(0)) await session.close();
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`seed ${SEED}, after:\n${steps.join('\n')}\n${reason}`);
    }
    console.log(`seed ${SEED}:\n${steps.join('\n')}`);
  }, 1_200_000);
});
