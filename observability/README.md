# Observability stack

A Collector, Tempo and Prometheus on this host, to receive the daemon's OTLP telemetry: the
Collector takes it on port 4318 and passes the traces to Tempo and the metrics to Prometheus's OTLP
receiver. Prometheus also scrapes the Collector's own metrics: what it accepted, refused and sent.
Each image is pinned by version and digest, and each port listens on 127.0.0.1 only.

```sh
docker compose -f observability/compose.yaml up -d
```

| Service | Port | |
|---|---|---|
| Collector | 4318 | The daemon's endpoint: `http://127.0.0.1:4318`. |
| Tempo | 3200 | A trace by its id: `/api/v2/traces/<traceId>`, the `traceId` of a session's record. |
| Prometheus | 9090 | The metrics, named with underscores and their units' suffixes, as `nullrivet_daemon_model_duration_seconds`. |

The traces and the metrics are kept in the volumes `tempo` and `prometheus`;
`docker compose -f observability/compose.yaml down -v` removes them.

[docs/TELEMETRY.md](../docs/TELEMETRY.md) describes what the daemon exports, and
[docs/validation/opentelemetry.md](../docs/validation/opentelemetry.md) the validation run against
this stack.
