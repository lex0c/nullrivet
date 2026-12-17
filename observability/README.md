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
  samples, the daemon's metrics interval by default, so that a rate over Grafana's
  `$__rate_interval` holds at least two exports. With a longer `telemetry.metrics.intervalSeconds`,
  set `timeInterval` in `grafana/provisioning/datasources/datasources.yaml` to it.

Stop and remove the stack with both files, as it was started:

```sh
docker compose -f observability/compose.yaml -f observability/compose.grafana.yaml down
```

The traces, the metrics and Grafana's database are kept in the volumes `tempo`, `prometheus` and
`grafana`; `down -v` removes them.

[docs/TELEMETRY.md](../docs/TELEMETRY.md) describes what the daemon exports, and
[docs/validation/opentelemetry.md](../docs/validation/opentelemetry.md) the validation run against
this stack.
