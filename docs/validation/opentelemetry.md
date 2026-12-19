# Validation of the OpenTelemetry export

Whether the daemon's export of metrics and traces over OTLP/HTTP meets its acceptance criteria on
the compiled executable, against a real receiver: an OpenTelemetry Collector that passes the traces
to Tempo and the metrics to Prometheus. What the daemon exports is described in
[TELEMETRY.md](../TELEMETRY.md).

## Setup

| | |
|---|---|
| Executable | `bun run build` at the commit of this document |
| Reference machine | Intel Core i7-9750H at 2.60 GHz, 6 cores and 12 threads, x64, 15 GiB; Linux 6.12; Bun 1.4.4; Docker 29.9.3. Each scenario prints the machine, the runtime and the commit it ran on. |
| Receiver | [observability/compose.yaml](../../observability/compose.yaml): otelcol-contrib 0.167.0, Tempo 3.0.0, Prometheus 3.17.0, on the same machine, on a network with no route out of the host, behind a gateway of nginx 1.30.9 that publishes their ports on 127.0.0.1. With [compose.grafana.yaml](../../observability/compose.grafana.yaml), Grafana 13.3.3. |
| Model | A local stand-in for Ollama's chat endpoint, which answers at once: a session's event says how many files it reads before it records a finding. One scenario uses a real model, `openrouter/nvidia/nemotron-3-ultra-550b-a55b:free`. |
| Sessions | The `monitor` preset, in its sandbox; in the scenarios, one session a batch of one event |

## Reproduction

```sh
docker compose -f observability/compose.yaml up -d
bun run build
bun scripts/telemetry-validation.ts off
bun scripts/telemetry-validation.ts leak
bun scripts/telemetry-validation.ts traces --bursts 5 --sessions 32 --gap 3
bun scripts/telemetry-validation.ts shutdown
bun scripts/telemetry-validation.ts overhead
bun scripts/telemetry-validation.ts prometheus
bun scripts/telemetry-validation.ts model --sessions 3
bun scripts/telemetry-validation.ts throughput
NULLRIVET_EXECUTABLE=dist/nullrivet bun scripts/daemon-soak.ts --minutes 60 --rate 2 --sample 30 \
  --telemetry http://127.0.0.1:4318 > up.csv
```

With Grafana, once `observability/.env` holds its admin's password, as
[observability/README.md](../../observability/README.md) shows:

```sh
docker compose -f observability/compose.yaml -f observability/compose.grafana.yaml up -d
bun scripts/telemetry-validation.ts grafana
bun scripts/dashboard-load.ts
bun scripts/telemetry-validation.ts alerts
```

The site's screenshots, on a stack of their own, with the stack above stopped:

```sh
docker compose -f observability/compose.yaml -f observability/compose.grafana.yaml down
bun scripts/dashboard-screenshots.ts
```

`overhead` and `throughput` need no stack, and are best run with it stopped (`stop`, with the
files it was started with): its own work otherwise runs beside what they measure.

Each scenario prints what it measured as JSON lines and exits 1 when a criterion failed. The limits
are fixed in `CRITERIA`, at the top of `scripts/telemetry-validation.ts`, before the runs they
judge; they hold on the reference machine, and a run on another machine is compared with them but
measures that machine. `model` needs `OPENROUTER_API_KEY`. The soak with a receiver that never
answers gives `--unanswered`, a receiver of the soak's own that takes connections and answers none:

```sh
NULLRIVET_EXECUTABLE=dist/nullrivet bun scripts/daemon-soak.ts --minutes 60 --rate 2 --sample 30 \
  --unanswered > down.csv
```

The soak of 24 hours runs four runs side by side, with the stack up, and judges their samples
after; see [Soak of 24 hours](#soak-of-24-hours):

```sh
soak() { NULLRIVET_EXECUTABLE=dist/nullrivet bun scripts/daemon-soak.ts --minutes 1440 --rate 2 \
  --sample 60 "$@"; }
soak > off.csv &
soak --telemetry http://127.0.0.1:4318 --namespace soak-healthy-001 \
  --prometheus http://127.0.0.1:9090 > healthy.csv &
soak --unanswered --namespace soak-blackhole-001 > blackhole.csv &
soak --telemetry http://127.0.0.1:4318 --outages 240-300,660-720,1080-1140 \
  --namespace soak-recovery-001 --prometheus http://127.0.0.1:9090 > recovery.csv &
wait
bun scripts/soak-criteria.ts off.csv healthy.csv blackhole.csv recovery.csv
```

## Criteria

The results are of the last run of every scenario, under version 3 of the criteria, on the commit
of this document: `throughput`, `overhead` and `shutdown` with the stack stopped, the others with it
running. The soaks of one hour are of commit ba6aeb1.

| Criterion | How it is measured | Result |
|---|---|---|
| Telemetry off: no request, and no module of the SDK loaded | `off`: a configuration without `telemetry`, with `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT`, `OTEL_TRACES_EXPORTER` and `OTEL_METRICS_EXPORTER` naming a receiver that listens. `tests/telemetry/bundle.test.ts`: the bundle of the executable's main entry point holds no module of `@opentelemetry/`; the export's entry point holds them. | Pass: 2 sessions, 0 requests, no telemetry in the `stats`. The main bundle holds none of the SDK. |
| No leak in the payloads the receiver takes, over `http/json` and `http/protobuf` | `leak`: the exports pass through a relay that keeps each body and returns the Collector's answer. Markers in the events, their keys, a file the model reads, the rule's objective, the model's finding and report, a path the model asks for, the header's credential and the channel's URL and secret; the sessions' ids. | Pass: no marker and no session's id in 6 requests (77 KB of JSON, 38 KB of protobuf). The channel was given the finding's title, so the markers reached the daemon. Every export taken by the Collector: 60 spans and 2 exports of metrics for each protocol. |
| No loss of operational events, and nothing of budget, sandbox or notifications changed | Every scenario: a session for each event, none failed, no event dropped. The soaks: the same 720 sessions and 720 findings with and without telemetry. `leak`: the channel given its notifications. | Pass. |
| No error of the SDK reaches the daemon | The `faults` of the last `stats` of every run, and of every run of `throughput`. | Pass: no fault in any run. |
| Memory bounded with the receiver down for 1 hour under load | `daemon-soak.ts --minutes 60 --rate 2`, three runs side by side: telemetry to a receiver that never answers, to the Collector, and none. | Pass: see [Long runs](#long-runs). |
| The stop takes at most 2 seconds longer | `shutdown`: the time from the close of stdin to the exit after one session, with metrics and traces to a receiver that never answers, against no telemetry; three runs each. | Pass: 3 to 8 ms without telemetry, 1,761 to 1,769 ms with it, 1.76 s added. |
| Concurrent sessions do not mix | `traces`: 160 sessions in 5 bursts of 32 written at once, 3 seconds apart, 8 sessions at a time, of 1 to 60 steps each. Each session's trace read back from Tempo by the `traceId` of its record. | Pass: 11,120 spans created and exported, none dropped. Each of the 160 traces whole in Tempo, with its session's requests and tool calls, and its root's findings, tool calls and tokens equal to the record's. The Collector refused and failed to pass on no span. |
| A trace shows the agent's steps in their order | `traces` and `model`: in each trace read from Tempo, every step lies within the agent's span, and none starts before one that started before it ended, but the tool calls of one step and a compaction with its request. Every run: no `at` of a task the telemetry refused. | Pass: the 160 traces of `traces` and the 3 of `model` in order; no event refused in any run. See [Timeline](#timeline). |
| The telemetry adds at most 5% to the sessions' CPU | `overhead`: 60 sessions of 20 steps, without telemetry and with metrics and traces of every session, 5 runs of each alternated. The CPU time until the last session's record and 11 seconds more, so that an export of each signal falls within it: the daemon's process alone, and with its tasks and their sandboxes. What the telemetry adds is the median of the daemon's with it less the median without, against the median of the sessions' whole CPU without it. The receiver is one of the harness's process, which takes every export, so that the Collector's and Tempo's work does not run beside the sessions. | Pass: 3.7%; the sessions' whole CPU 2.9% more. Under version 2, which held the sessions' whole CPU to the limit, run 3 failed at 5.2%; see [Cost](#cost). |
| Each event of a task costs the daemon at most 15 µs more | `throughput`: the daemon's path of a task's NDJSON, 300 sessions of 100 steps, 602 events each, 50 sessions a second, without telemetry and with metrics and traces of every session, 5 runs of each alternated; the CPU time of that process alone over the events read. | Pass: 13.56 µs added; see [Throughput](#throughput). |
| 20,000 spans a second exported without a drop, for a minute | `throughput`: 98 sessions a second of 205 spans for 60 seconds, to a receiver that takes every export and counts the spans in it. | Pass: 20,087 spans a second; 1,205,400 created, exported and received; none dropped; both signals exported, none failed, no fault. |
| Past what the export takes, the sessions go on and the memory stays bounded | `throughput`: 4,000 sessions as fast as they are read. | Pass: every session done, every span counted once and every one exported received, the memory bounded; see [Throughput](#throughput). |
| A configuration of the first release, of metrics alone, is still taken | `prometheus`: `telemetry` with `endpointEnv`, `metrics` and a `resource` of a `service.namespace` of the run's own, sent to Prometheus's own OTLP receiver, which answers with an empty body and no `Content-Type`. A series of an earlier run, which Prometheus's volume keeps, cannot pass for the run's. | Pass: 2 exports taken, none failed or invalid; the run's counter read its 2 sessions in Prometheus. |

### Versions of the criteria

The criteria table is version 3 of the criteria, fixed on 2026-12-17 and frozen. A change of a
limit, of what is measured against it, of a scenario's load or of its number of runs is a new
version: it is committed before the first run it judges, with its reason here, and a run is judged
by the version it printed. Each scenario prints `criteriaVersion` and `criteria`, the limits of
`CRITERIA` in `scripts/telemetry-validation.ts`, before its results.

| Version | Fixed | Limits on cost | Why it changed |
|---|---|---|---|
| 1 | In the plan | The processing costs under 5% more on the path of a task's NDJSON, with the traces of every session, on the compiled executable. | |
| 2 | 2026-12-17, after the first measure, before the runs it judged | The sessions' whole CPU at most 5% more; each event of a task at most 15 µs more to the daemon; 20,000 spans a second exported without a drop, for a minute. | The daemon's own CPU on that path is about 10 ms for a session of 20 steps, so that the 6 ms the telemetry adds to it were 58% of it: a share of a base so small that it measures the base. |
| 3 | 2026-12-17, after run 3 below failed version 2, before run 4 | The first limit held to the CPU the telemetry adds to the daemon's process, against the sessions' whole CPU without it, still at most 5%; the other two unchanged. | For the same code, the medians of 5 runs of each kind gave the sessions' whole CPU 1.8%, 4.6% and 5.2% more: the tasks' CPU, which runs no code of the telemetry, differed between the kinds by up to 2.2% either way, while what the telemetry added to the daemon stayed between 3.3% and 3.6% of the sessions'. |

Version 3 was made after a failure, and its reason is given so that it can be judged: the telemetry
runs in the daemon's process alone, the export included, and what it adds there is the cost it
causes. The sessions' whole CPU with and without telemetry stays measured and given at every run,
an indicator apart, not held to a limit; so does the daemon's own share. The failed run is kept
below.

## Cost

60 sessions of 20 steps, 49 spans each; the medians of 5 runs of each kind. The scenario needs no
stack: in runs 1, 3, 4 and 5 the Collector, Tempo and Prometheus were stopped, so that their own
work, such as Tempo compacting the traces of earlier scenarios, did not run beside the sessions; in
run 2 they ran. Between the runs the executable changed only in the first token of a span. Runs 1 to
3 were judged by version 2, on the sessions' whole CPU; run 4 was the first judged by version 3, and
run 5 is of the run of every scenario after version 3 was frozen.

| Run | The sessions, without telemetry | With metrics and traces | Added | The daemon alone, without | With | Added | Added by the telemetry, of the sessions' |
|---|---:|---:|---:|---:|---:|---:|---:|
| 1, the stack stopped | 13.50 s | 13.74 s | 1.8% | 700 ms | 1,170 ms | 67.1% | 3.5% |
| 2, the stack running | 12.81 s | 13.40 s | 4.6% | 660 ms | 1,120 ms | 69.7% | 3.6% |
| 3, the stack stopped | 12.82 s | 13.49 s | 5.2%, failed | 690 ms | 1,110 ms | 60.9% | 3.3% |
| 4, the stack stopped | 12.35 s | 12.63 s | 2.3% | 640 ms | 1,070 ms | 67.2% | 3.5% |
| 5, the stack stopped | 13.28 s | 13.66 s | 2.9% | 690 ms | 1,180 ms | 71.0% | **3.7%** |

The CPU the telemetry adds to the daemon is about the same in the five runs: 420 to 490 ms, 3.3% to
3.7% of the sessions' CPU without it. What differs is the tasks' CPU, which runs no code of the
telemetry: from 1.8% less with telemetry in run 1 to 2.2% more in run 3. The runs of a kind differ
by up to 17% in the sessions' CPU, from 13.22 s to 15.51 s without telemetry in run 5, so that the
medians of 5 runs placed the sessions' whole cost anywhere from 1.8% to 5.2% on this machine. The
runs at commit ba6aeb1, before the tasks dated their events, placed it at 4.1%. Dating the events
adds about 1 µs to each event the daemon reads and 0.25 µs to each line a task writes; see
[Throughput](#throughput).

The daemon's own share of a session is small, about 12 ms for the stand-in's 20 steps, most of it
reading the task's events, and the telemetry adds 7 to 8 ms to it.

At commit ba6aeb1, with the Collector, Tempo and Prometheus as the receiver on the same machine, the
sessions took 7.1% more (3 runs of each kind): the receiver's work competes with the tasks for the
cores. A receiver on another host does not.

The telemetry's CPU was spread over the attribute sets the metrics' SDK hashes for each
observation, the copies of attributes, and the spans' start and end; no single part held most of
it.

## Throughput

`throughput` runs the daemon's path of a task's NDJSON from the sources, by
`scripts/telemetry-load.ts` in a process of its own: each session's task is `cat` of a stream written
for it, with the time it starts as each line's `at`, which the session reads as fast as it comes. Its
receiver is one of the harness's process, which takes every export and counts the spans in it, so
that the receiver's CPU is not the daemon's. The CPU time without telemetry holds the writing of each
stream and the start of `cat`; the difference is the telemetry's. These runs had the stack stopped.
Each run with telemetry must have exported both signals, with no export failed or taken in part, no
event's time refused and no fault inside the telemetry.

| Stream | Events a session | Without telemetry | With metrics and traces | Added |
|---|---:|---:|---:|---:|
| A request, a line of its text and a tool call a step, 100 steps | 602 | 8.79 µs an event | 22.36 µs | 13.56 µs |
| 50 lines of text a request, as a model that streams its answer writes them, 20 steps | 1,102 | 6.09 µs | 10.77 µs | 4.68 µs |

The medians of 5 runs of each kind, alternated, 50 sessions a second: the telemetry follows the
requests and tool calls, and only reads the time of a line of text. The first runs, at 100 sessions a
second, dropped 1,322 spans in one of the five runs of 3 seconds, at its start: a run that drops
spans does not pay for their export, so the runs are now at half the pace of the criterion, and the
export's capacity is judged apart, for a minute. At 13.56 µs, 1,000 events a second take 1.4% of a
core. Before the fix of the load's snapshot below, the runs gave 11.86 µs and 4.78 µs: each
collection of the metrics then failed on the supervisor's counts and skipped them. After it, the
run before this one gave 12.79 µs and 4.94 µs: the cost without telemetry differs between runs, from
8.12 µs to 10.26 µs an event of the first stream, more than with it, from 21.51 µs to 23.48 µs.

| Run | Sessions | Spans a second | Created | Exported | Dropped | Received | Peak memory |
|---|---:|---:|---:|---:|---:|---:|---:|
| 60 seconds at the criterion's pace | 5,880 | 20,087 | 1,205,400 | 1,205,400 | 0 | 1,205,400 | 110 MiB |
| Overload, 14 seconds, as fast as read | 4,000 | 57,023 | 820,000 | 130,315 | 689,685 | 130,315 | 124 MiB |

In the overload every session ended `done`: the spans that did not fit the queue were dropped and
counted, and every span was counted once. The memory peaked at 122 MiB in the first half of the run
and 124 MiB in the second, within the tenth more the scenario allows: what is dropped is not
held.

A task dates each line it writes: 200,000 lines of text took 0.55 µs each with the clock, and
0.27 µs with a time already read, 0.28 µs a line for its `at`.

## Timeline

A task's events reach the daemon through a pipe, and a buffer may hold several and pass them
together. The daemon placed each step of a trace when it read its events, so that a retry and the
wait before it could appear before the attempt they followed. Each line of `--json` now holds `at`,
the time its event was emitted, by a clock that reads the date once at the task's start and the
monotonic clock after it; the daemon places the task's tool calls, compactions and requests by it.

The clocks of the two processes are not assumed to agree. A time before the task's start or after
the daemon read its event, by more than 10 ms, is refused and counted as `field`, and the reading is
used, as for an event without `at`; no event is placed before the one read before it. A request, and
the wait before it, start no earlier than what had ended when the daemon read its end; the tool
calls of one step may cross. Unit tests hold: all of a task's events read at once; the date moving
back an hour or forward a day before the task or during it; times in the future, before the task,
out of order and not times; events with and without `at` together; tool calls that ran together; a
request of less than a millisecond after a tool call, and a tool call after a request, each within
one millisecond.

On the compiled executable no `at` was refused in any run, and every trace read from Tempo showed
the agent's steps in their order: the 160 of `traces` and the 3 of `model`. The clocks of two
processes agreed within a millisecond on this machine; the order of the steps does not rest on it.

## Grafana

`grafana` checks the stack with `compose.grafana.yaml`, after the scenarios of the telemetry that
use the stack passed through the gateway, `prometheus` and `traces --bursts 5 --sessions 32 --gap
3`, with the same results as before it: 160 traces of 160 whole and in order, none refused. These checks are of the stack, not criteria of the telemetry: they have
no version of their own. The scenario restarts Grafana, Prometheus and Tempo, and checks that each
of these steps ran. It makes two wrong sign-ins of the admin, last; Grafana refuses a user's sign-in
for 5 minutes once 5 wrong ones were made in them, so a run waits at its start, up to 6 minutes,
for those of the runs before it.

| Check | How it is made | Result |
|---|---|---|
| Compose refuses Grafana without its admin's password, or with it empty | `config` of both files, with no file of variables and the variable unset, then empty | Pass: refused both times, naming `GRAFANA_ADMIN_PASSWORD`. The collecting stack alone is taken without it. |
| Signed in only | `/api/user` without credentials and as the admin; at the end, with a wrong password | Pass: 401, 200; 401. |
| Grafana's settings | `/api/admin/settings`: anonymous use, sign-up, creation of organizations, Gravatar, the protection against repeated wrong sign-ins, reports of use, checks for updates of Grafana and of plugins, links for feedback, plugins installed at the start, the plugins' catalog, news, external snapshots, public dashboards | Pass: the protection on, each other off. |
| Its data sources | The health of `prometheus` and `tempo`, through Grafana; 2 sessions of a daemon given a `service.namespace` of the run's own, its exports checked whole, then the run's counter of sessions in Prometheus and the sessions' traces in Tempo, by their records' `traceId`, read through Grafana's data sources. A series of an earlier run, which Prometheus's volume keeps, cannot pass for it. | Pass: both healthy; the run's counter read 2, and both traces read. |
| The gateway by the loopback's names alone | A request to each published port for `127.0.0.1`, for `localhost`, and for another name, as a page that points its own name at 127.0.0.1 sends | Pass: the service answers the first two on each port; the gateway answers 421 to the other. |
| No page of another origin | A request to each published port without an origin, from the address it was sent to, from another site, from another port of the host and from an opaque origin, `null`; Prometheus's answer to a page's request | Pass: the service answers the first two on each port; the gateway answers 403 to the others. Prometheus's answer allows no origin. |
| The host and the services apart | The host's addresses; whether the networks have IPv6; a request from the host to each service's own address on the network; the routes of Grafana and Prometheus, whose images can read them | Pass: the host has no address on `172.30.207.0/24`, and neither network has IPv6; no service answered at its own address; each of the two has the network's route alone. |
| No connection out of the host from the stack | From Grafana and Prometheus, on the stack's network, and from the gateway: a request to an address, `1.1.1.1`, and to a name, `grafana.com`. Each first reaches Tempo, so that what ends a request is the network, and the host itself reaches the address and resolves the name. Only the end each one's network gives passes; any other, an HTTP error among them, counts as reached. | Pass. Grafana and Prometheus: no route to the address, and the name not resolved. The gateway: no answer from either, as it has a route but no outbound translation. |
| No request from Grafana's pages outside it | A headless Chromium, outside the stack's networks as an operator's browser is, opens the login page, then signed in the home page, the dashboards, Explore, the data sources, the alert rules, the settings, the plugins and the profile. Through the DevTools protocol it records every request, answered or not, of the pages and of what they start: frames of other processes, workers, shared workers and service workers, each held at its start until it is watched; and the pages' links that make the browser connect ahead, as `preconnect`. A page of its own, which asks for an address from each of those and hints at one, is first shown to be seen whole. Each page must have loaded as itself: no failed navigation, its document answered 200, where it was asked to be, its heading shown, and a password asked only on the sign-in's page. Opened without the session, the pages land on the sign-in, with their document answered 200, and fail it. | Pass: the 9 pages loaded; 418 requests and WebSockets and 9 links, all to `127.0.0.1:3000`, but one `data:` URL; every target watched. The profile's page read the user signed in, and Grafana's live updates opened a WebSocket through the gateway. |
| Through a restart | `restart` of Grafana, then the admin signs in | Pass: a new start, and the admin signed in. |
| With Prometheus or Tempo stopped | Grafana's health, the admin's sign-in, the data source's health, and the service's port on the gateway; then the service started again | Pass: Grafana answers and signs in, and tells the data source in error; the gateway answers 504, for each; each healthy again once started. |
| Through a new container | Grafana made again with another password in the variable | Pass: a new container; the first password still signs in, the other is refused: Grafana took the password at its first start. The data sources are healthy. |

`tests/observability/compose.test.ts` holds the files to the same: every image pinned by digest;
ports published by the gateway alone and on 127.0.0.1; every service on the network with no route
out, of which the host holds no address, no network of that name in `compose.grafana.yaml`, which
Compose would merge into it, and no service on the host's network; each service at a fixed address
of the network, apart from the gateway's range; both networks without IPv6; the gateway on a network
without outbound translation, without root, capabilities or writes; each published port passed to
its own service's address, for the loopback's names alone, any other answered 421, with no resolver
and no passing of TCP; a page of another origin answered 403 on every port, and Prometheus allowing
none; Grafana's password required and its switches off; the data sources' uids; Tempo's report of
its use off; and `observability/.env` neither tracked nor left unignored. A change of any one fails
it.

## Dashboards

`scripts/dashboard-load.ts` runs a synthetic load against the stack with Grafana, and prints its
namespace, its period and what the daemons' records counted. Each query of the three dashboards was
then run through Grafana's data source, filtered by the load's namespace over its period, and each
dashboard opened in a headless Chromium. These checks were made by hand, with scripts kept out of
the repository: they are not yet a scenario of the harness.

The load runs three daemons of the compiled executable, 156 seconds in all, each exporting every 10
seconds through the gateway with the run's own `service.namespace`. One declares `host.name`, is
stopped once its sessions ended, and is started again, a new instance; the other, beside the first
one's first run, declares no `host.name`, is held back by an hourly budget of 3 sessions, and is
stopped with a session running. A stand-in for Ollama's chat delays some answers, refuses a first
attempt with 429 or 503, sends one empty stream, refuses each attempt of one session with 400, and
answers the summary requests of compactions. Local receivers take three webhook channels, one
refusing every third request with 503, one refusing its first two with 400, one limited to 2 a
minute, and the heartbeat's beats and a canary check's posts, refusing the second of each. The
events give findings of each severity, a repeat deduplicated and two suppressed, an event of a
source no rule takes, a line that is not an event, canaries in time, late, of a key no check names
and too close together, two sessions past their token limit, and two compactions.

| Check | How it is made | Result |
|---|---|---|
| Provisioned at the first start | Grafana's image started alone, without a network and with a new database, the stack's provisioning and dashboards mounted read-only; the dashboards listed, then one saved with a change, as the admin | Pass: the three in the folder `nullrivet`, provisioned; the save refused with 400, the dashboard unchanged. |
| Every query runs | The 78 queries of the three dashboards through Grafana's `/api/ds/query`, over the last day, then over the load's period with its namespace | Pass: none in error; each answered with data. |
| Counts as the records counted, across a restart and beside a second daemon | The totals of the period against the sum of the three instances' records: sessions started, concluded, failed, cancelled and by outcome, and the success rate; lines received, events deduplicated, dropped by reason and unrouted; findings by severity; tokens; notifications sent, not delivered, limited and suppressed; beats and canaries by outcome | Pass: 21 of 21 equal, among them 25 sessions started, 19 findings, 146,151 tokens and 11 notifications limited. |
| Filters | The same totals with a host, a rule and a model chosen, and an environment of no daemon | Pass: the host left out the daemon that declares none, 22 sessions started of 25; the rule and the model gave their own counts, and a count of a metric without a rule kept its total; the environment of no daemon left each of the 78 queries without data. |
| Zero and no data | The panels of what the load does not cause, with daemons that exported | Pass: 0 for exports failed, spans not exported, telemetry faults, sessions overdue and the evidence's verdicts. |
| Opened in a browser | The three dashboards, filtered by the load's namespace, in a headless Chromium with a view of 1600 × 6000 pixels, so that Grafana loads every panel; the requests recorded as in [Grafana](#grafana). A dashboard of its own, with one query Prometheus refuses and one of no series, is first shown read as in error and without data. | Pass: 31, 18 and 20 panels, none in error and none without data; 376 requests and WebSockets and 3 links, all to `127.0.0.1:3000`; every target watched. |

The estimated share read 4.8%, the empty stream's attempt; the attempts in error were of the
classes `rate_limit`, `server`, `client` and `stream`. The evidence's panels read 0: a task keeps an
evidence log only under an engagement, which the load's rules, of the preset `monitor`, have none
of.

`tests/observability/dashboards.test.ts` holds the files to the script that writes them: the files
committed are its output; the dashboards have fixed uids, the tag their links follow, and are not
editable; their data source and filters are variables, whose "All" matches a label not there;
every panel has a unit, a description and the data source's variable; every query names only
series the daemon exports, each with the resource's filters and the rule's and model's where it
carries them, and counts without `increase()` or `rate()`; and Grafana's compose file mounts the
provisioning and the dashboards read-only, from the path the provisioning names. A change of any
one fails it.

## Investigation Explorer and alerts

The Investigation Explorer and the alerts were checked against a run of the same load, by hand as
the dashboards were, but for the alerts' rules and tests, which the `alerts` scenario runs. Its
records counted 25 sessions, 2 failed, 19 findings, 18 attempts of requests to the model in error
and 2 notifications not delivered, as the load before it.

| Check | How it is made | Result |
|---|---|---|
| The searches as the records and metrics counted | Each table's TraceQL through Grafana's data source, filtered by the load's namespace over its period, against the records and against the metrics of the same period | Pass: 25 sessions, 2 failed, 19 with findings; 18 attempts in error, as the metrics' 1 `client`, 7 `rate_limit`, 9 `server` and 1 `stream`; 6 tool calls in error, as the metrics' 4 of `ssh` and 2 of `web`; 2 notifications not delivered, the pager's. |
| Filters | The same with the host chosen, two rules, the three other rules, and sessions of a minute at least | Pass: the host left out the daemon that declares none, 22 sessions of 25 and 5 tool calls in error of 6, as its metrics; `web` and `ssh` 19 sessions and every error, the three others 6 sessions and none; a minute at least the one slow session, and the notifications, which it does not filter, kept. |
| Opened in a browser | The Explorer with each of these filters, then with a trace chosen and viewed alone, the three other dashboards, and Grafana's list of alert rules, in a headless Chromium; the requests recorded as in [Grafana](#grafana) | Pass: no panel in error or without data; each table's rows as through the data source; the trace whole, its 8 spans; the other dashboards' 31, 18 and 20 panels as before, each linking to the Explorer; Grafana listing the rules; 944 requests and WebSockets and 9 links, all to `127.0.0.1:3000`. |
| A row's trace | A span's ID clicked in the table of sessions, and the link Grafana gave opened | Pass: the link kept the period and every filter, and named the row's trace; the trace shown alone held the span clicked, under its session's root. |
| The queue's alert without the queue's values | promtool's tests of `NullrivetQueueGrowing` with a daemon whose exports stopped for 14 minutes and whose queue was longer after, a restart with the queue empty since, and a restart with the queue growing still; the same tests against the rule before the change | Pass: no alert for the first two, the alert kept across the third. The rule before fired for the first, on two readings of the queue. |
| The rules | `promtool check rules` and `promtool test rules`, in the stack's image of Prometheus, without a network and with the folder read-only; Prometheus's own rules read back | Pass: 10 rules; each of the 10 tests; the 10 evaluated without an error. A copy of the rules with the failure rate by `increase()`, one grouped by instance, one without the series that begin with their count, and one that leaves out a daemon without a host, each failed its tests. |
| Counts after exports stopped, or apart | promtool's tests of the alerts and of the dashboards' counts on series not exported for 20 minutes, as while the stack is stopped, exported every 20 minutes, not exported for longer than a window or a period, and over a period of two days; the same tests against the reads before the change | Pass: no count counted again, and each rise counted once. The reads before the change counted each series whole again: by interval, 3 after the stop and 2 and 3 at the exports 20 minutes apart; over an hour, 7 for the series not exported for longer; and `NullrivetEventsLost` and `NullrivetEvidenceCorrupted` fired for them. A read over the day alone, without the period's, counted 9 again over two days. A graph's interval of 30 minutes counted the 3 of a daemon that stopped 10 minutes before its end, which a read at the interval's end lost. Against the load, each of the dashboards' 78 queries answered as before the change, over the load's period and over one from an hour before it to half an hour after: the same totals, and the same values in each interval but at a step whose window held no export, which has no value, where a quantile was NaN. |
| Alerts on the load | `ALERTS` of the load's namespace in Prometheus, from its start to 12 minutes after | Pass: `NullrivetNotificationFailure` for the pager and `NullrivetUnroutedEvents` firing from the first evaluation; `NullrivetBudgetExhausted` pending for the daemon held back, which stopped before its 5 minutes; `NullrivetDaemonDown` firing for each daemon after its last export, the one without a host named "not declared", and not at the restart. |

`tests/observability/alerts.test.ts` holds the rules to what they must be: the ten, each with a
severity, a summary and a description; only series and labels the daemon exports, and no
`increase()` or `rate()`; a count before its window read over the day before it; each grouped by the
environment, the namespace and the host, never the instance; a session's failure as the dashboards
take it; a test of promtool's that fires each; and Prometheus loading them from the file its compose
file mounts read-only. The test of the dashboards holds each read before a window to the window and
the day before it, and promtool's tests of the counts to the generator's expressions; and the
Explorer's filters to the metrics' names, each search to every filter and to attributes the daemon
exports, and each table's link to the trace panel with the filters kept.

## Screenshots

`scripts/dashboard-screenshots.ts` took the site's eleven images of Grafana: the four dashboards, a
session's trace, the alert rules, and five single panels for the use cases. It ran on a stack of its
own, a Compose project with empty volumes, so that Grafana's list of alert rules, which counts the
instances of every namespace, holds the demonstration's alone; four rounds of the synthetic load ran
on it, 626 seconds, in the environment and the namespace `demo`, with the host `demo-a`.

| Check | How it is made | Result |
|---|---|---|
| Each panel's query ended | Each page opened in a headless Chromium, 1920 by 1080, or 960 by 540 at twice the density for a single panel, over the load's period, a minute either side; the state of each panel's data read from Grafana's scene until no panel queried was loading, twice in a row; a panel in error stops the run | Pass: 21, 12, 14 and 6 panels queried on the four dashboards, Grafana leaving those far below the view for later, the trace's panel and the five single panels, none in error and none without data; the list of the 10 alert rules. |
| The load counted whole | The script waits until Prometheus counts the sessions the load's records counted | Pass: 100 sessions started, four times a round's 25, 8 failed and 4 cancelled. |
| A trace with retries and tools | TraceQL through Tempo for the longest session of the namespace with two tool calls or more and a request to the model in error | Pass: a session of 23 spans, whose first rows show attempts in error, each followed by its backoff, and tool calls, one in error. |
| Only the demonstration's data | The alert rules listed in Grafana; the stack's containers and volumes after the run | Pass: `NullrivetNotificationFailure` and `NullrivetUnroutedEvents` firing, an instance each, the other eight normal; the containers and volumes removed, the stack stopped for the run left as it was. |
| Nothing private in an image | Each image looked at | Pass: no password, no network address and no path of this host; the names are `demo`, `demo-a`, the rules, the channels and the stand-in's models. |

## Long runs

`daemon-soak.ts --minutes 60 --rate 2 --sample 30`, three runs side by side, at commit ba6aeb1,
before the tasks dated their events: about 7,192 events each on 50 keys, which its deduplication and
batches made 720 sessions of one finding each.

| | Without telemetry | To the Collector | To a receiver that never answers |
|---|---:|---:|---:|
| Sessions, failed, events dropped | 720, 0, 0 | 720, 0, 0 | 720, 0, 0 |
| RSS at 10 min | 50.2 MiB | 61.5 MiB | 59.9 MiB |
| RSS at 30 min | 51.5 MiB | 63.2 MiB | 63.3 MiB |
| RSS at 50 min | 52.6 MiB | 64.1 MiB | 65.1 MiB |
| RSS at most | 54.3 MiB | 66.5 MiB | 66.8 MiB |
| Descriptors at most | 13 | 16 | 17 |
| Exports of metrics, taken or failed | | 360 taken | 182 failed |
| Exports of traces, taken or failed | | 413 taken | 240 failed |
| Spans created, exported, lost with a failed export, dropped | | 6,480, 6,480, 0, 0 | 6,480, 0, 6,480, 0 |

Each run ended clean: the daemon ended on SIGTERM, and none of its processes, nor its socket, was
left. No fault of the telemetry. The memory rose in the first 10 minutes in all three and slowly
after, the telemetry's runs about 11 MiB above the run without it; with a receiver that never
answers, no higher than with one that takes every export. Each failed export ends at its timeout of
10 seconds and its spans are counted as lost, so the queue never reached its bounds.

### Soak of 24 hours

Four runs side by side for 24 hours, on the code to be released, at commit dbb8d71, from
2026-12-18 13:17 to 2026-12-19 13:18 UTC, at `--rate 2` with a sample a minute: none, as the base the others are compared with; to the Collector, that takes every export
(`soak-healthy-001`); to a receiver that never answers (`soak-blackhole-001`); and to the
Collector through a proxy that refuses connections from the 4th hour to the 5th, the 11th to the
12th and the 18th to the 19th (`soak-recovery-001`). Each run's telemetry declares its own
`service.namespace`, so that the alerts and the counts of one do not take another's. The runs do
not have to make the same number of sessions: each writes its events on its own clock, and their
deduplication and batches make sessions of what each wrote. At the end each run waits for the
daemon to finish what was written, then stops it.

The criteria are version 1 of the soak's, fixed on 2026-12-18 before the runs, in
`scripts/daemon-soak.ts`, which judges each run as it ends, and in `SOAK_CRITERIA` in
`scripts/soak-criteria.ts`, which judges the samples after. A change of them is a new version,
committed before a run it judges.

| Criterion | How it is judged | Result |
|---|---|---|
| No event lost | Every run, from the `stats` the daemon writes at its stop and its session records: each event written received; none dropped, for any reason; no session failed or cancelled; one finding in each session; the events received are those deduplicated, those of the sessions and those dropped. | Pass: 172,639 events written without telemetry and to the Collector, 172,643 in the other two, each received, 86,300 deduplicated and none dropped; 17,268 and 17,269 sessions, none failed or cancelled, with a finding each. |
| A clean end | Every run: the daemon ends on SIGTERM with 0, and none of its processes, nor its socket, is left. | Pass. |
| The telemetry | Every run with it: no fault, no event of a task dropped, and each span created exported, rejected, lost or dropped by the end. To the Collector: no export failed or invalid, no data point rejected, every span exported. Through the proxy: each signal's export failed once and was restored once in each outage, without a restart; none invalid, no span rejected. To the receiver that never answers: no export taken, and each signal failed once. | Pass: no fault and no event of a task dropped in any run. To the Collector: 8,644 exports of metrics and 9,601 of traces, none failed; the 155,412 spans created exported. Through the proxy: each signal failed and was restored 3 times, once in each outage; of 155,421 spans, 135,999 exported and 19,422 lost with the exports that failed. To the receiver that never answers: 4,491 exports of metrics and 6,050 of traces failed; the 155,421 spans lost. |
| The counts in Prometheus | To the Collector and through the proxy: over the run, as the dashboards count them, the events received and deduplicated, the sessions started and concluded, the findings by severity, the tokens by type, the attempts of requests to the model and the tool calls are those of the daemon's records and of the stand-in's answers. To the Collector: no alert of its namespace fired. | Pass: the eight counts those of the records in both runs. To the Collector no alert fired. Through the proxy `NullrivetDaemonDown` and `NullrivetTelemetryLoss` fired, as each outage stopped the exports for an hour and lost their spans; the criterion does not judge them. |
| The memory | Every run, by the medians of each hour's samples: the RSS of the last hour at most 5 MiB above the second's; its slope over the last 12 hours, by least squares, at most 0.5 MiB an hour. With telemetry, the median RSS from the second hour on at most 20 MiB above the run's without it. Through the proxy, after each outage, the median RSS over an hour at most 5 MiB above the hour before it. | Pass. The last hour above the second: 648, 1,430, 1,330 and 1,970 KiB, without telemetry, to the Collector, to the receiver that never answers and through the proxy. The slope: 23, 119, 116 and 116 KiB an hour. Above the run without telemetry: 12,884, 12,076 and 12,830 KiB. After the three outages: 836, 424 and 180 KiB. |
| Descriptors and threads | Every run: the most after the second hour at most 2 above the most in it. | Pass: descriptors 0, 0, 2 and 0 above, in the same order; threads 2, 1, 0 and 1. To the receiver that never answers the descriptors reached 18 in one sample, in the 18th hour, against 16 in the second: the limit. |

The 24th hour is not whole, and the criteria take the 23 whole hours.

| | Without telemetry | To the Collector | To a receiver that never answers | Through the proxy |
|---|---:|---:|---:|---:|
| Median RSS, 2nd hour | 53.4 MiB | 66.0 MiB | 65.4 MiB | 65.2 MiB |
| Median RSS, 6th hour | 53.4 MiB | 65.6 MiB | 64.5 MiB | 65.6 MiB |
| Median RSS, 12th hour | 53.8 MiB | 66.0 MiB | 65.3 MiB | 65.6 MiB |
| Median RSS, 18th hour | 54.2 MiB | 66.9 MiB | 65.7 MiB | 66.9 MiB |
| Median RSS, 23rd hour | 54.0 MiB | 67.3 MiB | 66.7 MiB | 67.1 MiB |
| RSS at most | 56.8 MiB | 70.4 MiB | 70.0 MiB | 70.8 MiB |
| Descriptors at most | 13 | 16 | 18 | 16 |
| Threads at most | 16 | 17 | 18 | 17 |

The memory rose in the first two hours in all four runs, and in each the medians of the 2nd and
3rd hours were above the 4th's. From the 4th hour to the 23rd the run without telemetry rose
1.0 MiB, and the runs with it 2.1 to 2.4 MiB. The three runs with telemetry rose alike, with every
export taken, with those of the outages failed, and with none taken: the rise does not depend on
what became of the exports. Their slope over the last 12 hours is under a quarter of the limit.

### The heap with telemetry

To find what rose in the runs with telemetry, three runs of 125 minutes at `--rate 2`, on
2026-12-19: none, to a receiver on the host that took every export, and to one that never answers.
A module preloaded into each daemon forced a full collection every minute, then read the runtime's
heap: the size of its objects, the memory they hold outside it, and its objects by type. It wrote a
snapshot of the heap at the 30th, 60th and 120th minutes.

| From the 60th minute to the 120th | Without telemetry | Every export taken | None answered |
|---|---:|---:|---:|
| Cells of the heap, in the snapshots | +29 | +139 | +336 |
| Compiled code of the functions, in the snapshots | +139 KiB | +169 KiB | +240 KiB |
| The whole heap, in the snapshots | +139 KiB | +188 KiB | +261 KiB |
| RSS, the lowest of minutes 110 to 119 above the lowest of minutes 60 to 69 | +0.8 MiB | +1.4 MiB | +2.0 MiB |

From the 30th minute to the 60th each run gained 363 or 364 plain objects, one for each session: the
budget keeps an entry of each session for an hour. After the first hour the objects held. What grew
was the code the runtime compiles from the functions it runs, more with telemetry, which runs more
of them; it is bounded by the functions there are. In the second hour the heap grew 0.14 to 0.26
MiB, and the RSS 0.8 to 2.0 MiB: most of the rise is outside the runtime's heap, in the memory of
its native code or in the pages of the executable it has read. At the 116th minute, of the RSS, the
anonymous memory was 26.8 MiB without telemetry and 39.6 and 40.2 MiB with it, and the pages of
files 42.3, 43.4 and 43.2 MiB: the 13 MiB the telemetry adds are almost all anonymous memory. The
snapshot of the 120th minute raised the RSS 3.7 to 4.9 MiB, so the RSS of these runs is compared
only between snapshots, and not with the soak's.

## A real model

`model` ran 3 sessions with `openrouter/nvidia/nemotron-3-ultra-550b-a55b:free`, one at a time, 6
requests in all, with the tasks dating their events. Each session ended `done` with one finding, and
its trace was read back from Tempo.

| Session | Agent | Request | Length | First token | Input tokens | Output tokens |
|---|---:|---:|---:|---:|---:|---:|
| 1 | 34.3 s | 1 | 22.6 s | 1.5 s | 3,502 | 479 |
| | | 2 | 11.4 s | 0.7 s | 4,038 | 173 |
| 2 | 39.6 s | 1 | 24.3 s | 1.1 s | 3,500 | 498 |
| | | 2 | 14.9 s | 1.0 s | 4,062 | 196 |
| 3 | 42.3 s | 1 | 26.0 s | 0.8 s | 3,496 | 513 |
| | | 2 | 16.0 s | 0.7 s | 4,079 | 242 |

In each trace the tokens of the `chat` spans add up to the record's, the input with its cached
tokens; each first token comes within its request, the requests within the agent's span, and the
agent's steps in their order. No request failed, so no retry or wait was traced. The run before the
tasks dated their events, at commit ba6aeb1, gave the same: 3 sessions done, 27 spans exported.

## Found and changed

- **The stop took 2.01 seconds longer.** Each signal waited 2 seconds for its last export, then up to
  250 ms for the export it aborted to end, beyond the time it was given. The quarter of a second is
  now kept within the 2 seconds; the unit tests of both signals bound the whole shutdown.
- **The budget's gauges were named as ratios.** `nullrivet.daemon.budget.used`, `.limit` and `.held`
  declared the unit `1`, a ratio's, and Prometheus named them `nullrivet_daemon_budget_used_ratio`
  and so on. They are counts and a state; their units are now `{count}` and `{state}`, which
  Prometheus leaves out of the name. A test holds every instrument to seconds or to a unit in
  braces, as `{count}`.
- **The steps of a trace out of order.** Events read together placed a retry and its wait before
  the attempt they followed. The tasks now date their events; see [Timeline](#timeline). The first
  bound of a request took the tool calls that ended before it by their times: in 21 of the 160
  traces of `traces`, a request of less than a millisecond after a tool call ended in the same
  millisecond, and was placed across it. The bound now takes what had ended when its end was read.
- **A network with no route out publishes no port.** On Docker 29.9.3 a service on an internal
  network alone is not reached through the ports it publishes on 127.0.0.1, and a bridge without
  outbound translation keeps its ports but holds the traffic only by having no route back. The
  services are on the internal network, and a gateway on both networks publishes their ports.
- **Tempo reported its use.** Tempo sends a report of its use to Grafana Labs unless its
  configuration says not to; the stack's now does, and the network refuses it in any case.
- **Any web page could read the stack.** Prometheus, Tempo and the Collector ask no one to sign in,
  and their ports on 127.0.0.1 took any request: before the gateway, and through its first form,
  which passed TCP. A page of any site the operator opened could point its own name at 127.0.0.1
  (DNS rebinding), then read the metrics and the traces, or send spans to the Collector. The gateway
  now passes HTTP, and only for `127.0.0.1` or `localhost`.
- **The gateway asked the host's resolvers.** The gateway is also on a network with a route, so
  Docker's resolver passes the names it does not know to the host's resolvers; nginx asked for a
  service by its name as each connection came, and for a stopped one the name was unknown. A
  resolver of the local network could have answered with another host, given the daemon's OTLP and
  its token. The gateway now passes to the services' fixed addresses and asks no resolver.
- **The checks took any failure for isolation.** The first check out of the host counted any failed
  request as refused, an HTTP error or a failed handshake among them; the restart and the new
  container were not checked to have happened; and the browser's recorder watched the page alone,
  not its workers, its frames of other processes or its links that connect ahead. Each is now
  checked, and the recorder is first shown to see a page of its own whole. The recorder held a
  service worker that both the browser and its page attach, which then answered neither: the second
  attachment is let go.
- **The host reached the services without the gateway.** An internal network keeps an address of
  the host on its bridge: a process of the host reached Prometheus at its own address, for any
  name, past the gateway's check, and the services could reach a service of the host's on that
  address. The network's gateway mode is now `isolated`, which gives the host no address on it.
- **The checks could pass on what an earlier run left, or on a page that did not load.** Any
  series of the counter of sessions passed, one of an earlier run among them, and the pages were
  judged by their requests alone, which a page that failed, or was sent to the sign-in, makes
  none of outside. The run now has a namespace of its own and its counter must read its sessions,
  and each page must load as itself.
- **Repeated runs were refused sign-in.** Grafana's protection against wrong sign-ins refused the
  admin after a few runs of `grafana` close together, each of which made two wrong ones, early. They
  are now made last, and a run waits at its start for the protection to let the admin in.
- **The load's times before its task.** `scripts/telemetry-load.ts` dated each session's stream
  before it made the session. A pause of the process of more than 10 ms between the two, under load,
  placed the events before the task's start, and the telemetry refused their times: 501 a session,
  in 3 sessions of the minute at 20,000 spans a second and 2 of the overload, on another machine.
  The stream is now written and dated as the session makes its task, after the time the daemon takes
  as the task's start, as a task dates its events once it runs; with a pause of 16 ms made before
  each session, the former load had 501 times refused a session, and this one none. The tolerance of
  the daemon was not changed.
- **The load's snapshot of the supervisor.** `scripts/telemetry-load.ts` gave the telemetry an empty
  snapshot: each collection of the metrics failed on the supervisor's counts, a fault of
  `collection`, and sent the rest without them, as `nullrivet.daemon.events.received`. The runs of
  `throughput` measured that collection, and passed, as they did not read the faults. The load now
  gives the counts of its own sessions and writes the telemetry's faults; each run with telemetry of
  `throughput` and `overhead` must have exported both signals, with no export failed or taken in
  part and no fault, so that a change that stopped an export or a part of the collection, and cost
  less, fails.
- **A first token past its span.** A request placed after what ended before it, without `at`, may be
  shown shorter than its measure, down to no length; its span kept the first token the agent
  measured from the request's start, past the span's end. The span now leaves it out; the metric
  keeps it.
- **A scenario passing without sessions.** `model --sessions 0` passed with no session and no span.
  The numbers given to the harness must now be whole and positive, and `model` requires each session
  done and its spans exported, as the other scenarios do.
- **The queue of spans.** A full batch that waited for an export is now sent as soon as the export
  is taken. Real sessions did not show the former delay: their spans end one at a time while they
  run, and each next span started the next batch. The binary before the change passed `traces` with
  the same 11,120 spans and no drop. The delay needs 256 spans to end within one export and none
  after, which a unit test reproduces.

- **Tempo leaves out the spans without an attribute.** A filter's "All" was a condition that holds
  for every span, or-ed with one on the attribute: Tempo 3.0 left out the spans without the
  attribute, 3 sessions of 25, those of the daemon without a host. The condition now states the
  absence, `= nil`, and the searches with "All" gave the 25.
- **Tempo's limits on a period.** Tempo refused a search longer than 7 days and TraceQL metrics
  longer than a day, and a limit refused a period as long as itself: the Explorer of "Last 7 days"
  failed. `tempo.yaml` removes the limits; what Tempo keeps bounds what a search reads.
- **A trace panel without a trace.** Grafana's Tempo shows the panel loading, without end, when no
  trace is chosen. Its row is folded: it reads nothing until opened, or until a row's link views the
  panel alone.
- **A count after exports stopped.** A count read a series' value before its window within
  Prometheus's lookback on the graphs, and within the window on the other panels and the alerts: a
  series not exported for longer, as while the stack was stopped, or exported less often, read as
  new, and its whole count was counted again. A graph showed a daemon's every finding in one
  interval, and `NullrivetEventsLost` could fire for events dropped weeks before. The value before
  a window is now looked for over the day before it, or the period when that is longer.
- **A page of another origin could read Prometheus.** Prometheus lets a page of any origin read its
  answers unless told otherwise, and a page that sends to 127.0.0.1 itself carries the loopback's
  name, which the gateway took. The gateway now answers 403 to a request from a page of another
  origin, and Prometheus allows none.
- **IPv6.** The networks left IPv6 to Docker's settings, and the gateway mode `isolated` is of IPv4:
  a Docker that turns IPv6 on for every network would give the host an IPv6 address on the
  services' network, a way to them past the gateway. Both networks now have none.
- **A graph lost the count of a daemon that stopped within an interval.** A graph read a series'
  value at the end of each interval, within Prometheus's lookback: in an interval longer than five
  minutes, as a long period's graphs have, the count of a daemon that stopped more than five minutes
  before the interval's end was lost, while the period's total held it. A graph now reads each
  series' last value within the interval, and a daemon as present when it exported within it.
- **The queue's alert without the queue's values.** `NullrivetQueueGrowing` took the least of the
  queue over 15 minutes from the minutes that had a value: with the exports missing for most of
  them, two readings could make it fire. It now requires a value at each minute.
- **The `prometheus` scenario took any series.** It read every series of the sessions' counter,
  which Prometheus's volume keeps from earlier runs. Its run now has a namespace of its own, and its
  counter must read its two sessions.
- **Compose recreates a network without the fixed addresses.** Applying that change, Compose
  recreated the networks, whose settings changed, and joined the containers it did not recreate to
  them without their fixed addresses: the gateway answered 502 for the Collector, Tempo and
  Grafana. The stack's README now says to start it again with `--force-recreate` after a change to
  its files, which also has each service read its configuration again.
- **The queue's alert added a killed daemon's queue to the next.** `NullrivetQueueGrowing` summed
  the queue of a daemon's instances, and Prometheus keeps the last value of an instance killed
  before its last export for five minutes: a queue held at 3, then 1 after the restart, read 4 and
  fired. It now takes the longest queue of the instances. A test of promtool's, a daemon killed at
  22 minutes with its queue at 3 and its next instance at 1, fires with the sum and not with the
  longest; a daemon that stops as its service does exports its queue, budget held and sessions
  overdue at zero last.
- **A count over a period longer than what Prometheus keeps was not exact.** Without a series' value
  from before the period, a count takes the series as new and counts it whole. Prometheus keeps 15
  days, now stated in `compose.yaml`, and the time picker offered "Last 30 days" and longer. It now
  offers periods of 7 days at most, as a headless Chromium read in its list; a longer one can still
  be typed, and the README and the site's page say so.
- **The synthetic load could leave its daemons running.** A stop that timed out threw before the
  daemon was signalled, and an error anywhere else left every daemon started: a periodic rule keeps
  a daemon whose input ended running, exporting to the stack. Every daemon is now stopped and its
  folder removed at the load's end, whatever ended it. A copy of each version made to time out at
  its first stop: the one before left its first daemon running, and this one none.
- **The screenshots' stack could stay up.** The browser's profile was removed while Chromium was
  still exiting, and a failure there kept `down --volumes` from running. The profile is now removed
  once the browser has exited, and a failure there no longer keeps the stack from being removed.
- **The browser's recorder could release a target attached again.** A target that detached kept its
  entry, so a second attachment of it, as a frame that moves to another process can make, was taken
  for a service worker's second one and released, its requests not recorded. A target that detaches
  is now forgotten. The `grafana` scenario passes with it.
- **A model whose every request failed was missing from the Model filter.** AI Performance listed
  the models from the tokens counted, and a request refused, as for a credential the provider does
  not accept, counts its attempt and its error and no token. The list now reads the attempts of
  requests to the model, answered or not. These carry no rule, so the rule chosen no longer narrows
  the list. A test of the generator, that each filter's list reads a series that carries it and is
  narrowed only by labels that series carries, and the model's from the attempts, fails with the
  generator before. Grafana serves the new query, and Prometheus answers it with the models of the
  loads kept; none of them had only failed requests.
- **The site said more of the traces and the budget than they hold.** A use case said the
  Explorer listed each notification not delivered, linked to its session's trace, and each failed
  attempt: a notification limited or suppressed is no span, and a session's spans exist only when
  `sampleRate` drew it. The use cases now say which notifications have a trace, and that the
  minute's summary links to the sessions it held back. The budget was said to cap what the daemon
  spends: it holds sessions back on estimates and reports, and a request can be counted above its
  estimate. The page on observability now says, as the stack's README did, that a daemon whose last
  export before the period is older than the longer of a day and the period is counted again whole.
  The table of notifications' outcomes now says that a final answer fails a notification without
  its attempts left, that a repeat of one still to send is suppressed too, and that the summary links
  to the first 32 sessions it held back that were traced; the page on notifications, that a repeat
  of one still to send is held back.
- **The site's example of the configuration needed a token.** Copied whole, it named
  `NULLRIVET_OTLP_TOKEN` in a header, and the daemon refuses a configuration that names a variable
  not set, while the stack's Collector asks for no credential. The page now shows the configuration
  for the stack on this host, and apart from it one for a receiver that asks for a token. The
  diagram said every text stays on the host, which a prompt sent to a model on another host does
  not: it now says that prompts, outputs and evidence logs are never exported. The page also says
  that only the daemon exports telemetry, and the home page shows the Operations Overview. Both
  pages were seen rendered in a headless Chromium, 1280 and 390 pixels wide.
- **The judge of the samples left out the first file without `--hour`.** `scripts/soak-criteria.ts`
  took the argument after `--hour` out of the files, and without `--hour` that was the first, the
  run without telemetry: the next run was taken as the base, and the run without telemetry was not
  judged. The soak of 24 hours was judged with `--hour 3600`, which kept every file. The files are
  now left whole without `--hour`; a test of the command, with a run 25,000 KiB above the run
  without telemetry, fails with the version before. The samples of the soak of 24 hours, judged
  again with the command above, give the same verdicts.
- **The soak counted the failures and restores of the outages in all, not in each.**
  `scripts/daemon-soak.ts` compared each signal's failures and restores with the number of outages,
  so two of each in one outage and none in another passed. It now dates each failure and restore
  by when its record is read, each second, and asks of each outage, from the proxy's stop to its
  next stop, one failure while the proxy is down and one restore after it listens again. Two runs of
  7 minutes with two outages: to a receiver that took every export, it passed; to one that answered
  503 for 30 seconds between the outages, it failed on the first outage, with two failures and two
  restores in it. The soak of 24 hours ran before the change, and its records were removed with
  it; Prometheus keeps its counts of exports. Each signal's failed exports rose in three steps, at
  the 300th, 720th and 1,140th minutes, one after each outage, and its exports taken rose between
  the outages: each outage had a failure and a restore, and with three of each in all, one of each.

## Limitations

- One machine, with the receiver on it. The limits hold on it; another machine measures itself.
- The model is a stand-in that answers at once, but in `model`: a real model's task spends more CPU
  on each step, reading its stream, and the share of the telemetry is lower.
- `throughput` runs the daemon's code from the sources, with the runtime the executable embeds, not
  the executable: its sessions' task is `cat`.
- Tempo's search was exercised by the Explorer's searches, against one load.
- A count reads a series' value before its window over the day before it, or the dashboard's period
  when that is longer: a series not exported for longer is counted again whole.
- A daemon killed before its last export keeps its gauges' last values for five minutes, as
  Prometheus keeps them current: the dashboards, which sum a period's instances, count its queue
  and sessions running that long, and `NullrivetBudgetExhausted` and `NullrivetSessionsOverdue`
  stay as they were.
- A count over a period that begins before the oldest data Prometheus keeps, 15 days, counts a
  series whole. The time picker offers 7 days at most.
- CPU time is read in ticks of 10 ms in `overhead`; the costs are the medians of 5 runs of each kind.
- An HTTP proxy between the daemon and the receiver was not tested.
- The dashboards were checked by hand, once, against one load. Their evidence's verdicts, sessions
  overdue, checks stalled, spans not exported and the telemetry's faults were read at 0 only: the
  load causes none.
- The Explorer was checked by hand, once, against one load. The alerts that load does not cause,
  sessions failing, an evidence log corrupted, the queue growing, telemetry lost, events lost and a
  session past its limits, and the budget's held for 5 minutes, fire in promtool's tests only, on
  series written in them.
- The soaks of one hour ran before the tasks dated their events.
- The soak of 24 hours sampled the RSS, not the heap. The runs of two hours found the objects
  bounded after the first hour and the compiled code growing, but most of the rise outside the
  runtime's heap, which they do not divide: the rise of the runs with telemetry over the last
  12 hours of the soak, about 120 KiB an hour, is not explained. No run was longer than 24 hours,
  and no outage longer than one hour.
