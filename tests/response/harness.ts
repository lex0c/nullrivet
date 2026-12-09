import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DryRunAdapter } from '../../src/response/adapters/dry-run.ts';
import { type ResponseAdapter, ResponseEngine } from '../../src/response/engine.ts';
import type { ExecutorClient } from '../../src/response/executor/client.ts';
import type { HostView } from '../../src/response/host.ts';
import { Journal } from '../../src/response/journal.ts';
import type { BrokerPolicy } from '../../src/response/policy.ts';
import type { ProcessReader, UnitReader } from '../../src/response/unit-state.ts';
import { MemoryFirewall, policyOf, T0 } from './fixtures.ts';

// A broker on a journal of its own, as the broker's tests start one.

let directory = '';
let opened: ResponseEngine | null = null;
// Closes the broker of the last `setUp`, and removes its directory.
export const tearDown = async (): Promise<void> => {
  await opened?.close();
  opened = null;
  if (directory !== '') rmSync(directory, { recursive: true, force: true });
  directory = '';
};

// A firewall whose next block holds the queue until `release`: `called` resolves once the broker
// calls it.
export const heldAdapter = () => {
  const held = { release: () => {} };
  let called: () => void = () => {};
  const blocking = new Promise<void>((resolve) => {
    called = resolve;
  });
  const adapter = (now: () => number) => {
    const firewall = new MemoryFirewall(now);
    firewall.hold = () =>
      new Promise<void>((resolve) => {
        held.release = () => {
          firewall.hold = null;
          resolve();
        };
        called();
      });
    return firewall;
  };
  return { adapter, called: blocking, release: () => held.release() };
};

// A firewall whose blocks never answer.
export const silentAdapter = (now: () => number): ResponseAdapter => {
  const firewall = new MemoryFirewall(now);
  firewall.hold = () => new Promise(() => {});
  return firewall;
};

export const entriesOf = (path: string): Record<string, unknown>[] =>
  readFileSync(path, 'utf8')
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line));

// A broker on a journal of its own, which `restart` closes and opens again as a new start does.
// `clock.now` runs both clocks; `clock.step` moves the system's alone, as a clock set by hand does.
export const setUp = (
  options: {
    policy?: BrokerPolicy;
    // An adapter, or one made with the broker's monotonic clock, as a firewall's timers run.
    adapter?: ResponseAdapter | ((now: () => number) => ResponseAdapter);
    host?: HostView;
    stop?: string;
    // The executor of the freezes, and how their units and processes are read.
    executor?: ExecutorClient;
    readUnit?: UnitReader;
    readProcess?: ProcessReader;
  } = {},
) => {
  directory = mkdtempSync(join(tmpdir(), 'broker-'));
  const journalPath = join(directory, 'journal.jsonl');
  const stopPath = join(directory, options.stop ?? 'stopped');
  const log: string[] = [];
  const halted: string[] = [];
  const clock = { now: T0 + 60_000, step: 0 };
  const adapter =
    typeof options.adapter === 'function'
      ? options.adapter(() => clock.now)
      : (options.adapter ?? new DryRunAdapter((line) => log.push(line)));
  const host: { view: HostView } = {
    view: options.host ?? { addresses: ['10.0.0.5'], gateways: ['10.0.0.1'] },
  };
  const open = (policy = options.policy ?? policyOf(), given = adapter) => {
    opened = new ResponseEngine({
      policy,
      opened: Journal.open(journalPath),
      stopPath,
      adapter: given,
      host: () => host.view,
      executor: options.executor ?? null,
      readUnit: options.readUnit ?? (async () => ({ ok: false, error: 'no unit is read here' })),
      readProcess:
        options.readProcess ?? (async () => ({ ok: false, error: 'no process is read here' })),
      now: () => clock.now + clock.step,
      monotonic: () => clock.now,
      log: (line) => log.push(line),
      adapterTimeoutMs: 200,
      halt: (why) => halted.push(why),
    });
    return opened;
  };
  const state = { engine: open() };
  return {
    get engine() {
      return state.engine;
    },
    // With another adapter, when one is given, as a broker whose policy names another does.
    async restart(policy?: BrokerPolicy, other?: ResponseAdapter) {
      await state.engine.close();
      state.engine = open(policy, other);
    },
    clock,
    log,
    halted,
    host,
    adapter,
    journalPath,
    stopPath,
  };
};

export const withFirewall = () => {
  const b = setUp({ adapter: (now) => new MemoryFirewall(now) });
  return { b, firewall: b.adapter as MemoryFirewall };
};

export const typesOf = (path: string): unknown[] => entriesOf(path).map((entry) => entry.type);

// Cuts the journal after its entry of `type`, as a crash right after that entry was written leaves
// it.
export const cutAfter = (path: string, type: string): void => {
  const lines = readFileSync(path, 'utf8').trimEnd().split('\n');
  const at = lines.findIndex((line) => JSON.parse(line).type === type);
  writeFileSync(path, `${lines.slice(0, at + 1).join('\n')}\n`);
};
