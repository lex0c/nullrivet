import { afterEach, describe, expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { chmodSync, linkSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadPolicy, type PolicyUsers, parsePolicy } from '../../src/response/policy.ts';

const UIDS: Record<string, number> = {
  root: 0,
  secops: 1001,
  alice: 1002,
  broker: 990,
  nobody: 65_534,
};
const users: PolicyUsers = {
  uidOf: (name) => UIDS[name] ?? null,
  ownUid: 990,
  overflowUid: 65_534,
};

const der = (): string =>
  generateKeyPairSync('ed25519')
    .publicKey.export({ format: 'der', type: 'spki' })
    .toString('base64');
const KEY = der();

const POLICY = {
  v: 1,
  adapter: 'nftables',
  asset: 'vm01',
  clients: [{ user: 'secops' }],
  admins: [{ user: 'root' }, { user: 'alice' }],
  issuers: {
    'suricata-vm01': {
      sources: ['suricata'],
      keys: { 'suricata-2026-12': KEY },
      detections: ['1000001:1'],
    },
  },
  actions: {
    'firewall.block_ip': {
      mode: 'approval',
      scope: 'host',
      maxSeconds: 1800,
      minSeverity: 'high',
      maxEventAgeSeconds: 900,
      perHour: 20,
      maxActive: 100,
      allowRenewal: false,
      cooldownSeconds: 3600,
      maxBlockedSecondsPerAddressPerDay: 1800,
      protected: ['10.0.0.0/8', '198.51.100.10'],
    },
  },
};

const AUTOMATIC = {
  detections: { 'suricata-vm01': ['1000001:1'] },
  minSeverity: 'critical',
  maxEventAgeSeconds: 120,
  maxSeconds: 300,
  maxActive: 5,
  perHour: 10,
  protected: ['192.0.2.53'],
  breaker: { maxRequests: 15, windowSeconds: 600, maxFailures: 3 },
};

type Policy = typeof POLICY;
const errorOf = (change: (policy: Policy) => unknown): string | null => {
  const result = parsePolicy(JSON.stringify(change(structuredClone(POLICY))), users);
  return result.ok ? null : result.error;
};
const action = (policy: Policy) => policy.actions['firewall.block_ip'] as Record<string, unknown>;
const automatic = (
  policy: Policy,
  change: (automatic: Record<string, unknown>) => void = () => {},
  mode = 'automatic',
): Policy => {
  const block: Record<string, unknown> = structuredClone(AUTOMATIC);
  change(block);
  action(policy).mode = mode;
  action(policy).automatic = block;
  return policy;
};

describe('parsePolicy', () => {
  test('reads the users, the issuers with their keys, and the limits of each action', () => {
    const result = parsePolicy(JSON.stringify(POLICY), users);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const policy = result.value;
    expect(policy.adapter).toBe('nftables');
    expect(policy.asset).toBe('vm01');
    expect(policy.clients).toEqual([{ user: 'secops', uid: 1001 }]);
    expect(policy.admins).toEqual([
      { user: 'root', uid: 0 },
      { user: 'alice', uid: 1002 },
    ]);
    expect(policy.issuers.get('suricata-vm01')).toEqual({
      sources: ['suricata'],
      detections: ['1000001:1'],
    });
    expect(policy.keys.get('suricata-2026-12')?.issuer).toBe('suricata-vm01');
    expect(policy.actions['firewall.block_ip']).toMatchObject({
      mode: 'approval',
      scope: 'host',
      maxSeconds: 1800,
      minSeverity: 'high',
      protected: [
        { family: 4, address: '10.0.0.0', prefix: 8 },
        { family: 4, address: '198.51.100.10', prefix: 32 },
      ],
    });
  });

  test.each([
    ['an unknown field', (p: Policy) => ({ ...p, extra: 1 }), 'the policy: unknown field "extra"'],
    ['another version', (p: Policy) => ({ ...p, v: 2 }), 'v: must be 1'],
    [
      'no adapter',
      ({ adapter: _, ...p }: Policy) => p,
      'adapter: must be "nftables", which blocks, or "dry-run", which changes nothing',
    ],
    [
      'an adapter the broker does not know',
      (p: Policy) => ({ ...p, adapter: 'iptables' }),
      'adapter: must be "nftables", which blocks, or "dry-run", which changes nothing',
    ],
    [
      'root as a client',
      (p: Policy) => ({ ...p, clients: [{ user: 'root' }] }),
      'clients[0].user: is root; a client runs as a user without privileges',
    ],
    [
      "the broker's own user",
      (p: Policy) => ({ ...p, admins: [{ user: 'broker' }] }),
      "admins[0].user: is the broker's own user",
    ],
    [
      'the overflow user',
      (p: Policy) => ({ ...p, clients: [{ user: 'nobody' }] }),
      'clients[0].user: is the overflow user, which the kernel gives the processes of other user namespaces',
    ],
    [
      'a user that does not exist',
      (p: Policy) => ({ ...p, clients: [{ user: 'mallory' }] }),
      'clients[0].user: names no user: mallory',
    ],
    [
      'a client that is an administrator too',
      (p: Policy) => ({ ...p, admins: [{ user: 'secops' }] }),
      'admins: names secops, a client too: a client may not approve its own requests',
    ],
    [
      'a user listed twice',
      (p: Policy) => ({ ...p, admins: [{ user: 'alice' }, { user: 'alice' }] }),
      'admins: repeats 1002',
    ],
    ['no client', (p: Policy) => ({ ...p, clients: [] }), 'clients: must list 1 to 16 entries'],
    [
      'a key that is not Ed25519',
      (p: Policy) => {
        p.issuers['suricata-vm01'].keys['suricata-2026-12'] = generateKeyPairSync('x25519')
          .publicKey.export({ format: 'der', type: 'spki' })
          .toString('base64');
        return p;
      },
      'issuers.suricata-vm01.keys.suricata-2026-12: must be an Ed25519 key, not x25519',
    ],
    [
      'a key id two issuers share',
      (p: Policy) => ({
        ...p,
        issuers: {
          ...p.issuers,
          'wazuh-vm01': {
            sources: ['wazuh'],
            keys: { 'suricata-2026-12': der() },
            detections: ['5710'],
          },
        },
      }),
      'issuers.wazuh-vm01.keys.suricata-2026-12: is a key id of the issuer suricata-vm01 too',
    ],
    [
      'an issuer without detections',
      (p: Policy) => {
        (p.issuers['suricata-vm01'] as { detections: string[] }).detections = [];
        return p;
      },
      'issuers.suricata-vm01.detections: must list 1 to 1024 entries',
    ],
    [
      'a mode the broker does not know',
      (p: Policy) => {
        action(p).mode = 'manual';
        return p;
      },
      'actions.firewall.block_ip.mode: must be "approval" or "automatic"',
    ],
    [
      'the automatic mode without its policy',
      (p: Policy) => {
        action(p).mode = 'automatic';
        return p;
      },
      'actions.firewall.block_ip.automatic: is required in the automatic mode',
    ],
    [
      'an automatic policy in the approval mode, out of its shadow',
      (p: Policy) => automatic(p, () => {}, 'approval'),
      'actions.firewall.block_ip.automatic: is of the automatic mode, or of the approval mode with "shadow": true, which evaluates it and approves nothing',
    ],
    [
      'a shadow in the automatic mode',
      (p: Policy) => automatic(p, (a) => Object.assign(a, { shadow: true })),
      'actions.firewall.block_ip.automatic.shadow: is of the approval mode: the automatic mode approves what it evaluates',
    ],
    [
      'an automatic detection the issuer does not list',
      (p: Policy) =>
        automatic(p, (a) => Object.assign(a, { detections: { 'suricata-vm01': ['2'] } })),
      'actions.firewall.block_ip.automatic.detections.suricata-vm01[0]: must be one of the detections of the issuer suricata-vm01',
    ],
    [
      'an automatic issuer the policy does not name',
      (p: Policy) =>
        automatic(p, (a) => Object.assign(a, { detections: { other: ['1000001:1'] } })),
      'actions.firewall.block_ip.automatic.detections.other: names no issuer of the policy',
    ],
    [
      'no automatic detection',
      (p: Policy) => automatic(p, (a) => Object.assign(a, { detections: {} })),
      'actions.firewall.block_ip.automatic.detections: must name one or more issuers',
    ],
    [
      'an automatic severity below that of the action',
      (p: Policy) => automatic(p, (a) => Object.assign(a, { minSeverity: 'medium' })),
      "actions.firewall.block_ip.automatic.minSeverity: must be high or graver, as the action's",
    ],
    [
      'automatic responses longer than those of the action',
      (p: Policy) => automatic(p, (a) => Object.assign(a, { maxSeconds: 3600 })),
      'actions.firewall.block_ip.automatic.maxSeconds: must be an integer from 60 to 1800',
    ],
    [
      'more automatic responses in force than the action allows',
      (p: Policy) => automatic(p, (a) => Object.assign(a, { maxActive: 101 })),
      'actions.firewall.block_ip.automatic.maxActive: must be an integer from 1 to 100',
    ],
    [
      'more automatic responses an hour than the action allows',
      (p: Policy) => automatic(p, (a) => Object.assign(a, { perHour: 21 })),
      'actions.firewall.block_ip.automatic.perHour: must be an integer from 1 to 20',
    ],
    [
      'older automatic evidence than the action takes',
      (p: Policy) => automatic(p, (a) => Object.assign(a, { maxEventAgeSeconds: 901 })),
      'actions.firewall.block_ip.automatic.maxEventAgeSeconds: must be an integer from 10 to 900',
    ],
    [
      'a fallback the broker does not know',
      (p: Policy) => automatic(p, (a) => Object.assign(a, { fallback: 'allow' })),
      'actions.firewall.block_ip.automatic.fallback: must be "approval" or "refuse"',
    ],
    [
      'no breaker',
      (p: Policy) => automatic(p, (a) => delete a.breaker),
      'actions.firewall.block_ip.automatic.breaker: is required',
    ],
    [
      'a breaker that takes as many requests as the action',
      (p: Policy) =>
        automatic(p, (a) =>
          Object.assign(a, { breaker: { ...AUTOMATIC.breaker, maxRequests: 20 } }),
        ),
      "actions.firewall.block_ip.automatic.breaker.maxRequests: must be less than the action's perHour, 20, which refuses the requests past it before the breaker counts them",
    ],
    [
      'a breaker that never trips on failures',
      (p: Policy) =>
        automatic(p, (a) =>
          Object.assign(a, { breaker: { ...AUTOMATIC.breaker, maxFailures: 0 } }),
        ),
      'actions.firewall.block_ip.automatic.breaker.maxFailures: must be an integer from 1 to 100',
    ],
    [
      'another scope',
      (p: Policy) => {
        action(p).scope = 'network';
        return p;
      },
      'actions.firewall.block_ip.scope: must be "host"',
    ],
    [
      'renewals',
      (p: Policy) => {
        action(p).allowRenewal = true;
        return p;
      },
      'actions.firewall.block_ip.allowRenewal: must be false: a response in force is never extended',
    ],
    [
      'a duration past a day',
      (p: Policy) => {
        action(p).maxSeconds = 86_401;
        return p;
      },
      'actions.firewall.block_ip.maxSeconds: must be an integer from 60 to 86400',
    ],
    [
      'a duration longer than an address may be blocked in a day',
      (p: Policy) => {
        action(p).maxSeconds = 3600;
        return p;
      },
      'actions.firewall.block_ip.maxSeconds: is 3600, more than maxBlockedSecondsPerAddressPerDay, 1800: every request that long would be refused',
    ],
    [
      'a private range allowed that is not private',
      (p: Policy) => {
        action(p).allowedPrivate = ['10.1.0.0/16', '203.0.113.0/24'];
        return p;
      },
      'actions.firewall.block_ip.allowedPrivate[1]: must lie in a private range: 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 100.64.0.0/10 or fc00::/7',
    ],
    [
      'a private range allowed wider than the private one',
      (p: Policy) => {
        action(p).allowedPrivate = ['10.0.0.0/7'];
        return p;
      },
      'actions.firewall.block_ip.allowedPrivate[0]: must lie in a private range: 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 100.64.0.0/10 or fc00::/7',
    ],
    [
      'a range written with host bits',
      (p: Policy) => {
        action(p).protected = ['10.0.0.5/8'];
        return p;
      },
      'actions.firewall.block_ip.protected[0]: must be an address, or a range as address/prefix whose address is its first',
    ],
    [
      'an action the broker does not know',
      (p: Policy) => ({ ...p, actions: { ...p.actions, 'host.isolate': {} } }),
      'actions: unknown action "host.isolate"',
    ],
    [
      'no action',
      (p: Policy) => ({ ...p, actions: {} }),
      'actions: must allow at least one action',
    ],
  ])('refuses %s', (_name, change, error) => {
    expect(errorOf(change)).toBe(error);
  });

  test('refuses a field given twice, whichever value a reader would keep', () => {
    const text = JSON.stringify(POLICY).replace('"asset":"vm01"', '"asset":"vm01","asset":"vm02"');
    expect(parsePolicy(text, users)).toEqual({
      ok: false,
      error: 'the field "asset" appears twice in one object',
    });
  });

  test('reads an automatic policy, narrower than the action, and the hash of the text', () => {
    const text = JSON.stringify(automatic(structuredClone(POLICY)));
    const result = parsePolicy(text, users);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const block = result.value.actions['firewall.block_ip'];
    expect(block?.mode).toBe('automatic');
    expect(block?.automatic).toEqual({
      shadow: false,
      detections: new Map([['suricata-vm01', ['1000001:1']]]),
      minSeverity: 'critical',
      maxEventAgeSeconds: 120,
      maxSeconds: 300,
      maxActive: 5,
      perHour: 10,
      protected: [{ family: 4, address: '192.0.2.53', prefix: 32 }],
      fallback: 'approval',
      breaker: { maxRequests: 15, windowSeconds: 600, maxFailures: 3 },
    });
    expect(result.value.hash).toMatch(/^sha256:[0-9a-f]{64}$/);
    const other = parsePolicy(text.replace('"perHour":10', '"perHour":9'), users);
    expect(other.ok && other.value.hash).not.toBe(result.value.hash);
  });

  test('reads the shadow of an automatic policy in the approval mode', () => {
    const result = parsePolicy(
      JSON.stringify(
        automatic(structuredClone(POLICY), (a) => Object.assign(a, { shadow: true }), 'approval'),
      ),
      users,
    );
    expect(result.ok && result.value.actions['firewall.block_ip']).toMatchObject({
      mode: 'approval',
      automatic: { shadow: true },
    });
  });

  test('takes a policy without renewals stated, and without protected ranges', () => {
    expect(
      errorOf((p) => {
        delete action(p).allowRenewal;
        delete action(p).protected;
        return p;
      }),
    ).toBeNull();
  });
});

describe('parsePolicy of a freeze', () => {
  const FREEZE = {
    mode: 'approval',
    scope: 'host',
    maxSeconds: 120,
    minSeverity: 'high',
    maxEventAgeSeconds: 60,
    perHour: 5,
    maxActive: 2,
    allowRenewal: false,
    cooldownSeconds: 300,
    maxFrozenSecondsPerUnitPerDay: 600,
    allowedUnits: ['web.service', 'batch-worker.service'],
  };
  const withFreeze = (change: (freeze: Record<string, unknown>) => void = () => {}) => {
    const policy = structuredClone(POLICY) as Policy & { actions: Record<string, unknown> };
    const freeze: Record<string, unknown> = structuredClone(FREEZE);
    change(freeze);
    policy.actions['systemd.freeze_unit'] = freeze;
    // A Falco rule is named with spaces.
    policy.issuers['suricata-vm01'].detections.push('Crypto miner launched');
    return parsePolicy(JSON.stringify(policy), users);
  };

  // The shadow of an automatic policy, narrower than the action's.
  const SHADOW = {
    shadow: true,
    detections: { 'suricata-vm01': ['Crypto miner launched'] },
    minSeverity: 'critical',
    maxEventAgeSeconds: 30,
    maxSeconds: 60,
    maxActive: 1,
    perHour: 3,
    allowedUnits: ['batch-worker.service'],
    breaker: { maxRequests: 4, windowSeconds: 600, maxFailures: 1 },
  };

  test('reads an automatic policy in its shadow, of the units it lists alone', () => {
    const result = withFreeze((f) => {
      f.automatic = SHADOW;
    });
    expect(result.ok && result.value.actions['systemd.freeze_unit']).toMatchObject({
      mode: 'approval',
      automatic: {
        shadow: true,
        detections: new Map([['suricata-vm01', ['Crypto miner launched']]]),
        minSeverity: 'critical',
        maxEventAgeSeconds: 30,
        maxSeconds: 60,
        maxActive: 1,
        perHour: 3,
        fallback: 'approval',
        allowedUnits: ['batch-worker.service'],
        breaker: { maxRequests: 4, windowSeconds: 600, maxFailures: 1 },
      },
    });
  });

  test('reads the units it may fall on, and a detection named with spaces', () => {
    const result = withFreeze();
    expect(result.ok && result.value.actions['systemd.freeze_unit']).toEqual({
      mode: 'approval',
      scope: 'host',
      maxSeconds: 120,
      minSeverity: 'high',
      maxEventAgeSeconds: 60,
      perHour: 5,
      maxActive: 2,
      cooldownSeconds: 300,
      maxSecondsPerTargetPerDay: 600,
      allowedUnits: ['web.service', 'batch-worker.service'],
    });
    expect(result.ok && result.value.issuers.get('suricata-vm01')?.detections).toContain(
      'Crypto miner launched',
    );
  });

  const at = 'actions.systemd.freeze_unit';
  test.each([
    [
      'the automatic mode',
      (f: Record<string, unknown>) => {
        f.mode = 'automatic';
        f.automatic = {};
      },
      `${at}.mode: must be "approval": a freeze is approved by an administrator alone`,
    ],
    [
      'an automatic policy out of its shadow',
      (f: Record<string, unknown>) => {
        f.automatic = { ...SHADOW, shadow: false };
      },
      `${at}.automatic.shadow: must be true: a freeze takes an automatic policy in the shadow alone, which approves nothing`,
    ],
    [
      'an automatic policy that does not say it is a shadow',
      (f: Record<string, unknown>) => {
        const { shadow: _, ...rest } = SHADOW;
        f.automatic = rest;
      },
      `${at}.automatic.shadow: must be true: a freeze takes an automatic policy in the shadow alone, which approves nothing`,
    ],
    [
      'an automatic policy that is no object',
      (f: Record<string, unknown>) => {
        f.automatic = true;
      },
      `${at}.automatic: must be an object`,
    ],
    [
      'a shadow with no units of its own',
      (f: Record<string, unknown>) => {
        const { allowedUnits: _, ...rest } = SHADOW;
        f.automatic = rest;
      },
      `${at}.automatic.allowedUnits: is required`,
    ],
    [
      "a shadow's unit the action does not list",
      (f: Record<string, unknown>) => {
        f.automatic = { ...SHADOW, allowedUnits: ['batch-worker.service', 'report.service'] };
      },
      `${at}.automatic.allowedUnits[1]: must be one of the action's allowedUnits`,
    ],
    [
      "a shadow's unit twice",
      (f: Record<string, unknown>) => {
        f.automatic = {
          ...SHADOW,
          allowedUnits: ['batch-worker.service', 'batch-worker.service'],
        };
      },
      `${at}.automatic.allowedUnits: repeats batch-worker.service`,
    ],
    [
      'more freezes of the shadow at once than its units',
      (f: Record<string, unknown>) => {
        f.automatic = { ...SHADOW, maxActive: 2 };
      },
      `${at}.automatic.maxActive: is 2, more than the 1 units of its allowedUnits`,
    ],
    [
      'a shadow that would refuse what it declines',
      (f: Record<string, unknown>) => {
        f.automatic = { ...SHADOW, fallback: 'refuse' };
      },
      `${at}.automatic.fallback: must be "approval": a freeze the policy declines waits for an administrator`,
    ],
    [
      "a shadow with a block's protected ranges",
      (f: Record<string, unknown>) => {
        f.automatic = { ...SHADOW, protected: ['192.0.2.1'] };
      },
      `${at}.automatic: unknown field "protected"`,
    ],
    [
      'a shadow longer than the action',
      (f: Record<string, unknown>) => {
        f.automatic = { ...SHADOW, maxSeconds: 300 };
      },
      `${at}.automatic.maxSeconds: must be an integer from 60 to 120`,
    ],
    [
      'no unit',
      (f: Record<string, unknown>) => {
        f.allowedUnits = [];
      },
      `${at}.allowedUnits: must list 1 to 256 entries`,
    ],
    [
      'a pattern',
      (f: Record<string, unknown>) => {
        f.allowedUnits = ['web*.service'];
      },
      `${at}.allowedUnits[0]: must be the exact name of a service, as web.service or worker@1.service`,
    ],
    [
      'a scope',
      (f: Record<string, unknown>) => {
        f.allowedUnits = ['session-4.scope'];
      },
      `${at}.allowedUnits[0]: must be the exact name of a service, as web.service or worker@1.service`,
    ],
    [
      'a unit whose freeze cuts the host off',
      (f: Record<string, unknown>) => {
        f.allowedUnits = ['web.service', 'sshd.service'];
      },
      `${at}.allowedUnits[1]: is sshd.service, which is never frozen`,
    ],
    [
      "the broker's own unit",
      (f: Record<string, unknown>) => {
        f.allowedUnits = ['nullrivet-response-executor.service'];
      },
      `${at}.allowedUnits[0]: is nullrivet-response-executor.service, which is never frozen`,
    ],
    [
      'a unit twice',
      (f: Record<string, unknown>) => {
        f.allowedUnits = ['web.service', 'web.service'];
      },
      `${at}.allowedUnits: repeats web.service`,
    ],
    [
      'more freezes at once than units',
      (f: Record<string, unknown>) => {
        f.maxActive = 3;
      },
      `${at}.maxActive: is 3, more than the 2 units of allowedUnits`,
    ],
    [
      "a block's daily limit",
      (f: Record<string, unknown>) => {
        f.maxBlockedSecondsPerAddressPerDay = 600;
      },
      `${at}: unknown field "maxBlockedSecondsPerAddressPerDay"`,
    ],
    [
      'no daily limit',
      (f: Record<string, unknown>) => {
        delete f.maxFrozenSecondsPerUnitPerDay;
      },
      `${at}.maxFrozenSecondsPerUnitPerDay: must be an integer from 60 to 86400`,
    ],
  ])('refuses %s', (_name, change, error) => {
    const result = withFreeze(change);
    expect(result.ok ? 'accepted' : result.error).toBe(error);
  });
});

describe('loadPolicy', () => {
  let directory = '';
  afterEach(() => {
    if (directory !== '') rmSync(directory, { recursive: true, force: true });
  });
  const own = process.getuid?.() ?? 0;

  test('reads a file of its owner that no one else can write', async () => {
    directory = mkdtempSync(join(tmpdir(), 'policy-'));
    const path = join(directory, 'policy.json');
    writeFileSync(path, JSON.stringify(POLICY), { mode: 0o640 });
    const result = await loadPolicy(path, own, users);
    expect(result.ok).toBe(true);
    expect((await loadPolicy(path, own + 1, users)).ok).toBe(false);
  });

  test('refuses a file its group can write, a link, or a second name', async () => {
    directory = mkdtempSync(join(tmpdir(), 'policy-'));
    const path = join(directory, 'policy.json');
    writeFileSync(path, JSON.stringify(POLICY), { mode: 0o640 });
    chmodSync(path, 0o660);
    expect(await loadPolicy(path, own, users)).toEqual({
      ok: false,
      error: `the policy ${path} can be written by its group or by others`,
    });
    chmodSync(path, 0o640);
    const link = join(directory, 'link.json');
    symlinkSync(path, link);
    expect((await loadPolicy(link, own, users)).ok).toBe(false);
    linkSync(path, join(directory, 'second.json'));
    expect(await loadPolicy(path, own, users)).toEqual({
      ok: false,
      error: `the policy ${path} has more than one link`,
    });
  });
});
