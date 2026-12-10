import { errorMessage } from '../../errors.ts';
import type {
  FreezeActiveView,
  FreezePendingView,
  StatusView,
  UnaccountedFreezeView,
} from '../engine.ts';
import type { AttestationClaims, ProcessClaims, Result } from '../evidence.ts';
import {
  type ExecutorClient,
  ExecutorUnreached,
  type FreezeOutcome,
  type ThawOutcome,
} from '../executor/client.ts';
import type { ExecutorReading, FreezeView } from '../executor/executor.ts';
import type { JournalEntry } from '../journal.ts';
import { isResponse, isTrackedOf, type TrackedOf } from '../limits.ts';
import type { FreezeAutomaticPolicy, FreezePolicy } from '../policy.ts';
import type { BrokerRefusal, FreezeRequest, RequestState } from '../protocol.ts';
import {
  eligibilityOf,
  type ProcessFate,
  type ProcessReader,
  type UnitEligibility,
  type UnitProperties,
  type UnitReader,
} from '../unit-state.ts';
import type { ActionHandler, HandlerContext } from './handler.ts';

// The freezes of `systemd.freeze_unit`, carried out by the executor: a program of its own, under a
// user of its own and a policy root writes apart, which checks each freeze again against the unit
// and the process, and thaws each at its end, the broker running or not. The broker never changes
// a unit itself: it asks the executor, and reads back from it the freezes it holds. A freeze
// counts as carried out once the executor answered it frozen, or a reading shows it held and the
// unit frozen. One the executor no longer holds, or that systemd shows thawed, before its end
// ended with no decision of the broker's, and is lost: no reading ever freezes a unit again. A
// freeze the executor holds that no response in force accounts for is thawed, and keeps the broker
// from approving a freeze until the executor no longer holds it. A response ended is not a unit
// thawed: no timer of the host ends a freeze, and the unit stays frozen until a reading shows the
// executor no longer holds it.

export interface SystemdDeps {
  // The executor, or null with the dry run, which freezes nothing.
  executor: ExecutorClient | null;
  readUnit: UnitReader;
  readProcess: ProcessReader;
  // The system's clock, by which the executor ends a freeze.
  systemNow: () => number;
  // Whether the policy allows freezes. The executor is read only then, or while the journal holds
  // a freeze approved, in force or ended.
  allowed: boolean;
}

type Freeze = TrackedOf<'systemd.freeze_unit'>;

// How far from its end a freeze may be read back thawed, or still held, and be taken as ended by
// the executor: it thaws the unit at the end by its own clock, and the broker reads it every 30
// seconds.
const END_MARGIN_MS = 15_000;

// Why a reading of the executor does not show a unit thawed while a call it made of systemd may
// still be carried out: a FreezeUnit that got no answer can freeze a unit after it was read
// thawed.
const BUSY = 'a call the executor made of systemd may still be carried out';

const iso = (time: number): string => new Date(time).toISOString();

// What `read` gives, or why it failed.
const readOrSay = <T>(read: () => Promise<Result<T>>): Promise<Result<T>> =>
  read().catch((error: unknown) => ({ ok: false, error: errorMessage(error) }));

// Why an answer of the executor is not the one asked for.
const answerWhy = (answer: FreezeOutcome | ThawOutcome): string =>
  answer.state === 'refused'
    ? `the executor refused it (${answer.refusal}): ${answer.reasons.join('; ')}`
    : answer.state === 'failed' || answer.state === 'unknown'
      ? answer.error
      : `the executor answered ${answer.state}`;

export class SystemdHandler implements ActionHandler<'systemd.freeze_unit'> {
  readonly action = 'systemd.freeze_unit';
  readonly unhealthy = 'executor' as const;
  // Whatever ended a response, its unit may stay frozen until the executor thaws it.
  readonly undoneStates: readonly RequestState[] = [
    'ended',
    'lost',
    'failed',
    'reverted',
    'cleared',
  ];
  // Why the executor is not as the broker expects it: it cannot be read, it says it may hold units
  // it cannot name, or it holds freezes no response in force accounts for. The broker approves no
  // freeze while it holds.
  private executorProblem: string | null = null;
  private unaccountedFreezes: UnaccountedFreezeView[] = [];
  private lastReading: {
    at: number;
    seq: number;
    freezes: FreezeView[];
    // Whether a call the executor made of systemd could still be carried out after the reading.
    busy: boolean;
    problem: string | null;
  } | null = null;
  // The readings of the executor this run took, and how many it had taken when it last ended a
  // response by a revert or a stop: a reading taken before may still hold its freeze.
  private readings = 0;
  private endedAtReading = 0;
  // The responses carried out since the last reading, which shows nothing of their freezes: the
  // approval reads the executor before it freezes.
  private readonly carriedSinceReading = new Set<string>();
  // Why the last reading of the executor failed, or null.
  private readFailure: string | null = null;
  // Counts the calls of the executor made within the broker's queue, at their start and at their
  // end, and the reverts and stops that ended responses. A reading asked ahead is held against the
  // journal only while the count has not moved since it was asked: a freeze, a thaw or a reading
  // under way then, or made since, may have changed what the executor holds or read it later, and
  // a revert or a stop since needs a reading taken after it.
  private interventions = 0;
  // The count when the reading the broker holds was asked, answered or not, or null before the
  // first.
  private heldAt: number | null = null;
  // The reading asked ahead, with the count when it was asked and the time it was answered.
  private ahead: {
    interventions: number;
    at: number;
    reading: Result<ExecutorReading>;
  } | null = null;

  constructor(
    private readonly deps: SystemdDeps,
    private readonly context: HandlerContext,
  ) {}

  protection(request: FreezeRequest, limits: FreezePolicy): BrokerRefusal | null {
    return limits.allowedUnits.includes(request.unit) ? null : 'unit';
  }

  // A unit the automatic policy does not list, as one the approval policy alone lists.
  automaticallyProtected(request: FreezeRequest, automatic: FreezeAutomaticPolicy): boolean {
    return !automatic.allowedUnits.includes(request.unit);
  }

  // Whether the unit and the process, as systemd and /proc show them now, may take a freeze: the
  // unit runs the invocation the sensor observed, the process still runs in it, and none of the
  // unit's properties keeps the freeze from being undone. One that cannot be read is refused.
  async targetRefusal(
    request: FreezeRequest,
    claims: AttestationClaims,
  ): Promise<{ refusal: BrokerRefusal; why: string } | null> {
    if (claims.role !== 'process') return { refusal: 'role', why: 'its evidence names no process' };
    const eligibility = await this.eligibility(request.unit, claims);
    return eligibility.status === 'eligible'
      ? null
      : {
          refusal: 'ineligible',
          why: `${eligibility.status === 'unknown' ? 'it cannot be read' : 'it is not eligible'}: ${eligibility.reasons.join('; ')}`,
        };
  }

  private async eligibility(unit: string, claims: ProcessClaims): Promise<UnitEligibility> {
    const [read, process] = await Promise.all([
      readOrSay<UnitProperties>(() => this.deps.readUnit(unit)),
      readOrSay<ProcessFate>(() => this.deps.readProcess(claims)),
    ]);
    return eligibilityOf(claims, read, process);
  }

  async pendingView(tracked: Freeze): Promise<FreezePendingView> {
    const claims = tracked.claims as ProcessClaims;
    return {
      action: this.action,
      unit: tracked.request.unit,
      process: { pid: claims.pid, exe: claims.exe, uid: claims.uid },
      eligibility: await this.eligibility(tracked.request.unit, claims),
    };
  }

  activeView(tracked: Freeze): FreezeActiveView {
    const view = this.lastReading?.freezes.find((freeze) => freeze.id === tracked.request.id);
    return {
      action: this.action,
      unit: tracked.request.unit,
      held: this.lastReading === null ? null : view !== undefined && view.state === 'frozen',
      freezer: view?.freezer ?? null,
    };
  }

  problem(): string | null {
    return this.executorProblem;
  }

  // The status's fields of the executor: why it keeps the broker from approving a freeze, and when
  // it was last read back.
  status(): Pick<StatusView, 'executor' | 'executorReadAt'> {
    return {
      executor: this.executorProblem,
      executorReadAt: this.lastReading === null ? null : iso(this.lastReading.at),
    };
  }

  // The freezes the executor holds that no response in force of the journal accounts for, and when
  // it was last read back.
  unaccounted(): { unaccounted: UnaccountedFreezeView[]; readAt: string | null } {
    return { unaccounted: this.unaccountedFreezes, readAt: this.status().executorReadAt };
  }

  responsesEnded(): void {
    this.endedAtReading = this.readings;
    this.interventions += 1;
  }

  // Makes `call` of the executor within the broker's queue.
  private async within<T>(call: () => Promise<T>): Promise<T> {
    this.interventions += 1;
    try {
      return await call();
    } finally {
      this.interventions += 1;
    }
  }

  // Reads the executor for the reading between operations, outside the broker's queue: an executor
  // that does not answer, or answers once a freeze polkit holds is done, keeps no operation of a
  // block waiting.
  async readAhead(): Promise<void> {
    const { executor } = this.deps;
    this.ahead = null;
    if (executor === null || !this.inUse()) return;
    const { interventions } = this;
    const reading = await executor.read().then(
      (value): Result<ExecutorReading> => ({ ok: true, value }),
      (error: unknown): Result<ExecutorReading> => ({ ok: false, error: errorMessage(error) }),
    );
    this.ahead = { interventions, at: this.context.now(), reading };
  }

  readCurrent(): boolean {
    return !this.inUse() || this.heldAt === this.interventions;
  }

  // The executor is asked while the policy allows freezes, or the journal holds a freeze approved:
  // one in force, and one a revert or a stop ended, which the executor may hold until it is read
  // back thawed.
  private inUse(): boolean {
    return (
      this.deps.executor !== null &&
      (this.deps.allowed ||
        this.context.approved().some((tracked) => isTrackedOf(tracked, this.action)))
    );
  }

  private responses(): Freeze[] {
    return this.context
      .responses()
      .filter((tracked): tracked is Freeze => isTrackedOf(tracked, this.action));
  }

  // Whether the freeze of a response, ended or still in force in the journal, was read back
  // thawed: by a reading of the executor taken since the last revert or stop, which no longer
  // holds it, while no call the executor made of systemd may still be carried out, and which says
  // it holds no unit it cannot name. Its end in the journal is the decision, or what a reading
  // found; until a reading shows it thawed, the unit may still be frozen. The dry run freezes
  // nothing.
  undoneWhy(tracked: Freeze): string | null {
    if (this.deps.executor === null) return null;
    if (this.readFailure !== null) return `the executor cannot be read back: ${this.readFailure}`;
    const reading = this.lastReading;
    if (reading === null || reading.seq <= this.endedAtReading) {
      return 'the executor was not read back since';
    }
    if (this.carriedSinceReading.has(tracked.request.id)) {
      return 'the executor was not read back since the freeze was carried out';
    }
    if (reading.freezes.some((freeze) => freeze.id === tracked.request.id)) {
      return 'the executor has not read its unit back thawed';
    }
    if (reading.busy) return BUSY;
    return reading.problem;
  }

  // Thaws the freezes of `tracked`, and says why the executor did not read them back thawed, or
  // null.
  undo(tracked: readonly Freeze[]): Promise<string | null> {
    return this.thaw(tracked.map((one) => one.request.id));
  }

  private async thaw(ids: readonly string[]): Promise<string | null> {
    const { executor } = this.deps;
    if (executor === null || ids.length === 0) return null;
    try {
      const answer = await this.within(() => executor.thaw(ids));
      return answer.state === 'thawed' ? null : answerWhy(answer);
    } catch (error) {
      return errorMessage(error);
    }
  }

  // Asks the executor to freeze the unit of `tracked` until `endsAt`, with the process its evidence
  // names, which the executor checks again, and writes the outcome. A freeze the executor did not
  // answer, or answered it may hold, is read back from it at once: until a reading settles it, the
  // response is unknown, and counts as in force until it would have ended.
  async carryOut(tracked: Freeze, endsAt: number): Promise<void> {
    const { context } = this;
    const { executor } = this.deps;
    const { id, unit } = tracked.request;
    this.carriedSinceReading.add(id);
    const fail = async (error: string): Promise<void> => {
      context.log(`the freeze of ${unit} for ${id} failed: ${error}`);
      if (!context.note({ type: 'failed', id, error }, context.now())) tracked.state = 'unknown';
      await context.reconcile(this.action);
    };
    if (executor === null) {
      if (!context.note({ type: 'applied', id }, context.now())) tracked.state = 'unknown';
      return;
    }
    const claims = tracked.claims;
    if (claims.role !== 'process') {
      await fail('its evidence names no process');
      return;
    }
    const { bootId, pid, starttime, uid, cgroupId, invocationId } = claims;
    let answer: FreezeOutcome;
    try {
      answer = await this.within(() =>
        executor.freeze({
          id,
          unit,
          // The executor ends the freeze by the system's clock, which may be up to a minute apart
          // from the broker's: it is given the time left from the system's time now, so that it
          // thaws the unit when the broker's clock reaches the end.
          endsAt: this.deps.systemNow() + (endsAt - context.now()),
          process: { bootId, pid, starttime, uid, cgroupId, invocationId },
        }),
      );
    } catch (error) {
      if (error instanceof ExecutorUnreached) {
        await fail(errorMessage(error));
        return;
      }
      context.log(`the outcome of ${id} is not known: ${errorMessage(error)}`);
      tracked.state = 'unknown';
      await context.reconcile(this.action);
      return;
    }
    switch (answer.state) {
      case 'frozen':
        if (!context.note({ type: 'applied', id }, context.now())) tracked.state = 'unknown';
        context.log(
          `froze ${unit} for ${id}${answer.tasks === null ? '' : `, ${answer.tasks} tasks`}`,
        );
        return;
      case 'unknown':
        context.log(`the outcome of ${id} is not known: ${answer.error}`);
        tracked.state = 'unknown';
        await context.reconcile(this.action);
        return;
      default:
        await fail(answerWhy(answer));
    }
  }

  // Thaws every freeze for the emergency stop, and says why the executor could not be read back
  // holding none, or null.
  async clear(): Promise<string | null> {
    const { executor } = this.deps;
    if (executor === null || !this.inUse()) return null;
    try {
      const answer = await this.within(() => executor.clear());
      if (answer.state !== 'thawed') return answerWhy(answer);
    } catch (error) {
      return errorMessage(error);
    }
    // Read back, which also tells again whether the executor holds what the journal accounts for.
    await this.context.reconcile(this.action);
    if (this.readFailure !== null) {
      return `the executor could not be read back once the freezes were thawed: ${this.readFailure}`;
    }
    const reading = this.lastReading;
    if (reading === null) return 'the executor was not read back once the freezes were thawed';
    if (reading.freezes.length > 0) {
      return `the executor was read back holding ${reading.freezes.length} freezes`;
    }
    if (reading.busy) return BUSY;
    if (reading.problem !== null) return `the executor was read back, and ${reading.problem}`;
    this.context.log('thawed every freeze for the stop, and read the executor back holding none');
    return null;
  }

  // Reads the executor back and holds it against the journal. A response carried out that the
  // executor no longer holds, or holds being thawed, or whose unit systemd shows thawed, before its
  // end is lost, at its end ended; one whose outcome was not known is applied when the executor
  // holds it and systemd shows the unit frozen, and failed when it does not hold it. While the
  // executor may still carry out a call of systemd, or says it holds units it cannot name, its
  // reading settles nothing by a freeze it does not hold. A freeze held past its end is ended. One
  // of a response in force whose unit systemd was not read back frozen, as one the executor could
  // not read, keeps the broker from approving a freeze until a reading tells. The freezes of
  // responses the journal ended are thawed, and so are those no response accounts for, which keep
  // the broker from approving a freeze until they are read back thawed. Under the stop, every
  // freeze is thawed. No unit is ever frozen again. A broken journal is read, and nothing written
  // or thawed on its account. A reading asked ahead is held as of the time it was answered. Returns
  // what changed, or null for a reading asked ahead that is not held.
  async reconcile(ahead = false): Promise<string[] | null> {
    const { context } = this;
    const { executor } = this.deps;
    const changes: string[] = [];
    const before = this.executorProblem;
    if (executor === null || !this.inUse()) {
      // Nothing of the executor is known, and nothing of it keeps the broker from approving.
      this.executorProblem = null;
      this.unaccountedFreezes = [];
      this.lastReading = null;
      this.readFailure = null;
      this.logExecutor(before);
      // The dry run froze nothing: a freeze ends at its end, which no reading has to show.
      if (executor === null && context.writes()) {
        const now = context.now();
        for (const tracked of this.responses()) {
          const { id, unit } = tracked.request;
          if (now < (tracked.endsAt ?? 0) || !context.note({ type: 'ended', id }, now)) continue;
          const line = `ended at its end, with the dry run: ${id}, the freeze of ${unit}`;
          changes.push(line);
          context.log(line);
        }
      }
      return changes;
    }
    let reading: ExecutorReading;
    // The time the reading shows the executor at, against which the ends are held.
    let readAt: number;
    if (ahead) {
      const taken = this.ahead;
      this.ahead = null;
      if (taken === null || taken.interventions !== this.interventions) return null;
      this.heldAt = this.interventions;
      if (!taken.reading.ok) {
        this.unread(taken.reading.error, before);
        return changes;
      }
      reading = taken.reading.value;
      readAt = taken.at;
    } else {
      try {
        reading = await this.within(() => executor.read());
      } catch (error) {
        this.heldAt = this.interventions;
        this.unread(errorMessage(error), before);
        return changes;
      }
      this.heldAt = this.interventions;
      readAt = context.now();
    }
    if (context.stopped() && reading.freezes.length > 0) {
      let line = `thawed ${reading.freezes.length} freezes under the stop`;
      try {
        const answer = await this.within(() => executor.clear());
        if (answer.state !== 'thawed') {
          line = `the freezes could not be thawed under the stop: ${answerWhy(answer)}`;
        }
      } catch (error) {
        line = `the freezes could not be thawed under the stop: ${errorMessage(error)}`;
      }
      changes.push(line);
      context.log(line);
      try {
        reading = await this.within(() => executor.read());
      } catch (error) {
        this.unread(errorMessage(error), before);
        return changes;
      }
      readAt = context.now();
    }
    this.readFailure = null;
    const now = context.now();
    const writes = context.writes();
    const stopped = context.stopped();
    // A freeze the executor does not hold proves nothing while a call it made may still be carried
    // out, or while it holds units it cannot name.
    const settled = !reading.busy && reading.problem === null;
    const change = (entry: JournalEntry, tracked: Freeze, what: string): void => {
      if (!writes || !context.note(entry, now)) return;
      const line = `${what}: ${tracked.request.id}, the freeze of ${tracked.request.unit}`;
      changes.push(line);
      context.log(line);
    };
    // The units of responses in force the executor holds and systemd was not read back holding
    // frozen: unread, or still being frozen.
    const unconfirmed: string[] = [];
    for (const tracked of this.responses()) {
      const { id, unit } = tracked.request;
      const endsAt = tracked.endsAt ?? 0;
      // Its freeze was thawed by the stop, whose entry ends it.
      if (stopped && now < endsAt) continue;
      // Approved and being carried out.
      if (tracked.state === 'approved') continue;
      const applied = tracked.state === 'applied';
      const early = readAt < endsAt - END_MARGIN_MS;
      const held = reading.freezes.find((freeze) => freeze.id === id && freeze.unit === unit);
      if (held === undefined) {
        if (!settled) continue;
        if (applied) {
          change(
            { type: early ? 'lost' : 'ended', id },
            tracked,
            early
              ? 'thawed before its end, with no decision of the broker; it is not frozen again'
              : 'ended',
          );
        } else if (early) {
          change(
            { type: 'failed', id, error: 'the executor does not hold it' },
            tracked,
            'found not carried out',
          );
        } else change({ type: 'ended', id }, tracked, 'ended, its outcome not known');
      } else if (held.state === 'thawing') {
        // The executor thaws it: at its end, or as the unit could no longer hold it.
        if (applied || !early) {
          change(
            { type: early ? 'lost' : 'ended', id },
            tracked,
            early
              ? 'thawed by the executor before its end, with no decision of the broker'
              : 'ended',
          );
        } else {
          change(
            { type: 'failed', id, error: 'the executor thaws it' },
            tracked,
            'found failed, the executor thawing it',
          );
        }
      } else if (
        held.freezer === 'frozen' ||
        held.freezer === null ||
        held.freezer === 'freezing'
      ) {
        if (readAt >= endsAt + END_MARGIN_MS) {
          change({ type: 'ended', id }, tracked, 'ended, its freeze outliving its end');
        } else if (held.freezer !== 'frozen') {
          // Neither carried out nor undone, as far as the reading shows: the journal stays as it
          // is, and the broker approves no freeze until a reading tells.
          unconfirmed.push(`${unit} (${held.freezer ?? 'its freezer state could not be read'})`);
        } else if (!applied) change({ type: 'applied', id }, tracked, 'found carried out');
      } else {
        // Held, and thawed by someone else than the executor.
        if (applied) {
          change(
            { type: early ? 'lost' : 'ended', id },
            tracked,
            early
              ? `read ${held.freezer} before its end, with no decision of the broker; it is not frozen again`
              : 'ended',
          );
        } else {
          change(
            { type: 'failed', id, error: `the unit was read ${held.freezer} once it was asked` },
            tracked,
            'found not carried out',
          );
        }
      }
    }
    // The freezes the executor holds of no response in force: of one the journal ended, or of none.
    const unheld: FreezeView[] = [];
    const unaccounted: UnaccountedFreezeView[] = [];
    for (const freeze of reading.freezes) {
      const known = context.get(freeze.id);
      if (
        known !== undefined &&
        isTrackedOf(known, this.action) &&
        known.request.unit === freeze.unit &&
        isResponse(known)
      ) {
        continue;
      }
      const ended = known !== undefined && isTrackedOf(known, this.action) && !isResponse(known);
      if (writes) unheld.push(freeze);
      else {
        unaccounted.push({
          ...this.viewOf(freeze),
          why: ended
            ? 'its response ended, and the journal takes no entry'
            : 'it names no response of the journal',
        });
      }
      if (!ended) {
        context.log(
          `the executor holds a freeze of ${freeze.unit} that no response of the journal accounts for: ${freeze.id}`,
        );
      }
    }
    let freezes = reading.freezes;
    if (unheld.length > 0) {
      const ids = unheld.map((freeze) => freeze.id);
      const why = await this.thaw(ids);
      if (why === null) freezes = freezes.filter((freeze) => !ids.includes(freeze.id));
      const line =
        why === null
          ? `thawed the freezes no response in force accounts for: ${ids.join(', ')}`
          : `the freezes no response in force accounts for could not be thawed: ${ids.join(', ')}: ${why}`;
      changes.push(line);
      context.log(line);
      if (why !== null) {
        for (const freeze of unheld) {
          unaccounted.push({
            ...this.viewOf(freeze),
            why: `no response in force accounts for it, and it could not be thawed: ${why}`,
          });
        }
      }
    }
    this.unaccountedFreezes = unaccounted;
    this.readings += 1;
    this.carriedSinceReading.clear();
    this.lastReading = {
      at: readAt,
      seq: this.readings,
      freezes,
      busy: reading.busy,
      problem: reading.problem,
    };
    this.executorProblem =
      reading.problem ??
      (unaccounted.length > 0
        ? `the executor holds ${unaccounted.length} freezes no response in force of the journal accounts for: ${unaccounted
            .slice(0, 8)
            .map((freeze) => `${freeze.unit} (${freeze.why})`)
            .join(', ')}`
        : unconfirmed.length > 0
          ? `the executor holds ${unconfirmed.length} freezes of responses in force that systemd was not read back holding frozen: ${unconfirmed.slice(0, 8).join(', ')}`
          : null);
    this.logExecutor(before);
    return changes;
  }

  // A reading that failed: the executor's freezes are not known, and none is listed.
  private unread(why: string, before: string | null): void {
    this.executorProblem = `the executor cannot be read back: ${why}`;
    this.readFailure = why;
    this.lastReading = null;
    this.unaccountedFreezes = [];
    this.logExecutor(before);
  }

  private viewOf(freeze: FreezeView): Omit<UnaccountedFreezeView, 'why'> {
    return { id: freeze.id, unit: freeze.unit, endsAt: iso(freeze.endsAt) };
  }

  private logExecutor(before: string | null): void {
    if (this.executorProblem === before) return;
    this.context.log(
      this.executorProblem === null
        ? 'the executor is as the journal holds it again'
        : `the broker approves no freeze: ${this.executorProblem}`,
    );
  }
}
