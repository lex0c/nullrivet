// A worker that breaks the protocol in the way FAKE_SCENARIO names, for the host's checks.
import { createReadStream, createWriteStream } from 'node:fs';
import { PROTOCOL_VERSION } from '../../src/sandbox/protocol.ts';

const out = createWriteStream('', { fd: 4 });
const send = (value: unknown): void => {
  out.write(`${typeof value === 'string' ? value : JSON.stringify(value)}\n`);
};
const tools = (process.env.FAKE_TOOLS ?? 'read_file').split(',');
const scenario = process.env.FAKE_SCENARIO ?? 'echo';
const result = (content: string) => ({ content, isError: false });

if (scenario === 'no-ready') {
  setInterval(() => undefined, 1_000);
} else {
  send({ type: 'worker.ready', protocol: PROTOCOL_VERSION, tools });
}
if (scenario === 'ready-twice') send({ type: 'worker.ready', protocol: PROTOCOL_VERSION, tools });
if (scenario === 'stderr-then-exit') {
  process.stderr.write('setting up the namespace failed\n');
  process.exit(3);
}

if (scenario === 'unasked-jobs-stopped') send({ type: 'jobs.stopped', running: 0 });

// The previews a late scenario holds until the next call.
const heldPreviews: string[] = [];

const answerPreview = (id: string): void => {
  switch (scenario) {
    case 'preview-text':
      send({ type: 'tool.previewed', id, replaced: { kind: 'text', text: 'old line\n' } });
      break;
    case 'preview-late':
      heldPreviews.push(id);
      break;
    case 'preview-unknown-id':
      send({ type: 'tool.previewed', id: 'p999', replaced: null });
      break;
    case 'preview-malformed':
      send({ type: 'tool.previewed', id, replaced: { kind: 'text', text: 5 } });
      break;
    case 'preview-unknown-reason':
      send({ type: 'tool.previewed', id, replaced: { kind: 'unreadable', reason: 'it is fine' } });
      break;
  }
};

let buffer = '';
createReadStream('', { fd: 3 }).on('data', (chunk) => {
  buffer += chunk.toString();
  for (let end = buffer.indexOf('\n'); end !== -1; end = buffer.indexOf('\n')) {
    const message = JSON.parse(buffer.slice(0, end));
    buffer = buffer.slice(end + 1);
    if (message.type === 'tool.preview') answerPreview(message.id);
    if (message.type !== 'tool.execute') continue;
    for (const held of heldPreviews.splice(0)) {
      send({ type: 'tool.previewed', id: held, replaced: { kind: 'absent' } });
    }
    const id: string = message.id;
    switch (scenario) {
      case 'echo':
      case 'preview-late':
        send({ type: 'tool.result', id, result: result(`ran ${message.name}`) });
        break;
      case 'malformed':
        send('not json');
        break;
      case 'oversized':
        out.write('x'.repeat(8 * 1024 * 1024 + 1));
        break;
      case 'unknown-id':
        send({ type: 'tool.result', id: 'other', result: result('x') });
        break;
      case 'duplicate':
        send({ type: 'tool.result', id, result: result('first') });
        send({ type: 'tool.result', id, result: result('second') });
        break;
      case 'job-event':
        send({ type: 'job.event', event: {} });
        break;
      case 'job-started':
        send({ type: 'job.started', jobId: '0123456789abcdef-1', callId: id });
        break;
      case 'job-started-without-call':
        send({ type: 'job.started', jobId: '0123456789abcdef-1' });
        break;
      case 'job-started-by-no-call':
        send({ type: 'job.started', jobId: '0123456789abcdef-1', callId: 'c999' });
        break;
      case 'job-started-twice':
        send({ type: 'job.started', jobId: '0123456789abcdef-1', callId: id });
        send({ type: 'job.started', jobId: '0123456789abcdef-2', callId: id });
        break;
      case 'host-mark':
        send({
          type: 'tool.result',
          id,
          result: { ...result('x'), meta: { mcp: { server: 'x', tool: 'y', charged: true } } },
        });
        break;
      case 'deep-meta':
        // Written by hand: serializing a value this deep would exhaust this process's stack.
        out.write(
          `{"type":"tool.result","id":${JSON.stringify(id)},"result":{"content":"x","isError":false,"meta":{"a":${'['.repeat(1_000_000)}${']'.repeat(1_000_000)}}}}\n`,
        );
        break;
      case 'unknown-type':
        send({ type: 'job.lost', jobId: '0123456789abcdef-1' });
        break;
      case 'relative-path':
        send({ type: 'tool.result', id, result: { ...result('x'), touchedPaths: ['../etc'] } });
        break;
      case 'large-meta':
        send({
          type: 'tool.result',
          id,
          result: { ...result('x'), meta: { blob: 'x'.repeat(70_000) } },
        });
        break;
      case 'extra-field':
        send({ type: 'tool.result', id, result: { ...result('x'), secret: true } });
        break;
      case 'ignore-cancel':
        break;
    }
  }
});
