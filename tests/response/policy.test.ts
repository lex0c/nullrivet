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

type Policy = typeof POLICY;
const errorOf = (change: (policy: Policy) => unknown): string | null => {
  const result = parsePolicy(JSON.stringify(change(structuredClone(POLICY))), users);
  return result.ok ? null : result.error;
};
const action = (policy: Policy) => policy.actions['firewall.block_ip'] as Record<string, unknown>;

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
      'the automatic mode',
      (p: Policy) => {
        action(p).mode = 'automatic';
        return p;
      },
      'actions.firewall.block_ip.mode: must be "approval": the automatic mode is not taken before the broker passes its adversarial tests',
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
