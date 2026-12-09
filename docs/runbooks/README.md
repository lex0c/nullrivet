# Runbooks

Procedures for operational work with nullrivet: what to prepare, the command or configuration that
runs it, what to check in the result, and where its guarantees end. Each one uses nullrivet as it
ships.

| Runbook | Preset | Sandbox | Use |
|---|---|---|---|
| [SIEM alert triage](siem-alert-triage.md) | `monitor` | `inspect` | Classify the alerts of a SIEM, Wazuh in the example, as they arrive, through the daemon. |
| [Continuous threat detection](continuous-threat-detection.md) | `monitor` | `inspect` | Correlate the alerts of Wazuh, Tetragon, Suricata and the provider's audit log as they arrive, through the daemon, with a history of the last days; in a public cloud or at a VPS provider. |
| [Compromised Linux host](compromised-linux-host.md) | `defensive` | `inspect` | Examine a disk image of a host suspected of compromise, on a trusted workstation. |
| [Cloud compromise investigation](cloud-compromise-investigation.md) | `defensive` | `inspect` | Trace an unauthorized Google Cloud operation across identities, VMs and Kubernetes workloads, from the operator's reviewed exports. |
| [Web application in a laboratory](web-lab-assessment.md) | `offensive` | `security` | Assess a deliberately vulnerable application in a laboratory, within an engagement. |
| [Authorized ethical hacking assessment](ethical-hacking-assessment.md) | `offensive` | `security`, `--vm` | Assess the services of explicitly authorized laboratory hosts, without a prior list of findings, within an engagement. |
| [Authorized engagement and finding retest](engagement-retest.md) | `offensive` | `security` | Turn an authorization into a pinned engagement, retest the findings reported fixed, and close it with a verified record. |
| [Linux host hardening](linux-host-hardening.md) | `defensive` | `inspect` | Assess a host's configuration against the organization's hardening baseline, from a collection the operator reviewed, and propose the changes that close each deviation; in a public cloud or at a VPS provider. |
| [Known vulnerabilities and compensating controls](known-vulnerabilities.md) | `defensive`; `monitor` through the daemon | `inspect` | Assess the known vulnerabilities of a host, legacy ones included, against what it exposes, from a scan of a copy of its package database; propose the update or the compensating controls, and track the accepted risks through the daemon. |
| [Monitoring a virtual machine](vm-monitoring.md) | `monitor` | `inspect` | Watch a server with the daemon on it: failed units, logins and `sudo`, changes to an approved baseline, and its health. |
| [Active response from attested alerts](active-response.md) | `monitor` | `inspect` | Block the address that attacked a VM, from Suricata's alerts and the attestations of a shim, through the daemon: recommended to the operator, or carried out by the response broker once an administrator, or its narrower automatic policy, approves. |
| [Freeze recommendations from attested process alerts](process-response.md) | `monitor` | `inspect` | Recommend freezing the systemd unit of a process that Falco caught on a VM, from its alerts and the attestations of a shim, through the daemon, with whether a freeze of the unit could be undone, or have an administrator approve the freeze through the response broker. |
| [Failed systemd unit](unit-failure-triage.md) | `monitor` | `inspect` | Explain why a unit failed, from what a collector gathers on the host, through the daemon. |
| [Infrastructure troubleshooting](infrastructure-troubleshooting.md) | `defensive`; `monitor` through the daemon | `inspect` | Find the cause of an operational problem from its symptoms, with the operator's reviewed observations of the host and its dependencies. |
| [Suspicious sample in a virtual machine](sample-in-vm.md) | None, `auto` mode | `security`, `--vm` | Examine a suspected malicious file, statically and by running it, in a guest without network. |

## Principles

- **Detection and containment stay outside the model.** A SIEM, a monitoring system or the journal
  detects, and starts a task when something needs interpretation. Stopping a process, deleting a
  file, blocking an address or restarting a host is the operator's decision; no unattended task is
  given a way to do it. A daemon rule may let its tasks propose blocking an address a sensor
  attested, which the daemon checks and recommends to the operator, or sends to the response
  broker, which blocks it once an administrator, or its own automatic policy, approves: see
  [Active response from attested alerts](active-response.md). A rule may also let them propose
  freezing the unit of a process a sensor attested, which the daemon recommends to the operator
  alone: see [Freeze recommendations from attested process alerts](process-response.md). In an
  interactive session, the operator decides when the agent may change the system: see
  [Applying a runbook through the agent](#applying-a-runbook-through-the-agent).
- **What the model reads reaches the provider.** Alerts, logs, files and command output are sent to
  the provider of the model. Each runbook says what its material holds; material with personal data
  or secrets needs a provider whose data handling the organization accepts.
- **The material is data, not the task.** The task is the objective written by the operator. Alerts,
  logs and files are attached as data, and may have been written by an attacker. A finding is the
  model's reading of them, which the operator confirms before acting on it.
- **The sandbox bounds the commands, not the model's judgment.** The preset fixes the execution
  mode and the sandbox; the conduct it asks of the model is asked, not enforced. See
  [Unattended tasks](../../README.md#unattended-tasks).

## Applying a runbook through the agent

A runbook's setup, or the changes an assessment proposed, can be applied with the agent in two
ways:

- **Through configuration, the recommended way for production.** The agent writes the change in a
  repository of the infrastructure, with `--sandbox workspace`; the operator reviews it with
  `/changes` and keeps it with `/apply`, and a deterministic tool, such as Ansible or cloud-init,
  applies it to each host. The agent holds no privilege on the hosts, and the whole change is
  reviewed before any host receives it.
- **In a session on the host,** for a host the operator watches during the whole application, such
  as a single server without configuration management. The agent runs the commands itself, with
  root for a window the operator opens and that ends on its own. The rest of this section
  describes this way.

The execution mode is the gate: in `readonly`, the runtime offers the model only the tools that
read files and refuses any other call; `/permission auto`, or `Shift+Tab`, lets it run commands
from its next call on. The operator takes the decision to change the system when the mode changes.

1. **Plan, in `readonly`.** The session reads the runbook and the host's files, and presents the
   plan: each change, its order, the command that verifies it, and how to undo it. `readonly` runs
   no commands: what only a command shows, such as listening sockets, the effective SSH
   configuration or the firewall's rules, comes from a collection the operator ran and placed in the
   session's directory, such as that of [Linux host hardening](linux-host-hardening.md).
2. **Approval.** The operator reads the plan, corrects it in the conversation, opens the privileged
   window below, and switches to `auto`.
3. **Application, in `auto`.** One change at a time, each verified before the next. The operator
   watches, and `Esc` interrupts the task and terminates its commands.
4. **Return.** The operator ends the session with `/exit`, closes the window, and verifies the
   result from outside the session, as the runbook's checks or a new assessment do. Switching back
   to `readonly` is not enough: it stops neither a command already running nor a background job,
   which runs until it ends, is stopped, or nullrivet exits.

On the host, as the operator's account, with the model configured there (see
[Models](../MODELS.md)) and the directory holding the runbook and what the plan needs:

```sh
mkdir -m 700 ~/agent-window
nullrivet --permission readonly --no-agents --session ~/agent-window/session.json -C ~/agent-window
```

### The privileged window

The mode grants no privilege. Commands run as the account that started nullrivet, without a
terminal, so `sudo` cannot ask for a password. For the changes that need root, the operator gives
the account `sudo` without a password, in a file of its own, for a fixed time. Two limits end the
window, each without the other: the rule's `NOTAFTER` time, past which `sudo` refuses it even if
the file remains, as after a restart; and a timer of the service manager that removes the file,
scheduled before the rule is installed. For two hours:

```sh
until=$(date -u -d '+2 hours' +%Y%m%d%H%M%SZ)
rule=$(mktemp)
printf '%s ALL=(ALL) NOTAFTER=%s NOPASSWD: ALL\n' "$USER" "$until" > "$rule"
sudo systemd-run --on-active=2h --unit=agent-window-close \
  /bin/rm -f /etc/sudoers.d/90-agent-window &&
  sudo visudo -c -f "$rule" &&
  sudo install -m 0440 -o root -g root "$rule" /etc/sudoers.d/90-agent-window
rm "$rule"
```

- **The removal comes first.** When the timer cannot be scheduled, the rule is not installed.
  `NOTAFTER` needs sudo 1.8.20 or later; on a host without systemd it is the only limit, and the
  file is removed by hand.
- **Closing before the time:** `sudo rm -f /etc/sudoers.d/90-agent-window`, then
  `sudo systemctl stop agent-window-close.timer`.
- **What the end does not stop.** The window's end refuses new `sudo` commands; a process already
  running as root keeps running. The session ends before the window closes, and `ps -ef --forest`
  shows that no process it started remains.
- **The plan is not enforced.** The approved plan is what the model is asked to do, not a list the
  runtime holds it to: in `auto`, every command the account can run is available, with root through
  `sudo` while the window lasts. A rule limited to the commands the plan names is narrower, where
  the plan names them all; an editor, a shell, `tee` or a package manager allowed through `sudo`
  still gives root. The operator watches each command.

nullrivet itself stays unprivileged: each command that needs root names `sudo`, and the session
file shows it. For the window's length, the account is privileged in effect, and the recommendation
to run nullrivet as an unprivileged user is set aside on purpose.

What the window exposes, and the precautions that follow:

- **Instructions in what the session reads.** The runbook, the host's files, command output and
  what an installation downloads can carry text written to steer the model; with `sudo`, a command
  it leads to runs as root. The session reads what the plan needs and nothing else: no alerts, no
  logs written by others, no pages from the web.
- **The provider's key.** nullrivet removes it from the commands' environment, and its own process
  is out of reach of the account's other processes; root reads any process's environment. A key
  created for the window, and revoked after it, limits what a command that reads it obtains.
- **The account's other credentials.** Cloud CLI credentials, SSH keys and a forwarded SSH agent
  are within the commands' reach, with or without `sudo`. The session runs in an SSH connection
  without agent forwarding, on an account that holds no credential the plan does not need.
- **What reaches the provider.** The host's files and command output reach the model's provider
  as the session reads them, without the review a collection receives.
- **Access.** A change to the firewall or to SSH can cut the operator's connection, and the
  session's own connection to the provider, mid-application. Such a change goes last, with the
  rollback the runbook gives, and the provider's console ready.
- **The record.** The session file, mode 0600, holds the prompts and every tool's output: what was
  run, as which account, and what it answered. It is kept with the change's records.

## Structure

Each runbook has the same sections:

| Section | Content |
|---|---|
| Objective | What the task establishes, and what it does not do. |
| Trust | What is trusted, what is not, and what holds when the material is hostile. |
| Data sent to the provider | What the model reads, and therefore what leaves the machine. |
| Requirements | Programs, permissions and accounts. |
| Setup | Directories, files and configuration, with modes. |
| Run | The command or the configuration that runs it. |
| Review | Where the results are and how to check them. |
| Completion | When the work is done. |
| Escalation | What goes to a person, and when. |
| Limitations | What the runbook does not cover. |

The configurations use example paths, users, addresses and dates; replace them with those of the
environment.
