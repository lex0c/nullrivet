// The seccomp program bubblewrap installs before the worker starts, inherited by every command;
// in a virtual machine the guest's init installs it again for the worker, against the guest's
// kernel. It denies with EPERM:
// - the key management calls, because the kernel keyrings are shared with the host and can hold
//   credentials such as Kerberos tickets;
// - socket() of any family but IPv4, IPv6 and netlink routing, which the network namespace
//   isolates. The others are not all isolated by it: AF_UNIX reaches a host socket inside the
//   project, since a read-only bind does not stop a connection, including to a socket created
//   after the sandbox started; AF_VSOCK can reach the hypervisor or other machines when vsock
//   namespaces are global, which is the default. A family is allowed by name, so one added to
//   the kernel later is denied.
// - socketpair() but of AF_UNIX streams and sequenced packets, whose two ends stay connected to
//   each other alone. A datagram socket of a pair sends to any socket the process reaches by its
//   name, and after a disconnect receives from them. Of another family, the kernel creates the
//   socket before it finds the family makes no pairs, loading its module first, as for socket().
// - the io_uring calls, because an io_uring operation creates a socket without the socket call,
//   which would make the rule above ineffective. Programs that use io_uring fall back to the
//   ordinary calls when it cannot be set up.
// - userfaultfd, perf_event_open and bpf: what exploits of the kernel lean on, to widen a race or
//   to reach code the kernel runs on a program's behalf, and which the sandbox's tools do not use.
//   The kernel's own settings refuse some of them to users on many hosts, not on all, and an
//   unprivileged userfaultfd that handles only the program's own faults is allowed whatever they
//   say.
// - syslog, which reads the kernel's log: the host's devices, addresses and the messages of its
//   firewall. The dmesg_restrict setting keeps it to administrators on many hosts, not on all.
// - socket() of IPv4 or IPv6 with a type but stream, datagram and raw, or a protocol but the
//   default, TCP, UDP, ICMP and ICMPv6: the kernel loads the module of a protocol it does not have
//   for any user who asks, such as SCTP, L2TP or DCCP, and with it code a command would otherwise
//   never reach. DCCP's is loaded by its type with the default protocol. The type SOCK_PACKET
//   makes a packet socket, as AF_PACKET does.
// - the TIOCSETD ioctl, which sets a terminal's line discipline: the kernel loads the module of
//   one it does not have for any user while dev.tty.ldisc_autoload is 1, its default, and those
//   modules (HDLC, PPP, SLIP, AX.25, CAN and others) have a history of flaws.
// On x86_64 the x32 ABI shares the architecture value and marks its calls with a bit of the
// number, so a call with that bit is denied outright rather than matched by number. A call made
// through another architecture's ABI, such as i386 through int 0x80, gets ENOSYS.

export type SyscallArch = 'x64' | 'arm64';

interface ArchTable {
  audit: number;
  x32: boolean;
  socket: number;
  socketpair: number;
  keyctl: number;
  addKey: number;
  requestKey: number;
  userfaultfd: number;
  perfEventOpen: number;
  bpf: number;
  syslog: number;
  ioctl: number;
}

const ARCHES: Record<SyscallArch, ArchTable> = {
  x64: {
    audit: 0xc000003e,
    x32: true,
    socket: 41,
    socketpair: 53,
    keyctl: 250,
    addKey: 248,
    requestKey: 249,
    userfaultfd: 323,
    perfEventOpen: 298,
    bpf: 321,
    syslog: 103,
    ioctl: 16,
  },
  arm64: {
    audit: 0xc00000b7,
    x32: false,
    socket: 198,
    socketpair: 199,
    keyctl: 219,
    addKey: 217,
    requestKey: 218,
    userfaultfd: 282,
    perfEventOpen: 241,
    bpf: 280,
    syslog: 116,
    ioctl: 29,
  },
};

// The architecture the sandbox supports on this host, or null.
export const sandboxArch = (arch: string = process.arch): SyscallArch | null =>
  arch === 'x64' || arch === 'arm64' ? arch : null;

const BPF_LD_W_ABS = 0x20;
const BPF_ALU_AND_K = 0x54;
const BPF_JEQ_K = 0x15;
const BPF_JSET_K = 0x45;
const BPF_RET_K = 0x06;
const SECCOMP_RET_ALLOW = 0x7fff0000;
const SECCOMP_RET_ERRNO = 0x00050000;
const EPERM = 1;
const ENOSYS = 38;
const X32_SYSCALL_BIT = 0x40000000;
// Added after the system call numbers were unified, so the same on x86_64 and arm64.
const IO_URING_SETUP = 425;
const IO_URING_ENTER = 426;
const IO_URING_REGISTER = 427;
const AF_UNIX = 1;
const AF_INET = 2;
const AF_INET6 = 10;
const AF_NETLINK = 16;
const NETLINK_ROUTE = 0;
const SOCK_STREAM = 1;
const SOCK_DGRAM = 2;
const SOCK_RAW = 3;
const SOCK_SEQPACKET = 5;
// The protocols of IPv4 and IPv6 sockets the kernel has built in, the default 0 included.
const INET_PROTOCOLS = [0, 1, 6, 17, 58];
// The ioctl's request is an unsigned int: the kernel reads the low half of the argument alone.
const TIOCSETD = 0x5423;
// The type without SOCK_NONBLOCK and SOCK_CLOEXEC, which the same argument carries.
const SOCK_TYPE_MASK = 0xf;
// Offsets in struct seccomp_data: nr, arch, then the arguments from byte 16. The low half of a
// 64-bit argument comes first on these little-endian architectures.
const NR = 0;
const ARCH = 4;
const ARG0 = 16;
const ARG1 = 24;
const ARG2 = 32;

type Label = 'allow' | 'deny' | 'foreign' | 'inet' | 'type' | 'protocol' | 'pair' | 'socket';
// A label names the instruction a jump goes to; jumps only go forward.
type Instruction = { label?: Label } & (
  | { op: 'load'; offset: number }
  | { op: 'and'; k: number }
  | { op: 'jeq' | 'jset'; k: number; match: Label | 'next'; miss: Label | 'next' }
  | { op: 'ret'; label: Label; k: number }
);

export const seccompProgram = (arch: SyscallArch): Uint8Array => {
  const table = ARCHES[arch];
  const program: Instruction[] = [
    { op: 'load', offset: ARCH },
    { op: 'jeq', k: table.audit, match: 'next', miss: 'foreign' },
    { op: 'load', offset: NR },
    ...(table.x32
      ? [{ op: 'jset' as const, k: X32_SYSCALL_BIT, match: 'deny' as const, miss: 'next' as const }]
      : []),
    { op: 'jeq', k: table.keyctl, match: 'deny', miss: 'next' },
    { op: 'jeq', k: table.addKey, match: 'deny', miss: 'next' },
    { op: 'jeq', k: table.requestKey, match: 'deny', miss: 'next' },
    { op: 'jeq', k: IO_URING_SETUP, match: 'deny', miss: 'next' },
    { op: 'jeq', k: IO_URING_ENTER, match: 'deny', miss: 'next' },
    { op: 'jeq', k: IO_URING_REGISTER, match: 'deny', miss: 'next' },
    { op: 'jeq', k: table.userfaultfd, match: 'deny', miss: 'next' },
    { op: 'jeq', k: table.perfEventOpen, match: 'deny', miss: 'next' },
    { op: 'jeq', k: table.bpf, match: 'deny', miss: 'next' },
    { op: 'jeq', k: table.syslog, match: 'deny', miss: 'next' },
    { op: 'jeq', k: table.ioctl, match: 'next', miss: 'pair' },
    { op: 'load', offset: ARG1 },
    { op: 'jeq', k: TIOCSETD, match: 'deny', miss: 'allow' },
    { op: 'jeq', label: 'pair', k: table.socketpair, match: 'next', miss: 'socket' },
    { op: 'load', offset: ARG0 },
    { op: 'jeq', k: AF_UNIX, match: 'next', miss: 'deny' },
    { op: 'load', offset: ARG1 },
    { op: 'and', k: SOCK_TYPE_MASK },
    { op: 'jeq', k: SOCK_STREAM, match: 'allow', miss: 'next' },
    { op: 'jeq', k: SOCK_SEQPACKET, match: 'allow', miss: 'deny' },
    { op: 'jeq', label: 'socket', k: table.socket, match: 'next', miss: 'allow' },
    { op: 'load', offset: ARG0 },
    { op: 'jeq', k: AF_NETLINK, match: 'next', miss: 'inet' },
    { op: 'load', offset: ARG2 },
    { op: 'jeq', k: NETLINK_ROUTE, match: 'allow', miss: 'deny' },
    { op: 'jeq', label: 'inet', k: AF_INET, match: 'type', miss: 'next' },
    { op: 'jeq', k: AF_INET6, match: 'type', miss: 'deny' },
    { op: 'load', label: 'type', offset: ARG1 },
    { op: 'and', k: SOCK_TYPE_MASK },
    { op: 'jeq', k: SOCK_STREAM, match: 'protocol', miss: 'next' },
    { op: 'jeq', k: SOCK_DGRAM, match: 'protocol', miss: 'next' },
    { op: 'jeq', k: SOCK_RAW, match: 'protocol', miss: 'deny' },
    { op: 'load', label: 'protocol', offset: ARG2 },
    ...INET_PROTOCOLS.map(
      (protocol, index): Instruction => ({
        op: 'jeq',
        k: protocol,
        match: 'allow',
        miss: index === INET_PROTOCOLS.length - 1 ? 'deny' : 'next',
      }),
    ),
    { op: 'ret', label: 'allow', k: SECCOMP_RET_ALLOW },
    { op: 'ret', label: 'deny', k: SECCOMP_RET_ERRNO | EPERM },
    { op: 'ret', label: 'foreign', k: SECCOMP_RET_ERRNO | ENOSYS },
  ];
  const at = (label: Label): number =>
    program.findIndex((instruction) => instruction.label === label);
  const offset = (index: number, target: Label | 'next'): number =>
    target === 'next' ? 0 : at(target) - index - 1;
  const bytes = Buffer.alloc(program.length * 8);
  program.forEach((instruction, index) => {
    const base = index * 8;
    switch (instruction.op) {
      case 'load':
        bytes.writeUInt16LE(BPF_LD_W_ABS, base);
        bytes.writeUInt32LE(instruction.offset, base + 4);
        return;
      case 'and':
        bytes.writeUInt16LE(BPF_ALU_AND_K, base);
        bytes.writeUInt32LE(instruction.k >>> 0, base + 4);
        return;
      case 'jeq':
      case 'jset':
        bytes.writeUInt16LE(instruction.op === 'jeq' ? BPF_JEQ_K : BPF_JSET_K, base);
        bytes.writeUInt8(offset(index, instruction.match), base + 2);
        bytes.writeUInt8(offset(index, instruction.miss), base + 3);
        bytes.writeUInt32LE(instruction.k >>> 0, base + 4);
        return;
      case 'ret':
        bytes.writeUInt16LE(BPF_RET_K, base);
        bytes.writeUInt32LE(instruction.k >>> 0, base + 4);
        return;
    }
  });
  return bytes;
};
