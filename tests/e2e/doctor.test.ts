import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sandboxTestsRun } from '../helpers/sandbox.ts';
import { cliCommand } from './harness.ts';

// Every request that reaches this server, from any path: the doctor must make none.
let requests = 0;
let server: ReturnType<typeof Bun.serve>;
let base: string;
let project: string;
// The temporary directory of the CLI, where the trial's project is made.
let temporary: string;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: () => {
      requests += 1;
      return new Response('{}', { headers: { 'content-type': 'application/json' } });
    },
  });
  // A project of its own: the checkout or the home directory would be refused as one.
  base = realpathSync(mkdtempSync(join(tmpdir(), 'nullrivet-e2e-doctor-')));
  project = join(base, 'project');
  temporary = join(base, 'tmp');
  mkdirSync(project);
  mkdirSync(temporary);
});
afterAll(() => {
  server.stop(true);
  rmSync(base, { recursive: true, force: true });
});

const SECRETS = ['sk-doctor-key', 'path-token', 'user-pass', 'query-token', 'proxy-pass'];

const environment = (extra: Record<string, string>): Record<string, string> => ({
  PATH: process.env.PATH ?? '',
  HOME: process.env.HOME ?? '',
  TMPDIR: temporary,
  ...(process.env.XDG_RUNTIME_DIR === undefined
    ? {}
    : { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR }),
  ...(process.env.DBUS_SESSION_BUS_ADDRESS === undefined
    ? {}
    : { DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS }),
  ...extra,
});

// Spawned without blocking: the server that counts the requests answers on this process's event
// loop, which a synchronous spawn holds until the child exits, so a request made meanwhile would be
// counted only after the count was read.
const spawned = async (command: string[], extra: Record<string, string> = {}) => {
  const child = Bun.spawn(command, {
    cwd: project,
    env: environment(extra),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, stdout, stderr };
};

const doctor = (args: readonly string[], extra: Record<string, string> = {}) =>
  spawned(cliCommand(['--doctor', ...args]), extra);

const lines = (stdout: string): Record<string, unknown>[] =>
  stdout
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line));

describe('--doctor', () => {
  test('makes no request, and tells no credential, whatever the endpoints hold', async () => {
    // The control: a request from a child process, made as the doctor would make one, is counted.
    const control = await spawned([
      process.execPath,
      '-e',
      `await fetch('http://127.0.0.1:${server.port}/control')`,
    ]);
    expect(control.code).toBe(0);
    expect(requests).toBe(1);

    const endpoint = `http://user:user-pass@127.0.0.1:${server.port}/path-token/v1?key=query-token`;
    const env = {
      ANTHROPIC_API_KEY: 'sk-doctor-key',
      OPENAI_API_KEY: 'sk-doctor-key',
      OLLAMA_API_KEY: 'sk-doctor-key',
      NULLRIVET_ANTHROPIC_BASE_URL: endpoint,
      NULLRIVET_OLLAMA_BASE_URL: endpoint,
      HTTPS_PROXY: `http://proxy:proxy-pass@127.0.0.1:${server.port}`,
    };
    // A model outside the catalog is discovered by a run; the doctor asks nothing.
    for (const json of [true, false]) {
      const { stdout, stderr } = await doctor(
        ['-m', 'ollama/model-outside-the-catalog', ...(json ? ['--json'] : [])],
        env,
      );
      for (const secret of SECRETS) {
        expect(stdout).not.toContain(secret);
        expect(stderr).not.toContain(secret);
      }
      expect(stdout).toContain(`http://127.0.0.1:${server.port}`);
    }
    expect(requests).toBe(1);
  }, 30_000);

  test('does not repeat a value it refuses, as an endpoint set in the wrong variable', async () => {
    for (const json of [true, false]) {
      const { code, stdout, stderr } = await doctor(json ? ['--json'] : [], {
        NULLRIVET_MODEL: 'https://user:misplaced-pass@example.invalid/x',
        NULLRIVET_TIMEOUT: 'https://user:misplaced-pass@example.invalid/x',
      });
      expect(code).toBe(1);
      expect(stdout).toContain('NULLRIVET_TIMEOUT must be a duration');
      expect(stdout).not.toContain('misplaced-pass');
      expect(stderr).not.toContain('misplaced-pass');
    }
    // An option refused is a usage error, written on stderr, and as an NDJSON event with --json.
    for (const json of [true, false]) {
      const { code, stdout, stderr } = await doctor([
        ...(json ? ['--json'] : []),
        '--timeout',
        'https://user:misplaced-pass@example.invalid/x',
      ]);
      expect(code).toBe(2);
      expect(stdout + stderr).toContain('--timeout must be a duration');
      expect(stdout + stderr).not.toContain('misplaced-pass');
    }
  }, 30_000);

  test('warns that ask needs the interactive session, which --json does not open', async () => {
    const { code, stdout } = await doctor(['--json', '--permission', 'ask']);
    const permission = lines(stdout).find((event) => event.id === 'environment.permission');
    expect(permission).toMatchObject({ status: 'warning', required: true });
    expect(code).toBe(0);
  }, 30_000);

  // Run from source, there is no release to compare: the check is skipped, and nothing is asked.
  test.if(process.env.NULLRIVET_EXECUTABLE === undefined)(
    'takes --check-update as a check, which a source checkout skips',
    async () => {
      const before = requests;
      const { code, stdout } = await doctor(['--check-update', '--json']);
      const latest = lines(stdout).find((event) => event.id === 'update.latest');
      expect(latest).toMatchObject({ status: 'skipped', required: false });
      expect(lines(stdout).at(-1)?.type).toBe('doctor:summary');
      expect(code).toBe(0);
      expect(requests).toBe(before);
    },
    30_000,
  );

  test('writes NDJSON that ends with the counts and the exit code', async () => {
    const { code, stdout } = await doctor(['--json']);
    const events = lines(stdout);
    const summary = events.at(-1);
    expect(summary?.type).toBe('doctor:summary');
    expect(summary?.exitCode).toBe(code);
    expect(events.slice(0, -1).every((event) => event.type === 'doctor:check')).toBe(true);
    const ids = events.slice(0, -1).map((event) => event.id);
    expect(new Set(ids).size).toBe(ids.length);
  }, 30_000);

  test('fails on a setting a run would refuse, and names each', async () => {
    const { code, stdout } = await doctor(['--json'], {
      NULLRIVET_EFFORT: 'bogus',
      NULLRIVET_MAX_STEPS: '-1',
    });
    const settings = lines(stdout).find((event) => event.id === 'environment.settings');
    expect(settings?.status).toBe('failed');
    expect(settings?.message).toContain('NULLRIVET_EFFORT');
    expect(settings?.message).toContain('NULLRIVET_MAX_STEPS');
    expect(code).toBe(1);
  }, 30_000);

  test('refuses a prompt, as an option a usage error', async () => {
    const { code, stderr } = await doctor(['go']);
    expect(code).toBe(2);
    expect(stderr).toContain('--doctor runs no task, and takes no prompt');
  }, 30_000);

  test.if(sandboxTestsRun)(
    'starts an inspect sandbox, and leaves nothing running',
    async () => {
      const { code, stdout } = await doctor(['--sandbox', 'inspect', '--json'], {
        NULLRIVET_MODEL: 'ollama/qwen2.5-coder:7b',
      });
      const inspect = lines(stdout).find((event) => event.id === 'sandbox.inspect');
      expect(inspect).toMatchObject({ status: 'ok', verification: 'functional', required: true });
      expect(code).toBe(0);
      // The trial's project, in the temporary directory, is gone with every process started in it.
      expect(readdirSync(temporary)).toEqual([]);
      expect(Bun.spawnSync(['pgrep', '-f', temporary]).exitCode).toBe(1);
    },
    30_000,
  );

  // A temporary directory a sandbox cannot expose, as one under /dev, stops neither a run from the
  // project nor the doctor's trial, which starts as that run does.
  test.if(sandboxTestsRun && existsSync('/dev/shm'))(
    'starts the trial as a run from the project does, wherever the temporary directory is',
    async () => {
      const shm = mkdtempSync('/dev/shm/nullrivet-e2e-doctor-');
      try {
        const { code, stdout } = await doctor(['--sandbox', 'inspect', '--json'], {
          NULLRIVET_MODEL: 'ollama/qwen2.5-coder:7b',
          TMPDIR: shm,
        });
        const inspect = lines(stdout).find((event) => event.id === 'sandbox.inspect');
        expect(inspect).toMatchObject({ status: 'ok' });
        expect(code).toBe(0);
        expect(readdirSync(shm)).toEqual([]);
      } finally {
        rmSync(shm, { recursive: true, force: true });
      }
    },
    30_000,
  );
});
