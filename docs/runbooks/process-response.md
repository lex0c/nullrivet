# Freeze recommendations from attested process alerts

Let the daemon's tasks propose freezing the systemd unit of a process that Falco caught on a VM,
and the daemon recommend the freeze to the operator, when Falco attested the process. The model
reads the alert and judges whether a freeze is warranted; Falco, through a shim of its own, states
which process raised the alert, as which user and executable, and in which run of which unit; the
daemon checks the proposal against the attestation and the rule's limits, and reads from systemd
whether a freeze of the unit could be undone. Nothing is frozen: each recommendation reaches the
operator, who decides. The [response broker](../RESPONSE.md) does not carry out a freeze.

| | |
|---|---|
| Preset | `monitor`: `readonly` mode, `inspect` sandbox |
| Runs as | The daemon, `nullrivet --daemon`, as a unit of the user's service manager on the VM; Falco and its shim as system units |
| Network | None for the tasks; the daemon reaches the model's provider and the notification channels |
| Requires | Linux with systemd 251 or later and cgroup v2, Falco 0.45 or later with its modern eBPF probe, Bubblewrap 0.8 or later, `jq` 1.7 or later, `socat`, `tail` and `basenc` of coreutils 8.31 or later, OpenSSL 3.0 or later, `logrotate`, root to install the shim |

## Objective

1. Falco raises an alert of a rule in the operator's attested rules file, on a process of the VM.
2. Falco writes the alert to a file that only root writes. The shim, run as a user of its own,
   follows the file and sends each alert to the daemon as an event. When the alert passes the
   shim's checks and the process is still the one Falco observed, the event carries an
   **attestation**: a statement, signed with the shim's key, that this process, started at this
   time, running as this user and this executable, in this run of this unit, raised this rule of
   this run of Falco.
3. The daemon takes attestations on a socket of their own, from the shim's user alone, by the
   credentials the kernel gives for the connection.
4. The rule's task reads the alert. When it records a finding and judges that the unit should be
   frozen, it proposes so with `propose_response`, naming the finding, the unit and a duration no
   longer than the rule allows.
5. The daemon checks the proposal: an attestation of an event the task was given names the unit,
   in the role `process`, about this host; that event's own severity reaches the rule's floor; the
   observation is recent; no response rested on it before; and the session recommended no freeze
   of the same run of the unit before. It then reads the unit from systemd: whether it still runs
   the run the sensor observed, and whether anything would keep a freeze of it from being undone.
   It writes its decision as a `response` record and notifies it as `response.recommended`, with
   the process, the unit and whether it is eligible, or `response.refused`.

A freeze falls on the whole unit: every process of it stops until it is thawed, the one Falco
observed among them. The model never decides which unit a process runs in: it may name only a
unit an attestation holds, and the attestation is the shim's, made from what Falco observed and
what systemd says of the process. The task is not told what became of its proposal.

## Trust

- **Trusted:** Falco, its configuration and every rules file it loads; the shim, its filter, its
  settings, its key and its unit, all owned by root or by the user this runbook creates for them;
  and the priority Falco gives each alert, through its rule. No proof checks Falco's configuration,
  as one checks Suricata's in [Active response from attested alerts](active-response.md): a rules
  file root adds can define a rule of the same name, and a recommendation rests on what the name
  means.
- **What an attestation states.** A process Falco observed, named by the boot, its pid and its
  start; its effective user; its executable, as Falco observed it; the unit systemd gives it, with
  the unit's run, its `InvocationID`; and its control group. It states nothing more. Whether the
  process did harm is the rule's match: the operator chooses rules whose match is a compromise.
- **The executable.** `exe`, `exeIno` and `exeCtime` are the path, the inode and the change time
  of the image Falco observed the process run, not of the file at that path now, which may have
  been replaced since. An inode number names one file of one file system: two file systems can
  hold files with the same number.
- **Who attests.** Only the shim's user reaches the attestation socket, and the daemon takes events
  there only from the users its configuration names, each for its own sources. Falco's file is in
  a directory only root writes, and that only the shim's group reads.
- **The signature.** The shim signs each attestation with its key. The daemon checks the
  signature's form, not its validity, and its socket is what keeps another program from attesting
  to it.
- **The unit's state** is read by the daemon from systemd when it decides, with `systemctl show`,
  which changes nothing, and only of a unit an attestation names: the task's proposal never makes
  the daemon read another.
- **Untrusted:** what the alert carries. The executable's path, the connection's addresses and the
  user's name are those of a process whoever started it chose; the daemon gives them to the task as
  data, and writes the path in a notification as it writes text of the model. The model's reason
  for a proposal is kept in the `response` record and never sent to a channel.
- **The provider's key** is on the VM, in the daemon's environment file, as in
  [Monitoring a virtual machine](vm-monitoring.md#trust).

## Data sent to the provider

- **Alerts:** the rule, its priority and time, and the fields Falco gives: the connection, the
  executable's path and inode, the user's name and id, the process ids and start, and the control
  groups.
- **Attestations,** as the task reads them: the role, the unit, the pid, the executable's path,
  the user id, the host's name, the rule and the time.
- **The operator's file:** `notes.txt`.

Use a provider whose data handling the organization accepts for this material.

## Requirements

- The daemon on the VM as [Monitoring a virtual machine](vm-monitoring.md#requirements) sets it up:
  run by `secops`, uid 1001 in the examples, as a unit of that user's service manager. This
  runbook adds a rule and an attestation socket to its configuration; it does not need that
  runbook's other rules.
- Falco 0.45 or later on the VM, with its modern eBPF probe, run as root by
  `falco-modern-bpf.service`, as Falco's packages install it. This runbook sets Falco's output to
  JSON, which every output of Falco then writes, its journal too, and takes its file output, of
  which Falco has one.
- cgroup v2, which systemd needs to freeze a unit and current distributions mount alone.
- `/proc` mounted without `hidepid`: the shim reads the start, the user and the control group of
  processes of other users.
- `kernel.pid_max` at 4194304, as systemd sets it on 64-bit hosts: see [Shim](#shim).
- The processes the rules are about run in services or scopes of systemd, in the host's PID
  namespace: a process of a container with a namespace of its own is not attested.

## Setup

### Users and directories

As root:

```sh
groupadd -f --system nullrivet-attest
useradd --system --no-create-home --home-dir / --shell /usr/sbin/nologin falco-attest
```

`falco-attest` runs the shim, and is the producer the daemon takes attestations from. Its group
reads Falco's file; only the shim's unit gives it the group `nullrivet-attest`, which reaches the
daemon's socket. `-f` leaves the group as it is when
[Active response from attested alerts](active-response.md) created it.

`/etc/tmpfiles.d/falco-attest.conf` makes the directories at each boot:

```text
d /var/log/falco-attest 2750 root   falco-attest     -
d /run/nullrivet-attest 2750 secops nullrivet-attest -
```

Leave the second line out when `/etc/tmpfiles.d/suricata-attest.conf` holds it: systemd-tmpfiles
takes one line a path.

| Directory | Holds | Written by | Reached by |
|---|---|---|---|
| `/var/log/falco-attest` | Falco's alerts, one JSON record a line | Falco, as root | The group `falco-attest`, to read |
| `/run/nullrivet-attest` | The daemon's attestation socket | The daemon | The group `nullrivet-attest` |

The set-group-ID bit gives the files Falco writes there the group `falco-attest`. Only root writes
in `/var/log/falco-attest`: no other user can add an alert for the shim to attest.

```sh
systemd-tmpfiles --create /etc/tmpfiles.d/falco-attest.conf
```

### Falco

`/etc/falco/config.d/nullrivet-attest.yaml`, owned by root, mode 0644:

```yaml
json_output: true
json_include_output_property: false
json_include_tags_property: false
file_output:
  enabled: true
  keep_alive: false
  filename: /var/log/falco-attest/events.json
append_output:
  - match:
      source: syscall
    extra_fields:
      - proc.pid
      - proc.vpid
      - proc.pid.ts
      - proc.exepath
      - proc.exe_ino
      - proc.exe_ino.ctime
      - user.uid
      - thread.cgroups
```

- **`json_output`** writes each alert as one JSON record a line, with its fields; the text of the
  output and the tags are left out, since the fields hold what they say.
- **`keep_alive: false`** opens the file for each alert and closes it after: with `true`, Falco
  keeps what it writes in a buffer that it empties only when it closes the file, and the shim
  would read the alerts late. Opened for each alert, the file a rotation renamed is let go at once.
- **`append_output`** adds to every alert the fields the shim checks the process by: its pid, in
  the host's namespace and in its own; its start, in nanoseconds since the epoch; the executable's
  path, inode and change time; the effective user; and the control groups.

Falco's unit creates its files with mode 0600, by `UMask=0077`.
`/etc/systemd/system/falco-modern-bpf.service.d/falco-attest.conf` lets the directory's group read
them:

```ini
[Service]
UMask=0027
```

`/etc/falco/rules.d/nullrivet-attested.yaml`, owned by root, mode 0644, holds the rules an
attestation may rest on:

```yaml
- list: nullrivet_mining_ports
  items: [3333, 4444, 5555, 7777, 14444]

- rule: Outbound connection to a mining pool
  desc: A process connects to a port that mining pools serve the Stratum protocol on.
  condition: >
    evt.type = connect and (fd.typechar = 4 or fd.typechar = 6)
    and fd.sport in (nullrivet_mining_ports)
  output: Outbound connection to a mining pool (connection=%fd.name exe=%proc.exepath user=%user.name)
  priority: CRITICAL
  tags: [nullrivet]
```

- **A match that is a compromise.** A connection to a port of a mining pool's Stratum protocol, by
  a host that runs no miner, is one. A port is weak evidence on its own: a host whose services
  reach these ports is not for this rule, or `notes.txt` names them.
- **The priority** gives the alert its severity: `CRITICAL` is sent as `critical`.
- **Names that last.** The shim's settings name each rule by its name, which Falco writes in its
  alerts. A rule whose condition changes takes a new name, so that the records tell which one an
  observation rests on.

Falco does not start with rules it cannot load: check them before restarting.

```sh
falco -V /etc/falco/rules.d/nullrivet-attested.yaml
systemctl daemon-reload
systemctl restart falco-modern-bpf.service
```

### Key and settings

The shim's signing key, readable by its user alone:

```sh
install -d -m 0755 /etc/falco-attest
(umask 077; openssl genpkey -algorithm ed25519 -out /etc/falco-attest/signing.pem)
chown falco-attest:falco-attest /etc/falco-attest/signing.pem
chmod 0400 /etc/falco-attest/signing.pem
openssl pkey -in /etc/falco-attest/signing.pem -pubout -out /etc/falco-attest/signing.pub
chmod 0644 /etc/falco-attest/signing.pub
```

`/etc/falco-attest/shim.json`, owned by root and the group `falco-attest`, mode 0640:

```json
{
  "issuer": "falco-vm01",
  "asset": "vm01",
  "keyId": "falco-vm01-1",
  "falcoUnit": "falco-modern-bpf.service",
  "rules": ["Outbound connection to a mining pool"]
}
```

- **`issuer`**: the shim, and **`keyId`**: its key, as a verifier would look them up.
- **`asset`**: the host, as the daemon's `response.asset` names it.
- **`falcoUnit`**: the unit that runs Falco, whose run the shim names as the sensor's.
- **`rules`**: the rules of the attested rules file, by name.

### Filter

`/usr/local/lib/falco-attest/alerts.jq`, owned by root, in a directory created with
`install -d /usr/local/lib/falco-attest`:

```jq
# An event past the limit has its data sent as text, marked and cut from its end until it fits. The
# limit keeps the event under 16 KiB with its attestation, which takes less than 5 KiB with the
# longest path, rule and unit it attests.
def fit($limit):
  if (tojson | utf8bytelength) <= $limit then .
  elif (.data | type) != "string" then .data |= "(cut to fit the event's limit) " + tojson | fit($limit)
  elif (.data | length) > 0 then .data |= .[:(length / 2 | floor)] | fit($limit)
  else . end;

# Falco's priorities, as the daemon's severities.
def severity:
  {"Emergency": "critical", "Alert": "critical", "Critical": "critical", "Error": "high",
   "Warning": "medium", "Notice": "low", "Informational": "info", "Debug": "info"}[.priority]
  // "info";

def field($name): .output_fields[$name];

# A field Falco filled: one it could not fill, as of a process it learned of from a dropped event,
# is null or 0.
def positive($name): field($name) | type == "number" and . > 0;

# The process's control group at the alert. On cgroup v2 Falco names it once per controller: the
# longest is the group itself, the others the nearest group above it that enables the controller.
def cgroup:
  [field("thread.cgroups") | strings | split(" ")[]
   | capture("^[a-z_]+=(?<path>/[^\t\n]*)$").path]
  | max_by(length);

# What the shim attests: a process of the host's PID namespace that a rule of the list fired on,
# with every field the shim checks it by. Numbers past 2^53 are taken with tostring, which keeps
# the digits Falco wrote. A claim the daemon refuses would drop the whole event, which no task
# would read: a rule's name outside printable ASCII, a user id of 2^32 - 1, which names no user,
# and a path past 1,024 bytes or with a control character, of C0 or C1, are sent without
# attestation instead.
def attestable:
  .source == "syscall"
  and (.rule as $rule | $conf.rules | any(. == $rule))
  and (.rule | test("^[!-~]([ -~]{0,126}[!-~])?$"))
  and positive("proc.pid") and field("proc.vpid") == field("proc.pid")
  and positive("proc.pid.ts") and positive("evt.time")
  and (field("user.uid") | type == "number" and . >= 0 and . < 4294967295)
  and (field("proc.exepath") | type == "string" and startswith("/") and utf8bytelength <= 1024
       and (explode | any(. < 32 or (. >= 127 and . < 160)) | not))
  and positive("proc.exe_ino") and positive("proc.exe_ino.ctime")
  and (cgroup | type == "string")
  and (.time | type == "string"
       and test("^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d(\\.\\d{1,9})?Z$"));

{
  source: "falco",
  key: ([.rule, field("proc.pid"), field("proc.pid.ts")] | map(tostring) | join("/") | .[0:256]),
  severity: severity,
  data: {time, rule, priority, output_fields}
} as $event
| ($event | fit(11264) | tojson) as $line
| if attestable then
    {
      issuer: $conf.issuer,
      asset: $conf.asset,
      source: "falco",
      severity: severity,
      role: "process",
      rule: .rule,
      observedAt: .time,
      pid: field("proc.pid"),
      startedAt: (field("proc.pid.ts") | tostring),
      uid: field("user.uid"),
      exe: field("proc.exepath"),
      exeIno: (field("proc.exe_ino") | tostring),
      exeCtime: (field("proc.exe_ino.ctime") | tostring)
    } as $claims
    | ([$claims.pid, $claims.startedAt, (field("evt.time") | tostring), $claims.uid, cgroup]
       | map(tostring) | join("\t")) as $checked
    | "attest\t\($line)\t\($claims | tojson)\t\($checked)"
  else "event\t\($line)" end
```

- Every alert is sent as an event of the source `falco`, attested or not: the task reads them all,
  and may propose only on the attested ones.
- `key` holds back a repeat of one rule for one process, by its pid and its start, for the rule's
  `dedupSeconds`.
- An attestation names the process in the role `process`, with the rule's name as `rule` and
  Falco's time of the alert as `observedAt`. The shim adds the boot, the start in clock ticks, the
  unit and its run, the control group's id and the sensor's run.
- **Numbers of 64 bits,** Falco's start, the executable's inode and change time, are written as
  decimal strings, with the digits Falco wrote: a JSON number past 2^53 loses its last digits in
  most readers. `jq` keeps them from 1.7 on; 1.6 rounds them.
- **Not attested:** an alert of a rule the settings do not list; a process of another PID
  namespace; a field Falco left empty or 0, as it does for a process it learned of from an event it
  dropped; a time not in UTC; and what the daemon would refuse, dropping the whole event with it: a
  rule's name outside printable ASCII, a user id of 2^32 - 1, and an executable's path past 1,024
  bytes or with a control character.
- Each line holds the kind, the event and, for an alert to attest, its claims, then the pid,
  Falco's start of the process, the alert's time, the user and the control group the shim checks,
  separated by tabs, which JSON written by `jq` holds only escaped.

### Shim

`/usr/local/lib/falco-attest/shim`, owned by root, mode 0755:

```bash
#!/bin/bash
# Reads Falco's alerts on stdin, one JSON record a line, and writes the daemon's events on stdout:
# each alert an event, with an attestation of its process and of the unit the process runs in when
# the alert passes the checks of alerts.jq and the process is still the one Falco observed.
set -euo pipefail

settings=/etc/falco-attest/shim.json
work=$RUNTIME_DIRECTORY
key_id=$(jq -er '.keyId' "$settings")
falco=$(jq -er '.falcoUnit' "$settings")
boot_id=$(< /proc/sys/kernel/random/boot_id)
ticks=$(getconf CLK_TCK)
# How far apart, in nanoseconds, the process's start may be by Falco and by /proc, and how long
# after the alert it may have started: what reading the clocks costs, within the 10 ms /proc
# counts in. A process that started later than this after the alert took the pid of the one
# observed.
tolerance=250000000

log() { printf '%s\n' "$*" >&2; }

# The start of process `$1` in clock ticks since boot: the 22nd field of /proc/<pid>/stat, read
# after the last ")", as the command name before it may hold spaces and parentheses.
starttime() {
  local stat fields
  { stat=$(< "/proc/$1/stat"); } 2>/dev/null || return 1
  read -r -a fields <<<"${stat##*) }"
  [[ ${fields[19]:-} =~ ^[0-9]+$ ]] || return 1
  printf '%s' "${fields[19]}"
}

# The control group of process `$1`, from its cgroup v2 line.
cgroup_of() {
  local line
  while IFS= read -r line; do
    if [[ $line == 0::/* ]]; then
      printf '%s' "${line#0::}"
      return 0
    fi
  done < "/proc/$1/cgroup"
  return 1
}

# The run of Falco that observed an alert at `$1` nanoseconds since the epoch: the invocation of
# its unit running now, which began before the alert. An alert of an earlier run, read again, is
# never given the run of this one. systemd gives the start in whole seconds, rounded down: an alert
# is taken as of this run only after the second the run began in, when Falco is still loading its
# rules and has none.
sensor() {
  local name value run='' since=''
  while IFS='=' read -r name value; do
    case $name in
      InvocationID) run=$value ;;
      ExecMainStartTimestamp) since=${value#@} ;;
    esac
  done < <(systemctl show --timestamp=unix -p InvocationID,ExecMainStartTimestamp "$falco")
  [[ $run =~ ^[0-9a-f]{32}$ && $since =~ ^[0-9]+$ ]] || return 1
  (( $1 >= (since + 1) * 1000000000 )) || return 1
  printf 'falco:%s' "$run"
}

# The claims `$1` of alerts.jq completed with the process `$2` and its unit, as the shim finds them
# now, or nothing when it is no longer the process Falco observed: it ended, another took its
# pid, or it changed user or control group. `$3` is Falco's start of it and `$4` the alert's time,
# in nanoseconds since the epoch; `$5` its effective user and `$6` its control group at the alert.
# Its start is read again once systemd named its unit, so that the unit is the one of the process
# read before, which lived throughout.
resolve() {
  local claims=$1 pid=$2 started=$3 at=$4 uid=$5 group=$6
  local before after up now start euid current inode path unit invocation control
  before=$(starttime "$pid") || { log "process $pid ended before it was attested"; return 1; }
  read -r up _ < /proc/uptime
  now=${EPOCHREALTIME//[!0-9]/}
  # The ticks taken apart by the second, so that no product passes 2^63: the ticks times 10^9
  # would, at 100 ticks a second, within three years of the boot.
  start=$(( now * 1000 - 10#${up//[!0-9]/} * 10000000
            + before / ticks * 1000000000 + before % ticks * 1000000000 / ticks ))
  if (( start - started > tolerance || started - start > tolerance || start > at + tolerance )); then
    log "process $pid started at $start, not as Falco observed it: at $started, before its alert at $at"
    return 1
  fi
  euid=$(awk '/^Uid:/ { print $3 }' "/proc/$pid/status" 2>/dev/null) || return 1
  [[ $euid == "$uid" ]] || { log "process $pid runs as $euid, not as its alert says, $uid"; return 1; }
  current=$(cgroup_of "$pid" 2>/dev/null) || return 1
  [[ $current == "$group" ]] || { log "process $pid is in $current, not in $group"; return 1; }
  inode=$(stat -c %i "/sys/fs/cgroup$current") || return 1
  path=$(busctl --json=short call org.freedesktop.systemd1 /org/freedesktop/systemd1 \
    org.freedesktop.systemd1.Manager GetUnitByPID u "$pid" | jq -er '.data[0]') || return 1
  IFS=$'\t' read -r unit invocation < <(
    busctl --json=short get-property org.freedesktop.systemd1 "$path" \
      org.freedesktop.systemd1.Unit Id InvocationID \
    | jq -ers '[.[0].data, (.[1].data | map("0123456789abcdef"[. / 16 | floor:(. / 16 | floor) + 1]
        + "0123456789abcdef"[. % 16:. % 16 + 1]) | join(""))] | join("\t")') || return 1
  case $unit in
    *.service) control=Service ;;
    *.scope) control=Scope ;;
    *) log "process $pid runs in $unit, neither a service nor a scope"; return 1 ;;
  esac
  control=$(busctl --json=short get-property org.freedesktop.systemd1 "$path" \
    "org.freedesktop.systemd1.$control" ControlGroup | jq -er '.data') || return 1
  if [[ $current != "$control" && $current != "$control"/* ]]; then
    log "process $pid is in $current, outside $unit, whose group is $control"
    return 1
  fi
  [[ $invocation =~ ^[0-9a-f]{32}$ ]] || { log "$unit has no invocation"; return 1; }
  after=$(starttime "$pid") || { log "process $pid ended while it was attested"; return 1; }
  if [[ $after != "$before" || $(cgroup_of "$pid" 2>/dev/null) != "$current" ]]; then
    log "process $pid changed while it was attested"
    return 1
  fi
  jq -c --arg bootId "$boot_id" --arg starttime "$before" --arg unit "$unit" \
    --arg invocationId "$invocation" --arg cgroupId "$inode" \
    '. + {bootId: $bootId, starttime: $starttime, unit: $unit, invocationId: $invocationId,
          cgroupId: $cgroupId}' <<<"$claims"
}

# The event `$1` with the attestation of the claims `$2`, for the sensor run `$3`. The signature
# covers the prefix and the claims' bytes, which travel in base64url as they were signed. OpenSSL
# signs a one-shot algorithm such as Ed25519 from a file: from a pipe, some versions sign nothing.
attested() {
  local claims signature
  claims=$(jq -c --arg sensor "$3" '.sensor = $sensor' <<<"$2") || return 1
  printf 'nullrivet.attestation.v1\n%s' "$claims" > "$work/message"
  openssl pkeyutl -sign -rawin -inkey /etc/falco-attest/signing.pem \
    -in "$work/message" -out "$work/signature" || return 1
  [[ $(stat -c %s "$work/signature") == 64 ]] || return 1
  signature=$(basenc --base64url -w0 "$work/signature" | tr -d =)
  jq -c --arg payload "$(printf '%s' "$claims" | basenc --base64url -w0 | tr -d =)" \
    --arg keyId "$key_id" --arg signature "$signature" \
    '. + {attestation: {v: 1, payload: $payload, keyId: $keyId, signature: $signature}}' <<<"$1"
}

jq -r --unbuffered --argjson conf "$(< "$settings")" -f /usr/local/lib/falco-attest/alerts.jq \
| while IFS=$'\t' read -r kind event claims pid started at uid group; do
    if [[ $kind == attest ]]; then
      if ! run=$(sensor "$at"); then
        log "the alert at $at is not of the run of $falco running now; it is sent without attestation"
        printf '%s\n' "$event"
      elif ! resolved=$(resolve "$claims" "$pid" "$started" "$at" "$uid" "$group"); then
        log "the process of an alert could not be attested; it is sent without attestation"
        printf '%s\n' "$event"
      else
        attested "$event" "$resolved" "$run" \
          || { log "an alert could not be signed; it is sent without attestation"; printf '%s\n' "$event"; }
      fi
    else
      printf '%s\n' "$event"
    fi
  done
```

- **The process, still the one Falco observed.** Falco gives the process's start in nanoseconds
  since the epoch; `/proc` gives it in ticks of 10 ms since the boot, which the shim turns to the
  same clock. The two must agree within 250 ms, and the process must have started no later than
  250 ms after the alert: a process that ended is not attested, nor one that took its pid since.
  The two clocks were measured a few milliseconds apart; the 250 ms leave room for the tick and the
  conversion. Another process could pass for the one observed only by taking its pid within 250 ms
  of its start, which takes the pids to wrap around `kernel.pid_max` in that time: 4,194,304 of
  them, as systemd sets it on 64-bit hosts.
- **Its user and its group.** The process's effective user and its control group must be the
  alert's: a process that changed user since, as by running a set-user-ID program, or was moved to
  another group, is not attested.
- **Its unit.** systemd names the unit of a pid. A pid can name another process by the time
  systemd reads it, once the process ended and another took its pid. systemd also names the unit
  of a pidfd, `GetUnitByPIDFD`, which cannot, but a shell holds no pidfd. The shim reads the
  process's start and its control group before it asks and again after: the same after, the pid
  named the same process throughout, and the unit is its own. A process that took the pid between
  the two reads would have another start. The unit must be a service or a scope whose control group
  holds the process's.
- **The unit's run** is its `InvocationID`, which systemd gives each start of the unit: the daemon
  compares it with the unit's when it decides, and a unit started again since is no longer the one
  the sensor observed.
- **The sensor's run** is the invocation of `falco-modern-bpf.service` running when the shim reads
  the alert, which must have begun before the alert. systemd gives the start of the run to the
  second, so an alert in the second a run began is not attested; Falco is still loading its rules
  then. An alert of an earlier run is sent without attestation, and the shim's journal says so.
- **The clock.** Falco turns its kernel clock into the epoch when it starts, and the shim turns
  `/proc`'s with the clock it reads at each alert. A step of the system's clock since Falco
  started, as an NTP correction past 250 ms, puts the two apart: alerts are sent without
  attestation, and the journal says their processes did not start as Falco observed them, until
  Falco restarts.
- **The payload** is the claims' bytes as the shim signed them, as in
  [the network runbook's shim](active-response.md#shim). The daemon reads the claims from it and
  refuses them unless they repeat the event's source and severity.

`/etc/systemd/system/falco-attest.service`:

```ini
[Unit]
Description=Falco's alerts, attested, to the nullrivet daemon
After=falco-modern-bpf.service

[Service]
User=falco-attest
SupplementaryGroups=nullrivet-attest
RuntimeDirectory=falco-attest-sign
RuntimeDirectoryMode=0700
ExecStart=/bin/bash -c 'socat -u - UNIX-CONNECT:/run/nullrivet-attest/attest.sock,retry=120,interval=1 < <(tail -n0 -F /var/log/falco-attest/events.json | /usr/local/lib/falco-attest/shim)'
Restart=always
RestartSec=1
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes

[Install]
WantedBy=multi-user.target
```

- **Each alert is read once.** `tail -n0 -F` starts at the file's end, and follows from its
  beginning the file that takes its name after a rotation: a restart of the shim does not read
  again what it read before. What Falco writes while the shim does not run is not read.
- The message to sign and its signature are written in the unit's runtime directory, which only
  the shim's user enters.
- The connection to the daemon's socket behaves as `auth-shim`'s in
  [Monitoring a virtual machine](vm-monitoring.md#logins-and-sudo): it waits up to two minutes for
  the socket, and once the daemon stops, `socat` ends at its next write, with the shim: the first
  alert after each stop or restart of the daemon is lost.

### Rotation

`/etc/logrotate.d/falco-attest` renames the file each day and keeps a week of them:

```text
/var/log/falco-attest/events.json {
    daily
    rotate 7
    missingok
    notifempty
    compress
    delaycompress
    create 0640 root falco-attest
}
```

Renamed, not copied: Falco opens the file by its name for each alert, and the shim follows the
name. `copytruncate` would lose the alerts written between the copy and the truncation.

### Daemon configuration

In `~/.config/nullrivet/daemon.json` of `secops`, the attestation socket, the host and the shim as
a producer:

```json
"response": {
  "asset": "vm01",
  "attestations": {
    "socket": "/run/nullrivet-attest/attest.sock",
    "producers": [{ "user": "falco-attest", "sources": ["falco"] }]
  }
}
```

With [Active response from attested alerts](active-response.md) set up too, `producers` lists both
shims, each for its own source.

The rule, under `rules`:

```json
{
  "id": "processes",
  "source": "falco",
  "preset": "monitor",
  "cwd": "/home/secops/monitor/processes",
  "model": "anthropic/claude-sonnet-5-5",
  "objective": "Each line of the input is an alert of Falco on a process of this host. notes.txt in the working directory says what the host runs, and which of its services are expected to do what an alert shows. Record a finding for each alert that shows a compromise, naming the process, its executable, its unit and the rule in its evidence. When an attested process shows a compromise that freezing its unit would contain, propose systemd.freeze_unit for that unit, for the finding that names it. Propose nothing for what notes.txt accounts for.",
  "batch": { "events": 50, "seconds": 60, "bytes": 65536 },
  "dedupSeconds": 600,
  "timeout": "5m",
  "maxTokens": 100000,
  "maxSeverity": "high",
  "response": {
    "mode": "recommend",
    "actions": {
      "systemd.freeze_unit": { "maxSeconds": 3600, "minSourceSeverity": "high", "maxEventAgeSeconds": 300 }
    }
  }
}
```

and a route for the decisions, under `notifications.routes`:

```json
{ "events": ["response.recommended", "response.refused"], "channels": ["oncall"] }
```

- **`mode`.** A freeze is given in the `recommend` mode only: a rule with `systemd.freeze_unit` in
  the `approval` or the `automatic` mode fails `--check`, with code 2, and the broker refuses a
  policy that names it.
- **`producers`.** The daemon takes events on the attestation socket from `falco-attest` alone,
  and from it only of the source `falco`.
- **`minSourceSeverity`.** The event that attested the process must be `high` or more as Falco gave
  it: the rule above is `critical`.
- **`maxEventAgeSeconds`.** A process changes fast: past 5 minutes, it may have ended and its unit
  restarted. A session that waited longer in the queue, or for the budget, is refused as `stale`.
- **`maxSeconds`.** The longest freeze a proposal may ask, and the only limit the task is told.
  Nothing ends a freeze the operator makes: the duration is what the operator holds it to.
- **`dedupSeconds`.** A repeat of one rule for one process within 10 minutes reaches no new
  session: a miner connects to its pool again and again.

The rule's working directory, as `secops`, outside any git repository:

```sh
mkdir -p ~/monitor/processes
chmod 700 ~/monitor
```

`~/monitor/processes/notes.txt`, mode 0600, says what the host runs:

```text
vm01 serves the organization's site with nginx.service.
backup.service runs each night and sends the backups to 192.0.2.10 on port 4444.
```

## Run

As root:

```sh
systemctl daemon-reload
systemctl enable --now falco-attest.service
```

As `secops`:

```sh
(
  set -a
  . ~/.config/nullrivet/daemon.env
  nullrivet --daemon ~/.config/nullrivet/daemon.json --check
)
systemctl --user restart nullrivet-daemon
```

As root, a unit whose process connects to a pool's port, here of an address of documentation that
no host answers, and stays:

```sh
systemd-run --unit=freeze-test -p User=nobody python3 -I -c 'import socket, time; s = socket.socket(); s.setblocking(False); s.connect_ex(("192.0.2.1", 3333)); time.sleep(600)'
```

The alert reaches the rule `processes` attested; its finding, the recommendation and their
notifications reach the channel. The recommendation's text ends with its facts:

```text
Action: systemd.freeze_unit
Target: freeze-test.service
PID: 5835
Executable: /usr/bin/python3[.]13
UID: 65534
Sensor: falco-vm01, rule Outbound connection to a mining pool, at 2026-12-08T14:45:30.066Z
Restart: no
Delegated: no
Tasks: 1
Eligible: yes
Requested duration: 600 s
Freezes every process of the unit. The service may become unavailable.
Recommendation only. No action was executed.
```

`systemctl stop freeze-test.service` ends the test.

## Review

```sh
jq -c 'select(.type == "response" and .action == "systemd.freeze_unit") | {at, rule, decision, refusal, unit, seconds, pid: .evidence.process.pid, exe: .evidence.process.exe, eligibility: .eligibility.status, reasons: .eligibility.reasons}' \
  ~/.local/state/nullrivet/records.jsonl
journalctl -u falco-attest --since today
```

- A `response` record holds the proposal, the decision, and the observation it rested on: the
  issuer, the sensor's run, the rule and the time, with the key id, and under `process` the boot,
  the pid, its start by `/proc` and by Falco, the user, the executable with its inode and change
  time, the unit's run and the control group's id. `eligibility` is the unit as the daemon read it,
  with its properties. See [Records](../DAEMON.md#records).
- `refusal` says why a proposal was refused:

| Refusal | Meaning |
|---|---|
| `not-attested` | No attestation of an event the task was given names the unit: the alert was not attested, or the unit is not the alert's. |
| `asset` | The attestation is about another host than `response.asset`. |
| `severity` | The attested event's own severity is under `minSourceSeverity`. |
| `stale` | The observation is older than `maxEventAgeSeconds`. |
| `ahead` | The observation is dated more than a minute after the daemon's clock. |
| `consumed` | A response already rested on that observation. |
| `repeated` | The session recommended a freeze of the same run of the unit already. |

- `eligibility.status` says whether a freeze of the unit, read when the daemon decided, could be
  undone: `eligible`, `ineligible` with the reasons, or `unknown` when the daemon could not read the
  unit, with the error, which is never taken as eligible.

| Reason | Meaning |
|---|---|
| `the unit is <state>` | systemd has not loaded the unit, as one removed since. |
| `the unit runs another invocation than the one the sensor observed` | The unit stopped, or started again, since the alert: the process observed is not in it. |
| `the unit is <state> (<sub-state>)` | The unit does not run. |
| `the unit's freezer state is <state>` | The unit is frozen already, or being frozen or thawed. |
| `Restart=<setting>: ...` | A frozen unit whose processes die, as when a process of the same user kills them, stays frozen: systemd refuses to start, stop or thaw it until the host reboots. |
| `the unit delegates its control group` | Its processes manage their own control groups, and may undo a freeze. |
| `the process observed runs as root` | A process of root may undo a freeze. |

- The `stats` records count the decisions under `responses`, and under `inputs.attestations` the
  connections the socket refused: `unauthorized` counts those of a user that is not a producer.

## Completion

The recommendations are in place when:

- `--check` passes, and `systemctl is-active falco-attest` says `active`;
- the test above gave a `processes` session with a finding, a `response` record `recommended`
  whose `evidence.process.pid` is the test's process and whose `eligibility.status` is `eligible`,
  and a `response.recommended` notification on the channel with the lines above;
- the test run with `-p Restart=on-failure` gave a record `recommended` with `eligibility.status`
  `ineligible` and the reason `Restart=on-failure`;
- after `systemctl restart falco-modern-bpf.service`, the test gave a record whose
  `evidence.sensor` is `falco:` and the new `systemctl show -P InvocationID falco-modern-bpf.service`,
  and after `logrotate -f /etc/logrotate.d/falco-attest` an attested one again;
- after a day, the shim's journal holds no `not as Falco observed it`, and the `stats` records show
  no `unauthorized` connection.

The channel holds back, as a repeat, a recommendation of the same run of the unit, read with the
same eligibility, within 10 minutes: the records hold each.

## Escalation

- **`response.recommended`, eligible:** the operator confirms the compromise from the finding and
  the unit's processes, as `systemd-cgls -u <unit>` lists them. To keep the processes for an
  investigation, `systemctl freeze <unit>` stops every process of the unit where it is, its memory
  and open files with it, and `systemctl thaw <unit>` lets them run again. A frozen service answers
  no one: what depends on it fails meanwhile. Stopping the unit ends its processes instead.
- **`response.recommended`, ineligible:** the reasons say what a freeze would risk. Do not freeze a
  unit with a restart setting: should its processes die while it is frozen, the unit stays frozen
  until the host reboots. Contain it otherwise, as by stopping it or isolating the host. A unit
  that runs another invocation, or none, no longer holds the process observed: look at what runs
  in it now before acting.
- **`response.recommended`, unknown:** the daemon could not read the unit, as the reason says;
  `systemctl show <unit>` reads it.
- **`response.refused`:** most often `not-attested`, of an alert the shim could not attest, which
  its journal says, or of a unit the alert does not name. `repeated` is a second proposal of the
  same run of a unit in a session, which adds nothing to the first. A refused proposal of a unit
  that is compromised is still the operator's to judge, from the finding.
- **The shim's journal says processes did not start as Falco observed them,** for every alert: the
  clock stepped since Falco started. Restart `falco-modern-bpf.service`.
- **`unauthorized` connections** on the attestation socket: a program of a user that is not a
  producer reached the socket's directory, which only root, `secops` and the group
  `nullrivet-attest` enter. The incident process.

## Limitations

- **Nothing is frozen.** Neither the daemon, its tasks nor the response broker freezes a unit: a
  recommendation waits for the operator.
- **One freezer state a unit.** systemd keeps no owner of a freeze: any thaw of a unit undoes the
  freeze the operator made, and the operator's thaw undoes one another administrator made.
- **The unit is read once,** when the daemon decides: it may have changed by the time the operator
  reads the notification.
- **The daemon's memory.** Which observations a response rested on, and which runs of units a
  session recommended, is kept in memory: after the daemon restarts, an observation younger than
  `maxEventAgeSeconds` that the task is given again can support a second recommendation.
- **Short processes.** A process that ended before the shim read its alert, within tens of
  milliseconds, is not attested: a program that connects and exits leaves its unit unnamed.
- **Lost alerts.** What Falco writes while the shim does not run is not read, and the shim loses the
  first alert it writes after the daemon stops or restarts. Falco drops events when it falls behind:
  a process it learned of from an event it dropped lacks fields the shim checks, and its alerts are
  sent without attestation. A lost alert is one recommendation fewer, never one more.
- **What the rule tells.** The process's identity is the attestation's; the rule's match is what
  says the process did harm, and a process that does none can match it.
- **Containers.** A process of another PID namespace is not attested.
- **The executable** is the image Falco observed, not the file at its path now; its inode names a
  file of one file system only.
- **A step of the clock** after Falco started leaves the alerts without attestation until Falco
  restarts.
- **Falco and root.** Falco runs as root, and root can change everything this runbook installs:
  the attestation is as trustworthy as Falco on the VM.
