import { describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';

// The OpenTelemetry SDK is in the export's entry point alone, which the daemon loads only when its
// configuration exports telemetry: the CLI, and a daemon without telemetry, run none of it. A
// bundle that is not minified names each module it holds by its path, in a comment.
const sdkModules = async (entry: string): Promise<string[]> => {
  const result = await Bun.build({
    entrypoints: [resolve(import.meta.dir, '../../src', entry)],
    target: 'bun',
  });
  expect(result.success).toBe(true);
  const text = (await Promise.all(result.outputs.map((output) => output.text()))).join('\n');
  return [...new Set(text.match(/node_modules\/@opentelemetry\/[^/\s]+/g) ?? [])];
};

describe('the entry points of the executable', () => {
  test('hold no module of the SDK but in the export', async () => {
    expect(await sdkModules('main.ts')).toEqual([]);
    expect(await sdkModules('telemetry/otlp.ts')).toContain(
      'node_modules/@opentelemetry/sdk-trace',
    );
  }, 60_000);
});
