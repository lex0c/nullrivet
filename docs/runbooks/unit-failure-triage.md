# Failed systemd unit

Explain why a systemd unit failed, from what a trusted collector gathers on the host when it
fails, and notify the operator with the cause and the action to take.

| | |
|---|---|
| Preset | `monitor`: `readonly` mode, `inspect` sandbox |
| Runs as | The daemon, `nullrivet --daemon`, as a unit of the user's service manager |
| Network | None for the tasks; the daemon reaches the model's provider and the notification channels |
| Requires | Linux with systemd, Bubblewrap 0.8 or later, `jq` 1.6 or later, `socat`, root to install the collector |

## Objective

When a watched unit enters the failed state, systemd starts a collector, which gathers the unit's
properties, its journal of the current boot, the kernel's recent messages about memory, storage and
crashes, and the disk and memory usage, and sends them to the daemon as one event. The task reads
the event as data and records one finding for each failure: the cause the material supports, the
lines that show it, and the action to take. The daemon routes the finding to the operator's
channels.

The collector observes; the task interprets. The task does not restart the unit, free disk space or
change a configuration: in `readonly` mode it runs no commands, and its sandbox shows none of the
host's processes, its `/run`, its journal or its units. Whatever the task knows of the failure is
what the collector sent.

## Trust

- **Trusted:** the drop-ins that name the collector, the collector, which root installs and the
  daemon's user cannot change, and the severity it gives each failure.
- **Untrusted:** the content of the journal. A unit's messages can carry text that anyone sending
  it input wrote: a request line logged by a web server, a user name logged by a login. The daemon
  gives the event to the task as data, never as its task. A failure of a unit listed as critical
  that ends without a finding is told to the operator as `alert.unconfirmed`.
- **The findings** are the model's reading of the material. The operator confirms the cause on the
  host before acting.

## Data sent to the provider

The host's name; the unit's name, description, result, exit status and paths; up to 24 KiB of its
journal; the kernel's messages that match memory, storage and crash terms; the mount points with
their usage; and the memory figures. Journal lines can hold personal data or a secret an application
logged. The collector leaves out the unit's command line, its environment and its processes, which
are where secrets are most often found. Use a provider whose data handling the organization
accepts, or take more out in the collector.

## Requirements

- A Linux user without privileges that runs the daemon, `secops` with uid 1001 in the examples,
  with the user's service manager running (`loginctl enable-linger secops`). The collector runs as
  that user, to reach the daemon's socket, which only its user can open.
- The `systemd-journal` group, which the collector's unit gives the collector to read the system
  journal. The daemon's user is not added to it, and its tasks never see the journal.
- With `RestartMode=direct`, systemd restarts a unit without passing through the failed state and
  does not start its `OnFailure=` units. With the default, every failure does, restarts included.

## Setup

### Directories

```sh
mkdir -p ~/.config/nullrivet ~/.local/state/nullrivet ~/triage/units
chmod 700 ~/.config/nullrivet ~/.local/state/nullrivet
```

`~/triage/units` is the working directory of the rule's tasks, and what their sandbox exposes. It
stays empty: the failures come in the event, and anything placed there is read by the model and sent
to the provider. It must not be inside a git repository, which the sandbox would expose whole.

The units whose failure needs an answer even without a finding are listed, one name per line, in
`~/.config/nullrivet/critical-units`:

```text
nginx.service
postgresql.service
```

### Collector

`/usr/local/libexec/unit-triage`, owned by root, mode 0755; where `/usr/local/libexec` does not
exist, create it first, with `sudo install -d /usr/local/libexec`:

```sh
#!/bin/sh
# Sends the failure of a systemd unit to the nullrivet daemon. Started by OnFailure=, as the
# daemon's user, with the unit's name as its argument.
set -eu

unit=$1
host=$(uname -n)
socket=/run/user/$(id -u)/nullrivet/daemon.sock

severity=medium
if grep -qxF -- "$unit" "$HOME/.config/nullrivet/critical-units" 2>/dev/null; then
  severity=high
fi

properties=$(systemctl show --no-pager -p Id,Description,Result,ExecMainCode,ExecMainStatus,NRestarts,StatusText,InactiveEnterTimestamp,MemoryPeak,FragmentPath,DropInPaths -- "$unit" 2>&1)
journal=$(journalctl --no-pager -o short-iso-precise -b -n 200 -u "$unit" 2>&1 | tail -c 24576)
kernel=$(journalctl --no-pager -o short-iso-precise -b -k --since -15min 2>&1 \
  | grep -i -E 'out of memory|oom|killed process|segfault|i/o error|ext4-fs|xfs|btrfs|no space' \
  | tail -n 30 | tail -c 4096)
disk=$(df -hP -x tmpfs -x devtmpfs 2>&1 | head -n 40)
memory=$(free -m 2>&1)

# An event of the daemon is one line; this one is kept under 30,000 bytes, so that a batch of four
# failures fits the rule's batch, by halving the journal from its start. A line past the batch's
# 128 KiB would be cut on its way to the task: the collector fails instead, and its unit shows it.
event=$(jq -cn --arg unit "$unit" --arg host "$host" --arg severity "$severity" \
  --arg properties "$properties" --arg journal "$journal" --arg kernel "$kernel" \
  --arg disk "$disk" --arg memory "$memory" '
  def fit: if (tojson | utf8bytelength) > 30000 and (.data.journal | length) > 0
    then .data.journal |= .[(length / 2 | floor):] | fit else . end;
  {
    source: "systemd",
    key: ($host + "/" + $unit),
    severity: $severity,
    data: {host: $host, unit: $unit, properties: $properties, journal: $journal,
           kernel: $kernel, disk: $disk, memory: $memory}
  } | fit
  | if (tojson | utf8bytelength) > 131071 then error("the event exceeds 131,071 bytes") else . end')
printf '%s\n' "$event" | socat -u - "UNIX-CONNECT:$socket"
```

- The errors of each command go into the event, so that a journal the collector cannot read shows
  as such to the task and to the operator.
- The journal is cut to its last 24 KiB, and halved again while the event is past 30,000 bytes, as
  escaped control characters can make it. A rule's batch holds 128 KiB at most, and the failures of
  one cause, such as a full disk, arrive together. An event that would still pass the batch's
  128 KiB is not sent: the collector fails, and says so in its unit's journal.
- When the daemon is not running, `socat` fails, and with it the collector's unit, which
  `systemctl --failed` then lists.

`/etc/systemd/system/unit-triage@.service`:

```ini
[Unit]
Description=Send the failure of %i to the nullrivet daemon

[Service]
Type=oneshot
User=secops
SupplementaryGroups=systemd-journal
ExecStart=/usr/local/libexec/unit-triage %i
TimeoutStartSec=60
```

### Watched units

A drop-in for each unit to watch, such as `/etc/systemd/system/nginx.service.d/triage.conf`:

```ini
[Unit]
OnFailure=unit-triage@%n.service
```

```sh
sudo systemctl daemon-reload
```

A drop-in per unit keeps the collector off its own failures. A drop-in for every service,
`/etc/systemd/system/service.d/10-triage.conf`, would apply to the collector's units too: a link of
the same name in `/etc/systemd/system/unit-triage@.service.d/` to `/dev/null` keeps them out.

### Daemon configuration

`~/.config/nullrivet/daemon.json`, mode 0600. A daemon that already runs, such as the one of
[SIEM alert triage](siem-alert-triage.md), takes the rule into its `rules` and the routes into its
own.

```json
{
  "concurrency": 2,
  "queue": 64,
  "budget": {
    "sessionsPerHour": 30,
    "tokensPerHour": 3000000,
    "file": "/home/secops/.local/state/nullrivet/budget.json"
  },
  "output": "/home/secops/.local/state/nullrivet/records.jsonl",
  "socket": "/run/user/1001/nullrivet/daemon.sock",
  "rules": [
    {
      "id": "unit-failures",
      "source": "systemd",
      "preset": "monitor",
      "cwd": "/home/secops/triage/units",
      "model": "anthropic/claude-sonnet-5-5",
      "objective": "Each line of the input is the failure of a systemd unit, with the unit's properties, its journal of the current boot, the kernel's messages of the last 15 minutes about memory, storage and crashes, and the disk and memory usage when it failed. Record one finding for each failure, or one for failures with a common cause: the cause the material supports, the lines that show it, and the action an operator should take. When the material does not establish a cause, say so and name what to look at next. Say that a failure suggests the activity of an attacker, such as a binary or a configuration changed, only when the material shows it.",
      "batch": { "events": 4, "seconds": 30, "bytes": 131072 },
      "dedupSeconds": 1800,
      "timeout": "5m",
      "maxTokens": 100000,
      "maxSeverity": "high"
    }
  ],
  "notifications": {
    "channels": [
      { "id": "oncall", "type": "ntfy", "url": "https://ntfy.example/ops", "tokenEnv": "NTFY_TOKEN" }
    ],
    "routes": [
      { "events": ["finding"], "minSeverity": "medium", "channels": ["oncall"] },
      {
        "events": ["alert.unconfirmed", "session.failed", "sandbox.failed", "events.dropped", "budget.exceeded"],
        "channels": ["oncall"]
      }
    ]
  }
}
```

- **Budget.** At most 30 sessions an hour; past it, sessions wait, and `budget.exceeded` is sent.
  `budget.file` keeps it across restarts: run by systemd, the daemon refuses a configuration
  without it, with exit code 2.
- **Batches.** The failures of 30 seconds, up to four, go to one session, so that a cause shared by
  several units is found once.
- **`dedupSeconds`.** A unit restarted by its `Restart=` setting can fail in a loop, each failure
  starting the collector. One session per host and unit every 30 minutes answers it; a repeat of
  higher severity is taken.
- **Severity.** Every failure is at least `medium`, so each finding reaches the channel. A critical
  unit's are `high`, and one without a finding is sent as `alert.unconfirmed`.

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
systemctl --user enable --now nullrivet-daemon
```

Both commands read the credentials the configuration names from the environment, which `daemon.env`
gives them as it gives the unit: `--check` refuses a channel whose variable is not set. The failure
unit needs `~/.config/nullrivet/failed.curl`; see [As a unit](../DAEMON.md#as-a-unit).

A unit that fails on purpose shows the whole path:

```sh
sudo systemd-run --unit=triage-check -p OnFailure=unit-triage@triage-check.service.service \
  /bin/sh -c 'echo "bind() to 0.0.0.0:8080 failed (98: Address already in use)" >&2; exit 1'
systemctl status unit-triage@triage-check.service.service
```

The collector's unit ends without error once the event is sent. After the batch's 30 seconds, a
session runs, and its finding reaches the channel. `sudo systemctl reset-failed triage-check`
then removes the test unit.

## Review

```sh
jq -c 'select(.type == "session" and .rule == "unit-failures") | {id, events, reason, failure, findings: [(.findings // [])[] | {severity, title, action}]}' \
  ~/.local/state/nullrivet/records.jsonl
```

- A `session` record holds the findings, each with `modelSeverity`, `sourceSeverity` and
  `severity`, the higher of the two, and `report`, the model's last text, which is not a fact of the
  runtime. The channels receive a finding capped at the rule's `maxSeverity`, never below
  `sourceSeverity`.
- A collector that failed is in its unit's journal: `journalctl -u 'unit-triage@*'`.
- See [Records](../DAEMON.md#records) for every field.

## Completion

The triage runs continuously. It is in place when:

- `--check` passes and `--test-notifications` delivers to every channel;
- the unit that fails on purpose produces a finding on the channel that names the address in use;
- `systemctl --failed` lists no `unit-triage@` unit after a day of real failures.

## Escalation

- **A finding** goes to whoever runs the unit. The operator confirms the cause on the host before
  changing anything: the finding is a reading of the material, not a diagnosis checked on it.
- **A finding that names a changed binary or configuration**, or activity of an attacker, goes to
  the incident process; [Compromised Linux host](compromised-linux-host.md) examines the host's
  disk.
- **`alert.unconfirmed`**: a critical unit failed and received no finding. The operator reads the
  unit's journal on the host.
- **A `unit-triage@` unit failed**: the collector could not send the failure; its journal says why,
  most often a daemon that is not running.

## Limitations

- The task sees what the collector sent and nothing else: a cause outside the unit's journal, the
  kernel messages it matches and the usage figures, such as a dependency that failed earlier or a
  network that was down, is outside its reach.
- A unit that restarts with `RestartMode=direct`, or that ends without failing, starts no collector.
- The collector's journal is the current boot's: a failure at boot whose cause was in the previous
  one shows without it.
- The model can be led by the journal's content to a wrong cause. The finding's evidence names the
  lines it rests on, which the operator checks.
