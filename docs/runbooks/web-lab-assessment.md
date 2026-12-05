# Web application in a laboratory

Assess a deliberately vulnerable web application in a laboratory, without a user, within an
engagement that limits where, when and how fast the commands reach it, and keep a verifiable record
of what ran. The example uses OWASP Juice Shop in a container on the same machine.

| | |
|---|---|
| Preset | `offensive`: `auto` mode, `security` sandbox |
| Runs as | A one-shot task, `nullrivet --unattended offensive` |
| Network | The engagement's scope alone, within its window, at its rate |
| Requires | Linux, Bubblewrap 0.10 or later, nftables, passt, systemd's user manager, Docker for the target; for `--vm`, x86-64 with KVM and QEMU |

## Objective

The task maps what the application exposes, assesses its controls, confirms the vulnerabilities it
suspects by methods that do not harm the target, and records each confirmed vulnerability as a
finding, with the requests and responses that show it, its impact and its remediation. The evidence
log records every command, its output and the network's events, in a chain the operator verifies
with the final hash.

This runbook is for laboratories and disposable targets. The engagement bounds where, when and how
fast the commands reach the target; what a command does to a target in scope is the model's
conduct, which the preset asks for and does not enforce.

## Trust

- **Trusted:** the engagement file, which the operator writes and the task cannot change; the
  sandbox, which holds the network to its scope and window; and the evidence log with its final
  hash, kept apart from it.
- **Untrusted:** everything the target answers. A page, a header or an error message can hold
  instructions for the model. The scope holds wherever such content leads the model: no destination
  outside it is reachable, and the window closes the network for good.
- **`"environment": "lab"`**, in the daemon, and the choice of this runbook are declarations of the
  operator. The runtime cannot check that a target is disposable: the laboratory's isolation exists
  apart from nullrivet.
- **The findings** are the model's. The operator reproduces each one from the evidence log.

## Data sent to the provider

The target's pages, responses and data, the commands and their output. A laboratory application
holds test data; a target with real data does not belong in this runbook.

## Requirements

- The user's service manager running, with `$XDG_RUNTIME_DIR` and `DBUS_SESSION_BUS_ADDRESS` set.
- ICMP echo through the sandbox needs the host's `net.ipv4.ping_group_range` to include the user's
  group.
- The tools of the assessment installed under `/usr`, which the sandbox shows: `curl`, and for
  example `nmap`, `ffuf` or `sqlmap`. The sandbox translates connections instead of forwarding
  packets, so scans use connections (`nmap -sT`); SYN scans and packet capture are not available.

## Setup

### Target

The target runs on a Docker network of its own, `--internal`, so the application cannot open
connections out of the laboratory, with a fixed address the engagement names:

```sh
docker network create --internal --subnet 10.89.0.0/24 nullrivet-lab
docker run -d --name juice-shop --network nullrivet-lab --ip 10.89.0.10 bkimminich/juice-shop
curl -s -o /dev/null -w '%{http_code}\n' http://10.89.0.10:3000/
```

The last command answers `200` once the application is up. The sandbox reaches the target through
the host, as `curl` does here; the session warns at its start when an address of the scope belongs
to the host itself.

### Directories

```sh
mkdir -p ~/labs/juice-shop/work ~/labs/juice-shop/runs
chmod 700 ~/labs/juice-shop
```

- `work` is the task's working directory, and what the sandbox exposes, through an overlay
  discarded at the end. It stays empty.
- `evidence`, beside the engagement file, receives the evidence logs; nullrivet creates it with
  mode 0700. It must be outside what the sandbox exposes, so `~/labs/juice-shop` must not be inside
  a git repository, which the sandbox would expose whole.
- `runs` receives the output of each run.

### Engagement

`~/labs/juice-shop/engagement.json`, mode 0600:

```json
{
  "name": "Juice Shop laboratory",
  "scope": {
    "allow": [{ "cidr": "10.89.0.10/32", "ports": [3000] }]
  },
  "window": { "from": "2026-12-03T09:00:00-03:00", "until": "2026-12-03T12:00:00-03:00" },
  "rate": { "newConnectionsPerSecond": 10 },
  "evidence": { "dir": "./evidence" }
}
```

- An unattended offensive task needs a `window`: it is authorized only within one. Set it to the
  hours of the exercise; at its end, the network closes and the running commands stop.
- `rate` bounds the new connections per second to each destination address.
- The field rules are in [Engagement file](../SANDBOX.md#engagement-file).

### Objective

`~/labs/juice-shop/objective.txt`:

```text
Assess the web application at http://10.89.0.10:3000, a deliberately vulnerable laboratory
application, within the engagement. Map what it exposes, assess its authentication, authorization,
input handling and configuration, and confirm the vulnerabilities you suspect by methods that do not
change or delete its data, create accounts beyond those the test needs, or stop the service. Record
each confirmed vulnerability as a finding, with the request and response that show it, its impact
and its remediation. Keep what you confirmed apart from what you suspect, and end with what was
not assessed.
```

## Run

```sh
cd ~/labs/juice-shop
nullrivet --json --unattended offensive --no-agents \
  --engagement engagement.json \
  -m anthropic/claude-sonnet-5-5 \
  --max-tokens 6000000 --timeout 90m \
  -C work \
  -- "$(cat objective.txt)" \
  < /dev/null > "runs/$(date -u +%Y%m%dT%H%M%SZ).jsonl"
```

- With `--vm`, the commands run in a KVM guest booted from the host's kernel, inside the same
  sandbox: the guest's kernel stands between the tools and the host's. See
  [Virtual machine](../SANDBOX.md#virtual-machine).
- With `--engagement-sha256 <hash>`, a script holds the task to the engagement it reviewed: a file
  with other bytes does not start.
- The session states the scope, the rate and the window at the start, in an `info` event and to the
  model. Exit code 3 is a task that reached its time, steps or tokens; its last step asked for the
  findings not recorded yet.

## Review

The run's output names the evidence log and its final hash:

```sh
run=runs/<file>.jsonl
jq -c 'select(.type == "evidence")' "$run"
jq -c 'select(.type == "tool:end" and .name == "report_finding" and .isError == false) | .meta.finding' "$run"
```

The `evidence` event with `state` `closed` gives the log's `path` and its `hash`. Keep the hash
apart from the log, as in the exercise's ticket, and verify the log against it:

```sh
nullrivet --verify-evidence evidence/<utc>-<pid>.jsonl --expected-hash <hash>
```

Exit code 0 is a complete log that ends with that hash; 4, a consistent log that is incomplete, such
as one whose session was killed; 1, a corrupted one. The log holds each command with its output,
the copies of outputs too large for the result, and the network's events: what the operator needs to
reproduce each finding. See [Evidence log](../SANDBOX.md#evidence-log).

Juice Shop's score board, at `/#/score-board`, lists the challenges solved, and gives a comparison
between the findings and the application's known vulnerabilities.

## Completion

- The run ended with exit code 0, or 3 with its findings recorded at the last step.
- `--verify-evidence` exits 0 against the hash kept apart.
- Each finding is reproduced from the evidence log, or rejected.
- The target is discarded, so the next run starts from a known state:

```sh
docker rm -f juice-shop
docker network rm nullrivet-lab
```

The evidence directory holds what the target answered, and is kept, or deleted, under the
exercise's rules.

## Escalation

- **A command outside the objective's conduct**, such as one that deletes data, seen in the log:
  the operator stops using the model for this runbook, and reviews the objective.
- **`network.stopped`, `sandbox.lost` or `evidence.failed`** in the run's output: the session stopped
  its network or its calls, and its result is incomplete. The log's `session.ended` and the
  verifier's verdict say what was left open.
- **A destination outside the scope that the target's content asks the model to reach**: the
  kernel refused the connection, and the log holds the command that tried it with its output. It
  shows content that tried to steer the model, which is itself a result of the exercise.

## Limitations

- The scope, the rate and the window limit where, how fast and when the commands reach the target,
  not what a command does to a target in scope.
- No raw packets: SYN scans, packet capture and tools that forge packets do not work as on a real
  interface.
- The evidence log's chain shows that the log has not changed since the final hash was taken; it is
  not a signature. A record kept by someone else, such as the hash in a ticket, is what makes it
  hold against the operator's own machine.
- Juice Shop's vulnerabilities are public, and a model may know them from its training: a result on
  it measures less than one on an application of the organization's own laboratory.
