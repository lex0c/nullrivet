import { describe, expect, test } from 'bun:test';
import { Investigation, MAX_EVIDENCE_TEXT_BYTES } from '../../src/agent/investigation.ts';
import {
  createConcludeTool,
  createEvidenceReadTool,
  createHypothesisTool,
  MAX_HYPOTHESES,
  withEvidence,
} from '../../src/agent/investigation-tools.ts';
import { InvalidArgumentError } from '../../src/tools/args.ts';
import { readFileTool } from '../../src/tools/read-file.ts';
import { createReportFindingTool } from '../../src/tools/report-finding.ts';
import type { Tool, ToolResult } from '../../src/tools/types.ts';

const ctx = { cwd: '/tmp', signal: new AbortController().signal };

const grep: Tool = {
  name: 'grep',
  description: 'grep',
  inputSchema: { type: 'object' },
  effect: 'read',
  execute: async () => ({ content: '', isError: false }),
};

// An investigation whose E1 is the attached alert and E2 and E3 are what grep calls found.
const investigated = () => {
  const investigation = new Investigation();
  investigation.evidence.recordInput('ALERT: worker OOM on host-7');
  const found = (content: string): ToolResult => ({ content, isError: false });
  investigation.evidence.present(
    grep,
    { id: 'g1', input: {} },
    found('10:20:11 oom-kill: worker\n10:20:12 worker restarted'),
    true,
  );
  investigation.evidence.present(grep, { id: 'g2', input: {} }, found('10:19:00 deploy v2'), true);
  return investigation;
};

describe('evidence_read', () => {
  const withItems = () => {
    const investigation = new Investigation();
    investigation.evidence.recordInput('alert\nfrom host-7');
    investigation.evidence.present(
      readFileTool,
      { id: 'r1', input: { path: 'app.log' } },
      {
        content: 'b\nc\nd',
        isError: false,
        meta: { offset: 1, linesReturned: 3, totalLines: 4 },
      },
      true,
    );
    return { read: createEvidenceReadTool(investigation) };
  };

  test('returns an item with what it is, its lines numbered from where they start', async () => {
    const { read } = withItems();
    expect((await read.execute({ id: 'E1' }, ctx)).content).toBe(
      '[evidence E1: input, from the material attached to the task]\n1\talert\n2\tfrom host-7',
    );
    expect((await read.execute({ id: ' E2 ' }, ctx)).content).toBe(
      '[evidence E2: observation, from read_file {"path":"app.log"}]\n2\tb\n3\tc\n4\td',
    );
  });

  test('returns a window of the lines, and says where the rest starts', async () => {
    const { read } = withItems();
    const window = await read.execute({ id: 'E2', offset: 1, limit: 1 }, ctx);
    expect(window.content).toBe(
      '[evidence E2: observation, from read_file {"path":"app.log"}]\n3\tc\n[evidence_read: showing lines 2-2 of 3 of E2; call evidence_read with offset=2 to continue.]',
    );
    expect((await read.execute({ id: 'E2', offset: 3 }, ctx)).content).toBe(
      '[evidence_read: offset 3 is past the end of E2, which has 3 line(s)]',
    );
  });

  test('refuses an id the task does not have, and says where ids are', async () => {
    const { read } = withItems();
    const unknown = await read.execute({ id: 'E9' }, ctx);
    expect(unknown.isError).toBe(true);
    expect(unknown.content).toStartWith(
      'error [investigation.unknown_evidence]: this task has no evidence E9',
    );
  });

  test('says when the text of an item was not kept', async () => {
    const investigation = new Investigation();
    investigation.evidence.recordInput('x'.repeat(MAX_EVIDENCE_TEXT_BYTES));
    investigation.evidence.recordInput('y');
    const result = await createEvidenceReadTool(investigation).execute({ id: 'E2' }, ctx);
    expect(result.content).toStartWith('error [investigation.evidence_not_kept]');
  });

  test('is, as the other tools of an investigation, a read tool that runs on the host', () => {
    const investigation = new Investigation();
    for (const created of [
      createEvidenceReadTool(investigation),
      createHypothesisTool(investigation),
      createConcludeTool(investigation),
    ]) {
      expect(created.effect).toBe('read');
      expect(created.runsOnHost).toBe(true);
    }
  });
});

describe('hypothesis', () => {
  test('records a new hypothesis under the next id, pending unless given', async () => {
    const investigation = investigated();
    const hypothesis = createHypothesisTool(investigation);
    const first = await hypothesis.execute({ statement: ' The kernel killed the worker ' }, ctx);
    expect(first.content).toBe('H1 recorded: pending; supporting none; contradicting none.');
    expect(first.meta).toEqual({
      investigation: {
        hypothesis: {
          id: 'H1',
          statement: 'The kernel killed the worker',
          status: 'pending',
          supportingEvidenceIds: [],
          contradictingEvidenceIds: [],
          openQuestions: [],
        },
      },
    });
    const second = await hypothesis.execute(
      { id: '', statement: 'The deploy broke it', contradictingEvidenceIds: ['E3'] },
      ctx,
    );
    expect(second.content).toBe('H2 recorded: pending; supporting none; contradicting E3.');
  });

  test('adds the evidence an update gives, and replaces its questions', async () => {
    const investigation = investigated();
    const hypothesis = createHypothesisTool(investigation);
    await hypothesis.execute(
      { statement: 'OOM', supportingEvidenceIds: ['E1'], openQuestions: ['Which limit?'] },
      ctx,
    );
    const updated = await hypothesis.execute(
      { id: 'H1', status: 'supported', supportingEvidenceIds: ['E2', 'E1'], openQuestions: [] },
      ctx,
    );
    expect(updated.content).toBe('H1 updated: supported; supporting E1, E2; contradicting none.');
    expect(investigation.hypotheses.get('H1')).toMatchObject({
      statement: 'OOM',
      openQuestions: [],
    });
  });

  test('refuses a supported hypothesis without evidence a call observed', async () => {
    const investigation = investigated();
    const hypothesis = createHypothesisTool(investigation);
    const refused = await hypothesis.execute(
      { statement: 'OOM', status: 'supported', supportingEvidenceIds: ['E1'] },
      ctx,
    );
    expect(refused.content).toStartWith(
      'error [investigation.unsupported]: a new hypothesis cannot be supported without evidence a call observed',
    );
    expect(investigation.hypotheses.size).toBe(0);
    const contradicted = await hypothesis.execute({ statement: 'x', status: 'contradicted' }, ctx);
    expect(contradicted.content).toStartWith('error [investigation.unsupported]');
  });

  test('refuses ids the task does not have, naming each, and records nothing', async () => {
    const investigation = investigated();
    const hypothesis = createHypothesisTool(investigation);
    expect(
      (await hypothesis.execute({ statement: 'x', supportingEvidenceIds: ['E2', 'E8', 'E9'] }, ctx))
        .content,
    ).toStartWith('error [investigation.unknown_evidence]: this task has no evidence E8, E9');
    expect(
      (await hypothesis.execute({ id: 'H4', status: 'inconclusive' }, ctx)).content,
    ).toStartWith('error [investigation.unknown_hypothesis]: this task has no hypothesis H4');
    expect(investigation.hypotheses.size).toBe(0);
  });

  test('refuses malformed arguments, naming the field', async () => {
    const hypothesis = createHypothesisTool(investigated());
    await expect(hypothesis.execute({}, ctx)).rejects.toThrow(
      "'statement' is required to record a new hypothesis",
    );
    await expect(hypothesis.execute({ id: 'h1', status: 'pending' }, ctx)).rejects.toThrow(
      '\'id\' is "h1", which is not a hypothesis id such as H2',
    );
    await expect(hypothesis.execute({ statement: 'x', status: 'confirmed' }, ctx)).rejects.toThrow(
      "'status' must be one of pending, supported, contradicted, inconclusive, got 'confirmed'",
    );
    await expect(
      hypothesis.execute({ statement: 'x', supportingEvidenceIds: ['app.log:3'] }, ctx),
    ).rejects.toThrow('\'supportingEvidenceIds\' holds "app.log:3", which is not an id such as E3');
    await expect(hypothesis.execute({ statement: 'a\nb' }, ctx)).rejects.toThrow(
      "'statement' must be a single line",
    );
    await expect(
      hypothesis.execute({ statement: 'x', openQuestions: ['1', '2', '3', '4', '5', '6'] }, ctx),
    ).rejects.toThrow(InvalidArgumentError);
  });

  test('bounds the evidence a hypothesis accumulates across updates', async () => {
    const investigation = new Investigation();
    for (let n = 0; n < 25; n++) {
      investigation.evidence.present(
        grep,
        { id: `g${n}`, input: {} },
        { content: '', isError: false },
        true,
      );
    }
    const ids = (from: number, to: number) =>
      Array.from({ length: to - from + 1 }, (_, i) => `E${from + i}`);
    const hypothesis = createHypothesisTool(investigation);
    await hypothesis.execute({ statement: 'x', supportingEvidenceIds: ids(1, 15) }, ctx);
    const refused = await hypothesis.execute({ id: 'H1', supportingEvidenceIds: ids(14, 21) }, ctx);
    expect(refused.content).toStartWith(
      'error [investigation.evidence_limit]: H1 would cite 21 items in supportingEvidenceIds, past 20',
    );
    expect(investigation.hypotheses.get('H1')?.supportingEvidenceIds).toHaveLength(15);
    const added = await hypothesis.execute({ id: 'H1', supportingEvidenceIds: ids(16, 20) }, ctx);
    expect(added.isError).toBe(false);
    expect(investigation.hypotheses.get('H1')?.supportingEvidenceIds).toHaveLength(20);
  });

  test(`records at most ${MAX_HYPOTHESES} hypotheses per task`, async () => {
    const hypothesis = createHypothesisTool(investigated());
    for (let n = 1; n <= MAX_HYPOTHESES; n++) {
      expect((await hypothesis.execute({ statement: `h${n}` }, ctx)).isError).toBe(false);
    }
    expect((await hypothesis.execute({ statement: 'one more' }, ctx)).content).toStartWith(
      'error [investigation.hypothesis_limit]',
    );
  });
});

describe('conclude', () => {
  test('records the assessment, and replaces it on a later call', async () => {
    const investigation = investigated();
    await createHypothesisTool(investigation).execute({ statement: 'OOM' }, ctx);
    const conclude = createConcludeTool(investigation);
    const first = await conclude.execute(
      {
        assessment: 'incident_supported',
        confidence: 'high',
        hypothesisIds: ['H1'],
        evidenceIds: ['E1', 'E2'],
        limitations: ['  No history of the limit  ', ''],
      },
      ctx,
    );
    expect(first.content).toBe('Conclusion recorded: incident_supported, confidence high.');
    expect(first.meta).toEqual({
      investigation: {
        conclusion: {
          assessment: 'incident_supported',
          confidence: 'high',
          hypothesisIds: ['H1'],
          evidenceIds: ['E1', 'E2'],
          limitations: ['No history of the limit'],
        },
      },
    });
    const second = await conclude.execute({ assessment: 'inconclusive', confidence: 'low' }, ctx);
    expect(second.content).toBe('Conclusion replaced: inconclusive, confidence low.');
    expect(investigation.conclusion?.assessment).toBe('inconclusive');
  });

  test('refuses a supported or benign assessment resting on the attached material alone', async () => {
    const investigation = investigated();
    const conclude = createConcludeTool(investigation);
    for (const assessment of ['incident_supported', 'likely_benign']) {
      const refused = await conclude.execute(
        { assessment, confidence: 'high', evidenceIds: ['E1'] },
        ctx,
      );
      expect(refused.content).toStartWith(
        `error [investigation.unsupported]: an assessment of ${assessment} needs evidence a call observed`,
      );
    }
    expect(investigation.conclusion).toBeUndefined();
  });

  test('refuses ids the task does not have, and malformed arguments', async () => {
    const conclude = createConcludeTool(investigated());
    expect(
      (
        await conclude.execute(
          { assessment: 'inconclusive', confidence: 'low', hypothesisIds: ['H1'] },
          ctx,
        )
      ).content,
    ).toStartWith('error [investigation.unknown_hypothesis]: this task has no hypothesis H1');
    expect(
      (
        await conclude.execute(
          { assessment: 'inconclusive', confidence: 'low', evidenceIds: ['E7'] },
          ctx,
        )
      ).content,
    ).toStartWith('error [investigation.unknown_evidence]');
    await expect(conclude.execute({ confidence: 'low' }, ctx)).rejects.toThrow(
      "'assessment' is required",
    );
    await expect(
      conclude.execute({ assessment: 'benign', confidence: 'low' }, ctx),
    ).rejects.toThrow(
      "'assessment' must be one of incident_supported, likely_benign, inconclusive",
    );
  });
});

describe('report_finding in an evidence-driven investigation', () => {
  const valid = {
    title: 'The worker was killed for memory',
    severity: 'medium',
    category: 'availability',
    summary: 'The kernel killed it at 10:20:11.',
  };
  const tool = (investigation = investigated()) =>
    withEvidence(createReportFindingTool(), investigation);

  test('records the ids, the confidence, and the line of each quote without its text', async () => {
    const investigation = investigated();
    await createHypothesisTool(investigation).execute({ statement: 'OOM' }, ctx);
    const result = await tool(investigation).execute(
      {
        ...valid,
        evidenceIds: [' E2', 'E2'],
        hypothesisIds: ['H1'],
        confidence: 'high',
        quotes: [
          { evidenceId: 'E2', text: ' worker restarted ' },
          { evidenceId: 'E1', text: 'worker OOM' },
        ],
      },
      ctx,
    );
    expect(result.content).toBe('Finding 1 recorded.');
    expect(result.meta?.finding).toMatchObject({
      title: valid.title,
      evidenceIds: ['E2', 'E1'],
      hypothesisIds: ['H1'],
      confidence: 'high',
      quotes: [
        { evidenceId: 'E2', line: 2 },
        { evidenceId: 'E1', line: 1 },
      ],
    });
    expect(JSON.stringify(result.meta)).not.toContain('restarted');
  });

  test('refuses a quote that does not occur in its evidence, and records nothing', async () => {
    const reportFinding = tool();
    const refused = await reportFinding.execute(
      {
        ...valid,
        evidenceIds: ['E2'],
        confidence: 'high',
        quotes: [{ evidenceId: 'E2', text: 'oom-kill: daemon' }],
      },
      ctx,
    );
    expect(refused.content).toStartWith('error [investigation.quote_mismatch]');
    await expect(
      reportFinding.execute(
        {
          ...valid,
          evidenceIds: ['E2'],
          confidence: 'high',
          quotes: [{ evidenceId: 'E2', text: 'oom-kill: worker\n10:20:12' }],
        },
        ctx,
      ),
    ).rejects.toThrow("'quotes[0].text' must be one line; quote each line apart");
    const moved = await reportFinding.execute(
      {
        ...valid,
        evidenceIds: ['E2'],
        confidence: 'high',
        quotes: [{ evidenceId: 'E3', text: 'oom-kill' }],
      },
      ctx,
    );
    expect(moved.content).toStartWith(
      'error [investigation.quote_mismatch]: quotes[0] does not occur in E3',
    );
    const recorded = await reportFinding.execute(
      { ...valid, evidenceIds: ['E2'], confidence: 'low' },
      ctx,
    );
    expect(recorded.content).toBe('Finding 1 recorded.');
  });

  test('refuses ids the task does not have', async () => {
    const reportFinding = tool();
    expect(
      (
        await reportFinding.execute(
          { ...valid, evidenceIds: ['E2', 'E5', 'E12'], confidence: 'low' },
          ctx,
        )
      ).content,
    ).toStartWith('error [investigation.unknown_evidence]: this task has no evidence E5, E12');
    expect(
      (
        await reportFinding.execute(
          { ...valid, evidenceIds: ['E2'], hypothesisIds: ['H1'], confidence: 'low' },
          ctx,
        )
      ).content,
    ).toStartWith('error [investigation.unknown_hypothesis]');
  });

  test('refuses a finding without ids or confidence, or with malformed ones', async () => {
    const reportFinding = tool();
    await expect(reportFinding.execute({ ...valid, confidence: 'low' }, ctx)).rejects.toThrow(
      "'evidenceIds' must name the evidence",
    );
    await expect(reportFinding.execute({ ...valid, evidenceIds: ['E2'] }, ctx)).rejects.toThrow(
      "'confidence' is required",
    );
    await expect(
      reportFinding.execute({ ...valid, evidenceIds: ['E0'], confidence: 'low' }, ctx),
    ).rejects.toThrow('\'evidenceIds\' holds "E0", which is not an id such as E3');
    await expect(
      reportFinding.execute(
        { ...valid, evidenceIds: ['E2'], confidence: 'low', quotes: [{ evidenceId: 'E2' }] },
        ctx,
      ),
    ).rejects.toThrow("'quotes[0].text' must be the text quoted");
    await expect(
      reportFinding.execute(
        {
          ...valid,
          evidenceIds: ['E2'],
          confidence: 'low',
          quotes: [{ evidenceId: 'x', text: 'y' }],
        },
        ctx,
      ),
    ).rejects.toThrow("'quotes[0].evidenceId' must be an evidence id such as E3");
  });

  test('takes the evidence of its quotes as evidence it rests on', async () => {
    const result = await tool().execute(
      {
        ...valid,
        evidenceIds: [],
        confidence: 'low',
        quotes: [{ evidenceId: 'E3', text: 'deploy v2' }],
      },
      ctx,
    );
    expect(result.meta?.finding).toMatchObject({
      evidenceIds: ['E3'],
      quotes: [{ evidenceId: 'E3', line: 1 }],
    });
  });

  test('validates the fields of every finding, and counts only those recorded', async () => {
    const reportFinding = tool();
    await expect(
      reportFinding.execute({ ...valid, title: '', evidenceIds: ['E2'], confidence: 'low' }, ctx),
    ).rejects.toThrow(InvalidArgumentError);
    expect(
      (await reportFinding.execute({ ...valid, evidenceIds: ['E2'], confidence: 'low' }, ctx))
        .content,
    ).toBe('Finding 1 recorded.');
  });

  test('states the ids, the confidence and the quotes in its schema and description', () => {
    const reportFinding = tool();
    const schema = reportFinding.inputSchema as {
      properties: Record<string, unknown>;
      required: readonly string[];
    };
    expect(schema.required).toEqual([
      'title',
      'severity',
      'category',
      'summary',
      'evidenceIds',
      'confidence',
    ]);
    expect(Object.keys(schema.properties)).toEqual(
      expect.arrayContaining(['evidenceIds', 'hypothesisIds', 'confidence', 'quotes']),
    );
    expect(reportFinding.description).toContain('evidenceIds');
    expect(JSON.stringify(createReportFindingTool().inputSchema)).not.toContain('evidenceIds');
  });
});
