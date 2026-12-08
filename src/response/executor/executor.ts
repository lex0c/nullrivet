import { errorMessage } from '../../errors.ts';
import { eligibilityOf, type ProcessIdentity, type ProcessReader } from '../unit-state.ts';
import type { ExecutorPolicy } from './policy.ts';
import type { FreezeRecord, HeldFreeze, OpenedRecord } from './record.ts';
import type { UnitControl } from './systemd.ts';

// The executor freezes the units its policy lists, for the broker, and thaws them: when the broker
// reverts or stops them, and at their end, which it holds itself, the broker running or not. Every
// freeze is checked against the unit as systemd gives it and the process the sensor observed, right
// before it is carried out and right after; any doubt ends in a thaw. A thaw counts as done only
// once systemd was read back thawed after every earlier call of the unit was seen to end: a call
// that has not ended may still reach systemd after the thaw, and freeze the unit again.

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
  // A call of the unit that did not end in time may still reach systemd.
  | 'busy'
  // The unit or the process is not as a freeze needs it, or could not be read.
  | 'ineligible'
  // The record cannot be written, and no freeze is carried out without it.
  | 'record'
  // The executor is stopping: it ends the operation under way and begins no freeze.
  | 'stopping';

export type FreezeAnswer =
  | { state: 'frozen'; tasks: number | null }
  | { state: 'refused'; refusal: ExecutorRefusal; reasons: string[] }
  // Nothing is frozen: the unit was read back thawed.
  | { state: 'failed'; error: string }
  // The unit may be frozen: the executor thaws it again until it is read back thawed.
  | { state: 'unknown'; error: string };

export type ThawAnswer = { state: 'thawed' } | { state: 'failed'; error: string };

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
  // Whether a call the executor made has not been seen to end: a reading taken meanwhile may be
  // changed by it.
  busy: boolean;
  // Why the executor carries out no freeze, or null.
  problem: string | null;
}

export interface ExecutorDeps {
  policy: ExecutorPolicy;
  opened: OpenedRecord;
  control: UnitControl;
  readProcess: ProcessReader;
  bootId: string;
  now: () => number;
  log: (line: string) => void;
  // How long after a thaw that could not be read back done it is tried again.
  retryMs?: number;
}

const RETRY_MS = 10_000;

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
  private problem: string | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private retry: ReturnType<typeof setTimeout> | null = null;
  private closed = false;

  constructor(private readonly deps: ExecutorDeps) {
    this.record = deps.opened.record;
    this.retryMs = deps.retryMs ?? RETRY_MS;
  }

  // Thaws what the record holds that may not hold any longer, and keeps the rest until its end: a
  // freeze of another boot ended with it, one whose thaw was asked is thawed, one whose outcome was
  // not written was never read back, one of a unit the policy no longer lists is no longer the executor's to hold, and one that ends
  // later than the policy allows from now outlived a clock set back, or a policy that changed. A
  // record that cannot be read is kept aside, and every unit of the policy thawed.
  start(): Promise<void> {
    return this.enqueue(async () => {
      const { held, problem, torn } = this.deps.opened;
      const now = this.deps.now();
      if (torn) {
        this.deps.log(
          'the last line of the record, which a crash cut off before it was synced, was left out',
        );
      }
      if (problem !== null) {
        this.deps.log(`the record cannot be read: ${problem}; every unit of the policy is thawed`);
        try {
          this.deps.log(`the record was kept as ${this.record.setAside(now)}`);
        } catch (error) {
          this.recordFailed(error);
        }
        for (const unit of this.deps.policy.units) this.unaccounted.add(unit);
        await this.thawUnaccounted();
        return;
      }
      for (const freeze of held) {
        const kept: Held = { ...freeze, timer: null };
        this.held.set(freeze.id, kept);
        if (freeze.bootId !== this.deps.bootId) {
          this.thawed(kept, 'it was carried out in another boot, which ended it');
        } else if (freeze.ending !== null) {
          await this.thawHeld(kept, freeze.ending);
        } else if (!freeze.frozen) {
          await this.thawHeld(kept, 'its outcome was not written before the executor stopped');
        } else if (!this.deps.policy.units.includes(freeze.unit)) {
          await this.thawHeld(kept, 'its unit is no longer one the policy lists');
        } else if (freeze.endsAt <= now) {
          await this.thawHeld(kept, 'it ended while the executor did not run');
        } else if (freeze.endsAt - now > this.deps.policy.maxSeconds * 1000) {
          await this.thawHeld(
            kept,
            'it ends later than the policy allows from now: the clock was set back, or the policy changed',
          );
        } else {
          this.schedule(kept);
        }
      }
      try {
        this.record.rewrite([...this.held.values()], now);
      } catch (error) {
        this.recordFailed(error);
      }
    });
  }

  freeze(order: FreezeOrder): Promise<FreezeAnswer> {
    return this.enqueue(() => this.carryOut(order));
  }

  // Thaws the freezes of these requests, those still held: each is done once read back thawed.
  thaw(ids: readonly string[]): Promise<ThawAnswer> {
    return this.enqueue(() =>
      this.thawAll(
        ids.flatMap((id) => this.held.get(id) ?? []),
        'the broker reverted it',
      ),
    );
  }

  // Thaws every freeze held, for the emergency stop, and the units a record that could not be read
  // may have held frozen.
  clear(): Promise<ThawAnswer> {
    return this.enqueue(async () => {
      const held = await this.thawAll([...this.held.values()], 'the emergency stop');
      const left = [
        ...(held.state === 'failed' ? [held.error] : []),
        ...(await this.thawUnaccounted()),
      ];
      return left.length === 0 ? { state: 'thawed' } : { state: 'failed', error: left.join('; ') };
    });
  }

  read(): Promise<ExecutorReading> {
    return this.enqueue(async () => {
      const freezes: FreezeView[] = [];
      for (const freeze of this.held.values()) {
        const read = await this.deps.control.show(freeze.unit);
        freezes.push({
          id: freeze.id,
          unit: freeze.unit,
          endsAt: freeze.endsAt,
          state: freeze.ending === null ? 'frozen' : 'thawing',
          freezer: read.ok ? read.value.freezerState : null,
        });
      }
      const left = [...this.unaccounted];
      const problem =
        this.problem ??
        (left.length === 0
          ? null
          : `${left.join(', ')} could not be read back thawed after the record could not be read`);
      return { freezes, busy: this.deps.control.busy(), problem };
    });
  }

  // Ends the timers once the operation under way ended. The freezes held stay in the record, and
  // are thawed at their end by the next executor, or at its start when they ended meanwhile.
  async close(): Promise<void> {
    this.closed = true;
    await this.queue.catch(() => {});
    for (const freeze of this.held.values()) {
      if (freeze.timer !== null) clearTimeout(freeze.timer);
    }
    if (this.retry !== null) clearTimeout(this.retry);
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation);
    this.queue = result.catch((error) => this.deps.log(`error: ${errorMessage(error)}`));
    return result;
  }

  private recordFailed(error: unknown): string {
    const problem = `the record cannot be written: ${errorMessage(error)}`;
    this.problem = problem;
    this.deps.log(`error: ${problem}`);
    return problem;
  }

  private async carryOut(order: FreezeOrder): Promise<FreezeAnswer> {
    const { policy, control, bootId } = this.deps;
    const now = this.deps.now();
    const refused = (refusal: ExecutorRefusal, reason: string): FreezeAnswer => {
      this.deps.log(`refused to freeze ${order.unit} for ${order.id}: ${reason}`);
      return { state: 'refused', refusal, reasons: [reason] };
    };
    // A freeze queued behind the operation under way when the executor was told to stop: its
    // broker's connection is closed, and it would hold a unit no one is told of.
    if (this.closed) return refused('stopping', 'the executor is stopping');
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
    if (control.pending(order.unit)) {
      return refused(
        'busy',
        `a call of ${order.unit} that did not end in time may still reach systemd`,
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
    // Read back running with no call of it pending: a thaw left to retry is done, and must not
    // reach the unit once this freeze holds it.
    this.unaccounted.delete(order.unit);
    const { id, unit, endsAt } = order;
    try {
      this.record.append({ type: 'freezing', id, unit, endsAt, bootId }, this.deps.now());
    } catch (error) {
      return refused('record', this.recordFailed(error));
    }
    const freeze: Held = { id, unit, endsAt, bootId, frozen: false, ending: null, timer: null };
    this.held.set(id, freeze);
    const call = await control.freeze(unit);
    const after = call.ok && !control.pending(unit) ? await this.check(identity, 'frozen') : null;
    if (after !== null && after.reasons.length === 0) {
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
      after !== null
        ? `${unit} was not read back as a freeze needs it: ${after.reasons.join('; ')}`
        : call.ok
          ? `the freeze of ${unit} did not end in time`
          : call.error;
    const thawed = await this.thawHeld(freeze, `its freeze failed: ${why}`);
    return thawed.done
      ? { state: 'failed', error: why }
      : {
          state: 'unknown',
          error: `${why}; ${thawed.why}: it is thawed again every ${this.retryMs / 1000} seconds until it is read back thawed`,
        };
  }

  // The reasons the unit and the process are not as a freeze needs them in the freezer state
  // `freezer`, none when they are, and the unit's tasks.
  private async check(
    identity: ProcessIdentity,
    freezer: 'running' | 'frozen',
  ): Promise<{ reasons: string[]; tasks: number | null }> {
    const read = await this.deps.control.show(identity.unit);
    const process = await this.deps.readProcess(identity);
    const eligibility = eligibilityOf(identity, read, process, freezer);
    return {
      reasons: eligibility.status === 'eligible' ? [] : eligibility.reasons,
      tasks: eligibility.properties?.tasks ?? null,
    };
  }

  private schedule(freeze: Held): void {
    if (this.closed) return;
    freeze.timer = setTimeout(
      () => {
        freeze.timer = null;
        this.enqueue(() => this.thawHeld(freeze, 'it ended'));
      },
      Math.max(0, freeze.endsAt - this.deps.now()),
    );
  }

  private async thawAll(freezes: readonly Held[], why: string): Promise<ThawAnswer> {
    const left: string[] = [];
    for (const freeze of freezes) {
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
    const thawed = await this.thawUnit(freeze.unit);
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

  // Thaws `unit` and reads it back: done once it is thawed, or runs nothing, by a thaw sent after
  // every earlier call of the unit was seen to end.
  private async thawUnit(unit: string): Promise<Thawed> {
    const { control } = this.deps;
    if (control.pending(unit)) {
      return {
        done: false,
        why: `a call of ${unit} that did not end in time may still reach systemd`,
      };
    }
    const call = await control.thaw(unit);
    if (control.pending(unit))
      return { done: false, why: `the thaw of ${unit} did not end in time` };
    const read = await control.show(unit);
    if (!read.ok) return { done: false, why: `${unit} could not be read back: ${read.error}` };
    const { freezerState, activeState } = read.value;
    if (freezerState === 'running') return { done: true, note: null };
    // A frozen unit whose processes ended keeps its freezer state until root resets it, and refuses
    // a thaw: no process of it is held.
    if (activeState === 'inactive' || activeState === 'failed') {
      return {
        done: true,
        note: `${unit} runs no process, and keeps the freezer state ${freezerState} until root runs systemctl reset-failed ${unit}`,
      };
    }
    return {
      done: false,
      why: call.ok ? `${unit} is read back ${freezerState}` : call.error,
    };
  }

  // Thaws the units left from a record that could not be read, and returns why each that is not
  // read back thawed is not.
  private async thawUnaccounted(): Promise<string[]> {
    const left: string[] = [];
    for (const unit of [...this.unaccounted]) {
      const thawed = await this.thawUnit(unit);
      if (thawed.done) {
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
      this.enqueue(async () => {
        for (const freeze of [...this.held.values()]) {
          if (freeze.ending !== null) await this.thawHeld(freeze, freeze.ending);
        }
        await this.thawUnaccounted();
      });
    }, this.retryMs);
  }
}
