# Observability stack

A Collector, Tempo and Prometheus on this host, to receive the daemon's OTLP telemetry, and
Grafana beside them if you want it. The Collector takes the telemetry on port 4318 and passes the
traces to Tempo and the metrics to Prometheus's OTLP receiver; Prometheus also scrapes the
Collector's own metrics: what it accepted, refused and sent. Each image is pinned by version and
digest.

## Isolation

The services are on a Docker network with no route out of the host: none of them can reach an
address outside it, whatever its own settings say, and Docker's resolver passes none of their names
out. The host has no address on that network, by its gateway mode `isolated`, and the networks have
no IPv6, which the host's Docker may turn on for every network: a process of the host reaches the
services through the gateway alone, and the services reach none of the host's. This was validated on
Docker Engine 29.9.3; Docker Engine 27.0 did not have the mode `isolated`. Releases before 26.0.0,
25.0.4 and 23.0.11 passed the names asked by a container on such a network to the host's resolvers
(CVE-2024-29018).

A gateway, an nginx, is the only way in. It publishes the stack's ports on 127.0.0.1 alone, and
passes each request, unchanged, to its service. It runs without root, without capabilities and on a
read-only file system.

- **By the loopback's names alone.** The gateway takes a request only for `127.0.0.1` or
  `localhost`, on any port, as through an SSH tunnel; any other name is answered 421. Prometheus,
  Tempo and the Collector ask no one to sign in, and a page of any site you open could make its own
  name point at 127.0.0.1, then read them or send to the Collector as that site: its requests carry
  its name.
- **No page of another origin.** A page of any site, or of another port of this host, that sends to
  127.0.0.1 itself carries the loopback's name, and its browser lets it read an answer the service
  allows any origin to read. The gateway answers 403 to a request whose origin, which a browser
  sends with a page's request, is not the address the request was sent to; a request without one,
  as the daemon's or a command's, passes. Prometheus, which allows any origin unless told
  otherwise, allows none.
- **Fixed addresses.** The gateway passes each request to its service's fixed address on the
  network, in `172.30.207.0/24`, and asks no resolver: Docker's, for the gateway, would pass the
  name of a stopped service to the host's resolvers, which could answer with another host. A
  stopped service is answered 504 after 5 seconds. If the range is taken on this host, change it in
  `compose.yaml` and `gateway.conf` together.
- **The gateway's own way out.** The gateway is also on a network of its own, for the published
  ports, without outbound address translation: a connection from it to an address outside the host
  is not answered. A rule of the host's that translates every outbound address, as one set for a
  VPN or to share a connection may, would give it a way out; the services would still have none.

## The collecting stack

```sh
docker compose -f observability/compose.yaml up -d
```

| Service | Port | |
|---|---|---|
| Collector | 4318 | The daemon's endpoint: `http://127.0.0.1:4318`. |
| Tempo | 3200 | A trace by its id: `/api/v2/traces/<traceId>`, the `traceId` of a session's record. |
| Prometheus | 9090 | The metrics, named with underscores and their units' suffixes, as `nullrivet_daemon_model_duration_seconds`. |

It needs no password.

## With Grafana

Grafana's admin's password is `GRAFANA_ADMIN_PASSWORD`, which Compose reads from
`observability/.env`. Create the file once, readable by you alone, and never over one that exists:

```sh
(
  umask 077
  set -C
  password=$(openssl rand -base64 24) || exit 1
  printf 'GRAFANA_ADMIN_PASSWORD=%s\n' "$password" \
    > observability/.env
)
docker compose -f observability/compose.yaml -f observability/compose.grafana.yaml up -d
```

Grafana answers on `http://127.0.0.1:3000`; sign in as `admin` with the password the file holds.
Its data sources are the stack's Prometheus and Tempo, provisioned and not editable in Grafana.
Without the password, or with it empty, Compose refuses to start the stack with Grafana. The file
is ignored by git.

- **The password is taken once.** Grafana sets it when it creates its database, at its first start.
  A later change of the file changes nothing. To change it, give the new one on the input of
  Grafana's command, which keeps it out of the list of processes and the shell's history, then
  write it in the file:

  ```sh
  docker compose -f observability/compose.yaml -f observability/compose.grafana.yaml \
    exec -T grafana grafana cli admin reset-admin-password --password-from-stdin
  ```

  Removing the `grafana` volume makes Grafana take the file's password again, and removes its users
  and preferences.
- **Who can read it.** Whoever can use Docker on this host can read it, in the container's
  environment, and so can a command that prints the configuration of the files, as
  `docker compose config`.
- **Wrong passwords.** Grafana refuses a user's sign-in for 5 minutes once 5 wrong ones were made
  in them.
- **Nothing leaves the host.** Anonymous use and sign-up are off, and so are what Grafana would
  send out: its reports of use, its checks for updates, the plugins it would fetch, its news, the
  snapshots it would send to an outside service, and dashboards shared by a public link. The
  network refuses them in any case.
- **The metrics' interval.** The Prometheus data source takes 60 seconds as the time between two
  samples, the daemon's metrics interval by default: a graph's intervals are no shorter, and the
  window of its quantiles, Grafana's `$__rate_interval`, holds at least four exports. With a longer
  `telemetry.metrics.intervalSeconds`, set `timeInterval` in
  `grafana/provisioning/datasources/datasources.yaml` to it.

Stop and remove the stack with both files, as it was started:

```sh
docker compose -f observability/compose.yaml -f observability/compose.grafana.yaml down
```

The traces, the metrics and Grafana's database are kept in the volumes `tempo`, `prometheus` and
`grafana`; `down -v` removes them.

After a change to the stack's files, as with a new version of nullrivet, start it again with
`--force-recreate`. A service reads its configuration only at its start; and Compose recreates a
network whose settings changed, and joins the containers it does not recreate to it without their
fixed addresses, which the gateway passes requests to: it answers 502.

```sh
docker compose -f observability/compose.yaml -f observability/compose.grafana.yaml up -d --force-recreate
```

## Dashboards

Grafana loads four dashboards at its start, in its folder `nullrivet`, each linked to the others:

| Dashboard | What it shows |
|---|---|
| Operations Overview | Sessions started, concluded, failed and cancelled, the success rate, the sessions' outcomes and duration, those running and overdue; lines received, events deduplicated and dropped by reason; the queue, the hourly budget, the periodic runs skipped; notifications by channel and outcome; the telemetry's exports, spans not exported, refusals and faults. |
| AI Performance | Tokens by model and type, and the share estimated; attempts of requests to the model, their duration by model, the time to their first token, those in error by class, the retries and their backoff; tool calls by tool, those in error, their duration; compactions by reason and strategy; the start of the tasks. |
| Security Operations | Findings by severity and by rule; sessions failed by kind; events unrouted; the time from a batch's first event to a channel's taking its notification, by channel; notifications not delivered, limited or suppressed; evidence logs corrupted, incomplete or unverified; the heartbeat's beats and the canaries by outcome. |
| Investigation Explorer | The sessions' traces, in Tempo: the sessions, those failed and those with findings; the attempts of requests to the model and the tool calls in error within them; the notifications not delivered; the sessions' duration by rule, P50 and P95, with sessions marked on it, each linked to its trace in Grafana's Explore; and a trace whole. |

- **Filters.** The environment, the namespace and the host, as the telemetry's `resource` declares
  them, and the instance, a new one at each start of a daemon; the rule, and on AI Performance the
  model, for the metrics that carry them. A panel whose metrics have no rule or model says so in its
  description. "All" takes the daemons that do not declare an attribute too; a value chosen leaves
  them out. The rule's list holds the rules whose sessions started; the model's, the models
  requested, answered or not, so that a model whose every request failed is listed, whatever rule
  is chosen: the requests to the model carry no rule.
- **Counts.** A count over the period is exact: each series' last value in the period, less its
  value before the period, or less nothing for a series that began in it, which a daemon that
  stopped during the period keeps. A restart begins new series, of a new instance, so the counts
  of a daemon restarted add up. The graphs count by their interval the same way. The value before
  is a series' last within the day before, or the period when that is longer: a daemon that
  exports less often, or did not while the stack was stopped, is not counted again, and a series
  not exported for longer is counted again whole. No query uses
  `increase()` or `rate()`: they leave out what a series counted before its first export, the whole
  count of a series that begins with it, as a rule's first critical finding, and they extrapolate
  counts into fractions.
- **Periods.** A count needs each series' value from before its period, and Prometheus keeps 15
  days, `--storage.tsdb.retention.time` in `compose.yaml`: a period that begins before the oldest
  data kept counts a series whole, as one that began within it, and a graph's first interval shows
  it as one bar. The time picker offers periods of 7 days at most; a longer one can still be typed,
  and its counts are not exact.
- **Zero and no data.** A counter has no series before its first count. A count without one is 0
  when a daemon of the filters exported in the period, and "No data" when none did. A share, as the
  success rate, has no data when nothing was counted to divide: no session concluded. The success
  rate leaves out the sessions a drain cancelled; a session failed when its task ended with an error
  or the daemon failed it, and not when it reached its budget or was aborted.
- **Gauges.** Sessions running, the queue and the budget are their value at the end of the period,
  or of each interval of a graph. A daemon that stopped is counted for five minutes after its last
  export: Prometheus keeps a series current that long, its lookback, and the OTLP receiver has no
  mark that a series ended.
- **A graph's intervals.** A graph counts in each interval from the exports within it: a daemon
  that stopped before an interval's end is counted in it, and an interval that holds no export has
  no value. A gauge is its value at the end of each interval, within Prometheus's lookback, five
  minutes: with `telemetry.metrics.intervalSeconds` above 300, start Prometheus with
  `--query.lookback-delta` at least that long, or a gauge has no value between two exports.
- **The Investigation Explorer.** It searches the traces with TraceQL, by the same filters but the
  model, and by a session's least duration: the sessions and the spans within them, and the
  notifications by the resource and the rule. A table holds up to 100 traces, the most recent
  first. A row's span ID shows its trace alone, the filters kept; a trace ID, as a session's record
  gives it, given in the Trace ID box, shows in the row Trace, folded until opened, as Grafana's
  Tempo shows a trace panel without a trace as loading. It reads the sessions traced: with
  `telemetry.traces.sampleRate` below 1, a share of them, where the other dashboards count every
  session. A value with a backquote cannot be chosen in a filter: TraceQL refuses the query.
- **Long periods.** Tempo answers a search or a TraceQL metric over any period, as far as the
  traces it keeps, 14 days by default: `tempo.yaml` removes its limits of 7 days for a search and a
  day for a metric.
- **Not editable in Grafana.** `scripts/grafana-dashboards.ts` writes the files of
  `grafana/dashboards/`, which are committed, and a test fails when they differ from what it writes.
  Grafana refuses to save a change to them; change the script and write them again:

  ```sh
  bun scripts/grafana-dashboards.ts
  ```

  The data source is a variable, so they can be imported into another Grafana and pointed at its
  Prometheus, or its Tempo.
- **Screenshots.** The site's images of Grafana are taken by `scripts/dashboard-screenshots.ts`. It
  starts a stack of its own, the Compose project `nullrivet-screenshots`, with Grafana, empty
  volumes and an admin's password made for the run; runs the synthetic load of
  `scripts/dashboard-load.ts` on it, in four rounds, in the environment and the namespace `demo`;
  and captures, in a headless Chromium, the four dashboards over the load's period, a session's
  trace, the alert rules, and single panels for the site's use cases, in Grafana's dark theme, into
  WebP files of 1920 by 1080 in `website/src/assets/observability/`: a page as a view of that size,
  a single panel as a view of half of it at twice the density, so that its text stays legible at the
  width of the site's text. A panel whose query ended in error stops it. The stack and its volumes
  are removed at the end. It takes this stack's ports and network: stop this one first, with `down`,
  which keeps its volumes.

  ```sh
  bun run build
  docker compose -f observability/compose.yaml -f observability/compose.grafana.yaml down
  bun scripts/dashboard-screenshots.ts
  ```

## Alerts

Prometheus evaluates the alerts of `alerts.yml` every minute, and shows them on its page
`http://127.0.0.1:9090/alerts`; Grafana lists them among its alert rules, as its Prometheus data
source's.

| Alert | Severity | Active when |
|---|---|---|
| `NullrivetDaemonDown` | critical | A daemon that exported in the last day has exported nothing for 5 minutes: it stopped, or its telemetry no longer arrives. For a day after its last export. |
| `NullrivetHighFailureRate` | warning | More than 20% of the sessions concluded in the last hour failed, with 5 concluded at least; the drain's cancellations left out, as for the success rate. |
| `NullrivetBudgetExhausted` | warning | The hourly budget has held back a batch that could start for 5 minutes. |
| `NullrivetEvidenceCorrupted` | critical | An evidence log was found corrupted in the last hour; by rule. |
| `NullrivetNotificationFailure` | warning | Notifications failed or were dropped in the last 15 minutes; by channel. |
| `NullrivetQueueGrowing` | warning | The queue, read at each minute of the last 15, has not emptied, and holds more than 15 minutes before. Exports missing for more than 5 minutes hold it back. |
| `NullrivetTelemetryLoss` | warning | Spans not exported, data points refused or faults of the telemetry in the last 15 minutes; by kind. |
| `NullrivetUnroutedEvents` | info | Events whose source no rule takes, in the last 15 minutes. |
| `NullrivetEventsLost` | critical | Events dropped in the last 15 minutes from a full queue, at the memory limit, or with a session that could not be started or recorded; by reason. An alert dropped so never notifies. |
| `NullrivetSessionsOverdue` | warning | A session has run past every limit it holds for 5 minutes. |

- **Of a daemon.** An alert is of a daemon as its resource names it: environment, namespace and
  host. A restart begins a new instance, which takes the alert of the one before. Daemons that
  declare none of these share their alerts; declare `host.name` to tell them apart.
- **Counts.** As on the dashboards, a count is each series' exact increase over the window, a
  series that begins with its count counted whole. An alert on a count stays active for its window
  after the count: 15 minutes, or an hour. The value before the window is a series' last within the
  day before it: a daemon that exports less often, or did not while the stack was stopped, is not
  counted again, and a series not exported for more than a day is counted again whole, its alert
  firing again. With `telemetry.metrics.intervalSeconds` above 900, a window of 15 minutes may hold
  no export, and the alert ends until the next.
- **A daemon killed**, or one whose last export failed, keeps its gauges' last values for five
  minutes, Prometheus's lookback: the queue, the budget held and the sessions overdue, and their
  alerts. A daemon that stops as its service does exports them at zero last. The queue's alert takes
  the longest queue of a daemon's instances, so that a killed instance's is not added to the next.
- **A daemon stopped on purpose** keeps `NullrivetDaemonDown` active for a day. As for the
  dashboards, a metrics interval above 300 seconds needs Prometheus's `--query.lookback-delta` at
  least that long, or the alert fires between two exports.
- **Sending them.** Nothing sends them: Prometheus sends its alerts to an Alertmanager its
  configuration names, under `alerting` in `prometheus.yml`. The stack's network has no route out of
  the host, so an Alertmanager on it reaches no one outside; one on a network with a route out is a
  way out of the stack, and a choice of yours.
- **Tests.** `alerts.test.yml` holds a test of each alert, on series written in it: a restart, a
  daemon without a host, a series that begins with its count, a volume below the threshold, an
  alert's end, exports stopped for a while or 20 minutes apart, a queue across a restart and across
  a daemon killed.
  `counts.test.yml` holds tests of the dashboards' counts, on such series. With the stack up, this
  runs both with promtool, in the stack's image of Prometheus and without a network, and checks that
  Prometheus evaluates each rule without an error:

  ```sh
  bun scripts/telemetry-validation.ts alerts
  ```

[docs/TELEMETRY.md](../docs/TELEMETRY.md) describes what the daemon exports, and
[docs/validation/opentelemetry.md](../docs/validation/opentelemetry.md) the validation run against
this stack.
