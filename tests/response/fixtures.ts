import { dlopen, FFIType } from 'bun:ffi';
import { generateKeyPairSync, type KeyObject, randomUUID, sign } from 'node:crypto';
import { closeSync, openSync, readdirSync, readlinkSync, realpathSync } from 'node:fs';
import { ATTESTATION_SIGNING_PREFIX } from '../../src/response/evidence.ts';
import { type BrokerPolicy, type PolicyUsers, parsePolicy } from '../../src/response/policy.ts';

// A policy, a producer's key, and the requests and evidence of the broker's tests.

// Makes every later write of the file this process holds open at `path` fail, as a full disk
// does: its descriptor is pointed at /dev/full, whose writes fail with ENOSPC.
export const failWrites = (path: string): void => {
  const target = realpathSync(path);
  const fd = readdirSync('/proc/self/fd')
    .map(Number)
    .find((candidate) => {
      try {
        return readlinkSync(`/proc/self/fd/${candidate}`) === target;
      } catch {
        return false;
      }
    });
  if (fd === undefined) throw new Error(`${path} is not open`);
  const full = openSync('/dev/full', 'w');
  const libc = dlopen('libc.so.6', {
    dup2: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  });
  try {
    if (libc.symbols.dup2(full, fd) !== fd) throw new Error(`dup2 failed for ${path}`);
  } finally {
    closeSync(full);
    libc.close();
  }
};

export const T0 = Date.parse('2026-12-07T13:00:00Z');
export const producer = generateKeyPairSync('ed25519');
export const stranger = generateKeyPairSync('ed25519');
export const CLIENT = { uid: 1001, user: 'secops' };
export const ADMIN = { uid: 0, user: 'root' };

export const ACTION = {
  mode: 'approval',
  scope: 'host',
  maxSeconds: 1800,
  minSeverity: 'high',
  maxEventAgeSeconds: 900,
  perHour: 20,
  maxActive: 100,
  cooldownSeconds: 3600,
  maxBlockedSecondsPerAddressPerDay: 1800,
  protected: ['198.51.100.0/24'],
};

export const POLICY_USERS: PolicyUsers = {
  uidOf: (name) => ({ secops: 1001, other: 1003, root: 0 })[name] ?? null,
  ownUid: 990,
  overflowUid: 65_534,
};

// The policy's document, as an operator writes it.
export const policyDocument = (
  action: Record<string, unknown> = {},
  detections = ['1000001:1'],
  users: { clients: string[]; admins: string[] } = { clients: ['secops'], admins: ['root'] },
) => ({
  v: 1,
  asset: 'vm01',
  clients: users.clients.map((user) => ({ user })),
  admins: users.admins.map((user) => ({ user })),
  issuers: {
    'suricata-vm01': {
      sources: ['suricata'],
      keys: {
        'suricata-2026-12': producer.publicKey
          .export({ format: 'der', type: 'spki' })
          .toString('base64'),
      },
      detections,
    },
  },
  actions: { 'firewall.block_ip': { ...ACTION, ...action } },
});

export const policyOf = (
  action: Record<string, unknown> = {},
  detections = ['1000001:1'],
  users?: { clients: string[]; admins: string[] },
): BrokerPolicy => {
  const result = parsePolicy(
    JSON.stringify(policyDocument(action, detections, users)),
    POLICY_USERS,
  );
  if (!result.ok) throw new Error(result.error);
  return result.value;
};

export const claims = (over: Record<string, unknown> = {}) => ({
  issuer: 'suricata-vm01',
  sensor: 'run-1',
  asset: 'vm01',
  source: 'suricata',
  severity: 'high',
  role: 'inbound-source',
  address: '203.0.113.77',
  rule: '1000001:1',
  flow: '1',
  observedAt: new Date(T0).toISOString(),
  ...over,
});

export const evidence = (
  over: Record<string, unknown> = {},
  key: KeyObject = producer.privateKey,
  keyId = 'suricata-2026-12',
) => {
  const payload = JSON.stringify(claims(over));
  return {
    v: 1,
    payload: Buffer.from(payload).toString('base64url'),
    keyId,
    signature: sign(
      null,
      Buffer.concat([Buffer.from(ATTESTATION_SIGNING_PREFIX), Buffer.from(payload)]),
      key,
    ).toString('base64url'),
  };
};

export const request = (
  over: Record<string, unknown> = {},
  given: Record<string, unknown> = evidence(),
): Record<string, unknown> => ({
  v: 1,
  type: 'request',
  id: randomUUID(),
  action: 'firewall.block_ip',
  address: '203.0.113.77',
  seconds: 900,
  rule: 'inbound',
  session: '1a2b3c4d5e6f',
  finding: 1,
  rationale: 'Path traversal from this address.',
  evidence: given,
  ...over,
});
