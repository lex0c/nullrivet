import { describe, expect, test } from 'bun:test';
import { parseCli, parseDuration, USAGE, UsageError } from '../../src/cli/args.ts';

describe('parseDuration', () => {
  test('accepts seconds, minutes and hours', () => {
    expect(parseDuration('90s', '--timeout')).toBe(90_000);
    expect(parseDuration('30m', '--timeout')).toBe(1_800_000);
    expect(parseDuration('2h', '--timeout')).toBe(7_200_000);
    expect(parseDuration('45', '--timeout')).toBe(45_000);
    expect(parseDuration('596h', '--timeout')).toBe(596 * 3_600_000);
    expect(parseDuration(undefined, '--timeout')).toBeUndefined();
  });

  test('refuses anything else', () => {
    for (const value of ['0', '-5', '1.5h', '10d', 'soon', '5 m', '597h']) {
      expect(() => parseDuration(value, '--timeout')).toThrow(UsageError);
    }
  });
});

describe('--list-models', () => {
  test('is set only by the flag, which needs no model or prompt', () => {
    expect(parseCli(['--list-models'], {}, '/tmp').listModels).toBe(true);
    expect(parseCli(['go'], {}, '/tmp').listModels).toBe(false);
  });
});

describe('--update, --update-to and --check-update', () => {
  test('ask for an update, of a given release, or for a check, and need no model or prompt', () => {
    expect(parseCli(['--update'], {}, '/').update).toEqual({
      kind: 'latest',
      allowUnverified: false,
    });
    expect(parseCli(['--update', '--allow-unverified'], {}, '/').update).toEqual({
      kind: 'latest',
      allowUnverified: true,
    });
    for (const version of ['1.7.0', 'v1.7.0']) {
      expect(parseCli(['--update-to', version], {}, '/').update).toEqual({
        kind: 'version',
        version: '1.7.0',
        allowUnverified: false,
      });
    }
    expect(parseCli(['--check-update'], {}, '/').update).toEqual({ kind: 'check' });
    expect(parseCli([], {}, '/').update).toBeUndefined();
    // NULLRIVET_SANDBOX applies to a task, which an update is not.
    expect(parseCli(['--update'], { NULLRIVET_SANDBOX: 'workspace' }, '/').update).toBeDefined();
  });

  test('refuse a release that is not one, a prompt, each other, and --allow-unverified alone', () => {
    for (const [argv, message] of [
      [['--update-to', '1.7'], "--update-to needs a release's version, such as 1.7.0, not '1.7'"],
      [['--update-to', '../1.7.0'], 'such as 1.7.0'],
      [['--update', 'now'], '--update runs no task, and takes no prompt'],
      [['--update', '--check-update'], '--update and --check-update cannot be given together'],
      [['--update', '--update-to', '1.7.0'], '--update and --update-to cannot be given together'],
      [['--allow-unverified'], '--allow-unverified needs --update or --update-to'],
      [
        ['--check-update', '--allow-unverified'],
        '--allow-unverified needs --update or --update-to',
      ],
    ] as const) {
      expect(() => parseCli(argv, {}, '/')).toThrow(message);
    }
  });
});

describe('--doctor', () => {
  test('checks a configuration without a prompt, and what only a task reads', () => {
    const config = parseCli(['--doctor', '--sandbox', 'security', '--vm'], {}, '/');
    expect(config).toMatchObject({ doctor: true, sandbox: 'security', vm: true, prompt: '' });
    expect(parseCli([], {}, '/').doctor).toBe(false);
    // A run of the preset needs a task, and one of the security profile an engagement file.
    expect(parseCli(['--doctor', '--unattended', 'offensive'], {}, '/')).toMatchObject({
      sandbox: 'security',
      mode: 'auto',
    });
  });

  test('takes --check-update as one of its checks, not as a command of its own', () => {
    const config = parseCli(['--doctor', '--check-update'], {}, '/');
    expect(config).toMatchObject({ doctor: true, doctorChecksUpdate: true, update: undefined });
    expect(parseCli(['--doctor'], {}, '/').doctorChecksUpdate).toBe(false);
    expect(parseCli(['--check-update'], {}, '/')).toMatchObject({
      doctor: false,
      doctorChecksUpdate: false,
      update: { kind: 'check' },
    });
    // The configuration is still checked as a run checks it.
    expect(() =>
      parseCli(
        ['--doctor', '--check-update', '--unattended', 'monitor', '--sandbox', 'security'],
        {},
        '/',
      ),
    ).toThrow('--unattended monitor runs with the sandbox');
  });

  test('refuses another action, a task, and what only a task reads', () => {
    for (const [argv, message] of [
      [['--doctor', 'go'], '--doctor runs no task, and takes no prompt'],
      [['--doctor', '--version'], '--doctor and --version cannot be given together'],
      [['--doctor', '-v'], '--doctor and --version cannot be given together'],
      [['--doctor', '--update'], '--doctor and --update cannot be given together'],
      [['--doctor', '--update-to', '1.9.0'], '--doctor and --update-to cannot be given together'],
      [
        ['--doctor', '--check-update', '--allow-unverified'],
        '--allow-unverified needs --update or --update-to',
      ],
      [['--doctor', '--list-models'], '--doctor and --list-models cannot be given together'],
      [['--doctor', '--verify-evidence', 'e'], '--doctor and --verify-evidence cannot be given'],
      [
        ['--doctor', '--sandbox', 'security', '--engagement', 'e.json'],
        '--doctor runs no task, and takes no --engagement',
      ],
      [['--doctor', '--mcp', 'm.json'], '--doctor runs no task, and takes no --mcp'],
      [['--doctor', '--session', 's.json'], '--doctor runs no task, and takes no --session'],
      [
        ['--doctor', '--sandbox', 'workspace', '--apply'],
        '--doctor runs no task, and takes no --apply',
      ],
    ] as const) {
      expect(() => parseCli(argv, {}, '/')).toThrow(message);
    }
  });

  test('refuses what a run refuses of the options and the environment together', () => {
    expect(() => parseCli(['--doctor', '--vm'], {}, '/')).toThrow('--vm needs --sandbox security');
    expect(() =>
      parseCli(['--doctor', '--unattended', 'monitor', '--sandbox', 'workspace'], {}, '/'),
    ).toThrow('--sandbox workspace is refused');
    expect(() =>
      parseCli(['--doctor', '--unattended', 'monitor'], { NULLRIVET_SANDBOX: 'workspace' }, '/'),
    ).toThrow('NULLRIVET_SANDBOX=workspace is refused');
  });

  test('reports each setting a run would refuse, where a run stops at the first', () => {
    const env = {
      NULLRIVET_EFFORT: 'bogus',
      NULLRIVET_TIMEOUT: '10d',
      NULLRIVET_SANDBOX: 'inspect',
    };
    expect(() => parseCli(['go'], env, '/')).toThrow('NULLRIVET_EFFORT must be one of');
    const config = parseCli(['--doctor'], env, '/');
    expect(config.settingProblems.map((problem) => problem.variable)).toEqual([
      'NULLRIVET_EFFORT',
      'NULLRIVET_TIMEOUT',
    ]);
    expect(config.settingProblems[1]?.message).toBe(
      'NULLRIVET_TIMEOUT must be a duration such as 90s, 30m or 2h',
    );
    // The others are read as a run reads them.
    expect(config.sandbox).toBe('inspect');
    expect(config.effort).toBeUndefined();
    expect(parseCli(['--doctor'], {}, '/').settingProblems).toEqual([]);
  });

  test('tells a setting that a given option replaces, unless a preset reads it all the same', () => {
    const effort = parseCli(['--doctor', '--effort', 'high'], { NULLRIVET_EFFORT: 'x' }, '/');
    expect(effort.settingProblems[0]?.overridden).toBe(true);
    expect(effort.effort).toBe('high');
    const sandbox = parseCli(['--doctor', '--sandbox', 'inspect'], { NULLRIVET_SANDBOX: 'x' }, '/');
    expect(sandbox.settingProblems[0]?.overridden).toBe(true);
    // A run of a preset reads NULLRIVET_SANDBOX to refuse another profile than its own.
    const preset = parseCli(
      ['--doctor', '--unattended', 'monitor', '--sandbox', 'inspect'],
      { NULLRIVET_SANDBOX: 'x' },
      '/',
    );
    expect(preset.settingProblems[0]?.overridden).toBe(false);
    expect(() =>
      parseCli(
        ['go', '--unattended', 'monitor', '--sandbox', 'inspect'],
        { NULLRIVET_SANDBOX: 'x' },
        '/',
      ),
    ).toThrow('NULLRIVET_SANDBOX must be');
    expect(() =>
      parseCli(['go', '--effort', 'high'], { NULLRIVET_EFFORT: 'x' }, '/'),
    ).not.toThrow();
  });

  test('does not repeat the value of an option it refuses, where a run does', () => {
    const value = 'https://user:option-secret@example.invalid/token';
    // Each option, what it must be, and what a run needs besides, which --doctor refuses.
    const cases: [readonly string[], string, readonly string[]][] = [
      [['--timeout', value], '--timeout must be a duration such as 90s, 30m or 2h', []],
      [['--effort', value], '--effort must be one of low, medium, high, xhigh, max', []],
      [['--permission', value], '--permission must be auto, readonly or ask', []],
      [['--max-steps', value], '--max-steps must be a positive integer', []],
      [['--max-tokens', value], '--max-tokens must be a positive integer', []],
      [['--sandbox', value], '--sandbox must be inspect, workspace or security', []],
      [['--unattended', value], '--unattended must be monitor, defensive or offensive', []],
      [
        ['--unattended', 'monitor', '--investigate', value],
        '--investigate must be none or lines',
        [],
      ],
      [['--context-window', value], '--context-window must be a positive integer', []],
      [['--max-output', value], '--max-output must be a positive integer', []],
      [
        ['--sandbox', 'security', '--vm', '--vm-qemu-fixed', value],
        '--vm-qemu-fixed must be CVE identifiers, such as CVE-2026-93834',
        ['--engagement', 'e.json'],
      ],
    ];
    for (const [argv, message, run] of cases) {
      let refused: unknown;
      try {
        parseCli(['--doctor', ...argv], {}, '/');
      } catch (error) {
        refused = error;
      }
      expect(refused).toBeInstanceOf(UsageError);
      expect((refused as Error).message).toBe(message);
      expect(() => parseCli(['go', ...run, ...argv], {}, '/')).toThrow(
        `${message}, got '${value}'`,
      );
    }
  });

  test('does not repeat the value of a setting it refuses', () => {
    // A variable set by mistake can hold a credential, as an endpoint with its user and password.
    const value = 'https://user:setting-secret@example.invalid/v1';
    const env = Object.fromEntries(
      [
        'NULLRIVET_SANDBOX',
        'NULLRIVET_PERMISSION',
        'NULLRIVET_EFFORT',
        'NULLRIVET_MAX_STEPS',
        'NULLRIVET_MAX_TOKENS',
        'NULLRIVET_TIMEOUT',
      ].map((variable) => [variable, value]),
    );
    const config = parseCli(['--doctor'], env, '/');
    expect(config.settingProblems.map((problem) => problem.message)).toEqual([
      'NULLRIVET_SANDBOX must be inspect, workspace or security',
      'NULLRIVET_PERMISSION must be auto, readonly or ask',
      'NULLRIVET_EFFORT must be one of low, medium, high, xhigh, max',
      'NULLRIVET_MAX_STEPS must be a positive integer',
      'NULLRIVET_MAX_TOKENS must be a positive integer',
      'NULLRIVET_TIMEOUT must be a duration such as 90s, 30m or 2h',
    ]);
    expect(
      parseCli(['--doctor'], { NULLRIVET_TIMEOUT: '600h' }, '/').settingProblems[0]?.message,
    ).toBe('NULLRIVET_TIMEOUT must be at most 596h');
    // A run, which stops at the first, still names what it was given.
    expect(() => parseCli(['go'], { NULLRIVET_TIMEOUT: 'x' }, '/')).toThrow(
      "NULLRIVET_TIMEOUT must be a duration such as 90s, 30m or 2h, got 'x'",
    );
  });

  test('does not take an option given empty for one that replaces its variable', () => {
    // A run reads an empty value as unset, and takes the variable, which it refuses.
    for (const [option, variable, value] of [
      ['--timeout', 'NULLRIVET_TIMEOUT', '10d'],
      ['--effort', 'NULLRIVET_EFFORT', 'x'],
      ['--max-steps', 'NULLRIVET_MAX_STEPS', '-1'],
      ['--max-tokens', 'NULLRIVET_MAX_TOKENS', '0'],
    ] as const) {
      expect(() => parseCli(['go', option, ''], { [variable]: value }, '/')).toThrow(variable);
      const config = parseCli(['--doctor', option, ''], { [variable]: value }, '/');
      expect(config.settingProblems).toEqual([
        expect.objectContaining({ variable, overridden: false }),
      ]);
    }
  });
});

describe('--timeout', () => {
  test('the flag takes precedence over the environment', () => {
    expect(
      parseCli(['--timeout', '10m', 'go'], { NULLRIVET_TIMEOUT: '1h' }, '/tmp').timeLimitMs,
    ).toBe(600_000);
    expect(parseCli(['go'], { NULLRIVET_TIMEOUT: '1h' }, '/tmp').timeLimitMs).toBe(3_600_000);
    expect(parseCli(['go'], {}, '/tmp').timeLimitMs).toBeUndefined();
  });
});

describe('--max-tokens', () => {
  test('takes a positive integer, from the flag before the environment', () => {
    expect(parseCli(['--max-tokens', '50000', 'go'], {}, '/tmp').maxTokens).toBe(50_000);
    expect(parseCli(['go'], { NULLRIVET_MAX_TOKENS: '9000' }, '/tmp').maxTokens).toBe(9_000);
    expect(
      parseCli(['--max-tokens', '100', 'go'], { NULLRIVET_MAX_TOKENS: '9000' }, '/tmp').maxTokens,
    ).toBe(100);
    expect(parseCli(['go'], {}, '/tmp').maxTokens).toBeUndefined();
    for (const value of ['0', '-5', '1.5', 'many']) {
      expect(() => parseCli(['--max-tokens', value, 'go'], {}, '/tmp')).toThrow(UsageError);
    }
  });
});

describe('--sandbox', () => {
  test('takes a known profile, from the flag before the environment', () => {
    expect(parseCli(['--sandbox', 'inspect', 'go'], {}, '/tmp').sandbox).toBe('inspect');
    expect(parseCli(['go'], { NULLRIVET_SANDBOX: 'inspect' }, '/tmp').sandbox).toBe('inspect');
    expect(parseCli(['go'], {}, '/tmp').sandbox).toBeUndefined();
  });

  test('refuses any other profile, naming the source', () => {
    expect(() => parseCli(['--sandbox', 'lab', 'go'], {}, '/tmp')).toThrow(
      "--sandbox must be inspect, workspace or security, got 'lab'",
    );
    expect(() => parseCli(['go'], { NULLRIVET_SANDBOX: 'none' }, '/tmp')).toThrow(
      "NULLRIVET_SANDBOX must be inspect, workspace or security, got 'none'",
    );
  });

  // A script that passes an unset variable would otherwise run without a sandbox, or in auto mode.
  test('an empty flag is refused, and an empty variable counts as unset', () => {
    expect(() => parseCli(['--sandbox', '', 'go'], {}, '/tmp')).toThrow('--sandbox needs a value');
    expect(() => parseCli(['--permission', '', 'go'], {}, '/tmp')).toThrow(
      '--permission needs a value',
    );
    const unset = parseCli(['go'], { NULLRIVET_SANDBOX: '', NULLRIVET_PERMISSION: '' }, '/tmp');
    expect(unset.sandbox).toBeUndefined();
    expect(unset.mode).toBe('auto');
  });
});

describe('--permission', () => {
  test('accepts ask from the flag and from the environment', () => {
    expect(parseCli(['-p', 'ask'], {}, '/tmp').mode).toBe('ask');
    expect(parseCli([], { NULLRIVET_PERMISSION: 'ask' }, '/tmp').mode).toBe('ask');
    expect(parseCli(['-p', 'readonly'], { NULLRIVET_PERMISSION: 'ask' }, '/tmp').mode).toBe(
      'readonly',
    );
  });

  test('refuses any other mode, naming the three', () => {
    expect(() => parseCli(['--permission', 'supervised', 'go'], {}, '/tmp')).toThrow(
      "--permission must be auto, readonly or ask, got 'supervised'",
    );
    expect(() => parseCli(['go'], { NULLRIVET_PERMISSION: 'yes' }, '/tmp')).toThrow(
      "NULLRIVET_PERMISSION must be auto, readonly or ask, got 'yes'",
    );
  });

  test('an unattended task refuses ask, which nobody would answer', () => {
    expect(() => parseCli(['--unattended', 'defensive', '-p', 'ask', 'go'], {}, '/tmp')).toThrow(
      '--unattended defensive runs with the permission auto; --permission ask is refused',
    );
    expect(() =>
      parseCli(['--unattended', 'monitor', 'go'], { NULLRIVET_PERMISSION: 'ask' }, '/tmp'),
    ).toThrow('NULLRIVET_PERMISSION=ask is refused');
  });

  test('the help names ask and says it needs the interactive session', () => {
    expect(USAGE).toContain('auto (default), readonly, or ask');
    expect(USAGE).toContain('(interactive session only)');
  });
});

describe('--engagement', () => {
  test('goes with the security profile, which needs it', () => {
    const config = parseCli(
      ['--sandbox', 'security', '--engagement', 'scope.json', 'go'],
      {},
      '/tmp',
    );
    expect(config.sandbox).toBe('security');
    expect(config.engagement).toBe('scope.json');
    expect(parseCli(['go'], {}, '/tmp').engagement).toBeUndefined();
  });

  test('is required by the security profile, and refused by any other', () => {
    expect(() => parseCli(['--sandbox', 'security', 'go'], {}, '/tmp')).toThrow(
      '--sandbox security needs --engagement <file>, which sets its scope',
    );
    expect(() => parseCli(['go'], { NULLRIVET_SANDBOX: 'security' }, '/tmp')).toThrow(
      '--sandbox security needs --engagement <file>',
    );
    // Printing help, the version or the models needs no engagement, whatever the environment names.
    for (const argv of [['--help'], ['--version'], ['--list-models']]) {
      expect(() => parseCli(argv, { NULLRIVET_SANDBOX: 'security' }, '/tmp')).not.toThrow();
    }
    for (const argv of [
      ['--engagement', 'scope.json', 'go'],
      ['--sandbox', 'inspect', '--engagement', 'scope.json', 'go'],
    ]) {
      expect(() => parseCli(argv, {}, '/tmp')).toThrow(
        '--engagement needs --sandbox security, whose network it scopes',
      );
    }
  });
});

describe('--vm', () => {
  test("runs the security profile in a virtual machine, with the host's kernel or the one named", () => {
    const base = ['--sandbox', 'security', '--engagement', 'scope.json'];
    expect(parseCli([...base, 'go'], {}, '/tmp')).toMatchObject({ vm: false, vmKernel: undefined });
    expect(parseCli([...base, '--vm', 'go'], {}, '/tmp')).toMatchObject({
      vm: true,
      vmKernel: undefined,
    });
    expect(parseCli([...base, '--vm', '--vm-kernel', 'vmlinuz', 'go'], {}, '/tmp')).toMatchObject({
      vm: true,
      vmKernel: 'vmlinuz',
    });
  });

  test('takes the flaws of QEMU the operator says are fixed, by their identifiers', () => {
    const base = ['--sandbox', 'security', '--engagement', 'scope.json', '--vm'];
    expect(parseCli([...base, 'go'], {}, '/tmp').vmQemuFixed).toEqual([]);
    expect(
      parseCli([...base, '--vm-qemu-fixed', 'CVE-2026-93834,CVE-2026-48004', 'go'], {}, '/tmp')
        .vmQemuFixed,
    ).toEqual(['CVE-2026-93834', 'CVE-2026-48004']);
    expect(() => parseCli([...base, '--vm-qemu-fixed', 'all', 'go'], {}, '/tmp')).toThrow(
      "--vm-qemu-fixed must be CVE identifiers, such as CVE-2026-93834, got 'all'",
    );
    expect(() =>
      parseCli(
        [
          '--sandbox',
          'security',
          '--engagement',
          'scope.json',
          '--vm-qemu-fixed',
          'CVE-2026-93834',
          'go',
        ],
        {},
        '/tmp',
      ),
    ).toThrow('--vm-qemu-fixed needs --vm, whose QEMU it speaks of');
  });

  test('is refused by any other profile, and --vm-kernel without it', () => {
    for (const argv of [
      ['--vm', 'go'],
      ['--sandbox', 'inspect', '--vm', 'go'],
    ]) {
      expect(() => parseCli(argv, {}, '/tmp')).toThrow(
        '--vm needs --sandbox security, whose commands it runs in a virtual machine',
      );
    }
    expect(() =>
      parseCli(
        ['--sandbox', 'security', '--engagement', 'scope.json', '--vm-kernel', 'k', 'go'],
        {},
        '/tmp',
      ),
    ).toThrow('--vm-kernel needs --vm, whose guest it boots');
  });
});

describe('--apply', () => {
  test('is off unless given, and works with the workspace profile from the flag or the environment', () => {
    expect(parseCli(['--sandbox', 'workspace', 'go'], {}, '/tmp').apply).toBe(false);
    expect(parseCli(['--sandbox', 'workspace', '--apply', 'go'], {}, '/tmp').apply).toBe(true);
    expect(parseCli(['--apply', 'go'], { NULLRIVET_SANDBOX: 'workspace' }, '/tmp').apply).toBe(
      true,
    );
  });

  test('is refused without the workspace profile', () => {
    for (const argv of [
      ['--apply', 'go'],
      ['--sandbox', 'inspect', '--apply', 'go'],
    ]) {
      expect(() => parseCli(argv, {}, '/tmp')).toThrow('--apply needs --sandbox workspace');
    }
  });
});

describe('--investigate', () => {
  test('takes its level with an unattended task', () => {
    for (const level of ['none', 'lines']) {
      expect(
        parseCli(['--unattended', 'defensive', '--investigate', level, 'go'], {}, '/tmp'),
      ).toMatchObject({ unattended: 'defensive', investigate: level });
    }
  });

  test('numbers the lines of every unattended task that names no level, and of no other task', () => {
    const engagement = ['--engagement', 'engagement.json'];
    for (const preset of ['monitor', 'defensive']) {
      expect(parseCli(['--unattended', preset, 'go'], {}, '/tmp').investigate).toBe('lines');
    }
    expect(
      parseCli(['--unattended', 'offensive', ...engagement, 'go'], {}, '/tmp').investigate,
    ).toBe('lines');
    expect(parseCli(['go'], {}, '/tmp').investigate).toBeUndefined();
    expect(parseCli([], {}, '/tmp').investigate).toBeUndefined();
  });

  test('refuses an unknown level, and a task that is not unattended', () => {
    expect(() =>
      parseCli(['--unattended', 'monitor', '--investigate', 'deep', 'go'], {}, '/tmp'),
    ).toThrow("--investigate must be none or lines, got 'deep'");
    for (const level of ['none', 'lines']) {
      expect(() => parseCli(['--investigate', level, 'go'], {}, '/tmp')).toThrow(
        '--investigate needs --unattended, whose task it investigates',
      );
    }
  });
});

describe('--unattended', () => {
  test('takes the mode and the profile of its preset', () => {
    const run = (argv: string[]) => parseCli(argv, {}, '/tmp');
    expect(run(['--unattended', 'monitor', 'go'])).toMatchObject({
      unattended: 'monitor',
      mode: 'readonly',
      sandbox: 'inspect',
    });
    expect(run(['--unattended', 'defensive', 'go'])).toMatchObject({
      mode: 'auto',
      sandbox: 'inspect',
    });
    expect(run(['--unattended', 'offensive', '--engagement', 'e.json', 'go'])).toMatchObject({
      mode: 'auto',
      sandbox: 'security',
      engagement: 'e.json',
    });
    expect(run(['go']).unattended).toBeUndefined();
  });

  test('refuses a flag or a variable that names another mode or profile, naming it', () => {
    const refused = (argv: string[], env: Record<string, string> = {}) => {
      try {
        parseCli(argv, env, '/tmp');
      } catch (error) {
        if (error instanceof UsageError) return error.message;
        throw error;
      }
      return 'accepted';
    };
    expect(refused(['--unattended', 'monitor', '--permission', 'auto', 'go'])).toBe(
      '--unattended monitor runs with the permission readonly; --permission auto is refused',
    );
    expect(refused(['--unattended', 'defensive', 'go'], { NULLRIVET_SANDBOX: 'workspace' })).toBe(
      '--unattended defensive runs with the sandbox inspect; NULLRIVET_SANDBOX=workspace is refused',
    );
    expect(refused(['--unattended', 'monitor', 'go'], { NULLRIVET_PERMISSION: 'auto' })).toContain(
      'NULLRIVET_PERMISSION=auto is refused',
    );
    // The same values are what the preset sets.
    expect(
      refused([
        '--unattended',
        'monitor',
        '--permission',
        'readonly',
        '--sandbox',
        'inspect',
        'go',
      ]),
    ).toBe('accepted');
    expect(refused(['--unattended', 'maintenance', 'go'])).toBe(
      "--unattended must be monitor, defensive or offensive, got 'maintenance'",
    );
  });

  test('refuses what an unattended task must not do or keep', () => {
    const run = (argv: string[]) => () => parseCli(argv, {}, '/tmp');
    expect(run(['--unattended', 'defensive', '--apply', 'go'])).toThrow(
      '--apply is refused with --unattended',
    );
    expect(run(['--unattended', 'monitor', '--session', 's.json', 'go'])).toThrow(
      '--session is refused with --unattended',
    );
    expect(run(['--unattended', 'monitor', '--engagement', 'e.json', 'go'])).toThrow(
      '--engagement needs --sandbox security',
    );
    expect(run(['--unattended', 'defensive', '--vm', 'go'])).toThrow(
      '--vm needs --sandbox security',
    );
    expect(run(['--unattended', 'offensive', 'go'])).toThrow(
      '--sandbox security needs --engagement',
    );
  });

  test('needs the task as an argument, so that text piped on stdin is never the task', () => {
    expect(() => parseCli(['--unattended', 'monitor'], {}, '/tmp')).toThrow(
      '--unattended needs the task as an argument',
    );
    expect(() => parseCli(['--unattended', 'monitor', '  '], {}, '/tmp')).toThrow(UsageError);
    expect(parseCli(['--unattended', 'monitor', '--help'], {}, '/tmp').help).toBe(true);
  });

  test('checks its preset only for a run, not for --help, --version or --list-models', () => {
    const env = { NULLRIVET_PERMISSION: 'auto', NULLRIVET_SANDBOX: 'workspace' };
    expect(parseCli(['--unattended', 'monitor', '--help'], env, '/tmp').help).toBe(true);
    expect(parseCli(['--unattended', 'monitor', '--version'], env, '/tmp').version).toBe(true);
    expect(() => parseCli(['--unattended', 'monitor', 'go'], env, '/tmp')).toThrow(UsageError);
  });

  test('has a time limit of 30 minutes unless one is given', () => {
    expect(parseCli(['--unattended', 'monitor', 'go'], {}, '/tmp').timeLimitMs).toBe(1_800_000);
    expect(
      parseCli(['--unattended', 'monitor', '--timeout', '5m', 'go'], {}, '/tmp').timeLimitMs,
    ).toBe(300_000);
    expect(
      parseCli(['--unattended', 'monitor', 'go'], { NULLRIVET_TIMEOUT: '2h' }, '/tmp').timeLimitMs,
    ).toBe(7_200_000);
  });
});

describe('--mcp', () => {
  const run = (argv: string[], env: Record<string, string> = {}) => parseCli(argv, env, '/tmp');

  test('names the file, which no environment variable gives', () => {
    expect(run(['--mcp', 'servers.json', 'go'])).toMatchObject({
      mcp: 'servers.json',
      listMcpTools: false,
    });
    expect(run(['go']).mcp).toBeUndefined();
    expect(run(['--mcp', 'servers.json', '--list-mcp-tools'])).toMatchObject({
      mcp: 'servers.json',
      listMcpTools: true,
    });
  });

  test('is taken with the inspect and workspace sandboxes, whose checks need the file', () => {
    expect(run(['--mcp', 's.json', '--sandbox', 'inspect', 'go'])).toMatchObject({
      mcp: 's.json',
      sandbox: 'inspect',
    });
    expect(run(['--mcp', 's.json', 'go'], { NULLRIVET_SANDBOX: 'workspace' })).toMatchObject({
      mcp: 's.json',
      sandbox: 'workspace',
    });
  });

  test("is refused with the security sandbox, whether given or a preset's", () => {
    expect(() =>
      run(['--mcp', 's.json', '--sandbox', 'security', '--engagement', 'e.json', 'go']),
    ).toThrow(
      "--mcp is refused with --sandbox security: the engagement limits the sandbox's network, not what a server does on the agent's behalf",
    );
    expect(() =>
      run(['--mcp', 's.json', '--engagement', 'e.json', 'go'], { NULLRIVET_SANDBOX: 'security' }),
    ).toThrow('--mcp is refused with NULLRIVET_SANDBOX=security');
    expect(() =>
      run(['--mcp', 's.json', '--unattended', 'offensive', '--engagement', 'e.json', 'go']),
    ).toThrow('--mcp is refused with --unattended offensive, whose sandbox is security');
  });

  test('is taken with the unattended presets of the inspect sandbox', () => {
    for (const preset of ['monitor', 'defensive']) {
      expect(run(['--mcp', 's.json', '--unattended', preset, 'go'])).toMatchObject({
        mcp: 's.json',
        unattended: preset,
        sandbox: 'inspect',
      });
    }
  });

  test('limits the calls of a session with --max-mcp-calls, which needs the file', () => {
    expect(run(['--mcp', 's.json', '--max-mcp-calls', '20', 'go']).maxMcpCalls).toBe(20);
    expect(run(['--mcp', 's.json', 'go']).maxMcpCalls).toBeUndefined();
    expect(() => run(['--max-mcp-calls', '20', 'go'])).toThrow(
      '--max-mcp-calls needs --mcp <file>, whose calls it limits',
    );
    expect(() => run(['--mcp', 's.json', '--max-mcp-calls', '0', 'go'])).toThrow(
      "--max-mcp-calls must be a positive integer, got '0'",
    );
    expect(() => run(['--mcp', 's.json', '--list-mcp-tools', '--max-mcp-calls', '5'])).toThrow(
      '--max-mcp-calls limits the calls of a session; --list-mcp-tools makes none',
    );
  });

  test('takes the hash the MCP file must have, which needs the file', () => {
    const hash = 'a'.repeat(64);
    expect(run(['--mcp', 's.json', '--mcp-sha256', hash, 'go']).mcpSha256).toBe(hash);
    expect(() => run(['--mcp-sha256', hash, 'go'])).toThrow(
      '--mcp-sha256 needs --mcp <file>, whose hash it gives',
    );
    expect(() => run(['--mcp', 's.json', '--mcp-sha256', 'ABC', 'go'])).toThrow(
      '--mcp-sha256 must be 64 lower-case hexadecimal characters',
    );
  });

  test('takes the hash the engagement file must have, which needs the file', () => {
    const hash = 'a'.repeat(64);
    const given = ['--sandbox', 'security', '--engagement', 'e.json'];
    expect(run([...given, '--engagement-sha256', hash, 'go']).engagementSha256).toBe(hash);
    expect(() => run(['--engagement-sha256', hash, 'go'])).toThrow(
      '--engagement-sha256 needs --engagement <file>, whose hash it gives',
    );
    expect(() => run([...given, '--engagement-sha256', 'ABC', 'go'])).toThrow(
      '--engagement-sha256 must be 64 lower-case hexadecimal characters',
    );
  });

  test('limits an unattended task to 50 calls unless told otherwise', () => {
    expect(run(['--mcp', 's.json', '--unattended', 'monitor', 'go']).maxMcpCalls).toBe(50);
    expect(
      run(['--mcp', 's.json', '--unattended', 'monitor', '--max-mcp-calls', '7', 'go']).maxMcpCalls,
    ).toBe(7);
    expect(run(['--unattended', 'monitor', 'go']).maxMcpCalls).toBeUndefined();
  });

  test('listing the tools runs nothing, so a sandbox in the environment does not stop it', () => {
    expect(
      run(['--mcp', 's.json', '--list-mcp-tools'], { NULLRIVET_SANDBOX: 'inspect' }).listMcpTools,
    ).toBe(true);
    expect(() => run(['--list-mcp-tools'])).toThrow(
      '--list-mcp-tools needs --mcp <file>, whose servers it lists',
    );
  });
});

describe('usage errors', () => {
  const message = (argv: string[]): string => {
    try {
      parseCli(argv, {}, '/tmp');
    } catch (error) {
      if (error instanceof UsageError) return error.message;
      throw error;
    }
    throw new Error(`${argv.join(' ')} was accepted`);
  };

  test('name the option that parseArgs refused, in the wording of the other usage errors', () => {
    expect(message(['--sanbox', 'inspect', 'go'])).toBe(
      "unknown option --sanbox; a prompt that starts with '-' goes after --",
    );
    expect(message(['-x', 'go'])).toBe(
      "unknown option -x; a prompt that starts with '-' goes after --",
    );
    expect(message(['--model'])).toBe('--model needs a value');
    expect(message(['-m'])).toBe('--model needs a value');
    expect(message(['--json=1', 'go'])).toBe('--json takes no value');
    expect(message(['--session', '--json', 'go'])).toBe(
      "--session needs a value; one that starts with '-' is given as --session=<value>",
    );
  });

  test('name an unknown option whole, whatever characters it holds', () => {
    for (const option of ['--model.x', '--sandbox:inspect', '--jsön', "--it's"]) {
      expect(message([option, 'go'])).toBe(
        `unknown option ${option}; a prompt that starts with '-' goes after --`,
      );
    }
  });

  test('name an unknown short option of a group with its dash', () => {
    expect(message(['-jm', 'x/y', 'go'])).toStartWith('unknown option -j;');
  });

  // A short option followed by `=` takes the `=` as part of its value.
  test('give the value of a short option that starts with a dash by the long name', () => {
    expect(message(['-C', '-build', 'go'])).toBe(
      "--cwd needs a value; one that starts with '-' is given as --cwd=<value>",
    );
    expect(parseCli(['--cwd=-build', 'go'], {}, '/tmp').cwd).toBe('-build');
  });

  test('say that --daemon is the first argument, followed by its file', () => {
    const usage = 'nullrivet --daemon <config.json> [--check | --test-notifications]';
    expect(message(['--json', '--daemon', 'd.json'])).toBe(
      `--daemon must be the first argument: ${usage}`,
    );
    expect(message(['--daemon=d.json'])).toBe(
      `--daemon takes its file as the next argument: ${usage}`,
    );
    // Not when --daemon is the value an option is missing, or a word of the prompt.
    expect(message(['--session', '--daemon'])).toStartWith('--session needs a value');
    expect(parseCli(['--', '--daemon'], {}, '/tmp').prompt).toBe('--daemon');
    expect(parseCli(['explain the --daemon flag'], {}, '/tmp').prompt).toBe(
      'explain the --daemon flag',
    );
  });
});
