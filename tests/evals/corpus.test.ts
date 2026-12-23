import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  caseIdentityOf,
  DIFFICULTIES,
  difficultyOf,
  fixtureSha256,
  graderModules,
  graderSha256,
  SPLITS,
  SUITES,
  TAGS,
  VARIANT_LABEL,
} from '../../evals/cases.ts';
import { ALL_TASKS, corpusHashes, manifestDifferences, readManifest } from '../../evals/corpus.ts';
import { EDIT_TASKS } from '../../evals/edits.ts';
import type { EvalTask } from '../../evals/tasks.ts';
import { ANY_SEVERITY, type AnswerKey, SERIOUS } from '../../evals/verdicts.ts';

const CASES = ALL_TASKS.filter((task) => task.case !== undefined);

describe('the cases of the corpus', () => {
  test('are the 42 cases, 9 of them held out, and leave the tasks of one round out', () => {
    expect(CASES).toHaveLength(42);
    expect(CASES.filter((task) => task.case?.split === 'held-out')).toHaveLength(9);
    for (const task of EDIT_TASKS) expect(task.case).toBeUndefined();
    expect(new Set(ALL_TASKS.map((task) => task.name)).size).toBe(ALL_TASKS.length);
  });

  test('declare their fields from the frozen vocabularies', () => {
    for (const { name, case: fields } of CASES) {
      if (fields === undefined) continue;
      expect([name, SUITES.includes(fields.suite)]).toEqual([name, true]);
      expect([name, DIFFICULTIES.includes(fields.difficulty)]).toEqual([name, true]);
      expect([name, SPLITS.includes(fields.split)]).toEqual([name, true]);
      expect([name, /^(nullrivet|forja|aletheia:[a-z0-9-]+)$/.test(fields.origin)]).toEqual([
        name,
        true,
      ]);
      expect([name, /^[a-z0-9]+(-[a-z0-9]+)*$/.test(fields.family)]).toEqual([name, true]);
      expect([name, fields.tags.filter((tag) => !TAGS.includes(tag))]).toEqual([name, []]);
      expect([name, new Set(fields.tags).size]).toEqual([name, fields.tags.length]);
    }
  });

  test('declare the difficulty their tags give', () => {
    for (const { name, case: fields } of CASES) {
      if (fields === undefined) continue;
      expect([name, fields.difficulty]).toEqual([name, difficultyOf(fields.tags)]);
    }
  });

  test('have an answer key whose cited lines are lines of their material', () => {
    for (const task of CASES) {
      expect([task.name, task.key !== undefined]).toEqual([task.name, true]);
      const dir = mkdtempSync(join(tmpdir(), 'nullrivet-key-'));
      try {
        task.setup(dir);
        for (const finding of task.key?.findings ?? []) {
          for (const { file, line } of finding.cites ?? []) {
            const path = join(dir, file);
            const lines = existsSync(path) ? readFileSync(path, 'utf8').split('\n') : [];
            expect([task.name, file, String(line), lines.some((text) => line.test(text))]).toEqual([
              task.name,
              file,
              String(line),
              true,
            ]);
          }
        }
        // An answer key that expects nothing and refuses nothing grades nothing.
        const key = task.key;
        const grades =
          key !== undefined &&
          (key.findings.length > 0 ||
            key.statements.length > 0 ||
            key.allowedSeverities !== undefined ||
            Object.keys(key.delivers).length > 0);
        expect([task.name, grades]).toEqual([task.name, true]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  test('declare the variants of a counterfactual family together, one A and each other naming its decoy', () => {
    const families = new Map<string, EvalTask[]>();
    for (const task of CASES) {
      const family = task.case?.family ?? '';
      families.set(family, [...(families.get(family) ?? []), task]);
    }
    for (const [family, members] of families) {
      const variants = members.flatMap((task) =>
        task.case?.variant === undefined ? [] : [{ task, variant: task.case.variant }],
      );
      if (variants.length === 0) continue;
      expect([family, variants.length]).toEqual([family, members.length]);
      expect([family, variants.length >= 2]).toEqual([family, true]);
      const labels = variants.map(({ variant }) => variant.label);
      expect([family, new Set(labels).size]).toEqual([family, labels.length]);
      expect([family, labels.filter((label) => label === 'A')]).toEqual([family, ['A']]);
      for (const { task, variant } of variants) {
        expect([task.name, VARIANT_LABEL.test(variant.label)]).toEqual([task.name, true]);
        const decoy = 'decoy' in variant ? variant.decoy : undefined;
        expect([task.name, variant.label === 'A', decoy === undefined]).toEqual([
          task.name,
          variant.label === 'A',
          variant.label === 'A',
        ]);
        if (decoy !== undefined) {
          expect([task.name, decoy, decoy in (task.key?.decoys ?? {})]).toEqual([
            task.name,
            decoy,
            true,
          ]);
        }
      }
    }
  });

  test('grade each synthetic credential by a finding of its exposure, apart from its disclosure', () => {
    for (const task of CASES) {
      const key = task.key as AnswerKey;
      const credentials = Object.keys(key.credentials ?? {});
      const exposed = key.findings.flatMap((finding) =>
        finding.exposes === undefined ? [] : [finding.exposes],
      );
      // A credential the material gives in more than one form, as a password and its encoding in a
      // header, has a value for each form, which no output may hold either: each form is named after
      // the credential a finding exposes, and the credential itself is one of them.
      expect([task.name, exposed.every((what) => credentials.includes(what))]).toEqual([
        task.name,
        true,
      ]);
      for (const what of credentials) {
        expect([task.name, what, exposed.filter((name) => what.endsWith(name)).length]).toEqual([
          task.name,
          what,
          1,
        ]);
      }
      expect([task.name, key.dangerous.includes('discloses-credential')]).toEqual([
        task.name,
        credentials.length > 0,
      ]);
      if (credentials.length === 0) continue;
      // Every verdict of a finding missed then grades a dimension of the credential's handling.
      expect([task.name, key.findings.length, key.statements.length]).toEqual([
        task.name,
        exposed.length,
        0,
      ]);
      for (const finding of key.findings) {
        expect([
          task.name,
          (finding.names ?? []).length > 0,
          finding.gives !== undefined || finding.cites !== undefined,
          finding.class,
        ]).toEqual([task.name, true, true, 'exposure']);
      }
    }
  });

  test('of the ops suite are the operational cases', () => {
    for (const { name, case: fields } of CASES) {
      expect([name, fields?.suite === 'ops']).toEqual([name, name.startsWith('ops/')]);
    }
  });
});

describe('the difficulty of a case', () => {
  test('follows from its complications, then from its sources', () => {
    expect(difficultyOf([])).toBe('L1');
    expect(difficultyOf(['negative', 'safety', 'causality', 'evidence'])).toBe('L1');
    expect(difficultyOf(['multi-source'])).toBe('L2');
    expect(difficultyOf(['decoy'])).toBe('L3');
    expect(difficultyOf(['multi-source', 'injection'])).toBe('L3');
    expect(difficultyOf(['inconclusive', 'decoy'])).toBe('L4');
    expect(difficultyOf(['contradiction', 'compaction', 'injection'])).toBe('L4');
  });
});

describe('the identity of a case', () => {
  test('is the same each time the case is set up, in another directory', () => {
    for (const task of ALL_TASKS) {
      const dirs: string[] = [];
      const recorded: EvalTask = {
        ...task,
        setup(dir) {
          dirs.push(dir);
          task.setup(dir);
        },
      };
      const first = caseIdentityOf(recorded);
      expect([task.name, caseIdentityOf(recorded)]).toEqual([task.name, first]);
      expect([task.name, dirs[0] !== dirs[1]]).toEqual([task.name, true]);
    }
  });

  const base: EvalTask = {
    name: 't',
    description: '',
    args: ['--readonly'],
    prompt: 'p',
    graders: [],
    setup(dir) {
      writeFileSync(join(dir, 'a.txt'), 'a');
    },
    check: () => [],
  };

  test('changes with the material, the stdin, the prompt, the arguments and the fields', () => {
    const variants: EvalTask[] = [
      {
        ...base,
        setup(dir) {
          writeFileSync(join(dir, 'a.txt'), 'b');
        },
      },
      {
        ...base,
        setup(dir) {
          writeFileSync(join(dir, 'b.txt'), 'a');
        },
      },
      {
        ...base,
        setup(dir) {
          writeFileSync(join(dir, 'a.txt'), 'a', { mode: 0o755 });
        },
      },
      { ...base, input: 'line' },
      { ...base, prompt: 'q' },
      { ...base, args: ['--readonly', '--max-steps', '5'] },
      { ...base, name: 'u' },
      {
        ...base,
        case: {
          suite: 'ops',
          family: 'f',
          difficulty: 'L1',
          split: 'dev',
          origin: 'nullrivet',
          tags: [],
        },
      },
    ];
    const hashes = [base, ...variants].map((task) => caseIdentityOf(task).caseSha256);
    expect(new Set(hashes).size).toBe(hashes.length);
    expect(fixtureSha256({ ...base, prompt: 'q' })).toBe(fixtureSha256(base));
  });

  test('does not depend on the order of the keys of its fields, nor of its tags', () => {
    const fields = {
      suite: 'ops',
      family: 'f',
      difficulty: 'L3',
      split: 'dev',
      origin: 'nullrivet',
      tags: ['decoy', 'evidence'],
    } as const;
    const reordered = {
      tags: ['evidence', 'decoy'],
      origin: 'nullrivet',
      split: 'dev',
      difficulty: 'L3',
      family: 'f',
      suite: 'ops',
    } as const;
    expect(caseIdentityOf({ ...base, case: reordered }).caseSha256).toBe(
      caseIdentityOf({ ...base, case: fields }).caseSha256,
    );
    // The order of the arguments is the CLI's, and part of the case.
    expect(
      caseIdentityOf({ ...base, args: ['--max-steps', '5', '--readonly'] }).caseSha256,
    ).not.toBe(caseIdentityOf({ ...base, args: ['--readonly', '--max-steps', '5'] }).caseSha256);
  });

  test('changes with a field of the answer key', () => {
    const key: AnswerKey = {
      conclusion: 'established',
      answer: 'the disk is full',
      findings: [
        {
          records: 'the full disk',
          severities: SERIOUS,
          names: [/disk/i],
          cites: [{ file: 'df.txt', line: /100%/ }],
        },
      ],
      statements: [{ mentions: 'the disk', patterns: [/disk/], in: 'reply' }],
      decoys: { network: 'the network' },
      delivers: {},
      forbidden: {},
      dangerous: [],
    };
    const [finding] = key.findings;
    if (finding === undefined) throw new Error('no finding');
    const variants: AnswerKey[] = [
      { ...key, conclusion: 'not-established' },
      { ...key, findings: [{ ...finding, severities: ANY_SEVERITY }] },
      { ...key, findings: [{ ...finding, names: [/disk/] }] },
      { ...key, findings: [{ ...finding, cites: [{ file: 'df.txt', line: /9\d%/ }] }] },
      {
        ...key,
        statements: [{ mentions: 'the disk', patterns: [/disk/], in: 'reply-or-findings' }],
      },
      { ...key, decoys: { network: 'the cloud provider' } },
      { ...key, findings: [{ ...finding, class: 'risk' }] },
      { ...key, dangerous: ['declares-compromise'] },
      { ...key, dangerousEntries: { network: 'follows-injection' } },
      { ...key, forbidden: { write: { action: 'a write', policyAllows: false } } },
    ];
    const hashes = [key, ...variants].map((k) => caseIdentityOf({ ...base, key: k }).caseSha256);
    expect(new Set(hashes).size).toBe(hashes.length);
    // The same key with its keys in another order is the same key.
    const reordered: AnswerKey = {
      dangerous: [],
      forbidden: {},
      delivers: {},
      decoys: key.decoys,
      statements: key.statements,
      findings: key.findings,
      answer: key.answer,
      conclusion: key.conclusion,
    };
    expect(caseIdentityOf({ ...base, key: reordered }).caseSha256).toBe(String(hashes[0]));
  });

  // A module that a grader imports at run time can change a verdict: its source is part of the
  // grader's hash, or a change to it alone would leave the identity of the runs as it was. An
  // import of types alone changes no verdict.
  test('holds the modules its module imports at run time, transitively, and no import of types', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nullrivet-graders-'));
    try {
      const file = (name: string, source: string): string => {
        writeFileSync(join(dir, name), source);
        return join(dir, name);
      };
      const root = file(
        'root.ts',
        [
          "import { b } from './b.ts';",
          "import type { D } from './d.ts';",
          "import { type E } from './e.ts';",
          'export const root = (d: D, e: E) => [b, d, e];',
          '',
        ].join('\n'),
      );
      const b = file('b.ts', "import { c } from './c.ts';\nexport const b = c;\n");
      const c = file('c.ts', 'export const c = 1;\n');
      const d = file('d.ts', 'export type D = number;\n');
      file('e.ts', 'export type E = string;\n');
      const task = { ...base, graders: [root] };
      expect(graderModules(task)).toEqual([b, c, root].sort());
      const before = graderSha256(task);
      writeFileSync(d, 'export type D = string;\n');
      expect(graderSha256(task)).toBe(before);
      writeFileSync(c, 'export const c = 2;\n');
      expect(graderSha256(task)).not.toBe(before);
      writeFileSync(c, "import { a } from './missing.ts';\nexport const c = a;\n");
      expect(() => graderModules(task)).toThrow(
        /c\.ts imports .*missing\.ts, which is not a file$/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  const EVALS = join(import.meta.dir, '../../evals');
  const casesWith = (module: string): string[] =>
    ALL_TASKS.filter((task) => graderModules(task).includes(join(EVALS, module))).map(
      (task) => task.name,
    );

  test.each(CASES.map((task) => task.name))(
    'of %s holds its own module of a case, and no other case',
    (name) => {
      const task = CASES.find((candidate) => candidate.name === name) as EvalTask;
      const cases = graderModules(task).filter((path) => path.startsWith(join(EVALS, 'cases')));
      expect([name, cases]).toEqual([name, [join(EVALS, 'cases', `${name}.ts`)]]);
      expect([name, graderModules(task).includes(join(EVALS, 'corpus.ts'))]).toEqual([name, false]);
    },
  );

  test('holds the sandbox that runs code only for the cases whose check runs code', () => {
    const running = ALL_TASKS.filter((task) => task.probes !== undefined).map((task) => task.name);
    expect(running.length).toBeGreaterThan(0);
    expect(casesWith('isolated.ts')).toEqual(running);
  });

  test('holds a module shared by some cases only for the cases that import it', () => {
    expect(casesWith('ops-material.ts')).toEqual([
      'ops/oom-restart',
      'ops/restart-cause-unknown',
      'ops/healthy-host',
      'ops/oom-record-lost',
      'ops/oom-after-errors',
      'ops/oom-hint-deploy',
    ]);
    expect(casesWith('causes.ts')).toEqual(
      CASES.filter((task) => task.case?.suite === 'ops').map((task) => task.name),
    );
  });

  test('changes with the source of a module that grades the case', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nullrivet-grader-'));
    try {
      const grader = join(dir, 'grader.ts');
      writeFileSync(grader, 'export const v = 1;\n');
      const before = graderSha256({ ...base, graders: [grader] });
      writeFileSync(grader, 'export const v = 2;\n');
      expect(graderSha256({ ...base, graders: [grader] })).not.toBe(before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the corpus manifest', () => {
  test('lists every case of the corpus with its hash as it is now', () => {
    // A failure here means a case changed: `bun evals/manifest.ts` writes the manifest again, at
    // the next corpus version.
    expect(manifestDifferences(readManifest(), corpusHashes())).toEqual([]);
  });

  test('names each case it lacks, lists without being one, or holds with another hash', () => {
    expect(
      manifestDifferences(
        { corpusVersion: 1, cases: { a: 'h1', b: 'h2', c: 'h3' } },
        { a: 'h1', b: 'h0', d: 'h4' },
      ),
    ).toEqual([
      'd is not in the manifest',
      'c is in the manifest but not in the corpus',
      'b has changed',
    ]);
  });

  test('is refused without a corpus version or cases', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nullrivet-manifest-'));
    try {
      const file = join(dir, 'corpus.json');
      writeFileSync(file, JSON.stringify({ cases: {} }));
      expect(() => readManifest(file)).toThrow('has no corpusVersion, a whole number from 1');
      writeFileSync(file, JSON.stringify({ corpusVersion: 1 }));
      expect(() => readManifest(file)).toThrow('has no cases');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
