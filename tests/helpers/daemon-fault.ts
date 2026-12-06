// Preloaded into a daemon by a test: once the daemon handles its faults, it throws an exception
// from a timer, or rejects a promise without a handler, as a fault of the daemon would.
// DAEMON_TEST_FAULT says which: `exception` or `rejection`.
const kind = process.env.DAEMON_TEST_FAULT;
const poll = setInterval(() => {
  if (process.listenerCount('uncaughtException') === 0) return;
  clearInterval(poll);
  if (kind === 'rejection') void Promise.reject(new Error('a rejection the test injected'));
  else throw new Error('an exception the test injected');
}, 50);
