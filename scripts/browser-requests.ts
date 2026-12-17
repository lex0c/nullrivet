// The requests a web interface's pages make in a headless Chromium, read through the DevTools
// protocol: every request asked for, answered or not, and every WebSocket opened, by the pages and
// by what they start: frames of other processes, workers, shared workers and service workers. Each
// of these is held at its start until its requests are watched. A request to an address outside
// the host is recorded even when the network refuses it. The browser's own connections, as a
// connection it opens ahead for a hint, are not requests: the pages' hints are read instead.

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface PageVisit {
  // The pages opened before the session's cookie is set, then the ones opened with it.
  before: string[];
  after: string[];
  // A cookie of a logged-in session, set for `base` between the two.
  cookie?: { name: string; value: string };
  // The size of the view, for pages that load only what is in view.
  viewport?: { width: number; height: number };
  // An expression evaluated in each page once it settled, whose value the page's load keeps.
  probe?: string;
}

// What a page opened showed, once given time to settle, so that a check can tell a page that loaded
// from one that failed or was sent elsewhere, as to a sign-in.
export interface PageLoad {
  path: string;
  // Why the navigation failed, if it did.
  error?: string;
  // The status of the page's document, 0 if none came.
  status: number;
  // Where the page is once settled, after any redirect, by the server or by the page.
  url: string;
  // The text of its first top heading.
  heading?: string;
  // Whether it asks for a password.
  signIn: boolean;
  // The value of the visit's probe.
  probe?: unknown;
}

export interface PageRequests {
  pages: PageLoad[];
  // Every URL asked for, in order.
  urls: string[];
  // The answers by URL and status: to requests over HTTP, and to WebSockets' handshakes.
  answers: { url: string; status: number }[];
  // The URLs of the pages' links that make the browser connect ahead of a request: preconnect,
  // dns-prefetch, prefetch, preload, modulepreload, prerender.
  hints: string[];
  // The kinds of the targets watched, as page, iframe, worker or service_worker.
  targets: string[];
  // The targets whose requests could not be watched, with why.
  unwatched: string[];
}

interface Message {
  id?: number;
  sessionId?: string;
  method?: string;
  error?: { message: string };
  result?: Record<string, unknown>;
  params?: Record<string, unknown>;
}

const COMMAND_MS = 10_000;
// The browser's own interface, its chrome:// pages, is left out: it is not a page's.
const AUTO_ATTACH = {
  autoAttach: true,
  waitForDebuggerOnStart: true,
  flatten: true,
  filter: [
    { type: 'browser', exclude: true },
    { type: 'tab', exclude: true },
    { type: 'browser_ui', exclude: true },
    {},
  ],
};
// The targets that start others: frames of other processes and workers.
const STARTING = new Set(['page', 'iframe', 'worker']);
const STATE = `JSON.stringify({
  url: location.href,
  heading: document.querySelector('h1')?.textContent?.trim(),
  signIn: document.querySelector('input[type=password]') !== null,
  hints: [...document.querySelectorAll('link[rel]')]
    .filter((link) => /\\b(preconnect|dns-prefetch|prefetch|preload|modulepreload|prerender)\\b/i.test(link.rel))
    .map((link) => link.href),
})`;

export const pageRequests = async (
  chromium: string,
  base: string,
  visit: PageVisit,
  settleMs = 4_000,
): Promise<PageRequests> => {
  const profile = mkdtempSync(join(tmpdir(), 'nullrivet-browser-'));
  const browser = Bun.spawn(
    [
      chromium,
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      // The browser's own traffic, as its updates and safe browsing, is not a page's: it is kept off
      // so that only the pages' requests remain.
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-sync',
      '--disable-default-apps',
      // The control page's names fail in the browser: its requests leave nothing on the network.
      '--host-resolver-rules=MAP *.invalid ~NOTFOUND',
      'about:blank',
    ],
    { stdout: 'ignore', stderr: 'ignore' },
  );
  let socket: WebSocket | undefined;
  try {
    const portFile = join(profile, 'DevToolsActivePort');
    for (let wait = 0; wait < 100 && !existsSync(portFile); wait++) await Bun.sleep(100);
    if (!existsSync(portFile)) throw new Error(`${chromium} did not open its DevTools port`);
    const [port, path] = readFileSync(portFile, 'utf8').split('\n');
    const open = new WebSocket(`ws://127.0.0.1:${port}${path}`);
    socket = open;
    await new Promise<void>((resolveOpen, rejectOpen) => {
      open.addEventListener('open', () => resolveOpen());
      open.addEventListener('error', () => rejectOpen(new Error('the DevTools socket failed')));
    });

    const result: PageRequests = {
      pages: [],
      urls: [],
      answers: [],
      hints: [],
      targets: [],
      unwatched: [],
    };
    // The status of each navigation's document, by the navigation's loader.
    const documents = new Map<string, number>();
    const pending = new Map<number, (answer: Message) => void>();
    const sessions = new Map<string, string>();
    const watching = new Map<string, Promise<void>>();
    const detached = new Set<string>();
    const sockets = new Map<string, string>();
    let next = 0;
    const send = (
      method: string,
      params: object = {},
      sessionId?: string,
    ): Promise<Record<string, unknown>> => {
      next += 1;
      const id = next;
      return new Promise((resolveSent, rejectSent) => {
        const timer = setTimeout(
          () => rejectSent(new Error(`${method} had no answer within ${COMMAND_MS} ms`)),
          COMMAND_MS,
        );
        pending.set(id, (answer) => {
          clearTimeout(timer);
          pending.delete(id);
          if (answer.error === undefined) resolveSent(answer.result ?? {});
          else rejectSent(new Error(`${method}: ${answer.error.message}`));
        });
        open.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      });
    };

    // A target is held at its start until its requests are watched and its own targets are held
    // the same way; one that ends while held made no request.
    const watch = async (sessionId: string, type: string): Promise<void> => {
      try {
        await send('Network.enable', {}, sessionId);
        if (STARTING.has(type)) await send('Target.setAutoAttach', AUTO_ATTACH, sessionId);
        await send('Runtime.runIfWaitingForDebugger', {}, sessionId);
        result.targets.push(type);
      } catch (error) {
        if (!detached.has(sessionId)) result.unwatched.push(`${type}: ${(error as Error).message}`);
      }
    };

    open.addEventListener('message', (message) => {
      const data = JSON.parse(String(message.data)) as Message;
      if (data.id !== undefined) {
        pending.get(data.id)?.(data);
        return;
      }
      const params = data.params ?? {};
      const key = `${data.sessionId}:${params.requestId}`;
      switch (data.method) {
        case 'Target.attachedToTarget': {
          const info = params.targetInfo as { targetId: string; type: string };
          const sessionId = params.sessionId as string;
          // A service worker is attached both by the browser and by the page it serves; held by two
          // sessions, it answers neither. The second lets it go.
          if (sessions.has(info.targetId)) {
            void send('Target.detachFromTarget', { sessionId }, data.sessionId).catch((error) =>
              result.unwatched.push(`${info.type}: ${(error as Error).message}`),
            );
            break;
          }
          sessions.set(info.targetId, sessionId);
          watching.set(sessionId, watch(sessionId, info.type));
          break;
        }
        case 'Target.detachedFromTarget': {
          const sessionId = params.sessionId as string;
          detached.add(sessionId);
          // A target attached again later, as a frame that moves to another process can be, is a
          // new attachment to watch, not a second one of a target held.
          for (const [targetId, held] of sessions) {
            if (held === sessionId) sessions.delete(targetId);
          }
          break;
        }
        case 'Network.requestWillBeSent':
          result.urls.push((params.request as { url: string }).url);
          break;
        case 'Network.webSocketCreated':
          sockets.set(key, params.url as string);
          result.urls.push(params.url as string);
          break;
        case 'Network.responseReceived': {
          const response = params.response as { url: string; status: number };
          result.answers.push({ url: response.url, status: response.status });
          if (params.type === 'Document') documents.set(params.loaderId as string, response.status);
          break;
        }
        case 'Network.webSocketHandshakeResponseReceived':
          result.answers.push({
            url: sockets.get(key) ?? '',
            status: (params.response as { status: number }).status,
          });
          break;
      }
    });

    await send('Target.setAutoAttach', AUTO_ATTACH);
    const { targetId } = (await send('Target.createTarget', { url: 'about:blank' })) as {
      targetId: string;
    };
    for (let wait = 0; wait < 100 && !sessions.has(targetId); wait++) await Bun.sleep(50);
    const page = sessions.get(targetId);
    if (page === undefined) throw new Error('the page was not attached');
    await watching.get(page);
    if (visit.viewport !== undefined) {
      await send(
        'Emulation.setDeviceMetricsOverride',
        { ...visit.viewport, deviceScaleFactor: 1, mobile: false },
        page,
      );
    }

    const opened = async (paths: string[]): Promise<void> => {
      for (const path of paths) {
        const navigation = (await send('Page.navigate', { url: `${base}${path}` }, page)) as {
          loaderId?: string;
          errorText?: string;
        };
        await Bun.sleep(settleMs);
        const evaluated = (await send('Runtime.evaluate', { expression: STATE }, page)) as {
          result?: { value?: string };
        };
        const state = JSON.parse(evaluated.result?.value ?? '{}') as {
          url?: string;
          heading?: string;
          signIn?: boolean;
          hints?: string[];
        };
        result.hints.push(...(state.hints ?? []));
        const probed =
          visit.probe === undefined
            ? undefined
            : ((await send(
                'Runtime.evaluate',
                { expression: visit.probe, returnByValue: true },
                page,
              )) as { result?: { value?: unknown } });
        result.pages.push({
          path,
          ...(navigation.errorText ? { error: navigation.errorText } : {}),
          status: documents.get(navigation.loaderId ?? '') ?? 0,
          url: state.url ?? '',
          ...(state.heading === undefined ? {} : { heading: state.heading }),
          signIn: state.signIn ?? false,
          ...(probed === undefined ? {} : { probe: probed.result?.value }),
        });
      }
    };
    await opened(visit.before);
    if (visit.cookie !== undefined) {
      await send('Network.setCookie', { ...visit.cookie, url: base }, page);
    }
    await opened(visit.after);
    await Promise.all(watching.values());
    return result;
  } finally {
    socket?.close();
    browser.kill();
    await browser.exited;
    rmSync(profile, { recursive: true, force: true });
  }
};

// A page that asks for an address of its own from each kind of target, and hints at one, so that a
// check proves the recorder sees them: the names it lacks are returned.
export const unseenByRecorder = async (chromium: string): Promise<string[]> => {
  const script = (name: string): string => `fetch('http://${name}.invalid/').catch(() => {});`;
  const javascript = { headers: { 'content-type': 'text/javascript' } };
  const html = { headers: { 'content-type': 'text/html' } };
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request): Response {
      const { pathname } = new URL(request.url);
      if (pathname === '/worker.js') return new Response(script('worker'), javascript);
      if (pathname === '/shared.js') return new Response(script('shared'), javascript);
      if (pathname === '/service.js') return new Response(script('service'), javascript);
      if (pathname === '/frame') return new Response(`<script>${script('frame')}</script>`, html);
      return new Response(
        `<link rel="preconnect" href="http://hint.invalid/">
<iframe src="http://localhost:${new URL(request.url).port}/frame"></iframe>
<script>
${script('page')}
new Worker('/worker.js');
new SharedWorker('/shared.js');
navigator.serviceWorker.register('/service.js');
</script>`,
        html,
      );
    },
  });
  try {
    const seen = await pageRequests(chromium, `http://127.0.0.1:${server.port}`, {
      before: [],
      after: ['/'],
    });
    const asked = [...seen.urls, ...seen.hints];
    return ['page', 'frame', 'worker', 'shared', 'service', 'hint']
      .filter((name) => !asked.includes(`http://${name}.invalid/`))
      .concat(seen.unwatched)
      .concat(seen.pages[0]?.status === 200 ? [] : ['the page itself, which did not load']);
  } finally {
    await server.stop(true);
  }
};
