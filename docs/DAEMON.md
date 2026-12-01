# Daemon

`nullrivet --daemon <config.json>` runs unattended tasks for events read on stdin. It is a
supervisor of one-shot runs: each session is a `nullrivet --unattended` process of its own, with
its own sandbox, conversation and evidence log, and nothing passes from one session to the next.
The daemon adds what a task cannot do alone: taking events, gathering them into batches, deciding
when a task may start, and recording what each one did.

It is meant for events that are few and worth a model's attention, such as the alerts of a SIEM or
an IDS, not for raw logs: every session starts a sandbox and makes at least one model request, and
the events it is given are sent to the provider. The filtering belongs to the tools that produce
the events.

## Usage

```sh
nullrivet --daemon daemon.json --check
journalctl -u ssh -f -o json | jq -c --unbuffered '{source: "sshd", key: ._PID, data: .MESSAGE}' | nullrivet --daemon daemon.json
```

A program between the source and the daemon must not hold its output back: `jq` without
`--unbuffered` writes to a pipe in blocks, and a few events an hour would wait in its buffer.

`--daemon` must be the first argument. `--check` validates the configuration and exits.

| Code | Meaning |
|---|---|
| `0` | The input ended and every session ran, or a signal stopped the daemon and it drained. |
| `1` | The records could not be written or did not reach stdout's reader, the drain ran past its time and its sessions were killed, or a second signal ended them at once. |
| `2` | Invalid usage or configuration. |

The daemon refuses to run as root: the sandboxes need an unprivileged user, and a daemon of root
would hold every file of the host.

## Sessions are one-shot processes

A session runs `nullrivet --json --unattended <preset> ... -- <objective>` with its batch of events
on stdin, and reads its NDJSON. The runtime assumes a process ends with its session: saved
output, process groups, workspace directories and the fence of embedded data are the process's.
A process per session keeps them per session, and reuses the one-shot run as it is tested.

- **The preset** of the rule fixes the execution mode and the sandbox, and the task's own command
  line refuses anything that would weaken it (see [Unattended tasks](../README.md#unattended-tasks)).
  A rule has no field for the mode or the sandbox.
- **The objective** is the rule's, after `--`, and never empty: without it, the events on stdin
  would become the task.
- **The environment** is built from a list: `HOME`, `PATH`, `XDG_RUNTIME_DIR`,
  `DBUS_SESSION_BUS_ADDRESS`, the locale, the proxy variables, `NODE_EXTRA_CA_CERTS`, the credential
  of the rule's model family and that family's `NULLRIVET_<FAMILY>_*` settings. No other provider's
  key, and none of the daemon's own settings, reaches a task.
- **Before it starts**, the directory the rule's sandbox would expose is checked again (see
  [Paths](#paths-and-what-the-sandboxes-see)): a `.git` created since in an ancestor moves it up.
  A session that fails the check does not start, and its record says why (`unsafe`).
- **What is kept** of the task's NDJSON is what the record needs: the usage events, the findings,
  the end, the codes of errors and notices, the evidence log's facts and the text of the model's
  last response that had text, at most 64 KiB. Tool arguments and results, and reasoning, are
  dropped as they are read. What is kept is checked as the record takes it: usage as counts, the
  end's reason and limit among the known ones, each finding as `report_finding` checks it, at most
  20, the evidence log as an absolute path with a hash of 64 hexadecimal digits, the codes and the
  messages within bounds. A line that breaks any of it, that is not NDJSON of schema 1, or that is
  longer than 32 MiB, ends the session as a protocol failure.
- **The exit code** must agree with the task's end: 0 for `done`, 1 for `error`, 3 for `budget`,
  130 for `aborted`. A session that ended otherwise failed (`inconsistent`).
- **Its accounting** is complete only when the task ended with its end, an exit code that agrees,
  and no protocol failure: only then do its usage events count every request. Otherwise a request
  may have been spent without its event, and the hourly budget keeps the whole reservation.
- **A deadline** of the rule's timeout plus 2 minutes holds the whole process, the sandbox's start
  and close included, which the task's own `--timeout` does not cover.
- **Cancelling** a task sends SIGINT, which ends it cleanly, closing its sandbox and its evidence
  log; SIGTERM 30 seconds later; SIGKILL 5 seconds after that. A task runs in a process group of its
  own, so an interrupt typed at the daemon's terminal reaches the daemon only.
- **An evidence log** is checked by the verifier once the task ended, in a process apart so that a
  large log does not hold the daemon's events back: against the hash the task declared when it
  closed the log, and alone for a log it never closed, as when it was killed. The record keeps what
  the task declared apart from what the verifier found. The verifier is part of the session: it is
  given 60 seconds, and a session killed while it runs ends it; the log is then left unverified.

## Configuration

JSON, validated whole before anything starts: an unknown field, a key repeated in one object, a
wrong type or a value out of range is refused, and the error names the item, as
`rules[2].batch.seconds: must be an integer from 1 to 3600`. Relative paths are resolved against
the file's directory.

```json
{
  "concurrency": 2,
  "queue": 256,
  "budget": { "sessionsPerHour": 30, "tokensPerHour": 2000000 },
  "output": "./records.jsonl",
  "rules": [
    {
      "id": "ssh-alerts",
      "source": "sshd",
      "preset": "monitor",
      "cwd": "/srv/app",
      "model": "anthropic/claude-sonnet-5-5",
      "objective": "Classify the authentication events in the input and record what needs attention.",
      "batch": { "events": 50, "seconds": 60, "bytes": 65536 },
      "dedupSeconds": 600,
      "timeout": "10m",
      "maxTokens": 200000
    }
  ]
}
```

| Field | Rule |
|---|---|
| `concurrency` | Sessions running at once, 1 to 16; default 1. |
| `queue` | Batches waiting to start, 1 to 10,000; default 256. |
| `budget.sessionsPerHour`, `budget.tokensPerHour` | Required. |
| `output` | A file the records are appended to, besides stdout. |
| `rules` | 1 to 100. |
| `rules[].id` | Lower-case letters, digits and hyphens, 1 to 64; unique. |
| `rules[].source` | The source of the events the rule takes. Several rules may take one source. |
| `rules[].preset` | `monitor`, `defensive` or `offensive`. |
| `rules[].cwd` | The working directory of its tasks. |
| `rules[].model`, `rules[].effort` | As `--model` and `--effort`. |
| `rules[].objective` | The task, 1 to 16,384 characters, without control characters other than tabs and line breaks. |
| `rules[].batch` | `events` 1 to 1,000 (default 1), `seconds` 1 to 3,600 (default 60), `bytes` 1,024 to 131,072 (default 65,536). |
| `rules[].dedupSeconds` | 0 to 86,400; default 0, no deduplication. |
| `rules[].maxSteps`, `rules[].timeout` | As `--max-steps` and `--timeout`; the timeout defaults to 30 minutes. |
| `rules[].maxTokens` | Required; as `--max-tokens`. At most `budget.tokensPerHour`, or no session could ever start. |
| `rules[].engagement`, `rules[].environment`, `rules[].vm` | With `offensive` only, where `engagement` and `"environment": "lab"` are required. The engagement file is read when the daemon starts, and must have a `window`. |

`"environment": "lab"` is a declaration of the operator that the runtime cannot check: an
unattended offensive task belongs in laboratories and disposable environments. The scope, the rate
and the window limit where, how fast and when its commands reach their targets, not what a command
does to a target in scope.

### Paths and what the sandboxes see

A sandbox shows the project around its rule's working directory, `/usr` read-only and a few files
of `/etc`; the home directory is a tmpfs, and `/run` and `$XDG_RUNTIME_DIR` are never shown. The
project is not the working directory itself but what the sandbox finds from it: the nearest
ancestor with a `.git` entry, or the directory itself. A rule working in `src/` of a repository
exposes the whole repository. The configuration, the records and every evidence directory must
therefore be outside the directory each rule's sandbox exposes, and outside `/usr`, which is
checked on their real paths, links resolved, when the configuration is read and again before each
session.

These checks see the filesystem as it is when they run, not when the task's sandbox mounts it: a
change made in between is not prevented. They hold for a filesystem the operator administers, as
the configuration, the projects and the engagement files are; they do not defend against another
process of the same user that changes them meanwhile, which could read those files directly.

An offensive rule's engagement file is read when the daemon starts, and its hash kept. The task
reads the file itself, so before each session the daemon reads it again: a file changed since does
not start the session (`unsafe`), since its scope and window would not be the ones checked. A new
engagement is taken by restarting the daemon.

- The configuration file is opened without following a link, and must be a regular file of the
  user, not writable by its group or others, with one link: a second link could be inside a
  project. The records file is opened once at the start the same way, created with mode 0600, and
  may not be readable by its group or others.
- An exposed directory with a mount point below it is refused: Bubblewrap binds a directory with
  the mounts below it, and their source can be any path of the host. A configuration is refused when
  the mount table cannot be read, rather than taken unchecked.
- A records file that already exists is checked as the daemon opens it, so `--check` refuses what a
  run would.
- Each rule's working directory is read by the model and sent to the provider. A secret in it, such
  as a production `.env`, can reach a finding: no mechanism protects it, so a rule must not point
  at a directory that holds one.

## Input

One event per line of stdin, of at most 256 KiB; the last may end without a line break:

```json
{"source":"sshd","key":"203.0.113.77","severity":"high","data":"Failed password for root from 203.0.113.77"}
```

| Field | Rule | Use |
|---|---|---|
| `source` | Lower-case letters, digits, dots, underscores and hyphens, 1 to 64; required | Which rules take it |
| `key` | 1 to 256 characters | Deduplication |
| `severity` | `info`, `low`, `medium`, `high` or `critical` | The floor of the findings' severity |
| `data` | Any JSON value; required | The material, given to the task as data |

`source`, `key` and `severity` come from the shim that writes the events, and only route,
deduplicate and set a floor; they never become instructions. `data` may have been written by
anyone, such as an attacker who caused the events. A line that is not an event, with an unknown
field or past the limit, is dropped and counted, and reading goes on at the next line. Integrations
with Wazuh, Suricata, the journal or a repository are shims that write these lines: an adapter in
the daemon would parse hostile input in the process that holds every provider's key, and the
source's own tools keep their cursors.

When stdin ends, the batches still open are closed and run, and the daemon exits once their
sessions ended.

## From events to sessions

- **Deduplication.** With `dedupSeconds`, an event with the same source and key as one taken
  within that time is dropped, unless its severity is higher than every one seen, which takes it
  and holds again from it. Events without a key are not deduplicated. The daemon holds 100,000 keys
  at most, each rule its share, the oldest leaving first, since keys come from events an attacker
  can multiply; the keys past their time are removed once a second, the oldest first. An event is
  remembered only once it is taken: one dropped for lack of room holds no repeat back, and the keys
  of a batch dropped from a full queue are forgotten.
- **Batches.** A rule gathers its events until `batch.events` of them, `batch.bytes` of their lines,
  or `batch.seconds` after the first. A batch is given to its task as one line per event, reduced
  to `batch.bytes` with its first and last lines kept and a marker of what was left out. Its floor
  of severity is the highest `severity` of its events.
- **The queue.** Closed batches wait in a queue of `queue` places; when it is full, the batch is
  dropped and its events counted. Sessions start in order, `concurrency` at a time. The events held
  in open batches and in the queue take at most 64 MiB, whatever the queue's count: past it a new
  event is dropped and counted (`memory`). An event is held as its line alone.
- **The hourly budget.** A session reserves its rule's `maxTokens` and one session against the last
  hour's `tokensPerHour` and `sessionsPerHour`, and starts only when both hold; when it ends, its
  reservation is settled at what its usage events added up to, estimated usage included, or kept
  whole when the session's accounting is incomplete. A session
  counts for an hour from its start, and its tokens for an hour from its end, when they are known
  to have been spent. A session still running keeps its reservation, however long ago it
  started. When the budget holds a session
  back, a `budget.exceeded` record says so once, the session waits, and the ones behind it wait
  with it. The budget lives in memory: a restart starts it again.
- **Engagement windows.** A batch of an offensive rule waits until its window opens, without
  holding back the batches of other rules. Once the window has ended, no session of the rule
  starts, a `scope.expired` record says so within a second, and the rule's waiting batches and later
  events are dropped and counted. The task holds its window
  by itself; the daemon's check keeps it from starting tasks that could do nothing.

## Records

One NDJSON line each, with `v: 1`, on stdout and, with `output`, appended to its file.

| `type` | When | Fields |
|---|---|---|
| `daemon.started` | At the start | `version`, `pid`, `config`, `rules` |
| `session` | A session ended | See below |
| `input.closed` | stdin ended | — |
| `budget.exceeded` | The budget began to hold a session back | `sessions`, `tokens`, `limits` |
| `scope.expired` | An offensive rule's window ended | `rule`, `until` |
| `events.dropped` | Once a minute when events were dropped, and at the end | `invalid`, `unrouted`, `queue`, `window`, `stopped`, `memory` |
| `daemon.stopping` | The daemon begins to stop | `reason`: `input closed`, `signal <name>`, `output failed` |
| `stats` | Every 15 minutes, and at the end | `events` (received, deduplicated, dropped), `sessions` (started, failed, running, queued), `findings`, `budget` |

A `session` record holds `id`, `rule`, `preset`, `startedAt`, `endedAt`, `events`, `reduced`
(whether the batch was reduced), `exit` and `signal` of the process, the task's `reason`, `limit`
and `message`, the `codes` of its errors and notices, `failure` when the daemon saw the session
fail (`unsafe`, with the `problem`; `spawn`, `protocol`, `deadline`, `cancelled`, `no end`,
`inconsistent`), `tokens` (its usage events added up, with how much of it was `estimated`),
`accounting` (`complete` or `incomplete`), `findings`, the `report`, `evidence` (the log's `path`,
what the task `declared` when it closed it, its `hash`, `entries` and `failure`, and what the
verifier found, `verified`), and the end of the task's `stderr`.

A finding holds what `report_finding` recorded, with `modelSeverity` (the model's), `sourceSeverity`
(the batch's floor, when the shim gave one) and `severity`, the higher of the two: a model told by
an event to call an alert harmless cannot lower it below what the shim said. The `report` is text
of the model, not a fact of the runtime.

A failure to write a record, on stdout or in the file, stops the daemon, which does not go on
without its records, and it exits with 1. So does a reader of stdout that leaves more than 16 MiB
of records unread; at the end, the last records wait 10 seconds at most for it.

## Signals and stopping

The first SIGINT, SIGTERM or SIGHUP drains: the daemon stops reading events, drops and counts the
batches waiting, cancels the sessions running by their steps of ending, waits for them up to 60
seconds, and exits with 0. Sessions still running then are sent SIGKILL, their records are waited
for 10 seconds more, and the daemon exits with 1. A second signal sends SIGKILL to every session and exits with 1; a
session's sandbox ends with it. A daemon killed by SIGKILL leaves its sessions to end by their own
limits, since they run in process groups of their own.

## Operation

- Run the daemon as a user without privileges, with the user's service manager: the `security`
  profile needs `systemd-run --user`, `$XDG_RUNTIME_DIR` and `DBUS_SESSION_BUS_ADDRESS`. On a host
  where the user is not logged in, `loginctl enable-linger <user>` keeps the user's manager running.
- Under a systemd unit, `KillMode=mixed` sends SIGTERM to the daemon alone, which drains its
  sessions, and `TimeoutStopSec` above the 60 seconds of the drain lets it finish. A unit's stdin is
  `/dev/null` by default, on which the daemon ends at once: the daemon reads events on stdin, so it
  runs at the end of the pipeline that produces them.
- The daemon rotates nothing. Its stdout under the journal keeps the journal's retention; a records
  file rotated by `logrotate` with `copytruncate` loses what is written between the copy and the
  truncation. The evidence logs are the engagement's, apart from both.
- The daemon cannot report its own death: a unit's `OnFailure=` can.
