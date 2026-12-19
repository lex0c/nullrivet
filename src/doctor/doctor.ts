import { EXIT_CODES } from '../cli/exit-codes.ts';
import { NDJSON_VERSION } from '../cli/output.ts';
import { terminalText } from '../sanitize/display.ts';
import {
  CHECK_STATUSES,
  type CheckResult,
  type CheckStatus,
  configurationFails,
  type DoctorIntent,
  type DoctorProbes,
  runChecks,
} from './checks.ts';

export interface DoctorIO {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  json: boolean;
  signal: AbortSignal;
}

const GROUPS: Record<string, string> = {
  runtime: 'Runtime',
  environment: 'Environment',
  models: 'Models',
  sandbox: 'Sandbox',
  vm: 'Virtual machine',
  update: 'Update',
};

const STATUS_WIDTH = Math.max(...CHECK_STATUSES.map((status) => status.length));

// The checks as text, a heading for each group. The messages quote paths, variables and what
// programs printed, cleaned for the terminal.
const plainReporter = (stdout: (text: string) => void): ((result: CheckResult) => void) => {
  let group: string | null = null;
  return (result) => {
    const dot = result.id.indexOf('.');
    const name = result.id.slice(0, dot);
    if (name !== group) {
      stdout(`${group === null ? '' : '\n'}${GROUPS[name] ?? name}\n`);
      group = name;
    }
    const indent = ' '.repeat(STATUS_WIDTH + 4);
    stdout(
      `  ${result.status.padEnd(STATUS_WIDTH)}  ${result.id.slice(dot + 1)}: ${terminalText(result.message)}\n`,
    );
    if (result.hint !== undefined) stdout(`${indent}hint: ${terminalText(result.hint)}\n`);
  };
};

const jsonReporter =
  (stdout: (text: string) => void) =>
  (result: CheckResult): void => {
    stdout(`${JSON.stringify({ v: NDJSON_VERSION, type: 'doctor:check', ...result })}\n`);
  };

// Runs the checks and tells each as it ends, then the counts. Exit 0 when the configuration checked
// can start, 1 when something it needs failed or was not checked, 130 when interrupted.
export const runDoctor = async (
  intent: DoctorIntent,
  probes: DoctorProbes,
  io: DoctorIO,
): Promise<number> => {
  const report = io.json ? jsonReporter(io.stdout) : plainReporter(io.stdout);
  const results = await runChecks(intent, probes, report, io.signal);
  if (io.signal.aborted) {
    io.stderr('error: interrupted while the checks ran\n');
    return EXIT_CODES.aborted;
  }
  const counts = Object.fromEntries(CHECK_STATUSES.map((status) => [status, 0])) as Record<
    CheckStatus,
    number
  >;
  for (const result of results) counts[result.status] += 1;
  const fails = configurationFails(results);
  const exitCode = fails ? EXIT_CODES.error : 0;
  if (io.json) {
    io.stdout(
      `${JSON.stringify({ v: NDJSON_VERSION, type: 'doctor:summary', ...counts, exitCode })}\n`,
    );
  } else {
    const told = CHECK_STATUSES.filter((status) => counts[status] > 0)
      .map((status) => `${counts[status]} ${status}`)
      .join(', ');
    io.stdout(
      `\n${told}: ${fails ? 'something the configuration needs is missing' : 'nothing the configuration needs is missing'}\n`,
    );
  }
  return exitCode;
};
