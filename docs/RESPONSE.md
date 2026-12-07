# Response broker

`nullrivet-response` decides whether a response the daemon asks for may be carried out. The daemon's
rules of the `approval` mode send it the proposals they accept, each with the attestation it rests
on as its producer signed it; the broker checks the request against a policy of its own, writes it
to a journal, and waits for an administrator to approve or deny it. An approval is checked again,
written, and only then carried out.

The broker is a separate executable, run as a user of its own. It holds none of the agent's code,
reads no model's output but the one line of rationale it shows the administrator, and trusts the
daemon for nothing: a client that forged or changed the evidence holds no producer's key, and its
request is refused. In this version its adapter is the dry run: an approved response is written as
carried out, and nothing on the host changes. The broker needs no capability.

- [Install](#install)
- [Policy](#policy)
- [Requests](#requests)
- [Approval](#approval)
- [Administration](#administration)
- [Journal](#journal)
- [Limitations](#limitations)

## Install

The broker runs on Linux only: it names the processes that connect by the credentials the kernel
gives for a connection, and reads the host's routes in `/proc`. [`docs/systemd/`](systemd/) holds
the unit, `nullrivet-response.service`, and the files that make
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
an absolute path, in place of the ones above. It exits with 0 once stopped by SIGTERM or SIGINT, 1
on a failure, as a journal another broker holds, and 2 on a policy it refuses or a runtime that
cannot read the peer credentials of a connection, which the unit does not restart.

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
| `asset` | The host, as the attestations name it: 1 to 128 lower-case letters, digits, dots, underscores or hyphens. |
| `clients` | 1 to 16 users that may ask for responses: the daemon's user. Not root, which a client never is, since it reads what an attacker may have written. |
| `admins` | 1 to 16 users that may approve, deny, stop and resume. Root may be one. |
| `issuers` | 1 to 16 producers, by the `issuer` their claims name. |
| `issuers.*.sources` | 1 to 64 sources its attestations may be of. |
| `issuers.*.keys` | 1 to 16 Ed25519 public keys, by key id, each the base64 of its DER SubjectPublicKeyInfo, as `openssl pkey -pubout -outform DER \| base64 -w0` writes it. A key id names one key of one issuer. |
| `issuers.*.detections` | 1 to 1,024 of the sensor's rules, as the claims' `rule` names them, that a response may rest on: those the operator reviewed as evidence enough. |
| `actions` | By action, `firewall.block_ip`: its limits. |
| `mode` | `approval`: each response waits for an administrator. |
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
| `action`, `address`, `seconds` | As proposed: the address as [`propose_response`](TOOLS.md#propose_response) takes one, `seconds` 60 to 86,400. |
| `rule`, `session`, `finding` | Where the proposal comes from, for the administrator to find it in the daemon's records. |
| `rationale` | The model's reason: one line of at most 200 characters, shown to the administrator as the model's. |
| `evidence` | The attestation, as the producer wrote it: see [Attestations](DAEMON.md#attestations). |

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
its evidence grows older than `maxEventAgeSeconds`, past which it can no longer be approved. A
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
| `busy` | 64 operations of clients wait already, or 16 of administrators. |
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

## Approval

An administrator approves a pending request by its id. The broker checks it again as it stands
then: the stop, the journal, the clock, that its client is still one the policy names, by uid and
name, the evidence under the policy it runs with now, its age, the protected and private
addresses, the day's seconds of the address and `maxActive`. A policy changed since the request was
taken, a client or a key withdrawn, or an address the host took since refuse it. Then it writes the
approval to the journal, with when the response ends, and only then calls the adapter, then writes
`applied` or `failed`.

- **An outcome not known.** An adapter that does not answer in 10 seconds leaves the response
  `unknown`, as does an approval the journal holds without its outcome after a crash. A response of
  an outcome not known counts as in force until it would have ended.
- **One at a time.** Requests, approvals, denials, and the stop's entry in the journal run one
  after the other, so that no two decisions count the same limit at once. At most 64 operations of
  clients and 16 of administrators wait; one more is refused `busy` at once, so that a client that
  closes its connections and asks again cannot hold the administrators back.
- **A denial** ends a pending request; its address is in cooldown from then.
- **A request not decided** lapses at its `expiresAt`, and its address is in cooldown from then.
  The broker writes `expired` to the journal once it sees the lapse, at its next operation or
  within 30 seconds.

## Administration

```bash
nullrivet-response status
nullrivet-response pending
nullrivet-response approve 0b0e3c1e-8f6a-4c1e-9a43-2a9b1f6f0c11
nullrivet-response deny 0b0e3c1e-8f6a-4c1e-9a43-2a9b1f6f0c11
nullrivet-response stop
nullrivet-response resume
```

Each command connects to the administrators' socket, `--socket <path>` in place of the default, and
prints the answer for a person, or as the broker wrote it with `--json`. It exits with 0 when the
broker did it, 1 when the broker refused it or could not be reached, or approved a request whose
response it did not carry out, as one the adapter failed or whose outcome is not known, and 2 on a
command that is not one.

- **`status`**: whether the broker is stopped, and in this run only when its stop file could not
  be written, why its journal takes no entry if it does not, how far the system's clock is from
  the broker's when that keeps it from taking requests, its adapter, and the requests pending, in
  force and of the last hour.
- **`pending`**: each request waiting, with its client, rule, session and finding, the evidence's
  issuer, detection, severity and time, until when it may be approved, and the model's reason,
  marked as not checked: the model read material anyone may have written.
- **`stop`**: the emergency stop. No request is taken and none approved until `resume`. It holds
  from the moment the broker reads the command: the operation under way, as an approval whose
  adapter runs, ends, and the requests and approvals waiting behind it are refused. It is kept in a
  file of its own, `stopped` in the state directory, which a restart keeps and which holds when the
  journal is broken; a stop file that cannot be read is taken as a stop. The file is made before
  anything is written in it, so that a full disk still keeps it. A stop whose file cannot be made
  holds until the broker stops, and the command exits with 1 and says so: a restart would end it.
  Its entry in the journal is written once the operation under way ends; stops asked while it
  waits share it, and its answer. A denial, the status and the list still answer while it holds.
- **`resume`** ends the stop after the operations already waiting, which stay refused. A stop asked
  while the resume waits is the later decision: the resume is refused, and exits with 1.

## Journal

`journal.jsonl` holds one JSON line an entry, each written and synced to the disk before the
broker acts on it or answers: `requested` with the request and its evidence as signed, `approved`
with its administrator and end, `applied`, `failed`, `denied`, `expired`, `stopped` with its
administrator and when it was asked, `askedAt`, and `resumed`. Each line has `seq`, from 1, `at`,
when it was written, which no line before it passes, and `prev`, the SHA-256 of the line before it,
64 zeros for the first.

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
  `status` names the line. The stop, `status` and `pending` still answer; a denial, which would be
  written, does not. A person reads the journal and moves it aside before the broker starts on a
  new one.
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

The evidence is dated by the system's clock. When it moves more than a minute from the broker's,
as after a step or a suspension of the host, one of the two is wrong: the broker takes no request
and approves none, refusing them `clock`, says so in its log and in `status`, and takes them again
once the two agree. A restart takes the system's clock as it is then: restart the broker once the
clock is right. A journal whose latest time is more than a minute past the system's clock holds the
broker as well: once the clock is right, restart the broker after the clock passes that time.

The unit starts after `time-sync.target`, which waits for the clock to be synchronized when
`systemd-time-wait-sync.service`, or `chrony-wait.service` with chrony, is enabled.

## Limitations

- **Nothing is carried out.** The dry-run adapter writes what a real one would do; the nftables
  adapter, which needs `CAP_NET_ADMIN`, comes in a later version.
- **No automatic mode.** Every response waits for an administrator.
- **The journal grows** without rotation: one line a request and one an outcome, bounded by
  `perHour`. The broker reads it whole when it starts.
- **The policy is read once**, when the broker starts.
- **The clock is trusted when the broker starts.** A clock set wrong while it is stopped moves the
  windows it counts.
- **Root** may do anything the broker does, and is outside its model.
