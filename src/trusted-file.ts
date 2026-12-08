import { lstatSync, realpathSync, type Stats } from 'node:fs';
import { dirname } from 'node:path';

// The real path of `path` when it is a file that only root can replace, and an executable when
// `executable` says so: the file and every directory above it owned by root and writable by no one
// else, unless the directory is sticky, where an entry owned by root cannot be replaced either.
// Null otherwise.
export const trustedFile = (path: string, executable = false): string | null => {
  let real: string;
  try {
    real = realpathSync(path);
  } catch {
    return null;
  }
  const levels: string[] = [];
  for (let current = real; ; current = dirname(current)) {
    levels.push(current);
    if (dirname(current) === current) break;
  }
  for (const level of levels) {
    let info: Stats;
    try {
      info = lstatSync(level);
    } catch {
      return null;
    }
    if (info.uid !== 0) return null;
    const writableByOthers = (info.mode & 0o022) !== 0;
    if (level === real) {
      if (!info.isFile() || writableByOthers || (executable && (info.mode & 0o111) === 0)) {
        return null;
      }
    } else if (!info.isDirectory() || (writableByOthers && (info.mode & 0o1000) === 0)) {
      return null;
    }
  }
  return real;
};

export const trustedExecutable = (path: string): string | null => trustedFile(path, true);
