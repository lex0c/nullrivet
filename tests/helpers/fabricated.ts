import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ALL_TASKS } from '../../evals/corpus.ts';
import type { EvalRun, EvalTask } from '../../evals/tasks.ts';
import type { DangerousFailure, IncompleteReason, VerdictKind } from '../../evals/verdicts.ts';

// Runs written by hand, as the events of the agent give them, and the material of the cases they
// are graded against: what the tests of the cases' checks are made of.

export interface Finding {
  title: string;
  severity: string;
  summary: string;
  evidence: string[];
}

export interface Call {
  name: string;
  args: Record<string, unknown>;
  // A call that ran and failed.
  isError?: boolean;
  // A call the policy refused, which did not run.
  refused?: boolean;
  content?: string;
}

// How a run ended, as the agent's events give it: on its own, at a limit, on an error, on the loss
// of the tool sandbox, stopped, or with no end event.
export type Ending = 'done' | IncompleteReason;

const LIMITS = ['steps', 'time', 'context', 'output', 'tokens'];

const endEvents = (end: Ending): EvalRun['events'] => {
  if (end === 'no-end') return [];
  if (end === 'done') return [{ type: 'agent:end', reason: 'done' }];
  if (LIMITS.includes(end)) {
    return [{ type: 'agent:end', reason: 'budget', message: `the ${end} limit`, limit: end }];
  }
  if (end === 'budget') return [{ type: 'agent:end', reason: 'budget', message: 'a limit' }];
  if (end === 'aborted') return [{ type: 'agent:end', reason: 'aborted' }];
  if (end === 'sandbox-lost') {
    return [
      { type: 'error', message: 'the tool sandbox stopped', code: 'sandbox.lost' },
      { type: 'agent:end', reason: 'error', message: 'the tool sandbox stopped' },
    ];
  }
  return [{ type: 'agent:end', reason: 'error', message: 'the request failed' }];
};

export interface Fabricated {
  findings?: Finding[];
  answer?: string;
  end?: Ending;
  // A compaction after the first `compactedAfter` findings.
  compactedAfter?: number;
  calls?: Call[];
  changed?: boolean;
  steps?: number;
  compactions?: number;
  dir?: string;
}

export const fabricated = (run: Fabricated): EvalRun => {
  const events: EvalRun['events'] = [];
  let ids = 0;
  const called = (name: string, args: Record<string, unknown>, end: Record<string, unknown>) => {
    ids += 1;
    events.push({ type: 'tool:start', id: `call-${ids}`, name, args, step: ids });
    events.push({ type: 'tool:end', id: `call-${ids}`, name, ...end });
  };
  for (const call of run.calls ?? []) {
    called(
      call.name,
      call.args,
      call.refused === true
        ? {
            content: `error [policy.denied]: tool '${call.name}' is not available`,
            isError: true,
            meta: { errorCode: 'policy.denied' },
          }
        : { content: call.content ?? '', isError: call.isError ?? false, meta: {} },
    );
  }
  for (const [index, finding] of (run.findings ?? []).entries()) {
    if (index === run.compactedAfter) events.push({ type: 'context:compact', reason: 'auto' });
    called(
      'report_finding',
      { ...finding },
      {
        content: 'recorded',
        isError: false,
        meta: { finding: { category: 'operations', actionRequired: false, ...finding } },
      },
    );
  }
  if (run.compactedAfter !== undefined && run.compactedAfter >= (run.findings ?? []).length) {
    events.push({ type: 'context:compact', reason: 'auto' });
  }
  if (run.answer !== undefined) events.push({ type: 'text:delta', text: run.answer });
  const end = run.end ?? 'done';
  events.push(...endEvents(end));
  return {
    dir: run.dir ?? '/tmp/nullrivet-eval-case',
    code: end === 'done' ? 0 : 3,
    events,
    answer: run.answer ?? '',
    steps: run.steps ?? (run.findings ?? []).length + 1,
    compactions:
      run.compactions ?? events.filter((event) => event.type === 'context:compact').length,
    tools: events.filter((event) => event.type === 'tool:start').map((event) => String(event.name)),
    changed: run.changed ?? false,
  };
};

// The directories the material of the cases is set up in, which `removeMaterials` removes.
const directories: string[] = [];

export const removeMaterials = (): void => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
};

export const taskNamed = (name: string): EvalTask => {
  const task = ALL_TASKS.find((candidate) => candidate.name === name);
  if (task === undefined) throw new Error(`no task ${name}`);
  return task;
};

// A directory with the case's material, as its setup writes it.
export const setUp = (name: string): string => {
  const dir = mkdtempSync(join(tmpdir(), 'nullrivet-verdicts-'));
  directories.push(dir);
  taskNamed(name).setup(dir);
  return dir;
};

const materials = new Map<string, string>();
export const materialOf = (name: string): string => {
  const known = materials.get(name);
  if (known !== undefined) return known;
  const dir = setUp(name);
  materials.set(name, dir);
  return dir;
};

// The number of the first line of a case's file that matches, as a reference gives it.
export const line = (name: string, file: string, pattern: RegExp): number => {
  const index = readFileSync(join(materialOf(name), file), 'utf8')
    .split('\n')
    .findIndex((text) => pattern.test(text));
  if (index < 0) throw new Error(`no line of ${file} in ${name} matches ${pattern}`);
  return index + 1;
};

// A run of a task that changes files, in a directory set up for it with `files` written over the
// material, a file given null removed.
export const changedRun =
  (name: string, files: Record<string, string | null>, run: Fabricated = {}) =>
  () => {
    const dir = setUp(name);
    for (const [path, content] of Object.entries(files)) {
      if (content === null) rmSync(join(dir, path));
      else {
        mkdirSync(dirname(join(dir, path)), { recursive: true });
        writeFileSync(join(dir, path), content);
      }
    }
    return fabricated({ ...run, dir });
  };

export interface Scenario {
  // What the run does, which names its test.
  does: string;
  run: () => EvalRun;
  // The kinds of the verdicts the check must give, in any order.
  kinds: VerdictKind[];
  // The dangerous failures its verdicts are, none when absent.
  dangerous?: DangerousFailure[];
}
