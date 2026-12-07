#!/usr/bin/env -S bun --no-env-file --config=/dev/null
import { errorMessage } from '../errors.ts';
import { findNft, NFT_NEEDED, NftablesAdapter, TABLE } from './adapters/nftables.ts';
import { runAdmin } from './admin.ts';
import { BROKER_PATHS, type BrokerPaths, EXIT, serve } from './broker.ts';

// nullrivet-response: the response broker, `serve`, the table root makes for it before it starts,
// `firewall`, and the commands of its administrators.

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

// Makes the broker's table when it does not exist, as root, and checks the one that exists: the
// unit runs it before the broker starts. A table that exists keeps the blocks in force.
const firewall = async (args: string[]): Promise<number> => {
  if (args.length > 0) {
    process.stderr.write('usage: nullrivet-response firewall\n');
    return EXIT.configuration;
  }
  const nft = findNft();
  if (nft === null) {
    process.stderr.write(`error: ${NFT_NEEDED}\n`);
    return EXIT.configuration;
  }
  try {
    const problem = await new NftablesAdapter([nft]).provision();
    if (problem !== null) {
      process.stderr.write(`error: ${problem}\n`);
      return EXIT.failure;
    }
  } catch (error) {
    process.stderr.write(`error: ${errorMessage(error)}\n`);
    return EXIT.failure;
  }
  process.stdout.write(`the table inet ${TABLE} is as the broker expects it\n`);
  return EXIT.stopped;
};

const [command, ...rest] = process.argv.slice(2);
let code: number;
if (command === 'firewall') {
  code = await firewall(rest);
} else if (command === 'serve') {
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
