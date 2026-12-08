import { errorMessage } from '../../errors.ts';
import type { Result } from '../evidence.ts';
import { eligibilityOf, type ProcessFate, type ProcessIdentity } from '../unit-state.ts';
import type { ExecutorPolicy } from './policy.ts';
import { type LiveProcessReader, processProblems } from './process.ts';
import type { FreezeRecord, HeldFreeze, OpenedRecord } from './record.ts';
import type { UnitControl } from './systemd.ts';

// The executor freezes the units its policy lists, for the broker, and thaws them: when the broker
// reverts or stops them, and at their end, which it holds itself, the broker running or not. Every
// freeze is checked against the unit as systemd gives it and the process the sensor observed, as
// the executor reads it itself, right before it is carried out and right after; any doubt ends in
// a thaw. A thaw counts as done only once systemd was read back thawed with no call of the unit
// that systemd may still carry out: such a call may freeze the unit again after the thaw.
//
// One operation runs at a time. The thaws the executor owes are taken before anything the broker
// asks, the emergency stop before the broker's other requests, and its reverts before its freezes
// and reads; the broker's requests waiting are bounded. The operation under way is not cut short:
// its calls of systemd end within their limits, and one over many units lets the operations of an
// earlier lane run between two units.

export interface FreezeOrder {
  // The broker's request.
  id: string;
  unit: string;
  endsAt: number;
  // The process the sensor observed, which must still run in that run of the unit.
  process: Omit<ProcessIdentity, 'unit'>;
}

export type ExecutorRefusal =
  // The unit is not one the policy lists.
  | 'unit'
  // The freeze would end past the longest the policy allows, or has ended already.
  | 'seconds'
  | 'ended'
  // The process observed ran in another boot.
  | 'boot'
  // The unit, or the request, has a freeze held already: a freeze is never extended.
  | 'active'
  // As many units are held frozen as the executor's policy allows.
  | 'limit'
  // A call of the unit that systemd may still carry out keeps it from being frozen.
  | 'busy'
  // The unit or the process is not as a freeze needs it, or could not be read.
  | 'ineligible'
  // The record cannot be written, and no freeze is carried out without it.
  | 'record'
  // The executor is stopping: it ends the operation under way and begins no freeze.
  | 'stopping'
  // The emergency stop was asked after the freeze, before it was carried out.
  | 'cleared'
  // As many of the broker's requests wait as the executor takes.
  | 'overloaded';

export type Overloaded = { state: 'refused'; refusal: 'overloaded'; reasons: string[] };

export type FreezeAnswer =
  | { state: 'frozen'; tasks: number | null }
  | { state: 'refused'; refusal: ExecutorRefusal; reasons: string[] }
  // Nothing is frozen: the unit was read back thawed.
  | { state: 'failed'; error: string }
  // The unit may be frozen: the executor thaws it again until it is read back thawed.
  | { state: 'unknown'; error: string };

export type ThawAnswer = { state: 'thawed' } | { state: 'failed'; error: string } | Overloaded;

export interface FreezeView {
  id: string;
  unit: string;
  endsAt: number;
  // Frozen, or being thawed and not yet read back thawed.
  state: 'frozen' | 'thawing';
  // As systemd gave it when the executor read the unit for this view, or null when it could not.
  freezer: string | null;
}

export interface ExecutorReading {
  freezes: FreezeView[];
  // Whether a call the executor made may still be carried out by systemd: a reading taken
  // meanwhile may be changed by it.
  busy: boolean;
  // Why the executor carries out no freeze, or null.
  problem: string | null;
}

export interface ExecutorDeps {
  policy: ExecutorPolicy;
  opened: OpenedRecord;
  control: UnitControl;
  readProcess: LiveProcessReader;
  // Whether a control group holds a process.
  readPopulated: (controlGroup: string) => Promise<Result<boolean>>;
  bootId: string;
  now: () => number;
  log: (line: string) => void;
  // How long after a thaw that could not be read back done it is tried again.
  retryMs?: number;
  // How many of the broker's reverts and freezes may wait.
  maxWaiting?: number;
}

const RETRY_MS = 10_000;
const MAX_WAITING = 16;

// The lanes of the queue, in the order they are taken: the thaws the executor owes, at a freeze's
// end, again after one not read back done, and at its start; the emergency stop; the broker's
// reverts; its freezes and reads.
const LANES = ['owed', 'stop', 'revert', 'request'] as const;
type Lane = (typeof LANES)[number];

interface Held extends HeldFreeze {
  timer: ReturnType<typeof setTimeout> | null;
}

type Thawed = { done: true; note: string | null } | { done: false; why: string };

const iso = (time: number): string => new Date(time).toISOString();

export class Executor {
  private readonly held = new Map<string, Held>();
  // Units a record that could not be read may have held frozen, thawed with no request to name.
  private readonly unaccounted = new Set<string>();
  private readonly record: FreezeRecord;
  private readonly retryMs: number;
  private readonly maxWaiting: number;
  private problem: string | null = null;
  private readonly waiting = new Map<Lane, (() => Promise<void>)[]>(
    LANES.map((lane) => [lane, []]),
  );
  private draining: Promise<void> | null = null;
  // A read or an emergency stop asked while one waits is answered with it.
  private waitingRead: Promise<ExecutorReading> | null = null;
  private waitingClear: Promise<ThawAnswer> | null = null;
  // The emergency stops asked so far: a freeze asked before the last is not carried out.
  private clears = 0;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private closed = false;

  constructor(private readonly deps: ExecutorDeps) {
    this.record = deps.opened.record;
    this.retryMs = deps.retryMs ?? RETRY_MS;
    this.maxWaiting = deps.maxWaiting ?? MAX_WAITING;
  }

  // Thaws what the record holds that may not hold any longer, and keeps the rest until its end: a
  // freeze of another boot ended with it, one whose thaw was asked is thawed, one whose outcome was
  // not written was never read back, one of a unit the policy no longer lists is no longer the
  // executor's to hold, one that ends later than the policy allows from now outlived a clock set
  // back or a policy that changed, and one whose unit runs another invocation ended with its run.
  // The units a record that could not be read may have held frozen are thawed, and so is every
  // unit a record that cannot be read now may have held: that record is kept aside.
  start(): Promise<void> {
    return this.enqueue('owed', async () => {
      const { held, unaccounted, problem, torn } = this.deps.opened;
      const { policy, bootId } = this.deps;
      const now = this.deps.now();
      if (torn) {
        this.deps.log(
          'the last line of the record, which a crash cut off before it was synced, was left out',
        );
      }
      // A FreezeUnit the last executor sent, whose answer the record does not hold, may still be
      // carried out after the thaw that follows: the thaw is done once systemd can no longer.
      if (problem !== null) {
        const units = [
          ...new Set([...policy.units, ...held.map((freeze) => freeze.unit), ...unaccounted]),
        ];
        for (const unit of units) this.deps.control.assumeUnanswered(unit);
        this.deps.log(`the record cannot be read: ${problem}; ${units.join(', ')} are thawed`);
        try {
          this.deps.log(`the record was kept as ${this.record.recover(units, now)}`);
        } catch (error) {
          this.recordFailed(error);
        }
        for (const unit of units) this.unaccounted.add(unit);
        await this.thawUnaccounted();
        return;
      }
      for (const unit of unaccounted) {
        this.unaccounted.add(unit);
        this.deps.control.assumeUnanswered(unit);
      }
      for (const freeze of held) {
        const kept: Held = { ...freeze, timer: null };
        this.held.set(freeze.id, kept);
        // A freeze not read back frozen, or whose thaw was begun, may have left a call with no
        // answer.
        if (freeze.bootId === bootId && (!freeze.frozen || freeze.ending !== null)) {
          this.deps.control.assumeUnanswered(freeze.unit);
        }
        if (freeze.bootId !== bootId) {
          this.thawed(kept, 'it was carried out in another boot, which ended it');
        } else if (freeze.ending !== null) {
          await this.thawHeld(kept, freeze.ending);
        } else if (!freeze.frozen) {
          await this.thawHeld(kept, 'its outcome was not written before the executor stopped');
        } else if (!policy.units.includes(freeze.unit)) {
          await this.thawHeld(kept, 'its unit is no longer one the policy lists');
        } else if (freeze.endsAt <= now) {
          await this.thawHeld(kept, 'it ended while the executor did not run');
        } else if (freeze.endsAt - now > policy.maxSeconds * 1000) {
          await this.thawHeld(
            kept,
            'it ends later than the policy allows from now: the clock was set back, or the policy changed',
          );
        } else if (await this.ranAgain(kept)) {
          await this.thawHeld(kept, 'its unit was started again, which ended it');
        } else {
          this.schedule(kept);
        }
      }
      await this.thawUnaccounted();
      try {
        this.record.rewrite([...this.held.values()], [...this.unaccounted], now);
      } catch (error) {
        this.recordFailed(error);
      }
    });
  }

  freeze(order: FreezeOrder): Promise<FreezeAnswer> {
    const overloaded = this.overloaded();
    if (overloaded !== null) return Promise.resolve(overloaded);
    const clears = this.clears;
    return this.enqueue('request', () => this.carryOut(order, clears));
  }

  // Thaws the freezes of these requests, those still held: each is done once read back thawed.
  thaw(ids: readonly string[]): Promise<ThawAnswer> {
    const overloaded = this.overloaded();
    if (overloaded !== null) return Promise.resolve(overloaded);
    return this.enqueue('revert', () =>
      this.thawAll(
        'revert',
        ids.flatMap((id) => this.held.get(id) ?? []),
        'the broker reverted it',
      ),
    );
  }

  // Thaws every freeze held, for the emergency stop, and the units a record that could not be read
  // may have held frozen. The broker's freezes waiting are not carried out. It is always taken: a
  // stop asked while another waits is answered with it.
  clear(): Promise<ThawAnswer> {
    this.clears += 1;
    this.waitingClear ??= this.enqueue('stop', async () => {
      this.waitingClear = null;
      const held = await this.thawAll('stop', [...this.held.values()], 'the emergency stop');
      const left = [
        ...(held.state === 'failed' ? [held.error] : []),
        ...(await this.thawUnaccounted('stop')),
      ];
      return left.length === 0 ? { state: 'thawed' } : { state: 'failed', error: left.join('; ') };
    });
    return this.waitingClear;
  }

  read(): Promise<ExecutorReading> {
    this.waitingRead ??= this.enqueue('request', async () => {
      this.waitingRead = null;
      // The freezes still held once every unit was read: an operation run between two units may
      // have ended one already read.
      const freezers = new Map<string, string | null>();
      for (const freeze of [...this.held.values()]) {
        await this.serveEarlier('request');
        if (!this.held.has(freeze.id)) continue;
        const read = await this.deps.control.show(freeze.unit);
        freezers.set(freeze.id, read.ok ? read.value.freezerState : null);
      }
      const freezes: FreezeView[] = [...this.held.values()].flatMap((freeze) =>
        freezers.has(freeze.id)
          ? [
              {
                id: freeze.id,
                unit: freeze.unit,
                endsAt: freeze.endsAt,
                state: freeze.ending === null ? 'frozen' : 'thawing',
                freezer: freezers.get(freeze.id) ?? null,
              },
            ]
          : [],
      );
      const left = [...this.unaccounted];
      const problem =
        this.problem ??
        (left.length === 0
          ? null
          : `${left.join(', ')} could not be read back thawed after the record could not be read`);
      return { freezes, busy: this.deps.control.busy(), problem };
    });
    return this.waitingRead;
  }

  // Ends the timers and waits for the operations queued: no freeze is begun among them. The freezes
  // held stay in the record, and are thawed at their end by the next executor, or at its start
  // when they ended meanwhile.
  async close(): Promise<void> {
    this.closed = true;
    for (const freeze of this.held.values()) {
      if (freeze.timer !== null) clearTimeout(freeze.timer);
      freeze.timer = null;
    }
    if (this.retry !== null) clearTimeout(this.retry);
    this.retry = null;
    while (this.draining !== null) await this.draining;
  }

  private overloaded(): Overloaded | null {
    const count = (['revert', 'request'] as const).reduce(
      (sum, lane) => sum + (this.waiting.get(lane)?.length ?? 0),
      0,
    );
    if (count < this.maxWaiting) return null;
    return {
      state: 'refused',
      refusal: 'overloaded',
      reasons: [`${count} of the broker's requests wait, as many as the executor takes`],
    };
  }

  private enqueue<T>(lane: Lane, operation: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.waiting.get(lane)?.push(async () => {
        try {
          resolve(await operation());
        } catch (error) {
          this.deps.log(`error: ${errorMessage(error)}`);
          reject(error);
        }
      });
      this.draining ??= this.drain();
    });
  }

  private async drain(): Promise<void> {
    // No operation begins within the call that queued it: a read or a stop that waits is known
    // as waiting before it runs.
    await Promise.resolve();
    try {
      // The lanes are found empty and the drain ends in one step: an operation queued after it
      // begins another.
      for (;;) {
        const next = this.nextWaiting(LANES);
        if (next === undefined) return;
        await next();
      }
    } finally {
      this.draining = null;
    }
  }

  // Runs the operations waiting in the lanes taken before `lane`: an operation over many units lets
  // a thaw owed or a stop wait for one unit at most.
  private async serveEarlier(lane: Lane): Promise<void> {
    const lanes = LANES.slice(0, LANES.indexOf(lane));
    for (;;) {
      const next = this.nextWaiting(lanes);
      if (next === undefined) return;
      await next();
    }
  }

  private nextWaiting(lanes: readonly Lane[]): (() => Promise<void>) | undefined {
    return lanes
      .map((lane) => this.waiting.get(lane) ?? [])
      .find((queue) => queue.length > 0)
      ?.shift();
  }

  private recordFailed(error: unknown): string {
    const problem = `the record cannot be written: ${errorMessage(error)}`;
    this.problem = problem;
    this.deps.log(`error: ${problem}`);
    return problem;
  }

  private async carryOut(order: FreezeOrder, clears: number): Promise<FreezeAnswer> {
    const { policy, control, bootId } = this.deps;
    const now = this.deps.now();
    const refused = (refusal: ExecutorRefusal, reason: string): FreezeAnswer => {
      this.deps.log(`refused to freeze ${order.unit} for ${order.id}: ${reason}`);
      return { state: 'refused', refusal, reasons: [reason] };
    };
    const cleared = (): FreezeAnswer | null =>
      this.clears === clears
        ? null
        : refused('cleared', 'the emergency stop was asked after the freeze');
    // A freeze queued behind the operation under way when the executor was told to stop: its
    // broker's connection is closed, and it would hold a unit no one is told of.
    if (this.closed) return refused('stopping', 'the executor is stopping');
    const stopped = cleared();
    if (stopped !== null) return stopped;
    if (!policy.units.includes(order.unit)) {
      return refused('unit', `${order.unit} is not a unit the executor's policy lists`);
    }
    if (order.endsAt <= now) return refused('ended', 'the freeze would have ended already');
    if (order.endsAt - now > policy.maxSeconds * 1000) {
      return refused(
        'seconds',
        `the freeze would end in ${Math.ceil((order.endsAt - now) / 1000)} seconds, past the ${policy.maxSeconds} the executor's policy allows`,
      );
    }
    if (order.process.bootId !== bootId) {
      return refused('boot', 'the process observed ran in another boot');
    }
    if (this.held.has(order.id)) return refused('active', `the request ${order.id} holds a freeze`);
    const other = [...this.held.values()].find((freeze) => freeze.unit === order.unit);
    if (other !== undefined) {
      return refused('active', `${order.unit} is frozen for the request ${other.id}`);
    }
    // A unit left from a record that could not be read may be frozen, and counts.
    const frozen = new Set([
      ...[...this.held.values()].map((freeze) => freeze.unit),
      ...this.unaccounted,
    ]);
    frozen.delete(order.unit);
    if (frozen.size >= policy.maxActive) {
      return refused(
        'limit',
        `as many units are held frozen as the policy allows at once, ${policy.maxActive}`,
      );
    }
    if (control.pending(order.unit)) {
      return refused(
        'busy',
        `a call of ${order.unit} that got no answer may still be carried out by systemd`,
      );
    }
    if (this.problem !== null) return refused('record', this.problem);
    const identity: ProcessIdentity = { ...order.process, unit: order.unit };
    const before = await this.check(identity, 'running');
    if (before.reasons.length > 0) {
      this.deps.log(
        `refused to freeze ${order.unit} for ${order.id}: ${before.reasons.join('; ')}`,
      );
      return { state: 'refused', refusal: 'ineligible', reasons: before.reasons };
    }
    // The checks take time of the freeze: one that ended meanwhile is not begun.
    if (order.endsAt <= this.deps.now()) {
      return refused('ended', 'the freeze ended while the unit and the process were read');
    }
    const stoppedMeanwhile = cleared();
    if (stoppedMeanwhile !== null) return stoppedMeanwhile;
    const { id, unit, endsAt } = order;
    const { invocationId } = order.process;
    try {
      // Read back running with no call of it pending: a thaw left from a record that could not be
      // read is done, and must not reach the unit once this freeze holds it.
      if (this.unaccounted.has(unit)) {
        this.record.append({ type: 'accounted', unit }, this.deps.now());
        this.unaccounted.delete(unit);
      }
      this.record.append(
        { type: 'freezing', id, unit, endsAt, bootId, invocationId },
        this.deps.now(),
      );
    } catch (error) {
      return refused('record', this.recordFailed(error));
    }
    // A record synced to a slow disk takes time of the freeze too.
    if (endsAt <= this.deps.now()) {
      try {
        this.record.append(
          { type: 'thawed', id, why: 'it ended before it was carried out' },
          this.deps.now(),
        );
      } catch (error) {
        // The freeze stays in the record, with no outcome: the next executor thaws its unit.
        this.recordFailed(error);
      }
      return refused('ended', 'the freeze ended while its record was written');
    }
    const freeze: Held = {
      id,
      unit,
      endsAt,
      bootId,
      invocationId,
      frozen: false,
      ending: null,
      timer: null,
    };
    this.held.set(id, freeze);
    const call = await control.freeze(unit);
    const after = call.ok && !control.pending(unit) ? await this.check(identity, 'frozen') : null;
    // A freeze read back once its time ended is not reported as one that holds.
    const ended = this.deps.now() >= endsAt;
    if (after !== null && after.reasons.length === 0 && !ended) {
      freeze.frozen = true;
      try {
        this.record.append({ type: 'frozen', id }, this.deps.now());
      } catch (error) {
        // The freeze stands: the record holds it, from before it was carried out, and the next
        // executor thaws it when it starts, as one whose outcome it does not know.
        this.recordFailed(error);
      }
      this.schedule(freeze);
      this.deps.log(
        `froze ${unit} for ${id} until ${iso(endsAt)}${after.tasks === null ? '' : `, ${after.tasks} tasks`}`,
      );
      return { state: 'frozen', tasks: after.tasks };
    }
    const why =
      after === null
        ? call.ok
          ? `the freeze of ${unit} did not end in time`
          : call.error
        : after.reasons.length > 0
          ? `${unit} was not read back as a freeze needs it: ${after.reasons.join('; ')}`
          : `the freeze of ${unit} ended before it was read back frozen`;
    const thawed = await this.thawHeld(freeze, `its freeze failed: ${why}`);
    return thawed.done
      ? { state: 'failed', error: why }
      : {
          state: 'unknown',
          error: `${why}; ${thawed.why}: it is thawed again every ${this.retryMs / 1000} seconds until it is read back thawed`,
        };
  }

  // The reasons the unit and the process are not as a freeze needs them in the freezer state
  // `freezer`, none when they are, and the unit's tasks. The process is read by the executor: what
  // the order says of its uid and its control group is checked against it.
  private async check(
    identity: ProcessIdentity,
    freezer: 'running' | 'frozen',
  ): Promise<{ reasons: string[]; tasks: number | null }> {
    const read = await this.deps.control.show(identity.unit);
    const live = await this.deps.readProcess(identity);
    const fate: Result<ProcessFate> = live.ok ? { ok: true, value: live.value.fate } : live;
    const eligibility = eligibilityOf(identity, read, fate, freezer);
    const reasons = eligibility.status === 'eligible' ? [] : [...eligibility.reasons];
    if (read.ok && live.ok && live.value.fate !== 'ended') {
      reasons.push(...processProblems(identity, live.value, read.value));
    }
    return { reasons, tasks: eligibility.properties?.tasks ?? null };
  }

  // Whether the unit of `freeze` runs another invocation than the one it froze.
  private async ranAgain(freeze: Held): Promise<boolean> {
    const read = await this.deps.control.show(freeze.unit);
    return (
      read.ok && read.value.invocationId !== '' && read.value.invocationId !== freeze.invocationId
    );
  }

  private schedule(freeze: Held): void {
    if (this.closed) return;
    freeze.timer = setTimeout(
      () => {
        freeze.timer = null;
        this.enqueue('owed', () => this.thawHeld(freeze, 'it ended'));
      },
      Math.max(0, freeze.endsAt - this.deps.now()),
    );
  }

  private async thawAll(lane: Lane, freezes: readonly Held[], why: string): Promise<ThawAnswer> {
    const left: string[] = [];
    for (const freeze of freezes) {
      await this.serveEarlier(lane);
      if (!this.held.has(freeze.id)) continue;
      const thawed = await this.thawHeld(freeze, why);
      if (!thawed.done) left.push(`${freeze.unit} of ${freeze.id}: ${thawed.why}`);
    }
    return left.length === 0 ? { state: 'thawed' } : { state: 'failed', error: left.join('; ') };
  }

  // Thaws the unit of `freeze`, and ends the freeze once the unit is read back thawed. One that is
  // not is thawed again later, and by the next executor: the thaw asked is written before it is
  // sent.
  private async thawHeld(freeze: Held, why: string): Promise<Thawed> {
    // A thaw queued before an earlier one ended the freeze: the unit may be held by another since.
    if (this.held.get(freeze.id) !== freeze) return { done: true, note: null };
    if (freeze.timer !== null) {
      clearTimeout(freeze.timer);
      freeze.timer = null;
    }
    if (freeze.ending === null) {
      freeze.ending = why;
      try {
        this.record.append({ type: 'thawing', id: freeze.id, why }, this.deps.now());
      } catch (error) {
        // The thaw is sent all the same: without the entry, a next executor would keep the freeze
        // until its end.
        this.recordFailed(error);
      }
    }
    // A freeze not read back frozen may have fallen on a run of the unit started after the one
    // recorded: its thaw goes to whichever run the unit has.
    const thawed = await this.thawUnit(freeze.unit, freeze.frozen ? freeze.invocationId : null);
    if (!thawed.done) {
      this.deps.log(`${freeze.unit} of ${freeze.id} is not read back thawed: ${thawed.why}`);
      this.retryLater();
      return thawed;
    }
    this.thawed(freeze, freeze.ending, thawed.note);
    return thawed;
  }

  private thawed(freeze: Held, why: string, note: string | null = null): void {
    try {
      this.record.append({ type: 'thawed', id: freeze.id, why }, this.deps.now());
    } catch (error) {
      // Its freeze stays in the record: the next executor thaws the unit again, which a thawed unit
      // takes as done.
      this.recordFailed(error);
    }
    this.held.delete(freeze.id);
    this.deps.log(
      `thawed ${freeze.unit} of ${freeze.id}: ${why}${note === null ? '' : `; ${note}`}`,
    );
  }

  // Thaws `unit` and reads it back: done once it is thawed, holds no process, or runs another
  // invocation than `invocationId`, the one frozen, with no call of the unit systemd may still
  // carry out. A run that is not the one frozen is not thawed: its freezer state is not the
  // executor's, but for a call of the executor's that systemd may still carry out on it.
  private async thawUnit(unit: string, invocationId: string | null): Promise<Thawed> {
    const { control } = this.deps;
    const ranAgain = (invocation: string): boolean =>
      invocationId !== null && invocation !== '' && invocation !== invocationId;
    const pending: Thawed = {
      done: false,
      why: `a call of ${unit} that got no answer may still be carried out by systemd`,
    };
    const before = await control.show(unit);
    if (before.ok && ranAgain(before.value.invocationId) && !control.pending(unit)) {
      return { done: true, note: `${unit} runs another invocation, which was not thawed` };
    }
    const call = await control.thaw(unit);
    const read = await control.show(unit);
    if (!read.ok) return { done: false, why: `${unit} could not be read back: ${read.error}` };
    const { freezerState, activeState, invocationId: invocation, controlGroup } = read.value;
    if (freezerState === 'running')
      return control.pending(unit) ? pending : { done: true, note: null };
    if (ranAgain(invocation)) {
      return control.pending(unit)
        ? pending
        : { done: true, note: `${unit} runs another invocation, which was not thawed` };
    }
    if (activeState !== 'inactive' && activeState !== 'failed') {
      return { done: false, why: call.ok ? `${unit} is read back ${freezerState}` : call.error };
    }
    // A frozen unit that ended keeps its freezer state until root resets it, and refuses a thaw.
    // That it ended does not tell that its processes did: its control group does.
    const populated = await this.deps.readPopulated(controlGroup);
    if (!populated.ok)
      return { done: false, why: `${unit} is ${activeState}, and ${populated.error}` };
    if (populated.value) {
      return {
        done: false,
        why: `${unit} is ${activeState} and ${freezerState}, and its control group still holds processes`,
      };
    }
    if (control.pending(unit)) return pending;
    return {
      done: true,
      note: `${unit} runs no process, and keeps the freezer state ${freezerState} until root runs systemctl reset-failed ${unit}`,
    };
  }

  // Thaws the units left from a record that could not be read, and returns why each that is not
  // read back thawed is not. Each read back thawed is written to the record as accounted for.
  private async thawUnaccounted(lane: Lane = 'owed'): Promise<string[]> {
    const left: string[] = [];
    for (const unit of [...this.unaccounted]) {
      await this.serveEarlier(lane);
      if (!this.unaccounted.has(unit)) continue;
      const thawed = await this.thawUnit(unit, null);
      if (thawed.done) {
        try {
          this.record.append({ type: 'accounted', unit }, this.deps.now());
        } catch (error) {
          // The record keeps the unit unaccounted: the next executor thaws it again.
          this.recordFailed(error);
        }
        this.unaccounted.delete(unit);
        if (thawed.note !== null) this.deps.log(thawed.note);
      } else {
        this.deps.log(`${unit} is not read back thawed: ${thawed.why}`);
        left.push(`${unit}: ${thawed.why}`);
      }
    }
    if (left.length > 0) this.retryLater();
    return left;
  }

  private retryLater(): void {
    if (this.retry !== null || this.closed) return;
    this.retry = setTimeout(() => {
      this.retry = null;
      this.enqueue('owed', async () => {
        for (const freeze of [...this.held.values()]) {
          if (freeze.ending !== null) await this.thawHeld(freeze, freeze.ending);
        }
        await this.thawUnaccounted();
      });
    }, this.retryMs);
  }
}
