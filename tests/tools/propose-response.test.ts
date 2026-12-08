import { describe, expect, test } from 'bun:test';
import type { ResponseActionLimits } from '../../src/response/actions.ts';
import { InvalidArgumentError } from '../../src/tools/args.ts';
import {
  createProposeResponseTool,
  MAX_PROPOSALS,
  parseProposal,
} from '../../src/tools/propose-response.ts';
import { createReportFindingTool, type TaskRecords } from '../../src/tools/report-finding.ts';

const ctx = { cwd: '/tmp', signal: new AbortController().signal };
const actions = { 'firewall.block_ip': { maxSeconds: 1800 } };

const valid = {
  action: 'firewall.block_ip' as const,
  finding: 1,
  address: '203.0.113.77',
  seconds: 900,
  reason: 'SQL injection against /login from this address, still under way.',
};

const finding = {
  title: 'SQL injection against /login',
  severity: 'high',
  category: 'injection',
  summary: 'The attested source sent union-based payloads.',
};

const tools = (records: TaskRecords = { findings: 0 }) => ({
  report: createReportFindingTool(records),
  propose: createProposeResponseTool(actions, records),
});

describe('parseProposal', () => {
  test('reads a proposal, with its address as a response compares it', () => {
    expect(parseProposal(valid, actions)).toEqual(valid);
    expect(parseProposal({ ...valid, address: ' 2001:DB8::1 ' }, actions)).toMatchObject({
      address: '2001:db8:0:0:0:0:0:1',
    });
  });

  test('refuses a field out of what the operator offered, naming it', () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ ...valid, action: 'host.isolate' }, "'action' must be one of firewall.block_ip"],
      [{ ...valid, action: 'firewall.block_ip' }, ''],
      [{ ...valid, finding: 0 }, "'finding' must be the number of a finding"],
      [{ ...valid, finding: 1.5 }, "'finding' must be the number of a finding"],
      [{ ...valid, finding: '1' }, "'finding' must be the number of a finding"],
      [{ ...valid, address: '203.0.113.0/24' }, "'address' must be one IPv4 or IPv6 address"],
      [{ ...valid, address: '203.0.113.077' }, "'address' must be one IPv4 or IPv6 address"],
      [{ ...valid, address: 'attacker.example' }, "'address' must be one IPv4 or IPv6 address"],
      [{ ...valid, address: '::ffff:203.0.113.77' }, "'address' must be written as IPv4"],
      [{ ...valid, address: '127.0.0.1' }, "'address' must be the address of a host"],
      [{ ...valid, seconds: 59 }, "'seconds' must be an integer from 60 to 1800"],
      [{ ...valid, seconds: 1801 }, "'seconds' must be an integer from 60 to 1800"],
      [{ ...valid, reason: 'one\nand two' }, "'reason' must be a single line"],
      [{ ...valid, reason: 'x'.repeat(201) }, "'reason' must be at most 200 characters"],
      [{ ...valid, reason: ' ' }, "'reason' must not be blank"],
      // A field the parser would not read, which would leave the proposal carried out as other
      // than it was made.
      [{ ...valid, scope: '203.0.113.0/24' }, "'scope' is not a field of a proposal"],
    ];
    for (const [input, why] of cases) {
      if (why === '') {
        expect(() => parseProposal(input, actions)).not.toThrow();
        continue;
      }
      expect(() => parseProposal(input, actions)).toThrow(InvalidArgumentError);
      expect(() => parseProposal(input, actions)).toThrow(why);
    }
    // An action the operator did not offer this task, though the runtime knows it.
    expect(() => parseProposal(valid, {})).toThrow("'action' must be one of ");
  });
});

describe('propose_response', () => {
  test('records a proposal for a finding of its task, and tells nothing of what becomes of it', async () => {
    const { report, propose } = tools();
    expect((await report.execute(finding, ctx)).content).toBe('Finding 1 recorded.');
    expect(await propose.execute(valid, ctx)).toEqual({
      content:
        "Proposal 1 recorded. The operator's policy decides outside this task whether it is carried out; you will not be told.",
      isError: false,
      meta: { proposal: valid },
    });
  });

  test('refuses a proposal for a finding its task has not recorded', async () => {
    const { report, propose } = tools();
    const none = await propose.execute(valid, ctx);
    expect(none).toMatchObject({ isError: true, meta: { errorCode: 'proposal.finding' } });
    expect(none.content).toContain('this task has recorded no finding');
    await report.execute(finding, ctx);
    const later = await propose.execute({ ...valid, finding: 2 }, ctx);
    expect(later.content).toContain('this task has recorded 1 findings; there is no finding 2');
  });

  test(`records at most ${MAX_PROPOSALS} proposals per task`, async () => {
    const { report, propose } = tools();
    await report.execute(finding, ctx);
    for (let index = 1; index <= MAX_PROPOSALS; index += 1) {
      expect((await propose.execute(valid, ctx)).content).toStartWith(
        `Proposal ${index} recorded.`,
      );
    }
    const past = await propose.execute(valid, ctx);
    expect(past).toMatchObject({ isError: true, meta: { errorCode: 'proposal.limit' } });
  });

  test('states in its schema the actions and the durations offered, and no other field', () => {
    const { propose } = tools();
    const properties = propose.inputSchema.properties as Record<string, Record<string, unknown>>;
    expect(properties.action?.enum).toEqual(['firewall.block_ip']);
    expect(properties.seconds).toMatchObject({ minimum: 60, maximum: 1800 });
    expect(propose.inputSchema).toMatchObject({ additionalProperties: false });
    expect(propose.inputSchema.required).toEqual(Object.keys(properties));
    expect(propose).toMatchObject({ effect: 'read', runsOnHost: true });
  });
});

describe('propose_response of a freeze', () => {
  const both = {
    'firewall.block_ip': { maxSeconds: 1800 },
    'systemd.freeze_unit': { maxSeconds: 3600 },
  };
  const freeze = {
    action: 'systemd.freeze_unit' as const,
    finding: 1,
    unit: 'batch-worker.service',
    seconds: 3600,
    reason: 'A miner runs in this unit.',
  };

  test('reads a freeze by its unit, and a block by its address, each with its own limit', () => {
    expect(parseProposal(freeze, both)).toEqual(freeze);
    expect(parseProposal({ ...freeze, unit: ' getty@tty1.service ' }, both)).toMatchObject({
      unit: 'getty@tty1.service',
    });
    expect(parseProposal(valid, both)).toEqual(valid);
    expect(() => parseProposal({ ...valid, seconds: 3600 }, both)).toThrow(
      "'seconds' must be an integer from 60 to 1800",
    );
  });

  test("refuses the other action's target, a unit not named as systemd names one, and an action not offered", () => {
    const cases: [Record<string, unknown>, ResponseActionLimits, string][] = [
      [
        { ...freeze, address: '203.0.113.77' },
        both,
        "'address' is not a field of a proposal of systemd.freeze_unit, which has action, finding, unit, seconds, reason",
      ],
      [
        { ...valid, unit: 'batch-worker.service' },
        both,
        "'unit' is not a field of a proposal of firewall.block_ip, which has action, finding, address, seconds, reason",
      ],
      [{ ...freeze, unit: undefined }, both, "'unit' "],
      [
        { ...freeze, unit: 'batch-worker' },
        both,
        "'unit' must be the name of a systemd service or scope",
      ],
      [
        { ...freeze, unit: 'user.slice' },
        both,
        "'unit' must be the name of a systemd service or scope",
      ],
      [
        { ...freeze, unit: '203.0.113.77' },
        both,
        "'unit' must be the name of a systemd service or scope",
      ],
      [
        { ...freeze, unit: `${'a'.repeat(248)}.service` },
        both,
        "'unit' must be the name of a systemd service or scope",
      ],
      [
        { ...freeze, unit: 'a;b.service' },
        both,
        "'unit' must be the name of a systemd service or scope",
      ],
      [freeze, actions, "'action' must be one of firewall.block_ip, got 'systemd.freeze_unit'"],
    ];
    for (const [input, offered, why] of cases) {
      expect(() => parseProposal(input, offered)).toThrow(InvalidArgumentError);
      expect(() => parseProposal(input, offered)).toThrow(why);
    }
  });

  test('states the unit in its schema when a freeze is offered, required when it alone is', () => {
    const records = { findings: 0 };
    const alone = createProposeResponseTool(
      { 'systemd.freeze_unit': { maxSeconds: 600 } },
      records,
    );
    const properties = alone.inputSchema.properties as Record<string, Record<string, unknown>>;
    expect(Object.keys(properties)).toEqual(['action', 'finding', 'unit', 'seconds', 'reason']);
    expect(alone.inputSchema.required).toEqual(Object.keys(properties));
    expect(alone.description).toContain('A freeze stops every process of the unit');
    expect(alone.description).not.toContain('The address must be');
    expect(alone.description).toContain('such as freezing the unit of a process it caught.');
    expect(alone.description).not.toContain('blocking');
    const offered = createProposeResponseTool(both, records);
    const schema = offered.inputSchema.properties as Record<string, Record<string, unknown>>;
    expect(Object.keys(schema)).toEqual([
      'action',
      'finding',
      'address',
      'unit',
      'seconds',
      'reason',
    ]);
    expect(schema.action?.enum).toEqual(['firewall.block_ip', 'systemd.freeze_unit']);
    expect(offered.inputSchema.required).toEqual(['action', 'finding', 'seconds', 'reason']);
    // A block alone is offered as before.
    expect(tools().propose.description).not.toContain('freeze');
  });
});
