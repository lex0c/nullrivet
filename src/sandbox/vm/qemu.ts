import { overlaps } from '../engagement.ts';
import { type Network, parseNetwork } from '../network/ruleset.ts';
import type { GuestExport } from './manifest.ts';

// The command line of the QEMU that runs the guest inside the sandbox. Only what the guest needs:
// no default devices, no configuration file, no display, no monitor, and QEMU's own seccomp filter
// on top of the profile's.
//
// The protocol runs on two virtio-serial ports, one per direction, over the sockets the sandbox
// hands QEMU as descriptors 3 and 4: QEMU opens nothing for them, so the profile's refusal of new
// Unix sockets holds. Their device takes the first slot after the host bridge, 0x1, before any
// other: devices given no slot take the lowest free one, and the kernel numbers virtio devices in
// slot order, so this is the guest's first, whose ports are /dev/vport0p1 and /dev/vport0p2. The
// init checks their names before it uses them.
//
// The guest's network is QEMU's user networking, whose connections are QEMU's sockets in the
// sandbox's namespace, under its ruleset. It offers nothing of its own beyond its addresses: no
// forwarded port, no shared folder, no boot server. An address of the scope inside its networks
// would be on the guest's own link, where nothing answers for it: they are chosen where no target
// is.

export interface GuestNetwork {
  network: string;
  address: string;
  prefix: number;
  gateway: string;
  dns: string;
  network6: string;
  address6: string;
  prefix6: number;
  gateway6: string;
  dns6: string;
}

// The guest's networks, each tried in turn: first those no target holds, a /29 of the IETF's
// protocol assignments (192.0.0.0/24), which is never routed, and IPv6's discard-only prefix
// (100::/64); then a /29 of the benchmarking range and a private one, and a unique local prefix. In
// each, the gateway, the resolver and the guest are the hosts 1, 2 and 3 for IPv4, and 2, 3 and
// 0x15 for IPv6.
interface Candidate {
  network: string;
  // The network's address but for its last part, to which a host's number is appended.
  base: string;
  first: number;
}
const CANDIDATES_V4: readonly Candidate[] = [
  { network: '192.0.0.16/29', base: '192.0.0.', first: 16 },
  { network: '198.18.255.248/29', base: '198.18.255.', first: 248 },
  { network: '10.0.3.16/29', base: '10.0.3.', first: 16 },
];
const CANDIDATES_V6: readonly Candidate[] = [
  { network: '100::/64', base: '100::', first: 0 },
  { network: 'fd00:3::/64', base: 'fd00:3::', first: 0 },
];

// Whether `network` lies inside `own`, or is it: its addresses would all be on the guest's link.
const inside = (network: Network, own: Network): boolean =>
  overlaps(network, own) && network.family === own.family && network.prefix >= own.prefix;

const host = (candidate: Candidate, offset: number, hex = false): string =>
  `${candidate.base}${hex ? (candidate.first + offset).toString(16) : candidate.first + offset}`;

// The guest's networks for a scope of `networks`: the first candidate of each family that no
// network of the scope overlaps, or failing that the first no network of the scope lies inside, as
// when the scope names a network that holds each candidate. `shadowed` lists the scope's networks
// that hold a guest's network: its few addresses are then out of the guest's reach, which the
// operator is told.
export const guestNetwork = (
  networks: readonly Network[],
): { network: GuestNetwork; shadowed: Network[] } | { error: string } => {
  const choose = (candidates: readonly Candidate[]): Candidate | undefined => {
    const own = (candidate: Candidate) => parseNetwork(candidate.network) as Network;
    return (
      candidates.find(
        (candidate) => !networks.some((network) => overlaps(network, own(candidate))),
      ) ??
      candidates.find((candidate) => !networks.some((network) => inside(network, own(candidate))))
    );
  };
  const v4 = choose(CANDIDATES_V4);
  const v6 = choose(CANDIDATES_V6);
  if (v4 === undefined || v6 === undefined) {
    return {
      error: `the scope names addresses inside every network the guest could have (${[...CANDIDATES_V4, ...CANDIDATES_V6].map(({ network }) => network).join(', ')})`,
    };
  }
  const own = [v4, v6].map(({ network }) => parseNetwork(network) as Network);
  return {
    network: {
      network: v4.network,
      address: host(v4, 3),
      prefix: (own[0] as Network).prefix,
      gateway: host(v4, 1),
      dns: host(v4, 2),
      network6: v6.network,
      address6: host(v6, 0x15, true),
      prefix6: (own[1] as Network).prefix,
      gateway6: host(v6, 2, true),
      dns6: host(v6, 3, true),
    },
    shadowed: networks.filter((network) => own.some((mine) => overlaps(network, mine))),
  };
};

// The network of `networks`, a scope's, that lies inside the guest's own networks, or null. A
// guest's addresses cannot change while it runs: a scope refreshed into them is refused. A broader
// network that holds them, there since the start, is not.
export const guestOverlap = (guest: GuestNetwork, networks: readonly Network[]): Network | null => {
  const own = [parseNetwork(guest.network), parseNetwork(guest.network6)] as Network[];
  return networks.find((network) => own.some((mine) => inside(network, mine))) ?? null;
};

export const PROTOCOL_PORTS = { in: 'nullrivet.in', out: 'nullrivet.out' };

export interface QemuOptions {
  // In the sandbox.
  kernel: string;
  initrd: string;
  memoryMiB: number;
  cpus: number;
  exports: readonly GuestExport[];
  network: GuestNetwork;
}

const plainValue = (value: string): string => {
  if (/[\0\n]/.test(value)) throw new Error(`QEMU cannot be given ${JSON.stringify(value)}`);
  return value;
};

// A value inside an option list, where QEMU reads `,` as the end of the value unless it is doubled.
const optionValue = (value: string): string => plainValue(value).replaceAll(',', ',,');

const TAG = /^[a-z][a-z0-9]{0,30}$/;

// The options of one 9p export: QEMU's server, and its device, with `device` options of its own
// besides, such as a slot.
export const exportArgs = (entry: GuestExport, device = ''): string[] => {
  if (!TAG.test(entry.tag)) throw new Error(`a 9p export cannot be tagged ${entry.tag}`);
  return [
    '-fsdev',
    `local,id=${entry.tag},path=${optionValue(entry.path)},security_model=none,readonly=${entry.readOnly ? 'on' : 'off'},multidevs=remap`,
    '-device',
    `virtio-9p-pci,fsdev=${entry.tag},mount_tag=${entry.tag}${device}`,
  ];
};

// The kernel's command line: its console on the first serial port, the init from the initramfs,
// a panic that ends the machine at once, which -no-reboot turns into QEMU's exit, and no user
// namespace for anyone, as Bubblewrap leaves the profiles none: one would give the commands the
// capabilities of its root over the guest kernel's code for namespaces, filters and mounts. The
// init checks the setting took, since a kernel older than 5.8 ignores it.
export const KERNEL_COMMAND_LINE =
  'console=ttyS0 panic=-1 rdinit=/init quiet loglevel=4 sysctl.user.max_user_namespaces=0';

// q35 without the devices it makes by itself that the guest has no use for, each a surface a guest
// with root reaches: the SATA controller, the SMBus and its EEPROMs, VMware's port, the PS/2
// controller with its keyboard and mouse, the HPET, USB, and the System Management Mode, whose
// memory a flaw of the VAPIC let a guest write into. What is left: the chipset, the APIC, PIT, PIC
// and RTC the kernel keeps time with, fw_cfg, which loads the kernel, and the virtio devices.
// The guest's memory is not offered to the kernel's same-page merging (KSM): on a host that runs
// it, a write to a page merged with one of another process takes longer, which tells the guest
// what that process holds.
export const MACHINE =
  'q35,accel=kvm,vmport=off,smbus=off,sata=off,i8042=off,hpet=off,usb=off,smm=off,mem-merge=off';

export const qemuArgs = (options: QemuOptions): string[] => {
  if (!Number.isInteger(options.memoryMiB) || options.memoryMiB < 128) {
    throw new Error(`the guest cannot have ${options.memoryMiB} MiB of memory`);
  }
  if (!Number.isInteger(options.cpus) || options.cpus < 1) {
    throw new Error(`the guest cannot have ${options.cpus} processors`);
  }
  const net = options.network;
  return [
    '-nodefaults',
    '-no-user-config',
    '-display',
    'none',
    '-monitor',
    'none',
    '-no-reboot',
    '-sandbox',
    'on,obsolete=deny,elevateprivileges=deny,spawn=deny,resourcecontrol=deny',
    '-machine',
    MACHINE,
    '-cpu',
    // The host's processor, but for its virtualization extensions: the guest has no use for virtual
    // machines of its own, and would otherwise reach KVM's nested interface.
    'host,vmx=off,svm=off',
    // No VAPIC: the option ROM through which QEMU patches the accesses of old guests to the APIC's
    // task priority, which a Linux guest under KVM does not need, and whose setup let a privileged
    // guest write past the ROM into the memory of the System Management Mode (CVE-2026-81627).
    '-global',
    'apic-common.vapic=off',
    '-m',
    String(options.memoryMiB),
    '-smp',
    String(options.cpus),
    '-kernel',
    plainValue(options.kernel),
    '-initrd',
    plainValue(options.initrd),
    '-append',
    KERNEL_COMMAND_LINE,
    '-device',
    'isa-debug-exit,iobase=0x501,iosize=0x01',
    '-chardev',
    'socket,id=console,fd=2',
    '-serial',
    'chardev:console',
    '-device',
    'virtio-serial-pci,id=ports,addr=0x1',
    '-chardev',
    'socket,id=in,fd=3',
    '-device',
    `virtserialport,bus=ports.0,nr=1,chardev=in,name=${PROTOCOL_PORTS.in}`,
    '-chardev',
    'socket,id=out,fd=4',
    '-device',
    `virtserialport,bus=ports.0,nr=2,chardev=out,name=${PROTOCOL_PORTS.out}`,
    ...options.exports.flatMap((entry) => exportArgs(entry)),
    '-netdev',
    `user,id=net,net=${net.network},host=${net.gateway},dns=${net.dns},dhcpstart=${net.address},ipv6-net=${net.network6},ipv6-host=${net.gateway6},ipv6-dns=${net.dns6}`,
    '-device',
    // No option ROM: QEMU would otherwise load iPXE into the guest for a boot from the network.
    'virtio-net-pci,netdev=net,romfile=',
  ];
};
