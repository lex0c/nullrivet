import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  ATTRIBUTE_FILTERS,
  DASHBOARDS,
  DASHBOARDS_DIR,
  generated,
  RESOURCE_FILTERS,
  seriesOf,
} from '../../scripts/grafana-dashboards.ts';
import { INSTRUMENTS } from '../../src/daemon/telemetry.ts';

// The dashboards are written by a script, and the files committed must be what it writes. Each
// query names only series the daemon exports, each with the dashboard's filters, and counts
// without increase() or rate(), which leave out the first count of a series.

const OBSERVABILITY = resolve(import.meta.dir, '../../observability');

interface Target {
  expr: string;
  datasource: { uid: string };
}
interface Panel {
  type: string;
  title: string;
  description?: string;
  datasource?: { uid: string };
  fieldConfig?: { defaults?: { unit?: string } };
  targets?: Target[];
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
const dashboards = [...files].map(([file, text]) => ({
  file,
  spec: DASHBOARDS.find((spec) => spec.file === file),
  dashboard: JSON.parse(text) as Dashboard,
}));
const panelsOf = (dashboard: Dashboard): Panel[] =>
  dashboard.panels.filter((panel) => panel.type !== 'row');

const SERIES = new Map(
  INSTRUMENTS.flatMap((spec) => seriesOf(spec).map((series) => [series, spec] as const)),
);
const labelOf = (key: string): string => key.replaceAll('.', '_');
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
    expect(dashboards.map(({ dashboard }) => dashboard.uid).sort()).toEqual([
      'nullrivet-ai',
      'nullrivet-operations',
      'nullrivet-security',
    ]);
    for (const { dashboard } of dashboards) {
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
        ...(spec?.filters ?? []),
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
              ...(spec?.filters ?? [])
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
