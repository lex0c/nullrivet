// Judges the memory, the descriptors and the threads of runs of scripts/daemon-soak.ts from their
// samples, against the criteria below, fixed before the runs they judge: a change of them is a new
// version, committed before a run it judges. The first file is a run without telemetry; each other
// is judged alone and against it.
//
//   bun scripts/soak-criteria.ts off.csv up.csv unanswered.csv intermittent.csv
//
// A run is judged by the hour: the medians of an hour's samples, so that a single sample taken in a
// burst of allocations or before a collection of garbage weighs as one among the hour's. The first
// hour is left out of every comparison, as the time the daemon takes to reach its working size.
// --hour N sets the length of an hour in seconds, 3600 by default, to try the criteria on a short
// run. Exits 1 when a criterion failed, or a run is shorter than 3 hours.

import { readFileSync } from 'node:fs';

export const SOAK_CRITERIA = {
  version: 1,
  // KiB: the median RSS of the last hour above that of the second.
  growthKiB: 5 * 1024,
  // KiB an hour: the slope of the RSS over the last 12 hours, by least squares on every sample.
  slopeKiBPerHour: 512,
  slopeHours: 12,
  // KiB: the median RSS from the second hour on above the run's without telemetry.
  telemetryKiB: 20 * 1024,
  // The most descriptors, and threads, after the second hour above the most in it.
  descriptors: 2,
  threads: 2,
  // KiB: after an outage of the receiver, the median RSS over as long as the outage above the
  // median over as long before it.
  recoveryKiB: 5 * 1024,
} as const;

export interface Sample {
  elapsed: number;
  rss: number;
  fds: number;
  threads: number;
  receiver: string;
}

export const parseSamples = (text: string): Sample[] => {
  const lines = text.split('\n').filter((line) => line !== '' && !line.startsWith('#'));
  const header = (lines.shift() ?? '').split(',');
  const column = (name: string): number => {
    const index = header.indexOf(name);
    if (index === -1) throw new Error(`no column ${name}`);
    return index;
  };
  const at = {
    elapsed: column('elapsed_s'),
    rss: column('rss_kib'),
    fds: column('fds'),
    threads: column('threads'),
    receiver: header.indexOf('receiver'),
  };
  return lines.map((line) => {
    const cells = line.split(',');
    return {
      elapsed: Number(cells[at.elapsed]),
      rss: Number(cells[at.rss]),
      fds: Number(cells[at.fds]),
      threads: Number(cells[at.threads]),
      receiver: at.receiver === -1 ? '' : (cells[at.receiver] ?? ''),
    };
  });
};

const median = (values: number[]): number => {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? (sorted[middle] as number)
    : ((sorted[middle - 1] as number) + (sorted[middle] as number)) / 2;
};

// The slope of y over x by least squares.
const slope = (points: [number, number][]): number => {
  const n = points.length;
  const meanX = points.reduce((sum, [x]) => sum + x, 0) / n;
  const meanY = points.reduce((sum, [, y]) => sum + y, 0) / n;
  let covariance = 0;
  let variance = 0;
  for (const [x, y] of points) {
    covariance += (x - meanX) * (y - meanY);
    variance += (x - meanX) ** 2;
  }
  return variance === 0 ? 0 : covariance / variance;
};

const within = (samples: Sample[], from: number, to: number): Sample[] =>
  samples.filter((sample) => sample.elapsed >= from && sample.elapsed < to);

export interface Verdict {
  measures: Record<string, number>;
  problems: string[];
}

// A run alone: its memory, descriptors and threads after its first hour, and after each outage.
export const judgeRun = (samples: Sample[], hour = 3600): Verdict => {
  const problems: string[] = [];
  const end = samples.at(-1)?.elapsed ?? 0;
  const hours = Math.floor(end / hour);
  if (hours < 3) return { measures: {}, problems: [`${hours} hours: 3 at least are needed`] };
  const second = within(samples, hour, 2 * hour);
  const last = within(samples, (hours - 1) * hour, hours * hour);
  const after = samples.filter((sample) => sample.elapsed >= 2 * hour);
  const recent = samples.filter(
    (sample) => sample.elapsed >= Math.max(hour, end - SOAK_CRITERIA.slopeHours * hour),
  );
  const max = (list: Sample[], key: 'fds' | 'threads'): number =>
    Math.max(...list.map((sample) => sample[key]));
  const growthKiB = median(last.map((s) => s.rss)) - median(second.map((s) => s.rss));
  const slopeKiBPerHour = slope(recent.map((s) => [s.elapsed / hour, s.rss]));
  const descriptors = max(after, 'fds') - max(second, 'fds');
  const threads = max(after, 'threads') - max(second, 'threads');
  const measures: Record<string, number> = {
    hours,
    growthKiB,
    slopeKiBPerHour,
    descriptors,
    threads,
  };
  // A comparison with no sample is NaN, which no criterion holds for.
  if (!(growthKiB <= SOAK_CRITERIA.growthKiB)) {
    problems.push(`the RSS grew ${Math.round(growthKiB)} KiB from the second hour to the last`);
  }
  if (!(slopeKiBPerHour <= SOAK_CRITERIA.slopeKiBPerHour)) {
    problems.push(`the RSS rose ${Math.round(slopeKiBPerHour)} KiB an hour at the end`);
  }
  if (!(descriptors <= SOAK_CRITERIA.descriptors)) {
    problems.push(`${descriptors} descriptors more than in the second hour`);
  }
  if (!(threads <= SOAK_CRITERIA.threads)) {
    problems.push(`${threads} threads more than in the second hour`);
  }
  // Each outage: the samples taken while the receiver was down, one after the other.
  let outage = 0;
  for (let index = 0; index < samples.length; index++) {
    if (samples[index]?.receiver !== 'down' || samples[index - 1]?.receiver === 'down') continue;
    let next = index;
    while (samples[next]?.receiver === 'down') next++;
    const from = samples[index]?.elapsed ?? 0;
    const to = samples[next]?.elapsed ?? end;
    const length = to - from;
    outage += 1;
    const rise =
      median(within(samples, to, to + length).map((s) => s.rss)) -
      median(within(samples, from - length, from).map((s) => s.rss));
    measures[`outage${outage}KiB`] = rise;
    if (!(rise <= SOAK_CRITERIA.recoveryKiB)) {
      problems.push(`after outage ${outage}, the RSS is ${Math.round(rise)} KiB above before it`);
    }
    index = next;
  }
  return { measures, problems };
};

// A run with telemetry against the run without it, from the second hour on.
export const judgeAgainst = (baseline: Sample[], run: Sample[], hour = 3600): Verdict => {
  const rssOf = (samples: Sample[]): number =>
    median(samples.filter((sample) => sample.elapsed >= hour).map((sample) => sample.rss));
  const telemetryKiB = rssOf(run) - rssOf(baseline);
  return {
    measures: { telemetryKiB },
    problems: !(telemetryKiB <= SOAK_CRITERIA.telemetryKiB)
      ? [`the RSS is ${Math.round(telemetryKiB)} KiB above the run's without telemetry`]
      : [],
  };
};

if (import.meta.main) {
  const args = process.argv.slice(2);
  const hourAt = args.indexOf('--hour');
  const hour = hourAt === -1 ? 3600 : Number(args[hourAt + 1]);
  const files =
    hourAt === -1 ? args : args.filter((_, index) => index !== hourAt && index !== hourAt + 1);
  if (files.length === 0 || !(hour > 0)) {
    process.stderr.write('usage: bun scripts/soak-criteria.ts [--hour N] off.csv [run.csv ...]\n');
    process.exit(2);
  }
  const runs = files.map((file) => ({ file, samples: parseSamples(readFileSync(file, 'utf8')) }));
  const [baseline] = runs;
  let failed = false;
  for (const { file, samples } of runs) {
    const alone = judgeRun(samples, hour);
    const against =
      baseline === undefined || file === baseline.file
        ? { measures: {}, problems: [] }
        : judgeAgainst(baseline.samples, samples, hour);
    const problems = [...alone.problems, ...against.problems];
    failed ||= problems.length > 0;
    console.log(
      JSON.stringify({
        criteria: SOAK_CRITERIA.version,
        file,
        ...alone.measures,
        ...against.measures,
        pass: problems.length === 0,
        problems,
      }),
    );
  }
  process.exit(failed ? 1 : 0);
}
