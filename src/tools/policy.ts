import type { Tool } from './types.ts';

export type ExecutionMode = 'auto' | 'readonly' | 'ask';

// The modes an operator can choose.
export const EXECUTION_MODES: readonly ExecutionMode[] = ['auto', 'readonly', 'ask'];

export const EXECUTION_MODE_NAMES = `${EXECUTION_MODES.slice(0, -1).join(', ')} or ${EXECUTION_MODES.at(-1)}`;

// The mode Shift+Tab switches to: the next stricter one, and from the strictest back to auto. Every
// press but that last one narrows what a task can change, so stopping changes never passes through
// auto. Reads are not ranked: from ask to readonly, reads of credentials stop waiting for approval.
const NEXT_MODE: Readonly<Record<ExecutionMode, ExecutionMode>> = {
  auto: 'ask',
  ask: 'readonly',
  readonly: 'auto',
};

export const nextExecutionMode = (mode: ExecutionMode): ExecutionMode => NEXT_MODE[mode];

// How far a mode lets a task act: readonly changes nothing, ask only what the operator approves,
// auto whatever its tools allow. Reads are not ranked: without a sandbox, ask holds reads of
// credentials for the operator and readonly does not, which this order does not tell.
const LOOSENESS: Readonly<Record<ExecutionMode, number>> = { readonly: 0, ask: 1, auto: 2 };

export const isLooserMode = (mode: ExecutionMode, than: ExecutionMode): boolean =>
  LOOSENESS[mode] > LOOSENESS[than];

// What the broker does with a call: run it, run it once the operator approves it, or refuse it.
export type PermissionDecision = 'allow' | 'ask' | 'deny';

export const isExecutionMode = (value: string): value is ExecutionMode =>
  (EXECUTION_MODES as readonly string[]).includes(value);

// Where the tools run when not in this process. The execution mode and the profile are
// independent, and a call must be allowed by both.
export type SandboxProfile = 'inspect' | 'workspace' | 'security';

export const SANDBOX_PROFILES: readonly SandboxProfile[] = ['inspect', 'workspace', 'security'];

// The profiles as a sentence names them: inspect, workspace or security.
export const SANDBOX_PROFILE_NAMES = `${SANDBOX_PROFILES.slice(0, -1).join(', ')} or ${SANDBOX_PROFILES.at(-1)}`;

export const isSandboxProfile = (value: string): value is SandboxProfile =>
  (SANDBOX_PROFILES as readonly string[]).includes(value);

// The conduct of a task run without a user (--unattended). Each preset fixes the execution mode and
// the sandbox profile, so an unattended task never runs with more than its preset allows, and its
// conduct beyond what they enforce is stated in the system prompt.
export type UnattendedPreset = 'monitor' | 'defensive' | 'offensive';

export const UNATTENDED_PRESETS: Readonly<
  Record<UnattendedPreset, { mode: ExecutionMode; sandbox: SandboxProfile }>
> = {
  monitor: { mode: 'readonly', sandbox: 'inspect' },
  defensive: { mode: 'auto', sandbox: 'inspect' },
  offensive: { mode: 'auto', sandbox: 'security' },
};

export const isUnattendedPreset = (value: string): value is UnattendedPreset =>
  Object.hasOwn(UNATTENDED_PRESETS, value);

// The sandbox a session runs its tools in: the profile, and the project directory it exposes,
// with symbolic links resolved.
export interface SandboxScope {
  profile: SandboxProfile;
  root: string;
}

// Read tools run in every mode. An effect or a mode this policy does not know is refused, so a
// value that bypassed the types, such as one read from a file, never runs a tool.
export const permissionDecision = (
  mode: ExecutionMode,
  tool: Pick<Tool, 'effect'>,
): PermissionDecision => {
  const effect: string = tool.effect;
  if (effect === 'read') return 'allow';
  if (effect !== 'write' && effect !== 'exec') return 'deny';
  if (mode === 'auto') return 'allow';
  if (mode === 'ask') return 'ask';
  return 'deny';
};

// Used both to filter the schemas sent to the model and again by the tool broker before every
// call, so a tool call that bypasses the model is still refused. Ask mode offers what auto does.
export const isToolAllowed = (mode: ExecutionMode, tool: Pick<Tool, 'effect'>): boolean =>
  permissionDecision(mode, tool) !== 'deny';

export const toolsForMode = <T extends Pick<Tool, 'effect'>>(
  mode: ExecutionMode,
  tools: readonly T[],
): T[] => tools.filter((tool) => isToolAllowed(mode, tool));
