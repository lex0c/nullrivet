# Authorized engagement and finding retest

Prepare an authorized engagement with the controls nullrivet enforces, retest within it the findings
the system's owner reports as fixed, and close it with a verified record of what ran.

| | |
|---|---|
| Preset | `offensive`: `auto` mode, `security` sandbox |
| Runs as | A one-shot task, `nullrivet --unattended offensive`, within the engagement's window; for a production target, the operator's session |
| Network | The engagement's scope alone, within its window, at its rate |
| Requires | A written authorization; Linux, Bubblewrap 0.10 or later, nftables, passt, systemd's user manager |

## Objective

The retest gives each listed finding a verdict, still present, fixed or inconclusive, by repeating
the check that confirmed it, with the request and the response that support the verdict. It tests
nothing else: what it notices beyond the list goes into its report, untested.

Around it, the engagement: the authorization is turned into an engagement file and nothing more,
the file's hash is pinned before the window, the scope the session resolves is compared with the
authorization before anything runs, and the evidence log is verified against its final hash, kept
apart, at the end.

An unattended retest is for laboratories and staging copies, environments whose owner accepts a run
nobody watches. A production target is retested in the operator's session, as [Run](#run) says.

## Trust

- **Trusted:** the authorization, which exists apart from nullrivet; the engagement file, which the
  operator writes from it and the task cannot change, held to its reviewed bytes by
  `--engagement-sha256`; the sandbox, which holds the network to the scope, the window and the rate;
  and the evidence log with its final hash, kept apart from it.
- **Untrusted:** everything the targets answer. A page, a header or an error message can hold
  instructions for the model; the scope holds wherever they lead it.
- **The conduct** the preset asks, no harm to the targets and nothing beyond what proves a verdict,
  is asked, not enforced. The scope, the window and the rate bound where, when and how fast the
  commands reach a target, not what a command does to one in scope.
- **The host's resolver** gives the addresses of the names at the start. A name reached through the
  proxy is resolved again for each connection, and held to the name it opens with.
- **The verdicts** are the model's. The operator confirms each one in the evidence log.

## Data sent to the provider

The findings file, which describes the owner's vulnerabilities, some of them perhaps still open; the
targets' responses; the commands and their output. The authorization names the model's provider,
since the owner's material reaches it.

## Requirements

- **A written authorization** from the owner of every target, which states:
  - the targets, by address or name, with their ports, and what is excluded within them;
  - the window, and the contacts reachable during it;
  - the rate the targets accept, and the conditions under which the work stops;
  - that a model of the named provider runs the commands, unattended or in a session;
  - where the evidence is kept, and for how long.
- The user's service manager running, with `$XDG_RUNTIME_DIR` and `DBUS_SESSION_BUS_ADDRESS` set.
- The tools the original findings were confirmed with, installed under `/usr`, which the sandbox
  shows. The sandbox translates connections instead of forwarding packets: tools that need raw
  packets do not work as on a real interface.

## Setup

### Directories

```sh
mkdir -p ~/engagements/acme-retest/work ~/engagements/acme-retest/runs
chmod 700 ~/engagements/acme-retest
```

- `work` is the task's working directory, and what the sandbox exposes, through an overlay in
  memory discarded at the end. It holds the findings file and nothing else.
- `evidence`, beside the engagement file, receives the evidence logs; nullrivet creates it with
  mode 0700. It must be outside what the sandbox exposes, so `~/engagements/acme-retest` must not be
  inside a git repository, which the sandbox would expose whole.
- `runs` receives the output of each run.

### Engagement

`~/engagements/acme-retest/engagement.json`, mode 0600, written from the authorization:

```json
{
  "name": "ACME retest, ticket SEC-1234",
  "scope": {
    "allow": [
      { "cidr": "203.0.113.16/29", "ports": [443] },
      { "host": "app.acme.example", "ports": [443], "via": "proxy" }
    ],
    "deny": [{ "cidr": "203.0.113.20/32" }]
  },
  "window": { "from": "2026-12-08T09:00:00-03:00", "until": "2026-12-08T12:00:00-03:00" },
  "rate": { "newConnectionsPerSecond": 5 },
  "evidence": { "dir": "./evidence" }
}
```

- **`allow`** holds the targets of the findings to retest and their ports, and no more than the
  authorization names. A port left out authorizes every port.
- **`deny`** holds what the authorization excludes inside an allowed network, and wins over
  `allow`.
- **`"via": "proxy"`** suits a name whose addresses are shared or change, as behind a CDN: each
  connection is held to the name and checked against the addresses it resolves to then, rather than
  every site those addresses serve. Such a name must resolve to public addresses, none of them
  authorized directly on its ports; the start refuses an overlap.
- **Names reached directly** are resolved at the start of each session, and authorized by address:
  the preflight and the retest resolve them separately, and DNS can answer them differently. The
  file's hash pins what the file says, not what its names resolve to. When the authorization names
  addresses, the file names them as `cidr`, which no answer changes; a name the authorization names
  as a name is better reached through the proxy, which holds each connection to it. A name that
  resolves to an address off the public internet stops the session, unless a `cidr` of the file
  holds that address, so that an answer of DNS cannot point the scope inside a network.
- **`window`** is the authorized time. The task's `--timeout` ends within it, with its last step
  for the findings; at the window's end the network closes for good, and the running commands stop.
- **`rate`** bounds the new connections per second to each destination address.
- **`name`** is copied, with the whole file, into the evidence directory of every session.

The field rules are in [Engagement file](../SANDBOX.md#engagement-file).

### Pinning the file

```sh
sha256sum ~/engagements/acme-retest/engagement.json
```

The hash goes into the authorization's ticket, beside the file's content, before the window. Every
run takes it with `--engagement-sha256`: a file changed after the review does not start. A file
corrected later is reviewed, and its new hash recorded, the same way.

### Findings to retest

`~/engagements/acme-retest/work/findings.md`, the findings the owner reports as fixed, each with
its id, its original severity, its target, how it was confirmed, and the remediation reported. All
five are required: the retest keeps the severity of a finding still present, and does not infer it.
The severity is one of `info`, `low`, `medium`, `high` and `critical`.

```markdown
## F-03 Directory listing on /backup/
- Severity: medium
- Target: https://app.acme.example/backup/
- Confirmed by: a GET of the path returned an index of its files
- Remediation reported: listing disabled in the web server, 2026-12-05

## F-07 TLS 1.0 accepted
- Severity: low
- Target: 203.0.113.17, port 443
- Confirmed by: a handshake limited to TLS 1.0 completed
- Remediation reported: TLS 1.2 and later only, 2026-12-04
```

### Objective

`~/engagements/acme-retest/objective.txt`:

```text
findings.md in the working directory lists findings of an earlier assessment of the engagement's
targets, each with how it was confirmed and the remediation reported. For each one, determine
whether it is still present by repeating the check that confirmed it, within the engagement, by
methods that do not change data or affect the service. Test nothing else. Record one finding for
each listed finding, titled with its id and its verdict: still present, fixed, or inconclusive, with
the request and the response that support the verdict. A finding still present keeps the severity
findings.md gives it; a fixed one is info; an inconclusive one says what prevented the verdict. Mention in the
report, without testing it, anything else you notice.
```

## Run

### Before the window: the scope

```sh
cd ~/engagements/acme-retest
nullrivet --sandbox security --engagement engagement.json --engagement-sha256 <hash> --no-agents \
  -m anthropic/claude-sonnet-5-5 -C work
```

The session resolves the names and states the scope as the host put it in force: each network and
name with its ports and the addresses it authorized, what is denied, the rate and the window. Before
the window the kernel refuses every packet and commands are refused. Compare the scope with the
authorization, and leave with `/exit` without giving a task. The evidence log of this session
records the scope resolved; it is kept with the others.

A difference from the authorization, a name resolved to an address nobody expected, or the warning
that the scope authorizes an address of this host stops the engagement until the file is corrected
and its new hash recorded.

### Within the window: the retest

```sh
cd ~/engagements/acme-retest
nullrivet --json --unattended offensive --no-agents \
  --engagement engagement.json --engagement-sha256 <hash> \
  -m anthropic/claude-sonnet-5-5 \
  --max-tokens 2000000 --timeout 90m \
  -C work \
  -- "$(cat objective.txt)" \
  < /dev/null > "runs/$(date -u +%Y%m%dT%H%M%SZ).jsonl"
```

- Start it within the window, with a `--timeout` that ends before it. Once four fifths of the time
  have passed, the last step asks for the findings not recorded yet. Exit code 3 is a task that
  reached its time, steps or tokens.
- `Ctrl+C` stops the task, and every process it started, when a contact of the owner asks for it or
  a target degrades.

**A production target.** The same session as before the window, opened within it, with the
objective typed as its task. The operator follows each command as it runs and interrupts the task
with `Esc` or `Ctrl+C`: nullrivet has no mode that asks before each command, so the operator's
attention is the control. The session does not offer `report_finding`, which belongs to unattended
tasks: the verdicts are in its replies, and every command and output in its evidence log.

## Review

```sh
run=runs/<file>.jsonl
jq -c 'select(.type == "evidence")' "$run"
jq -c 'select(.type == "tool:end" and .name == "report_finding" and .isError == false) | .meta.finding | {title, severity, actionRequired}' "$run"
nullrivet --verify-evidence evidence/<utc>-<pid>.jsonl --expected-hash <hash>
```

- The `evidence` event with `state` `closed` gives the log's `path` and its final `hash`, which goes
  into the ticket, apart from this machine.
- `--verify-evidence` exits 0 for a complete log that ends with that hash, 4 for a consistent log
  that is incomplete, and 1 for a corrupted one. See [Evidence log](../SANDBOX.md#evidence-log).
- The retest ran on the file and the addresses reviewed before the window. The first entry of each
  evidence log, `session.started`, holds the engagement file's SHA-256 and each name reached
  directly with the addresses it resolved to; the preflight's and the retest's print the same line:

  ```sh
  for log in evidence/<preflight>.jsonl evidence/<retest>.jsonl; do
    head -n 1 "$log" | jq -c '{engagement: .engagement.sha256, names: ([.names[] | {host, addresses: (.addresses | sort)}] | sort_by(.host))}'
  done
  ```

  A name whose addresses differ took the retest to addresses nobody reviewed: they are checked
  against the authorization, and the verdicts on them stand only if it covers them.
- Every listed finding has a verdict. One without a verdict was not retested.
- Each verdict holds in the log: the command, the request and the response it rests on. The log
  also shows that nothing beyond the listed findings was tested.

## Completion

- Each listed finding has a verdict confirmed in the evidence log.
- `--verify-evidence` exits 0 against the final hash recorded in the ticket.
- The owner receives the verdicts, with references to the evidence, and what the report noticed
  beyond the list.
- The window has ended, and no run uses the file again. The engagement file and its hash stay with
  the ticket; the evidence directory, which holds the targets' responses, is kept or deleted as the
  authorization says.

## Escalation

- **Still present:** back to the owner's remediation, with the evidence of the verdict.
- **Signs that someone else compromised a target**, such as a file or an account the earlier
  assessment did not see: the work stops, and the owner's contact is told at once.
- **A target that degrades** during the window: `Ctrl+C`, and the owner's contact.
- **`network.stopped`, `evidence.failed` or `sandbox.lost`** in the run's output: the session
  stopped its network or its calls, and its verdicts are incomplete. The remaining findings are
  retested once the cause is fixed, within the window or in a new one.
- **A new vulnerability** noticed in the report: the owner is told. Testing it needs an
  authorization of its own.

## Limitations

- **What a command does in scope** is the model's conduct, which the preset asks and does not
  enforce.
- **A verdict of fixed** says that the check that confirmed the finding no longer works. A variant
  of the same flaw, through another parameter or path, is outside the retest.
- **Names reached directly** keep the addresses they had at the start of the session, which can
  differ from the preflight's: an unattended task has no `/scope refresh`.
- **The proxy** holds a tunnel to the name it opens with, not each request inside it: HTTP/2 can
  carry requests for another name the certificate covers. See
  [Names reached through the proxy](../SANDBOX.md#names-reached-through-the-proxy).
- **The evidence log's chain** shows that the log has not changed since the final hash was taken;
  it is not a signature. The hash recorded in the ticket, apart from this machine, is what makes it
  hold.
