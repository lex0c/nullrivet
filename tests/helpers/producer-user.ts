import { readFileSync } from 'node:fs';

// A user of this host the daemon takes as an attestation producer: neither root, the user the tests
// run as, nor the overflow user. Found among the system's users, whose names differ from one
// distribution to another; undefined where there is none, or off Linux.
export const producerUser = ((): { name: string; uid: number } | undefined => {
  if (process.platform !== 'linux') return undefined;
  const own = process.getuid?.();
  const overflow = Number(readFileSync('/proc/sys/kernel/overflowuid', 'utf8'));
  for (const line of Bun.spawnSync(['getent', 'passwd']).stdout.toString().split('\n')) {
    const [name = '', , id] = line.split(':');
    const uid = Number(id);
    if (
      /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,31}$/.test(name) &&
      Number.isSafeInteger(uid) &&
      uid > 0 &&
      uid !== own &&
      uid !== overflow
    ) {
      return { name, uid };
    }
  }
  return undefined;
})();
