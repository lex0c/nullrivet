# Active response from attested alerts

Let the daemon's tasks propose blocking an address that attacked a VM, and the daemon recommend the
block to the operator, when Suricata on the VM attested what the address did. The model reads the
alert and judges whether a block is warranted; Suricata, through a shim of its own, states which
address opened the connection; the daemon checks the one against the other and the rule's limits.
The daemon carries nothing out: each recommendation reaches the operator, who decides. The
[response broker](#approval-through-the-response-broker) can take the proposals instead, for an
administrator to approve, or for a narrower policy of its own to
[approve on its own](#automatic-response).

| | |
|---|---|
| Preset | `monitor`: `readonly` mode, `inspect` sandbox |
| Runs as | The daemon, `nullrivet --daemon`, as a unit of the user's service manager on the VM; Suricata, its shim and the proof of its configuration as system units |
| Network | None for the tasks; the daemon reaches the model's provider and the notification channels |
| Requires | Linux with systemd 251 or later, Suricata 8, Bubblewrap 0.8 or later, `jq` 1.6 or later, `socat`, `basenc` of coreutils 8.31 or later, OpenSSL 3.0 or later, root to install the shim |

## Objective

1. Suricata raises an alert of a signature in the operator's attested rules file, on a request to
   the VM.
2. The shim, run as a user of its own, sends the alert to the daemon as an event. When the alert
   passes the shim's checks and the proof of Suricata's configuration is fresh, the event carries
   an **attestation**: a statement, signed with the shim's key, that this address opened a TCP
   connection to this host, which the host answered, in this flow of this run of Suricata.
3. The daemon takes attestations on a socket of their own, from the shim's user alone, by the
   credentials the kernel gives for the connection.
4. The rule's task reads the alert. When it records a finding and judges that the address should be
   blocked, it proposes so with `propose_response`, naming the finding, the address and a duration
   no longer than the rule allows.
5. The daemon checks the proposal: an attestation of an event the task was given names the address,
   in the role the action needs, about this host; that event's own severity reaches the rule's
   floor; the observation is recent; and no response rested on it before. It writes its decision as
   a `response` record and notifies it as `response.recommended` or `response.refused`.

The model never decides what an address did: it may name only an address an attestation holds,
and the attestation is the shim's, made from what Suricata observed. The task is not told what
became of its proposal.

Until [Approval through the response broker](#approval-through-the-response-broker), nothing in this
runbook blocks an address: the operator confirms the attack and blocks the address with the host's
or the provider's firewall.

## Trust

- **Trusted:** Suricata, its configuration and the attested rules file; the shim, its filter, its
  settings and its key, the proof helper and their units, all owned by root or by the users this
  runbook creates for them; and the severity Suricata gives each alert, through its signature's
  classification.
- **What an attestation states.** With midstream pickup and asynchronous one-sided streams off,
  Suricata raises an `established` alert only on a connection whose handshake it saw in both
  directions: the address completed a TCP handshake with the host, which a forged source address
  cannot do. It states nothing more. Whether the request was an attack is the signature's match:
  the operator chooses signatures whose match is an attack, not a probe any scanner sends.
- **Who attests.** Only the shim's user reaches the attestation socket, and the daemon takes events
  there only from the users its configuration names, each for its own sources. The shim takes
  alerts on a socket that only Suricata's group reaches.
- **The signature.** The shim signs each attestation with its key. The daemon checks the
  signature's form, not its validity, and its socket is what keeps another program from attesting
  to it; the response broker verifies the signature with the shim's public key before it takes a
  request.
- **Untrusted:** what the alert carries. The URL, the headers and the user agent are written by the
  client; the daemon gives them to the task as data. The model's reason for a proposal, written
  after reading them, is kept in the `response` record and never sent to a channel.
- **The provider's key** is on the VM, in the daemon's environment file, as in
  [Monitoring a virtual machine](vm-monitoring.md#trust).

## Data sent to the provider

- **Alerts:** the addresses and ports of the connection, the signature, and the host name, URL,
  method, user agent and status of the HTTP request.
- **Attestations,** as the task reads them: the role, the address, the host's name, the signature
  and the time.
- **The operator's file:** `notes.txt`.

Use a provider whose data handling the organization accepts for this material.

## Requirements

- The daemon on the VM as [Monitoring a virtual machine](vm-monitoring.md#requirements) sets it up:
  run by `secops`, uid 1001 in the examples, as a unit of that user's service manager. This
  runbook adds a rule and an attestation socket to its configuration; it does not need that
  runbook's other rules.
- Suricata 8 on the VM, capturing on the interface the clients reach, run by `suricata.service` as
  the user `suricata`, with its command socket enabled, as Fedora's package runs it. Suricata 8
  writes in each alert the flow's direction and its addresses, which the shim checks. On a
  distribution whose Suricata runs as root, give it a user of its own, with `--user` or `run-as`.
- Clients that reach the VM with their own addresses: a public address, or a load balancer that
  keeps the client's address, as a network load balancer does. Behind a reverse proxy, a CDN or an
  HTTP load balancer, every alert names the proxy; this runbook does not apply there.
- Requests in cleartext for the signatures that read them: Suricata does not see inside TLS. An
  HTTP signature sees the requests to port 80, not those that a web server on the VM receives over
  HTTPS.

## Setup

### Users and directories

As root:

```sh
groupadd --system nullrivet-attest
useradd --system --no-create-home --home-dir / --shell /usr/sbin/nologin suricata-attest
```

`suricata-attest` runs the shim, and is the producer the daemon takes attestations from. Only the
shim's unit gives it the group `nullrivet-attest`, which reaches the daemon's socket.

`/etc/tmpfiles.d/suricata-attest.conf` makes the directories at each boot:

```text
d /run/suricata-attest       2750 suricata-attest suricata         -
d /run/suricata-attest-proof 2750 suricata        suricata-attest  -
d /run/nullrivet-attest      2750 secops          nullrivet-attest -
```

| Directory | Holds | Written by | Reached by |
|---|---|---|---|
| `/run/suricata-attest` | The socket on which Suricata writes its alerts | The shim | Suricata's group |
| `/run/suricata-attest-proof` | The proof of Suricata's configuration | The proof helper, as `suricata` | The shim |
| `/run/nullrivet-attest` | The daemon's attestation socket | The daemon | The group `nullrivet-attest` |

The set-group-ID bit gives each socket and file the directory's group. The daemon checks its
attestation socket's directory before it opens the socket: its own user's, with that bit, and mode
2750.

```sh
systemd-tmpfiles --create /etc/tmpfiles.d/suricata-attest.conf
```

### Suricata

In `/etc/suricata/suricata.yaml`, the stream settings, written out whatever their default:

```yaml
stream:
  midstream: false
  async-oneside: false
```

the shim's output, first under `outputs`, with alerts only:

```yaml
outputs:
  - eve-log:
      enabled: yes
      filetype: unix_stream
      filename: /run/suricata-attest/eve.sock
      types:
        - alert
```

and the attested rules file under `rule-files`:

```yaml
rule-files:
  - suricata.rules
  - /etc/suricata/rules/nullrivet-attested.rules
```

`/etc/suricata/rules/nullrivet-attested.rules`, owned by root, mode 0644, holds the signatures an
attestation may rest on:

```text
alert http any any -> $HOME_NET any (msg:"Path traversal to /etc/passwd in a request"; flow:established,to_server; http.uri; content:"/etc/passwd"; classtype:web-application-attack; sid:1000001; rev:1;)
```

- **`$HOME_NET`** must hold each address of the host that the shim's `addresses` lists: a
  signature `-> $HOME_NET` raises no alert for a request to any other. Suricata's default holds the
  private ranges alone; on a host with a public address, add it under `vars.address-groups` in
  `suricata.yaml`, as `HOME_NET: "[198.51.100.20/32,192.168.0.0/16,10.0.0.0/8,172.16.0.0/12]"`.
- **`flow:established,to_server`** in each signature: the alert is raised on a request of a
  connection Suricata saw open.
- **A match that is an attack.** A request for `/etc/passwd` through the URL is one; a scan of
  ports, or a request for a common path, is sent by every scanner and blocks nobody useful.
- **The classification** gives the alert its severity: `web-application-attack` has priority 1,
  which the shim sends as `high`.
- **Identifiers of local use,** from 1000000 to 1999999, which published rule sets do not take. A
  changed signature takes a new `rev`, and the shim's settings name each signature with its
  revision.

Suricata does not start with a configuration it cannot load: check it before restarting.

```sh
suricata -T -c /etc/suricata/suricata.yaml
systemctl restart suricata
```

Suricata does not wait for a reader that falls behind: an alert it cannot write to the shim's
socket at once is dropped, and the capture goes on.

### Key and settings

The shim's signing key, readable by its user alone:

```sh
install -d -m 0755 /etc/suricata-attest
(umask 077; openssl genpkey -algorithm ed25519 -out /etc/suricata-attest/signing.pem)
chown suricata-attest:suricata-attest /etc/suricata-attest/signing.pem
chmod 0400 /etc/suricata-attest/signing.pem
openssl pkey -in /etc/suricata-attest/signing.pem -pubout -out /etc/suricata-attest/signing.pub
chmod 0644 /etc/suricata-attest/signing.pub
```

`/etc/suricata-attest/shim.json`, owned by root and the group `suricata-attest`, mode 0640:

```json
{
  "issuer": "suricata-vm01",
  "asset": "vm01",
  "keyId": "suricata-vm01-1",
  "interface": "eth0",
  "addresses": ["198.51.100.20"],
  "rules": ["1000001:1"]
}
```

- **`issuer`**: the shim, and **`keyId`**: its key, as a verifier would look them up.
- **`asset`**: the host, as the daemon's `response.asset` names it.
- **`interface`**: the interface Suricata captures on.
- **`addresses`**: the host's own addresses on that interface, written as Suricata writes them in its
  alerts. An alert is attested only on a connection to one of them, and never names one of them.
- **`rules`**: the signatures of the attested rules file, as `id:revision`.

### Filter

`/usr/local/lib/suricata-attest/alerts.jq`, owned by root, in a directory created with
`install -d /usr/local/lib/suricata-attest`:

```jq
# An event past the limit has its data sent as text, marked and cut from its end until it fits. The
# limit keeps the event under 16 KiB with its attestation, which takes less than 2 KiB.
def fit($limit):
  if (tojson | utf8bytelength) <= $limit then .
  elif (.data | type) != "string" then .data |= "(cut to fit the event's limit) " + tojson | fit($limit)
  elif (.data | length) > 0 then .data |= .[:(length / 2 | floor)] | fit($limit)
  else . end;

# Suricata writes its time with the offset of its host, as 2026-12-07T14:35:14.755347+0000.
def epoch:
  capture("^(?<time>\\d{4}-\\d\\d-\\d\\dT[\\d:]{8})[.\\d]*(?<sign>[+-])(?<h>\\d\\d)(?<m>\\d\\d)$")
  | (.time + "Z" | fromdateiso8601)
    - (if .sign == "+" then 1 else -1 end) * ((.h | tonumber) * 3600 + (.m | tonumber) * 60);

# The priority of the signature's classification: 1 is the highest.
def severity: {"1": "high", "2": "medium", "3": "low"}[.alert.severity | tostring] // "info";

def signature: "\(.alert.signature_id):\(.alert.rev)";

# What the shim attests: the remote end of a TCP connection to one of the host's own addresses,
# which the host accepted and answered, raised by a signature of the pinned rules file. Suricata
# sees a connection whole only with midstream and async-oneside off, which the proof checks.
def attestable($at):
  $at != null
  and .proto == "TCP"
  and .direction == "to_server"
  and .src_ip == .flow.src_ip
  and .in_iface == $conf.interface
  and (.dest_ip as $address | $conf.addresses | any(. == $address))
  and (.src_ip as $address | $conf.addresses | any(. == $address) | not)
  and (.flow.pkts_toclient // 0) > 0
  and (signature as $signature | $conf.rules | any(. == $signature));

select(.event_type == "alert")
| ((.timestamp | epoch) // null) as $at
| {
    source: "suricata",
    key: ([.alert.signature_id, .src_ip, .dest_ip] | map(tostring) | join("/") | .[0:256]),
    severity: severity,
    data: {
      timestamp, flow_id, in_iface, proto, app_proto, src_ip, src_port, dest_ip, dest_port,
      alert: (.alert | {signature_id, rev, signature, category, severity}),
      http: ((.http | objects | {hostname, url, http_method, http_user_agent, status}) // null)
    }
  } as $event
| ($event | fit(14336) | tojson) as $line
| if attestable($at) then
    {
      issuer: $conf.issuer,
      asset: $conf.asset,
      source: "suricata",
      severity: severity,
      role: "inbound-source",
      address: .src_ip,
      rule: signature,
      flow: (.flow_id | tostring),
      observedAt: ($at | todate)
    } as $claims
    | "attest\t\($line)\t\($claims | tojson)\t\($at)"
  else "event\t\($line)" end
```

- Every alert is sent as an event of the source `suricata`, attested or not: the task reads them
  all, and may propose only on the attested ones.
- `key` holds back a repeat of one signature between the same two addresses for the rule's
  `dedupSeconds`.
- An attestation names the client's address as `inbound-source`, the role a block needs, with the
  signature and its revision as `rule` and Suricata's flow id as `flow`. The sensor's run is added
  by the shim, from the proof.
- The time of the observation is Suricata's, to the second, in UTC; an alert whose time cannot be
  read is sent without attestation.
- Each line holds the kind, the event and, for an alert to attest, its claims and its time,
  separated by tabs, which JSON written by `jq` holds only escaped.

### Shim

`/usr/local/lib/suricata-attest/shim`, owned by root, mode 0755:

```bash
#!/bin/bash
# Reads Suricata's alerts on stdin, one EVE record a line, and writes the daemon's events on
# stdout: each alert an event, with an attestation of its source address when the alert passes the
# checks of alerts.jq and the proof of Suricata's configuration is fresh.
set -euo pipefail

settings=/etc/suricata-attest/shim.json
proof=/run/suricata-attest-proof/proof.json
work=$RUNTIME_DIRECTORY
key_id=$(jq -er '.keyId' "$settings")

log() { printf '%s\n' "$*" >&2; }

# The sensor run an alert observed at `$1` belongs to, from a proof made in the last 60 seconds for
# the run of suricata.service that is running now and began before the alert. A restart, or a
# check that did not pass, leaves no such proof until a check passes.
sensor() {
  local current
  current=$(systemctl show -P InvocationID suricata.service) || return 1
  [[ -n $current ]] || return 1
  jq -er --arg current "$current" --argjson observed "$1" --argjson now "$(date +%s)" '
    select(.v == 1 and .sensor == $current and .at <= $now + 5 and $now - .at <= 60
           and $observed >= .startedAt)
    | .sensor' "$proof" 2>/dev/null
}

# The event `$1` with the attestation of the claims `$2`, for the sensor run `$3`. The signature
# covers the prefix and the claims' bytes, which travel in base64url as they were signed. OpenSSL
# signs a one-shot algorithm such as Ed25519 from a file: from a pipe, some versions sign nothing.
attested() {
  local claims signature
  claims=$(jq -c --arg sensor "$3" '.sensor = $sensor' <<<"$2") || return 1
  printf 'nullrivet.attestation.v1\n%s' "$claims" > "$work/message"
  openssl pkeyutl -sign -rawin -inkey /etc/suricata-attest/signing.pem \
    -in "$work/message" -out "$work/signature" || return 1
  [[ $(stat -c %s "$work/signature") == 64 ]] || return 1
  signature=$(basenc --base64url -w0 "$work/signature" | tr -d =)
  jq -c --arg payload "$(printf '%s' "$claims" | basenc --base64url -w0 | tr -d =)" \
    --arg keyId "$key_id" --arg signature "$signature" \
    '. + {attestation: {v: 1, payload: $payload, keyId: $keyId, signature: $signature}}' <<<"$1"
}

jq -r --unbuffered --argjson conf "$(< "$settings")" -f /usr/local/lib/suricata-attest/alerts.jq \
| while IFS=$'\t' read -r kind event claims observed; do
    if [[ $kind == attest ]]; then
      if run=$(sensor "$observed"); then
        attested "$event" "$claims" "$run" \
          || { log "an alert could not be signed; it is sent without attestation"; printf '%s\n' "$event"; }
      else
        log "no fresh proof of the configuration of the run of suricata.service that raised an alert; it is sent without attestation"
        printf '%s\n' "$event"
      fi
    else
      printf '%s\n' "$event"
    fi
  done
```

- **The sensor's run** is the invocation id systemd gives `suricata.service` at each start. Suricata
  numbers its flows anew at each start, so the run, the flow and the alert's time name one alert,
  which the daemon lets support one response. A later alert of the same connection is another.
- **No fresh proof, no attestation.** An alert of a run the proof does not cover, or observed before
  that run began, is sent without attestation, and the shim's journal says so. After Suricata
  starts, its alerts are attested from the next proof on, within 30 seconds.
- **The payload** is the claims' bytes as the shim signed them, so that a verifier checks those
  bytes and reads the same claims, without a canonical form of JSON. The daemon reads the claims
  from it and refuses them unless they repeat the event's source and severity.

`/etc/systemd/system/suricata-attest.service`:

```ini
[Unit]
Description=Suricata's alerts, attested, to the nullrivet daemon
After=suricata.service

[Service]
User=suricata-attest
SupplementaryGroups=nullrivet-attest
RuntimeDirectory=suricata-attest-sign
RuntimeDirectoryMode=0700
ExecStart=/bin/bash -c 'socat -u - UNIX-CONNECT:/run/nullrivet-attest/attest.sock,retry=120,interval=1 < <(socat -u UNIX-LISTEN:/run/suricata-attest/eve.sock,mode=0660,unlink-early STDOUT | /usr/local/lib/suricata-attest/shim)'
Restart=always
RestartSec=1
NoNewPrivileges=yes
ProtectSystem=strict
ReadWritePaths=/run/suricata-attest
ProtectHome=yes
PrivateTmp=yes

[Install]
WantedBy=multi-user.target
```

- The shim listens on Suricata's socket, which takes the group `suricata` from its directory, and
  takes one connection: when Suricata stops, the shim ends with it and is started again a second
  later, and Suricata connects again on its next alert.
- The message to sign and its signature are written in the unit's runtime directory, which only
  the shim's user enters.
- The connection to the daemon's socket behaves as `auth-shim`'s in
  [Monitoring a virtual machine](vm-monitoring.md#logins-and-sudo): it waits up to two minutes for
  the socket, and once the daemon stops, `socat` ends at its next write, with the shim: the first
  alert after each stop or restart of the daemon is lost.

### Proof of Suricata's configuration

The shim attests only alerts of a run of Suricata whose running configuration was checked in the
last 60 seconds, with no pinned file changed since. The checks run as `suricata`, through a fixed
list of read commands on its command socket: the shim's user never reaches that socket, which also
takes commands that change Suricata.

`/usr/local/lib/suricata-attest/proof`, owned by root, mode 0755:

```bash
#!/bin/bash
# Checks that the running Suricata observes as the attestation shim assumes, and writes the proof
# the shim reads: the run of suricata.service checked, and when. A check that does not pass removes
# the proof, and the shim sends its alerts without attestation until one passes.
set -euo pipefail

proof=/run/suricata-attest-proof/proof.json
pins=/etc/suricata-attest/pins.sha256
rules=/etc/suricata/rules/nullrivet-attested.rules

# Whatever ends a check before it passes, a command that failed unexpectedly or a signal among
# them, removes the proof, of the check before or of this one: it would vouch for what this one did
# not prove.
trap '(( $? == 0 )) || rm -f "$proof" "$proof.new"' EXIT
trap 'exit 1' TERM INT HUP

fail() {
  printf 'no proof: %s\n' "$*" >&2
  exit 1
}

# A key of the running configuration as Suricata holds it, after its command line and includes.
value() {
  suricatasc -c "conf-get $1" | jq -r 'if .return == "OK" then .message else "(unset)" end'
}

run=$(systemctl show -P InvocationID suricata.service)
[[ -n $run ]] || fail "suricata.service is not running"
pid=$(systemctl show -P MainPID suricata.service)
# The start to the microsecond: to the second, a file written in the second the sensor started,
# before it, would pass for one changed after it, and fail every check of the run.
started=$(systemctl show --timestamp=us+utc -P ExecMainStartTimestamp suricata.service)
[[ -n $started ]] && started=$(date -d "$started" +%s.%6N) \
  && [[ $started =~ ^[0-9]+\.[0-9]{6}$ ]] || fail "the start of suricata.service is unknown"

# The files as they were pinned, untouched since: a rules file changed, reloaded and restored
# between two checks has the hash it was pinned with, and a later change time.
sha256sum --check --quiet --strict "$pins" || fail "a pinned file changed; review it and pin it again"
mapfile -t pinned < <(cut -d ' ' -f 3- "$pins")
# Suricata reads the files when it starts, and again when it reloads its rules: unchanged since it
# started, what it holds is what was pinned. A change, even pinned again, takes a restart: a new
# run, which a new check proves.
unchanged() {
  local changed
  changed=$(find "${pinned[@]}" -cnewer "$pins")
  [[ -z $changed ]] || fail "a pinned file was changed after it was pinned"
  changed=$(find "${pinned[@]}" -newerct "@$started")
  [[ -z $changed ]] || fail "a pinned file changed after suricata.service started; restart it"
}
unchanged
# The arguments Suricata runs with, which can name another configuration or override its keys.
[[ $(sha256sum < "/proc/$pid/cmdline" | cut -d ' ' -f 1) == "$(< /etc/suricata-attest/cmdline.sha256)" ]] \
  || fail "suricata runs with other arguments than the pinned ones"
# A connection seen from its middle, or in one direction, does not show who opened it.
[[ $(value stream.midstream) =~ ^(false|no)$ ]] || fail "stream.midstream is not false"
[[ $(value stream.async-oneside) =~ ^(false|no)$ ]] || fail "stream.async-oneside is not false"
# The output the shim reads, with the addresses Suricata saw: X-Forwarded-For in overwrite mode
# replaces the source address with one a request header names.
[[ $(value outputs.0.eve-log.filename) == /run/suricata-attest/eve.sock ]] \
  || fail "the first output is not the shim's socket"
[[ $(value outputs.0.eve-log.filetype) == unix_stream ]] || fail "the first output is not a stream socket"
[[ $(value outputs.0.eve-log.xff.enabled) =~ ^(\(unset\)|false|no)$ ]] \
  || fail "the shim's output has X-Forwarded-For enabled"
# A rule of another file with the same signature id and revision, loaded first, takes the place of
# one of the pinned file, which Suricata then lists among the rules it failed to load.
suricatasc -c ruleset-failed-rules \
  | jq -e --arg rules "$rules" '.return == "OK" and all(.message[]; .filename != $rules)' >/dev/null \
  || fail "a rule of $rules did not load"
# The checks above answered for the run of the start.
[[ $(systemctl show -P InvocationID suricata.service) == "$run" ]] || fail "suricata.service restarted"

printf '{"v":1,"at":%s,"sensor":"%s","startedAt":%s}\n' "$(date +%s)" "$run" "${started%.*}" > "$proof.new"
mv -f "$proof.new" "$proof"
# A file changed while the check ran, after it was looked at, is found here, once the proof is
# written, and the proof removed: a change after this point is the path unit's to remove.
unchanged
```

- **Restarts.** The proof names the run it checked; a restarted Suricata is a new run, which no
  proof covers until the next check.
- **What Suricata loaded.** Suricata reads the files when it starts, and reloads its rules from
  them by its command socket or a signal. The pinned files must have their pinned hash and no
  change since they were pinned or since Suricata started, so that what it loaded and any reload
  read the pinned content, even of a file changed and restored between two checks. A file changed
  and pinned again takes a restart of Suricata, whose new run the next check proves.
- **Failures.** A check that fails, stops on a command that failed unexpectedly, or does not end
  within 20 seconds removes the proof: none outlives the check after it. A check killed before its
  own trap runs has the proof removed by its unit, once it stopped.
- **A change.** A pinned file, or the pins, written, replaced, touched or changed in mode or owner
  has the proof removed by the path unit below, without waiting for a check: an alert the shim
  takes in the moment between, tens of milliseconds, may still be attested. A check that runs
  meanwhile looks at the files again once it has written its proof, and removes it if one changed.
  A change the path unit misses is found by the next check, within 30 seconds, and a proof that the
  checks stopped renewing lapses after 60 seconds.
- **While a check runs.** A check does not remove the proof when it begins: it knows of no change
  the one before did not, and alerts taken while it runs keep their attestations. It removes the
  proof as soon as it fails, at most 20 seconds after it began.
- **What no check sees.** A change made through Suricata's command socket that needs no file, such
  as an entry added to a dataset, changes no pinned file and no key the checks read. Only root and
  the user `suricata` reach that socket.
- **The running configuration.** The command line is pinned whole, since it can name another
  configuration file or override any key; the keys the attestation depends on are read from
  Suricata itself.
- **A duplicate signature.** Of two rules with one identifier and revision, Suricata keeps the one
  loaded first and lists the other among the rules it failed to load: a rule of the pinned file in
  that list stops the proof.

`/etc/systemd/system/suricata-attest-proof.service`:

```ini
[Unit]
Description=A proof of Suricata's configuration for the attestation shim
After=suricata.service

[Service]
Type=oneshot
User=suricata
UMask=0027
TimeoutStartSec=20s
TimeoutStopSec=5s
ExecStart=/usr/local/lib/suricata-attest/proof
# Removes the proof after a check that did not pass, killed before its own trap ran. systemd
# reads $$ as a $ for the shell.
ExecStopPost=/bin/sh -c '[ "$$SERVICE_RESULT" = success ] || rm -f /run/suricata-attest-proof/proof.json'
NoNewPrivileges=yes
ProtectSystem=strict
ReadWritePaths=/run/suricata-attest-proof
ProtectHome=yes
PrivateTmp=yes
```

and `/etc/systemd/system/suricata-attest-proof.timer` runs it:

```ini
[Unit]
Description=A proof of Suricata's configuration every 30 seconds

[Timer]
OnActiveSec=10s
OnUnitActiveSec=30s
AccuracySec=1s

[Install]
WantedBy=timers.target
```

A check that fails leaves the service failed, listed by `systemctl --failed`, until one passes; the
timer runs it again 30 seconds later.

A change to a pinned file removes the proof without waiting for a check, which after such a change
fails until Suricata restarts. `/etc/systemd/system/suricata-attest-revoke.service`
removes it:

```ini
[Unit]
Description=The removal of the proof of Suricata's configuration after a change

[Service]
Type=oneshot
User=suricata
ExecStart=/usr/bin/rm -f /run/suricata-attest-proof/proof.json
NoNewPrivileges=yes
ProtectSystem=strict
ReadWritePaths=/run/suricata-attest-proof
ProtectHome=yes
PrivateTmp=yes
```

and `/etc/systemd/system/suricata-attest-revoke.path` runs it when a pinned file, or the pins,
changes:

```ini
[Unit]
Description=The removal of the proof of Suricata's configuration when a pinned file changes

[Path]
PathModified=/etc/suricata/suricata.yaml
PathModified=/etc/suricata/rules/nullrivet-attested.rules
PathModified=/etc/suricata-attest/pins.sha256
Unit=suricata-attest-revoke.service

[Install]
WantedBy=paths.target
```

The path unit names the files `pins.sha256` pins: a file pinned later needs a `PathModified=` line
of its own. `PathModified=` also takes a write before the file is closed, which `PathChanged=`
waits for.

### Daemon configuration

In `~/.config/nullrivet/daemon.json` of `secops`, the attestation socket and the host:

```json
"response": {
  "asset": "vm01",
  "attestations": {
    "socket": "/run/nullrivet-attest/attest.sock",
    "producers": [{ "user": "suricata-attest", "sources": ["suricata"] }]
  }
}
```

the rule, under `rules`:

```json
{
  "id": "inbound",
  "source": "suricata",
  "preset": "monitor",
  "cwd": "/home/secops/monitor/inbound",
  "model": "anthropic/claude-sonnet-5-5",
  "objective": "Each line of the input is an alert of Suricata on a request to this host. notes.txt in the working directory says what the host serves and who is expected to reach it. Record a finding for each alert that shows an attack, naming the address, the request and the signature in its evidence. When an attested address made an attack that a block of its address would stop, propose firewall.block_ip for it, for the finding that names it. Propose nothing for a request that notes.txt accounts for, or for an address the alerts do not show attacking.",
  "batch": { "events": 50, "seconds": 60, "bytes": 65536 },
  "dedupSeconds": 600,
  "timeout": "5m",
  "maxTokens": 100000,
  "maxSeverity": "high",
  "response": {
    "mode": "recommend",
    "actions": {
      "firewall.block_ip": { "maxSeconds": 3600, "minSourceSeverity": "high", "maxEventAgeSeconds": 900 }
    }
  }
}
```

and a route for the decisions, under `notifications.routes`:

```json
{ "events": ["response.recommended", "response.refused"], "channels": ["oncall"] }
```

- **`response.asset`** names the host as the shim's `asset` does: an attestation about another
  host supports no response here.
- **`producers`.** The daemon takes events on the attestation socket from `suricata-attest` alone,
  and from it only of the source `suricata`. Root, the daemon's own user and the overflow user are
  refused as producers.
- **`minSourceSeverity`.** The event that attested the address must be `high` as Suricata gave it:
  an alert of lower priority in the same batch cannot name an address for a block.
- **`maxEventAgeSeconds`.** An observation older than 15 minutes when the task proposes supports
  nothing; a session that waited in the queue, or for the budget, past it is refused as `stale`.
- **`maxSeconds`.** The longest block a proposal may ask, and the only limit the task is told.
- **`dedupSeconds`.** A repeat of one signature from one address within 10 minutes reaches no new
  session; a response already rested on the first.

The rule's working directory, as `secops`, outside any git repository:

```sh
mkdir -p ~/monitor/inbound
chmod 700 ~/monitor
```

`~/monitor/inbound/notes.txt`, mode 0600, says what the host serves:

```text
vm01 serves the organization's site with nginx, on port 80 of the VM; there is no /admin path.
The vulnerability scanner of the security team scans it from 192.0.2.50 on the first Monday of each month.
```

## Run

As root:

```sh
systemctl daemon-reload
systemctl enable --now suricata-attest.service
sha256sum /etc/suricata/suricata.yaml /etc/suricata/rules/nullrivet-attested.rules > /etc/suricata-attest/pins.sha256
sha256sum < /proc/$(systemctl show -P MainPID suricata.service)/cmdline | cut -d ' ' -f 1 > /etc/suricata-attest/cmdline.sha256
chown root:suricata /etc/suricata-attest/pins.sha256 /etc/suricata-attest/cmdline.sha256
chmod 0640 /etc/suricata-attest/pins.sha256 /etc/suricata-attest/cmdline.sha256
systemctl enable --now suricata-attest-revoke.path suricata-attest-proof.timer
```

Pin the files once they are final, and the command line after Suricata restarted with them:
`tr '\0' ' ' < /proc/$(systemctl show -P MainPID suricata.service)/cmdline` shows the command line
pinned. As `secops`:

```sh
(
  set -a
  . ~/.config/nullrivet/daemon.env
  nullrivet --daemon ~/.config/nullrivet/daemon.json --check
)
systemctl --user restart nullrivet-daemon
```

From a host outside the VM, a request the attested signature matches:

```sh
curl --path-as-is 'http://vm01.example/static/../../etc/passwd'
```

The alert reaches the rule `inbound` attested; its finding, the recommendation and their
notifications reach the channel.

## Review

```sh
jq -c 'select(.type == "response") | {at, rule, decision, refusal, address, seconds, evidence: (.evidence // {} | {issuer, rule, observedAt})}' \
  ~/.local/state/nullrivet/records.jsonl
cat /run/suricata-attest-proof/proof.json
journalctl -u suricata-attest -u suricata-attest-proof -u suricata-attest-revoke --since today
```

- A `response` record holds the proposal, the decision, and the observation it rested on: the
  issuer, the sensor's run, the flow, the signature and the time, with the key id. `rationale` is
  the model's reason, written after reading the alerts. See [Records](../DAEMON.md#records).
- `refusal` says why a proposal was refused:

| Refusal | Meaning |
|---|---|
| `not-attested` | No attestation of an event the task was given names the address: the alert was not attested, or the address is not the alert's. |
| `role` | The attestation does not say the address opened the connection. |
| `asset` | The attestation is about another host than `response.asset`. |
| `severity` | The attested event's own severity is under `minSourceSeverity`. |
| `stale` | The observation is older than `maxEventAgeSeconds`. |
| `ahead` | The observation is dated more than a minute after the daemon's clock. |
| `consumed` | A response already rested on that observation. |

- The `stats` records count the decisions under `responses`, and under `inputs.attestations` the
  connections the socket refused: `unauthorized` counts those of a user that is not a producer.

## Completion

The recommendations are in place when:

- `--check` passes, and `/run/suricata-attest-proof/proof.json` names the running
  `systemctl show -P InvocationID suricata.service`, renewed every 30 seconds;
- the request above gave an `inbound` session with a finding, a `response` record `recommended`
  with the attestation's evidence, and a `response.recommended` notification on the channel, with
  the address written as `203[.]0[.]113[.]7`;
- `sudo touch /etc/suricata/rules/nullrivet-attested.rules` removed the proof within a second,
  `systemctl --failed` listed `suricata-attest-proof.service` within 30 seconds, and the request,
  sent again from another address, gave a `response` record `refused` with `not-attested`; pinning
  the files again did not bring the proof back, and restarting `suricata.service` then did;
- after a day, the shim's journal holds no `no fresh proof` beyond the 30 seconds after a start of
  Suricata, and the `stats` records show no `unauthorized` connection.

## Escalation

- **`response.recommended`:** the operator confirms the attack from the finding and the web
  server's log, and blocks the address with the host's firewall, or the provider's, for the
  duration recommended or less. A block of a shared address, such as a company's NAT or a mobile
  network's, blocks everyone behind it.
- **`response.refused`:** most often `not-attested` or `stale`. A `not-attested` refusal while the
  proof is failing is the proof's problem; `stale` with sessions waiting is the budget's or the
  queue's. A refused proposal of an address that did attack is still the operator's to judge,
  from the finding.
- **`suricata-attest-proof.service` failed:** its journal says which check. A pinned file changed:
  review the change, pin the files again and restart `suricata.service`, so that it loads them.
  Other arguments: review the unit and its drop-ins, then pin the command line again.
- **`unauthorized` connections** on the attestation socket: a program of a user that is not a
  producer reached the socket's directory, which only root, `secops` and the group
  `nullrivet-attest` enter. The incident process.

## Approval through the response broker

The rule can send its proposals to the [response broker](../RESPONSE.md) instead, where an
administrator approves or denies each one. The broker verifies the shim's signature with its
public key, checks the request against a policy root writes, and keeps a journal. An approval
blocks the address in the VM's nftables until the response's end.

Install `nftables`, then the broker as [its install](../RESPONSE.md#install) says, with `secops`
in the group `nullrivet-response-clients`, its service manager started again with
`systemctl restart user@1001` so that the daemon is in the group, and the administrators in
`nullrivet-response-admins`.
Its unit makes the broker's table, `inet nullrivet_response`, before it starts. Its policy,
`/etc/nullrivet-response/policy.json`, names the shim as this runbook set it up:

```json
{
  "v": 1,
  "adapter": "nftables",
  "asset": "vm01",
  "clients": [{ "user": "secops" }],
  "admins": [{ "user": "root" }],
  "issuers": {
    "suricata-vm01": {
      "sources": ["suricata"],
      "keys": { "suricata-vm01-1": "<the public key>" },
      "detections": ["1000001:1"]
    }
  },
  "actions": {
    "firewall.block_ip": {
      "mode": "approval",
      "scope": "host",
      "maxSeconds": 3600,
      "minSeverity": "high",
      "maxEventAgeSeconds": 900,
      "perHour": 20,
      "maxActive": 100,
      "cooldownSeconds": 3600,
      "maxBlockedSecondsPerAddressPerDay": 7200,
      "protected": ["192.0.2.50"]
    }
  }
}
```

- **The public key** is `openssl pkey -pubin -in /etc/suricata-attest/signing.pub -outform DER | base64 -w0`.
- **`detections`** are the shim's `rules`: the broker takes no attestation of another signature.
- **`protected`** holds the security team's scanner, which notes.txt accounts for: the broker
  refuses it whatever a task proposes.
- **`adapter`** `dry-run` instead tries the whole path without blocking: the broker logs the block
  it would make. A journal is of one adapter: move it aside before changing it, as
  [the journal](../RESPONSE.md#journal) says.

In the daemon's configuration, the broker's socket under `response`, with the file the daemon
keeps the requests it follows in across its restarts, `"mode": "approval"` in the rule, and the
notifications of the mode in the route:

```json
"broker": {
  "socket": "/run/nullrivet-response/client/broker.sock",
  "followFile": "./response-follow.json"
}
```

```json
{ "events": ["response.pending", "response.failed", "response.refused", "response.applied", "response.unknown", "response.lost", "response.reverted"], "channels": ["oncall"] }
```

After `systemctl restart nullrivet-response` and the daemon's restart, the request of [Run](#run)
gives a `response` record `pending` and a `response.pending` notification. As root:

```sh
nullrivet-response pending
nullrivet-response approve <the id>
nullrivet-response active
nft list set inet nullrivet_response block4
```

The approval is answered `carried out`, once the broker read the set back holding the address, with
the request's id as the element's comment and a timeout that ends with the response. Within 10
seconds the daemon writes an `outcome` record `applied`, and the route gets `response.applied`. The
client's requests are dropped from then: a new connection from it times out, and `active` counts
the packets the block dropped. The VM's ruleset holds no flowtable: one would keep the broker from
approving. When the response
ends, the kernel removes the element, whether the broker runs or not, and the daemon writes an
`outcome` record `ended`. `nullrivet-response revert <the id>` ends it earlier, and
`nullrivet-response stop` removes every block. A request of the scanner's address is refused as
`protected`, and the daemon's record is `failed` with that refusal. An attack sent from a private
address, as from a machine of your own network, is refused as `private`: the broker blocks no
address of 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 100.64.0.0/10 or fc00::/7 unless the
action's `allowedPrivate` lists its range.

- **`response.pending`:** the administrator confirms the attack from the session's finding, as for a
  recommendation, before `expiresAt`; past it the request can no longer be approved.
- **`response.failed`:** `broker.refusal` is the policy's reason, and `broker.error` says why the
  request did not reach the broker. A `signature` refusal means the shim signed with a key the
  policy does not hold, or the attestation was changed on its way. Of an `outcome` record, the
  broker failed to carry out a response approved: its log says why.
- **`response.unknown`:** an `nft` did not end in time. The broker reads the set back once no `nft`
  it started may still change it, and the next record says whether the block was there. Until
  then it approves nothing. Of an `unremoved` record, the broker has not read back removed a block
  that a revert or the stop ended, two minutes after the daemon recorded it: `nullrivet-response
  status` says what keeps it from approving, as a table changed by hand, and `active` lists a block
  still there. The daemon tells it again every hour until the broker reads the block back
  removed.
- **`response.lost`:** the block left the set before its end, as when the host's firewall was
  reloaded with `flush ruleset`, which removes the broker's table with the rest. The broker does
  not add it back, and approves nothing while its table is missing: `systemctl restart
  nullrivet-response` makes it again, empty. Decide again from the finding whether the address
  must be blocked.
- **`response.reverted`:** an administrator reverted the response, or the emergency stop ended
  it, and the broker read its block back removed. A revert whose block the broker could not remove
  is recorded with `broker.removed` `false`, and notified once a later reading shows the block
  gone; past two minutes, it is told as `response.unknown` meanwhile.

## Automatic response

The broker may approve on its own the requests of a narrow, reviewed case: a signature specific
enough that its matches are attacks, of a severity high enough, with short blocks and low limits.
It never does so before its policy was measured against the administrators' decisions. Roll it out
in three steps, and go back a step whenever the journal shows a block an administrator would not
have made.

1. **Shadow.** Keep `"mode": "approval"`, and add the automatic policy to the action, with
   `"shadow": true`. Each request is evaluated as the automatic mode would, written to the journal,
   and waits for an administrator as before: neither the administrator nor the model sees the
   evaluation. After a period with enough requests, `nullrivet-response shadow` shows how often it
   agreed with the decisions, and each request where they differ. Read each: a request it held
   eligible that was denied is a block the automatic mode would have made. Each change of the
   policy file is measured apart, the policy in force first, so that a refinement is read on the
   requests it evaluated alone.

   ```json
   "automatic": {
     "shadow": true,
     "detections": { "suricata-vm01": ["1000001:1"] },
     "minSeverity": "high",
     "maxEventAgeSeconds": 120,
     "maxSeconds": 600,
     "maxActive": 5,
     "perHour": 5,
     "protected": ["192.0.2.50"],
     "breaker": { "maxRequests": 10, "windowSeconds": 600, "maxFailures": 2 }
   }
   ```

   The breaker's `maxRequests` is less than the action's `perHour`, which refuses the requests past
   it before the breaker counts them.

2. **Controlled.** Set the action's `"mode": "automatic"`, drop `shadow`, and keep the limits low.
   In the daemon's configuration, set the rule's `"mode": "automatic"`, and add
   `response.automatic` to the route: each response the broker carries out on its own is notified,
   `high`, for a person to revert it if it is wrong. A request the automatic policy declines waits
   for an administrator, as `pending` shows with why. `nullrivet-response status` shows the
   breaker, and `nullrivet-response trip` suspends the automatic approvals at once, leaving those
   of the administrators.
3. **Expanded.** Raise the limits, or add a detection, one at a time, as the journal shows them
   right. Each change is a new policy, whose SHA-256 the journal writes with each decision it makes.

- **The breaker trips** on a burst of requests, on responses that fail in a row, on an outcome not
  known, on the emergency stop, and on `trip`. It holds across restarts: after reading why in
  `status` and the broker's log, `nullrivet-response rearm` lets the automatic policy approve
  again.
- **`protected` of the automatic policy** holds the addresses only an administrator may block: the
  proxies, balancers, resolvers and partners whose block would cut the VM off. The broker still
  refuses the VM's own addresses, its gateways and the action's `protected` to everyone.
- **No renewal.** An address a block of the broker held at any time in the last day, whoever
  approved it, waits for an administrator.

## Limitations

- **Nothing is blocked without a person, unless the broker's policy says so.** Nothing is blocked
  by the daemon or its tasks: a recommendation waits for the operator, and a request of the
  approval mode for an administrator of the broker. A request of the automatic mode is blocked
  without one only when the broker's own automatic policy allows it.
- **The daemon's memory.** Which observations a response rested on is kept in memory: after the
  daemon restarts, an observation younger than `maxEventAgeSeconds` that the task is given again
  can support a second recommendation.
- **Shared and changing addresses.** A NAT, a proxy, a mobile network or Tor names many clients
  with one address, and the address of a client that attacked may later be another's.
- **What the signature tells.** The handshake shows the address was the client's; the signature's
  match is what says the request was an attack, and a client that is not an attacker can send a
  request that matches it.
- **Lost alerts.** Suricata drops the alerts it cannot write to the shim at once, as while the shim
  restarts or falls behind, and the shim loses the first alert it writes after the daemon stops or
  restarts. A lost alert is one recommendation fewer, never one more.
- **The first 30 seconds of a run** of Suricata have no attestations.
- **A change to a pinned file** stops the attestations within tens of milliseconds, and one the
  path unit misses within 30 seconds: see
  [Proof of Suricata's configuration](#proof-of-suricatas-configuration).
- **What a batch keeps.** A batch past its `bytes` is cut, and an event the task did not receive
  whole supports no proposal.
- **Suricata's user and root.** A process of the user `suricata` can write alerts to the shim and
  proofs; root can change everything this runbook installs. The attestation is as trustworthy as
  Suricata on the VM.
