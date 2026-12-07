import { readFileSync } from 'node:fs';

// A name as useradd takes it, which cannot be read as an option of the program that resolves it.
export const USER_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,31}$/;

// The uid of `name` as the system's name service gives it, local users and those of a directory
// alike, or null when it names no user.
export const uidOf = (name: string): number | null => {
  const result = Bun.spawnSync(['getent', 'passwd', name], { stdout: 'pipe', stderr: 'ignore' });
  if (result.exitCode !== 0) return null;
  const fields = result.stdout.toString().split('\n')[0]?.split(':') ?? [];
  const uid = Number(fields[2]);
  return fields[0] === name && Number.isSafeInteger(uid) && uid >= 0 ? uid : null;
};

// The uid the kernel gives a process of another user namespace whose own uid it cannot map, which
// SO_PEERCRED reports for it.
export const overflowUid = (): number => {
  try {
    return Number.parseInt(readFileSync('/proc/sys/kernel/overflowuid', 'utf8'), 10);
  } catch {
    return 65_534;
  }
};
