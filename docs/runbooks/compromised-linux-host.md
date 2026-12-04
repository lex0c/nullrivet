# Compromised Linux host

Examine a disk image of a Linux host suspected of compromise, on a trusted workstation, and report
what the image shows: whether the host was compromised, how, since when, and what is affected.

| | |
|---|---|
| Preset | `defensive`: `auto` mode, `inspect` sandbox; then an interactive session in `inspect` |
| Runs as | A one-shot task, `nullrivet --unattended defensive`, and the operator's session |
| Network | None for the commands; the workstation reaches the model's provider |
| Requires | Linux, Bubblewrap 0.8 or later, The Sleuth Kit and the tools of the examination installed under `/usr` |

## Objective

The task examines a copy of the host's disk, as a read-only file, with the tools the workstation
provides, and records each indicator of compromise as a finding with the paths, inodes and times
that support it. It keeps what the image shows apart from what it suggests, and says what it could
not establish. The operator continues in an interactive session, on the same image.

The task never runs on the suspect host. A host compromised with privileges can falsify its
programs, its logs and what its commands answer, so the examination works on an image taken by
tools outside it. The task acquires nothing, and contains nothing.

## Trust

- **Trusted:** the workstation, its tools under `/usr`, and the image's acquisition, which the
  operator documented with its hash.
- **Untrusted:** everything inside the image. File contents, file names, logs and shell histories
  may have been written by the attacker, to mislead an examiner or to instruct a model. The
  `inspect` sandbox keeps the commands from the network and the case directory read-only, so a file
  of the image cannot reach outside or change the evidence through them; it can still mislead the
  model, whose findings the operator confirms on the image.
- **`AGENTS.md`**: the runs use `--no-agents`. A case directory holds no project instructions, and
  files extracted from the image could hold an `AGENTS.md` that the attacker wrote.

## Data sent to the provider

What the model reads from the image: file listings, the timeline, logs, configuration files, and
the contents of any file it opens, which on a server include `/etc/shadow`, private keys, the
application's secrets and its data. Use a provider whose data handling the organization accepts for
the case, under its incident policy. A case whose material may not leave the organization needs a
model it hosts itself, such as one served by Ollama.

## Requirements

- An image of the host's disk, taken by the platform or the hypervisor: a snapshot attached to
  another machine and copied with `dd` or `dc3dd`, or a virtual disk converted with
  `qemu-img convert -O raw`. Its SHA-256 recorded at acquisition, and the original kept apart,
  read-only.
- The Sleuth Kit (`mmls`, `fsstat`, `fls`, `istat`, `icat`, `mactime`), `file`, `strings` and
  `sha256sum`, installed under `/usr`. The sandbox shows `/usr` and its home is empty: tools
  installed in the user's home are not available to the task.
- A memory image, when one was acquired, and a tool to read it under `/usr`, such as Volatility 3
  installed system-wide. The task cannot acquire memory.

## Setup

One directory per case, outside the home directory itself, `/tmp` and any git repository, with the
working copy of the image:

```sh
sudo install -d -m 700 -o "$USER" -g "$(id -gn)" /srv/cases/2026-041 /srv/cases/2026-041-out
cp --sparse=always /evidence/2026-041/web01-disk.raw /srv/cases/2026-041/disk.raw
sha256sum /srv/cases/2026-041/disk.raw
```

- The hash of the copy must be the one recorded at acquisition.
- `/srv/cases/2026-041` is what the sandbox exposes, read-only: the image, and a `notes.txt` with
  what the operator knows, such as the host's role, its time zone and the alert that started the
  case. Nothing else: the model reads what is there.
- `/srv/cases/2026-041-out` receives the runs' output, outside what the sandbox exposes.
- The image is examined as a file. It is not mounted: a mount runs the host's filesystem code on
  hostile data, and replaying a journal changes the image.

`objective.txt`, kept with the case's records:

```text
/srv/cases/2026-041/disk.raw is a raw disk image of web01, an Ubuntu web server, taken after an
alert of unexpected outbound connections; notes.txt says what else is known. Determine whether the
host was compromised. Examine the image with The Sleuth Kit, without mounting it: the partitions and
file systems, a timeline of the file system in UTC, the accounts and their keys, the services,
timers, cron jobs and shell profiles that start programs, /etc/ld.so.preload, the binaries that
differ from their package's, the logs and shell histories, and files written in the period of the
compromise. Record each indicator as a finding whose evidence names the path, the inode and the
times that support it. Keep what the image shows apart from what it suggests, and end with the
timeline of the compromise, what it affected, and what could not be established.
```

## Run

The triage, unattended, with the image as its working directory:

```sh
nullrivet --json --unattended defensive --no-agents \
  -m anthropic/claude-sonnet-5-5 \
  --timeout 2h --max-tokens 4000000 \
  -C /srv/cases/2026-041 \
  -- "$(cat objective.txt)" \
  < /dev/null > /srv/cases/2026-041-out/triage.jsonl
sha256sum /srv/cases/2026-041-out/triage.jsonl
```

- Exit code 0 is a task that ended by itself; 3, one that reached its time, steps or tokens, whose
  last step asked for the findings not recorded yet.
- The commands write their intermediate files, such as the timeline, to the sandbox's `/tmp`, of
  1 GiB, which ends with the task.

The follow-up, with the operator, on the same image:

```sh
nullrivet --sandbox inspect --no-agents -m anthropic/claude-sonnet-5-5 -C /srv/cases/2026-041
```

The interactive session starts without the triage's conversation: the operator gives it the
findings to examine, from the review below.

## Review

```sh
jq -c 'select(.type == "tool:end" and .name == "report_finding" and .isError == false) | .meta.finding' \
  /srv/cases/2026-041-out/triage.jsonl
jq -r 'select(.type == "text:delta") | .text' /srv/cases/2026-041-out/triage.jsonl
jq -c 'select(.type == "tool:start") | .args' /srv/cases/2026-041-out/triage.jsonl
```

- The findings, each with `title`, `severity`, `category`, `summary`, `evidence`,
  `actionRequired` and `action`.
- The report, the model's text, with the timeline and what remained open.
- The commands the task ran, in order: what an examiner needs to repeat the examination.

Each finding is confirmed on the image before it enters the case's report: the inode with `istat`,
its content with `icat`, its times on the timeline. A finding whose evidence does not hold on the
image is the model's error, or the attacker's work, and is recorded as such.

## Completion

- Every finding is confirmed or rejected on the image.
- The case's report states the timeline, the entry point when it was found, the persistence, the
  accounts and credentials involved, and what the examination could not establish.
- The output of the runs and its hash are kept with the case's records.

## Escalation

- **A confirmed compromise** goes to the incident process: containment of the host and of what its
  credentials reach, rotation of those credentials, and examination of the hosts it could reach.
  Each step is the operator's decision.
- **Credentials found on the image**, such as keys or tokens, are rotated whether or not their use
  was confirmed.
- **Personal data in the affected area** goes to whoever decides on notifications, under the
  applicable law.
- **An image that does not match its recorded hash** stops the examination: the copy is taken again
  from the original.

## Limitations

- **No custody record.** The `inspect` sandbox keeps no evidence log; the run's output and its hash
  are its record. The custody of the image, from acquisition, is the organization's process.
- **The image alone.** Memory, network traffic and the platform's logs, such as those of the cloud
  account, are outside it. A compromise that left no trace on disk is not found.
- **Anti-forensics.** Times can be changed and logs removed. The timeline shows what the file system
  records, which a privileged attacker could have altered.
- **The model's reading.** Content of the image can lead the model to miss or invent an indicator.
  The review on the image is part of the procedure, not a check of it.
