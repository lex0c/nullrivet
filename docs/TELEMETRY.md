# Telemetry

With `telemetry`, the [daemon](DAEMON.md) exports metrics of its own work, and traces of its
sessions, over OTLP/HTTP to a receiver the operator runs, such as an OpenTelemetry Collector.
Without the block nothing is exported, and nothing is ever sent to the maintainers. The daemon is
the only exporter: its tasks, the interactive session and `--unattended` run alone export nothing,
and the daemon builds its metrics and its traces from its own counts and from the session records
it already reads.

The metrics and the traces hold counts, durations and names from the configuration. Nothing a
task, a model or an event wrote is exported: not a finding's text, not the model's report, not an
event's line, a tool's arguments, a command, a path or an error message of a task.

## Configuration

```json
"telemetry": {
  "endpointEnv": "NULLRIVET_OTLP_ENDPOINT",
  "protocol": "http/protobuf",
  "timeoutSeconds": 10,
  "headers": {
    "Authorization": { "scheme": "Bearer", "valueEnv": "NULLRIVET_OTLP_TOKEN" }
  },
  "metrics": { "intervalSeconds": 60 },
  "traces": { "sampleRate": 1 },
  "resource": {
    "service.namespace": "secops",
    "deployment.environment.name": "production",
    "host.name": "vm-prod-01"
  }
}
```

| Field | Rule |
|---|---|
| `endpointEnv` | Required. The variable that holds the receiver's base URL, as `https://otel.example:4318`; the daemon sends to `<URL>/v1/metrics` and `<URL>/v1/traces`. It follows the rules of a channel's URL: `https://`, or `http://` of this host and not taken by a proxy, without a user, a password, a query or a fragment, even an empty one (a `?` or a `#` at the end). It is held as a credential, since some receivers take one in the path: a variable the tasks get is refused, an error never holds it, and its value is taken out of every text the daemon writes. |
| `protocol` | `http/protobuf` (default) or `http/json`. |
| `timeoutSeconds` | 1 to 60, 10 by default: the time of one export, its attempts included. |
| `headers` | Up to 8 headers sent with every request. Each is `valueEnv`, required, the variable that holds its value, and `scheme`, optional, written before it with a space, as `Bearer`. The value must be printable, without spaces, and a variable the tasks get, or a rule's MCP file names, is refused. The headers the transport sets (`Host`, `Content-Type`, `Content-Length`, `Content-Encoding`, `Transfer-Encoding`, `Connection`, `Keep-Alive`, `Upgrade`, `TE`, `Trailer`, `Expect`, `Proxy-Authorization`, `Proxy-Connection`) are refused, and so is a name given twice in different cases. |
| `metrics` | `intervalSeconds`, 10 to 3,600, 60 by default and at least `timeoutSeconds`: how often the metrics are exported. One of `metrics` and `traces` is required, and both may be given. |
| `traces` | `sampleRate`, a number above 0 and at most 1, 1 by default: the share of the sessions traced, drawn at each session's start. The metrics count every session, whatever the rate. To trace none, leave the block out. |
| `resource` | Optional attributes of the resource: `service.namespace`, `deployment.environment.name` and `host.name`, each printable text of at most 255 characters. Any other key is refused. |

The daemon sets `service.name` to `nullrivet`, `service.version` to its version, and
`service.instance.id` to a random UUID at each start, which tells apart two daemons and two runs of
one. It reads nothing of the host: no host name, address or process attribute is added unless the
operator declares it in `resource`.

`--check` says what the configuration exports: how often the metrics, and the share of the sessions
traced.

**The `OTEL_*` variables are not read.** The endpoint, the headers, the protocol, the timeout, the
interval, the temporality, the sampling, the limits of the spans and the resource come from the
configuration and the daemon alone: `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS`,
`OTEL_RESOURCE_ATTRIBUTES`, `OTEL_TRACES_SAMPLER`, `OTEL_BSP_MAX_QUEUE_SIZE`,
`OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT`, `OTEL_SDK_DISABLED` and the rest change nothing. A variable
of the environment would otherwise send the metrics or the traces, or add headers to them, where
the configuration does not say. The daemon gives its
tasks none of these variables, nor those the block names.

## Metrics

Counters are cumulative from the daemon's start: a restart begins them again, with a new
`service.instance.id`. Gauges are the value when the metrics are collected. Durations are in
seconds.

| Name | Type | Attributes | What it counts |
|---|---|---|---|
| `nullrivet.daemon.events.received` | Counter | | Lines read on the inputs, events or not. |
| `nullrivet.daemon.events.deduplicated` | Counter | | Events taken as repeats of one taken before. |
| `nullrivet.daemon.events.dropped` | Counter | `nullrivet.reason` | Events dropped: `invalid`, `unrouted`, `queue`, `window`, `stopped`, `memory`, `unrecorded`, as `events.dropped` in the records. |
| `nullrivet.daemon.sessions.started` | Counter | | Sessions started. |
| `nullrivet.daemon.sessions.failed` | Counter | | Sessions that failed. |
| `nullrivet.daemon.sessions.cancelled` | Counter | | Sessions cancelled by a drain. |
| `nullrivet.daemon.periodic.skipped` | Counter | | Runs of a periodic rule passed over. |
| `nullrivet.daemon.sessions.running` | Gauge | | Sessions running. |
| `nullrivet.daemon.sessions.overdue` | Gauge | | Sessions running past every limit they hold. |
| `nullrivet.daemon.queue.depth` | Gauge | | Batches waiting for a session. |
| `nullrivet.daemon.checks.stalled` | Gauge | | Rules whose checks before a session did not end in time and still run. |
| `nullrivet.daemon.budget.used` | Gauge | `nullrivet.budget.resource` | What the hourly budget counts in the last hour; it falls as entries leave the hour. |
| `nullrivet.daemon.budget.limit` | Gauge | `nullrivet.budget.resource` | The budget's limits. |
| `nullrivet.daemon.budget.held` | Gauge | | 1 while the budget holds back a batch that could start. |
| `nullrivet.daemon.notifications` | Counter | `nullrivet.channel`, `nullrivet.outcome` | Notifications given to each channel: `sent`, `failed`, `dropped`, `limited`, `suppressed`. |
| `nullrivet.daemon.heartbeat.beats` | Counter | `nullrivet.outcome` | Beats due: `sent`, `failed`, `withheld`. |
| `nullrivet.daemon.canaries` | Counter | `nullrivet.outcome` | Canaries: `received`, `sent`, `failed`, `limited`, `refused`, `unknown`, all checks together. |
| `nullrivet.daemon.socket.connections` | Gauge | | Connections open on the socket. |
| `nullrivet.daemon.socket.rejected` | Counter | `nullrivet.reason` | Connections `refused`, or `evicted` for a new one. |
| `nullrivet.daemon.session.duration` | Histogram | `nullrivet.rule`, `nullrivet.preset`, `nullrivet.outcome` | From the start of a session to its record, its checks and verifier included. |
| `nullrivet.daemon.queue.wait` | Histogram | `nullrivet.rule` | From the close of a batch to the start of its session, a wait for the budget included. |
| `nullrivet.daemon.alert.delivery.duration` | Histogram | `nullrivet.channel`, `nullrivet.notification.type` | From the first event of a batch, as the daemon read it, to a channel's taking a notification of its session, retries included. |
| `nullrivet.daemon.tokens` | Counter | `nullrivet.rule`, `nullrivet.model`, `nullrivet.token.type` | Tokens of the sessions' usage events, as in their records, estimated ones included. |
| `nullrivet.daemon.tokens.estimated` | Counter | `nullrivet.rule`, `nullrivet.model` | Of those, the tokens counted at estimates, for requests the provider reported no usage of. Not to be added to `nullrivet.daemon.tokens`. |
| `nullrivet.daemon.findings` | Counter | `nullrivet.rule`, `nullrivet.severity` | Findings the sessions recorded. |
| `nullrivet.daemon.evidence.verifications` | Counter | `nullrivet.rule`, `nullrivet.verdict` | What the daemon's verifier found of the sessions' evidence logs. |
| `nullrivet.daemon.tool.calls` | Counter | `nullrivet.rule`, `nullrivet.tool`, `nullrivet.outcome`, `error.type` | The sessions' tool calls: `ok`, `error`, or `cancelled` for one still running when its task ended; `error.type` with an error. See [Tool calls and compactions](#tool-calls-and-compactions). |
| `nullrivet.daemon.tool.duration` | Histogram | `nullrivet.tool`, `nullrivet.outcome` | From a tool call's start to its end, as the daemon read its task's events. |
| `nullrivet.daemon.context.compactions` | Counter | `nullrivet.rule`, `nullrivet.compaction.reason`, `nullrivet.compaction.strategy`, `nullrivet.outcome` | The compactions of the sessions' contexts: `ok`, or `cancelled` for one under way when its task ended, which has no strategy. |
| `nullrivet.daemon.task.startup` | Histogram | `nullrivet.rule` | From the start of a task's process to its agent's: the start of its sandbox or VM. |
| `nullrivet.daemon.model.duration` | Histogram | `nullrivet.model`, `nullrivet.outcome`, `error.type` | Each attempt of a request to the model, from its start to its end, as the task measured it: `ok`, `error`, or `cancelled` for one stopped by an interrupt or a limit, or still running when its task ended. See [Requests to the model](#requests-to-the-model). |
| `nullrivet.daemon.model.tokens` | Histogram | `nullrivet.model`, `nullrivet.token.type`, `nullrivet.token.source` | The tokens of each attempt, one observation for each type and source: what the provider `reported`, and apart what the agent `estimated` for a response the provider did not report whole. A type of no token is not observed. |
| `nullrivet.daemon.model.time_to_first_token` | Histogram | `nullrivet.model` | From an attempt's start to the first text, reasoning or tool call of its response; a chunk of metadata alone does not count. |
| `nullrivet.daemon.model.retries` | Counter | `nullrivet.model` | Attempts that sent a request again after one that failed. |
| `nullrivet.daemon.model.backoff.duration` | Histogram | `nullrivet.model` | The wait before a retry, after the attempt it repeats. |
| `nullrivet.telemetry.exports` | Counter | `nullrivet.signal`, `nullrivet.outcome` | Exports `exported`, `failed`, and `invalid`: answered with what is not an OTLP response. |
| `nullrivet.telemetry.export.duration` | Histogram | `nullrivet.signal`, `nullrivet.outcome` | How long an export took, its attempts included. |
| `nullrivet.telemetry.rejected` | Counter | | Data points of the metrics the receiver refused in answers that took the others. |
| `nullrivet.telemetry.spans` | Counter | `nullrivet.outcome` | With `traces`: the spans ended (`created`), and what became of them: `exported`, `rejected` by the receiver, `lost` in an export that failed, `dropped` from a full queue or at the stop, `dropped_root` for the roots, and `limited`, never kept because their trace held as many as it may; see [Traces](#traces). |
| `nullrivet.telemetry.events.dropped` | Counter | `nullrivet.reason` | Events of the tasks the telemetry could not use: `id`, `name`, `field`, `unmatched`, `duplicate`, `open_limit`; see [Tool calls and compactions](#tool-calls-and-compactions). |
| `nullrivet.telemetry.faults` | Counter | `nullrivet.reason` | Errors inside the telemetry: `collection`, `attributes`, `serialization`, `internal`; see [Failures](#failures). |

The durations are measured by the daemon's monotonic clock: a change of the system's date moves
none of them. A periodic rule's sessions have no first event, and a notification of the daemon's
own, as `input.closed`, comes of no batch: neither is in `nullrivet.daemon.alert.delivery.duration`.
A duration of an export is recorded once the export ended, so the first export holds none.

## Attributes

Each instrument declares its attribute keys, and an observation with another key is dropped and
counted as an `attributes` fault. The values come from the configuration or from the daemon's own
fixed vocabularies:

| Key | Values |
|---|---|
| `nullrivet.rule` | A rule's `id`. |
| `nullrivet.preset` | `monitor`, `defensive`, `offensive`. |
| `nullrivet.model` | A rule's `model`, as the configuration writes it. |
| `nullrivet.channel` | A channel's `id`. |
| `nullrivet.outcome` | For `session.duration`: the task's end (`done`, `aborted`, `error`, `budget`), or the daemon's `failure` (`unsafe`, `spawn`, `protocol`, `deadline`, `cancelled`, `no end`, `inconsistent`) when it saw one, or `unknown`. For the others, the values their rows give. |
| `nullrivet.reason` | The values their rows give. |
| `nullrivet.severity` | `info`, `low`, `medium`, `high`, `critical`. |
| `nullrivet.notification.type` | A notification's type, as routes name them. |
| `nullrivet.token.type` | `input`, `output`, `cache_read`, `cache_write`. |
| `nullrivet.verdict` | `complete`, `incomplete`, `corrupted`, or `unverified` when the verifier could not be run. |
| `nullrivet.budget.resource` | `sessions`, `tokens`, `mcp_calls`. |
| `nullrivet.signal` | `metrics`, `traces`. |
| `nullrivet.tool` | A tool of the runtime, by its name: `read_file`, `glob`, `grep`, `git`, `edit_file`, `write_file`, `bash`, `bash_background`, `bash_jobs`, `bash_kill`, `report_finding`, `delegate`; `mcp` for a tool of any MCP server; `unknown` for any other name. |
| `error.type` | The stable attribute of OpenTelemetry for the class of an error. For a tool call, the family of its error's code, the part before its first dot: `approval`, `bash`, `credentials`, `edit`, `engagement`, `evidence`, `finding`, `fs`, `git`, `grep`, `input`, `instructions`, `job`, `mcp`, `policy`, `sandbox`, `step`, `subagent`, `tool`; `other` for any other code, or none. For a request to the model: `rate_limit`, `server`, `client` (HTTP 429, 5xx, another 4xx), `network`, `stall`, `context_overflow`, `stale_reasoning`, `stream` (an error the provider reported in its response, or a response that ended before the model finished), or `other`. |
| `nullrivet.token.source` | `reported`, `estimated`. |
| `nullrivet.compaction.reason` | `auto`, `manual`, `overflow`, or `unknown`. |
| `nullrivet.compaction.strategy` | `llm`, `fallback`, or `unknown`. |

The number of series is bounded by the configuration, its rules, channels and models, and by the
fixed values above: a task that writes a new tool name or error code each time adds no series.

Never exported: a session's id, an event's line, source or key, a finding's title, category,
summary, evidence or action, the model's report, a task's message, codes, stderr or evidence path,
a tool's arguments or result, a command, a file path, a prompt or the rule's objective, an address
or URL an event names, the endpoint, the headers, a credential, and the keys of the canaries'
checks, in a metric or a span. The rules' ids, the channels' names and the models are exported as
the configuration writes them: they should name nothing the receiver may not see.

**Compatibility.** The metrics are named in nullrivet's own namespace, kept stable for the
dashboards and alerts built on them. They use none of the GenAI semantic conventions of
OpenTelemetry (`gen_ai.*`), which are in development and have renamed their metrics before. The
spans of the agent, its tool calls and its requests to the model take their names and some
attributes from those conventions, as release v0.1.0 of `semantic-conventions-genai` gives them, so
that a backend that knows them shows them as an agent's; a later release is adopted by a change of
nullrivet's, never on its own. A Collector can rename the metrics to the conventions' names where a
backend needs them.

## Traces

With `traces`, each session the daemon draws is a trace. The draw is made once, as the session
starts, at the rate `sampleRate` gives; the metrics count every session, drawn or not. The
session's record holds `traceId`, the id of its trace, when it was drawn: the record and the
trace are found from each other.

| Span | Parent | From, to |
|---|---|---|
| `nullrivet.session` | | The first event of the batch, or for a periodic rule its entry in the queue, to the session's record. |
| `nullrivet.batch.window` | `nullrivet.session` | The first event of the batch to its entry in the queue: the time the batch took to fill. |
| `nullrivet.queue.wait` | `nullrivet.session` | The entry in the queue to the session's start: the wait for a slot or the hourly budget. |
| `nullrivet.session.check` | `nullrivet.session` | The checks before the task starts. In error, as `unsafe`, when they kept it from starting. |
| `invoke_agent <rule>` | `nullrivet.session` | The task's process, from its start to its end: the agent's work alone. |
| `nullrivet.task.start` | `invoke_agent <rule>` | The task's process start to its agent's start: the sandbox's or the VM's start. |
| `execute_tool <tool>` | `invoke_agent <rule>` | A tool call, from its start to its end; `<tool>` as `nullrivet.tool` names it. In error when the tool failed, with `error.type` as its description. |
| `nullrivet.context.compact` | `invoke_agent <rule>` | A compaction of the agent's context. |
| `chat <model>` | `invoke_agent <rule>` | An attempt of a request to the model, a summary request of a compaction included; `<model>` is the rule's model without its provider. Of kind CLIENT, the other spans being INTERNAL. In error when the attempt failed, with `error.type` as its description. |
| `nullrivet.model.backoff` | `invoke_agent <rule>` | The wait before a retry, ending as the retry starts. |
| `nullrivet.evidence.verify` | `nullrivet.session` | The daemon's verifier of the evidence log, when the task kept one. |
| `nullrivet.notification.send` | `nullrivet.session`, or none | A notification's delivery to a channel, from when the channel took it to its end; see [Notifications](#notifications). In error when it failed or was dropped, with the outcome as its description. |

The root and `invoke_agent` end in error when the session failed, as `sessionFailed` counts it, with
the failure's name as their description (`deadline`, `protocol`, `spawn`, `unsafe`, `no end`,
`inconsistent`, or `error` for a task that ended with an error); a cancelled session's are not in
error. A tool call's span in error has its `error.type` as its description. No other text is a
span's description.

| Attribute | Span | Value |
|---|---|---|
| `nullrivet.rule`, `nullrivet.preset`, `nullrivet.model` | `nullrivet.session` | The rule's, as the configuration writes them. |
| `nullrivet.events.count` | `nullrivet.session` | The events of the batch; 0 for a periodic rule. |
| `nullrivet.outcome` | `nullrivet.session` | As for `nullrivet.daemon.session.duration`. |
| `nullrivet.findings.count` | `nullrivet.session` | The findings the session recorded. |
| `nullrivet.tools.count`, `nullrivet.tools.failed` | `nullrivet.session` | The session's tool calls the telemetry followed, those past the trace's bounds included, and those of them that failed. |
| `nullrivet.tokens.input`, `.output`, `.cache_read`, `.cache_write`, `.estimated` | `nullrivet.session` | The session's tokens, as its record holds them. |
| `nullrivet.accounting` | `nullrivet.session` | `complete` or `incomplete`, as in the record. |
| `nullrivet.verdict` | `nullrivet.session`, `nullrivet.evidence.verify` | The verifier's verdict, or `unverified`; on the root, when the task kept a log. |
| `nullrivet.spans.limited` | `nullrivet.session` | The spans the trace could not hold; see below. |
| `gen_ai.operation.name`, `gen_ai.agent.name` | `invoke_agent <rule>` | `invoke_agent` and the rule's id, as the GenAI semantic conventions of OpenTelemetry name an agent's span. |
| `gen_ai.operation.name`, `gen_ai.tool.name` | `execute_tool <tool>` | `execute_tool` and the tool, as `nullrivet.tool` names it. |
| `nullrivet.outcome`, `error.type` | `execute_tool <tool>` | As for `nullrivet.daemon.tool.calls`. |
| `nullrivet.compaction.reason`, `.strategy`, `nullrivet.outcome` | `nullrivet.context.compact` | As for `nullrivet.daemon.context.compactions`. |
| `gen_ai.operation.name`, `gen_ai.provider.name`, `gen_ai.request.model` | `chat <model>` | `chat`; the provider as the conventions name it (`anthropic`, `gcp.gemini`, `ollama`, `openai`, `x_ai`, and `openrouter`, which they do not name); the rule's model without its provider. |
| `nullrivet.outcome`, `error.type` | `chat <model>` | As for `nullrivet.daemon.model.duration`. |
| `nullrivet.model.attempt` | `chat <model>`, `nullrivet.model.backoff` | The attempt's number, or the number of the retry the wait comes before. |
| `nullrivet.model.time_to_first_token` | `chat <model>` | In seconds, as for the metric of that name; left out when it falls past the end of a span shown shorter than its attempt. |
| `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `gen_ai.usage.cache_read.input_tokens`, `gen_ai.usage.cache_write.input_tokens` | `chat <model>` | The tokens the provider reported for the attempt, the input with its cached tokens, as the conventions count it; the cache's when not 0. |
| `nullrivet.tokens.estimated` | `chat <model>` | The tokens the agent estimated for the attempt, when not 0. |
| `nullrivet.channel`, `nullrivet.notification.type`, `nullrivet.rule` | `nullrivet.notification.send` | The channel and the notification's type, as for `nullrivet.daemon.notifications`; the rule, when the notification has one. |
| `nullrivet.notification.attempts` | `nullrivet.notification.send` | The attempts made to send it; 0 for one dropped before its first. |
| `nullrivet.outcome` | `nullrivet.notification.send` | `sent`, `failed` (given up after its attempts, or at the daemon's stop) or `dropped` (from the channel's full queue), as in the `stats` record. |

The spans are built by the daemon, with ids it draws from the system's random source: nothing it
receives, as a `traceparent` in an event, is continued, and no other code of the process can make
a span of its tracer. A session's spans are made as its steps end, and its root once its record is
written. Each span is queued for export as it ends, not held until its root: of a session the
daemon loses without its record, an internal fault, the spans of the steps that had ended may be
exported, a trace without its root.

- **A bounded queue.** The spans ended wait in memory for their export, up to 2,048 spans and
  4 MiB, as estimated from their names and attributes. They are sent every 5 seconds, 256 at a
  time, and as soon as 256 wait while the receiver takes the exports; a receiver whose last export
  failed gets the next one at the next 5 seconds. A span past the queue's bounds is dropped and
  counted.
- **Room for the roots.** A trace's root ends after its spans and describes its session: 256 spans
  and 512 KiB of the queue are kept for roots. A root that finds the queue full takes the place of
  the oldest span that is not a root; a root dropped is counted apart.
- **Bounded traces.** A trace holds at most 512 spans, its root included. The spans past that are
  not kept: they are counted as `limited`, and the root holds their number in the attribute
  `nullrivet.spans.limited`.
- **Bounded spans.** At most 32 attributes, each value cut to 255 characters, and 32 links; no
  events. Each kind of span declares its attribute keys, and an attribute with another key is
  dropped and counted as an `attributes` fault.
- **Times.** The times are the daemon's monotonic clock, in milliseconds, set against the date once
  at each session's start: a change of the date while a session runs moves none of its spans
  against the others, and a span never ends before it starts.
- **The task's times.** The tool calls, compactions and requests of a task are placed by the time
  the task wrote in each of their events, `at`, set against the daemon's clock once at the task's
  start: events held in a buffer reach the daemon together, and keep the times they happened at.
  The two clocks are not assumed to agree. A time before the task's start, or after the daemon read
  its event, by more than 10 milliseconds, is refused and counted as `field`, and the time the
  daemon read the event is used, as for an event without `at`; a time within those 10
  milliseconds is brought within the task. No event is placed before the one read before it. The
  `at` serves the telemetry alone: the budget, the deadlines and the session's checks keep the
  daemon's own clock.
- **Requests.** An attempt ends at the time of its end and lasts what the task measured, by its
  own monotonic clock; its first token and the wait before it are the task's measures too. Each is
  bounded: the attempt and the wait by the task's start, the first token by the attempt. Their
  spans start no earlier than the request before them, and the agent's start, the tool calls and
  the compactions that had ended when the daemon read the request's end, which the agent waits
  for: a request placed without `at` keeps that order and may then be shown shorter than its
  measure, which the metrics keep. Its span then leaves out a first token that falls past its end;
  the metric keeps it. The tool calls of one step run together, and their spans may cross. An
  attempt still open when its task ended is measured by the daemon.

## Tool calls and compactions

The daemon follows each session's tool calls, compactions and requests to the model in its task's
events: a call from `tool:start` to `tool:end` by its `id`, a compaction from
`context:compact:start` to `context:compact`, and an attempt of a request from `model:start` to
`model:end` by its `id`. It reads of them the id, the tool's name, whether it failed and the code of
its error; a compaction's reason and strategy; and a request's attempt, wait, outcome, class of
error, first token and `usage` events. Never a tool's arguments or result, nor a provider's
message. They are counted in the metrics for every session, and are spans of the traced ones.

The telemetry checks these fields itself. An event it cannot use is dropped and counted in
`nullrivet.telemetry.events.dropped`, and the session goes on: its record is the same as without
telemetry, and the daemon's checks of the task's protocol are unchanged.

| Reason | The event dropped |
|---|---|
| `id` | A tool's, a request's or a usage's event whose `id` is not a string of 1 to 256 bytes. |
| `name` | A `tool:start` whose `name` is not a string of 1 to 256 bytes. |
| `field` | A field the telemetry cannot read: an event's `at` that is not a time in ISO 8601 UTC with milliseconds, or falls outside the task (see [Traces](#traces)), a request's `attempt` that is not a whole number from 1 to 1,000, a `backoffMs` or a `firstTokenMs` that is not a duration, each ignored and the event used; or a `model:end` whose `outcome` is not one, which is dropped. |
| `unmatched` | A `tool:end` of no call open, a `context:compact` of no compaction under way, a `model:end` of no attempt open, or a `usage` of no request open or ended last. |
| `duplicate` | A start of a call or a request whose id is open, or of a compaction while one is under way. |
| `open_limit` | A start while 64 calls, compactions and requests of the session are open. |

What a session holds is bounded: at most 64 calls, compactions and requests open, the request
ended last until its usage comes, and no id of the others ended, so that an id may start again once
it ended. A call, a compaction or a request still open when the task ends ends with it, as
`cancelled`. The steps of a subagent, which the daemon's sessions do not run, are not followed.

## Requests to the model

Each attempt of a request is one span and one observation of each metric: a request refused before
its response, then sent again after a wait, is two attempts, and the wait between them is a span of
its own and an observation of `nullrivet.daemon.model.backoff.duration`. A step the agent repeats
after an error in its response is a retry too, the next attempt of the same request.

A request's usage comes after its end, in one `usage` event or two: a response cut part-way has
what the provider reported, and the agent's estimate of the rest. The telemetry adds the events of
one request together, the reported apart from the estimated, and observes the sums once, when the
next request starts or the task ends: the distribution of `nullrivet.daemon.model.tokens` is one of
attempts, not of events, and its sums by type are the session record's tokens. A `usage` without an
`id`, of a request the events did not announce, counts in the record and in
`nullrivet.daemon.tokens`, not here.

## Notifications

With `traces`, each delivery of a notification to a channel is a span, from when the channel took
the notification to its end: its queue, its attempts and the waits between them. A notification
sent to two channels is two spans.

- **A session's notification**, as a finding, is a span of the session's trace, under its root. It
  ends once the channel is done with it, often after the root: a backend places it by its parent.
  A session that was not drawn has no trace, and its notifications no span.
- **The daemon's own notification**, as `input.closed` or `daemon.started`, is a trace of its own,
  of one span.
- **The summary of what a minute held back** past a channel's limit is a trace of its own, linked
  to the traces of the sessions it holds back: of the first 32 sessions held back, one link to each
  that was drawn.

A notification held back as a repeat, or past the channel's limit, is not sent and has no span; the
`stats` record counts it. A span never holds the notification's title, id or session, nor what the
channel answered. The notifications of the daemon and the summaries are not drawn: their number is
bounded by the channels' limits. A session's notification counts toward the 512 spans of its
trace; one past them, after the root ended, is counted as `limited` in the `stats` record only.

## Transport

The daemon makes the requests itself, on the runtime's `fetch`; the OpenTelemetry SDK keeps the
instruments and the spans, aggregates and serializes. No `OTEL_*` variable is read by either. The
metrics and the traces are exported apart: a receiver that fails one holds back neither the other
nor the daemon.

- **One at a time.** An export of a signal does not start while another of it runs. Its attempts are made within
  `timeoutSeconds`: at most three, 1 second apart and then 2, with a jitter of 20%, or as long as
  the receiver's `Retry-After` asks when that is 30 seconds or less. A longer wait is not made: the
  counters are cumulative, and the next export carries what this one held.
- **No redirect followed.** A `3xx` is the export's answer, and the export fails.
- **Bounded answers.** The body of an answer is read up to 64 KiB; a longer one is not an OTLP
  response, and the rest is left unread.
- **No text of an answer kept.** A receiver's message can quote what the request carried, its
  headers included, and a credential shorter than what the daemon's redaction takes out would be
  written as it is. Of an answer, the daemon keeps its status, its counts and whether it held a
  message.
- **No persistence.** The metrics are kept in memory, aggregated: nothing is written to disk, and
  an export that failed is not queued. The counters and histograms are cumulative, so the next
  export that succeeds carries what the failed ones held; the gauges' values of those exports are
  lost. The spans of an export that failed are lost, and counted.
- **No compression.**

| Answer | What the export comes to |
|---|---|
| `200` with an OTLP response | Exported. A partial success counts the data points or the spans rejected and is not sent again: the receiver took the others. A warning without a rejection is told the same way. |
| `200` with an empty body and no `Content-Type` | For the metrics, exported, in either format. The native OTLP receiver of Prometheus (`/api/v1/otlp`) answers a success so, against the protocol; it is accepted so that the daemon can send the metrics to it without a Collector. An intermediary that answers 200 with nothing and no type is taken for a receiver: its exports are counted, and none reaches a backend. For the traces, invalid, as in the next row. |
| `200` with what is not an OTLP response, or another `2xx` | Invalid: not tried again, not counted as an export, and no recovery told. An OTLP response is in the request's format, with its `Content-Type`: `application/x-protobuf`, where an empty body is the empty message, or `application/json` holding an object, which is never empty. A proxy's or a portal's page that answers 200, empty or not, is not one. |
| `429`, `502`, `503`, `504` | Tried again within the export's time, then failed. |
| `400` and the other statuses | Failed, not tried again: the same request would get the same answer. |
| A redirect | Failed. |
| No answer within the time | The request is ended, and the export failed. |
| A connection refused or reset, or an answer cut before its end | Tried again within the export's time, then failed. |

**Proxies.** The runtime sends a request through the proxy of `HTTPS_PROXY`, `HTTP_PROXY` or
`ALL_PROXY` (or their lower-case forms) unless `NO_PROXY` names its host. An `https://` endpoint
reaches the proxy through a tunnel, with its headers inside it. An `http://` endpoint of this host
that a proxy would take is refused, as a channel's is: the proxy would read the headers in clear.
Name the host in `NO_PROXY` and in `no_proxy` when both are set.

## Records

The telemetry's records go to stdout and the records file only: a route cannot name them, so no
channel is told of them, and they are not exported.

| `type` | When | Fields |
|---|---|---|
| `telemetry.failed` | An export failed, or was answered with what is not an OTLP response, after exports of its signal that succeeded; or the export of a signal could not be started | `signal`: `metrics` or `traces`; `error`, in the transport's words: an HTTP status, `no answer in time`, a system error code, or what made the answer invalid, as `an answer that is not application/x-protobuf` |
| `telemetry.restored` | An export succeeded after one that failed or was invalid | `signal` |
| `telemetry.partial` | The receiver rejected part of an export, or warned, after an export taken whole | `signal`, `rejected`, and `warning`: whether the receiver gave a message, whose text is not written |
| `telemetry.fault` | The first error of a kind inside the export of a signal | `signal`, `fault`, `error` |

Each signal is told on its own: a failure of the traces and a recovery of the metrics are two
episodes. An error the SDK reports names no signal: it is counted once, with the signal started
first that still runs.

The `stats` record holds `telemetry`, with an object for each signal configured, the `events` of
the tasks it dropped, and the `faults` of each kind:

| Field | What it counts |
|---|---|
| `metrics` | The exports `exported`, `failed` and `invalid`, and the data points `rejected`. |
| `traces` | The exports `exported`, `failed` and `invalid`, and `spans`: `created`, `exported`, `rejected`, `lost`, `dropped`, `droppedRoots` and `limited`, as `nullrivet.telemetry.spans` counts them. A span created is exported, rejected, lost or dropped once, or still waits in the queue. |
| `events` | The events of the tasks the telemetry dropped, by reason, as `nullrivet.telemetry.events.dropped` counts them. |

## Failures

Telemetry never holds the daemon back. Event handling, sessions, notifications and the heartbeat
never wait for an export, and an export that fails changes no beat and sends no notification.

- **At the start.** The SDK lives in an entry point of its own, loaded once the daemon has started
  and only when `telemetry` is set. A configuration that is not valid is refused before the daemon
  starts. A start that fails afterwards, as an SDK that throws, writes `telemetry.failed` with
  `the export could not be started` for each signal it stopped, and the daemon runs on without
  exporting it; the other signal is exported.
- **While it runs.** An error while the daemon's counts are read (`collection`), an observation or
  a span with an undeclared attribute (`attributes`), metrics or spans that cannot be serialized
  (`serialization`), and an error the SDK reports or raises, as while a session's span is made
  (`internal`), are counted, told once each for a signal in `telemetry.fault`, and the daemon runs
  on: a session's trace that fails is the telemetry's fault, never the session's. What cannot be
  serialized is not sent; the spans of it are counted as `lost`.
- **At the end.** Once the sessions drained and the notifications were sent, the metrics and the
  traces are exported a last time, together, so that they count those; both end within 2 seconds:
  an export not ended a quarter of a second before is ended and told as failed. The spans still in
  the queue then are dropped and counted. The last `stats` record comes after it.

## Receiver

Any OTLP/HTTP receiver takes the metrics, and one of traces takes the traces: a Collector that
passes them to a backend such as Tempo, or a backend's own OTLP endpoint. A Collector on the same
host, which forwards the metrics to a backend of the operator's:

```yaml
receivers:
  otlp:
    protocols:
      http:
        endpoint: 127.0.0.1:4318
exporters:
  prometheus:
    endpoint: 127.0.0.1:8889
    resource_to_telemetry_conversion:
      enabled: true
service:
  pipelines:
    metrics:
      receivers: [otlp]
      exporters: [prometheus]
```

`NULLRIVET_OTLP_ENDPOINT=http://127.0.0.1:4318` then sends the metrics to it. The Collector's
`batch` processor is deprecated; batch in the exporter where the backend needs it. Its Prometheus
exporter makes `service.name` the `job` label and `service.instance.id` the `instance` label, which
changes at each restart of the daemon; `resource_to_telemetry_conversion` makes the other attributes
of the resource labels, so that `deployment.environment.name`, `host.name` or `service.namespace`
follow one daemon across restarts.

Prometheus 3 also takes the metrics without a Collector, started with `--web.enable-otlp-receiver`:
`NULLRIVET_OTLP_ENDPOINT=http://127.0.0.1:9090/api/v1/otlp`. Its receiver answers a success with an
empty body and no `Content-Type`, which the daemon accepts for the metrics only; see
[Transport](#transport). It takes no traces.

Prometheus names a metric with underscores and the suffix of its unit, and a counter with
`_total`: `nullrivet_daemon_sessions_started_total`, `nullrivet_daemon_model_duration_seconds`,
`nullrivet_daemon_budget_used`. An attribute is a label of the same name, with underscores, as
`nullrivet_model`.

`observability/compose.yaml`, in the repository, starts a Collector, Tempo and Prometheus on this
host, each image pinned by version and digest: the Collector takes the daemon's OTLP on port 4318
and passes the traces to Tempo, on port 3200, and the metrics to Prometheus, on port 9090, which
also scrapes the Collector's own metrics. The services are on a Docker network with no route out of
the host, and of which the host holds no address. A gateway publishes their ports on 127.0.0.1 alone, from a network without outbound
address translation, and passes a request only for `127.0.0.1` or `localhost`, and from no page of
another origin: Prometheus, Tempo and the Collector ask no one to sign in, and a page of another
site, whether it sends to 127.0.0.1 or points its own name at it, is refused.

```sh
docker compose -f observability/compose.yaml up -d
```

`NULLRIVET_OTLP_ENDPOINT=http://127.0.0.1:4318` then sends both to it. A session's trace is found
in Tempo by the `traceId` of its record.

`observability/compose.grafana.yaml`, given with it, adds Grafana on port 3000, with the stack's
Prometheus and Tempo as data sources of fixed uids, `prometheus` and `tempo`. Its admin's password
is `GRAFANA_ADMIN_PASSWORD`, which Compose reads from `observability/.env` and without which it
refuses to start Grafana; anonymous use and sign-up are off, and so is all Grafana would send out of
the host. `observability/README.md` shows how to create the file and change the password.

Grafana loads three dashboards of these metrics, not editable in it: Operations Overview, AI
Performance and Security Operations, filtered by the resource's attributes, the instance, the rule
and the model. A count is each series' exact increase over the period, so the counts of a daemon
restarted, a new instance, add up; it is 0 when a daemon exported without counting, and has no data
when none exported. A fourth, the Investigation Explorer, searches the traces with TraceQL: the
sessions, those failed and those with findings, the requests to the model and the tool calls in
error, the notifications not delivered, and a trace whole. Prometheus evaluates ten alerts on the
metrics, of a daemon as its resource names it: a daemon that stopped exporting, sessions failing,
the budget holding sessions back, an evidence log corrupted, notifications not delivered, the queue
growing, telemetry lost, events unrouted or lost, a session past its limits. Nothing sends them
until Prometheus is given an Alertmanager. `observability/README.md` describes them.

## Validation

[validation/opentelemetry.md](validation/opentelemetry.md) holds the validation of the export: the
criteria, how each was measured on the compiled executable against a real Collector, Tempo and
Prometheus, and the results. `scripts/telemetry-validation.ts` runs it again, one scenario at a
time, and `scripts/daemon-soak.ts --telemetry` runs the long ones.
