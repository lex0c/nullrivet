import { writeFileSync } from 'node:fs';

// A stand-in for a task the daemon starts: it records what it was given (arguments, environment
// and stdin) in a file, then writes the NDJSON of its scenario.
const [scenario, record, ...args] = process.argv.slice(2);
const emit = (event: Record<string, unknown>): void => {
  process.stdout.write(`${JSON.stringify({ v: 1, ...event })}\n`);
};

const chunks: Buffer[] = [];
for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
writeFileSync(
  record as string,
  JSON.stringify({
    args,
    env: Object.keys(process.env).sort(),
    stdin: Buffer.concat(chunks).toString(),
  }),
);

const finding = {
  title: 'Repeated failures',
  severity: 'medium',
  category: 'authentication',
  summary: 'Forty failures.',
  evidence: ['batch:1'],
  actionRequired: false,
};

switch (scenario) {
  case 'complete':
    emit({ type: 'agent:start' });
    emit({ type: 'evidence', state: 'opened', path: '/evidence/log.jsonl' });
    emit({ type: 'usage', input: 1000, output: 100, cacheRead: 500, cacheWrite: 0 });
    emit({ type: 'text:delta', text: 'narration before the tools' });
    emit({ type: 'tool:start', id: 't1', name: 'read_file', args: { path: '/secret' }, step: 1 });
    emit({
      type: 'tool:end',
      id: 't1',
      name: 'read_file',
      content: 'SECRET CONTENT',
      isError: false,
    });
    emit({ type: 'tool:start', id: 'f1', name: 'report_finding', args: finding, step: 2 });
    emit({
      type: 'tool:end',
      id: 'f1',
      name: 'report_finding',
      content: 'Finding 1 recorded.',
      isError: false,
      meta: { finding },
    });
    emit({
      type: 'usage',
      input: 2000,
      output: 4000,
      cacheRead: 0,
      cacheWrite: 0,
      estimated: true,
    });
    emit({ type: 'warning', message: 'the window ended', code: 'window.ended' });
    emit({ type: 'text:delta', text: 'The report.' });
    emit({ type: 'agent:end', reason: 'budget', limit: 'tokens', message: 'stopped' });
    emit({
      type: 'evidence',
      state: 'closed',
      path: '/evidence/log.jsonl',
      entries: 9,
      hash: 'a'.repeat(64),
    });
    process.exit(3);
    break;
  case 'report-with-finding':
    // The last step: the report and a finding in one response, the text first.
    emit({ type: 'tool:start', id: 't1', name: 'read_file', args: {}, step: 1 });
    emit({ type: 'tool:end', id: 't1', name: 'read_file', content: 'x', isError: false });
    emit({ type: 'text:delta', text: 'The final report.' });
    emit({ type: 'tool:start', id: 'f1', name: 'report_finding', args: finding, step: 2 });
    emit({
      type: 'tool:end',
      id: 'f1',
      name: 'report_finding',
      content: 'Finding 1 recorded.',
      isError: false,
      meta: { finding },
    });
    emit({ type: 'agent:end', reason: 'budget', limit: 'steps', message: 'stopped' });
    process.exit(3);
    break;
  case 'mcp': {
    emit({ type: 'agent:start' });
    const call = (id: string, server: string, content: string, isError: boolean) => {
      emit({ type: 'tool:start', id, name: `mcp__${server}__lookup`, args: { q: 'x' }, step: 1 });
      emit({
        type: 'tool:end',
        id,
        name: `mcp__${server}__lookup`,
        content,
        isError,
        meta: { mcp: { server, tool: 'lookup' } },
      });
    };
    call('m1', 'records', 'found', false);
    call(
      'm2',
      'records',
      'error [mcp.http]: mcp__records__lookup failed: the server answered HTTP 500',
      true,
    );
    call('m3', 'tickets', 'found', false);
    call('m4', 'tickets', 'error [mcp.limit]: mcp__tickets__lookup was not executed', true);
    emit({ type: 'text:delta', text: 'looked up' });
    emit({ type: 'agent:end', reason: 'done' });
    break;
  }
  case 'mcp-without-server':
    emit({ type: 'agent:start' });
    emit({
      type: 'tool:end',
      id: 'm1',
      name: 'mcp__records__lookup',
      content: 'found',
      isError: false,
      meta: { mcp: { tool: 'lookup' } },
    });
    emit({ type: 'agent:end', reason: 'done' });
    break;
  case 'inconsistent':
    emit({ type: 'usage', input: 10, output: 5, cacheRead: 0, cacheWrite: 0 });
    emit({ type: 'agent:end', reason: 'done' });
    process.exit(1);
    break;
  case 'bad-usage':
    emit({ type: 'usage', input: -5, output: 1.5, cacheRead: 0, cacheWrite: 0 });
    await Bun.sleep(30_000);
    break;
  case 'bad-finding':
    emit({
      type: 'tool:end',
      id: 'f1',
      name: 'report_finding',
      content: 'Finding 1 recorded.',
      isError: false,
      meta: { finding: { ...finding, title: '' } },
    });
    await Bun.sleep(30_000);
    break;
  case 'bad-end':
    emit({ type: 'agent:end', reason: 'finished' });
    await Bun.sleep(30_000);
    break;
  case 'null':
    process.stdout.write('null\n');
    await Bun.sleep(30_000);
    break;
  case 'garbage':
    process.stdout.write('this is not NDJSON\n');
    await Bun.sleep(30_000);
    break;
  case 'deaf':
    process.on('SIGINT', () => {});
    process.on('SIGTERM', () => {});
    emit({ type: 'agent:start' });
    await Bun.sleep(30_000);
    break;
  case 'no-end':
    emit({ type: 'agent:start' });
    emit({ type: 'evidence', state: 'opened', path: '/nonexistent/log.jsonl' });
    process.exit(1);
    break;
  default:
    process.exit(2);
}
