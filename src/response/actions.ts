// The responses a task may propose. Each is an action the operator allows a rule, with its own
// limits; the task only proposes, and the operator's policy decides outside it.
export const RESPONSE_ACTIONS = ['firewall.block_ip', 'systemd.freeze_unit'] as const;
export type ResponseAction = (typeof RESPONSE_ACTIONS)[number];

// The actions the response broker carries out: blocks in its own firewall table, and freezes by
// the executor, a program of its own that holds their end.
export const BROKER_ACTIONS = [
  'firewall.block_ip',
  'systemd.freeze_unit',
] as const satisfies readonly ResponseAction[];
export type BrokerAction = (typeof BROKER_ACTIONS)[number];

// The actions the broker may approve on its automatic policy. A freeze is approved by an
// administrator alone: it stops every process of a unit, and its automatic mode has not been
// measured against an administrator's decisions.
export const AUTOMATIC_ACTIONS = ['firewall.block_ip'] as const satisfies readonly BrokerAction[];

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

export const isAutomaticAction = (value: unknown): boolean =>
  (AUTOMATIC_ACTIONS as readonly unknown[]).includes(value);
