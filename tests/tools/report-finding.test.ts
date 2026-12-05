import { describe, expect, test } from 'bun:test';
import { InvalidArgumentError } from '../../src/tools/args.ts';
import { createReportFindingTool, MAX_FINDINGS } from '../../src/tools/report-finding.ts';

const ctx = { cwd: '/tmp', signal: new AbortController().signal };

const valid = {
  title: '  Repeated SSH authentication failures from one address ',
  severity: 'high',
  category: 'authentication',
  summary: '40 failures for root from 10.0.0.7 within a minute.',
};

describe('report_finding', () => {
  test('records a finding in the meta of its result, which the model never reads back', async () => {
    const tool = createReportFindingTool();
    const result = await tool.execute(
      {
        ...valid,
        evidence: ['batch:3', 'auth.log:120'],
        actionRequired: true,
        action: 'Block it.',
      },
      ctx,
    );
    expect(result).toEqual({
      content: 'Finding 1 recorded.',
      isError: false,
      meta: {
        finding: {
          title: 'Repeated SSH authentication failures from one address',
          severity: 'high',
          category: 'authentication',
          summary: valid.summary,
          evidence: ['batch:3', 'auth.log:120'],
          actionRequired: true,
          action: 'Block it.',
        },
      },
    });
    expect((await tool.execute(valid, ctx)).meta).toEqual({
      finding: { ...valid, title: valid.title.trim(), evidence: [], actionRequired: false },
    });
  });

  test('refuses a finding whose fields are missing, malformed or too long, naming the field', async () => {
    const tool = createReportFindingTool();
    const cases: [Record<string, unknown>, string][] = [
      [{ ...valid, title: '' }, "'title' must not be empty"],
      [{ ...valid, title: 'one\ntwo' }, "'title' must be a single line"],
      [{ ...valid, title: 'x'.repeat(201) }, "'title' must be at most 200 characters"],
      [{ ...valid, severity: 'severe' }, "'severity' must be one of info, low, medium"],
      [{ ...valid, category: undefined }, "'category' must be a string"],
      [{ ...valid, summary: 'x'.repeat(4097) }, "'summary' must be at most 4096 characters"],
      [{ ...valid, evidence: 'auth.log:1' }, "'evidence' must be an array of strings"],
      [{ ...valid, evidence: Array(21).fill('a:1') }, "'evidence' must hold at most 20"],
      [{ ...valid, evidence: ['a:1', ' '] }, "'evidence[1]' is empty"],
      [{ ...valid, evidence: ['a\nb'] }, "'evidence[0]' must be a single line"],
      [{ ...valid, actionRequired: true }, "'action' must say what to do"],
      [
        { ...valid, actionRequired: false, action: 'Block it.' },
        "'action' is given with 'actionRequired': false",
      ],
      [{ ...valid, actionRequired: 'yes' }, "'actionRequired' must be a boolean"],
    ];
    for (const [input, message] of cases) {
      const outcome = await tool.execute(input, ctx).then(
        () => 'recorded',
        (error: unknown) => error,
      );
      expect(outcome).toBeInstanceOf(InvalidArgumentError);
      expect((outcome as Error).message).toContain(message);
    }
    const refusedText: [Record<string, unknown>, string][] = [
      [{ ...valid, title: '   ' }, "'title' must not be blank"],
      [{ ...valid, category: ' \t ' }, "'category' must not be blank"],
      [{ ...valid, summary: '\n  ' }, "'summary' must not be blank"],
      [{ ...valid, title: 'ok\u2028second line' }, "'title' must be a single line of text"],
      [{ ...valid, title: 'ok\u001b[2Kerased' }, "'title' must be a single line of text"],
      [{ ...valid, title: 'ok\u202ereversed' }, "'title' must be a single line of text"],
      [{ ...valid, evidence: ['a:1\u0085b'] }, "'evidence[0]' must be a single line of text"],
      [{ ...valid, summary: 'see\u001b]52;c;eA==\u0007' }, "'summary' must be text"],
      [{ ...valid, summary: 'a\rb' }, "'summary' must be text"],
    ];
    for (const [input, message] of refusedText) {
      const outcome = await tool.execute(input, ctx).then(
        () => 'recorded',
        (error: unknown) => error,
      );
      expect(outcome).toBeInstanceOf(InvalidArgumentError);
      expect((outcome as Error).message).toContain(message);
    }
    // A refused call records nothing.
    expect((await tool.execute(valid, ctx)).content).toBe('Finding 1 recorded.');
  });

  test('states in its schema the limits its validation enforces', async () => {
    const tool = createReportFindingTool();
    const properties = tool.inputSchema.properties as Record<
      string,
      { maxLength: number; maxItems: number; items: { maxLength: number }; description: string }
    >;
    const outcome = (input: Record<string, unknown>): Promise<string> =>
      tool.execute(input, ctx).then(
        () => 'recorded',
        () => 'refused',
      );
    const at = (max: number | undefined): string => 'x'.repeat(max ?? 0);
    for (const key of ['title', 'category', 'summary']) {
      const max = properties[key]?.maxLength;
      expect(max).toBeGreaterThan(0);
      expect(await outcome({ ...valid, [key]: at(max) })).toBe('recorded');
      expect(await outcome({ ...valid, [key]: `${at(max)}x` })).toBe('refused');
    }
    const action = properties.action?.maxLength;
    expect(await outcome({ ...valid, actionRequired: true, action: at(action) })).toBe('recorded');
    expect(await outcome({ ...valid, actionRequired: true, action: `${at(action)}x` })).toBe(
      'refused',
    );
    const item = properties.evidence?.items.maxLength;
    expect(await outcome({ ...valid, evidence: [at(item)] })).toBe('recorded');
    expect(await outcome({ ...valid, evidence: [`${at(item)}x`] })).toBe('refused');
    const items = properties.evidence?.maxItems ?? 0;
    expect(await outcome({ ...valid, evidence: Array(items).fill('a:1') })).toBe('recorded');
    expect(await outcome({ ...valid, evidence: Array(items + 1).fill('a:1') })).toBe('refused');
    expect(properties.action?.description).toContain('Required when actionRequired is true');
    expect(properties.actionRequired?.description).toContain('true when action is given');
  });

  test('takes an action given without actionRequired as one a person needs to take', async () => {
    const tool = createReportFindingTool();
    const result = await tool.execute({ ...valid, action: 'Block it.' }, ctx);
    expect((result.meta as { finding: Record<string, unknown> }).finding).toMatchObject({
      actionRequired: true,
      action: 'Block it.',
    });
    const blank = await tool.execute({ ...valid, action: ' ' }, ctx);
    expect((blank.meta as { finding: Record<string, unknown> }).finding).toEqual({
      ...valid,
      title: valid.title.trim(),
      evidence: [],
      actionRequired: false,
    });
  });

  test('trims the severity, as every other field', async () => {
    const tool = createReportFindingTool();
    const result = await tool.execute({ ...valid, severity: ' high\n' }, ctx);
    expect((result.meta as { finding: { severity: string } }).finding.severity).toBe('high');
  });

  test('keeps the lines and tabs of a summary, and takes a blank action as none', async () => {
    const tool = createReportFindingTool();
    const result = await tool.execute(
      {
        ...valid,
        summary: 'first line\r\n\tindented line\nlast line',
        evidence: [' auth.log:12 '],
        actionRequired: false,
        action: '',
      },
      ctx,
    );
    expect(result.meta).toEqual({
      finding: {
        ...valid,
        title: valid.title.trim(),
        summary: 'first line\n\tindented line\nlast line',
        evidence: ['auth.log:12'],
        actionRequired: false,
      },
    });
  });

  test(`records at most ${MAX_FINDINGS} findings per task, each tool its own`, async () => {
    const tool = createReportFindingTool();
    for (let n = 1; n <= MAX_FINDINGS; n += 1) {
      expect((await tool.execute(valid, ctx)).content).toBe(`Finding ${n} recorded.`);
    }
    const past = await tool.execute(valid, ctx);
    expect(past.isError).toBe(true);
    expect(past.content).toStartWith('error [finding.limit]');
    expect((await createReportFindingTool().execute(valid, ctx)).isError).toBe(false);
  });

  test('is a read tool that runs on the host, so readonly offers it and no sandbox runs it', () => {
    const tool = createReportFindingTool();
    expect(tool.effect).toBe('read');
    expect(tool.runsOnHost).toBe(true);
  });
});
