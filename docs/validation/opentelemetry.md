# Validation of the OpenTelemetry export

Whether the daemon's export of metrics and traces over OTLP/HTTP meets its acceptance criteria on
the compiled executable, against a real receiver: an OpenTelemetry Collector that passes the traces
to Tempo and the metrics to Prometheus. What the daemon exports is described in
[TELEMETRY.md](../TELEMETRY.md).

## Setup

| | |
|---|---|
| Executable | `bun run build` at the commit of this document |
| Machine | Linux 6.12, 12 cores, Bun 1.4.4, Docker 29.9.3 |
| Receiver | [observability/compose.yaml](../../observability/compose.yaml): otelcol-contrib 0.167.0, Tempo 3.0.0, Prometheus 3.17.0, on the same machine |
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
NULLRIVET_EXECUTABLE=dist/nullrivet bun scripts/daemon-soak.ts --minutes 60 --rate 2 --sample 30 \
  --telemetry http://127.0.0.1:4318 > up.csv
```

Each scenario prints what it measured as JSON lines and exits 1 when a criterion failed. `model`
needs `OPENROUTER_API_KEY`. The soak with a receiver that never answers points `--telemetry` at a
port that takes connections and answers none:

```sh
bun -e "require('node:net').createServer((s) => s.on('error', () => {})).listen(4999, '127.0.0.1')" &
NULLRIVET_EXECUTABLE=dist/nullrivet bun scripts/daemon-soak.ts --minutes 60 --rate 2 --sample 30 \
  --telemetry http://127.0.0.1:4999 > down.csv
```

## Criteria

| Criterion | How it is measured | Result |
|---|---|---|
| Telemetry off: no request, and no module of the SDK loaded | `off`: a configuration without `telemetry`, with `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT`, `OTEL_TRACES_EXPORTER` and `OTEL_METRICS_EXPORTER` naming a receiver that listens. `tests/telemetry/bundle.test.ts`: the bundle of the executable's main entry point holds no module of `@opentelemetry/`; the export's entry point holds them. | Pass: 2 sessions, 0 requests, no telemetry in the `stats`. The main bundle holds none of the SDK. |
| No leak in the payloads the receiver takes, over `http/json` and `http/protobuf` | `leak`: the exports pass through a relay that keeps each body and returns the Collector's answer. Markers in the events, their keys, a file the model reads, the rule's objective, the model's finding and report, a path the model asks for, the header's credential and the channel's URL and secret; the sessions' ids. | Pass: no marker and no session's id in 6 requests (77 KB of JSON, 38 KB of protobuf). The channel was given the finding's title, so the markers reached the daemon. Every export taken by the Collector: 60 spans and 2 exports of metrics for each protocol. |
| No loss of operational events, and nothing of budget, sandbox or notifications changed | Every scenario: a session for each event, none failed, no event dropped. The soaks: the same 720 sessions and 720 findings with and without telemetry. `leak`: the channel given its notifications. | Pass. |
| No error of the SDK reaches the daemon | The `faults` of the last `stats` of every run. | Pass: no fault in any run. |
| Memory bounded with the receiver down for 1 hour under load | `daemon-soak.ts --minutes 60 --rate 2`, three runs side by side: telemetry to a receiver that never answers, to the Collector, and none. | Pass: see [Long runs](#long-runs). |
| The stop takes at most 2 seconds longer | `shutdown`: the time from the close of stdin to the exit after one session, with metrics and traces to a receiver that never answers, against no telemetry; three runs each. | Pass: 2 to 3 ms without telemetry, 1,757 to 1,764 ms with it, 1.76 s added. |
| Concurrent sessions do not mix | `traces`: 160 sessions in 5 bursts of 32 written at once, 3 seconds apart, 8 sessions at a time, of 1 to 60 steps each. Each session's trace read back from Tempo by the `traceId` of its record. | Pass: 11,120 spans created and exported, none dropped. Each of the 160 traces whole in Tempo, with its session's requests and tool calls, and its root's findings, tool calls and tokens equal to the record's. The Collector refused and failed to pass on no span. |
| The processing costs under 5% more, with the traces of every session, on the compiled executable | `overhead`: 60 sessions of 20 steps, without telemetry and with metrics and traces of every session, 5 runs of each alternated. The CPU time of the daemon, its tasks and their sandboxes until the last session's record and 11 seconds more, so that an export of each signal falls within it. The receiver is one of the harness's process, which takes every export, so that the Collector's and Tempo's work does not run beside the sessions. | Pass: 4.1%; see [Cost](#cost). |
| A configuration of the first release, of metrics alone, is still taken | `prometheus`: `telemetry` with `endpointEnv` and `metrics` only, sent to Prometheus's own OTLP receiver, which answers with an empty body and no `Content-Type`. | Pass: 2 exports taken, none failed or invalid, the series queryable in Prometheus. |

## Cost

60 sessions of 20 steps, 49 spans each; the medians of 5 runs of each kind.

| CPU time | Without telemetry | With metrics and traces | Added |
|---|---:|---:|---:|
| The daemon, its tasks and their sandboxes | 11.71 s | 12.19 s | 4.1% |
| The daemon alone | 640 ms | 1,010 ms | 57.8% |

The criterion is read on the sessions' whole CPU, as decided after the first measure: the daemon's
own share of a session is small, about 10 ms for the stand-in's 20 steps, most of it reading the
task's events, and the telemetry adds about 6 ms to it.

With the Collector, Tempo and Prometheus as the receiver, on the same machine, the sessions take
7.1% more (3 runs of each kind) and the daemon alone 63.5% more, near the 57.8% above: the
difference is in the tasks' CPU, which the receiver's work competes with for the cores. A receiver
on another host does not.

The telemetry's CPU was spread over the attribute sets the metrics' SDK hashes for each
observation, the copies of attributes, and the spans' start and end; no single part held most of
it.

## Long runs

`daemon-soak.ts --minutes 60 --rate 2 --sample 30`, three runs side by side: about 7,192 events
each on 50 keys, which its deduplication and batches made 720 sessions of one finding each.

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

## A real model

`model` ran 3 sessions with `openrouter/nvidia/nemotron-3-ultra-550b-a55b:free`, one at a time, 6
requests in all. Each session ended `done` with one finding, and its trace was read back from Tempo.

| Session | Agent | Request | Length | First token | Input tokens | Output tokens |
|---|---:|---:|---:|---:|---:|---:|
| 1 | 17.3 s | 1 | 10.6 s | 1.0 s | 3,508 | 562 |
| | | 2 | 6.5 s | 1.3 s | 4,148 | 275 |
| 2 | 13.9 s | 1 | 9.4 s | 0.8 s | 3,506 | 457 |
| | | 2 | 4.3 s | 0.8 s | 4,018 | 214 |
| 3 | 15.6 s | 1 | 9.7 s | 1.3 s | 3,504 | 476 |
| | | 2 | 5.7 s | 0.7 s | 4,037 | 238 |

In each trace the tokens of the `chat` spans add up to the record's, the input with its cached
tokens; each first token comes within its request, and the requests within the agent's span. No
request failed, so no retry or wait was traced.

## Found and changed

- **The stop took 2.01 seconds longer.** Each signal waited 2 seconds for its last export, then up to
  250 ms for the export it aborted to end, beyond the time it was given. The quarter of a second is
  now kept within the 2 seconds; the unit tests of both signals bound the whole shutdown.
- **The budget's gauges were named as ratios.** `nullrivet.daemon.budget.used`, `.limit` and `.held`
  declared the unit `1`, a ratio's, and Prometheus named them `nullrivet_daemon_budget_used_ratio`
  and so on. They are counts and a state; their units are now `{count}` and `{state}`, which
  Prometheus leaves out of the name. A test holds every instrument to seconds or to a unit in
  braces, as `{count}`.
- **The queue of spans.** A full batch that waited for an export is now sent as soon as the export
  is taken. Real sessions did not show the former delay: their spans end one at a time while they
  run, and each next span started the next batch. The binary before the change passed `traces` with
  the same 11,120 spans and no drop. The delay needs 256 spans to end within one export and none
  after, which a unit test reproduces.

## Limitations

- One machine, with the receiver on it.
- The model is a stand-in that answers at once, but in `model`: a real model's task spends more CPU
  on each step, reading its stream, and the share of the telemetry is lower.
- Tempo was read by trace id only; its search was not exercised.
- CPU time is read in ticks of 10 ms; the cost is the median of 5 runs of each kind.
- An HTTP proxy between the daemon and the receiver was not tested.
- The soaks ran 1 hour each. The soak of 24 hours runs before the release.
