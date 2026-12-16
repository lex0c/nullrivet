import { describe, expect, test } from 'bun:test';
import type { DoctorIntent, DoctorProbes } from '../../src/doctor/checks.ts';
import { runDoctor } from '../../src/doctor/doctor.ts';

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
  sandboxHost: () => 'sandbox profiles need Bubblewrap (bwrap)',
  limits: async () => ({ how: 'none', prefix: () => [], env: {}, warnings: ['not limited'] }),
  sandboxProject: async (cwd) => ({ root: cwd }),
  trialStart: async () => null,
  runtimeDirectory: () => '/run/user/1000',
  projectFilesystem: () => null,
  networkTools: () => 'the network scope needs passt (pasta)',
  coreScheduling: () => null,
  guestHost: () => ({ error: 'this host has no /dev/kvm' }),
  guestResources: () => ({ memoryMiB: 4096, cpus: 4 }),
  updateTarget: () => ({ problem: 'nullrivet runs from source' }),
  gh: async () => ({ reason: 'the GitHub CLI (gh) is not installed' }),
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

const doctor = async (
  json: boolean,
  given: Partial<DoctorIntent> = {},
  host: Partial<DoctorProbes> = {},
  signal: AbortSignal = new AbortController().signal,
) => {
  let stdout = '';
  let stderr = '';
  const code = await runDoctor(intent(given), probes(host), {
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
    json,
    signal,
  });
  return { code, stdout, stderr };
};

describe('the doctor', () => {
  test('exits 0 when nothing the configuration needs is missing, with what is unavailable told', async () => {
    const { code, stdout, stderr } = await doctor(false);
    expect(code).toBe(0);
    expect(stderr).toBe('');
    expect(stdout).toContain(
      'Sandbox\n  unavailable  bubblewrap: sandbox profiles need Bubblewrap',
    );
    expect(stdout).toContain('  skipped      inspect: it needs Bubblewrap\n');
    expect(stdout).toContain('Virtual machine\n');
    expect(stdout).toMatch(
      /\n\d+ ok, \d+ warning, \d+ unavailable, \d+ skipped: nothing the configuration needs is missing\n$/,
    );
  });

  test('exits 1 when something the configuration needs is missing, with the hint under it', async () => {
    const { code, stdout } = await doctor(false, { sandbox: 'inspect' });
    expect(code).toBe(1);
    expect(stdout).toContain('  failed       bubblewrap: sandbox profiles need Bubblewrap');
    expect(stdout).toMatch(/: something the configuration needs is missing\n$/);
    const hinted = await doctor(false);
    expect(hinted.stdout).toContain(
      '  unavailable  selected: no model selected\n               hint: pass --model <family>/<model> or set NULLRIVET_MODEL\n',
    );
  });

  test('cleans for the terminal what a check quotes', async () => {
    const { stdout } = await doctor(false, { cwd: '/work/\x1b]0;title\x07project' });
    expect(stdout).not.toContain('\x1b');
    expect(stdout).not.toContain('\x07');
  });

  test('with --json, writes one check per line and the counts last, with the exit code', async () => {
    const { code, stdout } = await doctor(true, { sandbox: 'inspect' });
    const lines = stdout
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line));
    const checks = lines.slice(0, -1);
    expect(checks.every((line) => line.v === 1 && line.type === 'doctor:check')).toBe(true);
    expect(checks.find((line) => line.id === 'sandbox.bubblewrap')).toEqual({
      v: 1,
      type: 'doctor:check',
      id: 'sandbox.bubblewrap',
      status: 'failed',
      verification: 'prerequisites',
      required: true,
      message: 'sandbox profiles need Bubblewrap (bwrap)',
    });
    const summary = lines.at(-1);
    expect(summary).toMatchObject({ v: 1, type: 'doctor:summary', failed: 1, exitCode: 1 });
    const total = ['ok', 'warning', 'unavailable', 'failed', 'skipped']
      .map((status) => summary[status])
      .reduce((a, b) => a + b);
    expect(total).toBe(checks.length);
    expect(code).toBe(1);
  });

  test('ends on an interrupt with 130, and no counts', async () => {
    const controller = new AbortController();
    const { code, stdout, stderr } = await doctor(
      true,
      {},
      {
        sandboxHost: () => ({ bwrap: '/usr/bin/bwrap', arch: 'x64', version: [0, 11, 0] }),
        trialStart: async () => {
          controller.abort();
          return { error: 'interrupted' };
        },
      },
      controller.signal,
    );
    expect(code).toBe(130);
    expect(stderr).toBe('error: interrupted while the checks ran\n');
    expect(stdout).not.toContain('doctor:summary');
  });
});
