# Response broker

`nullrivet-response` decides whether a response the daemon asks for may be carried out, and carries
it out. The daemon's rules of the `approval` mode send it the proposals they accept, each with the
attestation it rests on as its producer signed it; the broker checks the request against a policy
of its own, writes it to a journal, and waits for an administrator to approve or deny it. An
approval is checked again, written, and only then carried out: a block of the address in the host's
nftables, which the kernel removes at the response's end, or a freeze of a systemd unit, which the
broker's executor, a program of its own, carries out and thaws at the response's end: see
[Freezes](#freezes). An action of the `automatic` mode lets the broker approve on its own, for the
rules of the daemon's `automatic` mode, the requests a narrower policy of its own allows: see
[Automatic mode](#automatic-mode). A freeze is approved by an administrator alone: its automatic
policy is evaluated in the [shadow](#shadow) alone.

The broker is a separate executable, run as a user of its own. It holds none of the agent's code,
reads no model's output but the one line of rationale it shows the administrator, and trusts the
daemon for nothing: a client that forged or changed the evidence holds no producer's key, and its
request is refused. Its policy names its adapter: `nftables`, which blocks, with `CAP_NET_ADMIN`
alone, or `dry-run`, which writes what it would do and changes nothing on the host. It never
changes a unit itself: it asks the executor, which runs as a user of its own with no capability,
under a policy of its own that root writes.

- [Install](#install)
- [Policy](#policy)
- [Requests](#requests)
- [Approval](#approval)
- [Automatic mode](#automatic-mode)
- [Firewall](#firewall)
- [Freezes](#freezes)
- [Administration](#administration)
- [Journal](#journal)
- [Clock](#clock)
- [Limitations](#limitations)

## Install

The broker runs on Linux only: it names the processes that connect by the credentials the kernel
gives for a connection, and reads the host's routes in `/proc`. The nftables adapter needs `nft`,
of the `nftables` package, as a file of root's in `/usr/sbin`, `/sbin`, `/usr/bin` or `/bin`.
[`docs/systemd/`](systemd/) holds the unit, `nullrivet-response.service`, and the files that make
its user, its groups and its directories. Build the executable with
`bash scripts/build.sh '' dist/nullrivet-response nullrivet-response`, then as root:

```bash
install -m 0755 dist/nullrivet-response /usr/local/bin/
install -D -m 0644 docs/systemd/nullrivet-response-sysusers.conf /etc/sysusers.d/nullrivet-response.conf
install -D -m 0644 docs/systemd/nullrivet-response-tmpfiles.conf /etc/tmpfiles.d/nullrivet-response.conf
systemd-sysusers && systemd-tmpfiles --create
usermod -aG nullrivet-response-clients <the daemon's user>
usermod -aG nullrivet-response-admins <each administrator>
systemctl restart user@<the daemon's user's uid>
install -d -m 0750 -o root -g nullrivet-response /etc/nullrivet-response
install -m 0640 -o root -g nullrivet-response policy.json /etc/nullrivet-response/
install -m 0644 docs/systemd/nullrivet-response.service /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now nullrivet-response
```

A process keeps the groups it started with, and the daemon runs as a unit of its user's service
manager, which a lingering user keeps running: `systemctl restart user@<uid>` starts both again in
the group of the clients. The restart stops every unit that manager runs, and starts again only
those enabled: on a user that runs other services, restart it when they may stop. A daemon started
before the `usermod` cannot reach the broker: its records are `failed`, with `broker.error`
`connect EACCES`. An administrator is in the group of the administrators from their next login.

| Path | What |
|---|---|
| `/etc/nullrivet-response/policy.json` | The policy: root's, of the broker's group, mode 0640. Read when the broker starts. |
| `/var/lib/nullrivet-response/` | The journal, `journal.jsonl`, the emergency stop, `stopped`, and the record of a write that failed, `journal.jsonl.failed`: the broker's, mode 0700. |
| `/run/nullrivet-response/client/broker.sock` | The clients' socket, in a directory of the broker's user and the clients' group, mode 2750. |
| `/run/nullrivet-response/admin/admin.sock` | The administrators' socket, in a directory of the broker's user and the administrators' group, mode 2750. |
| `/run/nullrivet-response/executor/executor.sock` | The executor's socket, in a directory of the executor's user and the broker's group, mode 2750: see [Freezes](#freezes). |

`nullrivet-response serve` takes `--policy`, `--state`, `--client-socket`, `--admin-socket` and
`--executor-socket`, each an absolute path, in place of the ones above. It reads the firewall back
before it serves, and the executor too while its policy allows freezes. On
SIGTERM or SIGINT it lets the operation under way end, and its outcome be written, and begins none
of those waiting but a stop; the unit gives it 180 seconds. It exits with 0 once stopped so, 1 on a
failure, as a journal another broker holds, 2 on a
policy it refuses, a runtime that cannot read the peer credentials of a connection, or an nftables
adapter without `nft`, and 3 on an emergency stop that neither its file nor the journal could hold:
the unit restarts it on none of 2 and 3.

`nullrivet-response firewall`, run as root, makes the broker's table when it does not exist, and
checks the one that does, which keeps its blocks: see [Firewall](#firewall). It exits with 0 when
the table is as the broker expects it, 1 when it is not or could not be made, and 2 without `nft`.
The unit runs it before the broker starts, as root, and starts the broker whatever it exits with:
the broker reads the table back itself, and approves nothing while it is not as root makes it.

- **The capability.** With the nftables adapter, the unit gives the broker `CAP_NET_ADMIN` and no
  other, which the two programs it runs inherit. The capability allows more than the broker does:
  it runs `nft`, by the path it found, with the commands of its adapter, which name its own table
  and no other, and `systemctl show`, of a file of root's, which reads the properties of the unit a
  freeze falls on through the system bus and changes nothing. With the dry run, remove the unit's
  `ExecStartPre` line and leave `CapabilityBoundingSet=` and `AmbientCapabilities=` empty: it needs
  neither.

- **The sockets.** Each takes the group of its directory by the set-group-ID bit, with mode 0660:
  the group decides who reaches it, and the broker checks each connection again by the uid the
  kernel gives it, against the policy's `clients` or `admins`. A connection of any other user is
  closed unanswered. The broker refuses a directory that is not its user's, lacks the set-group-ID
  bit, or that others can enter or its group write.
- **The state directory** must be the broker's user's and written by no other. The journal must be
  a regular file of that user, with mode 0600 and one link. A broker locks its journal while it
  runs: a second one on the same state directory stops before it reads it.
- **The policy file** must be root's, written by neither its group nor others, with one link, and
  at most 1 MiB; it is opened without following a link. A change takes a restart.

The daemon's socket directory must be outside every sandbox: the daemon refuses a rule whose
sandbox would show it.

## Policy

```json
{
  "v": 1,
  "adapter": "nftables",
  "asset": "vm01",
  "clients": [{ "user": "nullrivet" }],
  "admins": [{ "user": "root" }, { "user": "alice" }],
  "issuers": {
    "suricata-vm01": {
      "sources": ["suricata"],
      "keys": { "suricata-vm01-1": "MCowBQYDK2VwAyEA..." },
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
      "allowRenewal": false,
      "cooldownSeconds": 3600,
      "maxBlockedSecondsPerAddressPerDay": 7200,
      "protected": ["192.0.2.10"]
    }
  }
}
```

| Field | Rule |
|---|---|
| `v` | `1` |
| `adapter` | `nftables`, which blocks in the host's firewall, or `dry-run`, which changes nothing: named in every policy, since it decides whether the broker changes the host. A journal is of one adapter: see [Journal](#journal). |
| `asset` | The host, as the attestations name it: 1 to 128 lower-case letters, digits, dots, underscores or hyphens. |
| `clients` | 1 to 16 users that may ask for responses: the daemon's user. Not root, which a client never is, since it reads what an attacker may have written. |
| `admins` | 1 to 16 users that may approve, deny, stop and resume. Root may be one. |
| `issuers` | 1 to 16 producers, by the `issuer` their claims name. |
| `issuers.*.sources` | 1 to 64 sources its attestations may be of. |
| `issuers.*.keys` | 1 to 16 Ed25519 public keys, by key id, each the base64 of its DER SubjectPublicKeyInfo, as `openssl pkey -pubout -outform DER \| base64 -w0` writes it. A key id names one key of one issuer. |
| `issuers.*.detections` | 1 to 1,024 of the sensor's rules, as the claims' `rule` names them, that a response may rest on: those the operator reviewed as evidence enough. Each is 1 to 128 printable ASCII characters with no space at either end, as a signature's id and revision or a rule's name, which may hold spaces. |
| `actions` | By action, `firewall.block_ip` or `systemd.freeze_unit`: its limits. An action the policy does not name is refused. |
| `mode` | `approval`: each response waits for an administrator. `automatic`: the broker approves on its own the responses its `automatic` policy allows, of a client that asks it to: see [Automatic mode](#automatic-mode). A freeze takes `approval` alone. |
| `automatic` | The automatic policy: required in the `automatic` mode, and taken in the `approval` mode only with `"shadow": true`, the one way a freeze takes it. |
| `scope` | `host`: the firewall of the host the broker runs on. |
| `maxSeconds` | The longest response, 60 to 86,400, and no more than the action's seconds a day. |
| `minSeverity` | The least severity of the attesting event, as its producer signed it. |
| `maxEventAgeSeconds` | The oldest observation a response rests on, 60 to 86,400, when it is asked and when it is approved. |
| `perHour` | Requests of the action taken in the last hour, all targets together, 1 to 1,000. |
| `maxActive` | Responses in force at once, 1 to 4,096. |
| `allowRenewal` | `false`, or left out: a response in force is never extended. |
| `cooldownSeconds` | How long after a response of a target, an address or a unit, ends, or its request is denied or lapses, the target may not be asked for again, 0 to 604,800. |
| `maxBlockedSecondsPerAddressPerDay` | Of a block: the seconds of responses one address may hold in 24 hours, the new one with them, 60 to 86,400. |
| `protected` | Of a block: up to 256 addresses, or ranges as `address/prefix` whose address is the range's first, no response may fall on. |
| `allowedPrivate` | Of a block: up to 256 ranges of private addresses a response may fall on, each within 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 100.64.0.0/10 or fc00::/7. Left out, no private address is blocked: a host's neighbours, its clients behind a NAT and its own services are found there. List a range only to contain a threat inside it. |
| `maxFrozenSecondsPerUnitPerDay` | Of a freeze: the seconds of freezes one unit may hold in 24 hours, the new one with them, 60 to 86,400. |
| `allowedUnits` | Of a freeze, required: 1 to 256 units a freeze may fall on, each the exact name of a service, as `web.service` or `worker@1.service`: no pattern and no scope. `maxActive` is at most their number. A unit whose freeze would cut the host off from its administrators or from the freeze's undoing is refused: the broker's and the executor's own, `dbus.service`, `dbus-broker.service`, `polkit.service`, `sshd.service`, `ssh.service`, `console-getty.service`, and every unit whose name begins with `systemd-`, `sshd@`, `ssh@`, `getty@` or `serial-getty@`. |

A user is resolved to its uid when the broker starts. No list may name the broker's own user or the
overflow user, which the kernel gives the processes of other user namespaces, and no user may be
both a client and an administrator: a client may not approve its own requests. A key repeated in
one object of the file is refused, as is any field the table does not name.

The broker always protects, whatever the policy says, the host's own addresses, the gateways of its
routes, and the link-local ranges, where a cloud's metadata service and the neighbours of the host's
links are. It reads them again at each request and each approval; one it cannot read is taken as
protecting every address.

A freeze's limits, on Falco's alerts of a process:

```json
"issuers": {
  "falco-vm01": {
    "sources": ["falco"],
    "keys": { "falco-vm01-1": "MCowBQYDK2VwAyEA..." },
    "detections": ["Outbound connection to a mining pool", "Miner started from a writable directory"]
  }
},
"actions": {
  "systemd.freeze_unit": {
    "mode": "approval",
    "scope": "host",
    "maxSeconds": 120,
    "minSeverity": "high",
    "maxEventAgeSeconds": 60,
    "perHour": 5,
    "maxActive": 2,
    "allowRenewal": false,
    "cooldownSeconds": 300,
    "maxFrozenSecondsPerUnitPerDay": 600,
    "allowedUnits": ["web.service", "batch-worker.service"]
  }
}
```

The executor's own policy lists the units it freezes again, apart from this one: a unit this policy
allows and the executor's does not is refused by the executor. See [Freezes](#freezes).

The effective limits of a rule of the daemon are the stricter of the rule's and the policy's: the
daemon refuses what its rule does not allow before it asks, and the broker refuses what its policy
does not allow whatever the daemon decided.

## Requests

A connection writes one JSON line and reads the one line of its answer. The clients' socket takes
requests:

```json
{"v":1,"type":"request","id":"0b0e3c1e-8f6a-4c1e-9a43-2a9b1f6f0c11","action":"firewall.block_ip","address":"203.0.113.77","seconds":900,"rule":"inbound","session":"1a2b3c4d5e6f","finding":1,"rationale":"Path traversal from this address.","evidence":{"v":1,"payload":"eyJpc3N1ZXIiOi...","keyId":"suricata-vm01-1","signature":"4Jq..."}}
{"v":1,"type":"request","id":"5f3a9e21-7c4b-4d8e-a1f0-6b2c9d8e7f10","action":"systemd.freeze_unit","unit":"batch-worker.service","seconds":120,"rule":"falco-alerts","session":"1a2b3c4d5e6f","finding":1,"rationale":"A miner runs in this unit.","evidence":{"v":1,"payload":"eyJpc3N1ZXIiOi...","keyId":"falco-vm01-1","signature":"pQ2..."}}
```

| Field | Rule |
|---|---|
| `id` | A random UUID, the daemon's record's. |
| `action`, `seconds` | As proposed: `firewall.block_ip` or `systemd.freeze_unit`, any other refused as `malformed`; `seconds` 60 to 86,400. |
| `address` or `unit` | The target, in the field its action names: the address of a block, as [`propose_response`](TOOLS.md#propose_response) takes one; the unit of a freeze, the name of a systemd service or scope. The other field is refused as `malformed`. |
| `rule`, `session`, `finding` | Where the proposal comes from, for the administrator to find it in the daemon's records. |
| `rationale` | The model's reason: one line of at most 200 characters, shown to the administrator as the model's. |
| `evidence` | The attestation, as the producer wrote it: see [Attestations](DAEMON.md#attestations). |
| `mode` | `automatic` when the daemon's rule lets the broker approve on its own; `approval`, or left out, when every response waits for an administrator. It never widens what the policy allows: a freeze asked in the `automatic` mode waits for an administrator. |

A line is at most 16 KiB and must be written within 5 seconds of the connection; a field the table
does not name, or written twice, is refused. The broker checks, in order:

1. The request's form.
2. Its id: a request sent again with the same fields, as by a client that lost the answer, is
   answered with its state, even while the broker is stopped; the same id with any other field, or
   of another client, is refused, and so is the id of a request the broker took before and has
   forgotten since: an id names one request for the journal's life.
3. That it is not stopped, its journal takes entries, and the system's clock agrees with its own:
   see [Clock](#clock).
4. The action and its `maxSeconds`.
5. The evidence. The signature is checked over the bytes the producer wrote, before any claim is
   read: a key the policy names, under the key id the attestation gives, must have signed them.
   Then the claims: their issuer must be the key's, of a source and detection the policy allows,
   about this `asset`, giving the target the role the action needs, `inbound-source` for
   `firewall.block_ip` and `process` for `systemd.freeze_unit`, the very address or unit requested,
   of a severity no lower than `minSeverity`, no more than a minute ahead of the broker's clock, no
   older than `maxEventAgeSeconds`, and of an observation no request rested on before.
6. That the address is not protected, and not private unless `allowedPrivate` holds it; that the
   unit is one `allowedUnits` lists.
7. That no request of the target waits or is in force, that it is past its cooldown, and that the
   day's seconds of the target leave room for this one.
8. The requests of the last hour.
9. Of a freeze, once every other check passed: the unit and the process, as systemd and `/proc`
   show them now, which must take a freeze: see [Freezes](#freezes).

A request that passes is written to the journal and answered `pending`, with `expiresAt`: the time
its evidence grows older than `maxEventAgeSeconds`, past which it can no longer be approved. One the
automatic policy approves is answered with its outcome instead, as an approval is: see
[Automatic mode](#automatic-mode). A
request refused is answered with its `refusal`, written to the broker's log, and not to the
journal. The log writes a control character, a line break or a direction override a client sent as
an escape, as `\u{a}`, so that each of its lines is one the broker wrote.

```json
{"v":1,"id":"0b0e3c1e-8f6a-4c1e-9a43-2a9b1f6f0c11","state":"pending","expiresAt":"2026-12-07T13:15:00.000Z"}
{"v":1,"id":"0b0e3c1e-8f6a-4c1e-9a43-2a9b1f6f0c11","state":"refused","refusal":"signature"}
```

| Refusal | Why |
|---|---|
| `malformed` | The line or a field is not as the protocol states. |
| `busy` | 64 operations of clients wait already, or 16 of administrators, or 16 requests of a freeze wait for their reading of the executor, or the broker is stopping. |
| `id-reused` | The id names a request with other fields, or of another client, or one taken before. |
| `stopped` | The emergency stop holds. |
| `journal` | The journal is broken, or a write to it failed. |
| `clock` | The system's clock is more than a minute from the broker's. |
| `action`, `seconds` | The policy does not allow the action, or so long a response. |
| `unsigned`, `key`, `signature` | The evidence has no signature, names a key the policy does not, or its signature does not verify. |
| `evidence` | The signed payload holds no claims the broker can read. |
| `issuer`, `source`, `detection` | The claims' issuer is not the key's or the policy's, or their source or detection is not allowed. |
| `asset`, `role`, `address` | The claims are about another host, give the target another role, or name another address or unit. |
| `severity`, `stale`, `ahead` | The attesting event is below `minSeverity`, too old, or dated ahead. |
| `consumed` | The observation supported another request. |
| `protected` | The address is the host's, a gateway, link-local, in `protected`, or the host's addresses could not be read. |
| `private` | The address is private, in no range of `allowedPrivate`. |
| `unit` | The unit is not one `allowedUnits` lists. |
| `ineligible` | The unit or the process is not as a freeze needs it, or could not be read, when the request is taken or approved: see [Freezes](#freezes). |
| `active`, `cooldown`, `daily`, `hourly` | A request of the target waits or is in force, its cooldown runs, its day is full, or the hour's requests are. |
| `max-active`, `client`, `not-pending` | At an approval: too many responses in force, the client that asked is no longer one the policy names, or the request no longer waits. |
| `firewall` | At an approval of a block: the firewall is not as the journal holds it: see [Firewall](#firewall). |
| `executor` | At an approval of a freeze: the executor cannot be read, says it may hold units it cannot name, or holds a freeze no response in force accounts for: see [Freezes](#freezes). |
| `automatic` | The automatic policy declines the request, and its `fallback` is `refuse`. |
| `not-active` | At a revert: the request is no response in force. |
| `not-known` | To a question of a request's state: the broker does not know the request, or it is another client's. |

A client asks what became of a request it made with a question that names its id alone, which the
broker answers at once from what it holds, and never takes as a request: a broker on a new journal
answers `not-known`, and adds no request. The daemon asks it to follow its requests:

```json
{"v":1,"type":"state","id":"0b0e3c1e-8f6a-4c1e-9a43-2a9b1f6f0c11"}
```

The answer is the request's, as to the request sent again, with its state, and with
`"authorization":"automatic"` when the automatic policy approved it:

| State | What |
|---|---|
| `pending` | It waits for an administrator, until `expiresAt`. |
| `expired`, `denied` | It lapsed, or an administrator denied it. |
| `approved` | An administrator, or the automatic policy, approved it, and the adapter or the executor runs. |
| `applied` | Carried out, and read back in the firewall, or answered frozen or read back held by the executor, until `endsAt`. |
| `failed` | The adapter failed to carry it out, or the firewall was read back without it; the executor refused or failed the freeze, could not be reached, or was read back without it. |
| `unknown` | Whether it was carried out is not known yet: see [Approval](#approval). |
| `ended` | It reached its end, `endsAt`. |
| `reverted` | An administrator ended it before its end, with `removed`. |
| `cleared` | The emergency stop ended it, with `removed`. |
| `lost` | Its block left the firewall before its end, as by a reload of the firewall, or its unit was thawed before its end, without a decision of the broker. It is not carried out again. |

`reverted` and `cleared` are decisions, which the journal holds before the block is removed or the
unit thawed. Of a block, `removed` is `true` once a reading of the firewall taken since shows none
of the block, in a table as root makes it with no element the broker cannot read, or no table at
all, while no `nft` the broker gave up on still runs, before that reading or since, which could add
the block back. Of a freeze, it is `true` once a reading of the executor taken since no longer holds
the freeze, while no call the executor made of systemd may still be carried out, and says it holds
no unit it cannot name. A reading taken before the response was carried out, as the one an
approval takes before it blocks or freezes, shows nothing of it. It is `false` until then, as while
a block could not be removed or a unit thawed, and `true` from then on: the journal holds `undone`
once a reading first showed it, and a broker started again, which cannot read its host, still
answers `true`. The dry run, which changes nothing, answers `true`.

A freeze has `removed` in every state it ends in: `ended`, `lost` and `failed` as well. No timer of
the host thaws a unit, and a freeze ended, at its end, before it or as it failed, stays frozen until
the executor thaws it: a response ended is not a unit thawed. A block's `ended`, `lost` and `failed`
have none: the kernel removes a block at its end, and one lost or failed was read back without it,
or is removed with those of the responses the journal ended, which keep the broker from approving
while they stay.

## Approval

An administrator approves a pending request by its id. The broker checks it again as it stands
then: the stop, the journal, the clock, that its client is still one the policy names, by uid and
name, and the host of its action, which it reads back first: the firewall of a block, the executor
of a freeze. Then the evidence under the policy it runs with now, its age, the protected and private
addresses or the units allowed, the day's seconds of the target and `maxActive`, and of a freeze,
the unit and the process as they are now. A policy changed since the request was taken, a client
or a key withdrawn, an address the host took since, a unit or a process changed since, or a host
not as the journal holds it refuse it. Then it writes the approval to the journal, with when the
response ends, and only then calls the adapter or the executor, then writes `applied` once the
firewall was read back holding the block, or the executor answered the unit frozen, or `failed`.

- **An outcome not known.** An `nft` that does not end in 10 seconds is killed; whether the firewall
  changed is then not known, and the response is `unknown`, as is an approval the journal holds
  without its outcome after a crash. The broker reads the firewall back once no `nft` it started
  may still change it: a response whose block is there is `applied`, one whose block is not is
  `failed`, and one past its end is `ended`. An `nft` not seen to end once killed keeps the broker
  from approving, and from reading the firewall as settled, until it ends; a restart ends it with
  the unit's control group. A reading begun while such an `nft` ran settles nothing, even when the
  `nft` ended during it, as it may have changed the firewall after the reading: the next reading
  does. A freeze whose answer the executor did not write within 90 seconds, or that the executor
  answered it may hold, is `unknown` the same way, and settled by a reading of the executor: see
  [Freezes](#freezes). A response of an outcome not known counts as in force until it would
  have ended. Nothing is ever carried out again: the broker never adds a block it did not add at
  its approval, nor asks for a freeze it did not ask for at its approval.
- **One at a time.** Requests, approvals, denials, and the stop's entry in the journal run one
  after the other, so that no two decisions count the same limit at once. At most 64 operations of
  clients and 16 of administrators wait; one more is refused `busy` at once, so that a client that
  closes its connections and asks again cannot hold the administrators back. Apart from those, at
  most 16 requests of a freeze in its [shadow](#shadow) wait for their reading of the executor; one
  more is refused `busy`, so that the requests an executor slow to answer holds leave the blocks
  room.
- **A denial** ends a pending request; its address is in cooldown from then.
- **A request not decided** lapses at its `expiresAt`, and its address is in cooldown from then.
  The broker writes `expired` to the journal once it sees the lapse, at its next operation or
  within 30 seconds.

## Automatic mode

An action of the `automatic` mode lets the broker approve a request with no administrator, when its
client asks it to and its automatic policy allows it. The policy narrows what an administrator may
approve, and never widens it: a request it approves has passed every check of
[Requests](#requests) first, and its response is carried out as an approval's is, by the same
adapter, with the same outcomes.

```json
"firewall.block_ip": {
  "mode": "automatic",
  "maxSeconds": 3600,
  "...": "the limits of the action, as in the approval mode",
  "automatic": {
    "detections": { "suricata-vm01": ["1000001:1"] },
    "minSeverity": "critical",
    "maxEventAgeSeconds": 120,
    "maxSeconds": 900,
    "maxActive": 10,
    "perHour": 5,
    "protected": ["192.0.2.0/28"],
    "fallback": "approval",
    "breaker": { "maxRequests": 10, "windowSeconds": 600, "maxFailures": 2 }
  }
}
```

| Field | Rule |
|---|---|
| `shadow` | `true` in the `approval` mode only: see [Shadow](#shadow). Left out, `false`. |
| `detections` | By issuer, the detections a response may rest on with no administrator: each among the issuer's own `detections`, those the operator reviewed as specific enough. |
| `minSeverity` | The least severity of the attesting event, the action's or graver. |
| `maxEventAgeSeconds` | The oldest observation, 10 seconds to the action's. |
| `maxSeconds` | The longest response, 60 seconds to the action's. |
| `maxActive` | Responses the automatic policy approved in force at once, 1 to the action's. |
| `perHour` | Responses the automatic policy approved in the last hour, 1 to the action's. |
| `protected` | Of a block: up to 256 addresses or ranges only an administrator may block, the proxies, balancers, resolvers, gateways and partners a block of which would cut the host off. |
| `allowedUnits` | Of a freeze, required: 1 to 256 of the action's `allowedUnits`, those a freeze may fall on with no administrator, and no fewer than its `maxActive`. Only an administrator may freeze the others. |
| `fallback` | What becomes of a request the policy declines: `approval`, the default, waits for an administrator; `refuse` refuses it `automatic`. A freeze takes `approval` alone. |
| `breaker.maxRequests`, `breaker.windowSeconds` | More requests of the action taken than `maxRequests`, 1 to 1,000, in `windowSeconds`, 60 to 86,400, trip the breaker: those refused are not counted. `maxRequests` is less than the action's `perHour`, which refuses the requests past it before they are counted. |
| `breaker.maxFailures` | Responses of the action the policy approved that fail in a row, 1 to 100, trip the breaker. |

The mode in force is the narrower of the policy's and the client's: a client that asks for an
administrator, as a rule of the daemon's `approval` mode does, has its request wait, and a policy
of the `approval` mode approves nothing on its own, whatever a client asks. The model never chooses
the mode: the daemon's rule and the broker's policy do.

| Policy | Client | What becomes of a request |
|---|---|---|
| `approval` | any | It waits for an administrator. |
| `approval`, with `shadow` | any | It is evaluated, the result written, and it waits for an administrator. |
| `automatic` | `approval` | It waits for an administrator. |
| `automatic` | `automatic` | It is evaluated: approved and carried out, or as `fallback` says. |

**Evaluation.** The broker checks the request as any other, then reads the firewall back, or the
executor for a freeze, as for an approval, and checks the request again at that moment, then
evaluates it against the automatic policy, and approves it only when every check holds. A request it
refuses has no reading made on its account. The first that does not is written with the request, and
shown to the administrators in `pending`:

| Reason | Why the automatic policy does not approve it |
|---|---|
| `client` | Its client asks for an administrator. |
| `firewall` | The firewall is not as the journal holds it, or an `nft` the broker gave up on may still change it. |
| `executor` | The executor cannot be read, or holds a freeze no response in force accounts for, or one whose unit systemd was not read back frozen: of a freeze. |
| `target` | Of a freeze in its shadow: the unit or the process, read again for the evaluation, is no longer as a freeze needs it, or could not be read, as a process that ended or a unit that restarted since the request was taken. |
| `breaker` | The breaker holds. |
| `volume` | More requests than the breaker takes in its window: the breaker trips. |
| `detection`, `severity`, `stale`, `seconds`, `protected` | Out of the automatic policy's detections, severity, age, length, or protected ranges of a block; of a freeze, `protected` is a unit its `allowedUnits` does not list. |
| `renewal` | The address or the unit had a response in force at any time in the last day, whoever approved it: the automatic policy never renews a response. |
| `hourly`, `max-active` | The automatic policy's hour or responses in force are full, or the action's responses in force, whoever approved them. |

The approval is written as an administrator's is, with `authorization` in place of the
administrator: the automatic mode, the SHA-256 of the policy's text, and the issuer and detection
of the evidence. No automatic approval is ever written as an administrator's. The stop, a broken
journal, a clock that moved, and the protections of the host hold the automatic mode as they hold
the administrators, and an administrator approving a request the automatic policy declined passes
every check an approval passes.

### Breaker

The breaker suspends the automatic approvals, and leaves those of administrators. It trips on:

- more requests of the action taken than `breaker.maxRequests` in `breaker.windowSeconds`;
- `breaker.maxFailures` responses of the action it approved that failed in a row;
- a response it approved whose adapter did not answer in time, the trip written before the reading
  of the firewall that settles the outcome, or whose outcome is not known, as one the broker ended
  while carrying out, which it finds when it starts again;
- the emergency stop, which a `resume` does not rearm;
- an administrator's `trip`, which holds from the moment the broker reads the command, as the stop
  does: the requests already waiting are evaluated with it. Unlike the stop, which has a file of its
  own, the trip is held in memory alone until the journal holds it, after the operations already
  waiting; the command answers ok only then. A broker that ends before then has not kept it: a
  `trip` that did not exit with 0 must be run again.

A trip suspends the automatic approvals of every action.

The journal holds the trip, so that a restart keeps it, until an administrator rearms it with
`rearm`, once the cause is understood; a stop must be resumed first, and a rearm asked before a
`trip` is refused, the trip being the later decision. While it holds, the requests of
the automatic mode wait for an administrator, or are refused, as `fallback` says. A rearm clears the
failures in a row only when the breaker held: one that clears the [shadow](#shadow)'s breakers
alone leaves them counted, so that no evaluation of a shadow brings the trip of the automatic mode
further off.

### Shadow

An action of the `approval` mode whose `automatic` policy has `"shadow": true` evaluates each
request as the automatic mode would, by the same evaluation, and approves nothing. The result is
written to the journal, `shadow-evaluated`, before the request is shown to any administrator, and
the request then waits as any other. The evaluation counts apart: the hour, the responses in force
and the renewals of the automatic policy are counted over the requests it held eligible, as though
they had been carried out when evaluated, and its breaker over its own evaluations, so that no
evaluation spends the capacity of the approvals. Each action's shadow has a breaker of its own,
which trips on volume alone, as a response it never carried out cannot fail, and holds the
evaluations of its action alone: a burst of freezes leaves the shadow of blocks evaluating as it
would have. The breaker's trips, by the automatic mode, the stop or an administrator's `trip`, hold
every shadow's evaluations as they would hold the automatic mode, until `rearm`, which clears every
shadow's breaker too. `status` tells when the breaker holds, and `shadow` when one of a shadow does.

A freeze's automatic policy is taken in the shadow alone. Its `allowedUnits` lists the units a
freeze may fall on with no administrator, among those of the action: a freeze of another unit is
declined `protected`. The request is checked first as any freeze is: a unit or a process that is not
as the sensor observed it, or evidence older than the action takes, refuses it before any
evaluation. The evaluation declines while the executor cannot be read or holds a freeze it has not
read back thawed: it reads the executor back outside the broker's queue, so that no operation waits
behind the request for an executor slow to answer. The request is taken in two turns of the queue,
its checks made in the first and again in the second, and the executor read between them by the
reading between operations, or the one under way. The second turn rests on that reading only when no
freeze, thaw, revert, stop or reading of the broker's followed it within the queue, and reads the
executor again otherwise, within the queue. It reads the unit and the process again too, for the
evaluation alone: one that ended or restarted since the first turn is declined `target`, and the
request waits for an administrator as with no evaluation, whose approval reads them again. At most
16 requests wait for their reading between their turns; one more is refused `busy` once its first
turn ended, and a request that waited is not refused for the room other operations took since. The
hour and the freezes in force are counted over the freezes it held eligible, and the renewals by
unit.

The detections of a freeze's automatic policy are the rules whose match is a compromise with no one
to confirm it: `Miner started from a writable directory`, a program started from `/tmp`, `/var/tmp`
or `/dev/shm` with a mining pool's address in its arguments, and not `Outbound connection to a
mining pool`, a port that a service may reach for other reasons: see the
[runbook](runbooks/process-response.md#falco).

```json
"systemd.freeze_unit": {
  "mode": "approval",
  "allowedUnits": ["web.service", "batch-worker.service"],
  "...": "the limits of the action",
  "automatic": {
    "shadow": true,
    "detections": { "falco-vm01": ["Miner started from a writable directory"] },
    "minSeverity": "critical",
    "maxEventAgeSeconds": 60,
    "maxSeconds": 60,
    "maxActive": 1,
    "perHour": 3,
    "allowedUnits": ["batch-worker.service"],
    "breaker": { "maxRequests": 4, "windowSeconds": 600, "maxFailures": 1 }
  }
}
```

The client is answered as with no shadow, and the model is never told the evaluation. `pending` does
not show it either, so that it does not lead an administrator's decision. `shadow` prints, by action
and by version of the policy, the SHA-256 of its text, the one in force first: when it evaluated its
first and last request, how often the evaluation agreed with the administrators, the requests it
held eligible that were denied, those it declined that were approved, those that lapsed, the count
of those still pending, and each request where the two differ, with its address or its unit. An
action is measured apart from the other, and a policy changed apart from the one before, of the
requests the broker still keeps: those that ended within a day and the longest cooldown, and those
it has not read back undone. The requests are the model's proposals, and `shadow` does not tell one
model's from another's: a change of the daemon's model, its version or its reasoning effort, with
the policy unchanged, is counted with the requests before it. An administrator's decision is no
ground truth either: a divergence is a request to read again, and the measure is how the policy is
refined before it approves anything.

A rollout goes through the shadow first, then the automatic mode on a few detections with low
limits, then wider limits as the journal shows them right: see the
[runbook](runbooks/active-response.md).

## Firewall

The nftables adapter blocks in a table of the broker's own, which root makes before the broker
starts, with `nullrivet-response firewall`:

```
table inet nullrivet_response {
  set block4 { type ipv4_addr; flags timeout; size 4096; counter; }
  set block6 { type ipv6_addr; flags timeout; size 4096; counter; }
  chain input { type filter hook input priority -10; policy accept; ip saddr @block4 drop; ip6 saddr @block6 drop; }
  chain forward { type filter hook forward priority -10; policy accept; ip saddr @block4 drop; ip6 saddr @block6 drop; }
}
```

A drop in any base chain is final, whatever another table accepts: the table blocks alongside the
firewall the host has already, which it does not change. The forward chain holds the traffic that
reaches the containers whose ports the host publishes, by DNAT. Each element counts the packets it
dropped. A table made before its sets had a counter is not as root makes it now: move it aside, as
for a table changed.

- **A block** is an element of `block4` or `block6`, added with `nft create element`, never `add`,
  which would renew an element already there without a word: a block of the address already in the
  set fails the approval. Its timeout is the response's time left, in whole seconds, so that the
  kernel removes it no later than the response's end, whether the broker runs or not. Its comment
  is the request's id. The approval is `applied` once the set was read back holding the element,
  with that comment and a timeout no longer than asked, in a table as root makes it: one changed
  since the approval read it, which may not drop by the block, fails the approval, and the block
  is removed. Applied says the block is in place, not
  that it dropped anything: `active` gives the packets each block dropped, which may stay at none
  when the address does not send again, and neither tells that an incident is contained.
- **What the broker runs.** `nft` alone, by the path it found, with no shell and a fixed
  environment: `create element`, `delete element` and `flush set` on its two sets, `list table` of
  its table, and `list flowtables`, which reads the flowtables of every table. It changes no other
  table, no chain and no rule, and never the host's general policy. Root makes the table; the
  broker never makes it again.
- **Flowtables.** A flow a flowtable offloads leaves the forward hook, where the table drops: a
  connection forwarded before its source was blocked would keep going. While the ruleset holds a
  flowtable, in any table, the broker approves nothing; the blocks in force stay. It does not
  change the flowtable, which is not its own. A flowtable keeps nothing else from being read back:
  a stop and a revert read their table as they do without one.
- **Reading back.** The broker reads its table at start, every 30 seconds, before each approval,
  after an outcome not known, at `active` and `reconcile`, and holds it against the journal:

  | The firewall | The broker |
  |---|---|
  | A response `applied` whose block is gone before its end, less 15 seconds | Writes it `lost`. It is not added again. |
  | A response `applied` whose block is gone at its end | Writes it `ended`. |
  | A block still there 15 seconds past its response's end | Removes it, and writes the response `ended`. |
  | A response `unknown`, in a reading begun once no `nft` may still change the firewall | Writes it `applied` if its block is there and ends no later than the response, in a table as root makes it, as an approval reads it; `failed` if it is not there, ends later or never, or the table is not as root makes it, and removes it; `ended` past its end. |
  | A block of a response `failed`, `ended`, `reverted`, `cleared` or `lost` | Removes it. One it cannot remove keeps it from approving, and `active` lists it, until a later reading removes it. |
  | A block that ends more than 15 seconds after its response, or has no timeout | Approves nothing until a person looks at it. |
  | A block whose comment names no request, or no response of the journal at its address | Approves nothing until a person removes it. |
  | A table missing, as after a reload of the host's firewall, or not as root makes it: a chain, rule, set or element of another kind, a chain of another hook, priority or policy, a set of another type, flag, size or without its counter, or a table flag, as `dormant`, which drops nothing. The handles nft gives are not compared. | Approves nothing. A table missing is made again by `nullrivet-response firewall`, or a restart of the unit; one changed is moved aside by a person first. |
  | A firewall that cannot be read, or a listing in a form the broker cannot read | Approves nothing, and writes nothing: its blocks are not known, and not taken as none. |
  | A flowtable in any table | Approves nothing. |

  `status` and `reconcile` say what keeps the broker from approving; `active` lists the blocks no
  response accounts for. Under the emergency stop, every block the broker reads is removed, and the
  responses in force end as `cleared`, never `lost`. Under a broken journal, the firewall is read
  and nothing is written or removed on the journal's account: a block past its response's end is
  left in place, and listed.

## Freezes

The broker carries out a freeze through the executor, `nullrivet-response executor`: a system unit
of its own, under a user of its own, with no capability. systemd lets that user call `FreezeUnit`
and `ThawUnit` alone, by a D-Bus policy, and on the units a polkit rule lists alone. The executor
takes the requests of the broker's user alone, on its socket, and holds a policy of its own, which
root writes and the broker cannot change: a freeze is carried out only when the broker's policy,
the executor's, the D-Bus policy and the polkit rule all allow it.

A freeze falls on the whole unit: every process of it stops where it is, the one the sensor caught
among them, and the service the unit runs stops answering until it is thawed. A freeze is approved
by an administrator alone: the broker refuses a policy that gives it the `automatic` mode, takes
its automatic policy in the [shadow](#shadow) alone, and the daemon refuses a rule that asks for
one in its `automatic` mode.

### The executor

The broker's `sysusers` and `tmpfiles` files make the executor's user and the directory of its
socket. Then, as root, with polkit installed, which systemd asks about each call of the executor's:

```bash
install -d -m 0750 -o root -g nullrivet-response-executor /etc/nullrivet-response-executor
install -m 0640 -o root -g nullrivet-response-executor policy.json /etc/nullrivet-response-executor/
install -m 0644 docs/systemd/nullrivet-response-executor-dbus.conf /etc/dbus-1/system.d/nullrivet-response-executor.conf
install -m 0640 -o root -g polkitd docs/systemd/nullrivet-response-executor.rules /etc/polkit-1/rules.d/50-nullrivet-response-executor.rules
busctl call org.freedesktop.DBus /org/freedesktop/DBus org.freedesktop.DBus ReloadConfig
install -m 0644 docs/systemd/nullrivet-response-executor.service /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now nullrivet-response-executor
```

```json
{ "v": 1, "broker": "nullrivet-response", "units": ["web.service", "batch-worker.service"], "maxActive": 2, "maxSeconds": 3600 }
```

| Field | Rule |
|---|---|
| `v` | `1` |
| `broker` | The broker's user, the one user whose requests the executor takes: not root, the executor's own user or the overflow user. |
| `units` | 1 to 256 units it may freeze, each the exact name of a service. The units the broker's `allowedUnits` never takes are refused here too. The polkit rule lists the same units: edit its `units` with the policy. |
| `maxActive` | Units frozen at once, 1 to the number of `units`. |
| `maxSeconds` | The longest freeze, 60 to 86,400. |

| Path | What |
|---|---|
| `/etc/nullrivet-response-executor/policy.json` | The policy: root's, of the executor's group, mode 0640. Read when the executor starts: restart it after a change. |
| `/var/lib/nullrivet-response-executor/record.jsonl` | The record of the freezes it holds, of the executor's user alone, synced to the disk before each freeze and thaw it asks of systemd. |
| `/run/nullrivet-response/executor/executor.sock` | Its socket, in a directory of the executor's user and the broker's group, mode 2750. |

`nullrivet-response executor` takes `--policy`, `--state` and `--socket`, each an absolute path, in
place of the ones above. It exits with 0 once stopped, 1 on a failure, as a record that cannot be
opened, and 2 when it cannot start as configured: a policy it refuses, a run as root, a state
directory written by others, a runtime that cannot read the peer credentials of a connection, or no
`busctl` and `systemctl` of root's. Its unit restarts it after anything but 2, with no limit to its
starts: an executor that does not run thaws nothing. Remove a unit from the policy and the polkit
rule only once it is not frozen, since the executor thaws through polkit too.

The executor's unit file states what it requires of the host: systemd with no
`SYSTEMD_BUS_TIMEOUT` above 25 seconds in its own environment, which bounds how long it waits for
polkit, the cgroup v2 hierarchy, and that no other program freezes or thaws the units it lists. A unit has one freezer state, whoever set it: the executor takes a freeze
or a thaw by an administrator as one of its own.

### What is checked

The broker reads the unit, with `systemctl show`, and the process its evidence names, in `/proc`,
when it takes the request, at `pending`, and again at the approval. A unit or a process that is not
as a freeze needs it, or that cannot be read, refuses the request or the approval as `ineligible`,
with the reasons:

| Reason | Why |
|---|---|
| `the process observed ended`, `left the control group it was observed in` | The process is no longer the one the sensor caught in that unit. |
| `the unit is <load state>`, `the unit's name is an alias of <unit>` | systemd does not know the unit, or would freeze another unit than the one the evidence names. |
| `the unit runs another invocation than the one the sensor observed` | The unit was started again since. |
| `the unit is <state> (<sub-state>)` | The unit is not active. |
| `the unit's freezer state is <state>` | It is frozen already, or being frozen or thawed. |
| `Restart=<setting>` | A frozen unit whose processes die, as another process of the same user may make them, stays frozen until the host reboots. |
| `the unit delegates its control group` | Its processes manage their own control groups, and may undo a freeze. |
| `the process observed runs as root` | A process of root may undo a freeze. |

The executor checks each freeze again, whatever the broker decided: the unit is one its policy
lists, the freeze ends within `maxSeconds` and has not ended, the process ran in this boot, no
freeze of the unit or of the request is held, fewer than `maxActive` units are frozen, and no call
of systemd for the unit may still be carried out. Then it reads the unit and the process, by a
descriptor of the process that a reused pid cannot name: the same reasons refuse it, and so do a
process that runs with the uid of root, or with another effective uid than the one observed, or
outside the unit's control group. It writes the freeze to its record, calls `FreezeUnit`, and reads
the unit and the process again: it answers `frozen` with the unit's task count, or thaws the unit
and answers `failed`. A `FreezeUnit` that got no answer, which systemd may still carry out, is
answered `unknown`: the executor thaws the unit until it reads it back thawed with no call of it
left that systemd may still carry out.

### Ends and thaws

The executor holds each freeze's end, in its record and by a timer of its own, and thaws the unit
then, whether the broker runs or not. The broker gives it the end as the time left from the
system's clock, which may be up to a minute apart from the broker's: see [Clock](#clock). The
executor also thaws a unit at a revert and at the emergency stop. When it starts, it thaws the
freezes of its record whose outcome it did not write, whose thaw was begun, whose unit its policy no
longer lists, that ended while it did not run, that end later than its policy allows from then, as
after a clock set back, or whose unit was started again; a freeze of another boot ended with it. A
record it cannot read is kept aside, and every unit it may have held is thawed. A thaw is done once systemd
shows the unit thawed and no earlier call of the unit may still be carried out.

### Reading back

The broker reads the executor's freezes back at start, every 30 seconds, before each approval of a
freeze, after an outcome not known, at a revert and a stop of a freeze, and at `active` and
`reconcile`, while its policy allows freezes or its journal holds a freeze it approved, in force or
ended. The reading of every 30 seconds is asked apart from the broker's operations, and held in its
turn as of the time the executor answered it. One asked before a call of the executor that another
operation made had ended, or before a revert or a stop, is not held: the next reading tells. An
approval of a freeze reads the executor in its own turn. It holds the freezes against the journal:

| The executor | The broker |
|---|---|
| A response `applied` it no longer holds, holds being thawed, or whose unit systemd shows neither frozen nor being frozen, before its end less 15 seconds | Writes it `lost`. The unit is not frozen again. |
| A response `applied` it no longer holds, holds being thawed, or whose unit systemd shows neither frozen nor being frozen, at its end | Writes it `ended`. |
| A freeze it holds, not being thawed, 15 seconds past its response's end, whatever systemd shows of its unit | Writes the response `ended`, and asks the executor to thaw it. |
| A freeze of a response in force whose unit systemd was not read back frozen: the executor could not read it, or shows it still being frozen | Writes nothing, and approves no freeze until a reading tells: the freeze is neither confirmed nor undone. |
| A response `unknown` it holds with the unit frozen | Writes it `applied`. |
| A response `unknown` it does not hold, or holds being thawed, before its end less 15 seconds, or whose unit systemd shows neither frozen nor being frozen | Writes it `failed`. |
| A response `unknown` it does not hold, or holds being thawed, at its end | Writes it `ended`. |
| A freeze of a response `failed`, `ended`, `reverted`, `cleared` or `lost` | Asks the executor to thaw it. One it cannot thaw keeps the broker from approving a freeze, and `active` lists it, until a later reading finds it thawed. |
| A freeze that names no response of the journal | Asks the executor to thaw it, and approves no freeze until it is read back thawed. |
| A call of systemd the executor made that may still be carried out, or units it says it may hold and cannot name | A freeze it does not hold settles nothing; units it cannot name keep the broker from approving a freeze. |
| An executor that cannot be read, or answers with a line it never writes | Approves no freeze, and writes nothing: its freezes are not known, and not taken as none. |

`status` and `reconcile` say what keeps the broker from approving a freeze; `active` lists the
freezes no response in force accounts for. Under the emergency stop, the broker asks the executor
to thaw every unit, and reads it back holding none, whatever became of the firewall; every freeze
it reads while the stop holds is thawed. Under a broken journal, the executor is read and nothing
is written or thawed on the journal's account.

With the dry run, the broker asks no executor: a freeze approved is written `applied`, and nothing
is frozen. It is written `ended` at its end, with no reading to wait for.

## Administration

```bash
nullrivet-response status
nullrivet-response pending
nullrivet-response active
nullrivet-response approve 0b0e3c1e-8f6a-4c1e-9a43-2a9b1f6f0c11
nullrivet-response deny 0b0e3c1e-8f6a-4c1e-9a43-2a9b1f6f0c11
nullrivet-response revert 0b0e3c1e-8f6a-4c1e-9a43-2a9b1f6f0c11
nullrivet-response reconcile
nullrivet-response stop
nullrivet-response resume
nullrivet-response trip
nullrivet-response rearm
nullrivet-response shadow
```

Each command connects to the administrators' socket, `--socket <path>` in place of the default, and
prints the answer for a person, or as the broker wrote it with `--json`. It exits with 0 when the
broker did it, 1 when the broker refused it or could not be reached, approved a request whose
response it did not carry out, as one the adapter or the executor failed or whose outcome is not
known, could not read back a block it removed or a unit it thawed, or read back a firewall or an
executor it approves nothing on, and 2 on a command that is not one. An approval is answered once
it was carried out and read back: within 155 seconds of its start for a freeze, and 90 for a
block; the command waits 180 seconds.

- **`status`**: whether the broker is stopped, and by the journal alone when its stop file could
  not be written, why its journal takes no entry if it does not, how far the system's clock is from
  the broker's when that keeps it from taking requests, what keeps it from approving a block in
  the firewall, or a freeze in the executor, its adapter and when it last read the firewall and the
  executor back, and the requests pending, in force and of the last hour. With an automatic policy: each action's mode, whether the breaker
  holds and why, the responses the automatic policy approved in the last hour and in force, and the
  failures in a row of each action.
- **`active`**: the host read back, then each response in force, with its address or unit, end,
  administrator, or the issuer and detection of the automatic policy's approval; of a block,
  whether it was there and the packets it dropped; of a freeze, whether the executor held it and
  the unit's freezer state, or that it could not be read; and the blocks and the freezes no
  response in force accounts for, with why.
- **`revert`**: ends a response in force before its end. The journal holds `reverted` before the
  block is removed or the unit thawed, and the broker reads its host back after: the command exits
  with 1 when the block could not be read back gone, in a table as root makes it, or the executor
  read back without the freeze, and the broker undoes it at its next reading. A client that asks
  the request's state is told `removed` once a reading shows it undone. Its target is in cooldown
  from then.
- **`reconcile`**: reads the firewall and the executor back now, and prints what changed and what
  keeps the broker from approving.
- **`pending`**: each request waiting, with its client, rule, session and finding, the evidence's
  issuer, detection, severity and time, until when it may be approved, the model's reason,
  marked as not checked, as the model read material anyone may have written, and why the automatic
  policy declined it, in the automatic mode. Never the shadow's evaluation. Of a freeze, the
  process the evidence names, its pid, uid and executable, written as the log writes what a client
  sent; the unit as systemd shows it now, its tasks, `Restart=`, state and freezer state; whether
  it is eligible, and why not; and that the freeze stops every process of the unit.
- **`stop`**: the emergency stop. No request is taken and none approved until `resume`, every
  block is removed and every unit thawed. It holds from the moment the broker reads the command:
  the operation under way, as an approval whose `nft` runs, ends, and the requests and approvals
  waiting behind it are refused. Then the broker writes the stop to the journal, which ends the
  responses in force as `cleared`, flushes both sets, and reads the firewall back holding none: its
  table as root makes it, with no element in its sets or any other, or no table at all. It asks the
  executor to thaw every unit, and reads it back holding none, whatever became of the firewall,
  and the firewall is cleared whatever became of the executor: the command says which of the two
  could not be read back undone. The stop forbids new responses; that those before it were undone
  is what its answer and `status` tell. A reading that fails, or that
  the broker cannot read, is no reading of a firewall holding none, and neither is a table changed
  since, which may drop by a chain, a rule or a set of its own, nor a reading taken while an `nft`
  not seen to end ran, which may have added a block after it. The command exits with 0 only then: with 1, it says why the blocks could not be read back removed, as an `nft` not seen
  to end that could still add one, whose sets are flushed all the same, and the broker removes any
  block it reads at its next reading while the stop holds. The stop is kept in a file of its own,
  `stopped` in the state directory, and in the journal: a restart keeps it while either holds it,
  and a stop file that cannot be read is taken as a stop. The file is made before anything is
  written in it, so that a full disk still keeps it. A stop the file holds and the journal does
  not, as after a crash before its entry was written, is written to the journal once the broker
  reads the firewall: its responses in force end as `cleared`, never `lost`. A stop that neither
  the file nor the journal can hold ends the broker with exit 3, which the unit does not restart,
  as a restart would end it, once the blocks were read back removed and the units thawed: until
  then the broker undoes them at each reading, every 30 seconds. Stops asked
  while the entry waits share it, and its answer. A denial, the status and the lists still answer
  while it holds.
- **`resume`** ends the stop after the operations already waiting, which stay refused. A stop asked
  while the resume waits is the later decision: the resume is refused, and exits with 1. The blocks
  the stop removed are not added again, the units it thawed not frozen again, and the breaker the
  stop tripped holds until `rearm`.
- **`trip`** suspends the automatic approvals at once: see [Breaker](#breaker).
- **`rearm`** lets the automatic policy approve again, and clears every shadow's breaker; refused
  while the broker is stopped, and when a `trip` was asked after it.
- **`shadow`**: the shadow's evaluations beside the decisions of the administrators, by action and
  version of the policy: see [Shadow](#shadow).

## Journal

`journal.jsonl` holds one JSON line an entry, each written and synced to the disk before the
broker acts on it or answers: `opened`, the first, with the adapter the journal is of; `requested`
with the request and its evidence as signed, `approved` with its administrator, or its
`authorization` by the automatic policy, and its end, `applied`, `failed`, `denied`, `expired`,
`reverted` with its administrator, `ended`, `lost`, `undone`, once a reading first showed undone a
response ended that its action may leave on the host, a block reverted or cleared or a freeze
whatever ended it, `stopped` with its administrator and when it was asked, `askedAt`, and
`resumed`. The automatic mode adds `automatic-declined`, with why the policy
did not approve a request, `shadow-evaluated`, with what the shadow held of one, `tripped`, with
why and the administrator who tripped it, if one did, and `rearmed` with its administrator; each
decision of the automatic policy names the SHA-256 of the policy's text. A `stopped` the broker wrote on
the account of its stop file names the administrator the file names, and none when the file names
no one, as one a full disk left empty. Each line has `seq`, from 1,
`at`, when it was written, which no line before it passes, and `prev`, the SHA-256 of the line
before it, 64 zeros for the first.

- **One adapter a journal.** A broker refuses a journal of another adapter, as it refuses a broken
  one: what the dry run wrote as carried out never was, and the dry run cannot read back the blocks
  the nftables adapter may have left. Move the journal aside before the policy names another
  adapter, as for [a new journal](#journal).
- **An earlier broker's journal.** A broker takes over the journal of an earlier version, and its
  first reading writes `undone` for each block that journal holds reverted or cleared. An earlier
  broker does not take a journal with an entry it does not write, as `undone`, or a reason it does
  not know, as the `executor` or `target` of a freeze's `shadow-evaluated`: it stops on that line,
  as on [any other break](#journal). To go back to an earlier version, start it on a new journal.

When the broker starts, it reads the journal whole and rebuilds what it needs: the requests and
their ids, the observations they consumed, and the responses that count against the limits, those
of the last day, the longest cooldown and a minute. Whatever their age, it keeps too the responses
that may still stand on the host: one the journal holds in force, until a reading taken since it
was carried out shows it undone, and a block a revert or the stop ended, or a freeze whatever ended
it, until the journal holds `undone`, and for as long again past that entry. A client that follows
one is never answered `not-known` while its block may still drop or its unit stay frozen, and is
told it undone, across restarts, as long as it asks within that time.

- **A crash during a write** leaves a last line without its line break, which the broker never
  acted on: it is removed, and the broker says so in its log.
- **A write that fails**, as on a full or failing disk, stops the journal, and is recorded in
  `journal.jsonl.failed`, with the entry's `seq`, its time and the error: what reached the disk is
  not known, and a restart does not take the journal as it finds it. While the file is there the
  broker takes no request and approves nothing, and `status` names the entry; a last line without
  its line break is kept for the person to read. The entry that failed was answered as refused, or
  for an outcome counts as not known: once the cause is fixed, remove its line if it is the
  journal's last, with the `seq` the file names, remove the file, and restart the broker. On a disk
  too full for what failed, the file is left empty and still holds the broker, and `status` says
  only that a write failed: the log names the entry. When the file cannot be made at all, the log
  says so, and a restart may not know of the failure.
- **Any other break** of the chain, a line that is not an entry, or an entry out of its place in a
  request's story, stops the journal: the broker takes no request and approves nothing, and
  `status` names the line. The entries before the break are taken, a stop among them, and the
  counts are theirs. The stop, `status`, `pending` and `active` still answer; a denial or a
  revert, which would be written, does not. The firewall is read and its blocks left in place,
  which the journal no longer accounts for; the stop still removes them. A person reads the journal
  and moves it aside before the broker starts on a new one.
- **A crash between the approval and its outcome** leaves a response of an outcome not known: the
  broker reads the firewall back when it starts, and writes it `applied` or `failed` by whether its
  block is there. The unit's control group ends any `nft` the crash left before the restart. A
  freeze is read back from the executor the same way: `applied` when it holds the unit frozen,
  `failed` when it does not hold it. The broker never asks for it again.
- **A new journal** forgets what the old one held: the observations consumed, the ids taken, the
  cooldowns, the day's seconds of each address and the responses in force or of an outcome not
  known. Keep the broker stopped, and start it on a new journal once the window it counts has
  passed since the old one's last entry: a day, plus the longest `cooldownSeconds`, plus a minute.
  A response approved ends within a day, and no observation is taken past a day, so nothing the old
  journal held still counts then. Starting earlier lets the old journal's addresses be blocked
  again before their cooldown ends, and beyond their day's seconds.
- **What the chain catches.** A line changed, removed or put between two others. Not the last lines
  removed together: nothing after them names them. Not a copy of an older journal put in place of
  the file, which would let an observation be used again within its age and undercount the day's
  limits: the file is the broker's alone, and a journal is never restored from a copy.

## Clock

The broker keeps a time of its own. It starts at the system's clock, or at the latest time its
journal holds when that is later, and runs by the monotonic clock, which no change of the
system's clock moves. A clock set back cannot make a lapsed request pending again, or count a
window twice; a clock set forward cannot end a cooldown, a day's count or a response in force
early.

The blocks end by the kernel's timers, which no change of the system's clock moves either: a
block runs its seconds whatever the clock is set to while it holds. A freeze ends by the executor's
timer, which no change of the system's clock moves while the executor runs: the broker gives the
executor the time left from the system's clock at the approval, so that the freeze ends when the
broker's clock reaches its end. An executor that starts again reads the ends of its record by the
system's clock.

The evidence is dated by the system's clock. When it moves more than a minute from the broker's,
as after a step or a suspension of the host, one of the two is wrong: the broker takes no request
and approves none, refusing them `clock`, says so in its log and in `status`, and takes them again
once the two agree. A restart takes the system's clock as it is then: restart the broker once the
clock is right. A journal whose latest time is more than a minute past the system's clock holds the
broker as well: once the clock is right, restart the broker after the clock passes that time.

The unit starts after `time-sync.target`, which waits for the clock to be synchronized when
`systemd-time-wait-sync.service`, or `chrony-wait.service` with chrony, is enabled.

## Limitations

- **Two actions, on this host.** `firewall.block_ip`, of one address at a time, in the host's own
  nftables: no other host, cloud firewall or container network. `systemd.freeze_unit`, of one
  service the policies list, approved by an administrator alone: no automatic freeze, its automatic
  policy evaluated in the shadow alone, which freezes nothing; no scope, no process apart from its
  unit, and no renewal.
- **One operation at a time, of every action.** The broker carries out its operations one after the
  other, so that the journal and the limits every action shares stay in one order: a request, an
  approval, a revert or a reading of a block waits for each operation of a freeze queued before it,
  up to 155 seconds for an approval, and up to 120 seconds for a revert or for a reading of the
  executor that thaws a freeze. In a freeze's [shadow](#shadow), the request of a freeze reads the
  executor between two turns of the queue, apart from it: the request is answered once that reading
  is, up to 30 seconds while the executor does not answer, and its second turn reads the executor
  again within the queue only when the broker changed or read it since; the operations behind it
  then wait for that reading, up to 30 seconds while the executor does not answer. The reading of
  every 30 seconds waits for no executor in the queue: the broker asks the executor apart from its
  operations, and holds the answer against the journal in its turn, which waits only for a thaw that
  answer calls for. Each host has one such reading at a time, so that none piles up behind an
  operation that waits. While polkit or the executor holds a freeze's approval, a request of a block
  may still wait past the 10 seconds the daemon waits for its answer: it sends the request once
  more, and records it `failed` if neither is answered in time, until it reads it pending. The
  emergency stop holds at once, and refuses what waits behind the operation under way, but removes
  the blocks once that operation ended. It removes them before it thaws the units: an `nft` that
  does not answer delays the thaws by its 10 seconds, and an executor that does not answer delays no
  removal. An approval waiting behind another may be answered past the 180 seconds the command
  waits: the command then exits with 1, the broker goes on, and `pending` or `active` tells what
  became of the request.
- **One freezer state a unit.** systemd keeps no owner of a freeze: a thaw by anyone undoes the
  executor's freeze, which the broker then writes `lost`, and a thaw of the executor undoes a
  freeze an administrator made of a unit it lists.
- **At most 4,096 blocks** a family, the size of each set; `maxActive` bounds them first.
- **The automatic mode rests on one observation.** A request carries one attestation, and the
  automatic policy decides on it: a detection specific enough, a severity high enough and a
  breaker are what stand between a misleading alert and a block. Several observations of one
  address, which would make a misleading one harder, are not taken together.
- **The shadow does not tell the failures** the automatic mode would have met: its breaker trips on
  volume alone.
- **The daemon records the last state of a request across its restarts, not every one.** With its
  follow file, a daemon restarted asks the broker about the requests it followed, and records the
  state each reached meanwhile: a request approved, carried out and ended while it was down is
  recorded `ended`. Without the file, it stops following them; the broker's `active` and its
  journal still hold them.
- **The journal grows** without rotation: one line a request and one an outcome, bounded by
  `perHour`. The broker reads it whole when it starts.
- **The policy is read once**, when the broker starts.
- **The clock is trusted when the broker starts.** A clock set wrong while it is stopped moves the
  windows it counts.
- **Root** may do anything the broker does, and is outside its model.
