import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { endingText, passed, runIsolated } from '../../evals/isolated.ts';
import { errorMessage } from '../../src/errors.ts';
import { runWhere } from './sandbox.ts';

// The tests that grade code need the grading sandbox: Bubblewrap, in a scope of the user's service
// manager with the memory and process controllers delegated. They are skipped where it is
// missing, unless NULLRIVET_TEST_REQUIRE_CGROUP is set, as in CI where the manager is started.
const gradingMissing = (): string | null => {
  const dir = mkdtempSync(join(tmpdir(), 'nullrivet-grading-host-'));
  try {
    const ending = runIsolated(dir, ['true']);
    return passed(ending)
      ? null
      : `true does not run in the grading sandbox: ${endingText(ending)}`;
  } catch (error) {
    return errorMessage(error);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

export const gradingTestsRun = runWhere(
  'the grading tests',
  gradingMissing(),
  'NULLRIVET_TEST_REQUIRE_CGROUP',
);
