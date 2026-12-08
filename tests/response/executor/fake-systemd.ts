import type { Result } from '../../../src/response/evidence.ts';
import type { CallOutcome, UnitControl } from '../../../src/response/executor/systemd.ts';
import type { UnitProperties } from '../../../src/response/unit-state.ts';

export const BOOT = '3f1c9d2e-8a4b-4c6d-9e0f-1a2b3c4d5e6f';
export const INVOCATION = 'd130ee06d6054a7ab209d417989ae883';

// systemd as the executor sees it, in memory: what a freeze and a thaw do to a unit, and the calls
// made, in order.
export class FakeSystemd implements UnitControl {
  readonly units = new Map<string, UnitProperties>();
  readonly calls: string[] = [];
  readonly hung = new Set<string>();
  // Units with a FreezeUnit that got no answer and that systemd may still carry out.
  readonly late = new Set<string>();
  // The units the executor took as having a FreezeUnit of an earlier executor that got no answer.
  readonly assumed: string[] = [];
  freezeCall: (unit: string) => Promise<CallOutcome> = async (unit) => this.apply(unit, 'frozen');
  thawCall: (unit: string) => Promise<CallOutcome> = async (unit) => this.apply(unit, 'running');

  constructor(...names: string[]) {
    for (const name of names) {
      this.units.set(name, {
        id: name,
        loadState: 'loaded',
        activeState: 'active',
        subState: 'running',
        freezerState: 'running',
        restart: 'no',
        delegate: 'no',
        tasks: 3,
        invocationId: INVOCATION,
        controlGroup: `/system.slice/${name}`,
      });
    }
  }

  apply(unit: string, freezerState: string): CallOutcome {
    const properties = this.units.get(unit);
    if (properties === undefined) return { ok: false, error: `Unit ${unit} not loaded.` };
    if (properties.activeState !== 'active') {
      return { ok: false, error: 'ThawUnit failed: Unit is not active' };
    }
    properties.freezerState = freezerState;
    return { ok: true };
  }

  async show(unit: string): Promise<Result<UnitProperties>> {
    const properties = this.units.get(unit);
    return properties === undefined
      ? { ok: false, error: 'systemctl gave no answer within 5 s' }
      : { ok: true, value: { ...properties } };
  }

  freeze(unit: string): Promise<CallOutcome> {
    this.calls.push(`freeze ${unit}`);
    return this.freezeCall(unit);
  }

  thaw(unit: string): Promise<CallOutcome> {
    this.calls.push(`thaw ${unit}`);
    return this.thawCall(unit);
  }

  pending(unit: string): boolean {
    return this.hung.has(unit) || this.late.has(unit);
  }

  processed(unit: string): void {
    this.late.delete(unit);
  }

  assumeUnanswered(unit: string): void {
    this.assumed.push(unit);
  }

  busy(): boolean {
    return this.hung.size > 0 || this.late.size > 0;
  }
}
