// The responses a task may propose. Each is an action the operator allows a rule, with its own
// limits; the task only proposes, and the operator's policy decides outside it.
export const RESPONSE_ACTIONS = ['firewall.block_ip'] as const;
export type ResponseAction = (typeof RESPONSE_ACTIONS)[number];

// How long a block may be asked for: a shorter one ends before a person could look at it, and a
// longer one keeps an address out long after the evidence that named it.
export const MIN_RESPONSE_SECONDS = 60;
export const MAX_RESPONSE_SECONDS = 86_400;

// The actions a task is offered, each with the longest duration a proposal may ask.
export type ResponseActionLimits = Partial<Record<ResponseAction, { maxSeconds: number }>>;

export const isResponseAction = (value: unknown): value is ResponseAction =>
  (RESPONSE_ACTIONS as readonly unknown[]).includes(value);
