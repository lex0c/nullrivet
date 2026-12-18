import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  ATTRIBUTE_FILTERS,
  DASHBOARDS,
  DASHBOARDS_DIR,
  EXPLORER,
  gain,
  generated,
  RESOURCE_FILTERS,
  seriesOf,
  TRACE_FILTERS,
} from '../../scripts/grafana-dashboards.ts';
import { TELEMETRY_RESOURCE_KEYS } from '../../src/daemon/config.ts';
import { INSTRUMENTS, SPANS } from '../../src/daemon/telemetry.ts';

// The dashboards are written by a script, and the files committed must be what it writes. Each
// query of the metrics names only series the daemon exports, each with the dashboard's filters, and
// counts without increase() or rate(), which leave out the first count of a series, reading a
// count before its window over the day before it, as promtool's tests of the counts do. Each query
// of the traces names only attributes the daemon exports, with every filter.

const OBSERVABILITY = resolve(import.meta.dir, '../../observability');

interface Target {
  expr: string;
  query: string;
  queryType?: string;
  datasource: { uid: string };
}
interface Panel {
  id: number;
  type: string;
  title: string;
  description?: string;
  datasource?: { uid: string };
  fieldConfig?: {
    defaults?: { unit?: string };
    overrides?: { properties: { id: string; value: { url: string }[] }[] }[];
  };
  targets?: Target[];
  panels?: Panel[];
}
interface Variable {
  type: string;
  name: string;
  query: string;
  includeAll?: boolean;
  allValue?: string;
  multi?: boolean;
}
interface Dashboard {
  uid: string;
  editable: boolean;
  tags: string[];
  panels: Panel[];
  templating: { list: Variable[] };
}

const files = generated();
const dashboards = DASHBOARDS.map((spec) => ({
  spec,
  dashboard: JSON.parse(files.get(spec.file) ?? '{}') as Dashboard,
}));
const explorer = JSON.parse(files.get(EXPLORER.file) ?? '{}') as Dashboard;
// The panels, those of a folded row's too.
const panelsOf = (dashboard: Dashboard): Panel[] =>
  dashboard.panels.flatMap((panel) => (panel.type === 'row' ? (panel.panels ?? []) : [panel]));

const SERIES = new Map(
  INSTRUMENTS.flatMap((spec) => seriesOf(spec).map((series) => [series, spec] as const)),
);
const labelOf = (key: string): string => key.replaceAll('.', '_');
// A series' last value before a window, within the window or the day before it.
const BEFORE =
  /\(last_over_time\(([^[]+)\[([^\]]+)\] offset \2\) or last_over_time\(\1\[1d\] offset \2\)\)/g;
const LABELS = new Set(INSTRUMENTS.flatMap((spec) => spec.attributes.map(labelOf)));

describe('the dashboards', () => {
  test('are the files the script writes', () => {
    const committed = readdirSync(DASHBOARDS_DIR).filter((file) => file.endsWith('.json'));
    expect(committed.sort()).toEqual([...files.keys()].sort());
    for (const [file, text] of files) {
      // `bun scripts/grafana-dashboards.ts` writes them again.
      expect(`${file}:\n${readFileSync(join(DASHBOARDS_DIR, file), 'utf8')}`).toBe(
        `${file}:\n${text}`,
      );
    }
  });

  test('have fixed uids, the tag their links follow, and are not editable', () => {
    const all = [...dashboards.map(({ dashboard }) => dashboard), explorer];
    expect(all.map((dashboard) => dashboard.uid).sort()).toEqual([
      'nullrivet-ai',
      'nullrivet-explorer',
      'nullrivet-operations',
      'nullrivet-security',
    ]);
    for (const dashboard of all) {
      expect(dashboard.tags).toEqual(['nullrivet']);
      expect(dashboard.editable).toBe(false);
    }
  });

  test('take their data source and filters as variables, "All" matching an absent label', () => {
    for (const { dashboard, spec } of dashboards) {
      const [source, ...filters] = dashboard.templating.list;
      expect(source).toMatchObject({ type: 'datasource', name: 'datasource', query: 'prometheus' });
      expect(filters.map((variable) => variable.name)).toEqual([
        ...RESOURCE_FILTERS.map((filter) => filter.name),
        ...spec.filters,
      ]);
      for (const variable of filters) {
        expect(variable).toMatchObject({
          type: 'query',
          includeAll: true,
          multi: true,
          allValue: '.*',
        });
      }
    }
  });

  test("list a filter's values from a series that carries it, narrowed only by the labels that series carries", () => {
    const resource = new Set<string>(RESOURCE_FILTERS.map((filter) => filter.key));
    for (const { dashboard } of dashboards) {
      for (const variable of dashboard.templating.list.slice(1)) {
        const where = `${dashboard.uid}: ${variable.name}: `;
        const [, series = '', matchers = '', label = ''] =
          /^label_values\((\w+)(?:\{([^}]*)\})?, (\w+)\)$/.exec(variable.query) ?? [];
        const labels = new Set([
          ...resource,
          ...(SERIES.get(series)?.attributes.map(labelOf) ?? []),
        ]);
        expect(`${where}${SERIES.has(series) ? series : variable.query}`).toBe(`${where}${series}`);
        expect(`${where}${labels.has(label) ? label : variable.query}`).toBe(`${where}${label}`);
        for (const [, name] of matchers.matchAll(/(\w+)=~/g)) {
          expect(`${where}${labels.has(name as string) ? name : matchers}`).toBe(`${where}${name}`);
        }
      }
    }
  });

  test('list a model from its requests, answered or not: one whose every request failed counted no token', () => {
    const ai = dashboards.find(({ dashboard }) => dashboard.uid === 'nullrivet-ai')?.dashboard;
    const model = ai?.templating.list.find((variable) => variable.name === 'model');
    const series = /^label_values\((\w+)[{,]/.exec(model?.query ?? '')?.[1] ?? '';
    expect(SERIES.get(series)?.name).toBe('nullrivet.daemon.model.duration');
    expect(series).toEndWith('_count');
  });

  test('give every panel a unit, a description and the data source variable', () => {
    for (const { dashboard } of dashboards) {
      for (const panel of panelsOf(dashboard)) {
        const where = `${dashboard.uid}: ${panel.title}`;
        expect(`${where}: ${panel.fieldConfig?.defaults?.unit ?? 'no unit'}`).not.toEndWith(
          'no unit',
        );
        expect(`${where}: ${panel.description ?? ''}`.length).toBeGreaterThan(where.length + 20);
        expect(`${where}: ${panel.datasource?.uid}`).toBe(`${where}: \${datasource}`);
        expect(panel.targets?.length ?? 0).toBeGreaterThan(0);
        for (const target of panel.targets ?? []) {
          expect(`${where}: ${target.datasource.uid}`).toBe(`${where}: \${datasource}`);
        }
      }
    }
  });

  test("name only the daemon's series, each with the resource's filters and the rule's and model's where it has them", () => {
    for (const { dashboard, spec } of dashboards) {
      for (const panel of panelsOf(dashboard)) {
        for (const { expr } of panel.targets ?? []) {
          const where = `${dashboard.uid}: ${panel.title}: `;
          for (const [name] of expr.matchAll(/\bnullrivet_[a-z0-9_]+\b/g)) {
            const instrument = SERIES.get(name);
            if (instrument === undefined) {
              expect(`${where}${name}`).toBe(`${where}${LABELS.has(name) ? name : 'a label'}`);
            }
          }
          const selectors = [...expr.matchAll(/\b(nullrivet_[a-z0-9_]+)(\{[^}]*\})?/g)].filter(
            ([, name]) => SERIES.has(name as string),
          );
          expect(selectors.length).toBeGreaterThan(0);
          for (const [selector, name, matchers = ''] of selectors) {
            const attributes = SERIES.get(name as string)?.attributes ?? [];
            const expected = [
              ...RESOURCE_FILTERS.map((filter) => `${filter.key}=~"$${filter.name}"`),
              ...spec.filters
                .filter((filter) => attributes.includes(ATTRIBUTE_FILTERS[filter].key))
                .map((filter) => `${labelOf(ATTRIBUTE_FILTERS[filter].key)}=~"$${filter}"`),
            ];
            for (const matcher of expected) {
              expect(`${where}${selector}`).toContain(matcher);
            }
            expect(`${where}${matchers}`).not.toBe(where);
          }
        }
      }
    }
  });

  test('count without increase() or rate()', () => {
    for (const { dashboard } of dashboards) {
      for (const panel of panelsOf(dashboard)) {
        for (const { expr } of panel.targets ?? []) {
          expect(`${dashboard.uid}: ${panel.title}: ${expr}`).not.toMatch(
            /\b(increase|rate|irate|delta)\(/,
          );
        }
      }
    }
  });

  test('read a count before its window over the day before it, or the window when longer', () => {
    for (const { dashboard } of dashboards) {
      for (const panel of panelsOf(dashboard)) {
        for (const { expr } of panel.targets ?? []) {
          // Each read before a window is of this form: at an instant, Prometheus's lookback of five
          // minutes would take a series not exported since for a new one.
          const offsets = expr.split(' offset ').length - 1;
          const befores = [...expr.matchAll(BEFORE)].length;
          expect(`${dashboard.uid}: ${panel.title}: ${expr}: ${offsets}`).toBe(
            `${dashboard.uid}: ${panel.title}: ${expr}: ${2 * befores}`,
          );
        }
      }
    }
  });

  test("count as promtool's tests of the counts expect", () => {
    const { rule_files, tests } = Bun.YAML.parse(
      readFileSync(join(OBSERVABILITY, 'counts.test.yml'), 'utf8'),
    ) as { rule_files: string[]; tests: { promql_expr_test: { expr: string }[] }[] };
    expect(rule_files).toEqual([]);
    const tested = new Set(
      tests.flatMap((each) => each.promql_expr_test.map((check) => check.expr)),
    );
    expect([...tested].sort()).toEqual(
      [
        gain('events_total', '1m'),
        gain('events_total', '30m'),
        gain('events_total', '1h'),
        gain('events_total', '2d'),
      ].sort(),
    );
  });

  test("the explorer's filters are the metrics' resource filters and the rule, with the same names", () => {
    const [source, ...variables] = explorer.templating.list;
    expect(source).toMatchObject({ type: 'datasource', name: 'tempo', query: 'tempo' });
    expect(TRACE_FILTERS.map((filter) => filter.name)).toEqual([
      ...RESOURCE_FILTERS.map((filter) => filter.name),
      'rule',
    ]);
    expect(variables.map((variable) => variable.name)).toEqual([
      ...TRACE_FILTERS.map((filter) => filter.name),
      'min_duration',
      'trace',
    ]);
    for (const variable of variables.slice(0, TRACE_FILTERS.length)) {
      expect(variable).toMatchObject({
        type: 'query',
        includeAll: true,
        multi: true,
        allValue: '.*',
      });
    }
  });

  test("the explorer's searches name only the daemon's attributes, each with every filter", () => {
    const spanAttributes = new Set(SPANS.flatMap((spec) => spec.attributes));
    const resourceAttributes = new Set<string>([
      ...TELEMETRY_RESOURCE_KEYS,
      'service.name',
      'service.version',
      'service.instance.id',
    ]);
    const searches = panelsOf(explorer).filter((panel) => panel.type !== 'traces');
    expect(searches.length).toBeGreaterThan(0);
    for (const panel of panelsOf(explorer)) {
      const where = `${panel.title}: `;
      expect(`${where}${panel.description ?? ''}`.length).toBeGreaterThan(where.length + 20);
      expect(`${where}${panel.datasource?.uid}`).toBe(`${where}\${tempo}`);
      for (const target of panel.targets ?? []) {
        expect(`${where}${target.datasource.uid}`).toBe(`${where}\${tempo}`);
      }
    }
    for (const panel of searches) {
      for (const { query } of panel.targets ?? []) {
        const where = `${panel.title}: `;
        for (const filter of TRACE_FILTERS) {
          const values = `\`\${${filter.name}:regex}\``;
          expect(`${where}${query}`).toContain(
            `(${filter.key} =~ ${values} || (${filter.key} = nil && ${values} = \`.*\`))`,
          );
        }
        for (const [, scope, key] of query.matchAll(/\b(span|resource)\.([a-z_.]+[a-z_])/g)) {
          const known = scope === 'span' ? spanAttributes : resourceAttributes;
          expect(`${where}${scope}.${key}`).toBe(
            `${where}${known.has(key as string) ? `${scope}.${key}` : 'an attribute the daemon exports'}`,
          );
        }
      }
    }
  });

  test("the explorer's tables show a row's trace in its trace panel, with the filters kept", () => {
    const trace = panelsOf(explorer).find((panel) => panel.type === 'traces');
    expect(trace?.targets?.[0]).toMatchObject({ queryType: 'traceId', query: '${trace}' });
    const tables = panelsOf(explorer).filter((panel) => panel.type === 'table');
    expect(tables.length).toBeGreaterThan(0);
    for (const table of tables) {
      const [link] = table.fieldConfig?.overrides?.[0]?.properties[0]?.value ?? [];
      expect(`${table.title}: ${link?.url}`).toBe(
        `${table.title}: /d/${EXPLORER.uid}?\${__url_time_range}&${['tempo', ...TRACE_FILTERS.map((filter) => filter.name), 'min_duration'].map((name) => `\${${name}:queryparam}`).join('&')}&var-trace=\${__data.fields.traceIdHidden}&viewPanel=panel-${trace?.id}`,
      );
    }
  });

  test("are provisioned from the folder Grafana's compose file mounts, read-only, not editable", () => {
    const { providers } = Bun.YAML.parse(
      readFileSync(join(OBSERVABILITY, 'grafana/provisioning/dashboards/dashboards.yaml'), 'utf8'),
    ) as {
      providers: { type: string; allowUiUpdates: boolean; options: { path: string } }[];
    };
    const grafana = Bun.YAML.parse(
      readFileSync(join(OBSERVABILITY, 'compose.grafana.yaml'), 'utf8'),
    ) as { services: { grafana: { volumes: string[] } } };
    const volumes = grafana.services.grafana.volumes;
    expect(providers).toHaveLength(1);
    expect(providers[0]).toMatchObject({ type: 'file', allowUiUpdates: false });
    expect(volumes).toContain(`./grafana/dashboards:${providers[0]?.options.path}:ro`);
    expect(volumes).toContain(
      './grafana/provisioning/dashboards:/etc/grafana/provisioning/dashboards:ro',
    );
  });
});
