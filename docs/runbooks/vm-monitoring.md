# Monitoring a virtual machine

Watch a Linux server, a cloud or hypervisor VM, with the daemon running on the machine itself:
failed services, logins and `sudo`, changes to what decides who can log in and what runs, and the
host's health. Trusted collectors gather each signal; the daemon's tasks explain it, and the
findings reach the operator's channels.

| | |
|---|---|
| Preset | `monitor`: `readonly` mode, `inspect` sandbox, for every rule |
| Runs as | The daemon, `nullrivet --daemon`, as a unit of the user's service manager on the VM |
| Network | None for the tasks; the daemon reaches the model's provider and the notification channels |
| Requires | Linux with systemd, Bubblewrap 0.8 or later, `jq` 1.6 or later, `socat`, `bash`, `flock` and `setpriv` of util-linux, `openssl` for certificates, root to install the collectors |

## Objective

Three collectors, installed by root, send events to the daemon's socket:

| Collector | Signal | Rule |
|---|---|---|
| `unit-triage`, started by `OnFailure=` | A watched unit failed | `unit-failures` |
| `auth-shim`, following the journal | An SSH login, a `sudo` command or a failed `sudo` authentication | `access` |
| `vm-drift`, every hour | A change to the approved baseline, or a health problem | `drift` |

The collectors decide what is an event: a failure, a login, a difference from the baseline, a disk
past 85%. The tasks read each event as data, with the operator's description of the host in their
working directory, and record a finding for what needs a person: an access nobody expected, a
change nothing explains, a failure and its cause. The daemon routes the findings.

`auth-shim` and `vm-drift` also send [canaries](#canaries): events of their own, through their
whole path, that the daemon passes on to checks outside the VM. A check alerts when its canaries
stop arriving, whatever part of the collector's path broke. A canary opens no session.

Nothing in this runbook changes the VM. In `readonly` mode the tasks run no commands; their sandbox
shows none of the host's processes, journal or files beyond `/usr` and their working directory.
Containing, restarting and approving are the operator's.

Metrics over time, such as CPU, latency or a disk's growth, belong to a monitoring system, such as
Prometheus or Zabbix; this runbook covers the events that need to be read.

## Trust

- **Trusted:** the collectors, the shim's filter, their units and the baseline, all owned by root
  and out of the daemon's user's reach; the severity each collector gives; and the operator's
  `expected-access.txt` and `notes.txt`, which tell the tasks what is expected. Whoever can write
  those two files can make an access or a change look expected: they are the daemon's user's, mode
  0600.
- **Untrusted:** what the events carry. A `sudo` command line is written by its user, an SSH key's
  comment by whoever made the key, a file name in a cron directory by whoever created it, and a
  unit's journal by anyone who sends it input. The daemon gives them to the tasks as data.
- **The severity floor.** `vm-drift` sends a change to accounts, privileged groups, `sudoers`, SSH
  keys, set-user-ID files or `/etc/ld.so.preload` as `high`. Its finding is routed as `high` at
  least, whatever the model says of it, and a batch without one is sent as `alert.unconfirmed`.
- **The provider's key** is on the VM, in the daemon's environment file. A key made for this use,
  with a spending limit at the provider, bounds what its theft costs.

## Data sent to the provider

- **Logins and `sudo`:** user names, source addresses, key fingerprints, and `sudo` command lines,
  which can hold a password typed as an argument.
- **Changes:** account names, home directories and shells; listening addresses with process names;
  `sudoers` rules; SSH key fingerprints and comments; paths and SHA-256 of unit, cron and
  set-user-ID files; kernel module names; the package manager's latest log lines.
- **Health and failures:** mount points and usage, failed unit names, kernel out-of-memory messages,
  certificate paths and expiry dates, and the journal of a failed unit, as
  [Failed systemd unit](unit-failure-triage.md) describes.
- **The operator's files:** `expected-access.txt` and `notes.txt`.

Use a provider whose data handling the organization accepts for this material.

## Requirements

- nullrivet installed on the VM; see [Installation](../../README.md#installation). Bubblewrap needs
  unprivileged user namespaces; some distributions, Ubuntu among them, restrict them through
  AppArmor, and a session whose sandbox cannot start says which requirement is missing.
- A Linux user without privileges that runs the daemon, `secops` with uid 1001 in the examples,
  with the user's service manager running (`loginctl enable-linger secops`). The collectors reach
  the daemon's socket under `/run/user/1001`, which exists while that manager runs.
- Memory for one session at a time beside the VM's own work: the configuration runs one
  (`concurrency` 1), each a process with its sandbox.
- Four checks of the VM from outside it, each with its own URL, that expect a signal the VM sends at
  a regular interval and alert when one does not arrive: one for the signal
  `nullrivet-heartbeat@.timer` sends while the daemon's unit is active (see
  [As a unit](../DAEMON.md#as-a-unit)), one for the beats of the daemon's
  [heartbeat](../DAEMON.md#heartbeat), and one for each collector's [canaries](#canaries). And the
  VM's logs shipped off it when the organization collects them. A root compromise of the VM can stop
  every part of this runbook. An uptime monitor that probes the VM is not enough: a VM whose
  outbound traffic is blocked still answers it, and notifies nothing.

## Setup

### Directories and the operator's files

As `secops`:

```sh
mkdir -p ~/.config/nullrivet ~/.local/state/nullrivet ~/monitor/access ~/monitor/drift ~/monitor/units
chmod 700 ~/.config/nullrivet ~/.local/state/nullrivet ~/monitor
```

Each rule's tasks see their own directory under `~/monitor`, read-only, and read what is there. No
directory may be inside a git repository, which the sandbox would expose whole.

`~/monitor/access/expected-access.txt`, mode 0600, says who logs in, from where and with which key,
and what they run with `sudo`:

```text
SSH logins
- alice, from 198.51.100.0/24 (the office) or 203.0.113.5 (the VPN), with the key SHA256:Zx9exampleFingerprint
- deploy, from 192.0.2.10 (the CI runner), with the key SHA256:Qk2exampleFingerprint

sudo
- alice may run any command.
- deploy runs only: /usr/bin/systemctl restart app.service
```

`~/monitor/drift/notes.txt`, mode 0600, says what the VM runs and how it changes:

```text
vm01 runs app.service, an HTTP API behind nginx on ports 80 and 443, and PostgreSQL on 127.0.0.1:5432.
Security updates are installed every night by unattended-upgrades; other changes are made by alice.
The certificates are renewed by certbot.timer 30 days before they expire.
```

`~/monitor/units` stays empty; see [Failed systemd unit](unit-failure-triage.md#directories).

### Failed units

Install the collector, its unit and a drop-in for each watched unit as
[Failed systemd unit](unit-failure-triage.md#collector) describes. Its rule follows below, with
`~/monitor/units` as its working directory.

### Logins and sudo

The filter, `/usr/local/lib/vm-monitor/auth.jq`, owned by root, in a directory created with
`sudo install -d /usr/local/lib/vm-monitor`:

```jq
# An event past the limit has its data sent as text, marked and cut from its end until it fits. The
# limit leaves a byte for the line break, which the daemon counts in a batch.
def fit($limit):
  if (tojson | utf8bytelength) <= $limit then .
  elif (.data | type) != "string" then .data |= "(cut to fit the event's limit) " + tojson | fit($limit)
  elif (.data | length) > 0 then .data |= .[:(length / 2 | floor)] | fit($limit)
  else . end;

# A canary: an entry the canary's timer writes as root, sent with the time the journal received it.
# The journal sets _UID from the writer's credentials: another user's entry under that name is not
# one, and is left out.
if .SYSLOG_IDENTIFIER == "nullrivet-canary" then
  select(._UID == "0")
  | {source: "canary.auth", key: ._HOSTNAME,
     data: {at: (.__REALTIME_TIMESTAMP | tonumber / 1000000 | floor | todate)}}
else
  (.MESSAGE | if type == "string" then . else "" end) as $message
  | (.SYSLOG_IDENTIFIER // "") as $program
  | select(
      ($message | startswith("Accepted "))
      or ($program == "sudo"
          and ($message | test("COMMAND=|authentication failure|incorrect password attempt")))
    )
  | (($message | capture("for (?<user>\\S+) from (?<address>\\S+) port")) // {user: "-", address: "-"})
    as $from
  | {
      source: "auth",
      key: (if $program == "sudo" then "sudo/" + $message else "login/\($from.user)/\($from.address)" end
            | .[0:256]),
      severity: (if ($message | test("COMMAND=")) then "low" else "medium" end),
      data: {host: ._HOSTNAME, time: .__REALTIME_TIMESTAMP, program: $program, message: $message}
    }
  | fit(16383)
end
```

- SSH logins that succeed, and `sudo` commands and failed authentications, are sent. Failed SSH
  logins are not: on a VM reachable from the internet they never stop, and say less than one that
  succeeds.
- `key` holds back a repeat of one user's login from one address, and of one `sudo` command line,
  for the rule's `dedupSeconds`.
- A journal message that is not text, which the journal gives as bytes, is left out. An event that
  would pass 16 KiB with its line break, as a long `sudo` command line makes, is sent with its data
  as text, marked and cut from its end.
- An entry of `nullrivet-canary` written by root is sent as the [canary](#canaries)
  `canary.auth`, with the host's name as its key and the time the journal received it.

`/etc/systemd/system/auth-shim.service`:

```ini
[Unit]
Description=Logins and sudo to the nullrivet daemon
After=user@1001.service

[Service]
User=secops
SupplementaryGroups=systemd-journal
ExecStart=/bin/bash -c 'socat -u - UNIX-CONNECT:/run/user/1001/nullrivet/daemon.sock,retry=120,interval=1 < <(journalctl -f -n 0 -o json SYSLOG_IDENTIFIER=sshd SYSLOG_IDENTIFIER=sshd-session SYSLOG_IDENTIFIER=sudo SYSLOG_IDENTIFIER=nullrivet-canary | jq -c --unbuffered -f /usr/local/lib/vm-monitor/auth.jq)'
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
```

- `sshd-session` is the name OpenSSH 9.8 and later log a connection's messages under.
- The shim reads the system journal through the `systemd-journal` group, which the unit gives it
  alone: the daemon's user is not a member.
- `socat` tries to connect once a second for two minutes, the longest the daemon's unit takes to
  stop, so that a shim started before the daemon, or while it restarts, waits for its socket.
- The shell waits for `socat` alone: when the daemon stops, `socat` ends at its next write, the
  shim ends with it, and it is started again 5 seconds later. As the last command of a pipeline,
  `socat` would end alone, and the commands before it would keep running without a reader, since
  systemd ignores SIGPIPE in a unit by default: the shim would stay active while every entry is
  lost.
- The entry `socat` was writing is lost, and `-n 0` starts at the end of the journal: the entries
  written until the shim starts again are not sent; the journal keeps them.

### Changes and health

`/usr/local/sbin/vm-drift`, owned by root, mode 0755:

```sh
#!/bin/bash
# Compares the host's security-relevant state with the baseline the operator approved, checks its
# health, and sends what needs attention to the nullrivet daemon. Run every hour by vm-drift.timer,
# as root. "vm-drift show" prints the state the last run recorded, against the baseline, with its
# SHA-256; "vm-drift approve <sha256>" makes that state the baseline.

# A state collected in part would be compared, and could be approved, as if it were whole. With
# pipefail, a command that fails anywhere in a pipeline stops the run, and the last state stays.
set -Eeuo pipefail
trap 'echo "vm-drift: the command at line $LINENO failed" >&2' ERR
umask 077
export LC_ALL=C

state=/var/lib/vm-drift
config=/etc/vm-drift
socket=/run/user/1001/nullrivet/daemon.sock

prefix() { awk -v section="$1" '{print section ": " $0}'; }

existing() {
  local path
  for path in "$@"; do
    if [[ -e $path ]]; then printf '%s\n' "$path"; fi
  done
}

# An authorized_keys file lies in a directory its account controls, which can make it a link, a
# FIFO or a large file. It is read once, as that account, without following a link at its end and
# without waiting on a FIFO, 1 MiB at most. What cannot be read that way is recorded as such: it is
# the account's state, not a failure of the collection.
authorized_keys() {
  local uid=$1 gid=$2 file=$3 copy=$state/keys.tmp
  if [[ -L $file ]]; then
    echo "$file symbolic link to $(readlink -- "$file")"
    return
  fi
  if [[ ! -e $file ]]; then return; fi
  if [[ ! -f $file ]]; then
    echo "$file not a regular file"
    return
  fi
  if ! setpriv --reuid="$uid" --regid="$gid" --clear-groups --no-new-privs -- \
    dd if="$file" iflag=fullblock,nofollow,nonblock bs=1048577 count=1 status=none \
    > "$copy" 2> "$copy.err"; then
    echo "$file unreadable: $(tr '\n' ' ' < "$copy.err")"
    return
  fi
  if (( $(stat -c %s "$copy") > 1048576 )); then
    echo "$file larger than 1 MiB"
    return
  fi
  # The file's hash shows a change of a key's options, which keeps its fingerprint.
  echo "$file $(sha256sum < "$copy" | cut -c1-64)"
  # A file without keys makes ssh-keygen fail: its message is part of the state.
  { ssh-keygen -lf "$copy" 2>&1 || true; } | awk -v file="$file" '{print file, $0}'
}

snapshot() {
  local files uid gid home
  ss -Hltnup | awk '{print $1, $5, $7}' | sed -E 's/,pid=[0-9]+,fd=[0-9]+//g' | prefix listening
  getent passwd | awk -F: '{print $1, $3, $4, $6, $7}' | prefix accounts
  getent group | awk -F: '$1 ~ /^(root|sudo|wheel|adm)$/' | prefix groups
  mapfile -t files < <(existing /etc/sudoers /etc/sudoers.d)
  if (( ${#files[@]} )); then
    find "${files[@]}" -maxdepth 1 -type f \
      -exec awk '!/^[[:space:]]*($|#([^i]|$))/ {print FILENAME ": " $0}' {} + | prefix sudoers
  fi
  getent passwd | awk -F: '!seen[$6]++ {print $3, $4, $6}' > "$state/homes.tmp"
  while read -r uid gid home; do
    authorized_keys "$uid" "$gid" "$home/.ssh/authorized_keys"
    authorized_keys "$uid" "$gid" "$home/.ssh/authorized_keys2"
  done < "$state/homes.tmp" | prefix keys
  mapfile -t files < <(existing /etc/systemd/system /etc/systemd/user /usr/local/lib/systemd)
  if (( ${#files[@]} )); then
    find "${files[@]}" -type f -exec sha256sum {} + | prefix units
  fi
  systemctl list-unit-files --state=enabled --no-legend --no-pager | awk '{print $1}' | prefix enabled
  mapfile -t files < <(existing /etc/crontab /etc/cron.d /etc/cron.hourly /etc/cron.daily \
    /etc/cron.weekly /etc/cron.monthly /var/spool/cron)
  if (( ${#files[@]} )); then
    find "${files[@]}" -type f -exec sha256sum {} + | prefix cron
  fi
  find / -xdev -type f \( -perm -4000 -o -perm -2000 \) -exec sha256sum {} + | prefix setuid
  if [[ -e /etc/ld.so.preload ]]; then prefix preload < /etc/ld.so.preload; fi
  cut -d' ' -f1 /proc/modules | prefix modules
}

# A check that fails is a health problem to report, not a reason to stop the run.
health() {
  df -P -x tmpfs -x devtmpfs -x overlay -x squashfs \
    | awk 'NR > 1 && $5 + 0 >= 85 {print "disk", $6, $5}' || echo "check disk failed"
  df -iP -x tmpfs -x devtmpfs -x overlay -x squashfs \
    | awk 'NR > 1 && $5 + 0 >= 85 {print "inodes", $6, $5}' || echo "check inodes failed"
  systemctl --failed --no-legend --plain | awk '{print "failed", $1}' || echo "check units failed"
  journalctl -k --since -1h --no-pager -o cat \
    | awk 'tolower($0) ~ /out of memory|killed process/' | tail -n 5 | prefix oom \
    || echo "check oom failed"
  if [[ -f $config/certificates ]]; then
    local cert
    while read -r cert; do
      if [[ -n $cert ]] && ! openssl x509 -noout -checkend 1209600 -in "$cert" > /dev/null 2>&1; then
        echo "certificate $cert $(openssl x509 -noout -enddate -in "$cert" 2>&1 || true)"
      fi
    done < "$config/certificates"
  fi
}

packages() {
  local log
  for log in /var/log/dpkg.log /var/log/dnf.rpm.log /var/log/pacman.log; do
    if [[ -f $log ]]; then tail -n 30 "$log"; fi
  done
}

# A missing program would otherwise show in the state as the accounts' files being unreadable.
for program in setpriv flock ssh-keygen ss jq socat; do
  if ! command -v "$program" > /dev/null; then
    echo "vm-drift: $program is not installed" >&2
    exit 1
  fi
done

mkdir -p "$state"
# Runs and approvals hold the lock, so that none of them reads a state another is replacing.
exec 9> "$state/lock"
flock 9

case "${1:-}" in
  show)
    if [[ ! -f $state/current ]]; then
      echo "no state recorded: run vm-drift first" >&2
      exit 1
    fi
    if [[ -f $state/baseline ]]; then
      comm -23 "$state/baseline" "$state/current" | sed 's/^/- /'
      comm -13 "$state/baseline" "$state/current" | sed 's/^/+ /'
    else
      cat "$state/current"
    fi
    echo "state $(sha256sum < "$state/current" | cut -c1-64)"
    exit 0
    ;;
  approve)
    reviewed=${2:-}
    if [[ ! $reviewed =~ ^[0-9a-f]{64}$ ]]; then
      echo "usage: vm-drift approve <the SHA-256 that vm-drift show printed>" >&2
      exit 2
    fi
    if [[ ! -f $state/current ]]; then
      echo "no state recorded: run vm-drift first" >&2
      exit 1
    fi
    # The copy is the file hashed and installed, so the baseline is the state reviewed or nothing.
    cp "$state/current" "$state/baseline.tmp"
    approved=$(sha256sum < "$state/baseline.tmp" | cut -c1-64)
    if [[ $approved != "$reviewed" ]]; then
      rm -f "$state/baseline.tmp"
      echo "the state recorded is not the one reviewed: run vm-drift show again" >&2
      exit 1
    fi
    mv "$state/baseline.tmp" "$state/baseline"
    echo "baseline approved: $approved"
    exit 0
    ;;
  '') ;;
  *)
    echo "usage: vm-drift [show | approve <sha256>]" >&2
    exit 2
    ;;
esac

snapshot | sort > "$state/current.tmp"
mv "$state/current.tmp" "$state/current"
if [[ ! -f $state/baseline ]]; then
  echo "no baseline: review the state with vm-drift show, then approve it" >&2
  exit 1
fi

added=$(comm -13 "$state/baseline" "$state/current")
removed=$(comm -23 "$state/baseline" "$state/current")
problems=$(health)
problems=${problems:0:16384}
# The canary of a run that compared the whole state, sent whether or not anything changed: its check
# alerts when the runs stop, fail or cannot reach the daemon.
canary=$(jq -cn --arg host "$(uname -n)" --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  '{source: "canary.drift", key: $host, data: {at: $at}}')
if [[ -z $added$removed$problems ]]; then
  printf '%s\n' "$canary" | socat -u - "UNIX-CONNECT:$socket"
  exit 0
fi

# A change to who can log in or gain privileges, or to what every program loads, is sent as high:
# the daemon routes its finding at that severity at least, and tells the operator when it has none.
severity=medium
if grep -q -E '^(accounts|groups|sudoers|keys|setuid|preload): ' <<< "$added"$'\n'"$removed"; then
  severity=high
fi
# The same changes and problems keep the same key, which the rule's dedupSeconds holds back until
# they change or are approved; a disk's usage is left out of it, as it changes every hour.
key=$(printf '%s\n%s\n%s\n' "$added" "$removed" "$(awk '{print $1, $2}' <<< "$problems")" \
  | sha256sum | cut -c1-64)

# A line past the rule's batch of 128 KiB would be cut on its way to the task: the collector fails
# instead, and its unit shows it.
event=$(jq -cn --arg host "$(uname -n)" --arg key "drift/$key" --arg severity "$severity" \
  --arg added "${added:0:40000}" --arg removed "${removed:0:40000}" \
  --arg health "$problems" --arg packages "$(packages | tail -c 8192)" '
  def fit: if (tojson | utf8bytelength) > 120000 and (.data.added + .data.removed | length) > 0
    then .data.added |= .[:(length / 2 | floor)] | .data.removed |= .[:(length / 2 | floor)] | fit
    else . end;
  {
    source: "drift",
    key: $key,
    severity: $severity,
    data: {host: $host, added: $added, removed: $removed, health: $health, packages: $packages}
  } | fit
  | if (tojson | utf8bytelength) > 131071 then error("the event exceeds 131,071 bytes") else . end')
printf '%s\n%s\n' "$event" "$canary" | socat -u - "UNIX-CONNECT:$socket"
```

- **The state.** Each line holds its section and a fact: a listening socket with its process, an
  account, a member of a privileged group, a `sudoers` rule, an `authorized_keys` file's SHA-256 and
  each of its keys' fingerprint, a unit or cron file's SHA-256, an enabled unit, a set-user-ID or
  set-group-ID file's SHA-256 on the root file system, a line of `/etc/ld.so.preload`, a kernel
  module. Lines added and removed are the changes.
- **A collection that fails** stops the run: with `pipefail`, a command that fails anywhere in a
  pipeline does, and the line it was on is in the unit's journal. The last state stays as it was,
  nothing is sent, and the unit fails, so a state collected in part is never compared or approved.
  A missing program stops the run before anything is collected.
- **Health.** File systems and inodes at 85% or more, failed units, the kernel's out-of-memory kills
  of the last hour, and the certificates listed in `/etc/vm-drift/certificates`, one path per line,
  that expire within 14 days. Read-only images, such as snap's squashfs, are always full, and left
  out. A check that fails is reported as a problem, and the run goes on.
- **SSH keys.** A key's options, such as `from=` or `command=`, restrict it without changing its
  fingerprint: the file's SHA-256 shows that they changed, and the fingerprints which key the file
  holds, without sending the keys. The file lies in a directory its account controls, so it is
  read once, as that account (`setpriv`), without following a link at its end and without waiting
  on a FIFO, 1 MiB at most. A link, a file of another type, a larger file or one its account cannot
  read is recorded as such, as the account's state.
- **The key.** The same changes and problems give the same key, so the rule's `dedupSeconds` of a
  day sends them once a day until they are approved or solved; a new change gives a new key at once.
- **Approval.** `vm-drift show` prints the changes of the last run, or its whole state before the
  first baseline, with the state's SHA-256. `vm-drift approve <sha256>` makes that state the
  baseline only while it is still the last run's: when the timer ran between the review and the
  approval, the state differs, and the approval is refused until the new one is reviewed. The
  approval installs the copy it hashed, at once, and runs and approvals hold a lock, so none of
  them reads a state another is replacing.
- **Size.** The changes are cut to 40,000 bytes each and halved while the event passes 120,000
  bytes; an event that would still pass the batch's 128 KiB is not sent, and the run fails.
- **The canary.** Each run that collects and compares the whole state sends the
  [canary](#canaries) `canary.drift`, with the host's name as its key, after its event when it has
  one. A run that fails, or finds no baseline, sends none.

`/etc/systemd/system/vm-drift.service` and `/etc/systemd/system/vm-drift.timer`:

```ini
[Unit]
Description=Compare the host with its approved baseline, and check its health

[Service]
Type=oneshot
ExecStart=/usr/local/sbin/vm-drift
Nice=19
IOSchedulingClass=idle
TimeoutStartSec=15min
```

```ini
[Unit]
Description=Compare the host with its approved baseline every hour

[Timer]
OnCalendar=hourly
RandomizedDelaySec=5min
Persistent=true

[Install]
WantedBy=timers.target
```

The first baseline is the state the operator reviewed:

```sh
sudo vm-drift
sudo vm-drift show | less
sudo vm-drift approve <the SHA-256 on the last line of show>
```

The first command records the state and says there is no baseline. Review it as it is: an account,
a key or a set-user-ID file that should not be there is approved with it otherwise.

### Canaries

A canary is an event a collector sends through its whole path, at a regular interval, that the
daemon passes on to a check of its own outside the VM. The check alerts when its canaries stop
arriving in time: the collector, its unit or timer, the journal or the daemon stopped, or the
collector failed. See [Canaries](../DAEMON.md#canaries) for what the daemon does with them.

| Canary | Made by | Through | Check |
|---|---|---|---|
| `canary.auth` | A journal entry `auth-canary.timer` writes as root, every 5 minutes | The journal, `auth-shim` and its filter | Every 5 minutes, a grace of 10 |
| `canary.drift` | Each run of `vm-drift` that compares the whole state | `vm-drift.timer` and the collection | Every hour, a grace of 30 minutes |

`/etc/systemd/system/auth-canary.service` writes the entry through the syslog socket, as `sshd` and
`sudo` write theirs:

```ini
[Unit]
Description=A canary through the journal to auth-shim

[Service]
Type=oneshot
ExecStart=/usr/bin/logger -t nullrivet-canary "a canary of auth-shim"
```

and `/etc/systemd/system/auth-canary.timer` runs it:

```ini
[Unit]
Description=A canary through the journal to auth-shim every 5 minutes

[Timer]
OnBootSec=1min
OnUnitActiveSec=5min
AccuracySec=10s

[Install]
WantedBy=timers.target
```

`vm-drift`'s grace covers the timer's random delay of 5 minutes and a run of up to 15. The failure
collector has no canary: a unit made to fail on purpose would be listed by `systemctl --failed` and
reported by `vm-drift`'s health. The unit that fails on purpose in
[Failed systemd unit](unit-failure-triage.md#run) checks its path once.

### Daemon configuration

`~/.config/nullrivet/daemon.json`, mode 0600:

```json
{
  "concurrency": 1,
  "queue": 32,
  "budget": {
    "sessionsPerHour": 20,
    "tokensPerHour": 2000000,
    "file": "/home/secops/.local/state/nullrivet/budget.json"
  },
  "output": "/home/secops/.local/state/nullrivet/records.jsonl",
  "socket": "/run/user/1001/nullrivet/daemon.sock",
  "rules": [
    {
      "id": "access",
      "source": "auth",
      "preset": "monitor",
      "cwd": "/home/secops/monitor/access",
      "model": "anthropic/claude-sonnet-5-5",
      "objective": "Each line of the input is an SSH login, a sudo command or a failed sudo authentication on this host, from its journal. expected-access.txt in the working directory says who is expected to log in, from where and with which key, and what they run with sudo. Record a finding for each login or sudo use the file does not account for, for failed sudo authentications, and for sudo commands that add accounts or keys, disable logging or security tools, or download and run programs. Name the user, the address, the key and the time in the finding's evidence. Record nothing for access the file accounts for.",
      "batch": { "events": 100, "seconds": 120, "bytes": 65536 },
      "dedupSeconds": 3600,
      "timeout": "5m",
      "maxTokens": 100000,
      "maxSeverity": "high"
    },
    {
      "id": "drift",
      "source": "drift",
      "preset": "monitor",
      "cwd": "/home/secops/monitor/drift",
      "model": "anthropic/claude-sonnet-5-5",
      "objective": "The input is the hourly comparison of this host with the state its operator approved: the lines added and removed, each with its section (listening sockets, accounts, privileged groups, sudoers rules, SSH keys, systemd unit files, enabled units, cron files, set-user-ID and set-group-ID files, /etc/ld.so.preload, kernel modules); the health problems found; and the package manager's latest log lines. notes.txt in the working directory says what the host runs and how it changes. Record one finding for each change, or each group of changes with one explanation, saying whether the material explains it, such as an update in the package log, and one for each health problem, with the action to take. Report a change that nothing explains as unexplained, not as routine.",
      "batch": { "events": 1, "seconds": 60, "bytes": 131072 },
      "dedupSeconds": 86400,
      "timeout": "10m",
      "maxTokens": 150000,
      "maxSeverity": "high"
    },
    {
      "id": "unit-failures",
      "source": "systemd",
      "preset": "monitor",
      "cwd": "/home/secops/monitor/units",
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
      { "id": "oncall", "type": "ntfy", "url": "https://ntfy.example/vm01", "tokenEnv": "NTFY_TOKEN" }
    ],
    "routes": [
      { "events": ["finding"], "minSeverity": "medium", "channels": ["oncall"] },
      {
        "events": ["alert.unconfirmed", "session.failed", "sandbox.failed", "events.dropped", "budget.exceeded"],
        "channels": ["oncall"]
      }
    ]
  },
  "heartbeat": { "urlEnv": "NULLRIVET_HEARTBEAT_URL" },
  "canaries": [
    { "source": "canary.auth", "key": "vm01", "urlEnv": "NULLRIVET_CANARY_AUTH_URL" },
    { "source": "canary.drift", "key": "vm01", "urlEnv": "NULLRIVET_CANARY_DRIFT_URL" }
  ]
}
```

- **One session at a time.** `concurrency` 1 keeps the daemon's use of the VM to one sandbox. The
  budget holds at most 20 sessions an hour; past it, sessions wait, and `budget.exceeded` is sent.
  `budget.file` keeps it across restarts: run by systemd, the daemon refuses a configuration
  without it, with exit code 2.
- **`access`.** The events of two minutes, up to 100, go to one session: a login and the `sudo`
  commands that follow it are read together.
- **`drift`.** One event an hour, of up to 120,000 bytes, each its own session.
- **Routes.** Every finding of `medium` or higher reaches the channel: a `sudo` command is `low`,
  and reaches it when the model finds it graver.
- **Heartbeat.** A beat a minute to the second check, withheld while the channel's last
  notification failed or the budget holds sessions back. It tells a daemon that hangs, which the
  timer's signal does not.
- **Canaries.** Each collector's canaries go to their own check; the key is the host's name, as
  `uname -n` and the journal give it. A canary older than 10 minutes when it reaches the daemon
  renews nothing.

`~/.config/nullrivet/daemon.env`, mode 0600, holds the credentials, the URLs of the checks the
daemon signals among them:

```sh
ANTHROPIC_API_KEY=...
NTFY_TOKEN=...
NULLRIVET_HEARTBEAT_URL=https://...
NULLRIVET_CANARY_AUTH_URL=https://...
NULLRIVET_CANARY_DRIFT_URL=https://...
```

## Run

As `secops`:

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
gives them as it gives the unit: `--check` refuses a channel or a heartbeat whose variable is not
set. The failure unit needs `~/.config/nullrivet/failed.curl`; see
[As a unit](../DAEMON.md#as-a-unit). Then, as root:

```sh
systemctl daemon-reload
systemctl enable --now auth-shim.service vm-drift.timer auth-canary.timer
```

and the signal of the external check, with `/etc/nullrivet/heartbeat-secops.curl` written first:

```sh
install -m 0644 docs/systemd/nullrivet-heartbeat@.service docs/systemd/nullrivet-heartbeat@.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now nullrivet-heartbeat@secops.timer
```

An account added and removed shows two paths at once:

```sh
sudo useradd -M -s /usr/sbin/nologin drift-check
sudo systemctl start vm-drift.service
sudo userdel drift-check
```

The account reaches the `drift` rule as `high`, and its finding the channel. The `sudo useradd`
command reaches the `access` rule, whose finding reaches the channel when the model grades it
`medium` or higher. Once the account is removed, the next run finds the baseline again and sends
nothing.

## Review

```sh
jq -c 'select(.type == "session") | {rule, events, reason, failure, findings: [(.findings // [])[] | {severity, title}]}' \
  ~/.local/state/nullrivet/records.jsonl
systemctl --failed
journalctl -u auth-shim -u vm-drift -u 'unit-triage@*' --since today
```

- The `session` records, by rule, with their findings: each with `modelSeverity`, `sourceSeverity`
  and `severity`, the higher of the two, and `report`, the model's last text. The channels receive a
  finding capped at its rule's `maxSeverity`, never below `sourceSeverity`. See
  [Records](../DAEMON.md#records).
- A collector that failed is listed by `systemctl --failed`, and its journal says why, most often a
  daemon that is not running.

## Completion

The monitoring runs continuously. It is in place when:

- `--check` passes and `--test-notifications` delivers to every channel and to the heartbeat's
  check;
- the baseline is approved after a review, and `vm-drift.timer` is active;
- the account added and removed above gave a `drift` finding on the channel and an `access`
  session record, and the unit that fails on purpose in
  [Failed systemd unit](unit-failure-triage.md#run) gave a finding of `unit-failures`;
- both checks outside the VM receive their signals; each alerted once
  `systemctl --user stop nullrivet-daemon`, run as `secops`, had left it without one past its
  grace, and the signals came back after `systemctl --user start nullrivet-daemon`.
  `journalctl -u nullrivet-heartbeat@secops.service` shows each run, sent or skipped, and a signal
  the check does not answer with a 2xx, as with a wrong address or a redirect, fails the unit;
- each canary's check receives its posts: `canary.auth` within a minute of
  `sudo systemctl start auth-canary.service`, and `canary.drift` after a run of `vm-drift`;
- after a day, `systemctl --failed` lists no collector and no heartbeat, and the `stats` records
  show no events dropped and no canary `refused` or `unknown`.

## Escalation

- **A login or `sudo` use that `expected-access.txt` does not account for**, or **a change of a
  privileged section that nothing explains**: the incident process. The operator confirms it on the
  VM before containing anything; [Compromised Linux host](compromised-linux-host.md) examines the
  VM's disk from outside it.
- **A change the operator made or expected:** `sudo vm-drift show`, and once its output is read,
  `sudo vm-drift approve` with the SHA-256 it printed.
  `expected-access.txt` and `notes.txt` are brought up to date when the access or the host changed.
- **A health problem:** whoever runs the VM, with the finding's action.
- **`alert.unconfirmed`:** a privileged change received no finding. The operator reviews it with
  `sudo vm-drift show`.
- **No notification at all for a day** on a VM that normally has some, or the external check
  failing: the monitoring itself is in question, from the VM's console or from outside.
- **A canary's check alerting** while the heartbeat's does not: that collector's path is broken.
  `systemctl status auth-shim auth-canary.timer` or `systemctl status vm-drift.service` says
  whether it runs and why it failed, and a `canary.refused` or `canary.failed` record in the
  daemon's records whether the daemon refused the canary or could not reach the check.

## Limitations

- **Root on the VM.** A root compromise can stop the daemon, change the collectors and approve its
  own changes. The external check and the logs shipped off the VM are what remains; this runbook
  sees what happens before that, and what an intruder without root does.
- **A full disk.** A failure to write a record stops the daemon. A service that can fill the file
  system of `~/.local/state/nullrivet`, through its uploads, logs or temporary files, stops it
  without root: the failure unit reports it, and `Restart=on-failure` gives up after three starts
  in the hour. Keep the records on a file system the exposed services do not write to, such as a
  volume of its own, or bound what they write with a quota.
- **Who sees the daemon.** Every user of the VM sees its process unless `/proc` hides it; stopping
  it takes root, its own user or a process that holds `CAP_KILL` in the daemon's user namespace.
  `ProtectProc=invisible` in the exposed services' units, which
  [Linux host hardening](linux-host-hardening.md) asks for, hides the processes of other users from
  those of their processes that neither run as root nor hold `CAP_SYS_PTRACE`. No setting hides it
  from root, who can also stop it, change what it reads or send its signals itself. A check outside
  the VM notices signals that stop, not signals that root keeps sending: against root, rely on
  records kept where root on the VM cannot write, such as the provider's audit log.
- **The network.** Blocking the VM's outbound traffic needs no root on it: the VM's cloud identity,
  whose token any of its processes reads from the metadata service, may be allowed to change the
  provider's firewall rules, and traffic that fills the link has the same effect. The daemon gives
  up a notification after four attempts, within about a minute when nothing answers, and records
  it on the VM as `notification.failed`, without sending it later; the tasks cannot reach the
  model's provider either. The external check's missing signal is what tells it. Give the VM an
  identity that cannot change firewall rules or routes.
- **Canaries** tell that a collector's path works, not that every event takes it: a filter changed
  to leave out logins, or a section dropped from `vm-drift`'s state, lets the canaries through.
  Root on the VM can keep them going while it blinds the rest. A canary opens no session: the
  model's path is told by the failures of the sessions, and a periodic rule makes some when no
  event does; see [Canaries](../DAEMON.md#canaries).
- **An hour between runs.** A change made and undone between two runs of `vm-drift` is not seen.
  Its `sudo` command, if one made it, is.
- **What the state covers.** The sections listed, on the root file system: SSH keys outside
  `authorized_keys` and `authorized_keys2` in home directories, such as an `AuthorizedKeysCommand`,
  programs changed without a set-user-ID bit, and containers are outside it.
- **Each session sees its batch.** A login and the change it made reach two rules, and two
  sessions; the finding's times let the operator put them together.
- **The model's reading.** The events' content can lead the model to explain a change as routine.
  The severity floor keeps a privileged change on the channel whatever it says; it does not make
  the explanation correct.
