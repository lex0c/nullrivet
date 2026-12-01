# Security policy

## Reporting a vulnerability

Report a vulnerability privately, through GitHub's private vulnerability reporting: the
repository's **Security** tab, **Report a vulnerability**. Do not open a public issue or pull
request for it before a fix is released.

A report is most useful with:

- the nullrivet version or commit;
- the sandbox profile and options (`--sandbox`, `--vm`, and the entries of the engagement file
  involved);
- the host: distribution, kernel, and the versions of Bubblewrap, nftables, passt and QEMU;
- the steps that reproduce it, what you expected, and what happened.

Fixes are made on the main branch and ship in the next release.

## What counts

The sandbox is a boundary between the agent's tools and the host. Its guarantees, and what it does
not guarantee, are in [docs/SANDBOX.md](docs/SANDBOX.md). A vulnerability is a way around one of
them, for instance:

- a command of a profile that reads or writes a host path the profile does not expose;
- a connection outside the engagement's scope or window, directly or through the proxy, or a
  packet after the network was closed;
- a process started by a tool that outlives the session, or sees the host's processes;
- a provider key or another secret of the host that reaches a command;
- the host acting on a message of the worker it should have refused, or following a link the
  sandbox left;
- the ChangeSet writing outside the project, or writing what it did not show;
- an evidence log that verifies while a record or a copy it covers was changed;
- with `--vm`, a guest that reaches the host other than through the devices and exports the
  document lists.

## What does not count

- The behavior of nullrivet without a sandbox profile: the tools run with the user's privileges
  there, as the README says.
- What the documentation states as a limit or a non-goal, such as an exploit of the host's kernel
  without `--vm`, requests inside a TLS tunnel for another name the certificate covers, a
  renegotiation of TLS 1.2, or a sandbox that ends its own network by exhausting the proxy.
- What the model decides to do within what a profile allows.
