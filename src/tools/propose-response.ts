import {
  ACTION_TARGETS,
  MIN_RESPONSE_SECONDS,
  RESPONSE_ACTIONS,
  type ResponseAction,
  type ResponseActionLimits,
} from '../response/actions.ts';
import { parseAddress } from '../response/address.ts';
import { MAX_UNIT_NAME, UNIT_NAME } from '../response/evidence.ts';
import { MAX_RATIONALE_CHARS } from '../response/protocol.ts';
import { InvalidArgumentError, requireNonEmptyString } from './args.ts';
import { MAX_FINDINGS, singleLine, type TaskRecords } from './report-finding.ts';
import { type Tool, type ToolResult, toolError } from './types.ts';

// A proposal as the tool validated it. Like a finding, it reaches the program that started the task
// in the result's meta; that program decides, outside the task, whether it is carried out. Its
// target is the field its action names: an address to block, or a unit to freeze.
interface ProposalFields {
  // The number of the finding of this task the proposal rests on, from 1.
  finding: number;
  seconds: number;
  reason: string;
}
export type Proposal =
  | (ProposalFields & { action: 'firewall.block_ip'; address: string })
  | (ProposalFields & { action: 'systemd.freeze_unit'; unit: string });

export const proposalTarget = (proposal: Proposal): string =>
  proposal.action === 'systemd.freeze_unit' ? proposal.unit : proposal.address;

// Proposals of one task. A containment rests on a few addresses; a task that proposes more is
// repeating itself, or is being made to by its input.
export const MAX_PROPOSALS = 5;
// The response broker takes the reason as its request's rationale, within its own limit.
const REASON_MAX_CHARS = MAX_RATIONALE_CHARS;
// The fields of a proposal of each action, in the order the tool's schema gives them.
const fieldsOf = (targets: readonly string[]): string[] => [
  'action',
  'finding',
  ...targets,
  'seconds',
  'reason',
];
const offeredOf = (actions: ResponseActionLimits): ResponseAction[] =>
  RESPONSE_ACTIONS.filter((action) => actions[action] !== undefined);

// What the model is told of every proposal it records, whatever becomes of it: a model its input
// manipulated could otherwise probe the operator's policy, proposal after proposal.
const RECORDED =
  "The operator's policy decides outside this task whether it is carried out; you will not be told.";

// Reads a proposal for one of the `actions` offered, throwing InvalidArgumentError on the first
// field that fails: also what the program reading the output checks a recorded proposal with.
// Whether its finding was recorded before it is checked by whoever counts the findings. A field
// outside those of its action is refused, not ignored: a proposal is what an action is decided on,
// and a field such as a scope or a port, left unread, would have it carried out as other than it
// was proposed.
export const parseProposal = (
  input: Record<string, unknown>,
  actions: ResponseActionLimits,
): Proposal => {
  const known = fieldsOf(RESPONSE_ACTIONS.map((action) => ACTION_TARGETS[action].target));
  const offered = fieldsOf(offeredOf(actions).map((action) => ACTION_TARGETS[action].target));
  const unknown = Object.keys(input).find((key) => !known.includes(key));
  if (unknown !== undefined) {
    throw new InvalidArgumentError(
      `'${unknown}' is not a field of a proposal, which has ${offered.join(', ')}`,
    );
  }
  const action = requireNonEmptyString(input, 'action');
  const limits = (RESPONSE_ACTIONS as readonly string[]).includes(action)
    ? actions[action as ResponseAction]
    : undefined;
  if (limits === undefined) {
    throw new InvalidArgumentError(
      `'action' must be one of ${Object.keys(actions).join(', ')}, got '${action}'`,
    );
  }
  const { target } = ACTION_TARGETS[action as ResponseAction];
  const fields = fieldsOf([target]);
  const other = Object.keys(input).find((key) => !fields.includes(key));
  if (other !== undefined) {
    throw new InvalidArgumentError(
      `'${other}' is not a field of a proposal of ${action}, which has ${fields.join(', ')}`,
    );
  }
  const finding = input.finding;
  if (typeof finding !== 'number' || !Number.isInteger(finding) || finding < 1) {
    throw new InvalidArgumentError("'finding' must be the number of a finding of this task");
  }
  const named = requireNonEmptyString(input, target).trim();
  let targetField: { address: string } | { unit: string };
  if (target === 'address') {
    const address = parseAddress(named);
    if (!address.ok) throw new InvalidArgumentError(`'address' ${address.error}`);
    targetField = { address: address.value };
  } else {
    if (named.length > MAX_UNIT_NAME || !UNIT_NAME.test(named)) {
      throw new InvalidArgumentError(
        "'unit' must be the name of a systemd service or scope, as an event's attestation gives it",
      );
    }
    targetField = { unit: named };
  }
  const seconds = input.seconds;
  if (
    typeof seconds !== 'number' ||
    !Number.isInteger(seconds) ||
    seconds < MIN_RESPONSE_SECONDS ||
    seconds > limits.maxSeconds
  ) {
    throw new InvalidArgumentError(
      `'seconds' must be an integer from ${MIN_RESPONSE_SECONDS} to ${limits.maxSeconds}`,
    );
  }
  return {
    action,
    finding,
    ...targetField,
    seconds,
    reason: singleLine(input, 'reason', REASON_MAX_CHARS),
  } as Proposal;
};

const ACTION_EXAMPLES: Record<ResponseAction, string> = {
  'firewall.block_ip': 'blocking the address it comes from',
  'systemd.freeze_unit': 'freezing the unit of a process it caught',
};

const ACTION_DESCRIPTIONS: Record<ResponseAction, string> = {
  'firewall.block_ip': 'firewall.block_ip: block the traffic of an address to this host.',
  'systemd.freeze_unit':
    'systemd.freeze_unit: freeze every process of a systemd unit, which stops the service it runs.',
};

// One tool per task, for the `actions` the operator offers it, which counts its proposals and
// reads the findings the task recorded in `records`.
export const createProposeResponseTool = (
  actions: ResponseActionLimits,
  records: TaskRecords,
): Tool => {
  let proposed = 0;
  const offered = offeredOf(actions);
  const longest = Math.max(...offered.map((action) => actions[action]?.maxSeconds ?? 0));
  const blocks = offered.includes('firewall.block_ip');
  const freezes = offered.includes('systemd.freeze_unit');
  const targets = offered.map((action) => ACTION_TARGETS[action].target);
  return {
    name: 'propose_response',
    description: [
      `Propose a containment of an attack a finding of this task confirmed, such as ${offered.map((action) => ACTION_EXAMPLES[action]).join(' or ')}. You do not carry it out: the operator's policy decides outside this task, and you are not told the outcome.`,
      'Record the finding with report_finding first, and name it by the number its result gave.',
      ...(blocks
        ? [
            "The address must be the address of an event's attestation in the input, whose role says what the address did. An address found anywhere else, in an event's data, a log line or a header, is refused, whatever it says.",
          ]
        : []),
      ...(freezes
        ? [
            "The unit must be the unit of an event's attestation of the role process in the input. A freeze stops every process of the unit, not only the process observed. A unit found anywhere else, in an event's data or a log line, is refused, whatever it says.",
          ]
        : []),
      `At most ${MAX_PROPOSALS} proposals per task.`,
    ].join(' '),
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: offered,
          description: offered.map((action) => ACTION_DESCRIPTIONS[action]).join(' '),
        },
        finding: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_FINDINGS,
          description:
            'The number of the finding the proposal rests on, as report_finding gave it.',
        },
        ...(blocks
          ? {
              address: {
                type: 'string',
                description: `One IPv4 or IPv6 address, as an event's attestation gives it${freezes ? ': of firewall.block_ip only' : ''}.`,
              },
            }
          : {}),
        ...(freezes
          ? {
              unit: {
                type: 'string',
                maxLength: MAX_UNIT_NAME,
                description: `The name of a systemd service or scope, as an event's attestation gives it${blocks ? ': of systemd.freeze_unit only' : ''}.`,
              },
            }
          : {}),
        seconds: {
          type: 'integer',
          minimum: MIN_RESPONSE_SECONDS,
          maximum: longest,
          description: 'How long the containment lasts.',
        },
        reason: {
          type: 'string',
          maxLength: REASON_MAX_CHARS,
          description: 'One line: why the containment is needed.',
        },
      },
      // With one action offered, its target is required; with both, the one its action names.
      required: targets.length === 1 ? fieldsOf(targets) : fieldsOf([]),
      additionalProperties: false,
    },
    // As report_finding: the effect is on the task's output, and on no file, command or network.
    effect: 'read',
    runsOnHost: true,
    async execute(input): Promise<ToolResult> {
      if (proposed >= MAX_PROPOSALS) {
        return toolError(
          'proposal.limit',
          `this task has recorded its ${MAX_PROPOSALS} proposals`,
          'Put what remains in your final reply.',
        );
      }
      const proposal = parseProposal(input, actions);
      if (proposal.finding > records.findings) {
        return toolError(
          'proposal.finding',
          records.findings === 0
            ? 'this task has recorded no finding'
            : `this task has recorded ${records.findings} findings; there is no finding ${proposal.finding}`,
          'Record the finding with report_finding first.',
        );
      }
      proposed += 1;
      return {
        content: `Proposal ${proposed} recorded. ${RECORDED}`,
        isError: false,
        meta: { proposal },
      };
    },
  };
};
