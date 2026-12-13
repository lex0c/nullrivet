import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { proxyEndpoint } from '../../src/sandbox/network/endpoint.ts';
import { proxyProcess } from '../../src/sandbox/network/proxy-process.ts';
import {
  encodeLine,
  PROXY_PROTOCOL_VERSION,
  parseHostLine,
} from '../../src/sandbox/network/proxy-wire.ts';
import { PROXY_ARGUMENT } from '../../src/sandbox/protocol.ts';

const MAIN = join(import.meta.dir, '..', '..', 'src', 'main.ts');
const POLICY = { token: 'b'.repeat(64), names: [], direct: { allow: [], deny: [] } };
const DIFFERENT = 'the host and the proxy come from different releases of nullrivet';

// The proxy's process as the host starts it, without its sandbox: it refuses a policy before
// listening, so it needs no socket.
const proxyAnswers = async (line: string) => {
  const child = Bun.spawn(
    [process.execPath, '--no-env-file', '--config=/dev/null', MAIN, PROXY_ARGUMENT],
    {
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
    },
  );
  child.stdin.write(`${line}\n`);
  await child.stdin.end();
  const code = await child.exited;
  return { code, lines: (await new Response(child.stdout).text()).trim().split('\n') };
};

describe('the lines between the host and the proxy', () => {
  test('carry the version of the protocol both ways, or say there is none', () => {
    expect(
      parseHostLine(
        encodeLine({ type: 'policy', protocol: PROXY_PROTOCOL_VERSION, policy: POLICY }).trimEnd(),
      ),
    ).toEqual({ type: 'policy', protocol: PROXY_PROTOCOL_VERSION, policy: POLICY });
    expect(parseHostLine(JSON.stringify({ type: 'policy', policy: POLICY }))).toEqual({
      type: 'policy',
      protocol: null,
      policy: POLICY,
    });
  });

  test('the proxy refuses the policy of a host of another release, before it listens', async () => {
    for (const [protocol, said] of [
      [undefined, 'the host sends no protocol version'],
      [PROXY_PROTOCOL_VERSION + 1, `the host sends protocol ${PROXY_PROTOCOL_VERSION + 1}`],
    ] as const) {
      const run = await proxyAnswers(JSON.stringify({ type: 'policy', protocol, policy: POLICY }));
      expect(run.code).toBe(1);
      expect(run.lines).toHaveLength(1);
      const answer = JSON.parse(run.lines[0] as string);
      expect(answer.type).toBe('error');
      expect(answer.message).toStartWith(DIFFERENT);
      expect(answer.message).toContain(`${said}, not ${PROXY_PROTOCOL_VERSION}`);
    }
  });

  // A program in place of the proxy's sandbox that answers the policy as a proxy of another
  // release would, and waits to be stopped. The socket the host hands the proxy is made by a call
  // to the Linux C library.
  test.if(process.platform === 'linux')(
    'the host refuses a proxy of another release that says it listens',
    async () => {
      for (const [protocol, said] of [
        [null, 'the proxy sends no protocol version'],
        [PROXY_PROTOCOL_VERSION + 1, `the proxy sends protocol ${PROXY_PROTOCOL_VERSION + 1}`],
      ] as const) {
        const endpoint = proxyEndpoint();
        const answer = JSON.stringify({ type: 'listening', protocol, port: endpoint.port });
        const start = proxyProcess({
          bwrap: '/nonexistent/bwrap',
          arch: 'x64',
          clean: '/nonexistent/env',
          scope: {
            prefix: [
              '/bin/sh',
              '-c',
              `read -r policy; echo '${answer}'; exec cat >/dev/null`,
              'proxy',
            ],
            env: { PATH: '/usr/bin:/bin' },
            unit: `nullrivet-proxy-protocol-test-${process.pid}.scope`,
            limits: { tasks: 1, memoryBytes: 1, cpuWeight: 1, cpuQuotaPercent: 1 },
          },
        });
        const failure = await start({ policy: POLICY, report: () => undefined, endpoint }).then(
          () => 'started',
          (error: Error) => error.message,
        );
        expect(failure).toStartWith(DIFFERENT);
        expect(failure).toContain(`${said}, not ${PROXY_PROTOCOL_VERSION}`);
      }
    },
  );
});
