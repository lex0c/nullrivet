// The plan the hostile worker of the protocol's fuzzing follows, shared with the tests that give
// it one.

export const ACTIONS = [
  'reply',
  'pieces',
  'unknown-id',
  'duplicate',
  'malformed',
  'mutated',
  'ready-again',
  'jobs-stopped',
  'job-started',
  'error',
  'exit',
  'close',
] as const;
export type Action = (typeof ACTIONS)[number];

export interface Step {
  calls: number;
  // The order in which the calls are answered, by their place among those the host sent.
  order: number[];
  // The action for each call, by the same place.
  actions: Action[];
  // Seeds the cuts of the pieces and the edits of a mutated line.
  seed: number;
}

// What a call is answered with: its own path, so that the host's result shows which call it is.
export const contentFor = (path: string): string => `for ${path}`;
