import { stat } from 'node:fs/promises';
import { formatBytes } from '../context/output-reduction.ts';
import { requireNonEmptyString, requireString } from './args.ts';
import { atomicWrite } from './atomic-write.ts';
import {
  binaryOffset,
  directoryError,
  fileSystemError,
  isNotFoundError,
  MAX_FILE_BYTES,
  notRegularFileError,
  readRegularFile,
} from './file-io.ts';
import { type FileDiff, lineDiff } from './line-diff.ts';
import { pathArgument, resolvePath } from './paths.ts';
import { type ReplacedFile, type Tool, type ToolResult, toolError } from './types.ts';

// The text a file holds before it is replaced, only to show the user what changed: null for a
// binary file, whose lines mean nothing, and when it cannot be read. Writing does not depend on
// reading, so a file that can be written but not read is still written, without a diff.
const previousText = async (abs: string): Promise<string | null> => {
  try {
    const read = await readRegularFile(abs, MAX_FILE_BYTES);
    if (read.kind !== 'ok') return null;
    return binaryOffset(read.bytes) === -1 ? new TextDecoder().decode(read.bytes) : null;
  } catch {
    return null;
  }
};

// The most of a replaced file read for the operator's review: its text crosses the sandbox's
// protocol, whose line it must fit with every character escaped, and is compared on the host.
export const MAX_REPLACED_BYTES = 1024 * 1024;
// Kept as it is: a byte order mark the content gains or loses is part of the change.
const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

// The file a write replaces, read as the write reaches it, links followed.
const replacedFile = async (abs: string): Promise<ReplacedFile> => {
  try {
    const info = await stat(abs);
    if (!info.isFile()) return { kind: 'unreadable', reason: 'not_a_file' };
    if (info.size > MAX_REPLACED_BYTES) return { kind: 'unreadable', reason: 'too_large' };
    const read = await readRegularFile(abs, MAX_REPLACED_BYTES);
    if (read.kind === 'too_large') return { kind: 'unreadable', reason: 'too_large' };
    if (read.kind !== 'ok') return { kind: 'unreadable', reason: 'not_a_file' };
    if (binaryOffset(read.bytes) !== -1) return { kind: 'unreadable', reason: 'binary' };
    try {
      return { kind: 'text', text: STRICT_UTF8.decode(read.bytes) };
    } catch {
      return { kind: 'unreadable', reason: 'not_text' };
    }
  } catch (error) {
    return isNotFoundError(error)
      ? { kind: 'absent' }
      : { kind: 'unreadable', reason: 'unreadable' };
  }
};

const readArguments = (input: Record<string, unknown>): { path: string; content: string } => ({
  path: requireNonEmptyString(input, 'path'),
  content: requireString(input, 'content'),
});

// UTF-8 is never shorter than the UTF-16 length, so the first check refuses oversized content
// without encoding it.
const oversized = (content: string): ToolResult | null =>
  content.length > MAX_FILE_BYTES || Buffer.byteLength(content, 'utf8') > MAX_FILE_BYTES
    ? toolError(
        'fs.too_large',
        `content exceeds the ${formatBytes(MAX_FILE_BYTES)} limit`,
        'Generate large files with bash instead.',
      )
    : null;

export const writeFileTool: Tool = {
  name: 'write_file',
  description:
    'Create a file or replace its entire content. Missing parent directories are created. Writing through a symlink updates the file the link points to. Content is limited to 10 MiB. For a localized change to an existing file, use edit_file instead: write_file discards everything that is not in `content`.',
  inputSchema: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description: 'File path, absolute or relative to the working directory.',
      },
      content: {
        type: 'string',
        description: 'Complete new content of the file.',
      },
    },
    required: ['path', 'content'],
  },
  effect: 'write',
  targetPaths: pathArgument,
  validate: (input) => oversized(readArguments(input).content),
  replacedFile: (input, ctx) => replacedFile(resolvePath(readArguments(input).path, ctx.cwd)),
  async execute(input, ctx): Promise<ToolResult> {
    const { path, content } = readArguments(input);
    const abs = resolvePath(path, ctx.cwd);
    const tooLarge = oversized(content);
    if (tooLarge !== null) return tooLarge;

    let created = false;
    // The text the file had, for the diff shown to the user; null when it cannot be shown.
    let previous: string | null = '';
    try {
      const info = await stat(abs);
      if (info.isDirectory()) return directoryError(abs, 'Provide the path of a file.');
      // Renaming over a device or FIFO would replace it with a regular file.
      if (!info.isFile()) return notRegularFileError(abs);
      previous = info.size <= MAX_FILE_BYTES ? await previousText(abs) : null;
    } catch (error) {
      if (!isNotFoundError(error)) return fileSystemError(error, 'write', abs);
      created = true;
    }

    // Computed before the write: a failure after it would report a write that happened as failed,
    // and the model could repeat it.
    const diff: FileDiff | null = previous === null ? null : lineDiff(previous, content);
    if (ctx.signal.aborted) {
      return toolError('tool.aborted', `write_file was aborted; ${abs} was not written`);
    }
    let written: number;
    try {
      written = atomicWrite(abs, content);
    } catch (error) {
      return fileSystemError(error, 'write', abs);
    }

    return {
      content: `Wrote ${written} bytes to ${abs}${created ? ' (new file)' : ''}.`,
      isError: false,
      meta: { path: abs, bytesWritten: written, created, ...(diff === null ? {} : { diff }) },
      touchedPaths: [abs],
    };
  },
};
