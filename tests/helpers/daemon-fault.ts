// Preloaded into a daemon by a test, to fail as a fault of the daemon would. DAEMON_TEST_FAULT says
// how: `exception` throws from a timer, and `rejection` rejects a promise without a handler, once
// the daemon handles its faults; `stop` makes the daemon's own code throw as it begins to stop,
// where it lets stdin go; `signal` sends SIGTERM to the daemon as it writes its daemon.started
// record, while it starts, as a service manager stopping it then would.
const kind = process.env.DAEMON_TEST_FAULT;
if (kind === 'signal') {
  const write = process.stdout.write.bind(process.stdout);
  let sent = false;
  process.stdout.write = ((chunk: string | Uint8Array, ...rest: never[]) => {
    if (!sent && String(chunk).includes('"type":"daemon.started"')) {
      sent = true;
      // Delivered at once: without a handler, the process ends here.
      process.kill(process.pid, 'SIGTERM');
    }
    return write(chunk, ...rest);
  }) as typeof process.stdout.write;
} else if (kind === 'stop') {
  process.stdin.destroy = () => {
    throw new Error('a stop the test injected');
  };
} else {
  const poll = setInterval(() => {
    if (process.listenerCount('uncaughtException') === 0) return;
    clearInterval(poll);
    if (kind === 'rejection') void Promise.reject(new Error('a rejection the test injected'));
    else throw new Error('an exception the test injected');
  }, 50);
}
