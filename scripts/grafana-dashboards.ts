// Writes the Grafana dashboards of the observability stack from the descriptions below. Every query
// is built here, so that each carries the same filters and follows the same rules for counts and
// for the absence of data. The files written are committed; a test fails when one differs from
// what this script writes.
//
//   bun scripts/grafana-dashboards.ts

import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { INSTRUMENTS } from '../src/daemon/telemetry.ts';
import type { InstrumentSpec } from '../src/telemetry/otlp.ts';

export const DASHBOARDS_DIR = resolve(import.meta.dir, '../observability/grafana/dashboards');

// Prometheus's names for an instrument and its attributes, as its OTLP receiver writes them: dots
// become underscores, a counter takes `_total` and a duration in seconds `_seconds`, and a unit in
// braces adds nothing.
const labelOf = (key: string): string => key.replaceAll('.', '_');

const metricOf = (spec: InstrumentSpec): string => {
  if (spec.unit !== 's' && !/^\{[a-z_]+\}$/.test(spec.unit)) {
    throw new Error(`${spec.name}: no Prometheus suffix is known for the unit ${spec.unit}`);
  }
  const base = `${labelOf(spec.name)}${spec.unit === 's' ? '_seconds' : ''}`;
  return spec.kind === 'counter' || spec.kind === 'observableCounter' ? `${base}_total` : base;
};

// The series names of an instrument: a histogram's three, any other's one.
export const seriesOf = (spec: InstrumentSpec): string[] =>
  spec.kind === 'histogram'
    ? ['_bucket', '_sum', '_count'].map((suffix) => `${metricOf(spec)}${suffix}`)
    : [metricOf(spec)];

const instrument = (name: string): InstrumentSpec => {
  const spec = INSTRUMENTS.find((candidate) => candidate.name === name);
  if (spec === undefined) throw new Error(`no instrument is named ${name}`);
  return spec;
};

const DATASOURCE = { type: 'prometheus', uid: '${datasource}' };

// The resource's labels, which every series of a daemon carries when its configuration declares
// them, and the instance, a new one at each start of a daemon.
export const RESOURCE_FILTERS = [
  { name: 'environment', label: 'Environment', key: 'deployment_environment_name' },
  { name: 'namespace', label: 'Namespace', key: 'service_namespace' },
  { name: 'host', label: 'Host', key: 'host_name' },
  { name: 'instance', label: 'Instance', key: 'instance' },
] as const;

// The attributes a dashboard may filter by, applied to the metrics that carry them.
export const ATTRIBUTE_FILTERS = {
  rule: { label: 'Rule', key: 'nullrivet.rule' },
  model: { label: 'Model', key: 'nullrivet.model' },
} as const;
type AttributeFilter = keyof typeof ATTRIBUTE_FILTERS;

interface Matcher {
  op: '=~' | '!~';
  values: readonly string[];
}
const oneOf = (...values: string[]): Matcher => ({ op: '=~', values });
const noneOf = (...values: string[]): Matcher => ({ op: '!~', values });
type Matchers = Readonly<Record<string, Matcher>>;

// The outcomes of a session that failed, as the daemon counts them: a task that ended with an
// error, or a failure of the daemon's other than a cancellation.
export const FAILURES = [
  'error',
  'unsafe',
  'spawn',
  'protocol',
  'deadline',
  'no end',
  'inconsistent',
];
// The series every daemon exports at each collection: where it is, a daemon exported.
const PRESENCE = 'nullrivet.daemon.sessions.running';

// A series' value before a window: its last sample before the window, looked for over the day
// before it, or over the window when that is longer. Within Prometheus's lookback, five minutes, a
// series not exported for longer, as while the stack was stopped, or exported less often, would
// read as new, and count again whole. A series not exported for more than a day still does.
const before = (series: string, window: string): string =>
  `(last_over_time(${series}[${window}] offset ${window}) or last_over_time(${series}[1d] offset ${window}))`;

// The increase of a counter's series over a window, exactly: its last value in the window less its
// value before the window, or less nothing for a series that began within it. increase() and rate()
// start from a series' first sample, so they leave out what a series counted before its first
// export, which is every count of a series that begins with it, as a rule's first critical finding;
// and they extrapolate to the window's edges, which turns counts into fractions. A daemon's counters
// begin again only with a new instance, a new series, so a series never resets. The last value is
// the window's own, not the value at its end, which Prometheus reads within its lookback: a daemon
// that stopped more than five minutes before the end of a graph's interval still counts in it.
export const gain = (series: string, window: string): string => {
  const last = `last_over_time(${series}[${window}])`;
  const prior = before(series, window);
  return `((${last} - ${prior}) or (${last} unless ${prior}))`;
};

interface Target {
  expr: string;
  legend?: string;
  // A count that no series holds is shown as 0 while a daemon exported, and as no data otherwise:
  // a counter has no series before its first count. Grouped series take this label, as "none".
  zero?: { label?: string };
}

const queries = (filters: readonly AttributeFilter[]) => {
  const sel = (name: string, matchers: Matchers = {}, suffix = ''): string => {
    const spec = instrument(name);
    const parts: string[] = RESOURCE_FILTERS.map((filter) => `${filter.key}=~"$${filter.name}"`);
    for (const filter of filters) {
      const { key } = ATTRIBUTE_FILTERS[filter];
      if (spec.attributes.includes(key)) parts.push(`${labelOf(key)}=~"$${filter}"`);
    }
    for (const [key, matcher] of Object.entries(matchers)) {
      if (!spec.attributes.includes(key)) throw new Error(`${name} has no attribute ${key}`);
      parts.push(`${labelOf(key)}${matcher.op}"${matcher.values.join('|')}"`);
    }
    return `${metricOf(spec)}${suffix}{${parts.join(', ')}}`;
  };
  const by = (name: string, keys: readonly string[]): string => {
    const spec = instrument(name);
    for (const key of keys) {
      if (!spec.attributes.includes(key)) throw new Error(`${name} has no attribute ${key}`);
    }
    return keys.map(labelOf).join(', ');
  };
  const suffixOf = (name: string): string =>
    instrument(name).kind === 'histogram' ? '_count' : '';
  // A counter's count over the period, or a histogram's number of observations.
  const total = (name: string, matchers: Matchers = {}): string =>
    `sum(${gain(sel(name, matchers, suffixOf(name)), '$__range')})`;
  return {
    sel,
    // The share `part` is of `whole` over the period; no data when `whole` counted nothing.
    share: (part: string, whole: string): Target => ({
      expr: `(${part} or on() (0 * ${whole})) / (${whole} > 0)`,
    }),
    count: (name: string, matchers: Matchers = {}): Target => ({
      expr: total(name, matchers),
      zero: {},
    }),
    total,
    // The seconds a histogram observed over the period, all observations together.
    seconds: (name: string, matchers: Matchers = {}): Target => ({
      expr: `sum(${gain(sel(name, matchers, '_sum'), '$__range')})`,
      zero: {},
    }),
    // Counts over the period, by `keys`, largest first.
    ranking: (name: string, keys: readonly string[], matchers: Matchers = {}): Target => ({
      expr: `sort_desc(sum by (${by(name, keys)}) (${gain(sel(name, matchers, suffixOf(name)), '$__range')}))`,
      legend: keys.map((key) => `{{${labelOf(key)}}}`).join(' '),
      zero: { label: labelOf(keys[0] ?? '') },
    }),
    // Counts in each interval of the graph, by `keys`.
    perStep: (name: string, keys: readonly string[], matchers: Matchers = {}): Target => ({
      expr: `sum by (${by(name, keys)}) (${gain(sel(name, matchers, suffixOf(name)), '$__interval')})`,
      legend: keys.map((key) => `{{${labelOf(key)}}}`).join(' '),
      zero: { label: labelOf(keys[0] ?? '') },
    }),
    // A count in each interval of the graph, ungrouped.
    step: (name: string, legend: string, matchers: Matchers = {}): Target => ({
      expr: `sum(${gain(sel(name, matchers, suffixOf(name)), '$__interval')})`,
      legend,
      zero: {},
    }),
    // A histogram's quantiles over the observations of the last few intervals, by `keys`.
    quantiles: (
      name: string,
      levels: readonly number[],
      keys: readonly string[] = [],
      matchers: Matchers = {},
    ): Target[] => {
      const grouping = ['le', ...(keys.length > 0 ? [by(name, keys)] : [])].join(', ');
      const buckets = gain(sel(name, matchers, '_bucket'), '$__rate_interval');
      const prefix = keys.map((key) => `{{${labelOf(key)}}} `).join('');
      return levels.map((level) => ({
        expr: `histogram_quantile(${level}, sum by (${grouping}) (${buckets}))`,
        legend: `${prefix}P${Math.round(level * 100)}`,
      }));
    },
    // A histogram's observations in each interval of the graph, by bucket.
    heat: (name: string, matchers: Matchers = {}): Target => ({
      expr: `sum by (le) (${gain(sel(name, matchers, '_bucket'), '$__interval')})`,
      legend: '{{le}}',
    }),
    gauge: (name: string, legend?: string): Target => ({
      expr: `sum(${sel(name)})`,
      ...(legend === undefined ? {} : { legend }),
    }),
    // A daemon of the filters exported within the period, or within a graph's interval, as a count
    // reads it.
    presence: {
      range: `max(max_over_time(${sel(PRESENCE)}[$__range]))`,
      step: `max(max_over_time(${sel(PRESENCE)}[$__interval]))`,
    },
  };
};
type Queries = ReturnType<typeof queries>;

type Kind = 'stat' | 'series' | 'bars' | 'heatmap' | 'ranking';

interface PanelSpec {
  kind: Kind;
  title: string;
  description: string;
  unit: string;
  width: number;
  targets: Target[];
  // The color of a stat above 0, for a count that calls for attention.
  alarm?: 'red' | 'orange';
  // Colors of series, by name.
  colors?: Readonly<Record<string, string>>;
}

interface Section {
  title: string;
  panels: PanelSpec[];
}

interface DashboardSpec {
  uid: string;
  file: string;
  title: string;
  description: string;
  filters: readonly AttributeFilter[];
  sections: (q: Queries) => Section[];
}

const SEVERITY_COLORS = {
  critical: 'red',
  high: 'orange',
  medium: 'yellow',
  low: 'blue',
  info: 'text',
};

// A gauge of a daemon that stopped stays in Prometheus's answers for five minutes after its last
// export: the OTLP receiver has no mark that a series ended.
const GAUGE_NOTE =
  'A daemon that stopped is counted for five minutes after its last export, which Prometheus keeps as current.';

const operations: DashboardSpec = {
  uid: 'nullrivet-operations',
  file: 'operations-overview.json',
  title: 'Operations Overview',
  description: "The daemons' sessions, events, queue, budget, notifications and telemetry.",
  filters: ['rule'],
  sections: (q) => [
    {
      title: 'Sessions',
      panels: [
        {
          kind: 'stat',
          title: 'Sessions started',
          description: 'Sessions the daemons started in the period.',
          unit: 'short',
          width: 3,
          targets: [q.count('nullrivet.daemon.sessions.started')],
        },
        {
          kind: 'stat',
          title: 'Sessions concluded',
          description: 'Sessions that ended in the period, those cancelled by a drain left out.',
          unit: 'short',
          width: 3,
          targets: [
            q.count('nullrivet.daemon.session.duration', {
              'nullrivet.outcome': noneOf('cancelled'),
            }),
          ],
        },
        {
          kind: 'stat',
          title: 'Success rate',
          description:
            'Of the sessions concluded in the period, those that did not fail. A session failed when its task ended with an error, or the daemon failed it: unsafe, spawn, protocol, deadline, no end, inconsistent. One that reached its budget or was aborted did not. No data when no session concluded.',
          unit: 'percentunit',
          width: 3,
          targets: [
            q.share(
              q.total('nullrivet.daemon.session.duration', {
                'nullrivet.outcome': noneOf('cancelled', ...FAILURES),
              }),
              q.total('nullrivet.daemon.session.duration', {
                'nullrivet.outcome': noneOf('cancelled'),
              }),
            ),
          ],
        },
        {
          kind: 'stat',
          title: 'Sessions failed',
          description:
            'Sessions concluded in the period that failed: their task ended with an error, or the daemon failed them.',
          unit: 'short',
          width: 3,
          alarm: 'red',
          targets: [
            q.count('nullrivet.daemon.session.duration', {
              'nullrivet.outcome': oneOf(...FAILURES),
            }),
          ],
        },
        {
          kind: 'stat',
          title: 'Sessions cancelled',
          description: 'Sessions a drain cancelled in the period, as when a daemon stopped.',
          unit: 'short',
          width: 3,
          targets: [
            q.count('nullrivet.daemon.session.duration', {
              'nullrivet.outcome': oneOf('cancelled'),
            }),
          ],
        },
        {
          kind: 'stat',
          title: 'Sessions running',
          description: `Sessions running at the end of the period. ${GAUGE_NOTE}`,
          unit: 'short',
          width: 3,
          targets: [q.gauge('nullrivet.daemon.sessions.running')],
        },
        {
          kind: 'stat',
          title: 'Sessions overdue',
          description: `Sessions running past every limit they hold, at the end of the period. ${GAUGE_NOTE}`,
          unit: 'short',
          width: 3,
          alarm: 'red',
          targets: [q.gauge('nullrivet.daemon.sessions.overdue')],
        },
        {
          kind: 'stat',
          title: 'Checks stalled',
          description: `Rules whose checks before a session did not end in time and still run, at the end of the period. ${GAUGE_NOTE}`,
          unit: 'short',
          width: 3,
          alarm: 'red',
          targets: [q.gauge('nullrivet.daemon.checks.stalled')],
        },
        {
          kind: 'bars',
          title: 'Sessions concluded by outcome',
          description:
            "Sessions that ended in each interval, by outcome: the task's end (done, aborted, error, budget), the daemon's failure (unsafe, spawn, protocol, deadline, cancelled, no end, inconsistent), or unknown.",
          unit: 'short',
          width: 8,
          targets: [q.perStep('nullrivet.daemon.session.duration', ['nullrivet.outcome'])],
        },
        {
          kind: 'series',
          title: 'Session duration',
          description:
            'From the start of a session to its record, its checks and verifier included: quantiles of the sessions that ended in the last few intervals.',
          unit: 's',
          width: 8,
          targets: q.quantiles('nullrivet.daemon.session.duration', [0.5, 0.95, 0.99]),
        },
        {
          kind: 'series',
          title: 'Sessions running, overdue and checks stalled',
          description: `Sessions running, those past every limit they hold, and rules whose checks did not end in time. ${GAUGE_NOTE}`,
          unit: 'short',
          width: 8,
          targets: [
            q.gauge('nullrivet.daemon.sessions.running', 'running'),
            q.gauge('nullrivet.daemon.sessions.overdue', 'overdue'),
            q.gauge('nullrivet.daemon.checks.stalled', 'checks stalled'),
          ],
        },
      ],
    },
    {
      title: 'Events',
      panels: [
        {
          kind: 'stat',
          title: 'Lines received',
          description: 'Lines read on the inputs in the period, events or not.',
          unit: 'short',
          width: 4,
          targets: [q.count('nullrivet.daemon.events.received')],
        },
        {
          kind: 'stat',
          title: 'Events deduplicated',
          description:
            "Events taken in the period as repeats of one taken within its rule's dedupSeconds.",
          unit: 'short',
          width: 4,
          targets: [q.count('nullrivet.daemon.events.deduplicated')],
        },
        {
          kind: 'stat',
          title: 'Events dropped',
          description:
            'Events dropped in the period, for any reason: invalid, unrouted, queue, window, stopped, memory, unrecorded.',
          unit: 'short',
          width: 4,
          alarm: 'orange',
          targets: [q.count('nullrivet.daemon.events.dropped')],
        },
        {
          kind: 'bars',
          title: 'Lines received and events deduplicated',
          description:
            'Lines read on the inputs in each interval, and the events taken as repeats.',
          unit: 'short',
          width: 6,
          targets: [
            q.step('nullrivet.daemon.events.received', 'received'),
            q.step('nullrivet.daemon.events.deduplicated', 'deduplicated'),
          ],
        },
        {
          kind: 'bars',
          title: 'Events dropped by reason',
          description:
            'Events dropped in each interval: invalid, unrouted (a source no rule takes), queue, window, stopped, memory, unrecorded.',
          unit: 'short',
          width: 6,
          targets: [q.perStep('nullrivet.daemon.events.dropped', ['nullrivet.reason'])],
        },
      ],
    },
    {
      title: 'Queue and budget',
      panels: [
        {
          kind: 'series',
          title: 'Queue depth',
          description: `Batches waiting for a session. ${GAUGE_NOTE}`,
          unit: 'short',
          width: 6,
          targets: [q.gauge('nullrivet.daemon.queue.depth', 'batches')],
        },
        {
          kind: 'series',
          title: 'Queue wait by rule',
          description:
            'From the close of a batch to the start of its session, a wait for the budget included: the 95th percentile of the sessions that started in the last few intervals.',
          unit: 's',
          width: 6,
          targets: q.quantiles('nullrivet.daemon.queue.wait', [0.95], ['nullrivet.rule']),
        },
        {
          kind: 'series',
          title: 'Hourly budget used',
          description: `What the hourly budget counts in the last hour, as a share of its limit, by resource: the highest share among the daemons. ${GAUGE_NOTE}`,
          unit: 'percentunit',
          width: 6,
          targets: [
            {
              expr: `max by (nullrivet_budget_resource) (${q.sel('nullrivet.daemon.budget.used')} / (${q.sel('nullrivet.daemon.budget.limit')} > 0))`,
              legend: '{{nullrivet_budget_resource}}',
            },
          ],
        },
        {
          kind: 'stat',
          title: 'Budget held',
          description:
            'Whether the hourly budget of a daemon held back a batch that could start, at any time in the period.',
          unit: 'bool_yes_no',
          width: 3,
          alarm: 'orange',
          targets: [
            {
              expr: `max(max_over_time(${q.sel('nullrivet.daemon.budget.held')}[$__range]))`,
            },
          ],
        },
        {
          kind: 'stat',
          title: 'Periodic runs skipped',
          description:
            'Runs of a periodic rule passed over in the period: its last session had not ended, or the queue was full.',
          unit: 'short',
          width: 3,
          alarm: 'orange',
          targets: [q.count('nullrivet.daemon.periodic.skipped')],
        },
      ],
    },
    {
      title: 'Notifications',
      panels: [
        {
          kind: 'bars',
          title: 'Notifications by channel and outcome',
          description:
            'Notifications given to each channel in each interval, by what became of them: sent, failed, dropped from a full queue, limited by the rate of the channel, or suppressed as a repeat.',
          unit: 'short',
          width: 12,
          targets: [
            q.perStep('nullrivet.daemon.notifications', ['nullrivet.channel', 'nullrivet.outcome']),
          ],
        },
        {
          kind: 'stat',
          title: 'Notifications sent',
          description: 'Notifications a channel took in the period.',
          unit: 'short',
          width: 4,
          targets: [
            q.count('nullrivet.daemon.notifications', { 'nullrivet.outcome': oneOf('sent') }),
          ],
        },
        {
          kind: 'stat',
          title: 'Notifications not delivered',
          description:
            'Notifications given up after their attempts, or dropped from a full queue, in the period.',
          unit: 'short',
          width: 4,
          alarm: 'red',
          targets: [
            q.count('nullrivet.daemon.notifications', {
              'nullrivet.outcome': oneOf('failed', 'dropped'),
            }),
          ],
        },
        {
          kind: 'stat',
          title: 'Notifications held back',
          description:
            'Notifications limited by the rate of their channel, told in a summary at the end of the minute, or suppressed as a repeat of one the channel delivered, in the period.',
          unit: 'short',
          width: 4,
          targets: [
            q.count('nullrivet.daemon.notifications', {
              'nullrivet.outcome': oneOf('limited', 'suppressed'),
            }),
          ],
        },
      ],
    },
    {
      title: 'Telemetry',
      panels: [
        {
          kind: 'bars',
          title: 'Exports by signal and outcome',
          description:
            'Exports of the metrics and the traces in each interval: exported, failed, or invalid, answered with what is not an OTLP response.',
          unit: 'short',
          width: 9,
          targets: [
            q.perStep('nullrivet.telemetry.exports', ['nullrivet.signal', 'nullrivet.outcome']),
          ],
        },
        {
          kind: 'stat',
          title: 'Exports failed',
          description:
            'Exports that failed, or were answered with what is not OTLP, in the period.',
          unit: 'short',
          width: 3,
          alarm: 'red',
          targets: [
            q.count('nullrivet.telemetry.exports', {
              'nullrivet.outcome': oneOf('failed', 'invalid'),
            }),
          ],
        },
        {
          kind: 'stat',
          title: 'Spans not exported',
          description:
            'Spans ended in the period that did not reach the receiver: rejected by it, lost in a failed export, dropped from a full queue or at the stop, or limited by their trace.',
          unit: 'short',
          width: 3,
          alarm: 'orange',
          targets: [
            q.count('nullrivet.telemetry.spans', {
              'nullrivet.outcome': oneOf('rejected', 'lost', 'dropped', 'dropped_root', 'limited'),
            }),
          ],
        },
        {
          kind: 'stat',
          title: 'Data points refused',
          description:
            'Data points of the metrics the receiver refused, in answers that took the others, in the period.',
          unit: 'short',
          width: 3,
          alarm: 'orange',
          targets: [q.count('nullrivet.telemetry.rejected')],
        },
        {
          kind: 'stat',
          title: 'Task events unused',
          description:
            "Events of the sessions' tasks the telemetry could not use in the period: an id, a name or a field it could not read, an end with no start, a repeat, or one past the limit of open spans.",
          unit: 'short',
          width: 3,
          alarm: 'orange',
          targets: [q.count('nullrivet.telemetry.events.dropped')],
        },
        {
          kind: 'stat',
          title: 'Telemetry faults',
          description:
            'Errors inside the telemetry in the period: a collection, an attribute not declared, a serialization, or the OpenTelemetry SDK.',
          unit: 'short',
          width: 3,
          alarm: 'red',
          targets: [q.count('nullrivet.telemetry.faults')],
        },
      ],
    },
  ],
};

const ai: DashboardSpec = {
  uid: 'nullrivet-ai',
  file: 'ai-performance.json',
  title: 'AI Performance',
  description: "The sessions' tokens, requests to the model, tool calls, compactions and startup.",
  filters: ['rule', 'model'],
  sections: (q) => [
    {
      title: 'Tokens',
      panels: [
        {
          kind: 'stat',
          title: 'Tokens',
          description:
            "Tokens of the sessions' usage events in the period, of every type, estimated ones included.",
          unit: 'short',
          width: 4,
          targets: [q.count('nullrivet.daemon.tokens')],
        },
        {
          kind: 'stat',
          title: 'Estimated share',
          description:
            'Of the tokens in the period, those counted at estimates, for requests the provider reported no usage of. No data when no token was counted.',
          unit: 'percentunit',
          width: 4,
          targets: [
            q.share(
              q.total('nullrivet.daemon.tokens.estimated'),
              q.total('nullrivet.daemon.tokens'),
            ),
          ],
        },
        {
          kind: 'stat',
          title: 'Attempts',
          description:
            'Attempts of requests to the model in the period, retries and the summary requests of compactions included.',
          unit: 'short',
          width: 4,
          targets: [q.count('nullrivet.daemon.model.duration')],
        },
        {
          kind: 'stat',
          title: 'Attempts in error',
          description: 'Attempts of requests to the model that failed in the period.',
          unit: 'short',
          width: 4,
          alarm: 'orange',
          targets: [
            q.count('nullrivet.daemon.model.duration', { 'nullrivet.outcome': oneOf('error') }),
          ],
        },
        {
          kind: 'stat',
          title: 'Retries',
          description: 'Attempts that sent a request again after one that failed, in the period.',
          unit: 'short',
          width: 4,
          targets: [q.count('nullrivet.daemon.model.retries')],
        },
        {
          kind: 'stat',
          title: 'Backoff time',
          description: 'The waits before retries in the period, all together.',
          unit: 's',
          width: 4,
          targets: [q.seconds('nullrivet.daemon.model.backoff.duration')],
        },
        {
          kind: 'bars',
          title: 'Tokens by model',
          description: 'Tokens counted in each interval, of every type, by model.',
          unit: 'short',
          width: 12,
          targets: [q.perStep('nullrivet.daemon.tokens', ['nullrivet.model'])],
        },
        {
          kind: 'bars',
          title: 'Tokens by type',
          description:
            'Tokens counted in each interval, by type: input, output, read from the cache and written to it.',
          unit: 'short',
          width: 12,
          targets: [q.perStep('nullrivet.daemon.tokens', ['nullrivet.token.type'])],
        },
      ],
    },
    {
      title: 'Requests to the model',
      panels: [
        {
          kind: 'series',
          title: 'Attempt duration by model',
          description:
            'Attempts that succeeded, from their start to their end: quantiles of those of the last few intervals. Failed attempts are left out, as a refusal ends sooner than an answer.',
          unit: 's',
          width: 12,
          targets: q.quantiles(
            'nullrivet.daemon.model.duration',
            [0.5, 0.95],
            ['nullrivet.model'],
            {
              'nullrivet.outcome': oneOf('ok'),
            },
          ),
        },
        {
          kind: 'heatmap',
          title: 'Time to first token',
          description:
            "From an attempt's start to the first text, reasoning or tool call of its response: the attempts of each interval, by duration.",
          unit: 'short',
          width: 12,
          targets: [q.heat('nullrivet.daemon.model.time_to_first_token')],
        },
        {
          kind: 'bars',
          title: 'Attempts in error by class',
          description:
            'Attempts that failed in each interval, by class: rate_limit (HTTP 429), server (5xx), client (another 4xx), network, stall, context_overflow, stale_reasoning, stream, other.',
          unit: 'short',
          width: 12,
          targets: [
            q.perStep('nullrivet.daemon.model.duration', ['error.type'], {
              'nullrivet.outcome': oneOf('error'),
            }),
          ],
        },
        {
          kind: 'bars',
          title: 'Retries by model',
          description:
            'Attempts that sent a request again after one that failed, in each interval.',
          unit: 'short',
          width: 12,
          targets: [q.perStep('nullrivet.daemon.model.retries', ['nullrivet.model'])],
        },
      ],
    },
    {
      title: 'Tools',
      panels: [
        {
          kind: 'ranking',
          title: 'Tool calls by tool',
          description: "The sessions' tool calls in the period, by tool.",
          unit: 'short',
          width: 8,
          targets: [q.ranking('nullrivet.daemon.tool.calls', ['nullrivet.tool'])],
        },
        {
          kind: 'ranking',
          title: 'Tool calls in error',
          description:
            "The sessions' tool calls that failed in the period, by tool and by the family of the error's code.",
          unit: 'short',
          width: 8,
          targets: [
            q.ranking('nullrivet.daemon.tool.calls', ['nullrivet.tool', 'error.type'], {
              'nullrivet.outcome': oneOf('error'),
            }),
          ],
        },
        {
          kind: 'series',
          title: 'Tool call duration by tool',
          description:
            "From a tool call's start to its end: the 95th percentile of the calls of the last few intervals.",
          unit: 's',
          width: 8,
          targets: q.quantiles('nullrivet.daemon.tool.duration', [0.95], ['nullrivet.tool']),
        },
      ],
    },
    {
      title: 'Context and startup',
      panels: [
        {
          kind: 'stat',
          title: 'Compactions',
          description: "Compactions of the sessions' contexts in the period.",
          unit: 'short',
          width: 4,
          targets: [q.count('nullrivet.daemon.context.compactions')],
        },
        {
          kind: 'bars',
          title: 'Compactions by reason and strategy',
          description:
            'Compactions in each interval, by reason (auto, manual, overflow) and strategy (llm, fallback); one under way when its task ended has no strategy.',
          unit: 'short',
          width: 10,
          targets: [
            q.perStep('nullrivet.daemon.context.compactions', [
              'nullrivet.compaction.reason',
              'nullrivet.compaction.strategy',
            ]),
          ],
        },
        {
          kind: 'series',
          title: 'Task startup',
          description:
            "From a task's start to its agent's, the start of its sandbox or VM: quantiles of the tasks of the last few intervals.",
          unit: 's',
          width: 10,
          targets: q.quantiles('nullrivet.daemon.task.startup', [0.5, 0.95]),
        },
      ],
    },
  ],
};

const security: DashboardSpec = {
  uid: 'nullrivet-security',
  file: 'security-operations.json',
  title: 'Security Operations',
  description:
    "The sessions' findings and failures, the delivery of their alerts, the verification of their evidence, and the health of the pipeline.",
  filters: ['rule'],
  sections: (q) => [
    {
      title: 'Findings',
      panels: [
        {
          kind: 'stat',
          title: 'Critical findings',
          description: 'Findings of critical severity the sessions recorded in the period.',
          unit: 'short',
          width: 4,
          alarm: 'red',
          targets: [
            q.count('nullrivet.daemon.findings', { 'nullrivet.severity': oneOf('critical') }),
          ],
        },
        {
          kind: 'stat',
          title: 'High findings',
          description: 'Findings of high severity the sessions recorded in the period.',
          unit: 'short',
          width: 4,
          alarm: 'orange',
          targets: [q.count('nullrivet.daemon.findings', { 'nullrivet.severity': oneOf('high') })],
        },
        {
          kind: 'stat',
          title: 'Findings',
          description: 'Findings of every severity the sessions recorded in the period.',
          unit: 'short',
          width: 4,
          targets: [q.count('nullrivet.daemon.findings')],
        },
        {
          kind: 'stat',
          title: 'Sessions failed',
          description:
            'Sessions concluded in the period that failed: their task ended with an error, or the daemon failed them. A failed session may have left a grave alert without its finding.',
          unit: 'short',
          width: 4,
          alarm: 'red',
          targets: [
            q.count('nullrivet.daemon.session.duration', {
              'nullrivet.outcome': oneOf(...FAILURES),
            }),
          ],
        },
        {
          kind: 'stat',
          title: 'Events unrouted',
          description:
            'Events of a source no rule takes, dropped in the period: a shim or a rule may be misnamed.',
          unit: 'short',
          width: 4,
          alarm: 'orange',
          targets: [
            q.count('nullrivet.daemon.events.dropped', { 'nullrivet.reason': oneOf('unrouted') }),
          ],
        },
        {
          kind: 'stat',
          title: 'Notifications not delivered',
          description:
            'Notifications given up after their attempts, or dropped from a full queue, in the period.',
          unit: 'short',
          width: 4,
          alarm: 'red',
          targets: [
            q.count('nullrivet.daemon.notifications', {
              'nullrivet.outcome': oneOf('failed', 'dropped'),
            }),
          ],
        },
        {
          kind: 'bars',
          title: 'Findings by severity',
          description: 'Findings the sessions recorded in each interval, by severity.',
          unit: 'short',
          width: 12,
          colors: SEVERITY_COLORS,
          targets: [q.perStep('nullrivet.daemon.findings', ['nullrivet.severity'])],
        },
        {
          kind: 'ranking',
          title: 'Findings by rule',
          description: 'Findings the sessions recorded in the period, by rule.',
          unit: 'short',
          width: 6,
          targets: [q.ranking('nullrivet.daemon.findings', ['nullrivet.rule'])],
        },
        {
          kind: 'ranking',
          title: 'Sessions failed by kind',
          description:
            "Sessions concluded in the period that failed, by how: the task's error, or the daemon's failure.",
          unit: 'short',
          width: 6,
          targets: [
            q.ranking('nullrivet.daemon.session.duration', ['nullrivet.outcome'], {
              'nullrivet.outcome': oneOf(...FAILURES),
            }),
          ],
        },
      ],
    },
    {
      title: 'Alert delivery',
      panels: [
        {
          kind: 'series',
          title: 'First event to notification by channel',
          description:
            "From the first event of a batch, as the daemon read it, to a channel's taking a notification of its session, retries included: quantiles of the notifications of the last few intervals.",
          unit: 's',
          width: 12,
          targets: q.quantiles(
            'nullrivet.daemon.alert.delivery.duration',
            [0.5, 0.95, 0.99],
            ['nullrivet.channel'],
          ),
        },
        {
          kind: 'heatmap',
          title: 'First event to notification',
          description:
            "From the first event of a batch to a channel's taking a notification of its session: the notifications of each interval, all channels together, by duration.",
          unit: 'short',
          width: 12,
          targets: [q.heat('nullrivet.daemon.alert.delivery.duration')],
        },
        {
          kind: 'bars',
          title: 'Notifications not delivered or held back',
          description:
            'Notifications in each interval that failed, were dropped from a full queue, were limited by the rate of their channel or suppressed as a repeat, by channel and outcome.',
          unit: 'short',
          width: 12,
          targets: [
            q.perStep(
              'nullrivet.daemon.notifications',
              ['nullrivet.channel', 'nullrivet.outcome'],
              {
                'nullrivet.outcome': oneOf('failed', 'dropped', 'limited', 'suppressed'),
              },
            ),
          ],
        },
        {
          kind: 'stat',
          title: 'Notifications limited',
          description:
            'Notifications held back by the rate of their channel in the period, told in a summary at the end of the minute.',
          unit: 'short',
          width: 6,
          alarm: 'orange',
          targets: [
            q.count('nullrivet.daemon.notifications', { 'nullrivet.outcome': oneOf('limited') }),
          ],
        },
        {
          kind: 'stat',
          title: 'Notifications suppressed',
          description:
            'Notifications not given to a channel in the period as repeats of one it delivered within 10 minutes.',
          unit: 'short',
          width: 6,
          targets: [
            q.count('nullrivet.daemon.notifications', { 'nullrivet.outcome': oneOf('suppressed') }),
          ],
        },
      ],
    },
    {
      title: 'Evidence',
      panels: [
        {
          kind: 'stat',
          title: 'Evidence corrupted',
          description:
            "Evidence logs the daemon's verifier found corrupted in the period: their chain broken, or not ending with the hash the task declared.",
          unit: 'short',
          width: 4,
          alarm: 'red',
          targets: [
            q.count('nullrivet.daemon.evidence.verifications', {
              'nullrivet.verdict': oneOf('corrupted'),
            }),
          ],
        },
        {
          kind: 'stat',
          title: 'Evidence incomplete',
          description: "Evidence logs the daemon's verifier found incomplete in the period.",
          unit: 'short',
          width: 4,
          alarm: 'orange',
          targets: [
            q.count('nullrivet.daemon.evidence.verifications', {
              'nullrivet.verdict': oneOf('incomplete'),
            }),
          ],
        },
        {
          kind: 'stat',
          title: 'Evidence unverified',
          description: "Evidence logs the daemon's verifier could not be run on in the period.",
          unit: 'short',
          width: 4,
          alarm: 'orange',
          targets: [
            q.count('nullrivet.daemon.evidence.verifications', {
              'nullrivet.verdict': oneOf('unverified'),
            }),
          ],
        },
        {
          kind: 'bars',
          title: 'Evidence verdicts',
          description:
            "What the daemon's verifier found of the evidence logs in each interval: complete, incomplete, corrupted, or unverified.",
          unit: 'short',
          width: 12,
          targets: [q.perStep('nullrivet.daemon.evidence.verifications', ['nullrivet.verdict'])],
        },
      ],
    },
    {
      title: 'Pipeline health',
      panels: [
        {
          kind: 'bars',
          title: 'Heartbeat beats by outcome',
          description:
            'Beats due in each interval: sent to the check, failed, or withheld while the daemon cannot vouch for its pipeline.',
          unit: 'short',
          width: 12,
          targets: [q.perStep('nullrivet.daemon.heartbeat.beats', ['nullrivet.outcome'])],
        },
        {
          kind: 'bars',
          title: 'Canaries by outcome',
          description:
            'Canaries in each interval, all checks together: received, sent to their check, failed, limited to one post a minute, refused as late, early or replayed, or unknown.',
          unit: 'short',
          width: 12,
          targets: [q.perStep('nullrivet.daemon.canaries', ['nullrivet.outcome'])],
        },
      ],
    },
  ],
};

export const DASHBOARDS: readonly DashboardSpec[] = [operations, ai, security];

type Json = Record<string, unknown>;

const HEIGHTS: Record<Kind, number> = { stat: 4, series: 8, bars: 8, heatmap: 8, ranking: 8 };

// The series of a metric of the daemon's a query names, and the instruments they are of.
const SERIES = new Map(
  INSTRUMENTS.flatMap((spec) => seriesOf(spec).map((series) => [series, spec] as const)),
);
const instrumentsIn = (expr: string): InstrumentSpec[] =>
  [...expr.matchAll(/\bnullrivet_[a-z0-9_]+(?=\{)/g)].map(([series]) => {
    const spec = SERIES.get(series);
    if (spec === undefined) throw new Error(`no instrument has the series ${series}`);
    return spec;
  });

const thresholds = (spec: PanelSpec): Json => ({
  mode: 'absolute',
  steps:
    spec.alarm === undefined
      ? [{ color: 'text', value: null }]
      : [
          { color: 'text', value: null },
          { color: spec.alarm, value: 1 },
        ],
});

const fieldConfig = (spec: PanelSpec): Json => {
  const counts = spec.unit === 'short';
  const defaults: Json = { unit: spec.unit, ...(counts ? { decimals: 0 } : {}) };
  if (spec.kind === 'stat') {
    Object.assign(defaults, { color: { mode: 'thresholds' }, thresholds: thresholds(spec) });
  } else if (spec.kind === 'ranking') {
    Object.assign(defaults, { min: 0, color: { mode: 'fixed', fixedColor: 'blue' } });
  } else if (spec.kind === 'series' || spec.kind === 'bars') {
    const bars = spec.kind === 'bars';
    Object.assign(defaults, {
      min: 0,
      color: { mode: 'palette-classic' },
      custom: {
        drawStyle: bars ? 'bars' : 'line',
        lineWidth: 1,
        fillOpacity: bars ? 80 : 10,
        showPoints: 'never',
        spanNulls: false,
        stacking: { mode: bars ? 'normal' : 'none', group: 'A' },
      },
    });
  }
  return {
    defaults,
    overrides: Object.entries(spec.colors ?? {}).map(([name, color]) => ({
      matcher: { id: 'byName', options: name },
      properties: [{ id: 'color', value: { mode: 'fixed', fixedColor: color } }],
    })),
  };
};

const options = (spec: PanelSpec): Json => {
  switch (spec.kind) {
    case 'stat':
      return {
        reduceOptions: { calcs: ['lastNotNull'], fields: '', values: false },
        colorMode: 'value',
        graphMode: 'none',
        justifyMode: 'auto',
        orientation: 'auto',
        textMode: 'value',
        wideLayout: true,
        showPercentChange: false,
      };
    case 'ranking':
      return {
        reduceOptions: { calcs: ['lastNotNull'], fields: '', values: false },
        displayMode: 'basic',
        orientation: 'horizontal',
        valueMode: 'color',
        namePlacement: 'auto',
        showUnfilled: true,
        sizing: 'auto',
      };
    case 'heatmap':
      return {
        calculate: false,
        cellGap: 1,
        color: { mode: 'scheme', scheme: 'Oranges', steps: 64, exponent: 0.5, fill: 'dark-orange' },
        filterValues: { le: 1e-9 },
        legend: { show: true },
        rowsFrame: { layout: 'le' },
        tooltip: { mode: 'single', yHistogram: true, showColorScale: false },
        yAxis: { axisPlacement: 'left', unit: 's' },
      };
    default:
      return {
        legend: { displayMode: 'list', placement: 'bottom', showLegend: true },
        tooltip: { mode: 'multi', sort: 'desc' },
      };
  }
};

const PANEL_TYPES: Record<Kind, string> = {
  stat: 'stat',
  series: 'timeseries',
  bars: 'timeseries',
  heatmap: 'heatmap',
  ranking: 'bargauge',
};

// Links to each dashboard of the tag, which keep the period and the filters: the variables of the
// same name take the same values.
const LINKS: Json[] = [
  {
    title: 'nullrivet',
    type: 'dashboards',
    tags: ['nullrivet'],
    asDropdown: false,
    includeVars: true,
    keepTime: true,
    targetBlank: false,
    icon: 'external link',
    tooltip: '',
    url: '',
  },
];

// The periods the time picker offers, none longer than seven days. A count needs each series' value
// from before its period, which Prometheus keeps for 15 days: a period that begins before the oldest
// data kept counts a series whole, as one that began within it. A longer period can still be typed.
const TIMEPICKER: Json = {
  quick_ranges: [
    { display: 'Last 15 minutes', from: 'now-15m', to: 'now' },
    { display: 'Last 30 minutes', from: 'now-30m', to: 'now' },
    { display: 'Last 1 hour', from: 'now-1h', to: 'now' },
    { display: 'Last 3 hours', from: 'now-3h', to: 'now' },
    { display: 'Last 6 hours', from: 'now-6h', to: 'now' },
    { display: 'Last 12 hours', from: 'now-12h', to: 'now' },
    { display: 'Last 24 hours', from: 'now-24h', to: 'now' },
    { display: 'Last 2 days', from: 'now-2d', to: 'now' },
    { display: 'Last 7 days', from: 'now-7d', to: 'now' },
    { display: 'Today so far', from: 'now/d', to: 'now' },
    { display: 'Yesterday', from: 'now-1d/d', to: 'now-1d/d' },
  ],
};

const dashboard = (spec: DashboardSpec): Json => {
  const q = queries(spec.filters);
  const panels: Json[] = [];
  let id = 0;
  let y = 0;
  for (const section of spec.sections(q)) {
    id += 1;
    panels.push({
      id,
      type: 'row',
      title: section.title,
      collapsed: false,
      gridPos: { h: 1, w: 24, x: 0, y },
      panels: [],
    });
    y += 1;
    let x = 0;
    let lineHeight = 0;
    for (const panel of section.panels) {
      const height = HEIGHTS[panel.kind];
      if (x + panel.width > 24) {
        x = 0;
        y += lineHeight;
        lineHeight = 0;
      }
      const instant = panel.kind === 'stat' || panel.kind === 'ranking';
      const presence = instant ? q.presence.range : q.presence.step;
      const used = panel.targets.flatMap((target) => instrumentsIn(target.expr));
      const notes = spec.filters
        .filter((filter) =>
          used.some((each) => !each.attributes.includes(ATTRIBUTE_FILTERS[filter].key)),
        )
        .map((filter) => `The ${filter} filter does not apply: these metrics have no ${filter}.`);
      id += 1;
      panels.push({
        id,
        type: PANEL_TYPES[panel.kind],
        title: panel.title,
        description: [panel.description, ...notes].join(' '),
        datasource: DATASOURCE,
        gridPos: { h: height, w: panel.width, x, y },
        fieldConfig: fieldConfig(panel),
        options: options(panel),
        targets: panel.targets.map((target, index) => {
          const zero =
            target.zero === undefined
              ? ''
              : target.zero.label === undefined
                ? ` or on() (0 * ${presence})`
                : ` or on() label_replace(0 * ${presence}, "${target.zero.label}", "none", "", "")`;
          return {
            refId: String.fromCharCode(65 + index),
            datasource: DATASOURCE,
            expr: zero === '' ? target.expr : `(${target.expr})${zero}`,
            legendFormat: target.legend ?? '__auto',
            instant,
            range: !instant,
            ...(panel.kind === 'heatmap' ? { format: 'heatmap' } : {}),
          };
        }),
      });
      x += panel.width;
      lineHeight = Math.max(lineHeight, height);
    }
    y += lineHeight;
  }
  return {
    uid: spec.uid,
    title: spec.title,
    description: spec.description,
    tags: ['nullrivet'],
    editable: false,
    graphTooltip: 1,
    refresh: '1m',
    schemaVersion: 42,
    time: { from: 'now-6h', to: 'now' },
    timepicker: TIMEPICKER,
    timezone: 'browser',
    links: LINKS,
    templating: { list: variables(spec.filters) },
    panels,
  };
};

// The filters, each limited by those before it. "All" matches any value and a label that is not
// there, so that a resource attribute the configuration does not declare leaves no panel empty.
const variables = (filters: readonly AttributeFilter[]): Json[] => {
  const queryVariable = (name: string, label: string, query: string): Json => ({
    type: 'query',
    name,
    label,
    datasource: DATASOURCE,
    query,
    definition: query,
    refresh: 2,
    sort: 1,
    multi: true,
    includeAll: true,
    allValue: '.*',
    current: { text: 'All', value: '$__all' },
    options: [],
    regex: '',
    hide: 0,
  });
  const matchers: string[] = [];
  const list: Json[] = [
    {
      type: 'datasource',
      name: 'datasource',
      label: 'Data source',
      query: 'prometheus',
      refresh: 1,
      regex: '',
      current: {},
      options: [],
      hide: 0,
    },
  ];
  const valuesOf = (series: string, label: string, narrowing: readonly string[] = []): string => {
    const all = [...matchers, ...narrowing];
    return `label_values(${series}${all.length === 0 ? '' : `{${all.join(', ')}}`}, ${label})`;
  };
  for (const filter of RESOURCE_FILTERS) {
    list.push(
      queryVariable(
        filter.name,
        filter.label,
        valuesOf(metricOf(instrument(PRESENCE)), filter.key),
      ),
    );
    matchers.push(`${filter.key}=~"$${filter.name}"`);
  }
  // A rule shows once a session of it started, and a model once a request was made to it, answered
  // or not: a model whose every request failed, as one whose credential is refused, counted no
  // token. An attribute filter chosen narrows the values of those after it only where their series
  // carry the attribute: the requests to the model carry no rule.
  const sources: Record<AttributeFilter, string> = {
    rule: 'nullrivet.daemon.queue.wait',
    model: 'nullrivet.daemon.model.duration',
  };
  filters.forEach((filter, index) => {
    const { label, key } = ATTRIBUTE_FILTERS[filter];
    const spec = instrument(sources[filter]);
    const narrowing = filters
      .slice(0, index)
      .filter((each) => spec.attributes.includes(ATTRIBUTE_FILTERS[each].key))
      .map((each) => `${labelOf(ATTRIBUTE_FILTERS[each].key)}=~"$${each}"`);
    const series = `${metricOf(spec)}${spec.kind === 'histogram' ? '_count' : ''}`;
    list.push(queryVariable(filter, label, valuesOf(series, labelOf(key), narrowing)));
  });
  return list;
};

// The Investigation Explorer: the sessions' traces in Tempo, searched with TraceQL.

export const EXPLORER = { uid: 'nullrivet-explorer', file: 'investigation-explorer.json' } as const;

const TRACES = { type: 'tempo', uid: '${tempo}' };

// The filters of the traces, named as the metrics' filters so that a link between the dashboards
// keeps them: the resource's attributes, which every span carries, and the rule, which a session's
// span and its notifications' carry.
export const TRACE_FILTERS = [
  { name: 'environment', label: 'Environment', key: 'resource.deployment.environment.name' },
  { name: 'namespace', label: 'Namespace', key: 'resource.service.namespace' },
  { name: 'host', label: 'Host', key: 'resource.host.name' },
  { name: 'instance', label: 'Instance', key: 'resource.service.instance.id' },
  { name: 'rule', label: 'Rule', key: 'span.nullrivet.rule' },
] as const;

// A filter's condition: a match of the values chosen, which Tempo, as Prometheus, makes on the
// whole value; and, while "All" is chosen, a span without the attribute too. Tempo 3.0 leaves out
// the spans without the attribute when a condition that holds for every span is or-ed with one on
// the attribute, so the absence is stated: `= nil`. Grafana writes the values as a regular
// expression, which goes between backquotes: TraceQL takes what they hold as written, where a
// quoted string refuses the regular expression's backslashes. A value with a backquote makes the
// query invalid.
const matching = (key: string, variable: string): string => {
  const values = `\`\${${variable}:regex}\``;
  return `(${key} =~ ${values} || (${key} = nil && ${values} = \`.*\`))`;
};

// The sessions' spans of the filters, with `conditions` besides.
const sessions = (...conditions: string[]): string =>
  `{ ${[
    'name = "nullrivet.session"',
    ...TRACE_FILTERS.map((filter) => matching(filter.key, filter.name)),
    'duration >= $min_duration',
    ...conditions,
  ].join(' && ')} }`;

const RECENT = 'with (most_recent=true)';
const DURATION_LEVELS = [0.5, 0.95];

interface TraceColumn {
  attribute: string;
  title: string;
}

interface TracePanelSpec {
  kind: 'table' | 'series' | 'trace';
  title: string;
  description: string;
  width: number;
  height: number;
  query: string;
  // The attributes a table shows besides a span's start, ID and duration.
  columns?: readonly TraceColumn[];
}

const SAMPLING_NOTE =
  'Of the sessions traced: with telemetry.traces.sampleRate below 1, a share of them.';

const RULE_COLUMN = { attribute: 'span.nullrivet.rule', title: 'Rule' };
const OUTCOME_COLUMN = { attribute: 'span.nullrivet.outcome', title: 'Outcome' };
const HOST_COLUMN = { attribute: 'resource.host.name', title: 'Host' };

// A section folded reads nothing until it is opened, or one of its panels is viewed alone.
const EXPLORER_SECTIONS: readonly {
  title: string;
  folded?: boolean;
  panels: readonly TracePanelSpec[];
}[] = [
  {
    title: 'Sessions',
    panels: [
      {
        kind: 'table',
        title: 'Sessions',
        description: `The sessions of the period, the most recent first, up to 100. ${SAMPLING_NOTE} A span's ID shows its trace.`,
        width: 24,
        height: 10,
        query: sessions(),
        columns: [
          RULE_COLUMN,
          OUTCOME_COLUMN,
          { attribute: 'span.nullrivet.findings.count', title: 'Findings' },
          { attribute: 'span.nullrivet.tools.count', title: 'Tool calls' },
          { attribute: 'span.nullrivet.tools.failed', title: 'Tool calls failed' },
          { attribute: 'span.nullrivet.model', title: 'Model' },
          HOST_COLUMN,
        ],
      },
      {
        kind: 'table',
        title: 'Sessions failed',
        description:
          'Sessions whose task ended with an error or that the daemon failed, the most recent first, up to 100: their outcome says how.',
        width: 12,
        height: 8,
        query: sessions('status = error'),
        columns: [RULE_COLUMN, OUTCOME_COLUMN, HOST_COLUMN],
      },
      {
        kind: 'table',
        title: 'Sessions with findings',
        description:
          'Sessions that reported a finding, the most recent first, up to 100, with the verdict on their evidence log where one was verified.',
        width: 12,
        height: 8,
        query: sessions('span.nullrivet.findings.count > 0'),
        columns: [
          RULE_COLUMN,
          { attribute: 'span.nullrivet.findings.count', title: 'Findings' },
          { attribute: 'span.nullrivet.verdict', title: 'Evidence' },
          HOST_COLUMN,
        ],
      },
      {
        kind: 'series',
        title: 'Session duration by rule',
        description:
          "The duration of the sessions, by rule, P50 and P95 in each interval. A point marked on a line is one session: its link View trace opens the trace in Grafana's Explore.",
        width: 24,
        height: 8,
        query: `${sessions()} | quantile_over_time(duration, ${DURATION_LEVELS.join(', ')}) by (span.nullrivet.rule)`,
      },
    ],
  },
  {
    title: 'Model and tools',
    panels: [
      {
        kind: 'table',
        title: 'Requests to the model in error',
        description:
          "Attempts of requests to the model that ended in error, in the sessions above, the most recent sessions' first: the model, the attempt's number, and the class of the error.",
        width: 12,
        height: 8,
        query: `${sessions()} >> { kind = client && status = error }`,
        columns: [
          { attribute: 'span.gen_ai.request.model', title: 'Model' },
          { attribute: 'span.nullrivet.model.attempt', title: 'Attempt' },
          { attribute: 'span.error.type', title: 'Error' },
        ],
      },
      {
        kind: 'table',
        title: 'Tool calls in error',
        description:
          "Tool calls that ended in error, in the sessions above, the most recent sessions' first: the tool, and the family of its error's code.",
        width: 12,
        height: 8,
        query: `${sessions()} >> { span.gen_ai.operation.name = "execute_tool" && status = error }`,
        columns: [
          { attribute: 'span.gen_ai.tool.name', title: 'Tool' },
          { attribute: 'span.error.type', title: 'Error' },
        ],
      },
    ],
  },
  {
    title: 'Notifications',
    panels: [
      {
        kind: 'table',
        title: 'Notifications not delivered',
        description:
          "Deliveries to a channel that did not end sent, the most recent first, up to 100: a session's, a summary of the minute's, or the daemon's own. The duration filter does not apply: it is the sessions'.",
        width: 24,
        height: 8,
        query: `{ ${[
          'name = "nullrivet.notification.send"',
          ...TRACE_FILTERS.map((filter) => matching(filter.key, filter.name)),
          'span.nullrivet.outcome != "sent"',
        ].join(' && ')} }`,
        columns: [
          { attribute: 'span.nullrivet.channel', title: 'Channel' },
          { attribute: 'span.nullrivet.notification.type', title: 'Type' },
          RULE_COLUMN,
          { attribute: 'span.nullrivet.notification.attempts', title: 'Attempts' },
          OUTCOME_COLUMN,
          HOST_COLUMN,
        ],
      },
    ],
  },
  {
    // Folded: Grafana's Tempo shows a trace panel without a trace as loading, without end.
    title: 'Trace',
    folded: true,
    panels: [
      {
        kind: 'trace',
        title: 'Trace',
        description:
          "The trace chosen: a span's ID in a table above shows it alone, the filters kept; or a trace ID in the Trace ID box, as a session's record gives it, shows it here.",
        width: 24,
        height: 20,
        query: '${trace}',
      },
    ],
  },
];

// The variables a link to the trace of a table's row keeps, the trace's own aside.
const TRACE_VARIABLES = ['tempo', ...TRACE_FILTERS.map((filter) => filter.name), 'min_duration'];

const tracePanel = (spec: TracePanelSpec, id: number, gridPos: Json, traceId: number): Json => {
  const base = {
    id,
    title: spec.title,
    description: spec.description,
    datasource: TRACES,
    gridPos,
  };
  if (spec.kind === 'trace') {
    return {
      ...base,
      type: 'traces',
      targets: [{ refId: 'A', datasource: TRACES, queryType: 'traceId', query: spec.query }],
    };
  }
  if (spec.kind === 'series') {
    return {
      ...base,
      type: 'timeseries',
      fieldConfig: {
        defaults: {
          unit: 's',
          min: 0,
          color: { mode: 'palette-classic' },
          custom: { drawStyle: 'line', lineWidth: 1, fillOpacity: 10, showPoints: 'never' },
        },
        overrides: [],
      },
      options: {
        legend: { displayMode: 'list', placement: 'bottom', showLegend: true },
        tooltip: { mode: 'multi', sort: 'desc' },
      },
      targets: [
        {
          refId: 'A',
          datasource: TRACES,
          queryType: 'traceql',
          query: spec.query,
          metricsQueryType: 'range',
        },
      ],
      // Tempo names each series by its labels, as {p=0.95, span.nullrivet.rule="web"}.
      transformations: DURATION_LEVELS.map((level) => ({
        id: 'renameByRegex',
        options: {
          regex: `^\\{p=${String(level).replace('.', '\\.')}, span\\.nullrivet\\.rule="(.*)"\\}$`,
          renamePattern: `$1 P${Math.round(level * 100)}`,
        },
      })),
    };
  }
  const columns = spec.columns ?? [];
  const nameOf = (attribute: string): string => attribute.slice(attribute.indexOf('.') + 1);
  const shown = [
    'Start time',
    'Span ID',
    ...columns.map((column) => nameOf(column.attribute)),
    'Duration',
  ];
  const link = [
    `/d/${EXPLORER.uid}?\${__url_time_range}`,
    ...TRACE_VARIABLES.map((name) => `\${${name}:queryparam}`),
    'var-trace=${__data.fields.traceIdHidden}',
    `viewPanel=panel-${traceId}`,
  ].join('&');
  return {
    ...base,
    type: 'table',
    fieldConfig: {
      defaults: { unit: 'none' },
      overrides: [
        {
          matcher: { id: 'byName', options: 'Span ID' },
          properties: [{ id: 'links', value: [{ title: 'Show its trace', url: link }] }],
        },
      ],
    },
    options: { showHeader: true, cellHeight: 'sm', footer: { show: false } },
    targets: [
      {
        refId: 'A',
        datasource: TRACES,
        queryType: 'traceql',
        query: `${spec.query} | select(${columns.map((column) => column.attribute).join(', ')}) ${RECENT}`,
        tableType: 'spans',
        limit: 100,
        spss: 100,
      },
    ],
    // The fields the table shows, by the names Grafana gives them, and the trace's ID, hidden, which
    // the link reads. Tempo also gives the attributes the query's conditions compared, and the
    // trace's service and name.
    transformations: [
      {
        id: 'filterFieldsByName',
        options: { include: { names: [...shown, 'traceIdHidden'] } },
      },
      {
        id: 'organize',
        options: {
          indexByName: Object.fromEntries(shown.map((name, index) => [name, index])),
          renameByName: Object.fromEntries(
            columns.map((column) => [nameOf(column.attribute), column.title]),
          ),
        },
      },
    ],
  };
};

const explorer = (): Json => {
  const panels: Json[] = [];
  let id = 0;
  let y = 0;
  // The id the loop below gives the trace panel, which numbers the rows and panels in turn.
  const traceId =
    EXPLORER_SECTIONS.flatMap((section) => [section, ...section.panels]).findIndex(
      (entry) => 'kind' in entry && entry.kind === 'trace',
    ) + 1;
  for (const section of EXPLORER_SECTIONS) {
    id += 1;
    const folded = section.folded === true;
    const inside: Json[] = [];
    panels.push({
      id,
      type: 'row',
      title: section.title,
      collapsed: folded,
      gridPos: { h: 1, w: 24, x: 0, y },
      panels: inside,
    });
    y += 1;
    let x = 0;
    let lineHeight = 0;
    for (const panel of section.panels) {
      if (x + panel.width > 24) {
        x = 0;
        y += lineHeight;
        lineHeight = 0;
      }
      id += 1;
      (folded ? inside : panels).push(
        tracePanel(panel, id, { h: panel.height, w: panel.width, x, y }, traceId),
      );
      x += panel.width;
      lineHeight = Math.max(lineHeight, panel.height);
    }
    if (!folded) y += lineHeight;
  }
  const filter = (name: string, label: string, tag: string): Json => ({
    type: 'query',
    name,
    label,
    datasource: TRACES,
    // The values of a tag over the period, as Tempo's data source looks them up: by its name,
    // without its scope.
    query: { refId: 'TempoDatasourceVariableQueryEditor-VariableQuery', type: 1, label: tag },
    definition: tag,
    refresh: 2,
    sort: 1,
    multi: true,
    includeAll: true,
    allValue: '.*',
    current: { text: 'All', value: '$__all' },
    options: [],
    regex: '',
    hide: 0,
  });
  const durations = ['0s', '10s', '30s', '1m', '5m', '15m'];
  return {
    uid: EXPLORER.uid,
    title: 'Investigation Explorer',
    description: `The sessions' traces in Tempo: the sessions, those failed and those with findings, the requests to the model and the tool calls in error, the notifications not delivered, and a trace whole. ${SAMPLING_NOTE}`,
    tags: ['nullrivet'],
    editable: false,
    graphTooltip: 1,
    // Not refreshed on its own: a trace being read stays as it is.
    refresh: '',
    schemaVersion: 42,
    time: { from: 'now-6h', to: 'now' },
    timepicker: TIMEPICKER,
    timezone: 'browser',
    links: LINKS,
    templating: {
      list: [
        {
          type: 'datasource',
          name: 'tempo',
          label: 'Data source',
          query: 'tempo',
          refresh: 1,
          regex: '',
          current: {},
          options: [],
          hide: 0,
        },
        ...TRACE_FILTERS.map((each) =>
          filter(each.name, each.label, each.key.slice(each.key.indexOf('.') + 1)),
        ),
        {
          type: 'custom',
          name: 'min_duration',
          label: 'Sessions of at least',
          query: durations.join(','),
          current: { text: '0s', value: '0s' },
          options: durations.map((value, index) => ({ text: value, value, selected: index === 0 })),
          multi: false,
          includeAll: false,
          hide: 0,
        },
        {
          type: 'textbox',
          name: 'trace',
          label: 'Trace ID',
          query: '',
          current: { text: '', value: '' },
          hide: 0,
        },
      ],
    },
    panels,
  };
};

const text = (json: Json): string => `${JSON.stringify(json, null, 2)}\n`;

export const generated = (): Map<string, string> =>
  new Map([
    ...DASHBOARDS.map((spec) => [spec.file, text(dashboard(spec))] as const),
    [EXPLORER.file, text(explorer())],
  ]);

if (import.meta.main) {
  for (const [file, text] of generated()) writeFileSync(join(DASHBOARDS_DIR, file), text);
}
