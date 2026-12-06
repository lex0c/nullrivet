// Preloaded into a daemon by a test, to fail as a fault of the daemon would. DAEMON_TEST_FAULT says
// how: `exception` throws from a timer, and `rejection` rejects a promise without a handler, once
// the daemon handles its faults; `stop` makes the daemon's own code throw as it begins to stop,
// where it lets stdin go.
const kind = process.env.DAEMON_TEST_FAULT;
if (kind === 'stop') {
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
