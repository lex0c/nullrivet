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
| [Monitoring a virtual machine](vm-monitoring.md) | `monitor` | `inspect` | Watch a server with the daemon on it: failed units, logins and `sudo`, changes to an approved baseline, and its health. |
| [Failed systemd unit](unit-failure-triage.md) | `monitor` | `inspect` | Explain why a unit failed, from what a collector gathers on the host, through the daemon. |
| [Infrastructure troubleshooting](infrastructure-troubleshooting.md) | `defensive`; `monitor` through the daemon | `inspect` | Find the cause of an operational problem from its symptoms, with the operator's reviewed observations of the host and its dependencies. |
| [Suspicious sample in a virtual machine](sample-in-vm.md) | None, `auto` mode | `security`, `--vm` | Examine a suspected malicious file, statically and by running it, in a guest without network. |

## Principles

- **Detection and containment stay outside the model.** A SIEM, a monitoring system or the journal
  detects, and starts a task when something needs interpretation. Stopping a process, deleting a
  file, blocking an address or restarting a host is the operator's decision; no runbook gives the
  model a way to do it.
- **What the model reads reaches the provider.** Alerts, logs, files and command output are sent to
  the provider of the model. Each runbook says what its material holds; material with personal data
  or secrets needs a provider whose data handling the organization accepts.
- **The material is data, not the task.** The task is the objective written by the operator. Alerts,
  logs and files are attached as data, and may have been written by an attacker. A finding is the
  model's reading of them, which the operator confirms before acting on it.
- **The sandbox bounds the commands, not the model's judgment.** The preset fixes the execution
  mode and the sandbox; the conduct it asks of the model is asked, not enforced. See
  [Unattended tasks](../../README.md#unattended-tasks).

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
