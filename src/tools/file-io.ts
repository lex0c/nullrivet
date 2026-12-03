import { constants, type Stats } from 'node:fs';
import { type FileHandle, open, stat } from 'node:fs/promises';
import { formatBytes } from '../context/output-reduction.ts';
import { errorMessage } from '../errors.ts';
import { type ToolResult, toolError } from './types.ts';

// Shared by read_file, edit_file and write_file. Files are loaded whole, so the cap bounds memory
// use and the time the event loop spends on a single read; larger files are better handled with
// bash (grep, head, tail, sed).
export const MAX_FILE_BYTES = 10 * 1024 * 1024;

// Git uses the same window to classify a file as binary. A NUL byte never occurs in UTF-8 text,
// and images, object files and archives contain one near the start. UTF-16 text is also
// classified as binary; it would decode to unreadable text anyway.
export const BINARY_SCAN_BYTES = 8000;

// Offset of the first NUL byte in the leading bytes, the same heuristic git and grep use to tell
// binary files from text; -1 for text.
export const binaryOffset = (bytes: Uint8Array): number => {
  const scanLength = Math.min(bytes.length, BINARY_SCAN_BYTES);
  for (let i = 0; i < scanLength; i++) {
    if (bytes[i] === 0) return i;
  }
  return -1;
};

export type FileOperation = 'read' | 'write';

const errnoCode = (error: unknown): string | undefined => {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  return typeof error.code === 'string' ? error.code : undefined;
};

export const isNotFoundError = (error: unknown): boolean => {
  const code = errnoCode(error);
  return code === 'ENOENT' || code === 'ENOTDIR';
};

export const directoryError = (abs: string, hint: string): ToolResult =>
  toolError('fs.is_directory', `${abs} is a directory, not a file`, hint);

export const notRegularFileError = (abs: string): ToolResult =>
  toolError(
    'fs.not_regular_file',
    `${abs} is not a regular file (it is a device, FIFO or socket)`,
    'Use bash to work with special files.',
  );

export const fileSystemError = (
  error: unknown,
  operation: FileOperation,
  abs: string,
): ToolResult => {
  switch (errnoCode(error)) {
    case 'ENOENT':
      return toolError('fs.not_found', `no such file: ${abs}`);
    case 'ENOTDIR':
      return toolError('fs.not_found', `a component of the path is not a directory: ${abs}`);
    case 'EACCES':
    case 'EPERM':
      return toolError(
        'fs.permission_denied',
        `permission denied: cannot ${operation} ${abs}`,
        operation === 'write'
          ? 'The file is replaced through a temporary file, so its directory must be writable too.'
          : undefined,
      );
    case 'EISDIR':
      return directoryError(abs, 'Provide the path of a file.');
    default: {
      const reason = errorMessage(error);
      return toolError(`fs.${operation}_failed`, `cannot ${operation} ${abs}: ${reason}`);
    }
  }
};

export type LoadResult = { ok: true; bytes: Uint8Array } | { ok: false; error: ToolResult };

// Some files of /proc refuse a read whose size is not a multiple of their record, as pagemap's
// 8 bytes: the file is read in whole chunks.
const READ_CHUNK_BYTES = 64 * 1024;

export type BoundedRead =
  | { kind: 'ok'; bytes: Uint8Array }
  | { kind: 'not_regular' }
  // `size` is the size the file states, when that is over the limit; a file that holds more than
  // it states has no size known.
  | { kind: 'too_large'; size?: number };

// Reads a regular file of at most maxBytes. The size a file states is not what it holds: a file of
// /proc states 0 and can yield gigabytes, and a file can grow while it is read. So the file is
// read through the descriptor its checks were made on, and the read stops past maxBytes. A stat
// first keeps a device from being opened; a FIFO put in place after it does not hold the open, and
// is refused by the descriptor's own stat.
export const readRegularFile = async (abs: string, maxBytes: number): Promise<BoundedRead> => {
  if (!(await stat(abs)).isFile()) return { kind: 'not_regular' };
  const handle = await open(abs, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile()) return { kind: 'not_regular' };
    if (info.size > maxBytes) return { kind: 'too_large', size: info.size };
    const bytes = await readUpTo(handle, maxBytes);
    return bytes === null ? { kind: 'too_large' } : { kind: 'ok', bytes };
  } finally {
    await handle.close();
  }
};

// The rest of an open file, or null once it goes past maxBytes, whatever size it states.
export const readUpTo = async (handle: FileHandle, maxBytes: number): Promise<Buffer | null> => {
  const chunks: Buffer[] = [];
  let length = 0;
  while (length <= maxBytes) {
    const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    const { bytesRead } = await handle.read(chunk, 0, READ_CHUNK_BYTES, null);
    if (bytesRead === 0) break;
    chunks.push(chunk.subarray(0, bytesRead));
    length += bytesRead;
  }
  return length > maxBytes ? null : Buffer.concat(chunks, length);
};

const tooLargeError = (abs: string, size: number | undefined): ToolResult =>
  toolError(
    'fs.too_large',
    size === undefined
      ? `${abs} holds more than the ${formatBytes(MAX_FILE_BYTES)} limit`
      : `${abs} is ${formatBytes(size)}, over the ${formatBytes(MAX_FILE_BYTES)} limit`,
    'Find the relevant lines with grep, or use bash (head, tail, sed) to work with part of the file.',
  );

// Loads a regular text file for read_file and edit_file, refusing directories, special files,
// files over MAX_FILE_BYTES and binary files. Symlinks are followed.
export const loadTextFileBytes = async (abs: string): Promise<LoadResult> => {
  let info: Stats;
  try {
    info = await stat(abs);
  } catch (error) {
    return { ok: false, error: fileSystemError(error, 'read', abs) };
  }
  if (info.isDirectory()) {
    return {
      ok: false,
      error: directoryError(abs, 'List its files with glob, setting path to the directory.'),
    };
  }
  // A FIFO or a character device such as /dev/zero would block or never reach end of file.
  if (!info.isFile()) return { ok: false, error: notRegularFileError(abs) };
  if (info.size > MAX_FILE_BYTES) return { ok: false, error: tooLargeError(abs, info.size) };
  let bytes: Uint8Array;
  try {
    const read = await readRegularFile(abs, MAX_FILE_BYTES);
    if (read.kind === 'not_regular') return { ok: false, error: notRegularFileError(abs) };
    if (read.kind === 'too_large') return { ok: false, error: tooLargeError(abs, read.size) };
    bytes = read.bytes;
  } catch (error) {
    return { ok: false, error: fileSystemError(error, 'read', abs) };
  }
  const nul = binaryOffset(bytes);
  if (nul >= 0) {
    const error = toolError(
      'fs.binary',
      `${abs} is a binary file (NUL byte at offset ${nul})`,
      'Use bash (for example `file`, `xxd` or `hexdump`) to inspect raw bytes.',
    );
    return { ok: false, error: { ...error, meta: { ...error.meta, nulOffset: nul } } };
  }
  return { ok: true, bytes };
};
