import { STDIN_MAX_BYTES } from '../cli/stdin.ts';
import { headTailSummary } from '../context/output-reduction.ts';
import { type AttestationClaims, SOURCE } from '../response/evidence.ts';
import { FINDING_SEVERITIES, type FindingSeverity } from '../tools/report-finding.ts';
import { type Attestation, attestationBytes, parseAttestation } from './attestation.ts';
import { type DaemonRule, MAX_KEY_CHARS } from './config.ts';

// One event from the daemon's input: a line of NDJSON written by the operator's shim.
// `source`, `key` and `severity` route, deduplicate and set a floor of severity; they come from the
// shim and never reach the model's instructions. Its `data` is the material, which may have been
// written by anyone, and reaches the model only as data attached to the task: it is kept only in
// the line, not as an object besides it.
export interface Envelope {
  source: string;
  key?: string;
  severity?: FindingSeverity;
  // What the producer attested, taken on the attestation socket only.
  attestation?: Attestation;
  // The line a session is given, written again from the fields read.
  line: string;
}

// Where a line was read: an input every program of this user may write to, which carries no
// attestation, or the attestation socket, from a producer authorized for `sources`.
export type EventOrigin = { producer: { uid: number; sources: ReadonlySet<string> } } | null;

// The attestation as the session reads it: the claims a proposal may rest on, without the
// encoded payload and signature, which the model has no use for, nor the boot, start time and run
// that name a process and a unit to the daemon.
const claimsForSession = (claims: AttestationClaims) => ({
  role: claims.role,
  ...(claims.role === 'process'
    ? { unit: claims.unit, pid: claims.pid, exe: claims.exe, uid: claims.uid }
    : { address: claims.address }),
  asset: claims.asset,
  rule: claims.rule,
  observedAt: new Date(claims.observedAt).toISOString(),
});

export const MAX_EVENT_LINE_BYTES = 256 * 1024;

export const severityRank = (severity: FindingSeverity): number =>
  FINDING_SEVERITIES.indexOf(severity);

// `data` is the event's material as read, for the caller to look at and let go: the envelope keeps
// it only in its line.
export const parseEnvelope = (
  line: string,
  origin: EventOrigin = null,
): { ok: true; value: Envelope; data: unknown } | { ok: false; error: string } => {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return { ok: false, error: 'not JSON' };
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ok: false, error: 'not an object' };
  }
  const fields = value as Record<string, unknown>;
  const unknown = Object.keys(fields).find(
    (key) => !['source', 'key', 'severity', 'attestation', 'data'].includes(key),
  );
  if (unknown !== undefined) return { ok: false, error: `unknown field "${unknown}"` };
  if (typeof fields.source !== 'string' || !SOURCE.test(fields.source)) {
    return {
      ok: false,
      error: 'source must be 1 to 64 lower-case letters, digits, dots, underscores or hyphens',
    };
  }
  if (
    fields.key !== undefined &&
    (typeof fields.key !== 'string' || fields.key.length === 0 || fields.key.length > MAX_KEY_CHARS)
  ) {
    return { ok: false, error: `key must be a text of 1 to ${MAX_KEY_CHARS} characters` };
  }
  if (
    fields.severity !== undefined &&
    !(FINDING_SEVERITIES as readonly unknown[]).includes(fields.severity)
  ) {
    return { ok: false, error: `severity must be one of ${FINDING_SEVERITIES.join(', ')}` };
  }
  if (!('data' in fields)) return { ok: false, error: 'data is required' };
  if (origin !== null && !origin.producer.sources.has(fields.source)) {
    return { ok: false, error: `the producer is not authorized for the source ${fields.source}` };
  }
  const severity = fields.severity as FindingSeverity | undefined;
  let attestation: Attestation | undefined;
  if (fields.attestation !== undefined) {
    if (origin === null) {
      return { ok: false, error: 'attestation is taken on the attestation socket only' };
    }
    const read = parseAttestation(fields.attestation, {
      source: fields.source,
      ...(severity === undefined ? {} : { severity }),
    });
    if (!read.ok) return read;
    attestation = read.value;
  }
  const envelope = {
    source: fields.source,
    ...(fields.key === undefined ? {} : { key: fields.key as string }),
    ...(severity === undefined ? {} : { severity }),
    ...(attestation === undefined ? {} : { attestation: claimsForSession(attestation.claims) }),
    data: fields.data,
  };
  // JSON.parse takes nesting deeper than JSON.stringify can write back, which throws.
  let written: string;
  try {
    written = JSON.stringify(envelope);
  } catch {
    return { ok: false, error: 'nested too deeply' };
  }
  const { data, attestation: _, ...fieldsKept } = envelope;
  return {
    ok: true,
    value: { ...fieldsKept, ...(attestation === undefined ? {} : { attestation }), line: written },
    data,
  };
};

// The events of one session of a rule.
export interface Batch {
  rule: DaemonRule;
  events: Envelope[];
  // The highest severity the events' shims gave, the floor of the findings' severity.
  floor?: FindingSeverity;
}

// The bytes of an event's line in a batch's input, which a rule's batch.bytes counts.
export const eventBytes = (event: Envelope): number => Buffer.byteLength(event.line) + 1;

// The bytes an event holds while it waits, and a batch with it: its line, and its attestation, which
// the line does not hold.
export const heldBytes = (event: Envelope): number =>
  eventBytes(event) + (event.attestation === undefined ? 0 : attestationBytes(event.attestation));

export const batchBytes = (batch: Batch): number =>
  batch.events.reduce((sum, event) => sum + heldBytes(event), 0);

// The room the marker of a reduced batch takes: under 64 bytes for a batch of at most 1,000 events.
const MARKER_ROOM = 256;

// The material a session is given on stdin: one line per event, reduced to the rule's bytes with
// its first and last lines kept and a marker of what was left out. `attested` holds the
// attestations of the events the task reads whole: a proposal may rest only on what the task read,
// and a reduction leaves out lines, or cuts one by its bytes. An event is told by its place in the
// text, not by its line, which two events with different attestations can share: the task reads
// neither the flow nor the sensor's run.
export const batchInput = (
  batch: Batch,
): { text: string; reduced: boolean; attested: Attestation[] } => {
  const whole = batch.events.map((event) => event.line).join('\n');
  // The text, marker included, stays within the bytes the task reads of its stdin, which would
  // otherwise cut it again where the daemon cannot tell.
  const limit = Math.min(batch.rule.batch.bytes, STDIN_MAX_BYTES);
  const summary =
    Buffer.byteLength(whole) <= limit
      ? null
      : headTailSummary(whole, { maxBytes: limit - MARKER_ROOM, headLines: 200, tailLines: 200 });
  // A reduction that tells nothing of what it kept gives no event whole.
  const kept =
    summary === null ? null : (summary.kept ?? { head: 0, tailFrom: Number.POSITIVE_INFINITY });
  let start = 0;
  const attested = batch.events.flatMap((event) => {
    const end = start + Buffer.byteLength(event.line);
    const given = kept === null || end <= kept.head || start >= kept.tailFrom;
    start = end + 1;
    return event.attestation !== undefined && given ? [event.attestation] : [];
  });
  return { text: summary?.text ?? whole, reduced: summary !== null, attested };
};

// Keys the daemon holds for deduplication, all its rules together, each holding its share. Keys
// come from events, which an attacker can multiply, so past a rule's share its oldest go first: a
// repeat of one of them is then taken again, which the hourly budget bounds.
export const MAX_HELD_KEYS = 100_000;

// Gathers the events of one rule into batches, and drops the repeated ones.
export class RuleBatcher {
  private open: { events: Envelope[]; bytes: number; since: number } | null = null;
  // Per source and key, and whether attested, in the order they were last taken: the highest
  // severity seen and until when it holds repeats back. Every key is held dedupSeconds from when it was taken, so the
  // order is also the order they expire in.
  private readonly seen = new Map<string, { rank: number; until: number }>();
  // The entry each taken event set. A key is forgotten for an event only while that entry still
  // holds it: a graver repeat, or a repeat taken after the time had passed, has set another since,
  // whose own session decides it.
  private readonly setBy = new WeakMap<Envelope, { rank: number; until: number }>();

  constructor(
    readonly rule: DaemonRule,
    private readonly maxKeys = MAX_HELD_KEYS,
  ) {}

  private idOf(event: Envelope, attested = event.attestation !== undefined): string | null {
    return this.rule.dedupSeconds === 0 || event.key === undefined
      ? null
      : `${attested ? 'attested' : 'plain'}\0${event.source}\0${event.key}`;
  }

  private rankOf(event: Envelope): number {
    return event.severity === undefined ? -1 : severityRank(event.severity);
  }

  // Whether the event repeats one taken within dedupSeconds, with the same source and key and no
  // higher severity. It changes nothing: an event is remembered once it is taken, not before, so
  // one dropped for another reason holds no repeat back. An attested event repeats only an
  // attested one: an event without an attestation may come from any program of this user, which
  // must not keep a producer's attestation from the tasks.
  isRepeat(event: Envelope, now: number): boolean {
    const ids =
      event.attestation === undefined
        ? [this.idOf(event, false), this.idOf(event, true)]
        : [this.idOf(event, true)];
    return ids.some((id) => {
      if (id === null) return false;
      const held = this.seen.get(id);
      return held !== undefined && now < held.until && this.rankOf(event) <= held.rank;
    });
  }

  // Holds the event's key back from now on, at the highest severity seen of it.
  remember(event: Envelope, now: number): void {
    const id = this.idOf(event);
    if (id === null) return;
    const held = this.seen.get(id);
    const rank =
      held !== undefined && now < held.until
        ? Math.max(this.rankOf(event), held.rank)
        : this.rankOf(event);
    // Deleted first, so the key moves to the end of the order the oldest leave by.
    this.seen.delete(id);
    const entry = { rank, until: now + this.rule.dedupSeconds * 1000 };
    this.seen.set(id, entry);
    this.setBy.set(event, entry);
    if (this.seen.size > this.maxKeys) {
      const oldest = this.seen.keys().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
  }

  // Removes the keys whose time has passed, the oldest first, and stops at the first that still
  // holds: the work is the keys removed, not the keys held.
  sweep(now: number): void {
    for (const [key, entry] of this.seen) {
      if (entry.until > now) return;
      this.seen.delete(key);
    }
  }

  // Forgets the keys of events that never reached a session, as a batch dropped from a full
  // queue, or whose session failed: their repeats must not be held back by events that were not
  // seen through.
  forget(events: readonly Envelope[]): void {
    for (const event of events) {
      const id = this.idOf(event);
      const entry = this.setBy.get(event);
      if (id !== null && entry !== undefined && this.seen.get(id) === entry) this.seen.delete(id);
    }
  }

  // Adds an event, and returns the batch it closed when it reached the rule's count or bytes.
  add(event: Envelope, now: number): Batch | null {
    if (this.open === null) this.open = { events: [], bytes: 0, since: now };
    this.open.events.push(event);
    this.open.bytes += eventBytes(event);
    const { events, bytes } = this.rule.batch;
    if (this.open.events.length >= events || this.open.bytes >= bytes) return this.flush();
    return null;
  }

  // When the open batch is due, the time its first event came plus the rule's seconds.
  dueAt(): number | null {
    return this.open === null ? null : this.open.since + this.rule.batch.seconds * 1000;
  }

  // Closes the open batch, if any.
  flush(): Batch | null {
    const open = this.open;
    this.open = null;
    if (open === null) return null;
    const ranks = open.events.flatMap((event) =>
      event.severity === undefined ? [] : [severityRank(event.severity)],
    );
    const floor = ranks.length === 0 ? undefined : FINDING_SEVERITIES[Math.max(...ranks)];
    return { rule: this.rule, events: open.events, ...(floor === undefined ? {} : { floor }) };
  }

  pending(): number {
    return this.open?.events.length ?? 0;
  }
}
