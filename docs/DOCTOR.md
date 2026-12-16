# Doctor

`nullrivet --doctor` checks the host and the environment for a configuration, and runs no task.
It answers whether a run with the same options and variables can start, before the run, and what
each feature finds on the host.

## Guarantees

- **No request to the network, unless asked.** The model is resolved from the catalog and the
  environment, as a run resolves it before its discovery; a model outside the catalog is not
  discovered. GitHub is asked for the latest release with `--check-update` only, its one request.
  The programs run are local: `bwrap` through the start of a sandbox, `systemd-run` for the limits,
  `qemu --version`, `qemu -L help` and `ldd` on QEMU, `gh --version` and
  `gh attestation verify --help`, and, with `--check-update`, the installed executable's
  `--version`.
- **No credential in the output.** A key is told by whether it is set. An endpoint is told by its
  origin: the path and the user of a URL can hold a credential, and are not shown. A value the
  doctor refuses is not repeated either, since a variable or an option set by mistake can hold
  one, such as an endpoint with its user and password set as the model: an option, in its usage
  error, and a `NULLRIVET_*` setting are told by their name and what they must be, and a model id
  by what is wrong with it. A run's usage errors still name the value given. The id of a model
  that resolves is shown, and so are the paths of `--cwd` and `--vm-kernel`.
- **Nothing left behind.** The trial start of a sandbox binds the project read-only, as an inspect
  sandbox does, and writes only the directory of saved output, which the process removes at its
  exit, however it exits, and which a later run removes when a kill left it. The sandbox's process
  group is killed at the exit as well, so an interrupt leaves nothing running.
- **The checks a run makes.** Each check calls the function the start of a run calls: the doctor
  cannot pass what a start refuses on the same grounds. What a start does beyond those grounds,
  such as mounting the workspace overlay, is not done: the `verification` of each check tells how
  far it went. A check that cannot be made, such as a `gh` that cannot be run, is reported with
  why, and the checks after it still run.

## The configuration checked

The options and variables are read as a run reads them, and checked together as a run checks
them: `--vm` without `--sandbox security` is refused, and so is a `--sandbox` other than the
preset's with `--unattended`. A run alone needs the task and what only a task reads: `--doctor`
refuses a prompt, `--engagement`, `--engagement-sha256`, `--mcp`, `--mcp-sha256`,
`--max-mcp-calls`, `--session` and `--apply`, and is refused with `--version`, `--update`,
`--update-to`, `--verify-evidence`, `--list-models` and `--list-mcp-tools`. With `--doctor`, `--check-update` is
one of its checks, `update.latest`, and its exit codes are the doctor's. A `--sandbox security`
needs no engagement file, and an `--unattended` preset no task.

A run stops at the first `NULLRIVET_*` setting it refuses. The doctor reads every one, reports each
it refuses in `environment.settings`, and checks the rest as though those were unset. A setting
replaced by an option given, such as `NULLRIVET_EFFORT` with `--effort`, is a warning: the run with
that option does not read it. An unattended preset reads `NULLRIVET_SANDBOX` and
`NULLRIVET_PERMISSION` even with the option given, to refuse a value other than its own; with
`--unattended`, an invalid one is a failure.

A check is **required** when the configuration needs it:

- Always: the working directory, `bash` and `git` on `PATH`, and the settings of the environment.
- With a profile, from `--sandbox`, `NULLRIVET_SANDBOX` or an `--unattended` preset: Bubblewrap,
  the project, and the start of an inspect sandbox, which every profile shares; and the profile's
  own check.
- With `--vm`: the virtual machine.
- With a model, from `--model` or `NULLRIVET_MODEL`, or with `--unattended`, which cannot take its
  model from a session file: the selected model.

A missing part a required check needs is `failed`; one an unrequired check needs is
`unavailable`. A check that depends on one that did not pass is `skipped`, once, rather than failed
with the same cause. The exit code is 1 when a check failed, or a required one was skipped.

## Checks

The ids are stable: a script acts on the id and the status, not on the message.

| Id | Verification | What it does | Required |
|---|---|---|---|
| `runtime.executable` | presence | The version, the platform, and the executable: the compiled one, or Bun from source. | No |
| `runtime.user` | configuration | Warns of root, which the daemon and the virtual machine refuse. | No |
| `runtime.cwd` | presence | `--cwd`, or the directory nullrivet started in, exists and is a directory. | Yes |
| `runtime.bash`, `runtime.git` | presence | The program on `PATH`. | Yes |
| `runtime.not-dumpable` | functional | Linux: the process is not dumpable, so the commands it runs cannot read its environment, which holds the keys. A warning otherwise. | No |
| `environment.settings` | configuration | Each `NULLRIVET_*` setting a run would refuse. | When one is refused |
| `environment.permission` | configuration | Present with `ask` mode only, which nobody answers outside the interactive session: a run outside a terminal, with a prompt, piped input or `--json` is refused. A warning when the doctor itself was started so, as with `--json`; the exit code stays 0. | With `--permission ask` or `NULLRIVET_PERMISSION=ask` |
| `models.<family>` | configuration | For each provider family: whether its key is set, and the origin of its endpoint; a warning for a `NULLRIVET_<FAMILY>_BASE_URL` that is not a URL. | No |
| `models.selected` | configuration | The selected model resolves without a request: its family, its endpoint, its key, and the overrides of `--context-window` and `--max-output`. A key sent over plain HTTP to another machine is a warning. | With a model, or `--unattended` |
| `sandbox.bubblewrap` | prerequisites | Bubblewrap in a system directory owned by root, version 0.8.0 or later, on a supported architecture. | With a profile |
| `sandbox.limits` | functional | How a sandbox is limited: a scope of the user's service manager, started and read back, or only the processes, or nothing; a warning for each limit not held. | No |
| `sandbox.project` | configuration | The project a sandbox would expose from the working directory, and why it cannot be one. | With a profile |
| `sandbox.inspect` | functional | Starts an inspect sandbox as a run starts one, with the project a run would expose, and stops it. Without such a project, with an empty one, and skipped when none can be had. When the kernel refuses the user a namespace, the hint names the settings that decide it. | With a profile |
| `sandbox.workspace` | prerequisites | Bubblewrap 0.10.0 or later, for the overlays; the runtime directory; a project on a local filesystem. | With `workspace` |
| `sandbox.security` | prerequisites | The network programs, passt among them; Bubblewrap 0.10.0 or later; the limits of a cgroup; the runtime directory. | With `security` |
| `sandbox.core-scheduling` | prerequisites | Whether the security sandbox's processes get a core scheduling cookie. | No |
| `vm.host` | prerequisites | KVM, QEMU and libslirp, with the releases of their advisories and `--vm-qemu-fixed`, the guest's kernel and modules, with `--vm-kernel`, and room for the guest in the sandbox's memory once pasta's is taken out of it; a warning when the proxy's would leave too little. A warning too for what a start warns of: the fixes the operator vouches for, firmware not identified, and the processor's flaws open between the threads of a core. | With `--vm` |
| `update.executable` | configuration | Whether `--update` can replace this executable: a release's, not one of a package manager, that its user can replace. | No |
| `update.gh` | prerequisites | A `gh` on `PATH` that only root and the user can replace, 2.49 or later, with `--source-ref`. Whether it is signed in is asked of github.com, by `--update`. | No |
| `update.latest` | functional | Present with `--check-update` only. The installed version against the latest release, asked of GitHub as `--check-update` asks it: a later release is a warning, with a hint to `--update` where `update.executable` is ok, and so is no answer from GitHub, which `release` tells apart. Skipped for an executable that is not a release's, as one run from source. | No |

On macOS, the sandbox checks after `sandbox.bubblewrap` are skipped, and `vm.host` is unavailable.

## The trial start

`sandbox.inspect` starts the sandbox a run starts with `--sandbox inspect`: Bubblewrap with its
namespaces and seccomp program, under the limits `sandbox.limits` found, with the worker, which
answers once it is ready. It is then stopped. The project is the one a run from the working
directory would expose, bound read-only, with the directory of saved output beside it, as a run
binds it. When the working directory cannot be a project, as the home directory cannot, the trial
takes an empty directory in the temporary directory instead, so that the inventory still says
whether the host can start a sandbox; where that cannot be a project either, as under `/dev`, the
check is skipped. The start is bounded by the worker's ready timeout, 10 seconds, and the probe of
the limits, 5 seconds. An interrupt ends the checks there: the doctor exits with 130 and writes no
counts.

The `workspace` and `security` profiles start as the inspect one does, with more: they are skipped
when it does not start, and checked for their prerequisites when it does. Their own start, the
overlay of the workspace and the network of the security profile, is not tried. The workspace's
overlay keeps its markers in extended attributes of a tmpfs, which Linux holds from 6.6 on, and the
security profile's window needs a kernel with nftables `meta time`: neither is checked.

## Output

Without `--json`, a heading for each group, one line for each check with its status, its name and
its message, a hint under it where one is known, and the counts at the end. Paths, variables and
what programs printed are cleaned for the terminal.

With `--json`, one `doctor:check` event per check as it ends, then a `doctor:summary`, each with
the `v` schema version of the other events:

```json
{"v":1,"type":"doctor:check","id":"sandbox.inspect","status":"failed","verification":"functional","required":true,"message":"an inspect sandbox did not start: bwrap: setting up uid map: Permission denied","hint":"the kernel refused a user namespace to a user without privileges: ..."}
{"v":1,"type":"doctor:summary","ok":15,"warning":0,"unavailable":6,"failed":1,"skipped":2,"exitCode":1}
```

| Field | Meaning |
|---|---|
| `id` | The check, as in the table above. |
| `status` | `ok`, `warning`, `unavailable`, `failed` or `skipped`. |
| `verification` | `functional`, `prerequisites`, `configuration` or `presence`. |
| `required` | Whether the configuration checked needs it. |
| `message` | What it found. |
| `hint` | What to do about it, where that is known; absent otherwise. |
| `release` | `update.latest` only, once GitHub answered: `installed` and `latest`, each a version such as `1.9.0`, and `available`, true when the latest release is later. Absent when no answer came, which is the other warning of that check. |

The summary counts the checks by status, and gives the exit code: 0 when nothing the configuration
needs is missing, 1 when something is. A usage error exits with 2, as for a run.

## Not checked

- Whether a key is valid with its provider, whether a model outside the catalog exists, and its
  capabilities: a run asks the provider.
- Whether `gh` is signed in to github.com: `--update` asks it.
- Whether a later release exists, without `--check-update`.
- An engagement file, an MCP file and its servers: `--list-mcp-tools` lists the servers' tools.
- A daemon's configuration: `nullrivet --daemon <file> --check`.
