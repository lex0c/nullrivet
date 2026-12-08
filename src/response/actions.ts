// The responses a task may propose. Each is an action the operator allows a rule, with its own
// limits; the task only proposes, and the operator's policy decides outside it.
export const RESPONSE_ACTIONS = ['firewall.block_ip', 'systemd.freeze_unit'] as const;
export type ResponseAction = (typeof RESPONSE_ACTIONS)[number];

// The actions the response broker carries out. The others are recommended to a person alone: a
// frozen unit has no end the kernel holds it to, as a block's timeout, and its executor, which
// thaws it, is not part of this version.
export const BROKER_ACTIONS = ['firewall.block_ip'] as const satisfies readonly ResponseAction[];
export type BrokerAction = (typeof BROKER_ACTIONS)[number];

// What a proposal of each action names, and what the attestation it rests on must say the target
// did: the address that opened a connection to the host, or the unit a process the sensor
// detected ran in. A freeze falls on the whole unit, every process of it, not on the process the
// sensor observed.
export const ACTION_TARGETS = {
  'firewall.block_ip': { target: 'address', role: 'inbound-source' },
  'systemd.freeze_unit': { target: 'unit', role: 'process' },
} as const satisfies Record<ResponseAction, { target: string; role: string }>;

// How long a response may be asked for: a shorter one ends before a person could look at it, and a
// longer one keeps an address out, or a unit frozen, long after the evidence that named it.
export const MIN_RESPONSE_SECONDS = 60;
export const MAX_RESPONSE_SECONDS = 86_400;

// The actions a task is offered, each with the longest duration a proposal may ask.
export type ResponseActionLimits = Partial<Record<ResponseAction, { maxSeconds: number }>>;

export const isResponseAction = (value: unknown): value is ResponseAction =>
  (RESPONSE_ACTIONS as readonly unknown[]).includes(value);

export const isBrokerAction = (value: unknown): value is BrokerAction =>
  (BROKER_ACTIONS as readonly unknown[]).includes(value);
