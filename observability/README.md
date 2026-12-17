# Observability stack

A Collector, Tempo and Prometheus on this host, to receive the daemon's OTLP telemetry, and
Grafana beside them if you want it. The Collector takes the telemetry on port 4318 and passes the
traces to Tempo and the metrics to Prometheus's OTLP receiver; Prometheus also scrapes the
Collector's own metrics: what it accepted, refused and sent. Each image is pinned by version and
digest.

## Isolation

The services are on a Docker network with no route out of the host: none of them can reach an
address outside it, whatever its own settings say, and Docker's resolver passes none of their
names out. The host has no address on that network, by its gateway mode `isolated`: a process of
the host reaches the services through the gateway alone, and the services reach none of the
host's. This was validated on Docker Engine 29.9.3; Docker Engine 27.0 did not have the mode
`isolated`. Releases before 26.0.0, 25.0.4 and 23.0.11 passed the names asked by a container on
such a network to the host's resolvers (CVE-2024-29018).

A gateway, an nginx, is the only way in. It publishes the stack's ports on 127.0.0.1 alone, and
passes each request, unchanged, to its service. It runs without root, without capabilities and on a
read-only file system.

- **By the loopback's names alone.** The gateway takes a request only for `127.0.0.1` or
  `localhost`, on any port, as through an SSH tunnel; any other name is answered 421. Prometheus,
  Tempo and the Collector ask no one to sign in, and a page of any site you open could make its own
  name point at 127.0.0.1, then read them or send to the Collector as that site: its requests carry
  its name.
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

## Dashboards

Grafana loads three dashboards at its start, in its folder `nullrivet`, each linked to the others:

| Dashboard | What it shows |
|---|---|
| Operations Overview | Sessions started, concluded, failed and cancelled, the success rate, the sessions' outcomes and duration, those running and overdue; lines received, events deduplicated and dropped by reason; the queue, the hourly budget, the periodic runs skipped; notifications by channel and outcome; the telemetry's exports, spans not exported, refusals and faults. |
| AI Performance | Tokens by model and type, and the share estimated; attempts of requests to the model, their duration by model, the time to their first token, those in error by class, the retries and their backoff; tool calls by tool, those in error, their duration; compactions by reason and strategy; the start of the tasks. |
| Security Operations | Findings by severity and by rule; sessions failed by kind; events unrouted; the time from a batch's first event to a channel's taking its notification, by channel; notifications not delivered, limited or suppressed; evidence logs corrupted, incomplete or unverified; the heartbeat's beats and the canaries by outcome. |

- **Filters.** The environment, the namespace and the host, as the telemetry's `resource` declares
  them, and the instance, a new one at each start of a daemon; the rule, and on AI Performance the
  model, for the metrics that carry them. A panel whose metrics have no rule or model says so in its
  description. "All" takes the daemons that do not declare an attribute too; a value chosen leaves
  them out.
- **Counts.** A count over the period is exact: each series' last value in the period, less its
  value before the period, or less nothing for a series that began in it, which a daemon that
  stopped during the period keeps. A restart begins new series, of a new instance, so the counts
  of a daemon restarted add up. The graphs count by their interval the same way. No query uses
  `increase()` or `rate()`: they leave out what a series counted before its first export, the whole
  count of a series that begins with it, as a rule's first critical finding, and they extrapolate
  counts into fractions.
- **Zero and no data.** A counter has no series before its first count. A count without one is 0
  when a daemon of the filters exported in the period, and "No data" when none did. A share, as the
  success rate, has no data when nothing was counted to divide: no session concluded. The success
  rate leaves out the sessions a drain cancelled; a session failed when its task ended with an error
  or the daemon failed it, and not when it reached its budget or was aborted.
- **Gauges.** Sessions running, the queue and the budget are their value at the end of the period,
  or of each interval of a graph. A daemon that stopped is counted for five minutes after its last
  export: Prometheus keeps a series current that long, its lookback, and the OTLP receiver has no
  mark that a series ended.
- **A longer interval.** The counts by interval read each series at the start and the end of the
  interval, within Prometheus's lookback: with `telemetry.metrics.intervalSeconds` above 300, start
  Prometheus with `--query.lookback-delta` at least that long, or they count a series again whole.
- **Not editable in Grafana.** `scripts/grafana-dashboards.ts` writes the files of
  `grafana/dashboards/`, which are committed, and a test fails when they differ from what it writes.
  Grafana refuses to save a change to them; change the script and write them again:

  ```sh
  bun scripts/grafana-dashboards.ts
  ```

  The data source is a variable, so they can be imported into another Grafana and pointed at its
  Prometheus.

[docs/TELEMETRY.md](../docs/TELEMETRY.md) describes what the daemon exports, and
[docs/validation/opentelemetry.md](../docs/validation/opentelemetry.md) the validation run against
this stack.
