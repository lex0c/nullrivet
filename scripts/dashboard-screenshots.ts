// Screenshots of the observability stack's Grafana, for the site. A stack of its own is started,
// with Grafana and empty volumes, under the Compose project nullrivet-screenshots; the synthetic
// load runs on it, in the environment and the namespace demo, and a headless Chromium captures
// Grafana's pages over the load's period once each panel's query ended, refusing any that ended in
// error: the three dashboards of the metrics, the Investigation Explorer, the trace of a session
// whose model was asked again after a failure, the alert rules, and single panels for the site's use
// cases. The stack and its volumes are removed at the end, so that each run shows only its own data.
// Each image is 1920 by 1080, in Grafana's dark theme, in WebP; the times are in UTC. A page is a
// view of that size; a single panel is a view of half of it at twice the density, so that its text
// stays legible at the width of the site's text.
//
// The stack takes the ports and the network of observability/compose.yaml: a running observability
// stack is stopped first. Grafana's admin's password is made for the run and not kept.
//
//   bun scripts/dashboard-screenshots.ts [--rounds 4] [--out website/src/assets/observability]
//     [--executable dist/nullrivet] [--chromium chromium]

import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DASHBOARDS, EXPLORER, generated } from './grafana-dashboards.ts';

const option = (name: string, fallback: string): string => {
  const at = process.argv.indexOf(`--${name}`);
  return at === -1 ? fallback : (process.argv[at + 1] ?? fallback);
};
const ROUNDS = option('rounds', '4');
const OUT = resolve(option('out', 'website/src/assets/observability'));
const executable = resolve(option('executable', 'dist/nullrivet'));
const chromium = option('chromium', 'chromium');

const OBSERVABILITY = resolve(import.meta.dir, '../observability');
const PASSWORD = randomBytes(24).toString('base64url');
const COMPOSE = [
  'compose',
  '--project-name',
  'nullrivet-screenshots',
  '-f',
  join(OBSERVABILITY, 'compose.yaml'),
  '-f',
  join(OBSERVABILITY, 'compose.grafana.yaml'),
];
const GRAFANA = 'http://127.0.0.1:3000';
const PROMETHEUS = 'http://127.0.0.1:9090';
const TEMPO = 'http://127.0.0.1:3200';
const COLLECTOR = 'http://127.0.0.1:4318';
const PAGE_VIEW = { width: 1920, height: 1080, scale: 1 };
const PANEL_VIEW = { width: 960, height: 540, scale: 2 };
// The use cases' panels: a dashboard's file and a panel's title.
const SINGLE_PANELS = [
  ['ai-performance.json', 'Tokens by model'],
  ['ai-performance.json', 'Retries by model'],
  ['operations-overview.json', 'Events dropped by reason'],
  ['security-operations.json', 'Notifications not delivered or held back'],
  ['security-operations.json', 'Heartbeat beats by outcome'],
] as const;
const ENVIRONMENT = 'demo';
const HOST = 'demo-a';
// The stack holds no other data, so the names are the same at each run, and so are the images'
// filters and the trace's colours, which Grafana derives from the service's name.
const NAMESPACE = 'demo';

type Json = Record<string, unknown>;

const compose = (args: string[]): void => {
  const result = Bun.spawnSync(['docker', ...COMPOSE, ...args], {
    env: { ...process.env, GRAFANA_ADMIN_PASSWORD: PASSWORD },
    stdout: 'ignore',
    stderr: 'pipe',
  });
  if (result.exitCode !== 0) {
    throw new Error(`docker compose ${args.join(' ')}: ${result.stderr.toString().trim()}`);
  }
};

const until = async (check: () => Promise<boolean>, ms: number, what: string): Promise<void> => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check().catch(() => false)) return;
    await Bun.sleep(2_000);
  }
  throw new Error(`${what} within ${ms / 1000} seconds`);
};

const prometheus = async (query: string): Promise<{ metric: Json; value: [number, string] }[]> => {
  const answer = (await (
    await fetch(`${PROMETHEUS}/api/v1/query?query=${encodeURIComponent(query)}`)
  ).json()) as { data?: { result?: { metric: Json; value: [number, string] }[] } };
  return answer.data?.result ?? [];
};

// A session of the load that called tools and whose model was asked again after a failed attempt,
// the longest: its trace shows the requests, the tools and the backoff between attempts.
const traceToShow = async (from: number, to: number): Promise<string | undefined> => {
  const query = `{ resource.service.namespace = "${NAMESPACE}" && name = "nullrivet.session" && span.nullrivet.tools.count >= 2 } >> { kind = client && status = error }`;
  const search = new URLSearchParams({
    q: query,
    start: String(Math.floor(from / 1000)),
    end: String(Math.ceil(to / 1000)),
    limit: '50',
  });
  const answer = (await (await fetch(`${TEMPO}/api/search?${search}`)).json()) as {
    traces?: { traceID: string; durationMs?: number }[];
  };
  const [longest] = (answer.traces ?? []).sort(
    (one, other) => (other.durationMs ?? 0) - (one.durationMs ?? 0),
  );
  // Tempo's search leaves out a trace ID's leading zeros.
  return longest?.traceID.padStart(32, '0');
};

interface Session {
  send: (method: string, params?: object) => Promise<Json>;
  close: () => Promise<void>;
}

// A page of a headless Chromium, driven through the DevTools protocol.
const browserPage = async (): Promise<Session> => {
  const profile = mkdtempSync(join(tmpdir(), 'nullrivet-screenshots-'));
  const browser = Bun.spawn(
    [
      chromium,
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-sync',
      '--disable-default-apps',
      '--hide-scrollbars',
      'about:blank',
    ],
    { stdout: 'ignore', stderr: 'ignore' },
  );
  // The profile is removed once the browser has exited: it writes there while it shuts down.
  const close = async (): Promise<void> => {
    browser.kill();
    await browser.exited;
    rmSync(profile, { recursive: true, force: true });
  };
  try {
    const portFile = join(profile, 'DevToolsActivePort');
    for (let wait = 0; wait < 100 && !existsSync(portFile); wait++) await Bun.sleep(100);
    if (!existsSync(portFile)) throw new Error(`${chromium} did not open its DevTools port`);
    const [port, path] = readFileSync(portFile, 'utf8').split('\n');
    const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`);
    await new Promise<void>((opened, failed) => {
      socket.addEventListener('open', () => opened());
      socket.addEventListener('error', () => failed(new Error('the DevTools socket failed')));
    });
    const pending = new Map<number, (message: Json) => void>();
    socket.addEventListener('message', (message) => {
      const data = JSON.parse(String(message.data)) as Json;
      if (typeof data.id === 'number') pending.get(data.id)?.(data);
    });
    let next = 0;
    const command = (method: string, params: object, sessionId?: string): Promise<Json> => {
      next += 1;
      const id = next;
      return new Promise((answered, failed) => {
        const timer = setTimeout(() => failed(new Error(`${method} had no answer`)), 30_000);
        pending.set(id, (data) => {
          clearTimeout(timer);
          pending.delete(id);
          const error = data.error as { message: string } | undefined;
          if (error === undefined) answered((data.result as Json | undefined) ?? {});
          else failed(new Error(`${method}: ${error.message}`));
        });
        socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      });
    };
    const { targetId } = (await command('Target.createTarget', { url: 'about:blank' })) as {
      targetId: string;
    };
    const { sessionId } = (await command('Target.attachToTarget', {
      targetId,
      flatten: true,
    })) as { sessionId: string };
    return {
      send: (method, params = {}) => command(method, params, sessionId),
      close: () => {
        socket.close();
        return close();
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
};

interface PanelState {
  title: string;
  state: string;
  errors: string[];
  empty: boolean;
}

// The panels of a dashboard's scene and the state of each one's data; a panel out of view, which
// Grafana does not query, has none.
const PANELS = `(() => {
  const panels = [];
  const walk = (object) => {
    if (object === undefined || object === null) return;
    if (object.state?.pluginId !== undefined && typeof object.state.title === 'string') {
      const data = object.state.$data?.state?.data;
      panels.push({
        title: object.state.title,
        state: data?.state ?? 'NotStarted',
        errors: (data?.errors ?? []).map((error) => String(error.message ?? error)),
        empty: (data?.series ?? []).every((frame) => (frame.length ?? 0) === 0),
      });
    }
    object.forEachChild?.((child) => walk(child));
  };
  walk(window.__grafanaSceneContext);
  return { signIn: document.querySelector('input[type="password"]') !== null, panels };
})()`;

interface Shot {
  file: string;
  path: string;
  view: { width: number; height: number; scale: number };
  // Text the page must show before it is captured, for a page without panels.
  text?: string;
}

interface Panel {
  id: number;
  type: string;
  title: string;
  panels?: Panel[];
}

// A generated dashboard's panels, those of its rows included.
const panelsOf = (file: string): Panel[] => {
  const dashboard = JSON.parse(generated().get(file) ?? '{"panels":[]}') as { panels: Panel[] };
  return dashboard.panels.flatMap((panel) => [panel, ...(panel.panels ?? [])]);
};

const capture = async (page: Session, shot: Shot): Promise<Json> => {
  const { width, height, scale } = shot.view;
  await page.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: scale,
    mobile: false,
  });
  await page.send('Page.navigate', { url: `${GRAFANA}${shot.path}` });
  let panels: PanelState[] = [];
  let signIn = false;
  let settled = 0;
  await until(
    async () => {
      const { result } = (await page.send('Runtime.evaluate', {
        expression: PANELS,
        returnByValue: true,
      })) as { result: { value: { signIn: boolean; panels: PanelState[] } } };
      signIn = result.value.signIn;
      if (signIn) return true;
      panels = result.value.panels;
      const started = panels.filter((panel) => panel.state !== 'NotStarted');
      let ready = started.length > 0 && started.every((panel) => panel.state !== 'Loading');
      if (shot.text !== undefined) {
        const { result: shown } = (await page.send('Runtime.evaluate', {
          expression: `document.body.innerText.includes(${JSON.stringify(shot.text)})`,
          returnByValue: true,
        })) as { result: { value: boolean } };
        ready = shown.value;
      }
      settled = ready ? settled + 1 : 0;
      return settled >= 2;
    },
    120_000,
    `${shot.path} did not finish loading`,
  );
  if (signIn) throw new Error(`${shot.path}: Grafana asked to sign in`);
  const failed = panels.filter((panel) => panel.state === 'Error' || panel.errors.length > 0);
  if (failed.length > 0) {
    throw new Error(`${shot.path}: panels in error: ${JSON.stringify(failed)}`);
  }
  // The visualizations draw after their data.
  await Bun.sleep(2_000);
  const { data } = (await page.send('Page.captureScreenshot', {
    format: 'webp',
    quality: 90,
  })) as { data: string };
  const image = Buffer.from(data, 'base64');
  writeFileSync(join(OUT, shot.file), image);
  return {
    file: shot.file,
    bytes: image.length,
    panels: panels.filter((panel) => panel.state !== 'NotStarted').length,
    empty: panels.filter((panel) => panel.state === 'Done' && panel.empty).map((p) => p.title),
  };
};

if (!existsSync(executable)) throw new Error(`no executable at ${executable}: bun run build`);
let browser: Session | undefined;
try {
  try {
    compose(['up', '-d']);
  } catch (error) {
    throw new Error(
      `${(error as Error).message}\nA running observability stack holds the ports and the network: stop it first.`,
    );
  }
  await until(
    async () =>
      (await fetch(`${GRAFANA}/api/health`)).ok &&
      (await fetch(`${PROMETHEUS}/-/ready`)).ok &&
      (await fetch(`${TEMPO}/ready`)).ok &&
      (
        await fetch(`${COLLECTOR}/v1/traces`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{"resourceSpans":[]}',
        })
      ).ok,
    180_000,
    'the stack was not ready',
  );

  const load = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, 'dashboard-load.ts'),
      '--rounds',
      ROUNDS,
      '--namespace',
      NAMESPACE,
      '--environment',
      ENVIRONMENT,
      '--host',
      HOST,
      '--executable',
      executable,
      '--collector',
      COLLECTOR,
    ],
    { stdout: 'pipe', stderr: 'inherit' },
  );
  const output = await new Response(load.stdout).text();
  if ((await load.exited) !== 0) throw new Error('the synthetic load failed');
  const { from, to, counted } = JSON.parse(output.trim().split('\n').at(-1) ?? '{}') as {
    from: number;
    to: number;
    counted: { started: number };
  };

  // The load's last exports read back, a session's trace found, and an alert of the load firing.
  const range = `${Math.ceil((Date.now() - from) / 1000) + 60}s`;
  await until(
    async () => {
      const [total] = await prometheus(
        `sum(last_over_time(nullrivet_daemon_sessions_started_total{service_namespace="${NAMESPACE}"}[${range}]))`,
      );
      return Number(total?.value[1] ?? 0) >= counted.started;
    },
    120_000,
    `Prometheus did not count the load's ${counted.started} sessions`,
  );
  let trace: string | undefined;
  await until(
    async () => {
      trace = await traceToShow(from, Date.now());
      return trace !== undefined;
    },
    120_000,
    'Tempo found no session asked again after a failure',
  );
  await until(
    async () =>
      (await prometheus(`ALERTS{alertstate="firing", service_namespace="${NAMESPACE}"}`)).length >
      0,
    240_000,
    'no alert of the load fired',
  );

  // Each dashboard over the load's period, a minute either side, filtered to its namespace, in
  // kiosk mode: without Grafana's menu and top bar, with the filters and the period.
  const period = `from=${from - 60_000}&to=${to + 60_000}&timezone=utc&theme=dark&kiosk`;
  const filters = `var-environment=${ENVIRONMENT}&var-namespace=${NAMESPACE}`;
  const tracePanel = panelsOf(EXPLORER.file).find((panel) => panel.type === 'traces');
  if (tracePanel === undefined) throw new Error('the Investigation Explorer has no trace panel');
  const shots: Shot[] = [
    ...DASHBOARDS.map((spec) => ({
      file: spec.file.replace(/\.json$/, '.webp'),
      path: `/d/${spec.uid}?${period}&${filters}`,
      view: PAGE_VIEW,
    })),
    {
      file: EXPLORER.file.replace(/\.json$/, '.webp'),
      path: `/d/${EXPLORER.uid}?${period}&${filters}`,
      view: PAGE_VIEW,
    },
    {
      file: 'session-trace.webp',
      path: `/d/${EXPLORER.uid}?${period}&${filters}&var-trace=${trace}&viewPanel=panel-${tracePanel.id}`,
      view: PAGE_VIEW,
    },
    {
      file: 'alert-rules.webp',
      path: '/alerting/list?view=list&search=datasource:Prometheus&theme=dark',
      view: PAGE_VIEW,
      text: 'NullrivetDaemonDown',
    },
    // A single panel, without the filters, the period and the links to the other dashboards.
    ...SINGLE_PANELS.map(([file, title]) => {
      const spec = DASHBOARDS.find((dashboard) => dashboard.file === file);
      const panel = panelsOf(file).find((candidate) => candidate.title === title);
      if (spec === undefined || panel === undefined)
        throw new Error(`${file} has no panel ${title}`);
      return {
        file: `${title.toLowerCase().replaceAll(' ', '-')}.webp`,
        path: `/d/${spec.uid}?${period}&${filters}&viewPanel=panel-${panel.id}&_dash.hideVariables&_dash.hideTimePicker&_dash.hideLinks`,
        view: PANEL_VIEW,
      };
    }),
  ];

  const login = await fetch(`${GRAFANA}/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ user: 'admin', password: PASSWORD }),
    redirect: 'manual',
  });
  if (!login.ok) throw new Error(`Grafana refused the admin's sign-in: ${login.status}`);
  const cookies = login.headers.getSetCookie().map((header) => {
    const pair = header.split(';')[0] ?? '';
    const at = pair.indexOf('=');
    return { name: pair.slice(0, at), value: pair.slice(at + 1), url: `${GRAFANA}/` };
  });

  mkdirSync(OUT, { recursive: true });
  browser = await browserPage();
  await browser.send('Page.enable');
  await browser.send('Network.setCookies', { cookies });
  // The trace view shows times in the browser's zone; the alert list opens with the menu folded.
  await browser.send('Emulation.setTimezoneOverride', { timezoneId: 'UTC' });
  await browser.send('Page.addScriptToEvaluateOnNewDocument', {
    source: "localStorage.setItem('grafana.navigation.docked', 'false');",
  });
  const images: Json[] = [];
  for (const shot of shots) images.push(await capture(browser, shot));
  console.log(JSON.stringify({ namespace: NAMESPACE, from, to, trace, images }, null, 2));
} finally {
  try {
    await browser?.close();
  } catch (error) {
    process.stderr.write(`the browser's profile was not removed: ${(error as Error).message}\n`);
    process.exitCode = 1;
  }
  try {
    compose(['down', '--volumes']);
  } catch (error) {
    process.stderr.write(`the screenshots' stack was not removed: ${(error as Error).message}\n`);
    process.exitCode = 1;
  }
}
