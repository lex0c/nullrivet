# Telemetry

With `telemetry`, the [daemon](DAEMON.md) exports metrics of its own work over OTLP/HTTP to a
receiver the operator runs, such as an OpenTelemetry Collector. Without the block nothing is
exported, and nothing is ever sent to the maintainers. The daemon is the only exporter: its tasks,
the interactive session and `--unattended` run alone export nothing, and the daemon builds its
metrics from its own counts and from the session records it already reads.

The metrics hold counts, durations and names from the configuration. Nothing a task, a model or an
event wrote is exported: not a finding's text, not the model's report, not an event's line, a
tool's arguments, a command, a path or an error message of a task.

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
  "resource": {
    "service.namespace": "secops",
    "deployment.environment.name": "production",
    "host.name": "vm-prod-01"
  }
}
```

| Field | Rule |
|---|---|
| `endpointEnv` | Required. The variable that holds the receiver's base URL, as `https://otel.example:4318`; the daemon sends to `<URL>/v1/metrics`. It follows the rules of a channel's URL: `https://`, or `http://` of this host and not taken by a proxy, without a user, a password, a query or a fragment, even an empty one (a `?` or a `#` at the end). It is held as a credential, since some receivers take one in the path: a variable the tasks get is refused, an error never holds it, and its value is taken out of every text the daemon writes. |
| `protocol` | `http/protobuf` (default) or `http/json`. |
| `timeoutSeconds` | 1 to 60, 10 by default: the time of one export, its attempts included. |
| `headers` | Up to 8 headers sent with every request. Each is `valueEnv`, required, the variable that holds its value, and `scheme`, optional, written before it with a space, as `Bearer`. The value must be printable, without spaces, and a variable the tasks get, or a rule's MCP file names, is refused. The headers the transport sets (`Host`, `Content-Type`, `Content-Length`, `Content-Encoding`, `Transfer-Encoding`, `Connection`, `Keep-Alive`, `Upgrade`, `TE`, `Trailer`, `Expect`, `Proxy-Authorization`, `Proxy-Connection`) are refused, and so is a name given twice in different cases. |
| `metrics` | Required. `intervalSeconds`, 10 to 3,600, 60 by default and at least `timeoutSeconds`: how often the metrics are exported. |
| `resource` | Optional attributes of the resource: `service.namespace`, `deployment.environment.name` and `host.name`, each printable text of at most 255 characters. Any other key is refused. |

The daemon sets `service.name` to `nullrivet`, `service.version` to its version, and
`service.instance.id` to a random UUID at each start, which tells apart two daemons and two runs of
one. It reads nothing of the host: no host name, address or process attribute is added unless the
operator declares it in `resource`.

`--check` says when the configuration exports metrics, and how often.

**The `OTEL_*` variables are not read.** The endpoint, the headers, the protocol, the timeout, the
interval, the temporality and the resource come from the configuration alone:
`OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_RESOURCE_ATTRIBUTES`,
`OTEL_SDK_DISABLED` and the rest change nothing. A variable of the environment would otherwise send
the metrics, or add headers to them, where the configuration does not say. The daemon gives its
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
| `nullrivet.telemetry.exports` | Counter | `nullrivet.signal`, `nullrivet.outcome` | Exports `exported`, `failed`, and `invalid`: answered with what is not an OTLP response. |
| `nullrivet.telemetry.export.duration` | Histogram | `nullrivet.signal`, `nullrivet.outcome` | How long an export took, its attempts included. |
| `nullrivet.telemetry.rejected` | Counter | | Data points the receiver refused in answers that took the others. |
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
| `nullrivet.signal` | `metrics`: what the export carried. |

The number of series is bounded by the configuration: its rules, channels and models.

Never exported: a session's id, an event's line, source or key, a finding's title, category,
summary, evidence or action, the model's report, a task's message, codes, stderr or evidence path,
a tool's arguments or result, a command, a file path, a prompt or the rule's objective, an address
or URL an event names, the endpoint, the headers, a credential, and the keys of the canaries'
checks. The GenAI semantic conventions of OpenTelemetry (`gen_ai.*`) are not used: they are not
stable, and their names may change.

## Transport

The daemon makes the requests itself, on the runtime's `fetch`; the OpenTelemetry SDK keeps the
instruments, aggregates and serializes. No `OTEL_*` variable is read by either.

- **One at a time.** An export does not start while another runs. Its attempts are made within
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
  lost.
- **No compression.**

| Answer | What the export comes to |
|---|---|
| `200` with an OTLP response | Exported. A partial success counts the data points rejected and is not sent again: the receiver took the others. A warning without a rejection is told the same way. |
| `200` with an empty body and no `Content-Type` | Exported, in either format. The native OTLP receiver of Prometheus (`/api/v1/otlp`) answers a success so, against the protocol; it is accepted so that the daemon can send to it without a Collector. An intermediary that answers 200 with nothing and no type is taken for a receiver: its exports are counted, and none reaches a backend. |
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
| `telemetry.failed` | An export failed, or was answered with what is not an OTLP response, after exports that succeeded; or the export could not be started | `signal`: `metrics`; `error`, in the transport's words: an HTTP status, `no answer in time`, a system error code, or what made the answer invalid, as `an answer that is not application/x-protobuf` |
| `telemetry.restored` | An export succeeded after one that failed or was invalid | `signal` |
| `telemetry.partial` | The receiver rejected part of an export, or warned, after an export taken whole | `signal`, `rejected`, and `warning`: whether the receiver gave a message, whose text is not written |
| `telemetry.fault` | The first error of a kind inside the telemetry | `signal`, `fault`, `error` |

The `stats` record holds `telemetry`: in `metrics`, the exports `exported`, `failed` and `invalid`
and the data points `rejected`; and the `faults` of each kind.

## Failures

Telemetry never holds the daemon back. Event handling, sessions, notifications and the heartbeat
never wait for an export, and an export that fails changes no beat and sends no notification.

- **At the start.** The SDK lives in an entry point of its own, loaded once the daemon has started
  and only when `telemetry` is set. A configuration that is not valid is refused before the daemon
  starts. A start that fails afterwards, as an SDK that throws, writes `telemetry.failed` with
  `the export could not be started`, and the daemon runs on without exporting.
- **While it runs.** An error while the daemon's counts are read (`collection`), an observation
  with an undeclared attribute (`attributes`), metrics that cannot be serialized
  (`serialization`), and an error the SDK reports (`internal`) are counted, told once each in
  `telemetry.fault`, and the daemon runs on. Metrics that cannot be serialized are not sent.
- **At the end.** Once the sessions drained and the notifications were sent, the metrics are
  exported a last time, so that they count those; the export is given 2 seconds, and one not
  ended then is ended and told as failed. The last `stats` record comes after it.

## Receiver

Any OTLP/HTTP receiver takes the metrics. A Collector on the same host, which forwards them to a
backend of the operator's:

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
[Transport](#transport).
