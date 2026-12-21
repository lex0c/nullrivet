# Nullrivet

**Ephemeral, model-agnostic AI agent for infrastructure operations and authorized security work, in the terminal.**

Nullrivet investigates hosts, services, logs and alerts, and runs commands within limits the runtime enforces: in an interactive session, as a one-shot task in a pipeline, or unattended, in response to events, where it reports structured findings. It also reads and changes code, under the same limits.

- **Scoped security operations.** Authorized engagements enforce network destinations, ports, and time windows independently of the model, with optional verifiable, hash-chained evidence logs.
- **Autonomous investigations.** Run unattended tasks on demand, on a schedule, or in response to external events through the [daemon](#daemon), with execution limits and structured findings.
- **Isolated execution.** Optional Linux [sandbox profiles](#sandbox) provide filesystem isolation, network restrictions, resource limits, and disposable workspaces. KVM-backed virtual machines add a separate kernel boundary.
- **Enforced execution policies.** Tool permissions are enforced by the runtime, not merely described in the system prompt. Supports unrestricted `auto`, broker-enforced `readonly`, and `ask`, where each change and command waits for your approval.
- **Model-agnostic.** Supports Anthropic, OpenAI, Google, xAI, OpenRouter, and Ollama. Use cloud-hosted or local models without changing your workflow.
- **Ephemeral by design.** Conversations live in memory. No implicit database, persistent history, cache, or configuration. Session persistence and evidence collection are explicit.
- **Automation-friendly.** Interactive sessions, one-shot tasks, stdin pipelines, structured NDJSON events, and meaningful exit codes.
- **Extensible.** Supports read-only subagents, MCP servers, and directory-scoped `AGENTS.md` instructions.

> **Security boundary:** The default `auto` mode is not sandboxed. `--cwd` is a starting directory, not an access boundary. Sandboxing is opt-in and fails closed. Commands and model providers may retain their own records.

[nullrivet.com](https://nullrivet.com)

## Requirements

- Linux with glibc, or macOS: the Linux executables do not run on a distribution built on musl,
  such as Alpine
- `bash` and `git` on `PATH`
- An API key for a [supported provider](#models), or a local [Ollama](https://ollama.com) server
- [Bun](https://bun.sh) 1.4.4 or newer, to run from source

The sandboxes, and what runs in one, need Linux:

| Feature | Linux | macOS |
|---|---|---|
| Interactive session, one-shot tasks, `auto`, `readonly` and `ask`, subagents, MCP servers, sessions | Yes | Yes |
| [Sandbox profiles](#sandbox): `inspect`, `workspace`, `security` | Yes | No |
| [Unattended tasks](#unattended-tasks), which run in a sandbox | Yes | No |
| Engagements and the evidence log, with `--sandbox security` | Yes | No |
| The [daemon](#daemon) | Yes | No |
| The virtual machine, `--vm` | x86-64 with KVM | No |

## Installation

The install script downloads the executable for your platform from the
[latest release](https://github.com/lex0c/nullrivet/releases/latest) and installs it in
`~/.local/bin`:

```bash
curl -fsSL https://github.com/lex0c/nullrivet/releases/latest/download/install.sh | sh
```

Piped to `sh -s -- 1.7.0` instead of `sh`, it installs that release; without a version, it first
resolves the latest release to its version, and holds each check to it. The script installs the
executable only once every check passed, writing it next to the installed one and replacing that
by a rename, so a check that fails leaves the executable installed before as it was:

- `SHA256SUMS` finds a download that was corrupted or cut short. It comes from the same release, so
  it does not show who published the release.
- The provenance attestation names the repository, the workflow, the tag and the commit that built
  the file, signed through Sigstore with the identity of the release workflow once every test
  passed. The script verifies it with `gh attestation verify`, of the [GitHub
  CLI](https://cli.github.com), accepting it only from this repository, its release workflow and the
  tag of the version asked for, where a gh installed and signed in to github.com can: gh 2.49 or
  later, with `--source-ref`. gh is held to github.com, whatever `GH_HOST` names, and is given no
  GitHub Enterprise token. Elsewhere it says why the provenance was not verified before it runs the
  executable, installs on the checksum, and prints the command that verifies the installed
  executable. With `--require-provenance` (`sh -s -- --require-provenance`), it installs nothing
  unless the provenance is verified.
- The executable is run with `--version`, and must report the version asked for. That finds one
  that does not run on the system, such as a Linux executable on a distribution built on musl, and
  where the provenance is not verified, an executable of an earlier release served for this one
  with its own checksum.

The script does not change your `PATH`; it says so when `~/.local/bin` is not on it. Releases after
1.6.0 publish it, attested with the executables; releases up to 1.6.0 have no attestation.

Piped to `sh`, the script runs before anything checks it. To check it first, take the latest
release's tag from GitHub's redirect, download that release's script, verify its attestation for
that tag, and run it for that release; a check that fails stops the commands:

```bash
(
  set -eu
  releases=https://github.com/lex0c/nullrivet/releases
  tag=$(curl -fsS -o /dev/null -w '%{redirect_url}' "$releases/latest")
  tag=${tag##*/}
  curl -fsSLO "$releases/download/$tag/install.sh"
  gh attestation verify install.sh --repo lex0c/nullrivet \
    --signer-workflow lex0c/nullrivet/.github/workflows/release.yml \
    --source-ref "refs/tags/$tag"
  sh install.sh --require-provenance "$tag"
)
```

To install by hand, check the file in a temporary directory before installing it. The commands take
the latest release's tag from GitHub's redirect and hold the attestation to it, so an authentic
executable of another release does not pass for that one:

| Platform | File |
|---|---|
| Linux x64 | `nullrivet-linux-x64` |
| Linux arm64 | `nullrivet-linux-arm64` |
| macOS, Apple silicon | `nullrivet-darwin-arm64` |
| macOS, Intel | `nullrivet-darwin-x64` |

```bash
target=linux-x64   # or linux-arm64
(
  set -euo pipefail
  dir=$(mktemp -d)
  trap 'rm -rf "$dir"' EXIT
  cd "$dir"
  releases=https://github.com/lex0c/nullrivet/releases
  tag=$(curl -fsS -o /dev/null -w '%{redirect_url}' "$releases/latest")
  tag=${tag##*/}
  url=$releases/download/$tag
  curl -fsSLO "$url/nullrivet-$target"
  curl -fsSLO "$url/SHA256SUMS"
  grep " nullrivet-$target\$" SHA256SUMS | sha256sum --check
  gh attestation verify "nullrivet-$target" --repo lex0c/nullrivet \
    --signer-workflow lex0c/nullrivet/.github/workflows/release.yml \
    --source-ref "refs/tags/$tag"
  mkdir -p ~/.local/bin
  install -m 755 "nullrivet-$target" ~/.local/bin/.nullrivet.new
  mv -f ~/.local/bin/.nullrivet.new ~/.local/bin/nullrivet
)
```

On macOS, the target is `darwin-arm64` or `darwin-x64`, and `shasum -a 256 --check` takes the
place of `sha256sum --check`. A check that fails ends the commands before the installation, and an
executable installed before stays as it was: the new one replaces it by a rename in its directory.
Without the GitHub CLI, leave out the `gh` command: the checksum then shows only that the download
is intact. The attestation shows where the file was built, not that the code it was built from is
sound.

Each release after 1.6.0 also publishes the attestation as a Sigstore bundle,
`nullrivet.sigstore.json`. With `--bundle nullrivet.sigstore.json`, `gh attestation verify` reads it
instead of GitHub's attestation API; `--source-ref refs/tags/v<version>` holds it to the release's
tag. Other Sigstore clients, such as cosign, verify the same bundle
against the certificate identity
`https://github.com/lex0c/nullrivet/.github/workflows/release.yml@refs/tags/v<version>` and the
issuer `https://token.actions.githubusercontent.com`.

### Update

An executable installed from a release replaces itself with a later one:

```bash
nullrivet --check-update        # exit 0 when none is later, 4 when one is
nullrivet --update              # the latest release
nullrivet --update-to 1.8.0     # a given release, an earlier one included
```

`--update` and `--update-to` make the checks of the install script, and require the provenance:

- The latest release is resolved to its version first. `--update` installs nothing when it is the
  installed one, and refuses when it is older; `--update-to` installs a later or an earlier release,
  from 1.7.0, the first with an attestation.
- The executable is checked against the release's `SHA256SUMS`, its attestation is verified with
  `gh attestation verify`, from this repository, its release workflow and the release's tag, and
  it is run with `--version`, without the environment, and must report that version.
- A release is downloaded from `github.com` and GitHub's storage only, over HTTPS, with a bounded
  number of redirects, a size limit and time limits.
- The `gh` used is the first on `PATH`, among its absolute entries. It needs to be 2.49 or later,
  with `--source-ref`, and signed in to github.com, and no user other than root, the administrators
  and the one updating may be able to replace it. The file and every directory above it must belong
  to root or that user, and be writable by no one else: neither by any user nor by a group, except
  root's and, on macOS, `admin`, which Homebrew's directories belong to. A group is refused even
  when the user is its only member, as with a group per user and a umask of 002. A sticky directory,
  such as `/tmp`, is accepted. A `gh` reached through a link is run from the file the link resolves
  to, which is the one checked. `gh` is held to github.com, whatever `GH_HOST` names, and is given
  neither the providers' API keys nor a GitHub Enterprise token. Where `gh` cannot be asked, nothing
  is installed and the reason is told; `--allow-unverified` then installs on the checksum alone,
  with a warning. A provenance `gh` refuses is never installed.
- The new executable is written next to the installed one and replaces it by a rename, once every
  check passed and the installed executable is still the one read at the start: a failure, or an
  installation made meanwhile by another means, leaves it as it was. The rename is the update: what
  fails after it, such as removing the download's directory, is a warning, and the update is
  reported as done.

One update runs at a time for an executable: it takes a lock, `.nullrivet-update.lock` beside it,
which the system releases when the update ends, however it ends; another update refuses while one
holds it. An update killed or cut off by a power loss leaves its download in a
`.nullrivet-update.*` directory beside the executable, which the next update removes. It removes
such a directory only when it holds what an update writes there, the download and the marker file
an update writes first, and nothing else; any other is left in place, with a warning. An empty one,
without the marker, is removed as well: an update killed between creating it and writing the
marker leaves it so, and removing an empty directory deletes nothing.

An executable is updated by its owner, in place: one that root or another user owns, has the
setuid or setgid bit, or is in a directory its owner cannot write to is refused, with no attempt to
gain privileges. One that a package manager installed, under `/usr` (not `/usr/local`), Nix's
store, Homebrew's `Cellar` or a snap, is refused: update it with that manager. Running from source,
update the checkout.

Sessions and a daemon started before an update keep running the version they started with until
they end or are restarted. A sandbox or a network started later in such a session runs its worker
and its proxy from the new executable; the host refuses one whose protocol version is not its own,
so a change of protocol between the two releases fails the start rather than mixing them. The
daemon starts each task from the installed executable, records `daemon.restart_required` once it
sees that executable replaced, and starts no task from one of another major version or older than
its own. Restart the daemon after an update.

From source:

```bash
git clone https://github.com/lex0c/nullrivet.git
cd nullrivet
bun install
bun run build                      # dist/nullrivet, for this machine
ln -s "$PWD/src/main.ts" ~/.local/bin/nullrivet   # or run the sources through their shebang
```

The executable includes the Bun runtime. Neither it nor the sources, started through their shebang
as the link above does, load `.env` or `bunfig.toml` from the directory nullrivet runs in, so a
project cannot configure it or run code in it. Started as `bun src/main.ts` instead, Bun loads both
from the current directory, and a `bunfig.toml` can run code. Credentials come from the
environment.

### Check the host

`--doctor` checks what nullrivet needs on this host and in this environment, without running a
task and without a request to the network:

```bash
nullrivet --doctor                              # each feature, and what it finds
nullrivet --doctor --sandbox workspace          # whether a run with this profile can start
nullrivet --doctor --sandbox security --vm      # the security profile and the virtual machine
nullrivet --doctor -m anthropic/claude-sonnet-5-5
nullrivet --doctor --unattended monitor --json  # NDJSON, for a provisioning script
nullrivet --doctor --check-update               # and asks GitHub for the latest release
```

Without options, it tells what each feature finds. A feature the host lacks is `unavailable`, and
the exit code is 0 unless something every run needs is missing: `bash` or `git` on `PATH`, the
working directory, or a `NULLRIVET_*` setting a run would refuse. The options and variables a run
reads name what it needs: `--sandbox`, `NULLRIVET_SANDBOX` or the preset of `--unattended` a
profile, `--vm` the virtual machine, `--model` or `NULLRIVET_MODEL` a model, and `--unattended` a
model too, which an unattended task cannot take from a session file. What they name and is missing
is `failed`, and the exit code is 1. The options are checked together as a run checks them; a
prompt, `--engagement`, `--mcp`, `--session` and `--apply` are refused.

| Status | Meaning |
|---|---|
| `ok` | Found, or started. |
| `warning` | It works with a limitation the message tells, such as a swap the sandbox's limits do not hold. |
| `unavailable` | A feature the configuration checked does not need is missing. |
| `failed` | Something the configuration checked needs is missing. |
| `skipped` | Not checked, because what it depends on is missing; one the configuration needs counts as failed. |

Each check also says how far it went. `functional` starts what it checks: an inspect sandbox, started
and stopped, proves that the kernel lets the user create its namespaces. `prerequisites` finds what a
start needs without starting it, as for the `workspace` and `security` profiles and the virtual
machine; `configuration` reads the settings, as for the models; `presence` finds a program or a
directory. A model's provider can still refuse its key, and a profile checked only for its
prerequisites can still fail to start.

The messages name paths and the variables at fault. An endpoint is told by its origin alone,
since its path or its user can hold a credential, and a key by whether it is set. A value it
refuses, of an option or a variable, is not repeated, only what it must be: one set by mistake
can hold a credential. With `ask` mode, it warns when it was started as a run of that mode would be
refused, outside a terminal or with `--json`, and the exit code stays 0. A `security` sandbox's
engagement file, an MCP file and a daemon's configuration are not read: `nullrivet --daemon <file>
--check` checks the last. With `--check-update`, it asks GitHub for the latest release, its one
request: a later release, or no answer, is a warning, and the exit code stays 0.
[docs/DOCTOR.md](docs/DOCTOR.md) lists each check, what it calls and when it is required.

## Quick start

```bash
export OPENROUTER_API_KEY=sk-or-...   # or ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY, XAI_API_KEY, OLLAMA_API_KEY
export NULLRIVET_MODEL=openrouter/nvidia/nemotron-3-ultra-550b-a55b:free

# Start an interactive session in the current directory
nullrivet

# Ask about the current repository without letting the agent change anything
nullrivet --permission readonly "Summarize the last commits and what changed"

# Let it work: read code, edit files, run the tests
nullrivet "The test suite is failing. Find the cause, fix it, and make sure the tests pass."
```

## Usage

```
nullrivet [options] [prompt...]
```

Without a prompt, in a terminal, nullrivet starts an [interactive session](#interactive-session).
With a prompt, it runs one task and exits. Piped stdin is attached to the prompt as data, or
becomes the prompt when no argument is given:

```bash
git diff | nullrivet --permission readonly "Review this change for bugs"
journalctl -u app --since today | nullrivet --permission readonly "Why does the service restart?"
```

Piped text can carry instructions meant to mislead the agent. For a task that only reads,
`--permission readonly` keeps the agent from running commands or writing files.

Large input is reduced to its first and last lines. When stdin is not a terminal, nullrivet reads
it until end of file, so programs that start nullrivet without piping anything should pass
`</dev/null`.

### Options

| Option | Description |
|---|---|
| `-m, --model <id>` | Model as `<family>/<model>`, e.g. `openrouter/deepseek/deepseek-v4-flash`. Required unless `NULLRIVET_MODEL` is set. |
| `-e, --effort <level>` | Reasoning effort: `low`, `medium`, `high`, `xhigh`, `max`. Ignored by models without reasoning. |
| `-p, --permission <mode>` | `auto` (default), `readonly` or `ask`. `ask` needs the interactive session: a task given as an argument, on stdin or with `--json` is refused in it. An empty value is refused; an empty `NULLRIVET_PERMISSION` counts as unset. See [Execution modes](#execution-modes). |
| `--sandbox <profile>` | Run the tools in a sandbox. Linux with Bubblewrap installed in a system directory; the profile is `inspect` (Bubblewrap 0.8 or later), `workspace` or `security` (0.10 or later). An empty value is refused; an empty `NULLRIVET_SANDBOX` counts as unset. See [Sandbox](#sandbox). |
| `--engagement <file>` | With `--sandbox security`, which requires it: the engagement file, which sets what the sandbox may reach and when. |
| `--engagement-sha256 <hash>` | With `--engagement`: the SHA-256 the file must have; a file whose bytes, as they are read, have another is refused. |
| `--vm` | With `--sandbox security`: run the commands in a virtual machine with a kernel of its own, inside the same sandbox. Linux x86-64 with KVM, QEMU, and a kernel the user can read. |
| `--vm-kernel <file>` | With `--vm`: the guest's kernel, whose modules must be installed; the host's own otherwise. |
| `--vm-qemu-fixed <ids>` | With `--vm`: flaws of QEMU or of the libslirp it runs, as CVE identifiers separated by commas, whose fix the distribution's build holds though its version predates it. A QEMU released before the fix of a flaw of its 9p server, or a libslirp released before the fix of a flaw the guest reaches, is otherwise refused. |
| `--apply` | With `--sandbox workspace` and a task: apply the task's changes to the project if the task finishes. Without it, they are shown and discarded. The interactive session uses `/apply` instead. |
| `--unattended <preset>` | Run the task without a user, with the mode and sandbox of the preset: `monitor`, `defensive` or `offensive`. See [Unattended tasks](#unattended-tasks). |
| `--investigate <level>` | With `--unattended`: how the task investigates. `lines`, the default: the lines `read_file` returns are numbered; `none`: they are not. See [Unattended tasks](#unattended-tasks). |
| `--mcp <file>` | Offer the tools of the MCP servers the file allows, each with the definition it approves. With `--sandbox inspect` or `workspace`, and `--unattended monitor` or `defensive`, every server must be an HTTP one the file opts in to that sandbox, with a read tool, or the session does not start; only the read tools are offered. Refused with `--sandbox security` and `--unattended offensive`. See [MCP servers](#mcp-servers). |
| `--mcp-sha256 <hash>` | With `--mcp`: the SHA-256 the file must have; a file whose text, as it is read, has another is refused. |
| `--max-mcp-calls <n>` | With `--mcp`: the calls a session may make to its servers, all of them together; 50 with `--unattended`. A call the server never received is not counted. |
| `--list-mcp-tools` | With `--mcp`: list every tool of its servers, with its description, schema and hash, for review, and exit. |
| `-C, --cwd <dir>` | Starting directory for relative paths, commands and `AGENTS.md` lookup. It does not restrict file access. |
| `--json` | Emit agent events as NDJSON on stdout. |
| `--no-agents` | Do not load `AGENTS.md` files. |
| `--max-steps <n>` | Maximum number of model requests for the task, and for each subagent (default 200). |
| `--max-tokens <n>` | Tokens the task may spend, and each subagent apart: prompt, cache and answer of every request, summaries and requests that failed part-way included, as the `usage` events report them. No request starts unless its estimate fits, with room for a last one that writes the report. A budget held on estimates and reports, not a ceiling the provider guarantees: a request can be counted above its estimate. No limit by default. |
| `--timeout <time>` | Time limit for the task, and for each subagent from when it starts running: `90s`, `30m`, `2h`, or seconds without a unit, at most `596h`. Exit code 3 when reached. By default, no limit for the task and 30 minutes for each subagent. |
| `--session <file>` | Save the conversation to this file and continue it if the file already holds one. See [Sessions](#sessions). |
| `--context-window <n>` | Override the context window of the model chosen at start, in tokens. A model switched to with `/model` keeps its own. |
| `--max-output <n>` | Override the output token limit of the model chosen at start. A model switched to with `/model` keeps its own. |
| `--list-models` | List the models of the built-in catalog and exit. See [Models](#models). |
| `--verify-evidence <file>` | Check an evidence log of `--sandbox security` and the copies beside it, print its final hash, and exit: 0 when complete, 4 when consistent but incomplete, 1 when corrupted or when a complete log's verdict cannot be written to stdout. |
| `--expected-hash <sha256>` | With `--verify-evidence`: the final hash kept apart from the log, which the log's must be. |
| `--update` | Replace this executable with the latest release, once its checksum, its provenance and its version are checked. See [Update](#update). |
| `--update-to <version>` | The same with a given release from 1.7.0 on, an earlier one than the installed included. |
| `--check-update` | Say whether a later release exists and exit: 0 when none, 4 when one does, 1 when the check fails. With `--doctor`, one of its checks, with the doctor's exit codes. |
| `--allow-unverified` | With `--update` or `--update-to`: where `gh` cannot be asked, install on the checksum alone. A provenance `gh` refuses is never installed. |
| `--doctor` | Check the host and the environment, without a request to the network, for the configuration the other options and variables give, or for each feature without them, and exit: 0 when nothing the configuration needs is missing, 1 when something is. With `--check-update`, it also asks GitHub for the latest release. See [Check the host](#check-the-host). |
| `-h, --help` | Show help. |
| `-v, --version` | Show the version. |

### Environment

Flags take precedence over environment variables, which take precedence over the defaults.

| Variable | Description |
|---|---|
| `ANTHROPIC_API_KEY` | Credentials for `anthropic/*` models. |
| `OPENAI_API_KEY` | Credentials for `openai/*` models. |
| `GEMINI_API_KEY` | Credentials for `google/*` models. |
| `XAI_API_KEY` | Credentials for `xai/*` models. |
| `OPENROUTER_API_KEY` | Credentials for `openrouter/*` models. |
| `OLLAMA_API_KEY` | Credentials for Ollama Cloud models (a local Ollama server needs none). |
| `NULLRIVET_MODEL` | Default model id. |
| `NULLRIVET_EFFORT` | Default reasoning effort. |
| `NULLRIVET_PERMISSION` | Default execution mode. |
| `NULLRIVET_SANDBOX` | Default sandbox profile. |
| `NULLRIVET_MAX_STEPS` | Default step limit, per task and per subagent. |
| `NULLRIVET_MAX_TOKENS` | Default token limit, per task and per subagent. |
| `NULLRIVET_TIMEOUT` | Default time limit per task and per subagent (without it, 30 minutes per subagent). |
| `NULLRIVET_<FAMILY>_BASE_URL` | Endpoint of a provider family, e.g. `NULLRIVET_OPENAI_BASE_URL`. |

Provider-specific settings are listed in [docs/MODELS.md](docs/MODELS.md).

### Proxy

Requests to the model providers go through the HTTP proxy named by the standard variables, which
the Bun runtime reads when nullrivet starts:

| Variable | Description |
|---|---|
| `HTTPS_PROXY` | Proxy for `https://` endpoints, e.g. `http://user:password@proxy.example:8080`. |
| `HTTP_PROXY` | Proxy for `http://` endpoints, such as a local Ollama server. |
| `ALL_PROXY` | Proxy for `http://` endpoints too. |
| `NO_PROXY` | Comma-separated hosts reached directly, e.g. `localhost,127.0.0.1`. `no_proxy`, when set and not empty, is read instead. |

- Every provider and the model discovery use them, streaming included. Credentials in the proxy
  URL are sent to the proxy and do not appear in error messages.
- Local addresses are not excluded on their own: with `HTTP_PROXY` or `ALL_PROXY` set, requests to
  a local Ollama server go to the proxy unless `NO_PROXY` lists its host.
- Commands the agent runs without a sandbox inherit these variables with the rest of the
  environment, so tools such as `git`, `curl` and `npm` use the same proxy. In the `inspect` and
  `workspace` sandboxes, commands get no host environment and no network.
- A proxy that inspects TLS signs certificates with its own CA. Add that CA with
  `NODE_EXTRA_CA_CERTS=/path/to/ca.pem`; `NODE_TLS_REJECT_UNAUTHORIZED=0` would turn off certificate
  validation for every connection, the provider APIs included.

### Exit codes

| Code | Meaning |
|---|---|
| `0` | The task finished. With `--doctor`: nothing the configuration checked needs is missing. |
| `1` | The task failed, or could not start (provider error, unrecoverable stream error, a sandbox or an MCP server that did not start, stdin that could not be read), or its output could not be written to stdout. With `--doctor`: something the configuration checked needs is missing. |
| `2` | Invalid usage or configuration (bad flag, unknown model, missing credentials, `ask` mode outside the interactive session). |
| `3` | A limit was reached: step limit, time limit, token limit, output limit, or the conversation no longer fits the context window. |
| `4` | With `--sandbox workspace --apply`: the task finished, and some or all of its changes were not applied (a conflict with a change made on the host during the task, a refusal, or changes that could not be read); the project holds those reported as applied. With `--check-update`: a later release exists. |
| `5` | With `--sandbox workspace --apply`: applying the changes stopped part-way, on a failure or on a change made on the host during the application itself; the project holds those reported as applied. |
| `130` | Interrupted. |

In one-shot mode, `Ctrl+C` aborts the task, terminates the process group of every command it
started and exits with code 130; a second `Ctrl+C` exits immediately. A process that a command moves
to a group or session of its own, as `setsid` does, keeps running unless the command ran in a
sandbox.

## Interactive session

`nullrivet` without a prompt keeps one conversation between prompts until `/clear` or exit; to
keep it longer, see [Sessions](#sessions). Finished output stays in the terminal's scrollback, and
the status line shows the execution mode, the model, the share of the context window in use and
the tokens spent. The older part of a long conversation is summarized automatically
([context management](docs/ARCHITECTURE.md#context-management)). The interface is described in
[docs/TUI.md](docs/TUI.md).

### Keys

| Key | Action |
|---|---|
| `Enter` | Send the prompt (or run the selected command). |
| `Shift+Enter`, `Alt+Enter`, `\` then `Enter` | Insert a newline (`Shift+Enter` only in terminals that report it). |
| `Shift+Tab` | Step through the execution modes, from `auto` to `ask` to `readonly` and back to `auto`, also while a task runs; it applies from the next tool call and does not stop one already running. |
| `Esc` or `Ctrl+C` while a task runs | Interrupt the task; running commands are terminated. A second `Ctrl+C` exits if the task does not stop. |
| `Ctrl+C` on a non-empty prompt | Clear the prompt. |
| `Ctrl+C` twice on an empty prompt | Exit (code 0). With `--sandbox workspace`, the changes not applied are discarded; the first press says how many. |
| `Ctrl+D` on an empty prompt | Exit (code 0), as `/exit` does. |
| `↑`/`↓` | Recall earlier prompts and commands: `↑` from the first line of the input, then `↑`/`↓` walk the history; `↓` past the newest brings back what you were typing. |
| `Tab`, `↑`/`↓` with the command list open | Complete and choose a command. |

### Commands

| Command | Action |
|---|---|
| `/help` | List the commands and keys. |
| `/model [family/model]` | Show the model, or switch to another one for the next prompts. |
| `/effort [low\|medium\|high\|xhigh\|max\|off]` | Show or set the reasoning effort. |
| `/permission [auto\|readonly\|ask]` | Show or change the execution mode, like `Shift+Tab`; it applies from the next tool call. |
| `/approvals [revoke <n>\|clear]` | List the approvals kept for the session in `ask` mode, or revoke one or all of them. See [Ask mode](#ask-mode). |
| `/compact [focus]` | Summarize the older part of the conversation now; the focus guides the summary. |
| `/clear` | Discard the conversation and clear the screen. A session file stops being saved and keeps the cleared conversation. |
| `/instructions [reload]` | List the loaded `AGENTS.md` files, or read them again. |
| `/mcp` | With `--mcp`: list the MCP servers, whether each can still be called, and their tools with their effects. |
| `/stats` | Show the token usage since nullrivet started. |
| `/session [file\|off]` | Show the session file, start saving to a new file, or stop saving. See [Sessions](#sessions). |
| `/exit` | Exit. With `--sandbox workspace` and changes not applied, it asks first whether to apply or discard them. |
| `/changes [path]` | With `--sandbox workspace`: show what the sandbox changed, or the changes at a path. |
| `/apply` | With `--sandbox workspace`: show the changes and apply them once you type the code the question shows. |
| `/discard` | With `--sandbox workspace`: discard the changes, after the same kind of confirmation. |
| `/scope [refresh]` | With `--sandbox security`: show the engagement's scope, or resolve its names again and put the new addresses in force. |

`/model`, `/compact`, `/clear` and `/session` cannot be used while a task runs. An unknown command
is not sent; to send a prompt that starts with `/`, begin it with a space.

## Models

A model id is `<family>/<model>`: `anthropic/claude-sonnet-5-5`, `openai/gpt-5.4`,
`google/gemini-3.5-flash`, `xai/grok-4.5`, `ollama/glm-5.3`,
`openrouter/deepseek/deepseek-v4-flash`. The family is everything before the first `/`.

Capabilities come from a compiled catalog, from the provider (Anthropic, OpenRouter, Ollama) or,
with a warning, from conservative defaults. Models the provider reports without tool calling are
rejected. OpenRouter `:free` models are used like any other; their routes can be withdrawn, are
rate-limited more strictly, and some record prompts. `nullrivet --list-models` prints the catalog;
a model missing from it can still be used. Details: [docs/MODELS.md](docs/MODELS.md).

The execution mode, the sandbox and the limits hold whatever the model. The quality of an
investigation and of its findings does not: it depends on the model, its version and its reasoning
effort. Evaluate a model on representative material before relying on it unattended, and again
when any of these changes ([docs/EVALS.md](docs/EVALS.md)).

## Execution modes

| Mode | Tools offered to the model | Enforcement |
|---|---|---|
| `auto` (default) | `read_file`, `glob`, `grep`, `git`, `edit_file`, `write_file`, `bash`, `bash_background`, `bash_jobs`, `bash_kill`, `delegate` | None beyond operating system permissions. |
| `readonly` | `read_file`, `glob`, `grep`, `git`, `delegate` | The other tools are neither offered nor executed, even if the model calls them. |
| `ask` | The same as `auto` | Read tools run at once, except a read of credentials without a sandbox; every other call runs only once you approve it, in the interactive session. See [Ask mode](#ask-mode). |

`delegate` is offered only in the interactive session, and `report_finding` only to
[unattended tasks](#unattended-tasks), in every mode. The tools of [MCP servers](#mcp-servers)
follow the effect the MCP file gives them: in `readonly`, only those it classifies `read`.
Subagents always run in `readonly`, in every mode: only the main agent changes files or runs
commands, and a subagent never asks for approval.

`auto` is **not a sandbox**: commands run with your privileges, and anything the agent reads (files,
command output, `AGENTS.md`) can carry prompt injection. Run nullrivet as an unprivileged user, and
in a container or VM for risky work ([trust boundaries](docs/ARCHITECTURE.md#trust-boundaries)), or
use the [sandbox](#sandbox). `readonly` prevents changes made through nullrivet's tools, not the
reading of sensitive files, credentials included. Without a sandbox, `ask` makes each read of
credentials wait for your approval and `readonly` does not: switching from `ask` to `readonly`,
with `Shift+Tab` or by continuing a session, stops changes and lets those reads run without asking.

To make `readonly` the default, set `NULLRIVET_PERMISSION=readonly` in your shell's profile; a
session that changes files then needs `--permission auto`. The `defensive` and `offensive`
[unattended](#unattended-tasks) presets run in `auto` and refuse that variable: run them with
`NULLRIVET_PERMISSION=`, which counts as unset.

### Ask mode

`ask` offers the tools of `auto`, and holds each call of a `write` or `exec` tool, MCP tools
included, until you approve it; read tools run at once, except a read of credentials without a
sandbox (see **Credentials** below). It needs the interactive session: a task given as an argument,
on stdin or with `--json` is refused in it, with exit code 2, rather than run in another mode.

Each request is printed in full to the scrollback: the sandbox the call runs in, the directory of a
command and every line of it, each replacement of an `edit_file` call, the size of a `write_file`
content and the diff against the file it replaces, or its content when it makes a new file, the
server and arguments of an MCP call, and the file a write reaches when a link leads elsewhere. The
first 40 lines of a diff or a content are shown, and `v` shows the rest. The file is read when the
request opens, where the call runs: in a sandbox, as the sandbox sees it. A file that is binary,
not UTF-8, larger than 1 MiB, or too different to compare shows the whole content instead, and the
request says why; so does a file of credentials, such as `.env`, whose secrets it does not show.
Long lines wrap; nothing is cut short, and
each line of a command starts with `$` or `>`, so a wrapped row never passes for a line of its own.
Characters a terminal would hide or show as something else (control characters, bidirectional
controls, zero-width and unusual spaces) are shown as their code point, such as `<U+202E>`.

| Choice | Effect |
|---|---|
| Allow once | This call runs. |
| Allow this exact command (or these exact arguments) for this session | Calls of the same tool with the same arguments run without asking; for `edit_file` and `write_file`, only while the write reaches the same file. A command allowed for `bash` still asks as `bash_background`. |
| Allow edits and overwrites of this file for this session | `edit_file` and `write_file` calls on that file run without asking. The file is the one the write reaches, links followed. |
| Allow all file changes in this project for this session | `edit_file` and `write_file` calls on files in the project directory run without asking, except those that run without anyone invoking them, which still ask: files in a `.git` directory, whose hooks and configuration git runs and `git status` does not show; git hooks (`.husky/`, `.githooks/`, and without a sandbox the directory `core.hooksPath` names, in any git configuration, and the `.husky` above husky 9's `.husky/_`; when git refuses the repository, as one owned by another user, every file asks) and the configuration of pre-commit, lefthook and husky 4, and lefthook's scripts; CI workflows (GitHub, GitLab, Gitea, Forgejo, CircleCI, Buildkite, Jenkins, Azure Pipelines, Bitbucket); `.envrc`; editor tasks; development containers; and coding agents' settings, MCP servers and instructions (`.claude/`, `.cursor/`, `.gemini/`, `.mcp.json`, `.vscode/mcp.json`, `AGENTS.md`, `CLAUDE.md`, `CLAUDE.local.md`, `GEMINI.md`, `.github/copilot-instructions.md`, `.github/instructions/`), at the project's root and at the root of a git repository inside it, such as a submodule. The request says what such a file is. Without a sandbox they write to your files directly. |
| Allow every `bash_jobs` call for this session | Offered for `bash_jobs` alone, which changes nothing. `bash_kill` is approved call by call. |
| Deny, or Deny and give a reason | The call does not run. The model gets an `approval.denied` error, with your reason when you gave one, and is told not to reach the same effect another way. |

- **Deliberate answers.** The selection starts on Deny, so `Enter` alone never approves. `↑`/`↓`
  or the option's number select, and only `Enter` confirms; `Esc` denies; `Ctrl+C` interrupts the
  task, and the call does not run. Keys count only once the keyboard has been idle for 400 ms after
  the request opens, so keys typed or held as it opens answer nothing. Any other key, such as a
  letter of a prompt you go on typing, or pasted text, puts the selection back on Deny and starts
  that wait again. A terminal that closes while a request waits ends the session without running
  the call.
- **Lifetime.** Approvals live in memory, for the session that gave them. They are never saved to a
  session file, `/clear` revokes them, and they apply in `ask` mode only. They are dropped when the
  context they were given in changes: the starting directory, the project, the sandbox profile or
  the engagement's scope. `/apply` and `/discard` keep them. `/approvals` lists them with what each
  covers and how many calls ran under it; `/approvals revoke <n>` and `/approvals clear` revoke them.
- **Checks first.** The broker asks after every check that can refuse the call without you, the
  tool's check of its arguments included: a call the tool would refuse at once, such as an empty
  command or a timeout out of range, comes back to the model as `input.invalid` without asking you.
  It checks again after your answer: an approval is kept only once its call is cleared to run,
  and the scrollback says so then. Without a sandbox, the file a write reaches is resolved again
  right before it runs, links followed: if a link changed it while you answered, the call is
  refused with `approval.stale` and nothing is kept. In a sandbox, which keeps writes in its own directories
  whatever a link names, the path is compared as given.
- **Credentials.** Without a sandbox, the read tools read your own files, so `read_file` and
  `grep` ask before they read credentials: files named as such wherever they are (`.env` and its
  variants other than `.env.example`, `.env.sample` and `.env.template`, `.netrc`, `.npmrc`,
  `.pypirc`, `.git-credentials`, `.aws/credentials`, `.docker/config.json`, and keys and
  certificates such as `*.pem`, `*.key` and `id_rsa`), the directories of credentials in your home
  (`~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.azure`, `~/.config/gcloud`, `~/.config/gh`, `~/.kube`,
  `~/.password-store`, `~/.local/share/keyrings`), `/etc/shadow`, `/etc/gshadow`, the SSH host
  keys and the environment of a process in `/proc`. A path is checked as named and as the read
  reaches it, links followed; the request names the file and what it holds, since what the call
  reads goes to the model and its provider. Such a call can be allowed once, or for its exact
  arguments while they reach the same file. A `grep` of a directory leaves the files of
  credentials in it out and names them; a `grep` of one of those directories asks, and searches it
  whole once you allow it. A subagent cannot ask, and is refused them with `credentials.withheld`.
  The list names known places and is not a boundary: `git`, `glob` and the tools of MCP servers
  are not checked, and credentials kept under another name are read at once. In a sandbox, the
  profile decides which files the tools see.
- **Not a sandbox.** An approval never widens the sandbox: the call runs within its profile, and a
  write to the project of `inspect` still fails. The sandbox is the isolation boundary; `ask` is
  your authorization of each action.

> **Remembered commands may execute code modified during this session.** File permissions and
> command approvals can combine to allow execution of agent-written code: a command allowed for the
> session, such as `npm test`, runs again with the project's code as it is then, and file changes
> allowed for the session let the agent change that code without asking. Allow for the session
> only commands that do not run the project's code, or run the session in a sandbox.

### Sandbox

`--sandbox inspect` runs the tools that touch files, commands and the network in a worker process
inside [Bubblewrap](https://github.com/containers/bubblewrap), on Linux, for work on code you do
not trust, such as reviewing an unknown repository:

- The project (the repository around the working directory, or the directory itself) and the system
  directories, with the certificate authorities the system trusts, are read-only. The home directory
  and `/tmp` are temporary and empty of your files; nothing written there reaches your machine.
- No network, no host processes, no host environment: provider keys and other variables stay
  outside, and the tools see a minimal environment. The one exception is an MCP server the
  `--mcp` file opts in to the profile, which nullrivet's own process reaches; see
  [MCP servers](#mcp-servers).
- Sockets other than IP (Unix, vsock and the rest) and the kernel keyrings are out of reach, and
  processes left behind end with the session.

The execution mode still applies inside: `readonly` with `inspect` only reads. Background jobs run
inside the sandbox too, with their logs in its `/tmp`. Its resources are limited, so that a command
that exhausts them leaves your machine usable: with systemd's user manager, the sandbox runs in a
cgroup of its own, with at most 4096 processes and threads, three quarters of the memory and no
swap, and a lower CPU priority; without it, only the number of processes is limited, and a warning
says so. A sandbox that cannot start stops the session with the reason; nullrivet never falls back
to running the tools without it.

`--sandbox workspace` is the same sandbox with the project writable through an overlay: the agent
edits, builds and tests as usual, and nothing reaches the project while it works. With a task on the
command line, when the task ends, the changes are listed on stderr (files added, modified and
removed, lines changed, modes, links), with files that run without being invoked, such as `.envrc`,
CI workflows or the configuration of git hooks, marked. Without `--apply` they are then discarded; with it, they are applied if the
task finished, each file whole or not at all, and a file you changed during the task is left as you
made it and reported (exit code 4). Editing the project, or moving its directories, while the
sandbox runs or while the changes are applied is not supported: what the overlay shows of a project
that changes under it is undefined, and the application finds such edits only on the paths it
changes. `.git` is never changed. `Ctrl+C` after the task finished and before the changes are
applied discards them; once applying has started, it runs to its end. The overlay lives in your
runtime directory (`$XDG_RUNTIME_DIR`), which the profile requires on a tmpfs.

In an interactive session, `/changes` shows the changes so far, `/apply` applies them after you
type the code its question shows, and `/discard` throws them away; either one starts a new sandbox
on the project as it is then, and stops the background jobs. Exiting asks what to do with changes
not applied.

```sh
nullrivet --sandbox workspace "fix the failing test"            # shows the changes, discards them
nullrivet --sandbox workspace --apply "fix the failing test"    # applies them if the task finishes
nullrivet --sandbox workspace                                   # interactive: /changes, /apply, /discard
```

`--sandbox security --engagement <file>` is for authorized security work: the sandbox's network
reaches the destinations the engagement file authorizes, networks and host names with their ports,
within its time window, and nothing else; the kernel refuses the rest at once, and there is no DNS,
only an `/etc/hosts` with the file's names. A network that holds ranges off the public internet
leaves them out: `0.0.0.0/0` does not reach `10.0.0.0/8` nor the cloud metadata service at
`169.254.169.254`; name such a range, or a network inside it, to authorize it. The session states
the scope at the start, and the model is told it. Outside the window, commands are refused; at its
end, the network closes for good, and the running commands and jobs are stopped. The project is
writable through an overlay kept in memory, discarded at exit, and its files of credentials, such as
`.env`, `.npmrc`, `.netrc` and private keys, are hidden from the tools as empty read-only files,
though not what git holds of them; the engagement file's `project.reveal` names those the work
needs. The profile needs nftables, passt and
systemd's user manager, whose cgroup limits it requires. `/scope refresh` resolves the names again.
With `"evidence": { "dir": "./evidence" }` in the engagement file, the host records each call, its
outputs and the network's events in a hash-chained log, and gives the operator its final hash at the
end; `--verify-evidence` checks it. The evidence directory holds the findings as produced, so it is
sensitive.

With `--vm`, the commands run in a KVM guest booted from the host's own kernel, QEMU taking the
worker's place inside the same sandbox: its files, network, scope and limits stay those of the
profile, and the guest's kernel stands between the commands and the host's. It suits samples and
tools of unknown origin. On distributions that keep the kernel readable by root alone, as Ubuntu
does, make it readable or name another with `--vm-kernel`.

A minimal engagement file, `acme.json`: the networks and host names in scope with their ports, a
time window, and an evidence directory. `dir` is relative to the file.

```json
{
  "name": "ACME external test",
  "scope": { "allow": [
    { "cidr": "203.0.113.0/28", "ports": [80, 443] },
    { "host": "app.acme.example", "ports": [443] }
  ] },
  "window": { "from": "2026-11-20T09:00:00-03:00", "until": "2026-11-20T18:00:00-03:00" },
  "evidence": { "dir": "./evidence" }
}
```

Run a task against it, or open a session; `/scope refresh` resolves the names again, and the end of
the session prints the evidence log's final hash. `--verify-evidence` checks a log afterwards,
exit 0 when it is complete, 4 when consistent but incomplete, 1 when corrupted, or when complete but
the verdict cannot be written to stdout.

```sh
nullrivet --sandbox security --engagement acme.json "scan the web server in scope"
nullrivet --sandbox security --engagement acme.json --vm "analyze the sample in ./samples"
nullrivet --verify-evidence ./evidence/<utc>-<pid>.jsonl --expected-hash <final-hash>
```

The engagement file's fields and validation, and the evidence log's format and what it records, are
in [docs/SANDBOX.md](docs/SANDBOX.md).

### Unattended tasks

`--unattended <preset>` runs a task that nobody watches, started by a script, a timer or another
program. The preset fixes the execution mode and the sandbox profile:

| Preset | Mode | Sandbox | Conduct asked of the model |
|---|---|---|---|
| `monitor` | `readonly` | `inspect` | Classify what the attached material shows and report what needs attention. |
| `defensive` | `auto` | `inspect` | Investigate with local commands, without changing evidence or applying fixes. |
| `offensive` | `auto` | `security` | Validate findings against the engagement's targets only, by methods that do not harm them. |

```sh
journalctl -u ssh --since "1 hour ago" -o cat | nullrivet --json --unattended monitor "Classify the authentication events in the attached log"
nullrivet --json --unattended offensive --engagement lab.json "Re-validate the findings in findings.md"
```

- `--permission`, `--sandbox`, `NULLRIVET_PERMISSION` or `NULLRIVET_SANDBOX` naming another mode or
  profile are refused, not overridden, and so are `--apply` and `--session`. `offensive` needs an
  engagement file with a `window`: a task nobody watches is authorized only within one.
- The task is the argument, which is required; text piped on stdin is sent after it as data. An
  unattended task often reads material that anyone could have written, such as a log line, and it
  must never become the task. Piped stdin is read to its end before the task starts, so a program
  that starts the task with stdin left open and nothing to send closes it (`< /dev/null`).
- Without `--timeout`, the task gets 30 minutes, and `--max-tokens` bounds what it spends. Its last
  step, at the step limit, once four fifths of its time have passed, or when the token limit would
  leave no room for another, asks for the report and for the findings not recorded yet: it offers
  `report_finding` alone, and any other call is refused without running. A task that
  reaches that step ends at its limit, with exit code 3, even when the model answers in it: it was
  cut short, and its caller can tell.
- The system prompt says that nobody can answer or confirm, and gives the preset's conduct. That
  conduct is asked, not enforced: what is enforced is the mode and the sandbox. With `offensive`,
  the scope, the rate and the window limit where, how fast and when commands reach the targets, not
  what a command does to a target in scope; run it unattended in laboratories and disposable
  environments.
- The model records each finding with `report_finding`. With `--json`, a finding is in the
  `tool:end` event of the call, in `meta.finding`, as the tool validated it: `title`, `severity`
  (`info`, `low`, `medium`, `high`, `critical`), `category`, `summary`, `evidence`,
  `actionRequired` and `action`. The model never reads `meta` back. Without `--json`, each
  finding's severity, title and references are shown on stderr.
- The lines `read_file` returns are numbered, each preceded by its number in the file and a tab,
  so that a finding cites a line by number instead of counting it. `--investigate none` returns
  them as the file holds them. The tasks the daemon runs are numbered too; a rule has no field to
  turn it off. The default was chosen by the
  [round of numbered lines and edits](docs/validation/benchmarks.md#numbered-lines-and-edits).

### Daemon

`nullrivet --daemon <config.json>` runs unattended tasks for the events read on stdin or on a Unix
socket, one NDJSON line each, and for rules that run at an interval. It routes the events to the
rules of the configuration, gathers them into batches, starts a `--unattended` task for each batch
within a concurrency, a queue and an hourly budget of sessions and tokens, and writes a record of
each session, with its findings, on stdout and to a file. It notifies webhooks, ntfy topics and
Telegram chats of findings and failures, by routes of the configuration, and with `heartbeat` it
sends a beat to a check outside the host every minute, or at the interval it sets, and withholds
it while an input it read closed, a channel failed, the budget holds sessions back, a session
runs past every limit it holds, a rule's checks before a session are held by its filesystem, or
the file it keeps its hourly budget in across restarts cannot be written.
With `canaries`, each canary, an event a generator made through a
collector's real path, renews a check of its own when it arrives in time, so that a collector that
stops delivering, or delivers late, makes its check alert. With `telemetry`, it exports metrics of
its work, and traces of its sessions, over OTLP/HTTP to a receiver of the operator's, such as an
OpenTelemetry Collector: counts, durations and the configuration's names, never text of a task, a
model or an event; it is off without the block, and reads no `OTEL_*` variable.
[observability/](observability/) starts a Collector, Tempo and Prometheus on this host to receive
them, and Grafana with them if you want it, with dashboards of the daemons' operations, of their
use of the model, of their findings and alerts and of their sessions' traces, and Prometheus's
alerts on them, on a network with no route out of the host. `--check` validates the configuration, and `--test-notifications` sends a
test message to each channel and a test beat to the check.
[docs/systemd/](docs/systemd/) holds a unit of the user's service manager that runs it, and a
timer of the system's that tells a second check, every 5 minutes, that its unit is still active.
Run by systemd, the daemon refuses to start without `budget.file`, the file it keeps its hourly
budget in: the unit restarts it after a failure, and each start would begin the budget again.
It runs on Linux only, where its tasks' sandboxes do. See [docs/DAEMON.md](docs/DAEMON.md).

```sh
journalctl -u ssh -f -o json | jq -c --unbuffered '{source: "sshd", data: .MESSAGE}' | nullrivet --daemon daemon.json
```

## Tools

| Tool | Effect | Purpose |
|---|---|---|
| `read_file` | read | Read a text file, paged by lines. |
| `glob` | read | Find files by path pattern, leaving out files ignored by git. |
| `grep` | read | Search file contents with a regular expression. |
| `git` | read | `status`, `diff`, `log`, `show`, `blame`, with repository-configured programs disabled. |
| `edit_file` | write | Apply exact, all-or-nothing text replacements to a file. |
| `write_file` | write | Create or replace a file atomically. |
| `bash` | exec | Run a shell command non-interactively, with a timeout and output limits. |
| `bash_background` | exec | Start a command that keeps running in the background (a dev server, a watcher), with its output in a log file. |
| `bash_jobs` | exec | List background jobs, show one, or wait for it to end or become ready. |
| `bash_kill` | exec | Stop a background job and its process group. |
| `delegate` | read | Start a read-only subagent in the background on a self-contained investigation; only its report enters the conversation. |
| `report_finding` | read | Record a finding of an [unattended task](#unattended-tasks), offered only with `--unattended`. |

Building, testing and git operations that change state go through `bash`. Background jobs run
until they end, are stopped, or nullrivet exits, and the model is told when one ends or becomes
ready. A subagent starts with an empty conversation, the same model and the read tools only. It
runs in the background, up to four at once, while the main agent keeps working, and its report
reaches the model as data when it ends. Details: [docs/TOOLS.md](docs/TOOLS.md), [subagents](docs/ARCHITECTURE.md#subagents).

### MCP servers

`--mcp <file>` adds the tools of MCP servers, over stdio or Streamable HTTP, as
`mcp__<server>__<tool>`. The file names each server and the tools of it the model may call, each
with its effect and the SHA-256 of the definition you approved; `--list-mcp-tools` shows the
definitions and their hashes. A server that does not start, or a definition that changed, stops
the session before the model is asked anything.

```json
{
  "servers": {
    "github": {
      "url": "https://api.githubcopilot.com/mcp/",
      "tokenEnv": "GITHUB_MCP_TOKEN",
      "tools": { "get_issue": { "effect": "read", "sha256": "0000000000000000000000000000000000000000000000000000000000000000" } }
    }
  }
}
```

```sh
nullrivet --mcp servers.json --list-mcp-tools
nullrivet --mcp servers.json "summarize the issues labelled crash"
```

- The file is validated before anything is listed: write each `sha256` as 64 zeros at first,
  review the definitions `--list-mcp-tools` shows, then replace the zeros with their hashes. A
  session refuses a tool whose hash is not its definition's.
- Only `read` tools are offered in `readonly` mode and to subagents. The effect is your
  classification of the tool, not a property of the server: every argument is sent to the server,
  whatever the tool does with it.
- A stdio server is a program you run with your privileges, started in the directory of the file
  with an environment of its own.
- The servers are reached from the nullrivet process, outside any sandbox. With `--sandbox
  inspect` or `workspace`, every server of the file must be an HTTP one that lists that profile in
  its `"sandboxes"` and allows a `read` tool, or the session does not start; only `read` tools are
  offered, since a tool that acts would do so outside the sandbox. `--unattended monitor` and
  `defensive`, and the daemon's rules of those presets, take servers the same way, in `inspect`.
  `--mcp` is refused with `--sandbox security` and `--unattended offensive`.
- Commands do not inherit the tokens the file names, and their values, of 8 characters or more,
  are removed from the servers' results. Without a sandbox, a command that looks for them can
  still read the environment nullrivet started with; in a sandbox, commands see neither the
  tokens nor the servers.

Details: [docs/MCP.md](docs/MCP.md).

## Project instructions

The `AGENTS.md` files in a path's directory and its ancestors, up to the git repository root,
apply to it; a deeper file takes precedence, and one project's files never apply to another. Each
file reaches the model when it first applies, and always before an `edit_file` or `write_file` it
governs. Its content is
repository data: it cannot change the execution mode or override your requests. nullrivet never
edits `AGENTS.md` on its own; `--no-agents` disables loading. Details:
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#project-instructions).

## Output

Without `--json`, the answer is streamed to stdout and everything else (tool activity, warnings,
errors) goes to stderr, so `nullrivet "..." > answer.md` captures only the answer. Both have
terminal escape sequences, carriage returns and Unicode bidirectional controls removed.

When stdout can no longer be written, because its reader closed it early as `head` does or the
disk is full, the task stops as on an interrupt, its commands included, and nullrivet exits with
code 1. A code that already tells something other than success, such as 3 for a limit or 5 for
changes applied in part, is kept; so is 130 for `Ctrl+C`, which a terminal sends to the whole
pipeline, its reader included. stderr carries only diagnostics: a stderr that cannot be written
does not stop the task.

The task does not slow down for a slow reader: output whose write to stdout has not completed is
held in memory, at most the run's whole output, and nullrivet exits once every write has completed.
A pipe completes a write once its buffer holds the bytes, not once its reader has read them.

With `--sandbox workspace --apply`, the changes are applied only once every write to stdout has
completed, and are discarded when stdout is lost by then. A reader that falls behind by more than
the pipe's buffer delays the changes until it catches up; one that leaves after the buffer took the
output does not stop them. With `--json` the summary of the changes is part of that output; without
it the summary goes to stderr, which is not waited for. A stdout lost once the application has
started does not undo it.

With `--json`, stdout carries only NDJSON, one event per line, each with a `v` schema version and
`at`, the time the event was emitted, in ISO 8601 UTC with milliseconds. The date is read once, at
the start, and the times advance by the monotonic clock: a change of the date during the run moves
no event against the others, and no event is dated before the one written before it.

```bash
nullrivet --json --permission readonly "List the TODOs in src" | jq -c 'select(.type == "tool:start")'
```

```json
{"v":1,"at":"2026-12-17T12:00:00.000Z","type":"model:start","id":"m1","attempt":1}
{"v":1,"at":"2026-12-17T12:00:00.600Z","type":"model:end","id":"m1","outcome":"error","durationMs":600,"error":"server"}
{"v":1,"at":"2026-12-17T12:00:00.900Z","type":"model:start","id":"m2","attempt":2,"backoffMs":300}
```

| Event | Fields |
|---|---|
| `agent:start` | — |
| `text:delta` | `text`; separate text blocks of one response are joined by a blank line |
| `thinking:delta` | `text` |
| `tool:start` | `id`, `name`, `args`, `step` (the model request of the turn that made the call) |
| `tool:end` | `id`, `name`, `content`, `isError`, `meta`; for `edit_file` and `write_file`, `meta.diff` holds the counts of lines `added` and `removed`, without the lines themselves (see [docs/TOOLS.md](docs/TOOLS.md#edit_file)); for `report_finding`, `meta.finding` holds the finding |
| `model:start` | `id`, `attempt`, `backoffMs`: one event for each attempt of a request to the model, the summary requests included. `attempt` counts the attempts of one request from 1; a request sent again after a failure is the next attempt, with `backoffMs`, the time waited after the attempt it repeats |
| `model:end` | `id`, `outcome` (`success`, `error`, `cancelled` for an attempt stopped before its end by an interrupt or a limit), `durationMs`, `firstTokenMs` (to the first text, reasoning or tool call of the response), and for an `error` its class in `error`: `rate_limit`, `server`, `client` (HTTP 429, 5xx, another 4xx), `network`, `stall`, `context_overflow`, `stale_reasoning`, `stream` (an error the provider reported in the response, or a response that ended before the model finished) or `other`; never the provider's message |
| `usage` | `input`, `output`, `cacheRead`, `cacheWrite` (tokens of one model request, also of one that failed part-way, as far as the provider reported them); `id`, the request whose tokens these are, as its `model:start` named it; `compaction: true` for a summary request; `estimated: true` under `--max-tokens` for a request the provider answered without reporting its usage, counted at its estimated prompt and its whole output limit, and for the rest of the output limit of a response or a summary cut after part of its usage was reported, in a second event with the same `id` |
| `context:compact:start` | `reason` (`auto`, `manual`, `overflow`) |
| `context:compact` | `reason`, `strategy` (`llm`, `fallback`), `before`, `after` (estimated tokens) |
| `notice` | `text`: a runtime note added for the model, such as a background job that ended |
| `info` | `message`: a fact the operator is told, such as the scope of an engagement at the start or the end of its window; `code` as for `warning` |
| `warning` | `message`; `code` on the notices that tell, as it happens, that the network of a `security` sandbox stopped (`network.stopped`), that its window ended (`window.ended`) or that its evidence log cannot be written (`evidence.failed`) |
| `error` | `message`; `code` when the cause is known: `sandbox.lost` when the tool sandbox stopped during the task, and the causes of a task that did not start (below) |
| `evidence` | The evidence log of a `security` sandbox: `state` `opened` with its `path`, once it is opened and before the sandbox runs anything; then `closed` with `path`, `entries`, `hash` (the final hash, as in the closing message) and `failure` when the log stopped early, also when the sandbox did not start. A process killed gives only `opened`. |
| `changes:preview`, then `changes:discarded`, `changes:applied` or `changes:failed` | With `--sandbox workspace` and a task, when it ends: the changes, with line counts and no file content; then `reason` and `count` of discarded changes (`not-requested` without `--apply`, `task-not-done` when the task did not end with `done`, `interrupted` or `output-lost` when the task ended with `done` under `--apply` and an interrupt or a stdout that could no longer be written came before the application), the lists `applied` and `notApplied` and where the application `stopped`, or the `message` of a failure. See [docs/SANDBOX.md](docs/SANDBOX.md#the-workspace-changeset). |
| `agent:end` | `reason` (`done`, `aborted`, `error`, `budget`), `message`; `limit` when the reason is `budget`: `steps`, `time`, `tokens`, `output` or `context` |

Configuration errors found before the task starts, such as an unknown model or missing
credentials, are reported as an `error` event as well, with a `code`: `usage` (no prompt, a
working directory that does not exist), `model` (no model, an unknown one, missing credentials),
`session` (a session file that cannot be used), `sandbox.start` (a sandbox that could not start),
`mcp.config` (an MCP file, or a tool definition other than the approved one), `mcp.start` (an MCP
server that could not start), `stdin` (piped input that could not be read) or `aborted`. Invalid
options are reported on stderr, and with `--json` also as an `error` event with the code `usage`.

## Sessions

The conversation is kept only in memory unless you name a session file:

```bash
nullrivet --session work.json                # interactive; continues work.json if it exists
nullrivet --session ci.json "Run the tests and list the failures"
nullrivet --session ci.json "Fix the first failure"   # same conversation, next step
```

- The file is written atomically after each step, compaction and task, and when you leave the
  interactive session; a crash loses at most the step in progress.
- Continuing uses the session's last model and effort unless the invocation sets them. The execution
  mode and the sandbox always come from the invocation: pass `--permission readonly` (or `ask`) or
  `--sandbox inspect` again to keep them. Continuing in a looser mode, in the order `readonly`,
  `ask`, `auto`, or without the sandbox prints a warning. That order ranks what a task can change,
  not what it can read: continuing an `ask` session in `readonly` prints none, though without a
  sandbox its reads of credentials then run without asking. Approvals given in `ask` mode are never
  saved: a continued session starts with none.
- `/session <file>` saves to a new file from then on, and the previous file keeps the conversation
  so far; `/session off` stops saving; `/session` shows the state. `/clear` stops saving too.
- The file also keeps the prompt history, one-shot prompts included, so `↑` recalls them when the
  session continues.
- A file changed by something else while nullrivet runs is no longer written, with a warning, and
  neither is a session that grows past 64 MiB, the largest file that can be continued: the file
  keeps the last state that fit.

The file holds your prompts and the tools' output, which can include secrets, and is created
readable by you only (mode 0600); keep it out of repositories. Its history carries the authority
of your own messages, so continue only sessions you created: a file that belongs to another user, or
that its group or others can write, is refused, and so are a symbolic link and an invalid file, left
untouched. A one-shot run that continues a session says so, with the number of earlier messages. Details: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#sessions).

## Development

```bash
bun install
bun test             # unit and end-to-end tests
bun run typecheck    # tsc --noEmit
bun run lint         # Biome
bun run check        # all of the above
bun run build        # standalone executable in dist/
bun run start --model <id> "<prompt>"   # the sources, with the repository's .env
```

The end-to-end tests run the CLI against a local stand-in for the Ollama API;
`NULLRIVET_EXECUTABLE=dist/nullrivet bun test tests/e2e` runs them against the compiled executable,
as CI does. Evaluations against real models: [docs/EVALS.md](docs/EVALS.md). Branches, tests,
documentation and commits of a contribution: [CONTRIBUTING.md](CONTRIBUTING.md).

## Documentation

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): modules, the agent loop, retries, context limits,
  project instructions, trust boundaries, subagents, sessions, events.
- [docs/TOOLS.md](docs/TOOLS.md): each tool's parameters, limits and safety measures.
- [docs/MODELS.md](docs/MODELS.md): model resolution, the catalog, discovery and provider settings.
- [docs/TUI.md](docs/TUI.md): the interactive interface: rendering, streaming Markdown, keys.
- [docs/EVALS.md](docs/EVALS.md): evaluations against real models.
- [docs/SANDBOX.md](docs/SANDBOX.md): the `inspect`, `workspace` and `security` sandboxes, the
  ChangeSet, the network scope of an engagement, the evidence log and the virtual machine.
- [docs/DAEMON.md](docs/DAEMON.md): the daemon: its threat model, configuration, input on stdin and
  on a socket, periodic rules, batches, budget, sessions, records, notifications and running it as
  a unit.
- [docs/TELEMETRY.md](docs/TELEMETRY.md): the daemon's metrics and traces over OTLP/HTTP: the
  configuration, each metric and attribute, the spans of a session, the bounds of the traces, what
  is never exported, the transport, its records and its failures.
- [docs/validation/opentelemetry.md](docs/validation/opentelemetry.md): the validation of the
  export against a real Collector, Tempo and Prometheus, with how to run it again.
- [docs/DOCTOR.md](docs/DOCTOR.md): `--doctor`: each check, what a configuration requires, the trial
  start of a sandbox, and the output.
- [docs/MCP.md](docs/MCP.md): MCP servers: the threat model, the file, approving definitions, the
  stdio and Streamable HTTP transports, results and their errors, credentials, the `inspect` and
  `workspace` sandboxes, unattended tasks and the daemon, and the servers verified.
- [docs/runbooks/](docs/runbooks/README.md): procedures for operational work: the monitoring of a
  virtual machine and the triage of a SIEM's alerts and of failed systemd units through the daemon,
  the troubleshooting of an infrastructure incident from its symptoms, the examination of a
  compromised host's disk image and of a suspicious sample in a virtual machine, the assessment of
  a web application and of a laboratory's hosts, and the retest of findings within an authorized
  engagement.

## License

[Apache-2.0](LICENSE). nullrivet includes code derived from
[Forja](https://github.com/lex0c/forja); see [NOTICE](NOTICE). The use of the name and the logo
is described in [TRADEMARKS.md](TRADEMARKS.md).
