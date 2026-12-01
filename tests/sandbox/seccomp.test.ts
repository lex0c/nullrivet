import { describe, expect, test } from 'bun:test';
import { type SyscallArch, seccompProgram } from '../../src/sandbox/seccomp.ts';

// The program as the kernel runs it: a classic BPF interpreter of the instructions it uses, over
// a struct seccomp_data of the call.
const run = (program: Uint8Array, data: { nr: number; arch: number; args: number[] }): number => {
  const call = new DataView(new ArrayBuffer(64));
  call.setUint32(0, data.nr, true);
  call.setUint32(4, data.arch, true);
  data.args.forEach((arg, index) => {
    call.setUint32(16 + index * 8, arg >>> 0, true);
  });
  const code = new DataView(program.buffer, program.byteOffset, program.byteLength);
  let a = 0;
  for (let pc = 0; pc * 8 < program.byteLength; ) {
    const op = code.getUint16(pc * 8, true);
    const jt = code.getUint8(pc * 8 + 2);
    const jf = code.getUint8(pc * 8 + 3);
    const k = code.getUint32(pc * 8 + 4, true);
    switch (op) {
      case 0x20:
        a = call.getUint32(k, true);
        pc += 1;
        break;
      case 0x54:
        a = (a & k) >>> 0;
        pc += 1;
        break;
      case 0x15:
        pc += 1 + (a === k ? jt : jf);
        break;
      case 0x45:
        pc += 1 + ((a & k) !== 0 ? jt : jf);
        break;
      case 0x06:
        return k;
      default:
        throw new Error(`instruction ${op} at ${pc} is not one the program uses`);
    }
  }
  throw new Error('the program ran past its end');
};

const ALLOW = 0x7fff0000;
const EPERM = 0x00050000 | 1;
const ENOSYS = 0x00050000 | 38;

const ARCHES: Record<
  SyscallArch,
  {
    audit: number;
    socket: number;
    socketpair: number;
    keyctl: number;
    leaned: number[];
    syslog: number;
    ioctl: number;
  }
> = {
  // userfaultfd, perf_event_open and bpf.
  x64: {
    audit: 0xc000003e,
    socket: 41,
    socketpair: 53,
    keyctl: 250,
    leaned: [323, 298, 321],
    syslog: 103,
    ioctl: 16,
  },
  arm64: {
    audit: 0xc00000b7,
    socket: 198,
    socketpair: 199,
    keyctl: 219,
    leaned: [282, 241, 280],
    syslog: 116,
    ioctl: 29,
  },
};

const AF_UNIX = 1;
const AF_INET = 2;
const AF_INET6 = 10;
const AF_NETLINK = 16;
const AF_PACKET = 17;
const SOCK_STREAM = 1;
const SOCK_DGRAM = 2;
const SOCK_RAW = 3;
const SOCK_SEQPACKET = 5;
const SOCK_DCCP = 6;
const SOCK_PACKET = 10;
const SOCK_NONBLOCK = 0x800;
const SOCK_CLOEXEC = 0x80000;

describe.each(Object.keys(ARCHES) as SyscallArch[])('the seccomp program on %s', (arch) => {
  const program = seccompProgram(arch);
  const { audit, socket, socketpair, keyctl, leaned, syslog, ioctl } = ARCHES[arch];
  const make = (...args: number[]) => run(program, { nr: socket, arch: audit, args });
  const pair = (...args: number[]) => run(program, { nr: socketpair, arch: audit, args });

  test('allows IPv4, IPv6 and netlink routing sockets, raw ones included', () => {
    expect(make(AF_INET, SOCK_STREAM, 0)).toBe(ALLOW);
    expect(make(AF_INET6, SOCK_STREAM | SOCK_CLOEXEC, 0)).toBe(ALLOW);
    // A raw socket needs CAP_NET_RAW, which the sandbox has not: the kernel refuses it.
    expect(make(AF_INET, SOCK_RAW, 1)).toBe(ALLOW);
    expect(make(AF_NETLINK, SOCK_RAW, 0)).toBe(ALLOW);
  });

  test('refuses the packet sockets IPv4 and IPv6 make with the type SOCK_PACKET, flags or not', () => {
    expect(make(AF_INET, SOCK_PACKET, 0x0300)).toBe(EPERM);
    expect(make(AF_INET6, SOCK_PACKET | SOCK_NONBLOCK | SOCK_CLOEXEC, 0x0300)).toBe(EPERM);
  });

  test('makes pairs of AF_UNIX streams and sequenced packets alone', () => {
    expect(pair(AF_UNIX, SOCK_STREAM, 0)).toBe(ALLOW);
    expect(pair(AF_UNIX, SOCK_SEQPACKET | SOCK_NONBLOCK | SOCK_CLOEXEC, 0)).toBe(ALLOW);
    // A datagram socket of a pair sends to any socket the process reaches by its name.
    expect(pair(AF_UNIX, SOCK_DGRAM, 0)).toBe(EPERM);
    expect(pair(AF_UNIX, SOCK_DGRAM | SOCK_CLOEXEC, 0)).toBe(EPERM);
    // The kernel creates a socket of the family, loading its module, before it refuses the pair.
    expect(pair(AF_INET, SOCK_STREAM, 132)).toBe(EPERM);
    expect(pair(AF_INET6, SOCK_DGRAM, 115)).toBe(EPERM);
    expect(pair(AF_NETLINK, SOCK_RAW, 0)).toBe(EPERM);
    expect(pair(40, SOCK_STREAM, 0)).toBe(EPERM);
  });

  test('refuses every other family, and netlink but for routing', () => {
    expect(make(AF_UNIX, SOCK_STREAM, 0)).toBe(EPERM);
    expect(make(AF_PACKET, SOCK_RAW, 0x0300)).toBe(EPERM);
    expect(make(AF_NETLINK, SOCK_RAW, 15)).toBe(EPERM);
    expect(make(40, SOCK_STREAM, 0)).toBe(EPERM);
  });

  test('refuses what exploits of the kernel lean on: userfaultfd, perf_event_open, bpf', () => {
    for (const nr of leaned) expect(run(program, { nr, arch: audit, args: [] })).toBe(EPERM);
  });

  test('takes IPv4 and IPv6 sockets of the protocols the kernel has built in, and no other', () => {
    for (const family of [AF_INET, AF_INET6]) {
      for (const [type, protocol] of [
        [SOCK_STREAM, 0],
        [SOCK_STREAM, 6],
        [SOCK_DGRAM, 17],
        [SOCK_DGRAM, 1],
        [SOCK_DGRAM, 58],
        [SOCK_RAW, 1],
      ] as const) {
        expect([family, type, protocol, make(family, type, protocol)]).toEqual([
          family,
          type,
          protocol,
          ALLOW,
        ]);
      }
      // SCTP, L2TP, UDP-Lite, MPTCP and DCCP, whose modules the kernel would load for any user:
      // DCCP's by its type alone, with the default protocol.
      for (const [type, protocol] of [
        [SOCK_STREAM, 132],
        [SOCK_SEQPACKET, 132],
        [SOCK_SEQPACKET, 0],
        [SOCK_DCCP, 0],
        [SOCK_DCCP | SOCK_CLOEXEC, 0],
        [SOCK_DCCP, 33],
        [4, 0],
        [SOCK_DGRAM, 115],
        [SOCK_DGRAM, 136],
        [SOCK_STREAM, 262],
      ] as const) {
        expect([family, type, protocol, make(family, type, protocol)]).toEqual([
          family,
          type,
          protocol,
          EPERM,
        ]);
      }
    }
  });

  test('refuses TIOCSETD, which loads a line discipline, and takes every other ioctl', () => {
    const request = (...args: number[]) => run(program, { nr: ioctl, arch: audit, args });
    expect(request(0, 0x5423, 0)).toBe(EPERM);
    expect(request(0, 0x5401, 0)).toBe(ALLOW);
    expect(request(0, 0x5413, 0)).toBe(ALLOW);
  });

  test("refuses syslog, which reads the kernel's log", () => {
    expect(run(program, { nr: syslog, arch: audit, args: [] })).toBe(EPERM);
  });

  test('refuses the key calls, allows the rest, and the calls of another architecture', () => {
    expect(run(program, { nr: keyctl, arch: audit, args: [] })).toBe(EPERM);
    expect(run(program, { nr: 0, arch: audit, args: [] })).toBe(ALLOW);
    expect(run(program, { nr: socket, arch: 0x40000003, args: [AF_INET, SOCK_STREAM] })).toBe(
      ENOSYS,
    );
  });
});
