// Readers of the fields of a configuration file, which throw Invalid naming the field that fails.

export class Invalid extends Error {}

export const fail = (at: string, problem: string): never => {
  throw new Invalid(`${at}: ${problem}`);
};

export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const object = (
  value: unknown,
  at: string,
  known: readonly string[],
): Record<string, unknown> => {
  if (!isObject(value)) return fail(at, 'must be an object');
  for (const key of Object.keys(value)) {
    if (!known.includes(key)) fail(at, `unknown field "${key}"`);
  }
  return value;
};

export const integer = (value: unknown, at: string, min: number, max: number): number =>
  typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
    ? value
    : fail(at, `must be an integer from ${min} to ${max}`);

export const optionalInteger = (
  value: unknown,
  at: string,
  min: number,
  max: number,
  fallback: number,
): number => (value === undefined ? fallback : integer(value, at, min, max));

export const matching = (value: unknown, at: string, pattern: RegExp, what: string): string =>
  typeof value === 'string' && pattern.test(value) ? value : fail(at, `must be ${what}`);
