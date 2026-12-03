import { afterAll, describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { isLoopback, plainProxyProblem } from '../src/http-proxy.ts';

const PROXY = 'http://proxy.example:3128';
const problem = (url: string, env: Record<string, string>) => plainProxyProblem(new URL(url), env);

describe('plainProxyProblem', () => {
  test('takes every variable the runtime sends plain HTTP through', () => {
    for (const name of ['HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']) {
      expect(problem('http://127.0.0.1:8080/mcp', { [name]: PROXY })).toBe(
        `goes through the proxy of ${name} in clear; add 127.0.0.1 to NO_PROXY`,
      );
    }
    expect(problem('http://127.0.0.1:8080/mcp', { HTTPS_PROXY: PROXY })).toBeNull();
    expect(problem('https://mcp.example.com/mcp', { HTTP_PROXY: PROXY })).toBeNull();
    expect(problem('http://127.0.0.1:8080/mcp', {})).toBeNull();
  });

  test('counts the forms of an exemption the runtime honours', () => {
    const exempt = (url: string, noProxy: string): boolean =>
      problem(url, { HTTP_PROXY: PROXY, NO_PROXY: noProxy }) === null;
    expect(exempt('http://127.0.0.1:8080/mcp', '*')).toBe(true);
    expect(exempt('http://127.0.0.1:8080/mcp', 'example.com, 127.0.0.1')).toBe(true);
    expect(exempt('http://127.0.0.1:8080/mcp', '127.0.0.0/8')).toBe(true);
    expect(exempt('http://127.0.0.1:8080/mcp', '127.0.0.1:8080')).toBe(true);
    expect(exempt('http://127.0.0.1/mcp', '127.0.0.1:80')).toBe(true);
    expect(exempt('http://localhost:8080/mcp', 'LOCALHOST')).toBe(true);
    expect(exempt('http://[::1]:8080/mcp', '::1')).toBe(true);
    expect(exempt('http://[::1]:8080/mcp', '[::1]:8080')).toBe(true);
    expect(exempt('http://[::1]:8080/mcp', '::1/128')).toBe(true);
    // Other ports and networks, other names of this host, and suffixes exempt nothing.
    expect(exempt('http://127.0.0.1:8080/mcp', '127.0.0.1:9090')).toBe(false);
    expect(exempt('http://127.0.0.1:8080/mcp', '127.0.0.2/32')).toBe(false);
    expect(exempt('http://127.0.0.1:8080/mcp', 'localhost')).toBe(false);
    expect(exempt('http://localhost:8080/mcp', '127.0.0.1')).toBe(false);
    expect(exempt('http://127.0.0.1:8080/mcp', '.0.0.1')).toBe(false);
    expect(exempt('http://127.0.0.1:8080/mcp', '127.0.0.1;localhost')).toBe(false);
  });

  test('needs the host in each of NO_PROXY and no_proxy that is set', () => {
    const local = 'http://127.0.0.1:8080/mcp';
    expect(problem(local, { HTTP_PROXY: PROXY, no_proxy: '127.0.0.1' })).toBeNull();
    expect(problem(local, { HTTP_PROXY: PROXY, NO_PROXY: '127.0.0.1', no_proxy: '' })).toBeNull();
    expect(
      problem(local, { HTTP_PROXY: PROXY, NO_PROXY: '127.0.0.1', no_proxy: 'example.com' }),
    ).toBe('goes through the proxy of HTTP_PROXY in clear; add 127.0.0.1 to no_proxy');
    expect(problem(local, { HTTP_PROXY: PROXY, NO_PROXY: 'example.com', no_proxy: ' ' })).toBe(
      'goes through the proxy of HTTP_PROXY in clear; add 127.0.0.1 to NO_PROXY and no_proxy',
    );
  });

  test('isLoopback names this host only', () => {
    expect(['localhost', '127.0.0.1', '127.1.2.3', '[::1]'].every(isLoopback)).toBe(true);
    expect(['example.com', '10.0.0.1', '[::2]', '0.0.0.0'].some(isLoopback)).toBe(false);
  });
});

// The check is only as good as its agreement with the runtime: for each environment it takes for
// a direct request, a request made under that environment must not reach the proxy.
describe('the runtime', () => {
  const target = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('target') });
  const proxy = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('proxy') });
  afterAll(() => {
    target.stop(true);
    proxy.stop(true);
  });
  const PROBE = join(import.meta.dir, 'helpers', 'fetch-probe.ts');

  const reached = async (url: string, env: Record<string, string>): Promise<string> => {
    const child = Bun.spawn([process.execPath, PROBE, url], {
      env: { PATH: process.env.PATH ?? '', ...env },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [out] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    return out.trim();
  };

  test('goes direct whenever the check finds no problem, and through the proxy otherwise', async () => {
    const url = `http://127.0.0.1:${target.port}/mcp`;
    const via = `http://127.0.0.1:${proxy.port}`;
    const cases: Record<string, string>[] = [
      { HTTP_PROXY: via },
      { ALL_PROXY: via },
      { all_proxy: via },
      { HTTP_PROXY: via, NO_PROXY: '127.0.0.1' },
      { HTTP_PROXY: via, NO_PROXY: '*' },
      { HTTP_PROXY: via, NO_PROXY: '127.0.0.0/8' },
      { HTTP_PROXY: via, NO_PROXY: `127.0.0.1:${target.port}` },
      { HTTP_PROXY: via, NO_PROXY: 'localhost, 127.0.0.1' },
      { HTTP_PROXY: via, no_proxy: '127.0.0.1' },
      { HTTP_PROXY: via, NO_PROXY: '127.0.0.1', no_proxy: 'example.com' },
      { HTTP_PROXY: via, NO_PROXY: 'example.com', no_proxy: '127.0.0.1' },
      { ALL_PROXY: via, NO_PROXY: '127.0.0.1' },
    ];
    for (const env of cases) {
      const direct = plainProxyProblem(new URL(url), env) === null;
      const answer = await reached(url, env);
      // A direct verdict must hold; a refusal may be stricter than the runtime.
      if (direct)
        expect(`${JSON.stringify(env)}: ${answer}`).toBe(`${JSON.stringify(env)}: target`);
    }
    // And the stand-in proxy is reached at all, so that the cases above can tell.
    expect(await reached(url, { HTTP_PROXY: via })).toBe('proxy');
  });
});
