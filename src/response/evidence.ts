import { repeatedKey } from '../json-keys.ts';
import { FINDING_SEVERITIES, type FindingSeverity } from '../tools/report-finding.ts';
import { utcTime } from '../utc-time.ts';
import { parseAddress } from './address.ts';

// An attestation is what a shim states that its sensor observed: a fact a containment may rest on,
// such as the address that opened a connection to a host, or the process a detection fired on. The
// model may name only a target an attestation holds; it never decides what an address or a process
// did.
//
// The claims travel as the exact bytes the shim wrote, in base64url, so that a signature over them
// needs no canonical form of JSON, which a shim written in shell could not produce: whoever checks
// the signature checks those bytes, then reads them. A key id and an Ed25519 signature may come
// with the claims. This module reads their form; the daemon and the response broker read it alike,
// and the broker checks the signature against the keys its own policy trusts.

export const ATTESTATION_ROLES = ['inbound-source', 'process'] as const;
export type AttestationRole = (typeof ATTESTATION_ROLES)[number];

// What a signature covers: this text, then the payload's bytes. The text keeps a signature made
// with the same key for another purpose from being taken for an attestation, and names the
// version of the claims it was made for.
export const ATTESTATION_SIGNING_PREFIX = 'nullrivet.attestation.v1\n';

interface CommonClaims {
  issuer: string;
  // The sensor's run, which changes when the sensor restarts: a sensor's flow ids repeat across its
  // runs, so the run and the flow together name one flow.
  sensor: string;
  // The host the observation was about, which a containment may act on.
  asset: string;
  source: string;
  severity: FindingSeverity;
  // The sensor's rule that raised the event, such as a signature's id and revision, or the name of
  // a detection rule.
  rule: string;
  // In milliseconds since the epoch.
  observedAt: number;
}

// The remote end of a connection the asset accepted, seen in both directions.
export interface InboundSourceClaims extends CommonClaims {
  role: 'inbound-source';
  // As parseNetwork writes it.
  address: string;
  flow: string;
}

// A process the sensor's rule fired on, and the systemd unit it ran in, as the shim found them
// when it signed: the process was still the one the sensor observed, and still in that unit. A
// containment falls on the unit; the process is its evidence. Numbers of 64 bits are decimal text,
// as a JSON number past 2^53 is not read exactly.
export interface ProcessClaims extends CommonClaims {
  role: 'process';
  // The boot the process ran in, as /proc/sys/kernel/random/boot_id gives it: a pid and a start
  // time name one process within one boot only.
  bootId: string;
  pid: number;
  // When the process started, in clock ticks since boot, as the 22nd field of /proc/<pid>/stat
  // gives it: with the boot and the pid, what names the process.
  starttime: string;
  // When the process started by the sensor's clock, in nanoseconds since the epoch, as the sensor
  // gave it: kept to audit the shim's check of it against starttime, not to name the process.
  startedAt: string;
  // Its effective user: of a process that runs a set-user-ID program, the program's owner.
  uid: number;
  // The executable the sensor observed it run: its path, inode and status change time, in
  // nanoseconds since the epoch. An inode is unique within one filesystem only, and the process
  // may run another image since, by execve: these say what the sensor saw.
  exe: string;
  exeIno: string;
  exeCtime: string;
  // The unit and its run, as systemd named them, and the inode of the unit's cgroup.
  unit: string;
  invocationId: string;
  cgroupId: string;
}

export type AttestationClaims = InboundSourceClaims | ProcessClaims;

// An attestation as its producer wrote it: the payload's text, and the key and signature that may
// come with it. A verifier checks the signature over these bytes, not over the claims read from
// them.
export interface SignedAttestation {
  payload: string;
  keyId?: string;
  signature?: string;
}

const FIELDS = ['v', 'payload', 'keyId', 'signature'];
const COMMON_CLAIMS = [
  'issuer',
  'sensor',
  'asset',
  'source',
  'severity',
  'role',
  'rule',
  'observedAt',
];
const ROLE_CLAIMS: Record<AttestationRole, readonly string[]> = {
  'inbound-source': ['address', 'flow'],
  process: [
    'bootId',
    'pid',
    'starttime',
    'startedAt',
    'uid',
    'exe',
    'exeIno',
    'exeCtime',
    'unit',
    'invocationId',
    'cgroupId',
  ],
};
const MAX_PAYLOAD_BYTES = 4096;
export const SIGNATURE_BYTES = 64;
// Names an operator gives: an issuer, a host.
export const ATTESTED_NAME = /^[a-z0-9][a-z0-9._-]{0,127}$/;
// The source of an event, which routes it to the rules that take it.
export const SOURCE = /^[a-z0-9._-]{1,64}$/;
// Identifiers a sensor or a key store gives.
export const TOKEN = /^[A-Za-z0-9._:-]{1,128}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
// The name of a detection rule, which may hold spaces, as a sensor's rule names do.
export const RULE_NAME = /^[\x21-\x7e](?:[\x20-\x7e]{0,126}[\x21-\x7e])?$/;
export const BOOT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const INVOCATION_ID = /^[0-9a-f]{32}$/;
// A systemd service or scope, as systemd names it: a template's instance included, escapes as
// systemd writes them.
export const UNIT_NAME = /^[A-Za-z0-9:_.\\-]+(?:@[A-Za-z0-9:_.\\-]*)?\.(?:service|scope)$/;
export const MAX_UNIT_NAME = 255;
// The highest pid Linux gives, PID_MAX_LIMIT on 64-bit systems.
export const MAX_PID = 4_194_304;
const MAX_EXE_CHARS = 1024;
const DECIMAL = /^(?:0|[1-9][0-9]{0,19})$/;
const MAX_U64 = 2n ** 64n - 1n;

export type Result<T> = { ok: true; value: T } | { ok: false; error: string };

const refused = (error: string): { ok: false; error: string } => ({ ok: false, error });

// The bytes of base64url text without padding, or null for any other text: Buffer.from skips what
// it cannot read, and two texts that decode alike would be two forms of one signed payload.
export const decodedBase64url = (text: unknown): Buffer | null => {
  if (typeof text !== 'string' || !BASE64URL.test(text)) return null;
  const bytes = Buffer.from(text, 'base64url');
  return bytes.toString('base64url') === text ? bytes : null;
};

// Reads the envelope of an attestation, `{v, payload, keyId?, signature?}`: the payload's bytes,
// and the envelope as it was written. The signature's form is checked, not the signature.
export const readSignedAttestation = (
  value: unknown,
): Result<{ signed: SignedAttestation; payload: Buffer }> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return refused('attestation must be an object');
  }
  const fields = value as Record<string, unknown>;
  const unknown = Object.keys(fields).find((key) => !FIELDS.includes(key));
  if (unknown !== undefined) return refused(`unknown attestation field ${JSON.stringify(unknown)}`);
  if (fields.v !== 1) return refused('attestation v must be 1');
  const payload = decodedBase64url(fields.payload);
  if (payload === null) return refused('attestation payload must be base64url without padding');
  if (payload.length > MAX_PAYLOAD_BYTES) {
    return refused(`attestation payload must be at most ${MAX_PAYLOAD_BYTES} bytes`);
  }
  if ((fields.keyId === undefined) !== (fields.signature === undefined)) {
    return refused('attestation keyId and signature must be given together');
  }
  if (
    fields.keyId !== undefined &&
    (typeof fields.keyId !== 'string' || !TOKEN.test(fields.keyId))
  ) {
    return refused(
      'attestation keyId must be 1 to 128 letters, digits, dots, underscores, colons or hyphens',
    );
  }
  if (
    fields.signature !== undefined &&
    decodedBase64url(fields.signature)?.length !== SIGNATURE_BYTES
  ) {
    return refused(
      `attestation signature must be ${SIGNATURE_BYTES} bytes in base64url without padding`,
    );
  }
  return {
    ok: true,
    value: {
      signed: {
        payload: fields.payload as string,
        ...(fields.keyId === undefined
          ? {}
          : { keyId: fields.keyId as string, signature: fields.signature as string }),
      },
      payload,
    },
  };
};

// Reads the claims of a payload, each of its form: what they must agree with, an event or a
// policy, is the reader's to check.
export const readClaims = (payload: Buffer): Result<AttestationClaims> => {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(payload);
  } catch {
    return refused('attestation payload is not UTF-8');
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return refused('attestation payload is not JSON');
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return refused('attestation payload is not an object');
  }
  // JSON.parse keeps the last of a repeated key; a verifier that kept the first would read
  // other claims from the same signed bytes.
  const repeated = repeatedKey(text);
  if (repeated !== null)
    return refused(`attestation claim ${JSON.stringify(repeated)} appears twice`);
  const claims = value as Record<string, unknown>;
  const role = claims.role;
  if (!(ATTESTATION_ROLES as readonly unknown[]).includes(role)) {
    return refused(`attestation role must be one of ${ATTESTATION_ROLES.join(', ')}`);
  }
  const names = [...COMMON_CLAIMS, ...ROLE_CLAIMS[role as AttestationRole]];
  const unknown = Object.keys(claims).find((key) => !names.includes(key));
  if (unknown !== undefined) {
    return refused(`unknown attestation claim ${JSON.stringify(unknown)} of the role ${role}`);
  }
  const missing = names.find((key) => !(key in claims));
  if (missing !== undefined) return refused(`attestation claim "${missing}" is required`);
  const { issuer, sensor, asset, source, severity } = claims;
  for (const [key, field] of [
    ['issuer', issuer],
    ['asset', asset],
  ] as const) {
    if (typeof field !== 'string' || !ATTESTED_NAME.test(field)) {
      return refused(
        `attestation ${key} must be 1 to 128 lower-case letters, digits, dots, underscores or hyphens`,
      );
    }
  }
  if (typeof source !== 'string' || !SOURCE.test(source)) {
    return refused(
      'attestation source must be 1 to 64 lower-case letters, digits, dots, underscores or hyphens',
    );
  }
  if (typeof sensor !== 'string' || !TOKEN.test(sensor)) {
    return refused(
      'attestation sensor must be 1 to 128 letters, digits, dots, underscores, colons or hyphens',
    );
  }
  if (!(FINDING_SEVERITIES as readonly unknown[]).includes(severity)) {
    return refused(`attestation severity must be one of ${FINDING_SEVERITIES.join(', ')}`);
  }
  const observedAt = utcTime(claims.observedAt);
  if (observedAt === null) {
    return refused('attestation observedAt must be a UTC time such as 2026-01-31T12:00:00Z');
  }
  const common = {
    issuer: issuer as string,
    sensor: sensor as string,
    asset: asset as string,
    source: source as string,
    severity: severity as FindingSeverity,
    observedAt,
  };
  return role === 'process'
    ? readProcessClaims(claims, common)
    : readInboundSourceClaims(claims, common);
};

type ReadCommon = Omit<CommonClaims, 'rule'>;

const readInboundSourceClaims = (
  claims: Record<string, unknown>,
  common: ReadCommon,
): Result<AttestationClaims> => {
  const { rule, flow, address } = claims;
  for (const [key, field] of [
    ['rule', rule],
    ['flow', flow],
  ] as const) {
    if (typeof field !== 'string' || !TOKEN.test(field)) {
      return refused(
        `attestation ${key} must be 1 to 128 letters, digits, dots, underscores, colons or hyphens`,
      );
    }
  }
  const network = parseAddress(address);
  if (!network.ok) return refused(`attestation address ${network.error}`);
  return {
    ok: true,
    value: {
      ...common,
      role: 'inbound-source',
      address: network.value,
      rule: rule as string,
      flow: flow as string,
    },
  };
};

// Whether `value` is decimal text of an unsigned 64-bit number, as the shim writes one.
export const isU64 = (value: unknown): value is string =>
  typeof value === 'string' && DECIMAL.test(value) && BigInt(value) <= MAX_U64;

const readProcessClaims = (
  claims: Record<string, unknown>,
  common: ReadCommon,
): Result<AttestationClaims> => {
  const { rule, bootId, pid, uid, exe, unit, invocationId } = claims;
  if (typeof rule !== 'string' || !RULE_NAME.test(rule)) {
    return refused(
      'attestation rule must be 1 to 128 printable ASCII characters, with no space at either end',
    );
  }
  if (typeof bootId !== 'string' || !BOOT_ID.test(bootId)) {
    return refused(
      'attestation bootId must be a boot id as /proc/sys/kernel/random/boot_id gives it',
    );
  }
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid < 1 || pid > MAX_PID) {
    return refused(`attestation pid must be an integer from 1 to ${MAX_PID}`);
  }
  if (typeof uid !== 'number' || !Number.isInteger(uid) || uid < 0 || uid > 4_294_967_294) {
    return refused('attestation uid must be an integer from 0 to 4294967294');
  }
  for (const key of ['starttime', 'startedAt', 'exeIno', 'exeCtime', 'cgroupId'] as const) {
    if (!isU64(claims[key])) {
      return refused(`attestation ${key} must be decimal text of an unsigned 64-bit number`);
    }
  }
  if (
    typeof exe !== 'string' ||
    !exe.startsWith('/') ||
    exe.length > MAX_EXE_CHARS ||
    /\p{Cc}/u.test(exe)
  ) {
    return refused(
      `attestation exe must be an absolute path of at most ${MAX_EXE_CHARS} characters, with no control character`,
    );
  }
  if (typeof unit !== 'string' || unit.length > MAX_UNIT_NAME || !UNIT_NAME.test(unit)) {
    return refused('attestation unit must be the name of a systemd service or scope');
  }
  if (typeof invocationId !== 'string' || !INVOCATION_ID.test(invocationId)) {
    return refused('attestation invocationId must be 32 lower-case hexadecimal digits');
  }
  return {
    ok: true,
    value: {
      ...common,
      role: 'process',
      rule,
      bootId,
      pid,
      starttime: claims.starttime as string,
      startedAt: claims.startedAt as string,
      uid,
      exe,
      exeIno: claims.exeIno as string,
      exeCtime: claims.exeCtime as string,
      unit,
      invocationId,
      cgroupId: claims.cgroupId as string,
    },
  };
};

// The bytes a signature of `attestation` covers.
export const signedBytes = (attestation: { payload: string }): Buffer =>
  Buffer.concat([
    Buffer.from(ATTESTATION_SIGNING_PREFIX, 'utf8'),
    Buffer.from(attestation.payload, 'base64url'),
  ]);

// What names one observation, one alert, which a containment may rest on once: the same issuer,
// sensor run, host and time, of the same flow, or of the same process and rule, whatever proposal
// or event carries it again. The time is part of it because neither a flow nor a process is
// bounded in time: one alone, forgotten once its first alert is older than every rule takes,
// would let a later alert of it rest a second containment on what was taken as used. A later
// alert is another observation, of activity that goes on.
export const attestationIdentity = (claims: AttestationClaims): string =>
  claims.role === 'process'
    ? JSON.stringify([
        claims.issuer,
        claims.sensor,
        claims.asset,
        claims.role,
        claims.bootId,
        claims.pid,
        claims.starttime,
        claims.rule,
        claims.observedAt,
      ])
    : JSON.stringify([claims.issuer, claims.sensor, claims.asset, claims.flow, claims.observedAt]);

// The target an attestation names: the address, or the unit.
export const attestedTarget = (claims: AttestationClaims): string =>
  claims.role === 'process' ? claims.unit : claims.address;
