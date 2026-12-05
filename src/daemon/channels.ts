import { createHmac } from 'node:crypto';
import { errorMessage } from '../errors.ts';
import type { Secret } from '../sandbox/redaction.ts';
import type { FindingSeverity } from '../tools/report-finding.ts';
import type { DaemonChannel } from './config.ts';
import { type Notification, notificationText, plainText, truncated } from './notifications.ts';

// One attempt to send a notification to a channel. Every channel is an HTTP POST; they differ in
// URL, headers and body.

export type Attempt =
  | { ok: true }
  | { ok: false; retry: boolean; retryAfterMs?: number; error: string };

const NTFY_PRIORITY: Record<FindingSeverity, number> = {
  info: 1,
  low: 2,
  medium: 3,
  high: 4,
  critical: 5,
};
// What Telegram takes in a message, and somewhat less than the 4096 bytes ntfy takes.
const TELEGRAM_MAX_CHARS = 4096;
const NTFY_MAX_CHARS = 1024;
// An answer is read for its retry_after only, within this.
const MAX_ANSWER_BYTES = 64 * 1024;

export interface PostRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
}

// The headers that sign `body` with `key`. The signature covers the time it was made, so a receiver
// can refuse one replayed later; `delivery` stays the same in every attempt, so a receiver can drop
// a repeat by it.
export const signatureHeaders = (
  key: string,
  delivery: string,
  body: string,
  now: number,
): Record<string, string> => {
  const timestamp = String(Math.floor(now / 1000));
  const signature = createHmac('sha256', key).update(`${timestamp}.${body}`).digest('hex');
  return {
    'x-nullrivet-delivery': delivery,
    'x-nullrivet-timestamp': timestamp,
    'x-nullrivet-signature': `sha256=${signature}`,
  };
};

// The notification as `channel` may get it: without the model's title when it is kept from it.
const forChannel = (channel: DaemonChannel, notification: Notification): Notification => {
  if (channel.modelText !== false || notification.titleFromModel !== true) return notification;
  const { titleFromModel: _, ...rest } = notification;
  return {
    ...rest,
    title: `a ${notification.severity} finding; its title, written by the model, is in the record and not sent here`,
  };
};

const requestOf = (
  channel: DaemonChannel,
  given: Notification,
  record: string,
  now: number,
): PostRequest => {
  const notification = forChannel(channel, given);
  if (channel.type === 'webhook') {
    const body = JSON.stringify({ v: 1, ...notification, record });
    return {
      url: channel.url,
      headers: {
        'content-type': 'application/json',
        ...signatureHeaders(channel.secret ?? '', notification.id, body, now),
      },
      body,
    };
  }
  const { headline, lines } = notificationText(notification, record);
  if (channel.type === 'ntfy') {
    // Published as JSON, so that no text reaches a header: ntfy takes a title and a priority in
    // headers too, and a header cannot hold every character.
    return {
      url: channel.url,
      headers: {
        'content-type': 'application/json',
        ...(channel.secret === undefined ? {} : { authorization: `Bearer ${channel.secret}` }),
      },
      body: JSON.stringify({
        topic: channel.topic,
        title: headline,
        message: truncated(lines.join('\n'), NTFY_MAX_CHARS),
        priority: NTFY_PRIORITY[notification.routeSeverity],
      }),
    };
  }
  // Without parse_mode, so that no character of the text is markup, and without a link preview.
  return {
    url: `${channel.url}bot${channel.secret}/sendMessage`,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      chat_id: channel.chat,
      text: truncated([headline, ...lines].join('\n'), TELEGRAM_MAX_CHARS),
      link_preview_options: { is_disabled: true },
    }),
  };
};

const boundedText = async (response: Response, max: number): Promise<string> => {
  const reader = response.body?.getReader();
  if (reader === undefined) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < max) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.length;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(chunks).subarray(0, max).toString('utf8');
};

// When the server asks to be tried again: its Retry-After header, in seconds or as a date, or the
// retry_after of a Telegram answer.
const retryAfter = async (
  response: Response,
  channel: DaemonChannel,
  now: number,
): Promise<number | undefined> => {
  const header = response.headers.get('retry-after');
  if (header !== null) {
    if (/^\d{1,9}$/.test(header.trim())) return Number(header.trim()) * 1000;
    const date = Date.parse(header);
    if (!Number.isNaN(date)) return Math.max(0, date - now);
  }
  if (channel.type !== 'telegram') return undefined;
  try {
    const answer = JSON.parse(await boundedText(response, MAX_ANSWER_BYTES)) as {
      parameters?: { retry_after?: unknown };
    };
    const seconds = answer.parameters?.retry_after;
    return typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0
      ? seconds * 1000
      : undefined;
  } catch {
    return undefined;
  }
};

// Why a request failed, without its URL: a Telegram URL holds the bot token.
const networkProblem = (error: unknown, secrets: readonly Secret[]): string => {
  const code = (error as { code?: unknown } | null)?.code;
  const message = plainText(
    errorMessage(error).replace(/[a-z][a-z0-9+.-]*:\/\/\S*/gi, '<url>'),
    secrets,
  );
  return typeof code === 'string' && /^[A-Za-z_]{1,64}$/.test(code)
    ? `${code}: ${message}`
    : message;
};

export interface SendDeps {
  fetch?: typeof fetch;
  now?: () => number;
  // Taken out of an error's text.
  secrets?: readonly Secret[];
}

// Posts `request` once, and resolves with the answer, or why there was none. A redirect is an
// answer, not followed, so a request goes nowhere the configuration does not name.
export const post = async (
  request: PostRequest,
  signal: AbortSignal,
  deps: SendDeps,
): Promise<Response | string> => {
  try {
    return await (deps.fetch ?? fetch)(request.url, {
      method: 'POST',
      headers: request.headers,
      body: request.body,
      redirect: 'manual',
      signal,
    });
  } catch (error) {
    return signal.aborted
      ? 'the server did not answer in time'
      : `the request failed: ${networkProblem(error, deps.secrets ?? [])}`;
  }
};

// Sends `notification` to `channel` once. `record` says where the full record is. An answer of
// 408, 429 or 5xx, and a request with no answer, may be tried again; any other answer is final,
// a redirect among them.
export const sendNotification = async (
  channel: DaemonChannel,
  notification: Notification,
  record: string,
  signal: AbortSignal,
  deps: SendDeps = {},
): Promise<Attempt> => {
  const now = (deps.now ?? Date.now)();
  const response = await post(requestOf(channel, notification, record, now), signal, deps);
  if (typeof response === 'string') return { ok: false, retry: true, error: response };
  if (response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return { ok: true };
  }
  const retry = response.status === 408 || response.status === 429 || response.status >= 500;
  const after = retry ? await retryAfter(response, channel, now) : undefined;
  await response.body?.cancel().catch(() => undefined);
  return {
    ok: false,
    retry,
    ...(after === undefined ? {} : { retryAfterMs: after }),
    error: `the server answered HTTP ${response.status}`,
  };
};
