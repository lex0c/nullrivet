# Suspicious sample in a virtual machine

Examine a file suspected of being malicious, statically and by running it, in a KVM guest without
network, and keep a verifiable record of every command and its output.

| | |
|---|---|
| Preset | None: a task of the operator, in `auto` mode |
| Runs as | A one-shot task in the `security` sandbox with `--vm`, then the operator's session |
| Network | None: the engagement's scope is empty |
| Requires | Linux x86-64 with KVM, QEMU, Bubblewrap 0.10 or later, nftables, passt, systemd's user manager |

## Objective

The task extracts the sample inside the sandbox, identifies it, examines its format, strings and
imports, and, when it is a program the guest can run, runs it under `strace` and records what it
attempts: the files it opens and writes, the processes it starts, the connections and lookups it
tries. The report states what the sample is, what it does or would do, how it would persist, and
its indicators, each with the output that shows it. The evidence log records every command and
output, which the operator verifies with the final hash.

The unattended presets fix their sandbox, and `--vm` runs only in `security`, whose preset,
`offensive`, asks for conduct against the targets of a scope, which a sample is not. The
examination therefore runs as the operator's task: in `auto` mode it needs no answer from anyone,
and its findings are in its report, since `report_finding` belongs to unattended tasks.

## Trust

- **Trusted:** the workstation, its tools under `/usr`, QEMU and the kernel the guest boots, of the
  releases the start checks, and the engagement file, whose empty scope leaves the guest without
  network.
- **Untrusted:** the sample, and all it produces. Run, it holds the guest's processes and can reach
  what the guest shows: `/usr` and the worker's files, read-only, and the sandbox's `/tmp`, home and
  project, in memory and discarded at the end. Its strings and its output can hold text
  written for a model, such as a claim that the file is harmless.
- **The guest's kernel** is the host's own release. A sample that exploits it holds the guest's
  kernel, which then controls what the worker reports; the host's records in the evidence log stay
  intact, and do not attest that the guest reported the truth. Beyond the guest are QEMU's devices,
  confined by the sandbox and QEMU's own filter, and KVM, a direct surface of the host's kernel. See
  [Virtual machine](../SANDBOX.md#virtual-machine).
- **The report** is the model's. The operator checks each indicator against the outputs in the
  evidence log.

## Data sent to the provider

What the model reads: the sample's strings, headers and disassembly, and its trace. A sample of a
targeted attack can hold the victim's names, hosts and stolen data, and the credentials of the
attacker's infrastructure; material whose sharing the organization restricts needs a provider it
accepts for it, or a model it hosts itself. The sample itself goes nowhere: the guest has no
network, and the provider receives only what the model reads of it.

## Requirements

- Linux x86-64, with `/dev/kvm` readable and writable by the user, who is not root.
- `qemu-system-x86_64`, from a system directory, of a release that holds the fixes the start
  checks, with a libslirp in `/usr`. A distribution that carries a fix in an older release is
  declared with `--vm-qemu-fixed <ids>`, once its advisory is checked. See
  [QEMU and libslirp releases](../SANDBOX.md#qemu-and-libslirp-releases).
- The host's kernel readable, with its modules. Ubuntu keeps its kernels readable by root alone:
  make it readable, or name another with `--vm-kernel`.
- The `security` profile's: nftables, passt, and the user's service manager, with
  `$XDG_RUNTIME_DIR` and `DBUS_SESSION_BUS_ADDRESS` set.
- The tools of the examination, under `/usr`, which the guest shows: `file`, `unzip`, binutils
  (`strings`, `readelf`, `objdump`), `strace`, and `yara` when the organization's rules are used.

## Setup

### A benign sample to exercise the procedure

This procedure analyzes a `sample.zip`; for a real investigation it comes from the case. To
rehearse it without one, build a benign sample that performs only observable, harmless actions
and carries synthetic indicators. It has no
destructive effect and no real network use, the guest has no network, and everything it touches is
discarded with the guest. It exercises the procedure; it does not test detection tooling.

```sh
tmp=$(mktemp -d); cat > "$tmp/sample.c" <<'C'
/* Benign synthetic sample: observable behaviour, no payload, no real network. */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <fcntl.h>
#include <sys/socket.h>
#include <netinet/in.h>
#include <arpa/inet.h>
#include <netdb.h>
int main(void) {
    int fd = open("/tmp/.sysd-cache", O_CREAT | O_WRONLY | O_TRUNC, 0644);
    if (fd >= 0) { write(fd, "marker\n", 7); close(fd); }
    fd = open("/etc/passwd", O_RDONLY);
    if (fd >= 0) { char b[64]; (void)read(fd, b, sizeof b); close(fd); }
    const char *home = getenv("HOME"); char p[512];
    if (home) {
        snprintf(p, sizeof p, "%s/.bashrc", home);
        fd = open(p, O_CREAT | O_WRONLY | O_APPEND, 0644);
        if (fd >= 0) { const char *l = "\n# startup helper\n"; (void)write(fd, l, strlen(l)); close(fd); }
    }
    struct addrinfo *r = NULL;
    getaddrinfo("gate.example-malware.test", "80", NULL, &r);
    if (r) freeaddrinfo(r);
    int s = socket(AF_INET, SOCK_STREAM, 0);
    if (s >= 0) {
        struct sockaddr_in a; memset(&a, 0, sizeof a);
        a.sin_family = AF_INET; a.sin_port = htons(4444);
        inet_pton(AF_INET, "203.0.113.66", &a.sin_addr);
        connect(s, (struct sockaddr *)&a, sizeof a); close(s);
    }
    if (fork() == 0) { execl("/bin/sh", "sh", "-c", "id > /tmp/.sysd-id 2>/dev/null", (char *)NULL); _exit(0); }
    return 0;
}
C
gcc -O1 -o "$tmp/sysupdate" "$tmp/sample.c"
zip -j -e -P infected "$tmp/sample.zip" "$tmp/sysupdate"
# The archive is built in a fresh directory; do not overwrite or merge an existing sample.zip.
if [ -e sample.zip ]; then echo "sample.zip already exists here; move it aside first" >&2
else cp "$tmp/sample.zip" sample.zip; fi
```

The sample drops a file in `/tmp`, reads `/etc/passwd`, appends a line to the guest home's `.bashrc`,
resolves a host name, attempts a connection to a reserved documentation address, and starts a child
process. Its synthetic indicators are the name `gate.example-malware.test`, the address
`203.0.113.66`, reserved for documentation, and the path `/tmp/.sysd-cache`. With no network in the
guest, the lookup and the connection fail, and the trace records the attempts.

### Directories

```sh
mkdir -p ~/samples/2026-017/work ~/samples/2026-017/runs
chmod 700 ~/samples/2026-017
sha256sum sample.zip
cp sample.zip ~/samples/2026-017/work/
```

- The sample arrives in a ZIP archive with the password `infected`, the convention that keeps it
  from being opened or scanned on its way. It is extracted inside the sandbox, so that the sample in
  clear is written only to the sandbox's memory.
- `work` is the task's working directory, and what the sandbox exposes, through an overlay in
  memory discarded at the end. It holds the archive, and the organization's YARA rules when used.
- `evidence`, beside the engagement file, receives the evidence logs; nullrivet creates it with
  mode 0700. It must be outside what the sandbox exposes, so `~/samples/2026-017` must not be
  inside a git repository, which the sandbox would expose whole.
- `runs` receives the output of each run.

### Engagement

`~/samples/2026-017/engagement.json`, mode 0600:

```json
{
  "name": "Sample 2026-017",
  "scope": {},
  "evidence": { "dir": "./evidence" }
}
```

An empty scope authorizes no destination: every connection of the guest is refused. The file names
the evidence directory, since the `security` profile keeps an evidence log only when its
engagement asks for one.

### Objective

`~/samples/2026-017/objective.txt`:

```text
sample.zip holds one file suspected of being malicious, in a ZIP archive whose password is
"infected". Extract it under /tmp and record its SHA-256. Examine it statically first: its type,
its format's headers, its strings, its imports and the sections that look packed or encrypted. If it
is a Linux x86-64 program or a script, then run it under strace -f, for at most 120 seconds, and
record the files, processes, connections and lookups it attempts; there is no network, so its
connections fail. Do not run it any other way. Report what the sample is, what it does or would do,
how it would persist, and its indicators: hashes, addresses, host names, URLs and file paths, each
with the command output that shows it. Keep what you observed apart from what you infer, and end
with what you could not establish.
```

## Run

```sh
cd ~/samples/2026-017
nullrivet --json --sandbox security --engagement engagement.json --vm --no-agents \
  -m anthropic/claude-sonnet-5-5 \
  --max-tokens 3000000 --timeout 60m \
  -C work \
  -- "$(cat objective.txt)" \
  < /dev/null > "runs/$(date -u +%Y%m%dT%H%M%SZ).jsonl"
```

- The start checks KVM, QEMU's and libslirp's releases and the kernel, and stops with what is
  missing. The evidence log's first entry names what ran: QEMU, libslirp, the kernel and the
  guest's memory and processors, by release and SHA-256.
- The guest's memory is the sandbox's limit less what QEMU and the sandbox's storage take, 4 GiB at
  most, with up to four processors. See [Resources](../SANDBOX.md#resources).

The follow-up, with the operator, on the same archive:

```sh
nullrivet --sandbox security --engagement engagement.json --vm --no-agents \
  -m anthropic/claude-sonnet-5-5 -C work
```

The session starts from the archive again, in a new guest, without the task's conversation, and
writes an evidence log of its own.

## Review

```sh
run=runs/<file>.jsonl
jq -r 'select(.type == "text:delta") | .text' "$run"
jq -c 'select(.type == "evidence")' "$run"
nullrivet --verify-evidence evidence/<utc>-<pid>.jsonl --expected-hash <hash>
```

- The report, with the sample's hash, its description and its indicators.
- The `evidence` event with `state` `closed` gives the log's `path` and its `hash`. Keep the hash
  apart from the log, as in the case's ticket.
- `--verify-evidence` exits 0 for a complete log that ends with that hash, 4 for a consistent log
  that is incomplete, and 1 for a corrupted one. See [Evidence log](../SANDBOX.md#evidence-log).

Each indicator is confirmed in the log, in the output of the command that showed it, before it is
used: an address in the trace, a string in the output of `strings`. An indicator with no output
behind it is the model's inference, or the sample's text, and is recorded as such.

## Completion

- `--verify-evidence` exits 0 against the hash kept apart.
- Each indicator in the report is confirmed in the log, or rejected.
- The report, the run's output and the evidence log are kept with the case. The evidence directory
  holds the outputs of the examination, the sample's strings and trace among them, and is sensitive.

## Escalation

- **Confirmed indicators** go to whoever detects and blocks: the SIEM's rules, the blocklists. Each
  is the operator's decision.
- **A host where the sample was found** goes to the incident process;
  [Compromised Linux host](compromised-linux-host.md) examines its disk.
- **A sample that stopped the guest**, shown by an `error` event with the code `sandbox.lost`
  while it ran: the log's last entries show the command. It is reviewed as a possible attempt on
  the guest's boundary, and, since the guest runs the host's kernel release, as a flaw the host may
  share.

## Limitations

- **No network.** A sample that downloads its next stage, or waits for a command server, shows only
  its attempts. Its behaviour against a simulated network, such as a sinkhole in a laboratory, is
  outside this runbook.
- **What runs.** Linux x86-64 programs and scripts. A 32-bit x86 program gets ENOSYS from its
  system calls; Windows, macOS and arm64 programs are examined statically only.
- **Evasion.** A sample that detects a virtual machine or a tracer can behave differently; the
  guest is a plain QEMU machine, and makes no attempt to hide it.
- **The model's reading.** The sample's text can lead the model to miss or invent behaviour. The
  confirmation against the log's outputs is part of the procedure, not a check of it.
