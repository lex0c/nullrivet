# Response broker

`nullrivet-response` decides whether a response the daemon asks for may be carried out, and carries
it out. The daemon's rules of the `approval` mode send it the proposals they accept, each with the
attestation it rests on as its producer signed it; the broker checks the request against a policy
of its own, writes it to a journal, and waits for an administrator to approve or deny it. An
approval is checked again, written, and only then carried out: a block of the address in the host's
nftables, which the kernel removes at the response's end. An action of the `automatic` mode lets the
broker approve on its own, for the rules of the daemon's `automatic` mode, the requests a narrower
policy of its own allows: see [Automatic mode](#automatic-mode).

The broker is a separate executable, run as a user of its own. It holds none of the agent's code,
reads no model's output but the one line of rationale it shows the administrator, and trusts the
daemon for nothing: a client that forged or changed the evidence holds no producer's key, and its
request is refused. Its policy names its adapter: `nftables`, which blocks, with `CAP_NET_ADMIN`
alone, or `dry-run`, which writes what it would do and changes nothing on the host.

- [Install](#install)
- [Policy](#policy)
- [Requests](#requests)
- [Approval](#approval)
- [Automatic mode](#automatic-mode)
- [Firewall](#firewall)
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
install -d -m 0750 -o root -g nullrivet-response /etc/nullrivet-response
install -m 0640 -o root -g nullrivet-response policy.json /etc/nullrivet-response/
install -m 0644 docs/systemd/nullrivet-response.service /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now nullrivet-response
```

| Path | What |
|---|---|
| `/etc/nullrivet-response/policy.json` | The policy: root's, of the broker's group, mode 0640. Read when the broker starts. |
| `/var/lib/nullrivet-response/` | The journal, `journal.jsonl`, the emergency stop, `stopped`, and the record of a write that failed, `journal.jsonl.failed`: the broker's, mode 0700. |
| `/run/nullrivet-response/client/broker.sock` | The clients' socket, in a directory of the broker's user and the clients' group, mode 2750. |
| `/run/nullrivet-response/admin/admin.sock` | The administrators' socket, in a directory of the broker's user and the administrators' group, mode 2750. |

`nullrivet-response serve` takes `--policy`, `--state`, `--client-socket` and `--admin-socket`, each
an absolute path, in place of the ones above. It reads the firewall back before it serves. On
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
  other, which `nft`, the one program it runs, inherits. The capability allows more than the
  broker does: it runs `nft` alone, by the path it found, with the commands of its adapter, which
  name its own table and no other. With the dry run, remove the unit's `ExecStartPre` line and
  leave `CapabilityBoundingSet=` and `AmbientCapabilities=` empty: it needs neither.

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
| `issuers.*.detections` | 1 to 1,024 of the sensor's rules, as the claims' `rule` names them, that a response may rest on: those the operator reviewed as evidence enough. |
| `actions` | By action, `firewall.block_ip`: its limits. A policy that names `systemd.freeze_unit` is refused: the broker does not carry out a freeze, which the daemon recommends to a person alone. |
| `mode` | `approval`: each response waits for an administrator. `automatic`: the broker approves on its own the responses its `automatic` policy allows, of a client that asks it to: see [Automatic mode](#automatic-mode). |
| `automatic` | The automatic policy: required in the `automatic` mode, and taken in the `approval` mode only with `"shadow": true`. |
| `scope` | `host`: the firewall of the host the broker runs on. |
| `maxSeconds` | The longest response, 60 to 86,400, and no more than `maxBlockedSecondsPerAddressPerDay`. |
| `minSeverity` | The least severity of the attesting event, as its producer signed it. |
| `maxEventAgeSeconds` | The oldest observation a response rests on, 60 to 86,400, when it is asked and when it is approved. |
| `perHour` | Requests taken in the last hour, all addresses together, 1 to 1,000. |
| `maxActive` | Responses in force at once, 1 to 4,096. |
| `allowRenewal` | `false`, or left out: a response in force is never extended. |
| `cooldownSeconds` | How long after a response of an address ends, or its request is denied or lapses, the address may not be asked for again, 0 to 604,800. |
| `maxBlockedSecondsPerAddressPerDay` | The seconds of responses one address may hold in 24 hours, the new one with them, 60 to 86,400. |
| `protected` | Up to 256 addresses, or ranges as `address/prefix` whose address is the range's first, no response may fall on. |
| `allowedPrivate` | Up to 256 ranges of private addresses a response may fall on, each within 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 100.64.0.0/10 or fc00::/7. Left out, no private address is blocked: a host's neighbours, its clients behind a NAT and its own services are found there. List a range only to contain a threat inside it. |

A user is resolved to its uid when the broker starts. No list may name the broker's own user or the
overflow user, which the kernel gives the processes of other user namespaces, and no user may be
both a client and an administrator: a client may not approve its own requests. A key repeated in
one object of the file is refused, as is any field the table does not name.

The broker always protects, whatever the policy says, the host's own addresses, the gateways of its
routes, and the link-local ranges, where a cloud's metadata service and the neighbours of the host's
links are. It reads them again at each request and each approval; one it cannot read is taken as
protecting every address.

The effective limits of a rule of the daemon are the stricter of the rule's and the policy's: the
daemon refuses what its rule does not allow before it asks, and the broker refuses what its policy
does not allow whatever the daemon decided.

## Requests

A connection writes one JSON line and reads the one line of its answer. The clients' socket takes
requests:

```json
{"v":1,"type":"request","id":"0b0e3c1e-8f6a-4c1e-9a43-2a9b1f6f0c11","action":"firewall.block_ip","address":"203.0.113.77","seconds":900,"rule":"inbound","session":"1a2b3c4d5e6f","finding":1,"rationale":"Path traversal from this address.","evidence":{"v":1,"payload":"eyJpc3N1ZXIiOi...","keyId":"suricata-vm01-1","signature":"4Jq..."}}
```

| Field | Rule |
|---|---|
| `id` | A random UUID, the daemon's record's. |
| `action`, `address`, `seconds` | As proposed: `firewall.block_ip`, the one action the broker carries out, any other refused as `malformed`; the address as [`propose_response`](TOOLS.md#propose_response) takes one; `seconds` 60 to 86,400. |
| `rule`, `session`, `finding` | Where the proposal comes from, for the administrator to find it in the daemon's records. |
| `rationale` | The model's reason: one line of at most 200 characters, shown to the administrator as the model's. |
| `evidence` | The attestation, as the producer wrote it: see [Attestations](DAEMON.md#attestations). |
| `mode` | `automatic` when the daemon's rule lets the broker approve on its own; `approval`, or left out, when every response waits for an administrator. It never widens what the policy allows. |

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
   about this `asset`, giving the address the role the action needs, `inbound-source` for
   `firewall.block_ip`, the very address requested, of a severity no lower than `minSeverity`, no
   more than a minute ahead of the broker's clock, no older than `maxEventAgeSeconds`, and of an
   observation no request rested on before.
6. That the address is not protected, and not private unless `allowedPrivate` holds it.
7. That no request of the address waits or is in force, that it is past its cooldown, and that the
   day's seconds of the address leave room for this one.
8. The requests of the last hour.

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
| `busy` | 64 operations of clients wait already, or 16 of administrators, or the broker is stopping. |
| `id-reused` | The id names a request with other fields, or of another client, or one taken before. |
| `stopped` | The emergency stop holds. |
| `journal` | The journal is broken, or a write to it failed. |
| `clock` | The system's clock is more than a minute from the broker's. |
| `action`, `seconds` | The policy does not allow the action, or so long a response. |
| `unsigned`, `key`, `signature` | The evidence has no signature, names a key the policy does not, or its signature does not verify. |
| `evidence` | The signed payload holds no claims the broker can read. |
| `issuer`, `source`, `detection` | The claims' issuer is not the key's or the policy's, or their source or detection is not allowed. |
| `asset`, `role`, `address` | The claims are about another host, give the address another role, or name another address. |
| `severity`, `stale`, `ahead` | The attesting event is below `minSeverity`, too old, or dated ahead. |
| `consumed` | The observation supported another request. |
| `protected` | The address is the host's, a gateway, link-local, in `protected`, or the host's addresses could not be read. |
| `private` | The address is private, in no range of `allowedPrivate`. |
| `active`, `cooldown`, `daily`, `hourly` | A request of the address waits or is in force, its cooldown runs, its day is full, or the hour's requests are. |
| `max-active`, `client`, `not-pending` | At an approval: too many responses in force, the client that asked is no longer one the policy names, or the request no longer waits. |
| `firewall` | At an approval: the firewall is not as the journal holds it: see [Firewall](#firewall). |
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
| `approved` | An administrator, or the automatic policy, approved it, and the adapter runs. |
| `applied` | Carried out, and read back in the firewall, until `endsAt`. |
| `failed` | The adapter failed to carry it out, or the firewall was read back without it. |
| `unknown` | Whether it was carried out is not known yet: see [Approval](#approval). |
| `ended` | It reached its end, `endsAt`. |
| `reverted` | An administrator ended it before its end, with `removed`. |
| `cleared` | The emergency stop ended it, with `removed`. |
| `lost` | Its block left the firewall before its end, as by a reload of the firewall, without a decision of the broker. It is not carried out again. |

`reverted` and `cleared` are decisions, which the journal holds before the block is removed:
`removed` is `true` once a reading of the firewall taken since shows none of the block, in a table
as root makes it with no element the broker cannot read, or no table at all, while no `nft` the
broker gave up on still runs, before that reading or since, which could add the block back;
`false` until then, as while a block could not be removed. The dry run, which has no firewall,
answers `true`.

## Approval

An administrator approves a pending request by its id. The broker checks it again as it stands
then: the stop, the journal, the clock, that its client is still one the policy names, by uid and
name, and the firewall, which it reads back first. Then the evidence under the policy it runs with
now, its age, the protected and private addresses, the day's seconds of the address and
`maxActive`. A policy changed since the request was taken, a client or a key withdrawn, an address
the host took since, or a firewall not as the journal holds it refuse it. Then it writes the
approval to the journal, with when the response ends, and only then calls the adapter, then writes
`applied` once the firewall was read back holding the block, or `failed`.

- **An outcome not known.** An `nft` that does not end in 10 seconds is killed; whether the firewall
  changed is then not known, and the response is `unknown`, as is an approval the journal holds
  without its outcome after a crash. The broker reads the firewall back once no `nft` it started
  may still change it: a response whose block is there is `applied`, one whose block is not is
  `failed`, and one past its end is `ended`. An `nft` not seen to end once killed keeps the broker
  from approving, and from reading the firewall as settled, until it ends; a restart ends it with
  the unit's control group. A reading begun while such an `nft` ran settles nothing, even when the
  `nft` ended during it, as it may have changed the firewall after the reading: the next reading
  does. A response of an outcome not known counts as in force until it would
  have ended. Nothing is ever carried out again: the broker never adds a block it did not add at
  its approval.
- **One at a time.** Requests, approvals, denials, and the stop's entry in the journal run one
  after the other, so that no two decisions count the same limit at once. At most 64 operations of
  clients and 16 of administrators wait; one more is refused `busy` at once, so that a client that
  closes its connections and asks again cannot hold the administrators back.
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
| `protected` | Up to 256 addresses or ranges only an administrator may block: the proxies, balancers, resolvers, gateways and partners a block of which would cut the host off. |
| `fallback` | What becomes of a request the policy declines: `approval`, the default, waits for an administrator; `refuse` refuses it `automatic`. |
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

**Evaluation.** The broker checks the request as any other, then reads the firewall back, as for an
approval, and checks the request again at that moment, then evaluates it against the automatic
policy, and approves it only when every check holds. A request it refuses has no reading made on
its account. The first that does not is written with the request, and shown to
the administrators in `pending`:

| Reason | Why the automatic policy does not approve it |
|---|---|
| `client` | Its client asks for an administrator. |
| `firewall` | The firewall is not as the journal holds it, or an `nft` the broker gave up on may still change it. |
| `breaker` | The breaker holds. |
| `volume` | More requests than the breaker takes in its window: the breaker trips. |
| `detection`, `severity`, `stale`, `seconds`, `protected` | Out of the automatic policy's detections, severity, age, length or protected ranges. |
| `renewal` | The address had a response in force at any time in the last day, whoever approved it: the automatic policy never renews a block. |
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
the automatic mode wait for an administrator, or are refused, as `fallback` says.

### Shadow

An action of the `approval` mode whose `automatic` policy has `"shadow": true` evaluates each
request as the automatic mode would, by the same evaluation, and approves nothing. The result is
written to the journal, `shadow-evaluated`, before the request is shown to any administrator, and
the request then waits as any other. The evaluation counts apart: the hour, the responses in force
and the renewals of the automatic policy are counted over the requests it held eligible, as though
they had been carried out when evaluated, and its breaker over its own evaluations, so that no
evaluation spends the capacity of the approvals. The shadow's own breaker trips on volume alone, as
a response it never carried out cannot fail; the breaker's trips, by the stop or an
administrator's `trip`, hold its evaluations as they would hold the automatic mode, until `rearm`.
`status` and `shadow` tell when one holds.

The client is answered as with no shadow, and the model is never told the evaluation. `pending`
does not show it either, so that it does not lead an administrator's decision. `shadow` prints, by
version of the policy, the SHA-256 of its text, the one in force first: when it evaluated its first
and last request, how often the evaluation agreed with the administrators, the requests it held
eligible that were denied, those it declined that were approved, those that lapsed, the count of
those still pending, and each request where the two differ. A policy changed is measured apart
from the one before, of the requests the broker still keeps: those that ended within a day and the
longest cooldown. The requests are the model's proposals, and `shadow` does not tell one model's
from another's: a change of the daemon's model, its version or its reasoning effort, with the
policy unchanged, is counted with the requests before it. An administrator's decision is
no ground truth either: a divergence is a request to read again, and the measure is how the policy
is refined before it approves anything.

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
response it did not carry out, as one the adapter failed or whose outcome is not known, could not
read back a block it removed, or read back a firewall it approves nothing on, and 2 on a command
that is not one.

- **`status`**: whether the broker is stopped, and by the journal alone when its stop file could
  not be written, why its journal takes no entry if it does not, how far the system's clock is from
  the broker's when that keeps it from taking requests, what keeps it from approving in the
  firewall, its adapter and when it last read the firewall back, and the requests pending, in
  force and of the last hour. With an automatic policy: each action's mode, whether the breaker
  holds and why, the responses the automatic policy approved in the last hour and in force, and the
  failures in a row of each action.
- **`active`**: the firewall read back, then each response in force, with its address, end,
  administrator, or the issuer and detection of the automatic policy's approval, whether its block
  was there, and the packets it dropped; and the blocks no response in force accounts for, with
  why.
- **`revert`**: ends a response in force before its end. The journal holds `reverted` before the
  block is removed, and the broker reads its table back after: the command exits with 1 when the
  block could not be read back gone, in a table as root makes it, and the broker removes it at
  its next reading. A client that asks the request's state is told `removed` once a reading shows
  it gone. Its address is in cooldown from then.
- **`reconcile`**: reads the firewall back now, and prints what changed and what keeps the broker
  from approving.
- **`pending`**: each request waiting, with its client, rule, session and finding, the evidence's
  issuer, detection, severity and time, until when it may be approved, the model's reason,
  marked as not checked, as the model read material anyone may have written, and why the automatic
  policy declined it, in the automatic mode. Never the shadow's evaluation.
- **`stop`**: the emergency stop. No request is taken and none approved until `resume`, and every
  block is removed. It holds from the moment the broker reads the command: the operation under
  way, as an approval whose `nft` runs, ends, and the requests and approvals waiting behind it are
  refused. Then the broker writes the stop to the journal, which ends the responses in force as
  `cleared`, flushes both sets, and reads the firewall back holding none: its table as root makes
  it, with no element in its sets or any other, or no table at all. A reading that fails, or that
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
  as a restart would end it, once the blocks were read back removed: until then the broker removes
  them at each reading, every 30 seconds. Stops asked
  while the entry waits share it, and its answer. A denial, the status and the lists still answer
  while it holds.
- **`resume`** ends the stop after the operations already waiting, which stay refused. A stop asked
  while the resume waits is the later decision: the resume is refused, and exits with 1. The blocks
  the stop removed are not added again, and the breaker the stop tripped holds until `rearm`.
- **`trip`** suspends the automatic approvals at once: see [Breaker](#breaker).
- **`rearm`** lets the automatic policy approve again, and clears the shadow's breaker; refused
  while the broker is stopped, and when a `trip` was asked after it.
- **`shadow`**: the shadow's evaluations beside the decisions of the administrators, by version of
  the policy: see [Shadow](#shadow).

## Journal

`journal.jsonl` holds one JSON line an entry, each written and synced to the disk before the
broker acts on it or answers: `opened`, the first, with the adapter the journal is of; `requested`
with the request and its evidence as signed, `approved` with its administrator, or its
`authorization` by the automatic policy, and its end, `applied`, `failed`, `denied`, `expired`,
`reverted` with its administrator, `ended`, `lost`, `stopped` with its administrator and when it was
asked, `askedAt`, and `resumed`. The automatic mode adds `automatic-declined`, with why the policy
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

When the broker starts, it reads the journal whole and rebuilds what it needs: the requests and
their ids, the observations they consumed, and the responses that count against the limits, those
of the last day, the longest cooldown and a minute.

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
  block is there. The unit's control group ends any `nft` the crash left before the restart.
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
block runs its seconds whatever the clock is set to while it holds.

The evidence is dated by the system's clock. When it moves more than a minute from the broker's,
as after a step or a suspension of the host, one of the two is wrong: the broker takes no request
and approves none, refusing them `clock`, says so in its log and in `status`, and takes them again
once the two agree. A restart takes the system's clock as it is then: restart the broker once the
clock is right. A journal whose latest time is more than a minute past the system's clock holds the
broker as well: once the clock is right, restart the broker after the clock passes that time.

The unit starts after `time-sync.target`, which waits for the clock to be synchronized when
`systemd-time-wait-sync.service`, or `chrony-wait.service` with chrony, is enabled.

## Limitations

- **One action, on this host.** `firewall.block_ip` alone, of one address at a time, in the host's
  own nftables: no other host, cloud firewall or container network. A freeze of a unit, which the
  daemon recommends, is never carried out by the broker.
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
