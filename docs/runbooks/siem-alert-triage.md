# SIEM alert triage

Classify the alerts of a SIEM as they arrive, and notify the operator of those that need attention.
The example uses Wazuh; another source that writes JSON lines works the same way, with a shim of
its own.

| | |
|---|---|
| Preset | `monitor`: `readonly` mode, `inspect` sandbox |
| Runs as | The daemon, `nullrivet --daemon`, as a unit of the user's service manager |
| Network | None for the tasks; the daemon reaches the model's provider and the notification channels |
| Requires | Linux, Bubblewrap 0.8 or later, `jq` 1.6 or later, `socat`, `setfacl`, read access to the SIEM's alerts |

## Objective

The daemon gathers the alerts into batches, and each batch becomes a task that reads them as data
and records a finding for what needs an operator: an attack in progress, a likely compromise, a
control that failed. Routine activity records nothing. The daemon routes the findings to the
operator's channels, and tells the operator when a grave alert received no finding.

The SIEM detects; the task interprets. The task does not reach the hosts, block addresses or change
the SIEM: in `readonly` mode it runs no commands, and its sandbox has no network.

## Trust

- **Trusted:** the daemon's configuration, the shim, and the severity the shim gives each alert.
  The shim's severity is a floor for the batch: no finding of a batch is routed below the highest
  severity of its alerts, whatever the model says. It holds for the batch, not for each alert: a
  batch whose only finding is about another alert sends no notice that names the grave one.
- **Untrusted:** the content of every alert. A log line inside an alert can be written by the
  attacker who caused it, and can ask the model to dismiss it. The daemon gives the alerts to the
  task as data, never as its task. A batch the shim marked `high` or `critical` that ends without a
  finding is told to the operator as `alert.unconfirmed`, at the shim's severity.
- **The findings** are the model's reading of the alerts. The operator confirms them in the SIEM
  before acting.

## Data sent to the provider

Every field of every alert in a batch: host names, user names, addresses, commands and log lines,
which can hold personal data or a secret an application logged. Use a provider whose data handling
the organization accepts for this material, or leave fields out in the shim.

## Requirements

- A Linux user without privileges that runs the daemon, `secops` with uid 1001 in the examples,
  with the user's service manager running (`loginctl enable-linger secops`).
- Read access to the alerts file, `/var/ossec/logs/alerts/alerts.json` on a Wazuh manager, for
  `secops` alone, through ACLs. The `wazuh` group would give more: its members can write the
  manager's `ossec.conf` and rules, and read the agents' keys. `alerts.json` is a hard link to the
  day's file, which Wazuh creates under `logs/alerts/<year>/<month>/`, creating those directories as
  needed: an ACL on `alerts.json` alone is lost the next day, and the default ACLs pass the read
  access on to each new file:

  ```sh
  sudo setfacl -m u:secops:x /var/ossec /var/ossec/logs
  sudo setfacl -m u:secops:rx /var/ossec/logs/alerts
  sudo find /var/ossec/logs/alerts -type d -exec setfacl -m d:u:secops:r {} +
  sudo setfacl -m u:secops:r /var/ossec/logs/alerts/alerts.json
  ```

  A `secops` the group was given before leaves it with `sudo gpasswd -d secops wazuh`, then
  `sudo systemctl restart user@1001`. The tasks never see the file: the `inspect` sandbox shows
  `/usr`, a few files of `/etc` and the rule's working directory only.
- The key of the model's provider, and the credential of each notification channel.

## Setup

### Directories

```sh
mkdir -p ~/.config/nullrivet ~/.local/state/nullrivet ~/triage/wazuh
chmod 700 ~/.config/nullrivet ~/.local/state/nullrivet
```

`~/triage/wazuh` is the working directory of the rule's tasks, and what their sandbox exposes. It
stays empty: the alerts come in the batch, and anything placed there is read by the model and sent
to the provider. It must not be inside a git repository, which the sandbox would expose whole.

### Shim

The shim turns each Wazuh alert into an event of the daemon. Save the filter as
`~/.config/nullrivet/wazuh.jq`:

```jq
# An event past the limit has its data sent as text, marked and cut from its end until it fits. The
# limit leaves a byte for the line break, which the daemon counts in a batch.
def fit($limit):
  if (tojson | utf8bytelength) <= $limit then .
  elif (.data | type) != "string" then .data |= "(cut to fit the event's limit) " + tojson | fit($limit)
  elif (.data | length) > 0 then .data |= .[:(length / 2 | floor)] | fit($limit)
  else . end;

select(.rule.level >= 7)
| {
    source: "wazuh",
    # The daemon counts a key in UTF-16 units, two for a character past U+FFFF, such as an emoji,
    # and drops an event whose key passes 256 of them: 128 characters never do.
    key: ([.rule.id, .agent.name, .data.srcip] | map(. // "-" | tostring) | join("/") | .[0:128]),
    severity: (if .rule.level >= 12 then "high" else "medium" end),
    data: .
  }
| fit(65535)
```

- Alerts below level 7 stay in the SIEM: a task is started for what needs interpretation, not for
  every event the SIEM records. The threshold and the levels mapped to `medium` and `high` are the
  organization's policy.
- `key` groups repeats of one rule, agent and source address, which the rule's `dedupSeconds` drops
  unless a repeat is graver.
- `severity` is the floor of the findings, and the signal of `alert.unconfirmed`.
- An alert whose event, with its line break, would pass 64 KiB is sent with its data as text,
  marked and cut from its end, so that no line reaches the daemon's limit of 256 KiB and a batch of
  128 KiB holds at least two. The whole alert remains in the SIEM.

The shim runs as a unit of the same user, `~/.config/systemd/user/wazuh-shim.service`:

```ini
[Unit]
Description=Wazuh alerts to the nullrivet daemon
After=nullrivet-daemon.service

[Service]
ExecStart=/bin/bash -c 'socat -u - UNIX-CONNECT:%t/nullrivet/daemon.sock,retry=120,interval=1 < <(tail -n 0 -F /var/ossec/logs/alerts/alerts.json | jq -c --unbuffered -f %h/.config/nullrivet/wazuh.jq)'
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
```

`jq` must run with `--unbuffered`, or alerts wait in its buffer. `socat` tries to connect once a
second for two minutes, the longest the daemon's unit takes to stop, so that a shim started with the
daemon, or while it restarts, waits for its socket. The shell waits for `socat` alone: when the
daemon stops, `socat` ends at its next write, the shim ends with it, and it is started again 5
seconds later. As the last command of a pipeline, `socat` would end alone, and the commands before
it would keep running without a reader, since systemd ignores SIGPIPE in a unit by default: the shim
would stay active while every alert is lost. The alert `socat` was writing is lost: the first one
after each stop or restart of the daemon, however long after it comes. `tail -n 0` starts at the
end of the file: the alerts written until the shim starts again are not sent, and remain in the
SIEM.

### Daemon configuration

`~/.config/nullrivet/daemon.json`, mode 0600:

```json
{
  "concurrency": 2,
  "queue": 256,
  "budget": {
    "sessionsPerHour": 20,
    "tokensPerHour": 3000000,
    "file": "/home/secops/.local/state/nullrivet/budget.json"
  },
  "output": "/home/secops/.local/state/nullrivet/records.jsonl",
  "socket": "/run/user/1001/nullrivet/daemon.sock",
  "rules": [
    {
      "id": "wazuh-triage",
      "source": "wazuh",
      "preset": "monitor",
      "cwd": "/home/secops/triage/wazuh",
      "model": "anthropic/claude-sonnet-5-5",
      "objective": "Classify the Wazuh alerts in the input, one per line. Record a finding for each activity that needs an operator: an attack in progress, a likely compromise, or a control that failed. Name the agent, the rule id and the source address in the finding's evidence, and group the alerts of one activity into one finding. Record nothing for routine activity.",
      "batch": { "events": 50, "seconds": 120, "bytes": 131072 },
      "dedupSeconds": 900,
      "timeout": "10m",
      "maxTokens": 150000,
      "maxSeverity": "high"
    }
  ],
  "notifications": {
    "channels": [
      { "id": "oncall", "type": "ntfy", "url": "https://ntfy.example/secops", "tokenEnv": "NTFY_TOKEN" }
    ],
    "routes": [
      { "events": ["finding"], "minSeverity": "high", "channels": ["oncall"] },
      {
        "events": ["alert.unconfirmed", "session.failed", "sandbox.failed", "events.dropped", "budget.exceeded"],
        "channels": ["oncall"]
      }
    ]
  }
}
```

- **Budget.** 20 sessions an hour of at most 150,000 tokens each fit the hourly 3,000,000. When the
  budget holds sessions back, they wait, and `budget.exceeded` is sent. `budget.file` keeps it
  across restarts: run by systemd, the daemon refuses a configuration without it, with exit code 2.
- **Batches.** A batch closes at 50 alerts, 128 KiB of their lines, or 2 minutes after its first
  alert. A batch past 128 KiB is reduced to its first and last lines.
- **`maxSeverity`.** The alerts can lead the model to call an activity `critical`; the ceiling keeps
  what the alerts' content decides at `high`. The shim's floor is not lowered by it.

`~/.config/nullrivet/daemon.env`, mode 0600, holds the credentials:

```sh
ANTHROPIC_API_KEY=...
NTFY_TOKEN=...
```

## Run

```sh
cp docs/systemd/nullrivet-daemon.service docs/systemd/nullrivet-daemon-failed.service ~/.config/systemd/user/
(
  set -a
  . ~/.config/nullrivet/daemon.env
  nullrivet --daemon ~/.config/nullrivet/daemon.json --check
  nullrivet --daemon ~/.config/nullrivet/daemon.json --test-notifications
)
systemctl --user daemon-reload
systemctl --user enable --now nullrivet-daemon wazuh-shim
```

`--check` validates the configuration, the paths and what each rule's sandbox exposes, and
`--test-notifications` sends one message to each channel. Both commands read the credentials the
configuration names from the environment, which `daemon.env` gives them as it gives the unit:
`--check` refuses a channel whose variable is not set. The failure unit needs
`~/.config/nullrivet/failed.curl`; see [As a unit](../DAEMON.md#as-a-unit).

A test alert, written to the socket, shows the whole path before real alerts arrive:

```sh
printf '%s\n' '{"source":"wazuh","key":"5763/web01/203.0.113.77","severity":"high","data":{"rule":{"id":"5763","level":10,"description":"sshd: brute force trying to get access to the system. Authentication failed."},"agent":{"name":"web01"},"data":{"srcip":"203.0.113.77"},"full_log":"Failed password for root from 203.0.113.77 port 52211 ssh2"}}' \
  | socat -u - UNIX-CONNECT:/run/user/1001/nullrivet/daemon.sock
```

It reaches a session after the batch's 2 minutes, and its finding, or `alert.unconfirmed`, reaches
the channel.

## Review

The records are on the unit's journal and in the records file, one JSON line each:

```sh
jq -c 'select(.type == "session") | {id, rule, events, reason, failure, findings: [(.findings // [])[] | {severity, title}]}' \
  ~/.local/state/nullrivet/records.jsonl
```

- A `session` record holds the findings, each with `modelSeverity`, `sourceSeverity` and
  `severity`, the higher of the two; the tokens spent; and `report`, the model's last text, which is
  not a fact of the runtime. A finding is routed at `severity` capped at the rule's `maxSeverity`,
  never below `sourceSeverity`, so a finding recorded as `critical` can reach the channels as
  `high`.
- `failure` and `problem` say why a session failed. `stats`, every 15 minutes, counts the events
  received, deduplicated and dropped, and the sessions.
- See [Records](../DAEMON.md#records) for every field.

## Completion

The triage runs continuously. It is in place when:

- `--check` passes and `--test-notifications` delivers to every channel;
- the test alert produces a session record with `reason` `done` and a finding, or an
  `alert.unconfirmed`, on the channel;
- a day of real alerts shows no `session.failed` that repeats, and `events.dropped` with nothing
  dropped for lack of room.

## Escalation

- **A finding of `high` or `critical`** goes to the incident process. The operator confirms it in
  the SIEM and on the host before containing anything.
- **`alert.unconfirmed`**: an alert the shim marked grave received no finding. The operator reviews
  it in the SIEM; a model persuaded by the alert's content to dismiss it is one of the causes.
- **`session.failed` or `sandbox.failed` that repeats**: the record's `failure`, `problem` and
  `stderr` say why; while it lasts, the alerts are not triaged.
- **`budget.exceeded`** for hours: more alerts than the budget covers. Raise the shim's threshold or
  the budget.

## Limitations

- Each session sees its batch alone. Activity spread over batches, or over hours, is not correlated
  by the task; the SIEM's own correlation rules remain the first line.
  [Continuous threat detection](continuous-threat-detection.md) gives the tasks a history of the
  alerts to search, and brings a host's runtime events, network alerts and cloud audit logs to the
  same rule.
- The task cannot verify an alert against the host, since it has no network and runs no commands.
  An [MCP server](../MCP.md) with read tools, opted in to the `inspect` sandbox, can give it
  queries to the SIEM; see [MCP servers](../DAEMON.md#mcp-servers).
- Alerts written while the shim is down are not sent.
- The model can be led by an alert's content to classify it wrongly. The shim's floor,
  `maxSeverity` and `alert.unconfirmed` bound what that changes in the notifications; they do not
  make the classification correct.
