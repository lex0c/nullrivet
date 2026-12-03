import { readFileSync } from 'node:fs';

// The start time of a process, in clock ticks since boot, or null when it does not exist or the
// system has no /proc. With the process id, it names one process: an id alone can be reused.
export const processStart = (pid: number): string | null => {
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  } catch {
    return null;
  }
  // The second field is the command name in parentheses, which can hold spaces and parentheses.
  return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? null;
};
