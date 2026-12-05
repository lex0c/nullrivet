// A worker that answers the host's calls as HOSTILE_PLAN says, for the fuzzing of the host's side of
// the protocol: each step of the plan takes a number of calls, the host's under way at once, and
// answers them in the order it gives, each as its action says: in one write or in pieces, or with a
// message the host must refuse. Every write is waited for, so what the host reads is in that order
// whatever follows, the worker's exit included.
import { closeSync, createReadStream, createWriteStream } from 'node:fs';
import { PROTOCOL_VERSION } from '../../src/sandbox/protocol.ts';
import { generator, mutate } from '../helpers/fuzz.ts';
import { type Action, contentFor, type Step } from '../helpers/hostile-plan.ts';

const out = createWriteStream('', { fd: 4 });
const write = (data: string | Uint8Array): Promise<void> =>
  new Promise((resolve) => out.write(data, () => resolve()));
const send = (value: unknown): Promise<void> => write(`${JSON.stringify(value)}\n`);
const tools = (process.env.HOSTILE_TOOLS ?? 'read_file').split(',');
const plan = JSON.parse(process.env.HOSTILE_PLAN ?? '[]') as Step[];

interface Call {
  id: string;
  path: string;
}

const resultOf = (call: Call) => ({
  type: 'tool.result',
  id: call.id,
  result: { content: contentFor(call.path), isError: false },
});

const perform = async (
  action: Action,
  call: Call,
  g: ReturnType<typeof generator>,
): Promise<void> => {
  switch (action) {
    case 'reply':
      return send(resultOf(call));
    case 'pieces': {
      const line = Buffer.from(`${JSON.stringify(resultOf(call))}\n`);
      const cuts = Array.from({ length: 1 + g.below(3) }, () => g.below(line.length)).sort(
        (a, b) => a - b,
      );
      let from = 0;
      for (const cut of [...cuts, line.length]) {
        await write(line.subarray(from, cut));
        from = cut;
        await Bun.sleep(g.below(5));
      }
      return;
    }
    case 'unknown-id':
      return send({ ...resultOf(call), id: `${call.id}x` });
    case 'duplicate':
      await send(resultOf(call));
      return send(resultOf(call));
    case 'malformed':
      return write('not json\n');
    case 'mutated': {
      const line = mutate(Buffer.from(JSON.stringify(resultOf(call))), g);
      return write(Buffer.concat([line, Buffer.from('\n')]));
    }
    case 'ready-again':
      return send({ type: 'worker.ready', protocol: PROTOCOL_VERSION, tools });
    case 'jobs-stopped':
      return send({ type: 'jobs.stopped', running: 0 });
    case 'job-started':
      return send({ type: 'job.started', jobId: '0123456789abcdef-1', callId: call.id });
    case 'error':
      return send({ type: 'worker.error', message: 'failed' });
    case 'exit':
      process.exit(7);
      return;
    case 'close':
      out.destroy();
      closeSync(4);
      return;
  }
};

const answer = async (step: Step, calls: Call[]): Promise<void> => {
  const g = generator(step.seed);
  for (const place of step.order) {
    await perform(step.actions[place] as Action, calls[place] as Call, g);
  }
};

await send({ type: 'worker.ready', protocol: PROTOCOL_VERSION, tools });
let steps = 0;
let received: Call[] = [];
let answering = Promise.resolve();
let buffer = '';
createReadStream('', { fd: 3 }).on('data', (chunk) => {
  buffer += chunk.toString();
  for (let end = buffer.indexOf('\n'); end !== -1; end = buffer.indexOf('\n')) {
    const message = JSON.parse(buffer.slice(0, end));
    buffer = buffer.slice(end + 1);
    if (message.type !== 'tool.execute') continue;
    received.push({ id: message.id, path: message.input.path });
    const step = plan[steps];
    if (step === undefined || received.length < step.calls) continue;
    const calls = received;
    received = [];
    steps += 1;
    answering = answering.then(() => answer(step, calls));
  }
});
