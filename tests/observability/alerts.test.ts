import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { FAILURES, seriesOf } from '../../scripts/grafana-dashboards.ts';
import { INSTRUMENTS } from '../../src/daemon/telemetry.ts';

// The alerts name only series the daemon exports, count without increase() or rate(), which leave
// out the first count of a series, read a count before its window over the day before it, and are
// of a daemon as its resource names it, not of an instance, which a restart replaces. Each has a
// test of promtool's that fires it; promtool runs them in the validation's alerts scenario, as it
// needs Prometheus's image.

const OBSERVABILITY = resolve(import.meta.dir, '../../observability');
const read = (file: string): string => readFileSync(join(OBSERVABILITY, file), 'utf8');

interface Rule {
  alert: string;
  expr: string;
  for?: string;
  labels?: Record<string, string>;
  annotations?: Record<string, string>;
}
const { groups } = Bun.YAML.parse(read('alerts.yml')) as {
  groups: { name: string; interval?: string; rules: Rule[] }[];
};
const rules = groups.flatMap((group) => group.rules);

const SERIES = new Set(INSTRUMENTS.flatMap((spec) => seriesOf(spec)));
const LABELS = new Set(
  INSTRUMENTS.flatMap((spec) => spec.attributes.map((key) => key.replaceAll('.', '_'))),
);
const DAEMON = ['deployment_environment_name', 'service_namespace', 'host_name'];

describe('the alerts', () => {
  test('are the ten of the stack, each with a severity, a summary and a description', () => {
    expect(rules.map((rule) => rule.alert)).toEqual([
      'NullrivetDaemonDown',
      'NullrivetHighFailureRate',
      'NullrivetBudgetExhausted',
      'NullrivetEvidenceCorrupted',
      'NullrivetNotificationFailure',
      'NullrivetQueueGrowing',
      'NullrivetTelemetryLoss',
      'NullrivetUnroutedEvents',
      'NullrivetEventsLost',
      'NullrivetSessionsOverdue',
    ]);
    for (const rule of rules) {
      expect(`${rule.alert}: ${rule.labels?.severity}`).toMatch(/: (critical|warning|info)$/);
      expect(Object.keys(rule.annotations ?? {}).sort()).toEqual(['description', 'summary']);
    }
  });

  test("name only the daemon's series and labels, and count without increase() or rate()", () => {
    for (const rule of rules) {
      const names = [...rule.expr.matchAll(/\bnullrivet_[a-z0-9_]+\b/g)].map(([name]) => name);
      expect(names.some((name) => SERIES.has(name))).toBe(true);
      for (const name of names) {
        expect(`${rule.alert}: ${name}`).toBe(
          `${rule.alert}: ${SERIES.has(name) || LABELS.has(name) ? name : 'a series or label of the daemon'}`,
        );
      }
      expect(`${rule.alert}: ${rule.expr}`).not.toMatch(/\b(increase|rate|irate|delta)\(/);
    }
  });

  test('read a count before its window over the day before it', () => {
    for (const rule of rules) {
      const before = [...rule.expr.matchAll(/\[(\w+)\] offset \w+\)/g)].map(([, range]) => range);
      for (const range of before) expect(`${rule.alert}: ${range}`).toBe(`${rule.alert}: 1d`);
      // At an instant, Prometheus's lookback of five minutes would take a series not exported
      // since for a new one.
      expect(`${rule.alert}: ${rule.expr}`).not.toMatch(
        /_(total|count|sum|bucket)(\{[^}]*\})? offset/,
      );
    }
  });

  test('are of a daemon as its resource names it, never of an instance', () => {
    for (const rule of rules) {
      const groupings = [...rule.expr.matchAll(/\bby \(([^)]*)\)/g)].map(([, labels]) =>
        (labels as string).split(',').map((label) => label.trim()),
      );
      expect(groupings.length).toBeGreaterThan(0);
      for (const labels of groupings) {
        expect(`${rule.alert}: ${labels.join(', ')}`).toContain(DAEMON.join(', '));
        expect(labels).not.toContain('instance');
      }
    }
  });

  test("take a session's failure as the dashboards do", () => {
    const failing = rules.find((rule) => rule.alert === 'NullrivetHighFailureRate');
    const outcomes = [...(failing?.expr ?? '').matchAll(/nullrivet_outcome=~"([^"]*)"/g)];
    expect(outcomes.length).toBeGreaterThan(0);
    for (const [, values] of outcomes) expect(values).toBe(FAILURES.join('|'));
  });

  test("each fire in a test of promtool's", () => {
    const { rule_files, tests } = Bun.YAML.parse(read('alerts.test.yml')) as {
      rule_files: string[];
      tests: { alert_rule_test: { alertname: string; exp_alerts: unknown[] }[] }[];
    };
    expect(rule_files).toEqual(['alerts.yml']);
    const fired = new Set(
      tests.flatMap((each) =>
        each.alert_rule_test
          .filter((check) => check.exp_alerts.length > 0)
          .map((check) => check.alertname),
      ),
    );
    expect([...fired].sort()).toEqual(rules.map((rule) => rule.alert).sort());
  });

  test("are evaluated by the stack's Prometheus, from the file its compose file mounts read-only", () => {
    const prometheus = Bun.YAML.parse(read('prometheus.yml')) as { rule_files: string[] };
    const compose = Bun.YAML.parse(read('compose.yaml')) as {
      services: { prometheus: { volumes: string[] } };
    };
    expect(prometheus.rule_files).toEqual(['/etc/prometheus/alerts.yml']);
    expect(compose.services.prometheus.volumes).toContain(
      './alerts.yml:/etc/prometheus/alerts.yml:ro',
    );
  });
});
