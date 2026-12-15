import { afterAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type Agent,
  type AgentOptions,
  createAgent,
  INVESTIGATION_FINAL_STEP_NOTE,
  UNATTENDED_FINAL_STEP_NOTE,
} from '../../src/agent/agent.ts';
import { Conversation } from '../../src/agent/conversation.ts';
import type { AgentEvent } from '../../src/agent/events.ts';
import { IN_PROCESS_BACKEND, type ToolBackend } from '../../src/agent/tool-broker.ts';
import { InstructionsLoader } from '../../src/instructions/agents-loader.ts';
import type { GenerateRequest } from '../../src/providers/types.ts';
import { JobProjection } from '../../src/sandbox/job-projection.ts';
import { FENCE } from '../../src/sanitize/fence.ts';
import { BUILTIN_TOOLS } from '../../src/tools/index.ts';
import { removeOutputFiles } from '../../src/tools/output-files.ts';
import type { Tool } from '../../src/tools/types.ts';
import {
  createMockProvider,
  type MockProvider,
  textTurn,
  toolTurn,
} from '../helpers/mock-provider.ts';

// A provider whose stream stays open until the request is cancelled.
const silentProvider = () => {
  const provider = createMockProvider([]);
  provider.generate = async function* (_req, signal) {
    yield { kind: 'start', message_id: 'm' };
    await new Promise<void>((resolve) => signal?.addEventListener('abort', () => resolve()));
  };
  return provider;
};

describe('time limit', () => {
  test('a task that runs past its time limit ends at a limit, not as an interrupt', async () => {
    const agent = await createAgent({
      toolBackend: IN_PROCESS_BACKEND,
      provider: silentProvider(),
      tools: [],
      mode: 'auto',
      cwd: '/tmp',
      instructions: null,
      timeLimitMs: 30,
    });
    const events: AgentEvent[] = [];
    const result = await agent.run('go', { onEvent: (e) => events.push(e) });
    expect(result.reason).toBe('budget');
    expect(result.limit).toBe('time');
    expect(result.message).toBe('time limit of 1s reached');
    expect(events.at(-1)).toEqual({
      type: 'agent:end',
      reason: 'budget',
      message: 'time limit of 1s reached',
      limit: 'time',
    });
  });

  test('an interrupt before the limit is still an interrupt', async () => {
    const agent = await createAgent({
      toolBackend: IN_PROCESS_BACKEND,
      provider: silentProvider(),
      tools: [],
      mode: 'auto',
      cwd: '/tmp',
      instructions: null,
      timeLimitMs: 60_000,
    });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 10);
    const result = await agent.run('go', { signal: controller.signal });
    expect(result.reason).toBe('aborted');
  });

  test('a limit too large for a timer does not stop the task at once', async () => {
    const agent = await createAgent({
      toolBackend: IN_PROCESS_BACKEND,
      provider: createMockProvider([textTurn('one')]),
      tools: [],
      mode: 'auto',
      cwd: '/tmp',
      instructions: null,
      timeLimitMs: 3_000_000_000,
    });
    expect((await agent.run('first')).reason).toBe('done');
  });

  test('the limit applies to each task separately', async () => {
    const agent = await createAgent({
      toolBackend: IN_PROCESS_BACKEND,
      provider: createMockProvider([textTurn('one'), textTurn('two')]),
      tools: [],
      mode: 'auto',
      cwd: '/tmp',
      instructions: null,
      timeLimitMs: 200,
    });
    expect((await agent.run('first')).reason).toBe('done');
    await Bun.sleep(250);
    expect((await agent.run('second')).reason).toBe('done');
  });
});

describe('piped input', () => {
  test('is sent as a fenced block after the prompt', async () => {
    const provider = createMockProvider([textTurn('ok')]);
    const agent = await createAgent({
      toolBackend: IN_PROCESS_BACKEND,
      provider,
      tools: [],
      mode: 'auto',
      cwd: '/tmp',
      instructions: null,
    });
    await agent.run('review this', { input: 'the diff' });
    expect(provider.calls[0]?.req.messages[0]?.content).toEqual([
      { type: 'text', text: 'review this' },
      { type: 'text', text: `<input fence="${FENCE}">\nthe diff\n</input fence="${FENCE}">` },
    ]);
  });
});

describe('project instructions of the working directory', () => {
  test('are sent in the user turn, fenced, and not in the system prompt', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'nullrivet-agent-')));
    try {
      const project = join(root, 'project');
      await mkdir(join(project, '.git'), { recursive: true });
      await writeFile(join(project, 'AGENTS.md'), 'use tabs');
      const provider = createMockProvider([textTurn('ok')]);
      const agent = await createAgent({
        toolBackend: IN_PROCESS_BACKEND,
        provider,
        tools: [],
        mode: 'auto',
        cwd: project,
        instructions: new InstructionsLoader({ home: root }),
      });
      await agent.run('go');
      const request = provider.calls[0]?.req;
      expect(request?.system).not.toContain('use tabs');
      const first = request?.messages[0]?.content;
      const context = Array.isArray(first) && first[0]?.type === 'text' ? first[0].text : '';
      expect(context).toContain(
        `fence="${FENCE}">\nuse tabs\n</project_instructions fence="${FENCE}">`,
      );
      expect(Array.isArray(first) && first[1]?.type === 'text' ? first[1].text : '').toBe('go');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('checkpoint', () => {
  test('is called after each step with tool results and when a turn ends', async () => {
    const provider = createMockProvider([
      toolTurn([{ id: 't1', name: 'echo', args: {} }]),
      textTurn('done'),
    ]);
    const agent = await createAgent({
      toolBackend: IN_PROCESS_BACKEND,
      provider,
      tools: [
        {
          name: 'echo',
          description: 'echo',
          inputSchema: { type: 'object' },
          effect: 'read',
          execute: async () => ({ content: 'ok', isError: false }),
        },
      ],
      mode: 'auto',
      cwd: '/tmp',
      instructions: null,
    });
    const seen: number[] = [];
    agent.checkpoint = async () => {
      seen.push(agent.conversation.messages().length);
    };
    await agent.run('go');
    // After the tool step (prompt, call, results), then at the end with the final answer.
    expect(seen).toEqual([3, 4]);
  });

  test('is called after a manual compaction', async () => {
    const agent = await createAgent({
      toolBackend: IN_PROCESS_BACKEND,
      provider: createMockProvider([]),
      tools: [],
      mode: 'auto',
      cwd: '/tmp',
      instructions: null,
    });
    let calls = 0;
    agent.checkpoint = async () => {
      calls++;
    };
    await agent.compact();
    expect(calls).toBe(1);
  });

  test('is called when a turn is interrupted, with the conversation still consistent', async () => {
    const agent = await createAgent({
      toolBackend: IN_PROCESS_BACKEND,
      provider: silentProvider(),
      tools: [],
      mode: 'auto',
      cwd: '/tmp',
      instructions: null,
    });
    let calls = 0;
    agent.checkpoint = async () => {
      calls++;
    };
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 10);
    await agent.run('go', { signal: controller.signal });
    expect(calls).toBe(1);
  });
});

describe('mode switch', () => {
  const lastMessage = (provider: MockProvider, call: number): string =>
    JSON.stringify(provider.calls[call]?.req.messages.at(-1));
  const notes = (provider: MockProvider): number[] =>
    provider.calls.map(
      (c) =>
        JSON.stringify(c.req.messages).split('The user switched the execution mode').length - 1,
    );

  test('a switch between prompts is announced once, with the next prompt', async () => {
    const provider = createMockProvider([textTurn('one'), textTurn('two'), textTurn('three')]);
    const agent = await createAgent({
      toolBackend: IN_PROCESS_BACKEND,
      provider,
      tools: [],
      mode: 'readonly',
      cwd: '/tmp',
      instructions: null,
    });
    await agent.run('first');
    agent.mode = 'auto';
    await agent.run('second');
    await agent.run('third');
    expect(notes(provider)).toEqual([0, 1, 1]);
    expect(lastMessage(provider, 1)).toContain('second');
    expect(lastMessage(provider, 1)).toContain('from readonly to auto');
  });

  test('a switch during a task is announced with the next tool results', async () => {
    const provider = createMockProvider([
      toolTurn([{ id: 't1', name: 'echo', args: {} }]),
      textTurn('done'),
    ]);
    let agent: Agent | undefined;
    agent = await createAgent({
      toolBackend: IN_PROCESS_BACKEND,
      provider,
      tools: [
        {
          name: 'echo',
          description: 'echo',
          inputSchema: { type: 'object' },
          effect: 'read',
          execute: async () => {
            if (agent !== undefined) agent.mode = 'readonly';
            return { content: 'ok', isError: false };
          },
        },
      ],
      mode: 'auto',
      cwd: '/tmp',
      instructions: null,
    });
    await agent.run('go');
    expect(notes(provider)).toEqual([0, 1]);
    expect(lastMessage(provider, 1)).toContain('tool_result');
    expect(lastMessage(provider, 1)).toContain('from auto to readonly');
  });

  test('a cleared conversation starts without a note', async () => {
    const provider = createMockProvider([textTurn('one'), textTurn('two')]);
    const agent = await createAgent({
      toolBackend: IN_PROCESS_BACKEND,
      provider,
      tools: [],
      mode: 'readonly',
      cwd: '/tmp',
      instructions: null,
    });
    await agent.run('first');
    agent.clear();
    agent.mode = 'auto';
    await agent.run('second');
    expect(notes(provider)).toEqual([0, 0]);
  });

  test('a restored conversation produced in another mode is announced', async () => {
    const earlier = new Conversation();
    earlier.appendUser('create a file');
    earlier.appendAssistant([{ type: 'text', text: 'I am in readonly mode and cannot.' }]);
    earlier.setRequestMode('readonly');
    const provider = createMockProvider([textTurn('done')]);
    const agent = await createAgent({
      toolBackend: IN_PROCESS_BACKEND,
      provider,
      tools: [],
      mode: 'auto',
      cwd: '/tmp',
      instructions: null,
    });
    agent.conversation.restore(earlier.snapshot());
    await agent.run('try again');
    expect(lastMessage(provider, 0)).toContain('from readonly to auto');
  });
});

describe('background jobs', () => {
  afterAll(() => removeOutputFiles());

  const JOB_TOOLS = ['bash_background', 'bash_jobs', 'bash_kill'];
  const offered = (req: GenerateRequest | undefined): string[] =>
    (req?.tools ?? []).map((t) => t.name);

  // That subagents never get them is checked with the subagent tests.
  test('the job tools are offered in auto mode only', async () => {
    const provider = createMockProvider([textTurn('done'), textTurn('fine')]);
    const agent = await createAgent({
      toolBackend: IN_PROCESS_BACKEND,
      provider,
      tools: [],
      mode: 'auto',
      cwd: '/tmp',
      instructions: null,
      backgroundJobs: 'interactive',
    });
    await agent.run('go');
    for (const name of JOB_TOOLS) expect(offered(provider.calls[0]?.req)).toContain(name);

    agent.mode = 'readonly';
    await agent.run('again');
    for (const name of JOB_TOOLS) expect(offered(provider.calls.at(-1)?.req)).not.toContain(name);
  });

  test('a job that ends after a switch to readonly is still reported', async () => {
    const provider = createMockProvider([
      toolTurn([{ id: 't1', name: 'bash_background', args: { command: 'echo hi' } }]),
      textTurn('started'),
      ...Array.from({ length: 50 }, () => textTurn('noted')),
    ]);
    const agent = await createAgent({
      toolBackend: IN_PROCESS_BACKEND,
      provider,
      tools: [],
      mode: 'auto',
      cwd: '/tmp',
      instructions: null,
      backgroundJobs: 'interactive',
    });
    await agent.run('start it');
    agent.mode = 'readonly';
    // Asks again until the job has ended, rather than guessing how long that takes.
    const note = /<agent-note>Background job [0-9a-f]{16}-1 completed with exit code 0/;
    let last = '';
    for (let attempt = 0; attempt < 50 && !note.test(last); attempt++) {
      if (attempt > 0) await Bun.sleep(100);
      await agent.run('anything new?');
      last = JSON.stringify(provider.calls.at(-1)?.req.messages);
    }
    expect(last).toMatch(note);
    expect(offered(provider.calls.at(-1)?.req)).not.toContain('bash_jobs');
  });

  test('a turn on job events starts nothing when none are pending', async () => {
    const provider = createMockProvider([]);
    const agent = await createAgent({
      toolBackend: IN_PROCESS_BACKEND,
      provider,
      tools: [],
      mode: 'auto',
      cwd: '/tmp',
      instructions: null,
      backgroundJobs: 'interactive',
    });
    expect(agent.hasBackgroundEvents()).toBe(false);
    expect(await agent.runOnBackgroundEvents()).toBeNull();
    expect(provider.calls).toHaveLength(0);
  });

  test('a job that ends is announced, and a turn without a prompt reports it', async () => {
    const provider = createMockProvider([
      toolTurn([{ id: 't1', name: 'bash_background', args: { command: 'echo hi' } }]),
      textTurn('started'),
      textTurn('noted'),
    ]);
    const agent = await createAgent({
      toolBackend: IN_PROCESS_BACKEND,
      provider,
      tools: [],
      mode: 'auto',
      cwd: '/tmp',
      instructions: null,
      backgroundJobs: 'interactive',
    });
    let announced = 0;
    agent.onBackgroundEvent(() => {
      announced += 1;
    });
    await agent.run('start it');
    const deadline = Date.now() + 5_000;
    while (!agent.hasBackgroundEvents() && Date.now() < deadline) await Bun.sleep(20);
    await Promise.resolve();
    expect(announced).toBe(1);
    expect((await agent.runOnBackgroundEvents())?.reason).toBe('done');
    expect(provider.calls.at(-1)?.req.messages.at(-1)).toMatchObject({ role: 'user' });
    expect(String(provider.calls.at(-1)?.req.messages.at(-1)?.content)).toMatch(
      /^<agent-note>Background job [0-9a-f]{16}-1 completed with exit code 0 after \S+\.[^<]*<\/agent-note>$/,
    );
    expect(agent.hasBackgroundEvents()).toBe(false);
  });

  test('after clear, the events of jobs started before are not reported', async () => {
    const provider = createMockProvider([
      toolTurn([{ id: 't1', name: 'bash_background', args: { command: 'sleep 0.3' } }]),
      textTurn('started'),
    ]);
    const agent = await createAgent({
      toolBackend: IN_PROCESS_BACKEND,
      provider,
      tools: [],
      mode: 'auto',
      cwd: '/tmp',
      instructions: null,
      backgroundJobs: 'interactive',
    });
    let announced = 0;
    agent.onBackgroundEvent(() => {
      announced += 1;
    });
    await agent.run('start it');
    expect(agent.backgroundWork()).toEqual({ jobs: 1, subagents: 0, queuedSubagents: 0 });
    agent.clear();
    // The job keeps running after clear, and the interface still counts it.
    expect(agent.backgroundWork().jobs).toBe(1);
    const deadline = Date.now() + 5_000;
    while (announced === 0 && Date.now() < deadline) await Bun.sleep(20);
    expect(announced).toBe(1);
    // The announcement comes once the job's end is recorded, so a count read then is current.
    expect(agent.backgroundWork().jobs).toBe(0);
    expect(agent.hasBackgroundEvents()).toBe(false);
    expect(await agent.runOnBackgroundEvents()).toBeNull();
    expect(provider.calls).toHaveLength(2);
  });

  // Models were seen setting ready_pattern for short commands, which added a note with nothing to
  // wait for.
  const readyPatternDescription = async (): Promise<string> => {
    const provider = createMockProvider([textTurn('ok')]);
    const agent = await createAgent({
      toolBackend: IN_PROCESS_BACKEND,
      provider,
      tools: [],
      mode: 'auto',
      cwd: '/tmp',
      instructions: null,
      backgroundJobs: 'interactive',
    });
    await agent.run('go');
    const tool = provider.calls[0]?.req.tools?.find((t) => t.name === 'bash_background');
    const schema = tool?.input_schema as {
      properties?: { ready_pattern?: { description?: string } };
    };
    return schema.properties?.ready_pattern?.description ?? '';
  };

  test('the job tools tell the model what happens once it finishes', async () => {
    const description = async (session: 'interactive' | 'one-shot'): Promise<string> => {
      const provider = createMockProvider([textTurn('ok')]);
      const agent = await createAgent({
        toolBackend: IN_PROCESS_BACKEND,
        provider,
        tools: [],
        mode: 'auto',
        cwd: '/tmp',
        instructions: null,
        backgroundJobs: session,
      });
      await agent.run('go');
      const tools = provider.calls[0]?.req.tools ?? [];
      return tools.find((t) => t.name === 'bash_background')?.description ?? '';
    };
    const interactive = await description('interactive');
    expect(interactive).toContain(
      "usually by a new turn of your own; the session can hold that turn back until the user's next message",
    );
    expect(interactive).toContain(
      'end your turn instead, and use bash_jobs with wait_ms only when your next step needs its result',
    );
    expect(await readyPatternDescription()).toStartWith(
      'Only for a job that keeps running once it is up, such as a server or a watcher',
    );
    const oneShot = await description('one-shot');
    expect(oneShot).toContain('nullrivet exits when you finish, which stops running jobs');
    expect(oneShot).not.toContain('end your turn');
  });
});

describe('tool backend', () => {
  test('background jobs are refused with a backend that does not run them', async () => {
    const backend = { execute: IN_PROCESS_BACKEND.execute };
    await expect(
      createAgent({
        provider: createMockProvider([]),
        tools: [],
        toolBackend: backend,
        mode: 'auto',
        cwd: '/tmp',
        instructions: null,
        backgroundJobs: 'interactive',
      }),
    ).rejects.toThrow('background jobs need a tool backend that runs them');
    const agent = await createAgent({
      provider: createMockProvider([]),
      tools: [],
      toolBackend: backend,
      mode: 'auto',
      cwd: '/tmp',
      instructions: null,
    });
    expect(agent.backgroundWork()).toEqual({ jobs: 0, subagents: 0, queuedSubagents: 0 });
  });

  test('with a backend that runs the jobs, the agent offers their tools and reports their events', async () => {
    const jobs = new JobProjection();
    const received: string[] = [];
    const backend = {
      execute: async (tool: { name: string }) => {
        received.push(tool.name);
        return { content: 'started in the backend', isError: false };
      },
      jobs,
    };
    const provider = createMockProvider([
      toolTurn([{ id: 'b1', name: 'bash_background', args: { command: 'sleep 1' } }]),
      textTurn('started'),
      textTurn('noted'),
    ]);
    const agent = await createAgent({
      provider,
      tools: [],
      toolBackend: backend,
      mode: 'auto',
      cwd: '/tmp',
      instructions: null,
      backgroundJobs: 'one-shot',
    });
    await agent.run('start it');
    expect(provider.calls[0]?.req.tools?.map((t) => t.name)).toContain('bash_background');
    expect(received).toEqual(['bash_background']);
    const id = '0123456789abcdef-1';
    const log = { parts: [], savedBytes: 0, receivedBytes: 0 };
    expect(jobs.receive({ type: 'job.started', jobId: id, callId: '1' })).toBeNull();
    expect(agent.backgroundWork().jobs).toBe(1);
    const event = {
      type: 'job.finished' as const,
      jobId: id,
      at: Date.now(),
      durationMs: 1000,
      status: 'completed' as const,
      exitCode: 0,
      signal: null,
      log,
    };
    expect(jobs.receive({ type: 'job.event', seq: 1, event })).toBeNull();
    expect(agent.hasBackgroundEvents()).toBe(true);
    expect(agent.backgroundWork().jobs).toBe(0);
    await agent.runOnBackgroundEvents();
    const last = provider.calls.at(-1)?.req.messages.at(-1)?.content;
    expect(JSON.stringify(last)).toContain(`Background job ${id} completed with exit code 0`);
    expect(agent.hasBackgroundEvents()).toBe(false);
  });
});

describe('an investigation', () => {
  // Runs each call with the built-in tool of its name, as a sandbox's worker does, whatever tool
  // the agent offered under that name.
  const byName: ToolBackend = {
    execute: async (tool, input, context) => {
      const builtin = BUILTIN_TOOLS.find((candidate) => candidate.name === tool.name);
      return builtin === undefined
        ? IN_PROCESS_BACKEND.execute(tool, input, context)
        : builtin.execute(input, context);
    },
  };
  const readLog = async (options: Partial<AgentOptions>) => {
    const dir = await mkdtemp(join(tmpdir(), 'nullrivet-investigation-'));
    try {
      await writeFile(join(dir, 'app.log'), 'first\nsecond\n');
      const provider = createMockProvider([
        toolTurn([{ id: 'r1', name: 'read_file', args: { path: 'app.log' } }]),
        textTurn('done'),
      ]);
      const agent = await createAgent({
        toolBackend: byName,
        provider,
        tools: BUILTIN_TOOLS,
        mode: 'readonly',
        cwd: dir,
        instructions: null,
        unattended: 'monitor',
        ...options,
      });
      const events: AgentEvent[] = [];
      await agent.run('go', { onEvent: (event) => events.push(event) });
      const end = events.find((event) => event.type === 'tool:end');
      return {
        description: provider.calls[0]?.req.tools?.find((tool) => tool.name === 'read_file')
          ?.description,
        sent: JSON.stringify(provider.calls[1]?.req.messages),
        shown: end?.type === 'tool:end' ? end.content : undefined,
      };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };

  test('numbers the lines read_file returns, whatever backend runs it', async () => {
    const numbered = '1\tfirst\n2\tsecond\n';
    const read = await readLog({ investigation: 'lines' });
    expect(read.description).toContain('preceded by its 1-based number');
    expect(read.sent).toContain(JSON.stringify(numbered).slice(1, -1));
    expect(read.shown).toBe(numbered);
  });

  test('leaves the lines verbatim without one', async () => {
    const read = await readLog({});
    expect(read.description).toContain('without line-number prefixes');
    expect(read.shown).toBe('first\nsecond\n');
  });

  test('records what each task observes as evidence, which its hypotheses, findings and conclusion cite', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'nullrivet-investigation-'));
    try {
      await writeFile(join(dir, 'app.log'), 'first\nsecond\n');
      const read = { id: 'r1', name: 'read_file', args: { path: 'app.log' } };
      const finding = (evidenceIds: string[]) => ({
        title: 'The application stopped',
        severity: 'medium',
        category: 'availability',
        summary: 'It logged two lines.',
        evidenceIds,
        confidence: 'medium',
      });
      const provider = createMockProvider([
        toolTurn([read]),
        toolTurn([
          {
            id: 'h1',
            name: 'hypothesis',
            args: { statement: 'It stopped', status: 'supported', supportingEvidenceIds: ['E2'] },
          },
        ]),
        toolTurn([{ id: 'f1', name: 'report_finding', args: finding(['E2', 'E5']) }]),
        toolTurn([{ id: 'f2', name: 'report_finding', args: finding(['E1', 'E2']) }]),
        toolTurn([{ id: 'e1', name: 'evidence_read', args: { id: 'E2' } }]),
        toolTurn([
          {
            id: 'c1',
            name: 'conclude',
            args: { assessment: 'incident_supported', confidence: 'medium', evidenceIds: ['E2'] },
          },
        ]),
        textTurn('done'),
        toolTurn([read]),
        textTurn('done'),
      ]);
      const agent = await createAgent({
        toolBackend: byName,
        provider,
        tools: BUILTIN_TOOLS,
        mode: 'readonly',
        cwd: dir,
        instructions: null,
        unattended: 'monitor',
        investigation: 'evidence',
      });
      const ends = async (input?: string) => {
        const events: AgentEvent[] = [];
        await agent.run('go', {
          onEvent: (event) => events.push(event),
          ...(input === undefined ? {} : { input }),
        });
        return events.flatMap((event) => (event.type === 'tool:end' ? [event] : []));
      };
      const [shown, hypothesis, refused, recorded, reread, concluded] = await ends(
        'alert: the application is down',
      );
      expect(shown?.content).toBe('[evidence E2]\n1\tfirst\n2\tsecond\n');
      expect(shown?.meta?.investigation).toEqual({
        evidenceId: 'E2',
        kind: 'observation',
        source: 'file',
      });
      expect(hypothesis?.content).toBe(
        'H1 recorded: supported; supporting E2; contradicting none.',
      );
      expect(refused?.content).toStartWith(
        'error [investigation.unknown_evidence]: this task has no evidence E5',
      );
      expect(recorded?.meta?.finding).toMatchObject({
        evidenceIds: ['E1', 'E2'],
        confidence: 'medium',
      });
      expect(reread?.content).toBe(
        '[evidence E2: observation, from read_file {"path":"app.log"}]\n1\tfirst\n2\tsecond',
      );
      expect(reread?.meta?.investigation).toBeUndefined();
      expect(concluded?.content).toBe(
        'Conclusion recorded: incident_supported, confidence medium.',
      );
      const request = provider.calls[0]?.req;
      expect(request?.system).toContain('# Investigation');
      // The task's own tools come last, report_finding the last of them.
      expect(request?.tools?.map((tool) => tool.name).slice(-4)).toEqual([
        'evidence_read',
        'hypothesis',
        'conclude',
        'report_finding',
      ]);
      // The next task has evidence of its own, from E1.
      const [next] = await ends();
      expect(next?.content).toStartWith('[evidence E1]\n');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('takes no refused call for evidence a conclusion can rest on', async () => {
    const provider = createMockProvider([
      toolTurn([{ id: 'b1', name: 'bash', args: { command: 'uptime' } }]),
      toolTurn([
        {
          id: 'c1',
          name: 'conclude',
          args: { assessment: 'likely_benign', confidence: 'high', evidenceIds: ['E1'] },
        },
      ]),
      textTurn('done'),
    ]);
    const agent = await createAgent({
      toolBackend: IN_PROCESS_BACKEND,
      provider,
      tools: BUILTIN_TOOLS,
      mode: 'readonly',
      cwd: '/tmp',
      instructions: null,
      unattended: 'monitor',
      investigation: 'evidence',
    });
    const events: AgentEvent[] = [];
    await agent.run('go', { onEvent: (event) => events.push(event) });
    const [refused, concluded] = events.flatMap((event) =>
      event.type === 'tool:end' ? [event] : [],
    );
    expect(refused?.content).toStartWith('error [policy.denied]');
    expect(refused?.meta?.investigation).toBeUndefined();
    expect(concluded?.content).toStartWith(
      'error [investigation.unknown_evidence]: this task has no evidence E1',
    );
  });

  test('offers no evidence_read with numbered lines alone', async () => {
    const provider = createMockProvider([textTurn('done')]);
    const agent = await createAgent({
      toolBackend: IN_PROCESS_BACKEND,
      provider,
      tools: BUILTIN_TOOLS,
      mode: 'readonly',
      cwd: '/tmp',
      instructions: null,
      unattended: 'monitor',
      investigation: 'lines',
    });
    await agent.run('go');
    const request = provider.calls[0]?.req;
    expect(request?.tools?.map((tool) => tool.name)).not.toContain('evidence_read');
    expect(JSON.stringify(request?.tools)).not.toContain('evidenceIds');
  });

  test('is refused for a task that is not unattended', async () => {
    await expect(
      createAgent({
        toolBackend: IN_PROCESS_BACKEND,
        provider: createMockProvider([]),
        tools: BUILTIN_TOOLS,
        mode: 'auto',
        cwd: '/tmp',
        instructions: null,
        investigation: 'lines',
      }),
    ).rejects.toThrow('an investigation needs an unattended task');
  });
});

describe('an unattended task', () => {
  const readTool = (name: string, run: () => Promise<void> = async () => undefined): Tool => ({
    name,
    description: name,
    inputSchema: { type: 'object' },
    effect: 'read',
    execute: async () => {
      await run();
      return { content: `${name} ok`, isError: false };
    },
  });
  // An unattended task of the monitor preset, or the same agent attended.
  const start = (provider: MockProvider, options: Partial<AgentOptions> = {}, attended = false) =>
    createAgent({
      toolBackend: IN_PROCESS_BACKEND,
      provider,
      tools: [readTool('read_file')],
      mode: 'readonly',
      cwd: '/tmp',
      instructions: null,
      ...(attended ? {} : { unattended: 'monitor' as const }),
      ...options,
    });
  const lastMessage = (provider: MockProvider, call: number): string =>
    JSON.stringify(provider.calls[call]?.req.messages.at(-1));
  const finding = {
    title: 'Repeated SSH authentication failures',
    severity: 'high',
    category: 'authentication',
    summary: '40 failures for root within a minute.',
  };

  test('is offered report_finding after every other tool, in readonly too, and only then', async () => {
    const provider = createMockProvider([textTurn('done')]);
    await (await start(provider)).run('classify the input');
    expect(provider.calls[0]?.req.tools?.map((tool) => tool.name)).toEqual([
      'read_file',
      'report_finding',
    ]);
    const attended = createMockProvider([textTurn('done')]);
    await (await start(attended, {}, true)).run('go');
    expect(attended.calls[0]?.req.tools?.map((tool) => tool.name)).toEqual(['read_file']);
  });

  test('is asked for its report at the last step of its step limit, and ends at that limit', async () => {
    const provider = createMockProvider([textTurn('report')]);
    const result = await (await start(provider, { maxSteps: 1 })).run('go');
    expect(lastMessage(provider, 0)).toContain(UNATTENDED_FINAL_STEP_NOTE);
    // The last step finishes the task: it can only record findings.
    expect(provider.calls[0]?.req.tools?.map((tool) => tool.name)).toEqual(['report_finding']);
    // The answer is the report of a task cut short, which its caller must be able to tell.
    expect(result).toMatchObject({ reason: 'budget', limit: 'steps' });
    const attended = createMockProvider([textTurn('answer')]);
    const answered = await (await start(attended, { maxSteps: 1 }, true)).run('go');
    expect(lastMessage(attended, 0)).not.toContain(UNATTENDED_FINAL_STEP_NOTE);
    expect(answered.reason).toBe('done');
  });

  test('in an investigation, may record hypotheses and its conclusion at the last step, which still ends at the limit', async () => {
    const provider = createMockProvider([
      toolTurn([
        {
          id: 'c1',
          name: 'conclude',
          args: { assessment: 'inconclusive', confidence: 'low' },
        },
      ]),
    ]);
    const events: AgentEvent[] = [];
    const result = await (await start(provider, { maxSteps: 1, investigation: 'evidence' })).run(
      'go',
      { onEvent: (event) => events.push(event) },
    );
    expect(lastMessage(provider, 0)).toContain(INVESTIGATION_FINAL_STEP_NOTE);
    // Reading the evidence again is not offered: the budget is spent.
    expect(provider.calls[0]?.req.tools?.map((tool) => tool.name)).toEqual([
      'hypothesis',
      'conclude',
      'report_finding',
    ]);
    const concluded = events.find((event) => event.type === 'tool:end');
    expect(concluded?.type === 'tool:end' && concluded.content).toBe(
      'Conclusion recorded: inconclusive, confidence low.',
    );
    // The conclusion is the model's; the task still ended at its step limit.
    expect(result).toMatchObject({ reason: 'budget', limit: 'steps' });
  });

  test('is asked for its report at the step after four fifths of its time limit', async () => {
    const timeLimitMs = 600_000;
    let now = 1_000;
    const realNow = Date.now;
    Date.now = () => now;
    try {
      const provider = createMockProvider([
        toolTurn([{ id: 't1', name: 'slow', args: {} }]),
        toolTurn([{ id: 'f1', name: 'report_finding', args: finding }]),
        textTurn('never requested'),
      ]);
      const agent = await start(provider, {
        tools: [
          readTool('slow', async () => {
            now += timeLimitMs * 0.85;
          }),
        ],
        timeLimitMs,
      });
      const events: AgentEvent[] = [];
      const result = await agent.run('go', { onEvent: (event) => events.push(event) });
      expect(lastMessage(provider, 0)).not.toContain(UNATTENDED_FINAL_STEP_NOTE);
      expect(lastMessage(provider, 1)).toContain(UNATTENDED_FINAL_STEP_NOTE);
      // The last step may still record a finding, and no step follows it.
      expect(provider.calls).toHaveLength(2);
      expect(
        events.some((event) => event.type === 'tool:end' && event.name === 'report_finding'),
      ).toBe(true);
      expect(result).toMatchObject({ reason: 'budget', limit: 'time' });
    } finally {
      Date.now = realNow;
    }
  });

  test('counts the findings of each task apart', async () => {
    const calls = Array.from({ length: 20 }, (_, i) => ({
      id: `f${i}`,
      name: 'report_finding',
      args: finding,
    }));
    const provider = createMockProvider([
      toolTurn(calls),
      textTurn('first report'),
      toolTurn([{ id: 'g1', name: 'report_finding', args: finding }]),
      textTurn('second report'),
    ]);
    const agent = await start(provider);
    await agent.run('first batch');
    const events: AgentEvent[] = [];
    await agent.run('second batch', { onEvent: (event) => events.push(event) });
    expect(events.find((event) => event.type === 'tool:end')).toMatchObject({
      isError: false,
      content: 'Finding 1 recorded.',
    });
  });

  test('records a finding in this process, whatever backend runs its other tools', async () => {
    const provider = createMockProvider([
      toolTurn([{ id: 'f1', name: 'report_finding', args: finding }]),
      textTurn('done'),
    ]);
    const agent = await start(provider, {
      toolBackend: {
        execute: async () => {
          throw new Error('the backend ran the call');
        },
      },
    });
    const events: AgentEvent[] = [];
    await agent.run('go', { onEvent: (event) => events.push(event) });
    expect(events.find((event) => event.type === 'tool:end')).toMatchObject({
      name: 'report_finding',
      isError: false,
      meta: { finding: { ...finding, evidence: [], actionRequired: false } },
    });
  });
});

describe('ask mode', () => {
  // A tool that runs commands, and keeps the ones it ran.
  const runner = () => {
    const ran: string[] = [];
    const tool: Tool = {
      name: 'run',
      description: 'run',
      inputSchema: { type: 'object' },
      effect: 'exec',
      execute: async (input) => {
        ran.push(String(input.command));
        return { content: 'ok', isError: false };
      },
    };
    return { tool, ran };
  };
  const command = (id: string, text: string) => ({ id, name: 'run', args: { command: text } });
  const results = (provider: MockProvider, call: number): string =>
    JSON.stringify(provider.calls[call]?.req.messages.at(-1));

  test('an approval kept for the session covers the same call later in the same response', async () => {
    const { tool, ran } = runner();
    const provider = createMockProvider([
      toolTurn([
        command('t1', 'bun test'),
        command('t2', 'bun test'),
        command('t3', 'rm -rf build'),
      ]),
      textTurn('done'),
    ]);
    const agent = await createAgent({
      toolBackend: IN_PROCESS_BACKEND,
      provider,
      tools: [tool],
      mode: 'ask',
      cwd: '/tmp',
      instructions: null,
    });
    const asked: string[] = [];
    agent.approver = async (request) => {
      const text = String(request.call.input.command);
      asked.push(text);
      return text === 'bun test' ? { allow: true, remember: 'call' } : { allow: false };
    };
    expect((await agent.run('go')).reason).toBe('done');
    expect(asked).toEqual(['bun test', 'rm -rf build']);
    expect(ran).toEqual(['bun test', 'bun test']);
    expect(results(provider, 1)).toContain('error [approval.denied]: run was not executed');
  });

  test('without an interface that can ask, the model is told that the call did not run', async () => {
    const { tool, ran } = runner();
    const provider = createMockProvider([toolTurn([command('t1', 'bun test')]), textTurn('done')]);
    const agent = await createAgent({
      toolBackend: IN_PROCESS_BACKEND,
      provider,
      tools: [tool],
      mode: 'ask',
      cwd: '/tmp',
      instructions: null,
    });
    await agent.run('go');
    expect(ran).toEqual([]);
    expect(results(provider, 1)).toContain('error [approval.unavailable]: run was not executed');
  });

  test('offers the tools that auto mode offers', async () => {
    const provider = createMockProvider([textTurn('done'), textTurn('done')]);
    const options: AgentOptions = {
      toolBackend: IN_PROCESS_BACKEND,
      provider,
      tools: [runner().tool],
      mode: 'auto',
      cwd: '/tmp',
      instructions: null,
      backgroundJobs: 'interactive',
    };
    await (await createAgent(options)).run('go');
    await (await createAgent({ ...options, mode: 'ask' })).run('go');
    const names = (call: number) => (provider.calls[call]?.req.tools ?? []).map((t) => t.name);
    expect(names(1)).toEqual(names(0));
    expect(names(1)).toContain('bash_background');
  });

  test('without a sandbox, holds reads of credentials in ask mode only, by the mode of each call', async () => {
    const read: string[] = [];
    const reader: Tool = {
      name: 'read_file',
      description: 'read',
      inputSchema: { type: 'object' },
      effect: 'read',
      readPaths: (input) => [String(input.path)],
      execute: async (input) => {
        read.push(String(input.path));
        return { content: 'SECRET=1', isError: false };
      },
    };
    const withheld: boolean[] = [];
    const search: Tool = {
      name: 'grep',
      description: 'grep',
      inputSchema: { type: 'object' },
      effect: 'read',
      readPaths: () => ['/tmp/project'],
      execute: async (_input, ctx) => {
        withheld.push(ctx.withhold !== undefined);
        return { content: 'no matches', isError: false };
      },
    };
    const calls = (n: number) => [
      { id: `r${n}`, name: 'read_file', args: { path: '/tmp/project/.env' } },
      { id: `g${n}`, name: 'grep', args: {} },
    ];
    const provider = createMockProvider([
      toolTurn(calls(1)),
      textTurn('done'),
      toolTurn(calls(2)),
      textTurn('done'),
      toolTurn(calls(3)),
      textTurn('done'),
    ]);
    const agent = await createAgent({
      toolBackend: IN_PROCESS_BACKEND,
      provider,
      tools: [reader, search],
      mode: 'ask',
      cwd: '/tmp',
      instructions: null,
    });
    const asked: string[] = [];
    agent.approver = async (request) => {
      asked.push(request.call.id);
      return { allow: true };
    };
    await agent.run('first');
    // readonly restricts changes and commands, not reads: it holds none of them.
    agent.mode = 'readonly';
    await agent.run('second');
    agent.mode = 'ask';
    await agent.run('third');
    expect(asked).toEqual(['r1', 'r3']);
    expect(read).toHaveLength(3);
    expect(withheld).toEqual([true, false, true]);
  });

  test('clearing the conversation revokes the approvals', async () => {
    const { tool } = runner();
    const provider = createMockProvider([
      toolTurn([command('t1', 'bun test')]),
      textTurn('done'),
      toolTurn([command('t2', 'bun test')]),
      textTurn('done'),
    ]);
    const agent = await createAgent({
      toolBackend: IN_PROCESS_BACKEND,
      provider,
      tools: [tool],
      mode: 'ask',
      cwd: '/tmp',
      instructions: null,
    });
    let asked = 0;
    agent.approver = async () => {
      asked += 1;
      return { allow: true, remember: 'call' };
    };
    await agent.run('first');
    expect(agent.approvals.list()).toHaveLength(1);
    agent.clear();
    expect(agent.approvals.list()).toEqual([]);
    await agent.run('second');
    expect(asked).toBe(2);
  });

  test('a conversation restored in another session brings no approval with it', async () => {
    const { tool } = runner();
    const options = (provider: MockProvider): AgentOptions => ({
      toolBackend: IN_PROCESS_BACKEND,
      provider,
      tools: [tool],
      mode: 'ask',
      cwd: '/tmp',
      instructions: null,
    });
    const first = await createAgent(
      options(createMockProvider([toolTurn([command('t1', 'bun test')]), textTurn('done')])),
    );
    first.approver = async () => ({ allow: true, remember: 'call' });
    await first.run('go');
    expect(first.approvals.list()).toHaveLength(1);

    const second = await createAgent(
      options(createMockProvider([toolTurn([command('t2', 'bun test')]), textTurn('done')])),
    );
    second.conversation.restore(first.conversation.snapshot());
    expect(second.approvals.list()).toEqual([]);
    let asked = 0;
    second.approver = async () => {
      asked += 1;
      return { allow: true };
    };
    await second.run('again');
    expect(asked).toBe(1);
  });
});
