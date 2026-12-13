#!/usr/bin/env -S bun --no-env-file --config=/dev/null
import { ENDPOINT_ARGUMENT, PROXY_ARGUMENT, WORKER_ARGUMENT } from './sandbox/protocol.ts';

// The compiled executable reads its own path when first asked, from /proc/self/exe, which names a
// deleted file once an update has replaced it, and keeps the answer. Asked at start, it is the path
// the process was started from, which the sandbox binds and the daemon starts its tasks from.
void process.execPath;

// The sandbox starts this same entry point as its worker, and the security profile as its proxy
// and as the helper that makes the proxy's socket, from source and from the compiled binary alike,
// and `--daemon` runs the daemon. None of them may load the CLI, which reads provider settings and
// installs signal handlers of its own, so each side is imported only when chosen.
if (process.argv[2] === WORKER_ARGUMENT) {
  const { runWorker } = await import('./sandbox/worker.ts');
  runWorker(process.argv.slice(3));
} else if (process.argv[2] === PROXY_ARGUMENT) {
  const { runProxy } = await import('./sandbox/network/proxy-main.ts');
  runProxy();
} else if (process.argv[2] === ENDPOINT_ARGUMENT) {
  const { runEndpointHelper } = await import('./sandbox/network/endpoint.ts');
  runEndpointHelper(process.argv.slice(3));
} else if (process.argv[2] === '--daemon') {
  // The daemon handles its own signals: it drains where the CLI exits.
  await import('./daemon/daemon-main.ts');
} else {
  await import('./cli/host-main.ts');
}
