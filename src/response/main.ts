#!/usr/bin/env -S bun --no-env-file --config=/dev/null
import { runAdmin } from './admin.ts';
import { BROKER_PATHS, type BrokerPaths, EXIT, serve } from './broker.ts';

// nullrivet-response: the response broker, `serve`, and the commands of its administrators.

const SERVE_USAGE =
  'usage: nullrivet-response serve [--policy <path>] [--state <dir>] [--client-socket <path>] [--admin-socket <path>]';

const SERVE_FLAGS: Record<string, keyof BrokerPaths> = {
  '--policy': 'policy',
  '--state': 'state',
  '--client-socket': 'clientSocket',
  '--admin-socket': 'adminSocket',
};

const servePaths = (args: string[]): BrokerPaths | null => {
  const paths = { ...BROKER_PATHS };
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index] as string;
    // Only the flags named here: an index of the object would give its prototype's members too.
    const field = Object.hasOwn(SERVE_FLAGS, flag) ? SERVE_FLAGS[flag] : undefined;
    const value = args[index + 1];
    if (field === undefined || value === undefined || !value.startsWith('/')) return null;
    paths[field] = value;
  }
  return paths;
};

const [command, ...rest] = process.argv.slice(2);
let code: number;
if (command === 'serve') {
  const paths = servePaths(rest);
  if (paths === null) {
    process.stderr.write(`${SERVE_USAGE}\nEvery path is absolute.\n`);
    code = EXIT.configuration;
  } else {
    const stop = new Promise<string>((resolve) => {
      process.once('SIGTERM', () => resolve('SIGTERM'));
      process.once('SIGINT', () => resolve('SIGINT'));
    });
    code = await serve({ paths, stop });
  }
} else {
  code = await runAdmin(process.argv.slice(2), BROKER_PATHS.adminSocket, {
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
  });
}
process.exit(code);
