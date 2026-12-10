# Validation of process response

The freeze of a systemd unit, tested end to end on a virtual machine: a real Falco alert, attested
by the shim, read by the daemon's model, sent to the response broker, approved by an
administrator, carried out by the executor through systemd and polkit, thawed at its end, and told
through real notifications. The tests also cover the security boundaries, crashes, calls that
polkit holds, expiry under load, the emergency stop over both actions, the waits of one action on
the other, before and after the broker read the executor apart from its operations, the shadow of
an automatic policy of freezes, its target read again for the evaluation, and the network response
it must leave as it was.

Each test is recorded with what was expected, what was observed, its measures, its result and its
evidence. A result is `pass`, `fail`, `limitation` (the behaviour is as designed and documented, and
has a cost the operator must know), or `not-run`, with the reason. The evidence quotes the journal
of the broker, the records of the daemon and the logs of the units; the raw files were kept outside
the repository.

- [Environment](#environment)
- [Configuration](#configuration)
- [Summary](#summary)
- [Findings](#findings)
- [A. Nominal flow](#a-nominal-flow)
- [B. Security boundaries](#b-security-boundaries)
- [C. Crash recovery](#c-crash-recovery)
- [D. Calls held by polkit](#d-calls-held-by-polkit)
- [E. Expiry under load](#e-expiry-under-load)
- [F. Emergency stop over both actions](#f-emergency-stop-over-both-actions)
- [G. Notifications](#g-notifications)
- [H. Network response](#h-network-response)
- [I. Suite, typecheck and builds](#i-suite-typecheck-and-builds)
- [K. Waits between the two actions](#k-waits-between-the-two-actions)
- [L. Reading the executor apart from the queue](#l-reading-the-executor-apart-from-the-queue)
- [M. The shadow of a freeze](#m-the-shadow-of-a-freeze)
- [P. The target of a freeze's shadow, and its isolation](#p-the-target-of-a-freezes-shadow-and-its-isolation)
- [Not covered](#not-covered)

## Environment

| Item | Version |
|---|---|
| Commit | `28980be`, both executables built from a clean tree |
| Host | Fedora 45 Cloud under QEMU/KVM, 4 vCPUs, 2.9 GiB of memory |
| Kernel | 7.2.11-300.fc45.x86_64, cgroup v2 |
| systemd | 262-3.fc45 |
| polkit | 127-5.fc45 |
| dbus-broker | 37-9.fc45 |
| SELinux | selinux-policy 45.23-1.fc45, enforcing |
| Falco | 0.45.2, modern eBPF probe |
| Suricata | 8.0.8 |
| nftables | 1.1.6 |
| Python | 3.15 |
| Load | stress-ng 0.22.02 |
| Model | `anthropic/claude-haiku-5-5` |
| Notifications | Telegram Bot API, one private chat |

Date: 2026-12-09. All times are UTC.

## Configuration

Set up as [the process runbook](../runbooks/process-response.md) and
[the network runbook](../runbooks/active-response.md) say, with these differences:

- **Workloads.** Disposable services `work-a` to `work-e` (`Restart=no`, a user without
  privileges), `work-r` (`Restart=on-failure`), `work-root` (run as root), `work-x` (listed by the
  broker's `allowedUnits` and not by the executor's policy) and `work-n` (listed by neither). Each
  runs a main process and two children that each write a counter and the time in nanoseconds every
  100 ms to the unit's state directory. A probe sampling them every 20 ms gives the longest gap
  between two beats of each process: the time the unit was frozen, to the beat. The main process
  connects to `127.0.0.1:3333`, a mining pool's port the attested Falco rule matches, each time a
  file appears in that directory, so that each alert is caused on demand.
- **Network.** The site is served on `203.0.113.1:8080`, on one end of a veth pair whose other end,
  in a network namespace, holds the attacking addresses `203.0.113.77` to `.79`. Suricata captures
  that interface.
- **Broker policy.** Both issuers and both actions in the `approval` mode; `root` and `alice`
  administrators. Wider than the runbooks' examples where the volume of the tests needs it:
  `perHour` 200, `maxActive` 5, `cooldownSeconds` 0 and `maxFrozenSecondsPerUnitPerDay` 86400 for
  freezes; `perHour` 20, `maxActive` 10 and `cooldownSeconds` 0 for blocks.
- **Executor policy.** `work-a` to `work-e`, `work-r`, `work-root`; `maxActive` 5, `maxSeconds`
  3600. The polkit rule lists the same units.
- **Daemon.** The rule `processes` (Falco) and the rule `inbound` (Suricata), both in the
  `approval` mode, with `maxSeconds` 180 for a freeze and 300 for a block so that the natural ends
  fall within the tests; batches of 10 seconds. One Telegram channel takes the findings of medium
  severity or more, every `response.*` event, `session.failed`, `sandbox.failed`, `events.dropped`,
  `alert.unconfirmed`, `daemon.started` and `daemon.stopping`.
- **Direct requests.** The tests that need many requests, or requests the daemon would not send,
  send them to the broker's client socket as `secops`, each resting on a real attestation: the
  unit's process connects, Falco alerts, and the shim attests that alert as its own unit would.
  The shim's unit is stopped meanwhile, so that the daemon receives none of them.

## Summary

| Test | What | Result |
|---|---|---|
| A1 | Falco alert to freeze through the model, approval, natural end | pass |
| A2 | Freeze through the model, approval by root, revert by another administrator | pass |
| B1–B6 | Sockets: users outside the groups, and members of a group the policy does not name | pass |
| B7–B17 | D-Bus and polkit: what the executor's user and other users may call | pass |
| B18–B25 | Requests the broker refuses: unit, eligibility, duration, evidence, form | pass |
| B26–B29 | Automatic mode for a freeze, replay, repeat, reused id | pass |
| B30 | A unit the broker allows and the executor does not | pass |
| B31–B32 | A unit restarted or stopped between request and approval | pass |
| B33 | A client tries to approve | pass |
| B35 | An ineligible unit through the model | pass |
| C1 | SIGKILL to the broker while a freeze holds; the broker down past the end | pass |
| C2 | SIGKILL to the executor while a freeze holds | pass |
| C2b | The executor down past the end | limitation |
| C3 | SIGKILL to the daemon while it follows a freeze | pass |
| C4 | SIGKILL to the broker while polkit holds the freeze call | pass |
| C5 | SIGKILL to the broker and the executor at once | pass |
| D1 | polkit answers the freeze after 15 seconds | pass, limitation |
| D2 | polkit holds the freeze past the call's timeout | pass |
| D3 | polkit holds the thaw from 10 seconds before the end to 150 seconds after it | pass |
| D4 | A freeze asked within 30 seconds of a held thaw, then past them | pass |
| E1 | Ten freezes of 60 seconds under load | pass |
| E2 | Ten freezes of 120 seconds under load | pass |
| E3 | A freeze of 30 seconds | pass (refused) |
| F1–F4 | Emergency stop with a block and a freeze in force | pass |
| G1 | Telegram delivery | pass |
| G2 | The notice of the daemon's failure | pass |
| H1 | Suricata alert to block through the model, approval, natural end | pass |
| H2 | Regression of the approval of blocks: the earlier harness, its outputs compared | pass |
| H3 | Regression of the automatic mode, its breaker and shadow: the earlier harnesses | pass |
| H4 | A journal of the broker from before the process response, taken over and handed back | pass |
| I1–I4 | Suite, typecheck, lint, builds | pass |
| K1 | A block asked and approved while polkit holds a freeze's call for 20 seconds | pass |
| K2 | Blocks asked and approved while polkit holds a freeze's call for 120 seconds | limitation |
| K3 | Blocks asked and approved while the executor does not answer | limitation |
| K4 | The emergency stop while polkit holds a freeze's call | limitation |
| K5 | The emergency stop while the executor does not answer | pass |
| K6 | The emergency stop while nft does not answer | pass, limitation |
| L1 | K3 again, the executor read apart from the queue | pass |
| L2 | K2 again, the executor read apart from the queue | pass, limitation |
| L3 | K4 again, the executor read apart from the queue | limitation |
| L4 | The harnesses of H2 and H3 again | pass |
| L5 | Tests of the broker, typecheck, lint, builds | pass |
| M1 | K3 with a freeze's shadow, the evaluation reading the executor within the queue | fail (a build not kept) |
| M2 | K3 with a freeze's shadow, the executor read between two turns of the request | pass, limitation |
| M3 | The runbook's rule of a miner started from a writable directory | pass, limitation |
| M4 | The shadow of a freeze: eligible, declined, divergences, a restart | pass |
| M5 | The rules file as the runbook writes it, checked again end to end | pass |
| M6 | Tests of the broker, typecheck, lint, builds | pass |
| M7 | The requests that wait between their turns, bounded | pass |
| P1 | M2 again, on the broker that reads the target again | pass, limitation |
| P2 | A freeze's process ended between the two turns of its request | pass |
| P3 | A freeze's unit restarted between the two turns of its request | pass |
| P4 | 17 freezes on one observation at once, while the executor does not answer | pass |
| P5 | The harnesses of H2 and H3 again | pass |
| P6 | Tests of the broker and of the evaluations, typecheck, lint, builds | pass |

## Findings

| Id | Kind | What | Change |
|---|---|---|---|
| N1 | Documentation | A daemon run by a lingering user's service manager keeps the groups the manager started with. Added to `nullrivet-response-clients` after it started, it cannot reach the broker: its records are `failed` with `broker.error` `connect EACCES`. | The install of the broker, both runbooks and the site page now restart the user's manager after `usermod`; the broker's documentation and the site say that the restart stops that user's other services, and starts again only those enabled. |
| N2 | Documentation | The attested Suricata signature matches `-> $HOME_NET`, whose default holds the private ranges alone: a request to a host's public address raises no alert, and nothing is attested. | The network runbook now says to put each address of the shim's `addresses` in `HOME_NET`. |
| N3 | Known limitation | The first alert a shim writes after the daemon stopped or restarted is lost: `socat` ends at that write, with the shim, which follows its input from the end once started again. Seen once, at A1. | None: both runbooks state it. |
| N4 | Documentation | A broker of an earlier version stops on the first line it does not write, as `undone`: it takes no request and approves nothing on the journal of a later one (H4). | The broker's documentation now says that a later broker takes an earlier one's journal, and that going back takes a new journal. |
| N5 | Documentation | The broker's documentation said that an operation of a block waits for the operation of a freeze under way. It waits for each one queued before it, the readings the broker queues every 30 seconds among them, each up to 30 seconds while the executor does not answer or a thaw waits for polkit: past the 10 seconds the daemon waits for an answer (K2, K3). Nor did it say that the stop removes the blocks before it thaws, so that an `nft` that does not answer delays the thaws (K6). | The broker's documentation and the site page now say so. The broker then read the executor apart from its queue (L1–L3), and both say that instead of the wait for its readings. |
| O1 | Observation | While the executor cannot be read, `status` counts a freeze past its end as not in force, and `active` lists no freeze, though the unit may still be frozen (C2b, D3). The same `status` says that it approves no freeze because the executor cannot be read back, and the daemon records `unremoved` two minutes past the end (C1, D3). | None. |
| O2 | Observation | A freeze ends at its approval plus its seconds: a freeze call that polkit delays shortens the freeze by the delay (D1: 45 seconds of 60). | None. |
| O3 | Observation | While a thaw waits for polkit, a reading of the executor can wait as long: the broker gives it up after 30 seconds, and `status` says the executor cannot be read back (D3). | None. |
| O4 | Observation | A request whose connection failed is followed for its two minutes of grace, as one whose answer was lost: the daemon asks every 10 seconds, and the broker logs each question as refused, `not-known`. | None. |
| N6 | Documentation | The runbook's one attested rule, a connection to a pool's port, is weak evidence by its own account, and no rule was given for a freeze's shadow to rest on; the first one written held `evt.dir = <`, which Falco 0.45 warns is always true since it drops enter events (M3). | The runbook adds `Miner started from a writable directory`, with no `evt.dir`, and the broker's documentation and the site rest the shadow on it alone (M5). |
| O6 | Observation | The shim attests no alert within tens of milliseconds of its unit's change of state, as documented: a miner a unit starts as its own process is matched at its start, 16 ms after it, and sent without attestation (M3). SELinux, enforcing, keeps systemd from running a file of `/var/tmp`'s own type as a unit's process. | None: the rule is for a miner a workload starts, which M4 and M5 attest. |
| O5 | Observation | The executor thaws within 125 ms of the end; the broker writes `ended` at its next reading, every 30 seconds, and `undone` a few milliseconds later. | None. |

No defect of the code was found. The setup also lacked `~/.config/nullrivet/failed.curl`, which
the daemon's failure unit needs as its unit file says: the first notice of a failure, at C3, was
not sent; it was sent at G2 once the file was written.

## A. Nominal flow

### A1. Falco alert to freeze through the model, natural end

```yaml
test: A1
commit: 28980be
environment: VM, the whole chain, work-a.service
expected: >
  The alert is attested and reaches the rule; the model proposes systemd.freeze_unit; the broker
  takes it pending; an administrator approves; every process of the unit stops; the daemon records
  applied; the executor thaws at the end; the broker writes ended and undone; the daemon records
  ended with removed true; each step is notified.
observed: >
  Session a88f59f6cf37 recorded one finding and proposed 120 seconds for work-a.service. Pending at
  16:08:49.505, with eligibility read by the broker ("the unit runs the process the sensor
  observed, and could be thawed again"). Approved by alice at 16:09:21.206, answered "carried out"
  in 167 ms. The three processes beat last at 16:09:21.268-269 and next at 16:11:21.285. The
  executor logged "thawed work-a.service ... it ended" at 16:11:21.297.
metrics:
  approval_answered_ms: 167
  approved_to_applied_ms: 116
  frozen_ms: [120016, 120017, 120018]
  executor_thaw_after_end_ms: 91
  first_beat_after_end_ms: 79
  daemon_applied_after_approval_s: 3.4
  broker_ended_after_end_s: 3.1
result: pass
evidence: >
  Journal: requested 16:08:49.501, approved 16:09:21.206, applied 16:09:21.322, ended
  16:11:24.304, undone 16:11:24.308. Daemon: pending 16:08:49.505, outcome applied 16:09:24.596,
  outcome ended removed true 16:11:24.609.
limitations: >
  The first attempt lost its alert (N3), and the second failed with connect EACCES (N1); both are
  covered by Findings.
```

### A2. Approval by root, revert by another administrator

```yaml
test: A2
commit: 28980be
environment: VM, the whole chain, work-b.service
expected: The revert thaws the unit at once, is read back undone, and the daemon records reverted.
observed: >
  The model proposed 180 seconds. Approved by root at 16:12:43.501; reverted by alice at
  16:13:03.641, answered "reverted, and read back undone" in 124 ms.
metrics:
  frozen_ms: [20221, 20221, 20221]
  revert_answered_ms: 124
  daemon_reverted_after_revert_s: 1.0
result: pass
evidence: >
  Journal: approved by {uid 0, root}, applied 16:12:43.536, reverted by {uid 1001, alice}
  16:13:03.641, undone 16:13:03.676. Daemon: outcome reverted removed true 16:13:04.618.
limitations: none
```

## B. Security boundaries

```yaml
test: B1-B6
commit: 28980be
environment: VM, socat as each user
expected: >
  Only the clients' group reaches the clients' socket, only the administrators' group the
  administrators', only the broker's user the executor's; a member of a group the policy does not
  name is dropped unanswered.
observed: >
  outsider and alice to the clients' socket, secops to the administrators' socket, and secops,
  alice, outsider and victim to the executor's socket: connect EACCES. The executor's own user to
  its socket: dropped ("the socket dropped a connection of uid 982, which the policy does not name
  here"). outsider added to both groups: both sockets dropped the connection ("the client socket
  dropped a connection of uid 1103, which the policy does not name here", and the same for the
  administration socket).
result: pass
evidence: broker and executor logs at 16:14:26.
limitations: none
```

```yaml
test: B7-B17
commit: 28980be
environment: VM, busctl as each user, dbus-broker's journal
expected: >
  The executor's user may call FreezeUnit and ThawUnit on the listed units, read their properties,
  and nothing else; no other user may freeze or thaw.
observed: >
  Executor's user: FreezeUnit of work-n and of sshd, ThawUnit of work-n: "Access denied" from
  polkit, nothing in dbus-broker's journal. StopUnit, StartUnit, KillUnit, SetUnitProperties and
  Properties.Set: "Access denied", each logged by dbus-broker as "A security policy denied ... to
  send method call". Properties.GetAll of work-a: answered. The broker's user, secops, victim and
  alice: FreezeUnit of work-a refused by polkit, "interactive authentication required". victim,
  the unit's own user: systemctl thaw refused the same way. Every freezer state stayed running.
result: pass
evidence: dbus-broker journal, 16:14:27; the freezer states read after the calls.
limitations: none
```

```yaml
test: B18-B25
commit: 28980be
environment: VM, direct requests resting on real attestations
expected: Each is refused with its reason, and none is written to the journal.
observed:
  B18 work-n.service, not in allowedUnits: refused unit
  B19 work-r.service: refused ineligible, "Restart=on-failure: a frozen unit whose processes die
    stays frozen until the host reboots"
  B20 work-root.service: refused ineligible, "the process observed runs as root"
  B21 30 seconds: refused malformed
  B22 attestation of work-c, request of work-d: refused address
  B23 payload changed after signing: refused signature
  B24 key id the policy does not name: refused key
  B25 a field the protocol does not name: refused malformed
result: pass
evidence: the answers and the broker's log at 16:14:30-33.
limitations: none
```

```yaml
test: B26-B29
commit: 28980be
environment: VM, direct requests
expected: >
  A freeze asked in the automatic mode waits for an administrator; the same attestation under
  another id is refused; the same request sent again is answered with its state; the same id with
  another field is refused.
observed: >
  B26 pending until its expiresAt. B27 refused consumed. B28 answered pending, with the same
  expiresAt. B29 refused id-reused.
result: pass
evidence: the answers at 16:14:33.
limitations: none
```

```yaml
test: B30
commit: 28980be
environment: VM, work-x.service, in allowedUnits and not in the executor's policy
expected: The approval is written, the executor refuses, the unit is never frozen.
observed: >
  Approved by root, answered "approved, and it could not be carried out". The executor logged
  "refused to freeze work-x.service ...: work-x.service is not a unit the executor's policy
  lists". The freezer state stayed running.
result: pass
evidence: >
  Journal: requested, approved 16:14:33.760, failed 16:14:33.763 "the executor refused it (unit):
  ...", undone 16:14:33.764.
limitations: none
```

```yaml
test: B31-B33
commit: 28980be
environment: VM, direct requests
expected: >
  A unit restarted or stopped after the request refuses the approval as ineligible; a client
  cannot approve.
observed: >
  B31 restarted: "refused (ineligible): ... the process observed ended; the unit runs another
  invocation than the one the sensor observed". B32 stopped: the same, and "the unit is inactive
  (dead)". B33: an approve line on the clients' socket is refused malformed; nullrivet-response
  approve as secops cannot reach the administrators' socket. Each request stayed pending, and was
  denied by alice later.
result: pass
evidence: the answers at 16:14:33-36; journal denied entries at 16:17.
limitations: none
```

```yaml
test: B35
commit: 28980be
environment: VM, the whole chain, work-r.service (Restart=on-failure)
expected: The daemon sends the proposal and the broker refuses it as ineligible.
observed: Daemon record failed at 16:15:17.701 with broker state refused, refusal ineligible.
result: pass
evidence: daemon record of session for work-r.service.
limitations: none
```

## C. Crash recovery

```yaml
test: C1
commit: 28980be
environment: VM, the whole chain, work-c.service, 120 seconds
expected: >
  The freeze survives the broker's SIGKILL; the broker restarts and reads it back in force; with
  the broker stopped past the end, the executor thaws on its own; two minutes past the end the
  daemon records unremoved with the broker's error; once the broker runs again it writes ended and
  undone, and the daemon records ended with removed true.
observed: >
  Approved at 16:18:03.719. SIGKILL at 16:18:13.772: the unit stayed frozen; the broker was
  restarted by its unit and listed the freeze in force at 16:18:26. SIGKILL and stop at
  16:18:33.561. The executor thawed at 16:20:03.804. The daemon recorded unremoved at 16:22:04.652
  with state applied and error "the broker at /run/nullrivet-response/client/broker.sock cannot be
  reached: connect ECONNREFUSED". Broker started at 16:22:20.103.
metrics:
  frozen_ms: [120053, 120067, 120064]
  executor_thaw_after_end_ms: 85
  unremoved_after_end_s: 120.9
  ended_after_broker_start_ms: 206
result: pass
evidence: >
  Journal: approved 16:18:03.719, applied 16:18:03.761, ended 16:22:20.309, undone 16:22:20.313;
  the chain verified intact by an independent reader. Daemon: unremoved 16:22:04.652, outcome
  ended removed true 16:22:24.656.
limitations: none
```

```yaml
test: C2
commit: 28980be
environment: VM, direct request, work-d.service, 60 seconds
expected: The executor is restarted, keeps the freeze from its record, and thaws it at the end.
observed: >
  SIGKILL at 16:23:18.266; the unit stayed frozen; the executor started again at 16:23:23.5 and
  thawed at 16:24:08.272 ("it ended").
metrics:
  frozen_ms: [60101, 60017, 60111]
  executor_thaw_after_end_ms: 52
result: pass
evidence: Journal requested, approved, applied, ended 16:24:20.404, undone 16:24:20.406.
limitations: none
```

```yaml
test: C2b
commit: 28980be
environment: VM, direct request, work-b.service, 60 seconds
expected: >
  With the executor stopped past the end nothing thaws the unit; the broker approves no freeze
  while it cannot read the executor; the executor thaws the unit as soon as it starts.
observed: >
  SIGKILL and stop at 16:24:54.823. 30 seconds past the end the unit was still frozen, and status
  said "approves no freeze: the executor cannot be read back: ... ECONNREFUSED", "in force: 0".
  Started at 16:26:14.984; "thawed work-b.service ...: it ended while the executor did not run" at
  16:26:15.128; read back running at 16:26:15.173.
metrics:
  frozen_ms: [90366, 90380, 90380]
  thaw_after_executor_start_ms: 144
result: limitation
evidence: Journal ended 16:26:20.452, undone 16:26:20.455.
limitations: >
  A freeze outlives its end by as long as the executor does not run: its unit restarts it after 5
  seconds, but an executor stopped by an administrator thaws nothing. See O1 for what status shows
  meanwhile.
```

```yaml
test: C3
commit: 28980be
environment: VM, the whole chain, work-e.service, 180 seconds
expected: >
  The daemon is restarted by its unit, takes the request back from its follow file, and records
  each later state once.
observed: >
  Approved at 16:29:21.182; SIGKILL to the daemon at 16:29:27.240; started again at 16:29:37.451.
  The follow file held the request with lastState applied. The executor thawed at 16:32:21.268.
  The daemon recorded pending, applied and ended removed true, once each.
metrics:
  executor_thaw_after_end_ms: 86
  frozen_ms: 180045
result: pass
evidence: >
  Daemon: pending 16:29:18.199, outcome applied 16:29:24.670, outcome ended removed true
  16:32:47.603. The frozen time is from applied to the executor's thaw: the probe was started late.
limitations: The daemon's failure notice was not sent: failed.curl was missing (see Findings).
```

```yaml
test: C4
commit: 28980be
environment: VM, direct request, work-b.service; polkitd stopped with SIGSTOP for 40 seconds
expected: >
  A broker killed while the executor waits for polkit restarts, finds the request's outcome from
  the executor, and approves no freeze while a call may still be carried out.
observed: See D2, which ran this test.
result: pass
evidence: See D2.
limitations: none
```

```yaml
test: C5
commit: 28980be
environment: VM, direct request, work-a.service, 60 seconds
expected: Both are restarted; the freeze holds and ends on time.
observed: >
  SIGKILL to both at 16:26:58.684; the unit stayed frozen; both active again, the freeze listed in
  force at 16:27:11. The first beat after the end came at 16:27:48.703.
metrics:
  frozen_ms: [60116, 60133, 60133]
  first_beat_after_end_ms: 74
result: pass
evidence: Journal ended 16:28:09.170, undone 16:28:09.173.
limitations: none
```

## D. Calls held by polkit

systemd asks polkit about each FreezeUnit and ThawUnit of the executor's user, and carries the
call out once polkit answers, whether its caller still waits or not, for as long as its bus waits,
25 seconds. polkitd was stopped with SIGSTOP to hold the calls.

```yaml
test: D1
commit: 28980be
environment: VM, direct request, work-a.service, 60 seconds; polkitd stopped for 15 seconds
expected: The freeze is carried out once polkit answers, and ends at its end.
observed: >
  The approval waited for polkit and was answered "carried out, until 16:34:15.492" after
  15066 ms; the unit was read frozen at 16:33:30.599, after polkitd continued at 16:33:30.474.
metrics:
  approval_answered_ms: 15066
  frozen_ms: [45095, 45095, 45095]
result: pass
evidence: >
  Journal approved 16:33:15.492, applied 16:33:30.508, ended 16:34:39.282, undone 16:34:39.286.
limitations: >
  The end is the approval plus the seconds asked: the 15 seconds polkit took were taken from the
  freeze (O2).
```

```yaml
test: D2
commit: 28980be
environment: >
  VM, direct request, work-b.service, 60 seconds; polkitd stopped for 40 seconds; SIGKILL to the
  broker 10 seconds in
expected: >
  The FreezeUnit gets no answer in time and is never carried out; the executor thaws the unit only
  once no call of it can still be carried out; the broker, killed meanwhile, finds the freeze
  failed and approves no other freeze until then.
observed: >
  The freezer state was sampled every 100 ms for 110 seconds and stayed running. The approval's
  connection was closed by the kill. The restarted broker logged "found failed, the executor
  thawing it" and "approves no freeze: the executor holds 1 freezes no response in force of the
  journal accounts for: work-b.service (... a call of work-b.service that got no answer may still
  be carried out by systemd)" at 16:35:30. The executor thawed at 16:35:50.307: "its freeze failed:
  FreezeUnit failed: Call failed: Connection timed out". The broker logged "the executor is as the
  journal holds it again" at 16:36:00.232.
result: pass
evidence: >
  Journal: approved 16:34:50.113, failed 16:35:30.160 "the executor thaws it", undone 16:36:00.231.
limitations: none
```

```yaml
test: D3
commit: 28980be
environment: >
  VM, the whole chain, work-c.service, 120 seconds; polkitd stopped from 10 seconds before the end
  to 150 seconds after it
expected: >
  The thaw waits; the unit stays frozen and the broker approves no freeze; the daemon records ended
  with removed false, then unremoved two minutes later; once polkit answers, the unit is thawed and
  read back, and the daemon records removed true.
observed: >
  ThawUnit timed out at 16:40:26.598 and was asked again at 16:40:55, 16:41:20, 16:41:45 and
  16:42:10. The broker wrote ended at 16:40:30.285 and status said "approves no freeze: the
  executor holds 1 freezes no response in force of the journal accounts for: work-c.service (...
  ThawUnit failed: Call failed: Connection timed out)"; active, asked next, said "no response is
  in force" and listed no freeze, the executor's reading having waited. polkitd continued at
  16:42:31.199; the unit was read running at 16:42:31.291. The executor kept "a call of
  work-c.service that got no answer may still be carried out by systemd" until it logged "thawed
  work-c.service ...: it ended" at 16:42:41.292.
metrics:
  frozen_past_end_s: 149.7
  thaw_after_polkit_ms: 92
result: pass
evidence: >
  Journal: approved 16:38:01.555, applied 16:38:01.590, ended 16:40:30.285, undone 16:43:00.289.
  Daemon: outcome ended removed false 16:40:37.632, unremoved state ended removed false
  16:42:37.636, outcome ended removed true 16:43:07.637.
limitations: >
  While the thaw waited, the executor answered no reading within 30 seconds once, at 16:41:25 (O3).
```

```yaml
test: D4
commit: 28980be
environment: VM, direct request, work-c.service, after D3
expected: >
  A freeze approved within 30 seconds of a thaw that systemd may still carry out is refused; the
  same request approved past them is carried out.
observed: >
  Asked at 16:42:31.651 and approved at once: "refused (executor): the executor holds 1 freezes no
  response in force of the journal accounts for: work-c.service (... a call of work-c.service that
  got no answer may still be carried out by systemd)"; the request stayed pending. Approved again
  at 16:44:02: "carried out", then reverted: "reverted, and read back undone".
result: pass
evidence: broker log 16:42:31.712 "refused the approval by root ...: executor".
limitations: none
```

## E. Expiry under load

Ten freezes of each duration, in rounds of five units frozen at once, under
`stress-ng --cpu 4 --io 2 --vm 2 --vm-bytes 25%`: a load average of 8 to 9.4 on 4 CPUs. Each
request rested on a fresh attestation, and was approved at once.

```yaml
test: E1
commit: 28980be
environment: VM, direct requests, work-a to work-e, 60 seconds, two rounds
expected: >
  Every freeze holds its duration and is thawed at its end; every journal holds requested,
  approved, applied, ended and undone.
observed: Every journal holds the five entries, in order.
metrics:
  n: 10
  approval_answered_ms: {min: 153, median: 210, max: 262}
  approved_to_applied_ms: {min: 65, median: 80, max: 94}
  frozen_main_ms: {min: 60006, median: 60038, max: 60125}
  frozen_minus_asked_worst_of_three_ms: {min: 17, median: 66, max: 132}
  executor_thaw_after_end_ms: {min: 64, median: 80, max: 122}
  first_beat_after_end_ms: {min: 51, median: 65, max: 101}
  journal_ended_after_end_ms: {min: 8364, median: 16737, max: 25142}
  journal_undone_after_ended_ms: {min: 11, median: 12, max: 13}
result: pass
evidence: one record a freeze, with its journal entries and the gaps of its three processes.
limitations: The beat is every 100 ms, which bounds the precision of the frozen time.
```

```yaml
test: E2
commit: 28980be
environment: VM, direct requests, work-a to work-e, 120 seconds, two rounds
expected: As E1.
observed: Every journal holds the five entries, in order.
metrics:
  n: 10
  approval_answered_ms: {min: 171, median: 220, max: 258}
  approved_to_applied_ms: {min: 63, median: 70, max: 92}
  frozen_main_ms: {min: 119986, median: 120038, max: 120107}
  frozen_minus_asked_worst_of_three_ms: {min: 26, median: 82, max: 107}
  executor_thaw_after_end_ms: {min: 70, median: 81, max: 104}
  first_beat_after_end_ms: {min: 51, median: 62, max: 81}
  journal_ended_after_end_ms: {min: 10183, median: 18697, max: 27254}
  journal_undone_after_ended_ms: {min: 4, median: 13, max: 22}
result: pass
evidence: as E1.
limitations: As E1.
```

```yaml
test: E3
commit: 28980be
environment: VM, direct request
expected: >
  The plan asked for freezes of 30 seconds; the protocol takes 60 to 86,400 seconds, and refuses
  any other duration before it reads the evidence.
observed: Refused malformed (B21).
result: pass
evidence: B21.
limitations: Freezes shorter than a minute cannot be asked; E1 and E2 cover 60 and 120 seconds.
```

## F. Emergency stop over both actions

```yaml
test: F1-F4
commit: 28980be
environment: >
  VM, the whole chain: a block of 203.0.113.78 and a freeze of work-d.service, both approved by
  alice
expected: >
  The stop removes every block and thaws every unit, reads both back undone, refuses requests and
  approvals until it is resumed, holds across a restart of the broker, and the daemon records each
  response cleared with removed true.
observed: >
  With both in force, 203.0.113.78 got no answer and active listed both, the block having "dropped
  3 packets". stop by alice at 17:03:18.872, answered at 17:03:18.968: the broker's set was empty,
  work-d running, 203.0.113.78 answered 200. A well-formed request while stopped was refused
  stopped. The broker restarted while stopped stayed stopped. resume by alice: "stopped: no".
metrics:
  stop_answered_ms: 96
  daemon_cleared_after_stop_s: 8.8
result: pass
evidence: >
  Journal: stopped by {uid 1001, alice} 17:03:18.913, undone of the block 17:03:18.929, undone of
  the freeze 17:03:18.959. Daemon: outcome cleared removed true for both at 17:03:27.70. The chain
  verified intact.
limitations: none
```

## G. Notifications

```yaml
test: G1
commit: 28980be
environment: VM, one Telegram channel
expected: Every notification the routes name is delivered.
observed: >
  The daemon's stats counted, for the channel, at least 39 sent over its runs, and failed 0,
  dropped 0, limited 0 and suppressed 0 in every record. The records the routes notify: 11 findings
  (9 critical, 2 high), 8 pending, 3 failed, 8 applied, 1 reverted and 2 cleared, 2 unremoved, and
  the daemon's starts and stops.
result: pass
evidence: the daemon's stats records.
limitations: >
  Delivery is counted by the Bot API's answers. The operator confirmed afterwards that every
  message reached the chat and read as intended.
```

```yaml
test: G2
commit: 28980be
environment: VM, nullrivet-daemon-failed.service with failed.curl to the same chat
expected: A SIGKILL to the daemon sends the notice of its failure.
observed: SIGKILL at 17:04:11.108; the failure unit finished at 17:04:11.983, the answer 2xx.
result: pass
evidence: the user journal of secops.
limitations: none
```

## H. Network response

```yaml
test: H1
commit: 28980be
environment: VM, the whole chain, a path traversal from 203.0.113.77
expected: >
  The alert is attested; the model proposes firewall.block_ip; an approval blocks the address and
  no other; the kernel removes the block at its end.
observed: >
  Pending at 16:57:08.792 for 300 seconds, approved by alice at 16:57:15.790. The set held
  203.0.113.77 with its timeout and the request's id as comment; 203.0.113.77 got no answer and
  203.0.113.78 answered 200. At 17:02:20 the set no longer held it, and 203.0.113.77 answered 200.
metrics:
  approved_to_applied_ms: 8
  broker_ended_after_end_s: 15.0
result: pass
evidence: >
  Journal: requested 16:57:08.785, approved 16:57:15.790, applied 16:57:15.798, ended
  17:02:30.795. Daemon: pending, outcome applied 16:57:17.679, outcome ended 17:02:37.697.
limitations: The first attempt raised no alert (N2).
```

### H2. Regression of the approval of blocks

The harness that validated the approval of blocks, run on a new virtual machine with this commit's
broker, and its output compared, with ids and times replaced by labels, to the output of its last
run, on `de6d660`.

```yaml
test: H2
commit: 28980be
environment: >
  A new VM of the same image; the harness installs the broker alone with the nftables adapter, a
  host table of its own and a peer namespace.
expected: >
  The same output, but for the changes made since de6d660: the undone entries, the answer of a
  revert, and the status given by action.
observed: >
  Every step as before: a block of IPv4 and IPv6 read back and its traffic dropped, a revert, no
  silent renewal, protected addresses, the kernel ending a block with the broker stopped, a crash
  before the block and one between the block and its outcome, the emergency stop during an
  approval, an external reload of the firewall, the clock set forward and back during a block, a
  corrupted journal, a journal of nftables under the dry run, the host's own table unchanged. The
  differences: a revert is answered "reverted, and read back undone" in place of "reverted, and its
  block was read back gone"; each revert adds an undone entry, which moves the later sequence
  numbers by 2; status says "approves no block" in place of "approves nothing".
result: pass
evidence: the two outputs, normalized, and their diff of 7 hunks, each one of the changes above.
limitations: none
```

### H3. Regression of the automatic mode

The five harnesses that validated the automatic mode of blocks, its breaker, its shadow and the
readings of a firewall changed by a late `nft`, run in order on another new virtual machine with
this commit's broker, and compared as H2 was to their last run.

```yaml
test: H3
commit: 28980be
environment: >
  A new VM of the same image; the harnesses install the broker alone, replace nft by a wrapper that
  fails, hangs, slows or delays its calls on demand, and move the VM's clock a day.
expected: The same outputs, but for the changes made since their last run.
observed: >
  The breaker and the failures of nft (second harness) and the fixes of the first review (third)
  gave the same output. The automatic mode and the shadow (first) differ only by the sequence
  numbers, moved by 2 by the undone entries of two reverts. The readings begun while a late nft ran
  (fourth and fifth) differ by the wording of the status and of the stop's error, given by action
  now, and by the undone entries. In one check, a reading begun while a late nft ran settled no
  outcome, as before; the block the late nft added was then found and removed by the broker's
  periodic reading, queued behind the check's own and begun after the nft ended, where the last
  run had it found by the next reading the harness asked for: the outcome, failed "the firewall
  held it ending later than its response", and the empty set after it are the same. The fifth
  harness filters the broker's log on the old wording "approves nothing", which drops those lines
  now.
result: pass
evidence: the five outputs, normalized, and their diffs against the last run.
limitations: none
```

### H4. A journal of the broker from before the process response

```yaml
test: H4
commit: 28980be
environment: >
  A new VM of the same image. The harness of H2 ran with the broker of 80ef252, the last before
  the process response, and left a journal of 28 entries: requests, approvals, blocks, two reverts,
  an outcome lost and one failed, two stops and their resumes. That broker then added a block in
  force, a request pending and one denied. This commit's broker was started on that journal, then
  the broker of 80ef252, then this commit's again.
expected: >
  This commit's broker takes the journal and its blocks over, carries on with them, and writes
  undone for each block the journal holds reverted or cleared once a reading shows it gone. The
  broker of 80ef252 does not know the undone entry, and must refuse the journal rather than misread
  it.
observed: >
  At its start, this commit's broker read the firewall as the journal holds it and wrote 3 undone
  entries: one for each reverted block and one for the block the second stop cleared. pending
  answered as before; status and active as before, with their new fields added: the executor's
  reading and the unaccounted freezes, both empty. A request for the address in force was refused
  active, and one for the address denied refused cooldown, on the earlier broker's entries; the
  block in force was reverted and read back undone; the pending request was approved and carried
  out. The broker of 80ef252, started on that journal, logged "the broker takes no request:
  /var/lib/nullrivet-response/journal.jsonl line 35: not an entry the broker writes", line 35 being
  the first undone; it refused every request and approval with the refusal journal, and named the
  block approved after line 35 as one the journal does not account for, leaving it in place. This
  commit's broker, started again, took the journal back and wrote nothing at its start.
metrics:
  entries_taken_over: 34
  undone_written_at_start: 3
  entries_at_the_end: 42
result: pass
evidence: >
  The harness's output and the journal: 42 entries, seq 1 to 42, each prev the SHA-256 of the line
  before.
limitations: >
  A broker of before 28980be cannot run on a journal that holds an undone entry: it takes no request
  and approves nothing. The broker's documentation now says so, and that an earlier version starts
  on a new journal.
```

## I. Suite, typecheck and builds

```yaml
test: I1-I4
commit: 28980be
environment: the development host
expected: Everything passes.
observed: >
  bun test: 3410 pass, 2 skip, 0 fail, 3412 tests across 165 files, in 774 seconds. tsc --noEmit
  and biome check: no error. Both executables built; the site built, its 3321 links checked.
result: pass
evidence: the outputs of the runs.
limitations: none
```

## K. Waits between the two actions

The broker carries out one operation at a time, whatever its action. These tests measure how long
an operation of one action waits on one of the other, and how the emergency stop undoes each
action while the other's means do not answer. Each ran on a new VM with the chain but the daemon:
the blocks are asked by direct requests, each resting on a real attestation. The address requests
`/etc/passwd` of the site, Suricata alerts, and the shim attests the alert as its unit would, its
unit writing the events to a file in place of the daemon's socket. polkitd and the executor are
stopped with SIGSTOP; in K6, `nft` is replaced by a wrapper that hangs every call until it is
killed. T0 is when the fault began.

```yaml
test: K1
commit: 28980be
environment: >
  VM, direct requests; the freeze of work-a.service approved at T0, polkitd stopped from T0 for 20
  seconds; at T0+2 s, a pending block of 203.0.113.77 approved and a block of 203.0.113.78 asked
expected: >
  The block's approval and the request wait for the freeze's approval, which ends once polkit
  answers; then the block is carried out and the request taken pending.
observed: >
  polkitd continued at T0+20.04 s; the freeze was carried out and its approval answered after
  20.07 s. The block's approval was answered "carried out" after 18.07 s, and 203.0.113.77 read
  blocked at 17:46:12.268; the request was answered pending after 17.86 s.
metrics:
  block_approval_wait_ms: 18068
  block_request_answer_ms: 17861
result: pass
evidence: >
  Journal: freeze approved 17:45:52.160, applied 17:46:12.193; block approved 17:46:12.201,
  applied 17:46:12.209; the second request 17:46:12.211.
limitations: >
  A first run stopped no polkitd, which starts on demand and was not running yet: with nothing
  held, the freeze was carried out in 179 ms, the block in 71 ms, and the request answered in 16
  ms. The run above started polkitd first.
```

```yaml
test: K2
commit: 28980be
environment: >
  As K1, with work-b.service and polkitd stopped from T0 for 120 seconds; pending blocks approved
  and blocks asked at T0+2 s and at T0+60 s
expected: >
  The freeze's call gets no answer and the freeze fails; each operation of a block waits for the
  operations of the freeze queued before it, within the bounds the broker's documentation gives.
observed: >
  The freeze's approval held the broker for 75.2 seconds: FreezeUnit got no answer, the freeze
  was written failed at T0+50.1 s, "the executor thaws it", and the approval was answered
  "approved, and it could not be carried out" once the executor's thaw, which polkit held as well,
  gave up. A reading of the host, queued during the approval, then waited its 30 seconds: "the
  executor cannot be read back: the executor did not answer in 30 seconds". The block approved at
  T0+2 s was carried out after 103.3 seconds, and the request asked then was answered pending
  after 103.1 seconds. The next reading waited until polkitd continued, at T0+120.07 s: the block
  approved at T0+60 s was carried out after 60.1 seconds, and the request asked then answered
  after 59.9 seconds. The unit was never frozen; the executor thawed it, its freeze failed, as
  polkitd continued.
metrics:
  freeze_approval_ms: 75248
  block_approval_wait_ms: [103272, 60110]
  block_request_answer_ms: [103062, 59887]
result: limitation
evidence: >
  Journal: freeze approved 17:34:24.270, failed 17:35:14.385, undone 17:36:24.339; blocks
  approved 17:36:09.491 and 17:36:24.348; requests 17:36:09.510 and 17:36:24.360.
limitations: >
  A block waits for each operation queued before it: the freeze's approval, then the readings the
  broker queues every 30 seconds, each up to 30 seconds while a thaw waits for polkit (N5). The
  daemon waits 10 seconds for the answer to a request, and as long again for the one it sends
  again: it records a request answered later failed, until it reads it pending. That was not run
  through the daemon here.
```

```yaml
test: K3
commit: 28980be
environment: >
  A new VM as K1's; no freeze in force, the executor stopped from T0 for 145 seconds; pending
  blocks approved and blocks asked at T0+5 s, T0+60 s and T0+115 s
expected: >
  The broker approves no freeze while it cannot read the executor; blocks go on, each operation
  waiting at most for the reading of the executor under way.
observed: >
  At T0+5 s, before a reading began, the approval was answered in 88 ms and the request in 16 ms.
  The readings that followed each waited 30 seconds for the executor: at T0+60 s the approval
  waited 14.2 seconds and the request 13.9; at T0+115 s, 19.2 and 19.0. status said "approves no
  freeze: the executor cannot be read back: the executor did not answer in 30 seconds"; once the
  executor continued, "the executor is as the journal holds it again".
metrics:
  block_approval_wait_ms: [88, 14161, 19211]
  block_request_answer_ms: [16, 13923, 18980]
result: limitation
evidence: >
  Journal: blocks approved 17:50:45.022, 17:51:54.084 and 17:52:54.181, each applied within 23
  ms; requests 17:50:45.157, 17:51:54.111 and 17:52:54.202. The chain verified intact.
limitations: >
  While the executor does not answer, each operation of a block waits up to 30 seconds, past the
  10 seconds the daemon waits for the answer to a request (N5).
```

```yaml
test: K4
commit: 28980be
environment: >
  VM as K1's; a block of 203.0.113.86 in force; the freeze of work-c.service approved at T0,
  polkitd stopped from T0 for 60 seconds; stop by root at T0+3 s
expected: >
  The stop holds at once; it removes the block once the freeze's approval under way ended, and
  thaws the unit once no call of it may still be carried out.
observed: >
  The broker logged "stopped by root" at T0+3.06 s, and took no request from then. The freeze's
  approval ended when polkitd continued, at T0+60.06 s: "approved, its outcome not known". The
  stop was then written, the block removed, and 203.0.113.86 read open at 17:38:15.234, 57.2
  seconds after the stop was asked. The stop's answer, after 57.1 seconds, said "stopped, and the
  responses could not be read back undone: systemd.freeze_unit: work-c.service ...: a call of
  work-c.service that got no answer may still be carried out by systemd". The unit was never
  frozen; the executor thawed it at 17:38:35.296, and the next reading wrote the freeze undone.
metrics:
  stop_to_block_removed_ms: 57189
  stop_answered_ms: 57127
result: limitation
evidence: >
  Journal: freeze approved 17:37:15.066, stopped 17:38:15.124, block undone 17:38:15.140, freeze
  undone 17:38:55.424.
limitations: >
  The stop removes no block before the operation under way ends: a freeze's approval that polkit
  holds keeps a block in force for as long, up to 155 seconds, as the broker's documentation says.
```

```yaml
test: K5
commit: 28980be
environment: >
  VM as K1's; a block of 203.0.113.87 and a freeze of work-d.service of 300 seconds in force; the
  executor stopped from T0 for 130 seconds; stop by root at T0+2 s
expected: >
  The stop removes the block at once, whatever the executor does; the unit is thawed once the
  executor answers; the stop says which action it could not read back undone.
observed: >
  The block was removed 77 ms after the stop was asked, and 203.0.113.87 read open 167 ms after
  it. The stop's answer came after 90.1 seconds, the time the broker gives the executor to thaw:
  "stopped, and the responses could not be read back undone: systemd.freeze_unit: the executor did
  not answer in 90 seconds". The executor continued at T0+130.02 s and logged "thawed
  work-d.service ...: the emergency stop" 59 ms later; the broker wrote the freeze undone at once.
metrics:
  stop_to_block_removed_ms: 167
  stop_answered_ms: 90092
  executor_continued_to_thawed_ms: 59
result: pass
evidence: >
  Journal: stopped 17:39:47.919, block undone 17:39:47.937, freeze undone 17:41:55.935.
limitations: >
  The unit stays frozen while the executor does not answer, as at C2b; for those 90 seconds the
  stop holds the broker, and every other operation waits.
```

```yaml
test: K6
commit: 28980be
environment: >
  VM as K1's; a block of 203.0.113.88 and a freeze of work-e.service of 300 seconds in force; every
  nft call hangs from T0 for 40 seconds; stop by root at T0+1 s
expected: >
  The stop thaws the unit whatever the firewall does, removes the block once nft answers, and says
  which action it could not read back undone.
observed: >
  The broker killed the flush of the sets after 10 seconds, then thawed the unit: work-e.service
  read running 10.25 seconds after the stop was asked. The stop's answer, after 10.1 seconds, said
  "stopped, and the responses could not be read back undone: firewall.block_ip: nft did not end in
  10 seconds, and was killed". The reading at T0+29.7 s could not read the firewall either. nft
  answered again at T0+40.02 s; the next reading removed the block, "removed 1 blocks under the
  stop", and 203.0.113.88 read open 9.7 seconds after nft answered.
metrics:
  stop_to_thawed_ms: 10249
  stop_answered_ms: 10123
  nft_back_to_block_removed_ms: 9740
result: pass, limitation
evidence: >
  Journal: stopped 17:43:06.895, freeze undone 17:43:16.964, block undone 17:43:55.542.
limitations: >
  The stop removes the blocks before it thaws the units: an nft that does not answer delays the
  thaws by the 10 seconds the broker gives it, and the broker's documentation now says so (N5).
```

## L. Reading the executor apart from the queue

After K, the broker reads the executor for its reading of every 30 seconds apart from its queue of
operations, and holds the answer against the journal in its turn, unless a call of the executor
made within the queue, a revert or a stop came while it was asked or since; each host has one such
reading at a time. K3, K2 and K4 were run again with that broker, on a new VM set up as K's, then
the harnesses of H2 and H3, each group on a new VM.

```yaml
test: L1
commit: c538e5f, with the change this section records
environment: >
  As K3: no freeze in force, the executor stopped from T0 for 145 seconds; pending blocks approved
  and blocks asked at T0+5 s, T0+60 s and T0+115 s
expected: No operation of a block waits for a reading of the executor.
observed: >
  The approvals were answered in 82, 71 and 66 ms, and the requests in 17, 16 and 19 ms, where K3
  measured 88 ms, 14.2 s and 19.2 s, and 16 ms, 13.9 s and 19.0 s. The readings still waited their
  30 seconds, apart: at T0+41.7 s the broker logged "the broker approves no freeze: the executor
  cannot be read back: the executor did not answer in 30 seconds", and "the executor is as the
  journal holds it again" once the executor continued.
metrics:
  block_approval_wait_ms: [82, 71, 66]
  block_request_answer_ms: [17, 16, 19]
result: pass
evidence: >
  Journal: blocks approved 21:02:52.065, 21:03:47.064 and 21:04:42.059, each applied within 12 ms;
  requests 21:02:52.238, 21:03:47.241 and 21:04:42.226.
limitations: none
```

```yaml
test: L2
commit: c538e5f, with the change this section records
environment: >
  As K2: the freeze of work-b.service approved at T0, polkitd stopped from T0 for 120 seconds;
  pending blocks approved and blocks asked at T0+2 s and at T0+60 s
expected: >
  The blocks wait for the freeze's approval under way, and for no reading of the executor queued
  behind it.
observed: >
  The freeze's approval held the broker for 75.2 seconds, as at K2: FreezeUnit got no answer, the
  freeze was written failed at T0+50.2 s, "the executor thaws it", and the thaw, which polkit held
  as well, gave up. The blocks were carried out as soon as the approval was answered: the one
  approved at T0+2 s after 73.2 seconds, the request asked then answered pending after 73.0; the one
  approved at T0+60 s after 15.2 seconds, the request asked then after 15.0. K2 measured 103.3,
  103.1, 60.1 and 59.9 seconds. No reading of the executor ran between the approval and the blocks.
  The readings asked while polkit held the executor's calls were answered "the executor did not
  answer in 30 seconds". The unit, its freeze failed, was thawed at the broker's asking 15.4
  seconds after polkitd continued, and the freeze written undone at once.
metrics:
  freeze_approval_ms: 75225
  block_approval_wait_ms: [73222, 15234]
  block_request_answer_ms: [73008, 14978]
result: pass, limitation
evidence: >
  Journal: freeze approved 21:05:13.321, failed 21:06:03.451, undone 21:07:28.716; blocks approved
  21:06:28.516 and 21:06:28.539, applied 8 and 7 ms after; requests 21:06:28.525 and 21:06:28.548.
limitations: >
  A block still waits for each operation of a freeze queued before it: 73 seconds behind an
  approval polkit holds, past the 10 seconds the daemon waits for the answer to a request.
```

```yaml
test: L3
commit: c538e5f, with the change this section records
environment: >
  As K4: a block of 203.0.113.86 in force; the freeze of work-c.service approved at T0, polkitd
  stopped from T0 for 60 seconds; stop by root at T0+3 s
expected: >
  As at K4: the stop removes the block once the freeze's approval under way ended. Reading the
  executor apart changes nothing of that.
observed: >
  As at K4. The broker logged "stopped by root" at T0+3.08 s; the freeze's approval ended when
  polkitd continued, at T0+60.1 s, "approved, its outcome not known"; the stop was then written,
  and 203.0.113.86 read open at 21:09:04.279, 57.2 seconds after the stop was asked. The stop's
  answer, after 57.1 seconds, said that a call of work-c.service that got no answer may still be
  carried out. The executor thawed the unit at 21:09:24.379, and the next reading wrote the freeze
  undone.
metrics:
  stop_to_block_removed_ms: 57156
  stop_answered_ms: 57115
result: limitation
evidence: >
  Journal: freeze approved 21:08:04.144, stopped 21:09:04.200, block undone 21:09:04.216, freeze
  undone 21:09:28.733. The chain of the run's 51 entries verified intact.
limitations: >
  As at K4: the stop removes no block before the operation under way ends.
```

```yaml
test: L4
commit: c538e5f, with the change this section records
environment: >
  Two new VMs of the same image, as at H2 and H3: the harness of H2 on the first, the five of H3 in
  order on the second.
expected: The same outputs as at H2 and H3.
observed: >
  The harness of H2 and the first three of H3 gave the same normalized output; the fifth gave it
  once the times and process ids of the log lines it quotes are taken out. The fourth differs
  twice. Two requests sent at once are listed pending in the other order, the order they arrived
  in. Where the stop could not read the firewall back undone, the block was removed by the
  broker's periodic reading, queued behind the stop and begun 50 ms after it ended, where the run
  at H3 had it removed by the reading the harness asked for next: the entries, and the empty set
  after them, are the same.
result: pass
evidence: the six outputs, normalized, and their diffs against those of H2 and H3.
limitations: none
```

```yaml
test: L5
commit: c538e5f, with the change this section records
environment: the development host
expected: >
  Everything passes, and each new test fails without the part of the change it covers.
observed: >
  bun test tests/response: 550 pass, 0 fail. Among them, six new tests of the readings between
  operations: a block asked and approved while a reading of the executor is held; ticks while a
  reading of each host is under way add none; a reading asked before a freeze was carried out,
  which would write it lost; one asked before a revert, which would thaw the unit again; one
  answered before an administrator's reading found the executor unreachable, which would tell it
  readable again; and one held as of the time the executor answered it, which would write ended a
  freeze lost before. Each failed with the part of the change it covers taken out. tsc --noEmit
  and biome check: no error. The broker's executable built; the site built, its 3321 links
  checked.
result: pass
evidence: the outputs of the runs.
limitations: The whole suite was not run; the change is in the broker alone.
```

## M. The shadow of a freeze

The broker takes an automatic policy of a freeze in the approval mode's shadow alone: it evaluates
each request as an automatic mode would, writes the result before the request is shown, and freezes
nothing. A first build read the executor for the evaluation within the broker's queue, as an
approval reads it; the change this section records reads it between two turns of the request,
apart from the queue, and rests the second turn on that reading only when no call of the broker's
to the executor, revert or stop followed it. K3 was run with a freeze asked before each step, with
both builds in turn, on a new VM set up as K's, then the nominal shadow on the same VM, and the
rules file again on a second VM. The policy's shadow of freezes:

```json
{
  "shadow": true,
  "detections": { "falco-vm01": ["Miner started from a writable directory"] },
  "minSeverity": "critical",
  "maxEventAgeSeconds": 60,
  "maxSeconds": 300,
  "maxActive": 1,
  "perHour": 3,
  "allowedUnits": ["work-e.service"],
  "breaker": { "maxRequests": 50, "windowSeconds": 600, "maxFailures": 1 }
}
```

```yaml
test: M1
commit: e6beb50, with the first build of the shadow of freezes, which reads within the queue
environment: >
  As K3, the policy with the shadow above: no freeze in force, the executor stopped from T0 for 145
  seconds; a freeze asked at T0+2 s, T0+57 s and T0+112 s, of work-a, work-b and work-c on the
  pool's port, then a pending block approved and a block asked 3 seconds after each
expected: No operation of a block waits for the evaluation of a freeze.
observed: >
  Each freeze's request held the queue while it read the executor, and was answered pending after
  30.0 seconds, its evaluation declined `executor`. The approvals behind it were answered in 27.3,
  27.4 and 27.4 seconds, and the requests in 27.1, 27.2 and 27.2, past the 10 seconds the daemon
  waits.
metrics:
  block_approval_wait_ms: [27342, 27359, 27397]
  block_request_answer_ms: [27116, 27166, 27170]
  freeze_request_answer_ms: [30044, 30036, 30040]
result: fail
evidence: >
  Journal: each freeze requested and evaluated at 23:49:35.434, 23:50:30.488 and 23:51:25.583, each
  block approved within 35 ms after it. Broker: "the broker approves no freeze: the executor cannot
  be read back: the executor did not answer in 30 seconds" at 23:49:35.435.
limitations: The build is not kept; M2 is the same run with the one that is.
```

```yaml
test: M2
commit: e6beb50, with the change this section records
environment: As M1, on the same VM, the broker and the executor restarted on the build kept.
expected: >
  No operation of a block waits for the evaluation of a freeze; each freeze's request is answered
  once the executor is read, its evaluation declined `executor` while it cannot be.
observed: >
  The approvals were answered in 73, 72 and 66 ms, and the requests in 15, 13 and 14 ms, as at L1.
  The freezes' requests were answered pending after 30.0, 28.3 and 30.0 seconds, the second sooner
  as the reading between operations it joined had begun before it was asked; each evaluation was
  declined `executor`.
metrics:
  block_approval_wait_ms: [73, 72, 66]
  block_request_answer_ms: [15, 13, 14]
  freeze_request_answer_ms: [30042, 28284, 30034]
result: pass
evidence: >
  Journal: blocks approved 23:51:38.000, 23:52:33.041 and 23:53:28.077, each applied within 9 ms;
  freezes requested and evaluated 23:52:05.200, 23:52:58.542 and 23:53:55.325.
limitations: >
  While the executor does not answer, the request of a freeze in a shadow is answered once its
  reading gives up, up to 30 seconds, past the 10 seconds the daemon waits: the daemon sends it
  once more, and follows it once it reads it pending. The broker's documentation says so.
```

```yaml
test: M3
commit: e6beb50, with the change this section records
environment: >
  The VM of M1. The runbook's rules file with `Miner started from a writable directory`, its
  condition then holding `evt.dir = <`; work-e started from a copy of bash in /var/tmp, with
  `--url=stratum+tcp://127.0.0.1:3333` among its arguments, given the type bin_t once SELinux
  refused the first start
expected: >
  Falco loads the rule; it matches a program of /tmp, /var/tmp or /dev/shm with a pool's address
  in its arguments, and nothing else.
observed: >
  falco -V loaded the file, and warned that `evt.dir = <` is always true since Falco 0.45 drops
  enter events. SELinux refused the first start: "Failed at step EXEC spawning /var/tmp/m-miner:
  Permission denied", the file being of type user_tmp_t. Given bin_t, work-e started, and Falco
  raised one alert of its main process, of /var/tmp/m-miner in work-e's control group, and one of a
  program of /var/tmp run with a `stratum+ssl://` address. The same arguments to a program of
  /usr/bin or /usr/local/bin, and a program of /var/tmp without them, raised none. The shim did not
  attest the alert of work-e's start: "work-e.service changed state at 1796860482912425000, too late
  for the alert at 1796860482928688050", 16 ms apart.
result: pass
evidence: Falco's alerts, the shim's answer and work-e's log.
limitations: >
  A miner that is a unit's own process, matched at the unit's start, is not attested, as for any
  alert within tens of milliseconds of a unit's change: the rule is for a miner a workload starts.
```

```yaml
test: M4
commit: e6beb50, with the change this section records
environment: >
  The VM of M1, the build of M2. work-e's workload starts the program of M3 as a child of its own
  each time a file appears, as a compromised workload would; freezes asked on its alerts, and one on
  the pool's port of work-d
expected: >
  The request resting on the miner's rule is evaluated eligible, and no administrator is shown the
  evaluation before the decision; the others are declined, each with its reason; `shadow` reports
  the freezes apart, with their units; a restart keeps the report.
observed: >
  The first freeze of work-e was evaluated `policy-satisfied`, and answered pending in 25 ms;
  `pending` and `pending --json` showed nothing of the evaluation. Denied, it was counted "eligible,
  and denied", with its unit. A second of work-e was declined `renewal`, the unit having had a
  freeze the shadow held eligible within the day; one of 600 seconds, `seconds`. The freeze of
  work-d on the pool's port was declined `detection`; approved, frozen and reverted, it was counted
  "declined, and approved". `shadow` printed "policy sha256:b73777d8… of systemd.freeze_unit, in
  force", each divergence with its unit, and, after the last, 9 agreed, 1 eligible and denied, 1
  declined and approved; its breaker did not trip. `status` said "modes: firewall.block_ip
  approval, systemd.freeze_unit shadow", nothing approved automatically. After a restart of the
  broker, `shadow --json` was the same.
result: pass
evidence: >
  Journal: `shadow-evaluated` of da29f1d9 eligible, policy-satisfied, at 23:55:43.477, then
  `denied`; of c8faca2c `renewal`; of dff90c69 `seconds`; of 5cfc333d `detection`, then approved and
  reverted.
limitations: none
```

```yaml
test: M5
commit: e6beb50, with the change this section records
environment: >
  A new VM, set up as M1's, with the runbook's rules file as it now reads, with no `evt.dir`; the
  workload and the shadow of M4
expected: >
  Falco loads the file with no warning; the miner is matched, attested and evaluated eligible.
observed: >
  falco -V: successful, no error, no warning. One alert, of /var/tmp/m-miner in work-e's control
  group; none for the two programs that do not match. The shim attested it; the request was
  answered pending in 26 ms, and evaluated `policy-satisfied`.
result: pass
evidence: Falco's load result, its alerts and the journal.
limitations: none
```

```yaml
test: M6
commit: e6beb50, with the change this section records
environment: the development host
expected: >
  Everything passes, and each new test fails without the part of the change it covers.
observed: >
  bun test tests/response: 581 pass, 0 fail. Among the new tests: the shadow of a freeze and its
  reasons; the breaker of each action's shadow tripped apart from the other's; the failures in a
  row of automatic blocks kept across a rearm of the shadow's breakers alone, and across a restart;
  a block asked while a freeze's evaluation reads the executor; a reading asked before a freeze was
  carried out, which would write it lost; the stop between the two turns of a request; a request
  sent again between them. Each failed with the part of the change it covers taken out. tsc
  --noEmit and biome check: no error. The broker's executable built; the site built, its 3323
  links checked.
result: pass
evidence: the outputs of the runs.
limitations: The whole suite was not run; the change is in the broker alone.
```

```yaml
test: M7
commit: 60acce0, with the change this section records
environment: the development host
expected: >
  At most 16 requests wait at once for a reading of the executor between their turns, whether or
  not their client still waits for the answer; one more is refused `busy`, and blocks are taken
  meanwhile; a reading that fails, as one the executor answers too late, lets them go; a request
  that waited is not refused for the room the operations of clients took since.
observed: >
  Before the change, the requests between their turns held no place among the operations waiting:
  the client socket's connections bounded them, 32, each held until its answer, a connection its
  client closed included, so that freezes an executor slow to answer held could take every
  connection of the blocks. bun test tests/response: 584 pass, 0 fail. Among the new tests: 16
  requests held between their turns by a reading, none awaited, and a 17th refused `busy` while a
  block is taken; the reading failed, the 16 answered and a new request taken; a second turn queued
  behind 64 operations of clients; a connection its client closed keeps its place until its answer.
  Each failed with the part of the change it covers taken out, and the last with a socket that
  frees the place when the client closes. tsc --noEmit and biome check: no error.
result: pass
evidence: the outputs of the runs.
limitations: The whole suite was not run; the change is in the broker alone.
```

## P. The target of a freeze's shadow, and its isolation

The second turn of a freeze's request in a shadow now reads the unit and the process again, for the
evaluation alone: one that ended, restarted or cannot be read since the first turn is declined
`target`, and the request waits for an administrator as it would with no evaluation. M2 was run
again on that broker, then the target was changed between the two turns, and the requests between
their turns were saturated on one observation, on a new VM set up as M1's, with the shadow of M's
policy, its `maxEventAgeSeconds` 300. The network harnesses ran again on two more VMs.

```yaml
test: P1
commit: 8d29571, with the change this section records
environment: >
  A new VM set up as M1's, as M2: no freeze in force, the executor stopped from T0 for 145 seconds;
  a freeze asked at T0+2 s, T0+57 s and T0+112 s, of work-a, work-b and work-c on the pool's port,
  then a pending block approved and a block asked 3 seconds after each
expected: As at M2.
observed: >
  The approvals were answered in 68, 63 and 67 ms, and the requests in 14 ms each. The freezes'
  requests were answered pending after 30.1, 28.7 and 30.0 seconds, each evaluation declined
  `executor`. A first run, on another VM, gave the same within 16 ms; its journal was printed
  without the reasons of the evaluations, and the group was run again.
metrics:
  block_approval_wait_ms: [68, 63, 67]
  block_request_answer_ms: [14, 14, 14]
  freeze_request_answer_ms: [30067, 28651, 30026]
result: pass
evidence: >
  Journal: blocks approved 11:51:43.487, 11:52:38.534 and 11:53:33.579, each applied within 12 ms;
  freezes requested and evaluated `executor` 11:52:10.737, 11:53:04.406 and 11:54:00.848.
limitations: As at M2.
```

```yaml
test: P2
commit: 8d29571, with the change this section records
environment: >
  The VM of P1. work-e's workload starts the miner of M4, whose alert the shim attests; the executor
  stopped, a freeze of work-e asked on that alert, the miner killed 3 seconds later, the executor
  continued 2 seconds after that
expected: >
  The request is answered pending, its evaluation declined `target`; an administrator's approval is
  refused; nothing is frozen.
observed: >
  The request was answered pending after 5.1 seconds, once the executor was read; its evaluation was
  written not eligible, `target`. The approval was refused `ineligible`: "its target refuses it
  now: it is not eligible: the process observed ended". It was then denied.
result: pass
evidence: >
  Journal: `requested` and `shadow-evaluated` of dcc3b7a4, `target`, at 11:54:09.394, then
  `denied`; the broker's log of the refused approval.
limitations: none
```

```yaml
test: P3
commit: 8d29571, with the change this section records
environment: >
  As P2, work-e restarted in place of the miner killed: its invocation changed, and the restart
  ended the miner with the unit's other processes
expected: As P2.
observed: >
  The request was answered pending after 5.1 seconds, its evaluation `target`. The approval was
  refused `ineligible`: "the process observed ended; the unit runs another invocation than the one
  the sensor observed".
result: pass
evidence: >
  Journal: `requested` and `shadow-evaluated` of c4f3fc0b, `target`, at 11:54:14.967, then
  `denied`.
limitations: none
```

```yaml
test: P4
commit: 8d29571, with the change this section records
environment: >
  The VM of P1. One attested alert of a miner of work-e; 17 requests of a freeze resting on it, each
  with an id of its own, sent at once while the executor was stopped; a block asked 2 seconds later;
  the executor continued after 30.3 seconds; then a freeze of another miner
expected: >
  At most 16 requests wait between their turns, and one more is refused `busy`; the block is
  answered as with none waiting; once the reading gives up, one request is taken and the others are
  refused `consumed`, with no entry; a freeze asked afterwards is evaluated.
observed: >
  One request was refused `busy`, the broker logging "16 requests wait already for a reading of
  their host". The block was answered pending in 16 ms. When the reading gave up, one request was
  answered pending after 30.07 seconds, its evaluation `executor`, and the 15 others were refused
  `consumed` by 30.14 seconds. The journal holds one `requested` resting on the observation. The
  freeze asked once the executor continued was answered pending in 25 ms, and evaluated
  `policy-satisfied`.
metrics:
  block_request_answer_ms: 16
  taken_request_answer_ms: 30072
  answers: { pending: 1, consumed: 15, busy: 1 }
result: pass
evidence: The answers of the 17 requests, the broker's log and the journal.
limitations: none
```

```yaml
test: P5
commit: 8d29571, with the change this section records
environment: >
  Two new VMs of the same image, as at H2 and H3: the harness of H2 on the first, the five of H3 in
  order on the second.
expected: The same outputs as at L4, but for the changes made since.
observed: >
  The harness of H2 and the second, third and fifth of H3 gave the same normalized output as at
  L4, the fifth once the times and process ids of the log lines it quotes are taken out. The fourth
  gave the same output as at H3: the two places where L4 differed, the order of two requests sent at
  once and the reading that removed a block the stop could not read back, vary with the timing. The
  first differs on 2 lines: `shadow` names the action of the policy it reports, "policy <h0> of
  firewall.block_ip, in force", as M's change made it.
result: pass
evidence: the six outputs, normalized, and their diffs against those of H3 and L4.
limitations: none
```

```yaml
test: P6
commit: 8d29571, with the change this section records
environment: the development host
expected: >
  Everything passes, and each new test fails without the part of the change it covers.
observed: >
  bun test tests/response tests/evals: 605 pass, 0 fail. Among the new tests of the broker: a
  freeze's process ended, and its unit restarted, between the two turns, each evaluation declined
  `target`, the request left pending and its approval refused, the journal taken by a broker
  restarted on it; a trip and a rearm between the turns, each evaluation on the breaker as it holds
  at the second turn; two requests on one observation between their turns, the second refused
  `consumed`; requests whose text asks for the automatic mode, claims an administrator's approval,
  names a unit other than the attested one, or raises the severity, none frozen; automatic blocks
  approved as they would be while the shadow of freezes trips on volume, counts its own hour, cannot
  read the executor, and across a restart. Each failed with the part of the change it covers taken
  out: the second reading of the target, the reason among those the journal takes, the check of
  the observation at the second turn, the breaker tripped by the shadow's volume alone. The test of
  the breaker between the turns pins what the second turn did already. One run of nine, while a VM
  started, counted 600 tests and 1 failure, not identified: its output was cut; the eight others
  passed whole. tsc --noEmit and biome check: no error. The broker's executable built; the site
  built, its 3323 links checked.
result: pass
evidence: the outputs of the runs.
limitations: The whole suite was not run; the change is in the broker and the evaluations.
```

## Not covered

- The automatic mode for freezes: the broker has none.
- The quality of the model's decisions: see
  [the validation of the decisions](process-response-shadow.md).
- The shadow of blocks, beyond the regression harnesses of H3 and L4; new actions and new sensors:
  out of the scope of this validation.
- A hostile local user who kills the processes of a frozen unit: not tested here. The eligibility
  checks refuse units with a restart setting for that reason.
