# Contributing

Contributions are made as pull requests on GitHub. This file states what a change needs before it
is reviewed. [AGENTS.md](AGENTS.md) holds the rules for code, comments, tests and documentation in
full; coding agents read it, and it applies to every contribution, whoever or whatever wrote it.

## Before you start

- **A vulnerability** is not reported in an issue or a pull request: follow
  [SECURITY.md](SECURITY.md).
- **A change of behaviour,** of a public interface or of a security boundary starts with an issue
  that describes the problem and the proposed change, so that its direction is agreed before the
  work. A fix of a clear bug, of the documentation or of a test can go directly to a pull request.
- **A fork distributed to others** takes a name and a logo of its own: see
  [TRADEMARKS.md](TRADEMARKS.md).

## Setup

- Linux or macOS, `bash` and `git`, and [Bun](https://bun.sh) 1.4.4 or newer.
- For the sandbox tests, on Linux: Bubblewrap, nftables and passt; QEMU with KVM for the virtual
  machine tests. Some also need an IPv4 address of the host, and system files owned by root, which
  a rootless container shows as another user's. Where one is missing, the tests that need it are
  skipped, and the run prints which and why. `NULLRIVET_TEST_REQUIRE_SANDBOX=1` and the other
  `NULLRIVET_TEST_REQUIRE_*` variables make a missing one a failure, as in CI.

```bash
bun install
bun test             # unit and end-to-end tests
bun run typecheck    # tsc --noEmit
bun run lint         # Biome
bun run check        # all of the above
bun run build        # standalone executable in dist/
```

Bun reads the repository's `.env` on its own. To see how nullrivet behaves without the variables
it holds, run it with `bun --no-env-file src/main.ts`.

The site in `website/` is built, and its links and what it tells search engines checked, with:

```bash
cd website && bun install && bun run build
```

## Branches

Branch from `develop`, and open the pull request against `develop`. `main` receives `develop` and
the releases. Keep a pull request to one change: a fix found along the way goes into a pull request
of its own.

## Code

- **Language.** Code, identifiers, files, tests, logs, errors, comments, commit messages and pull
  requests are written in English, in a neutral, technical register.
- **The smallest correct change.** Read the code, the tests and the interfaces the change touches
  before changing them. Working code is not refactored without a reason, and a new dependency or
  abstraction needs one, stated in the pull request.
- **Conventions.** Follow those of the code around the change. Biome formats the code: two spaces,
  lines of 100 characters at most.
- **Comments** explain a decision, a constraint or a workaround that the code does not show; they
  do not repeat the code, and they state a rule rather than cite a document.
- **Errors** name the problem, the item that failed when several were given, and the expected
  input when that helps. No secret reaches a log, an error or an event.
- **Input** from outside the process, such as files, model output, tool results, events and
  network responses, is treated as untrusted, and a failure is handled explicitly, never ignored.

## Tests

- A change of behaviour comes with tests of that behaviour, and a bug fix with a test that fails
  without the fix, where practical.
- A change to a security boundary, such as a sandbox, the tool broker, the engagement scope or the
  environment given to commands, comes with tests that try to cross it, and with tests of how it
  interacts with the layers around it.
- A test is not weakened or removed to make a change pass.
- The whole suite takes several minutes. While working, run the test files of the areas you
  changed; CI runs every test on Linux, on x86-64 and arm64, and on macOS.
- The sandbox's fuzzing tests, `tests/sandbox/fuzz.test.ts`, take a new seed on each run and name
  it in the test's name. `NULLRIVET_TEST_FUZZ_SEED` replays one; `NULLRIVET_TEST_FUZZ_CASES` sets
  how many inputs the parsers are given, and `NULLRIVET_TEST_FUZZ_SESSIONS` how many hostile
  workers the host's side of the worker's protocol meets. A weekly workflow runs them with many
  more of both. The MCP client's, `tests/mcp/fuzz.test.ts`, keep a fixed seed, which `FUZZ_SEED`
  changes.
- The virtual machine tests boot the host's own kernel in the guest. `NULLRIVET_TEST_VM_KERNEL`
  names another, as `--vm-kernel` would, whose modules must be installed under `/lib/modules`. A
  weekly workflow runs them with the current kernels of Fedora, Arch, Debian 13 and Debian 12,
  which `scripts/guest-kernel.sh` fetches from each distribution through its container.
- Another weekly workflow runs the sandbox tests on Fedora 45, Debian 13, Debian 12 and Arch, in a
  virtual machine of each one's cloud image: `scripts/distro-vm.sh` boots one on a host with KVM
  and runs a command in a copy of the repository there. The copy holds the files git tracks or would
  track, as the working tree has them, changes not committed included; what git ignores, such as
  `.env`, stays on the host, and the machine installs the dependencies itself. git does not look
  for secrets: one in a file it tracks, or in a new file it does not ignore, is copied. The tests
  expect umask 022: under the 002 Debian gives a user with a group of its own, the files they write
  are writable by the group, and refused.
- A change to the prompts, the tools' descriptions or the agent loop is also measured with the
  evaluations in [docs/EVALS.md](docs/EVALS.md), which run against real models and are not part of
  CI.

## Documentation

`README.md` and `docs/` are the engineering documentation; the site in `website/` is the user
manual, written for users rather than copied from those documents. A change to a public interface,
such as an option, an environment variable, a configuration file, an event, an exit code or a
default, updates in the same pull request the README, the matching file in `docs/` and the pages of
the site that describe it.

## Commits and pull requests

- **Commit messages** have a subject in the imperative, as "Report a rejected TLS certificate as
  such", and a body that explains the decision and its reason. No `Co-Authored-By` trailers.
- **A pull request** says what changes and why, how it was tested, and which documents it
  updates. CI runs the type check, the linter and the tests; the pull request is reviewed once
  they pass.

## License

A contribution is licensed under the [Apache License, Version 2.0](LICENSE), as section 5 of that
license states, unless the contributor says otherwise in writing. Submit only work you have the
right to license that way.
