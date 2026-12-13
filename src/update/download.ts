import { createHash } from 'node:crypto';
import { closeSync, fsyncSync, openSync, writeSync } from 'node:fs';
import { errorMessage } from '../errors.ts';
import type { FetchLike } from '../providers/discovery.ts';
import { parseVersion, RELEASES_URL, REPOSITORY } from './release.ts';

export interface DownloadLimits {
  maxBytes: number;
  // The whole transfer's time, and the time it may go without receiving anything.
  timeoutMs: number;
  stallMs: number;
}

export const SUMS_LIMITS: DownloadLimits = {
  maxBytes: 64 * 1024,
  timeoutMs: 60_000,
  stallMs: 30_000,
};
// The executable holds the Bun runtime, about 100 MB.
export const EXECUTABLE_LIMITS: DownloadLimits = {
  maxBytes: 512 * 1024 * 1024,
  timeoutMs: 15 * 60_000,
  stallMs: 60_000,
};
const LATEST_TIMEOUT_MS = 60_000;

// GitHub serves a release's files from github.com, which redirects them to its storage. Every
// address, the redirects' included, is held to HTTPS on the default port and to these hosts.
const MAX_REDIRECTS = 5;
const allowedUrl = (url: URL): boolean =>
  url.protocol === 'https:' &&
  url.port === '' &&
  url.username === '' &&
  url.password === '' &&
  (url.hostname === 'github.com' || url.hostname.endsWith('.githubusercontent.com'));

// An address as messages show it: its storage's addresses carry a signature in their query.
const shown = (url: URL): string => `${url.origin}${url.pathname}`;

// Why a transfer stopped: the caller's signal is an interrupt, told as it is; the limits are named.
class Deadline {
  readonly signal: AbortSignal;
  private readonly stall = new AbortController();
  private readonly total: AbortSignal;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly interrupt: AbortSignal,
    private readonly limits: Pick<DownloadLimits, 'timeoutMs' | 'stallMs'>,
  ) {
    this.total = AbortSignal.timeout(limits.timeoutMs);
    this.signal = AbortSignal.any([interrupt, this.total, this.stall.signal]);
    this.progress();
  }

  progress(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.stall.abort(), this.limits.stallMs);
  }

  end(): void {
    clearTimeout(this.timer);
  }

  // The error to report for `error`, thrown by a transfer under this deadline: an interrupt as it
  // is, a limit by its name, anything else as it was thrown.
  reason(error: unknown, what: string): unknown {
    if (this.interrupt.aborted) return error;
    if (this.total.aborted) {
      return new Error(`${what} did not finish within ${this.limits.timeoutMs / 1000} s`);
    }
    if (this.stall.signal.aborted) {
      return new Error(`${what} received nothing for ${this.limits.stallMs / 1000} s`);
    }
    return error;
  }
}

// A request to `url`, whose failure to connect or to answer names it.
const reach = async (url: URL, fetch: FetchLike, signal: AbortSignal): Promise<Response> => {
  try {
    return await fetch(url.href, { redirect: 'manual', signal });
  } catch (error) {
    if (signal.aborted) throw error;
    throw new Error(`${shown(url)} could not be reached: ${errorMessage(error)}`);
  }
};

// A GET of `address` that follows its redirects itself, so that each one is checked.
const get = async (address: string, fetch: FetchLike, signal: AbortSignal): Promise<Response> => {
  let url = new URL(address);
  for (let hop = 0; ; hop += 1) {
    if (!allowedUrl(url)) {
      throw new Error(`${shown(url)} is not an address of GitHub's releases over HTTPS`);
    }
    const response = await reach(url, fetch, signal);
    if (response.status < 300 || response.status > 399) {
      if (response.status === 200) return response;
      await response.body?.cancel();
      throw new Error(`${shown(url)} answered ${response.status}`);
    }
    const location = response.headers.get('location');
    await response.body?.cancel();
    if (location === null)
      throw new Error(`${shown(url)} answered ${response.status} without a location`);
    if (hop === MAX_REDIRECTS) {
      throw new Error(`${shown(new URL(address))} redirects more than ${MAX_REDIRECTS} times`);
    }
    url = new URL(location, url);
  }
};

// Reads `response`'s body, `maxBytes` at most, handing each piece to `take`. The deadline cancels
// the read itself: a body is not ended by every fetch when its request's signal is aborted.
const readBody = async (
  response: Response,
  maxBytes: number,
  deadline: Deadline,
  name: string,
  take: (piece: Uint8Array) => void,
): Promise<void> => {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error(`${name} has ${declared} bytes, more than the ${maxBytes} accepted`);
  }
  if (response.body === null) return;
  const reader = response.body.getReader();
  const stop = (): void => {
    void reader.cancel().catch(() => undefined);
  };
  deadline.signal.addEventListener('abort', stop, { once: true });
  try {
    let received = 0;
    for (;;) {
      let piece: Awaited<ReturnType<typeof reader.read>>;
      try {
        piece = await reader.read();
      } catch (error) {
        deadline.signal.throwIfAborted();
        throw new Error(`${name} was cut off: ${errorMessage(error)}`);
      }
      deadline.signal.throwIfAborted();
      const { done, value } = piece;
      if (done) return;
      received += value.byteLength;
      if (received > maxBytes)
        throw new Error(`${name} has more than the ${maxBytes} bytes accepted`);
      take(value);
      deadline.progress();
    }
  } finally {
    deadline.signal.removeEventListener('abort', stop);
    stop();
  }
};

export const downloadText = async (
  address: string,
  fetch: FetchLike,
  interrupt: AbortSignal,
  limits: DownloadLimits = SUMS_LIMITS,
): Promise<string> => {
  const name = shown(new URL(address));
  const deadline = new Deadline(interrupt, limits);
  const pieces: Uint8Array[] = [];
  try {
    const response = await get(address, fetch, deadline.signal);
    await readBody(response, limits.maxBytes, deadline, name, (piece) => pieces.push(piece));
  } catch (error) {
    throw deadline.reason(error, `the download of ${name}`);
  } finally {
    deadline.end();
  }
  return Buffer.concat(pieces).toString('utf8');
};

// Writes `address` to `path`, a file it creates, synced to disk, and returns its SHA-256.
export const downloadFile = async (
  address: string,
  path: string,
  fetch: FetchLike,
  interrupt: AbortSignal,
  limits: DownloadLimits = EXECUTABLE_LIMITS,
): Promise<string> => {
  const name = shown(new URL(address));
  const deadline = new Deadline(interrupt, limits);
  const hash = createHash('sha256');
  const fd = openSync(path, 'wx', 0o600);
  try {
    const response = await get(address, fetch, deadline.signal);
    await readBody(response, limits.maxBytes, deadline, name, (piece) => {
      hash.update(piece);
      for (let written = 0; written < piece.byteLength; ) {
        written += writeSync(fd, piece, written);
      }
    });
    fsyncSync(fd);
  } catch (error) {
    throw deadline.reason(error, `the download of ${name}`);
  } finally {
    deadline.end();
    closeSync(fd);
  }
  return hash.digest('hex');
};

// The latest release's version. GitHub answers its address with a redirect to the page of its
// tag, which is read without following it: the API would do, with a limit of requests per hour.
export const latestVersion = async (fetch: FetchLike, interrupt: AbortSignal): Promise<string> => {
  const address = `${RELEASES_URL}/latest`;
  const deadline = new Deadline(interrupt, {
    timeoutMs: LATEST_TIMEOUT_MS,
    stallMs: LATEST_TIMEOUT_MS,
  });
  let location: string | null;
  let status: number;
  try {
    const response = await reach(new URL(address), fetch, deadline.signal);
    status = response.status;
    location = response.headers.get('location');
    await response.body?.cancel();
  } catch (error) {
    throw deadline.reason(error, 'the search for the latest release');
  } finally {
    deadline.end();
  }
  const page = location === null ? null : new URL(location, address);
  const tagPage = `/${REPOSITORY}/releases/tag/v`;
  const tag =
    page !== null && page.origin === 'https://github.com' && page.pathname.startsWith(tagPage)
      ? page.pathname.slice(tagPage.length)
      : '';
  if (parseVersion(tag) === null) {
    throw new Error(
      `the latest release could not be found: ${address} answered ${status}${page === null ? '' : `, leading to ${shown(page)}`}`,
    );
  }
  return tag;
};
