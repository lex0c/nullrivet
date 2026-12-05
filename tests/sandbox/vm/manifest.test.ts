import { describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Network, parseNetwork } from '../../../src/sandbox/network/ruleset.ts';
import { cpioArchive } from '../../../src/sandbox/vm/cpio.ts';
import {
  type GuestView,
  guestManifest,
  type HostEntries,
  hostEntries,
} from '../../../src/sandbox/vm/manifest.ts';
import { guestNetwork, guestOverlap, qemuArgs } from '../../../src/sandbox/vm/qemu.ts';

const VIEW: GuestView = {
  project: '/home/ana/work/app',
  home: '/home/ana',
  readOnlyDirs: ['/home/ana/.local/state/nullrivet/reports'],
  workerDir: '/.nullrivet-worker',
  identity: { passwd: 'ana:x:1000:1000::/home/ana:/bin/sh\n', group: 'ana:x:1000:\n' },
};

// A host with a merged /usr, but for /lib64.
const HOST: HostEntries = {
  root: [
    { path: '/bin', kind: 'link', target: 'usr/bin' },
    { path: '/lib', kind: 'link', target: 'usr/lib' },
    { path: '/lib64', kind: 'directory' },
  ],
  etc: [
    { path: '/etc/ld.so.cache', kind: 'file', data: Buffer.from('cache') },
    { path: '/etc/alternatives', kind: 'directory' },
    { path: '/etc/alternatives/editor', kind: 'link', target: '/usr/bin/vim' },
    { path: '/etc/localtime', kind: 'link', target: '/usr/share/zoneinfo/UTC' },
  ],
};

const manifest = (view: Partial<GuestView> = {}, host: HostEntries = HOST) => {
  const built = guestManifest({ ...VIEW, ...view }, host);
  if ('error' in built) throw new Error(built.error);
  return built;
};

describe("the guest's manifest", () => {
  test('exports each directory the profile binds, read-only where it binds it so, each after any it is inside', () => {
    expect(manifest().exports).toEqual([
      { tag: 'usr', path: '/usr', readOnly: true },
      { tag: 'rootlib64', path: '/lib64', readOnly: true },
      { tag: 'worker', path: '/.nullrivet-worker', readOnly: true },
      { tag: 'tmp', path: '/tmp', readOnly: false },
      { tag: 'hosts', path: '/etc/nullrivet', readOnly: true },
      { tag: 'home', path: '/home/ana', readOnly: false },
      { tag: 'project', path: '/home/ana/work/app', readOnly: false },
      { tag: 'ro0', path: '/home/ana/.local/state/nullrivet/reports', readOnly: true },
    ]);
  });

  test('gives the guest a root, and every directory of it, that only root may write to', () => {
    const { entries } = manifest();
    expect(entries[0]).toEqual({ kind: 'directory', path: '.', mode: 0o755 });
    for (const entry of entries) {
      if (entry.kind === 'directory') expect(entry.mode).toBe(0o755);
    }
  });

  test("copies the files bound one by one into the initramfs, and exports nothing else of the host's /etc", () => {
    const { exports, entries } = manifest();
    expect(exports.filter(({ path }) => path === '/etc' || path.startsWith('/etc/'))).toEqual([
      { tag: 'hosts', path: '/etc/nullrivet', readOnly: true },
    ]);
    const byPath = new Map(entries.map((entry) => [entry.path, entry]));
    expect(byPath.get('etc/passwd')).toMatchObject({
      kind: 'file',
      data: Buffer.from(VIEW.identity.passwd),
    });
    expect(byPath.get('etc/group')).toMatchObject({ kind: 'file' });
    expect(byPath.get('etc/nsswitch.conf')).toMatchObject({ kind: 'file' });
    expect(byPath.get('etc/hosts')).toEqual({
      kind: 'link',
      path: 'etc/hosts',
      target: '/etc/nullrivet/hosts',
    });
    expect(byPath.get('etc/ld.so.cache')).toMatchObject({
      kind: 'file',
      data: Buffer.from('cache'),
    });
    expect(byPath.get('etc/alternatives/editor')).toEqual({
      kind: 'link',
      path: 'etc/alternatives/editor',
      target: '/usr/bin/vim',
    });
    expect(byPath.get('bin')).toEqual({ kind: 'link', path: 'bin', target: 'usr/bin' });
    expect(byPath.get('dev/console')).toMatchObject({
      kind: 'char',
      major: 5,
      minor: 1,
      mode: 0o600,
    });
    for (const path of [
      'proc',
      'sys',
      'usr',
      'lib64',
      'tmp',
      'etc/nullrivet',
      'home/ana/work/app',
    ]) {
      expect(byPath.get(path)).toMatchObject({ kind: 'directory' });
    }
    // The entries make an archive: each directory before what it holds.
    expect(() => cpioArchive(entries)).not.toThrow();
  });

  test('refuses to give the guest what it must not reach', () => {
    for (const [view, error] of [
      [{ readOnlyDirs: ['/dev'] }, 'the guest cannot be given /dev'],
      [{ readOnlyDirs: ['/proc/1'] }, 'the guest cannot be given /proc/1'],
      [{ readOnlyDirs: ['/etc'] }, 'the guest cannot be given /etc'],
      [{ readOnlyDirs: ['/etc/ssh'] }, 'the guest cannot be given /etc/ssh'],
      [{ project: '/modules/app' }, 'the guest cannot be given /modules/app'],
      [{ readOnlyDirs: ['/init'] }, 'the guest cannot be given /init'],
      [{ project: '/' }, 'the guest cannot be given /'],
      [{ project: 'relative/app' }, 'the guest cannot be given relative/app'],
      [{ project: '/home/ana/../root' }, 'the guest cannot be given /home/ana/../root'],
      [{ project: '/home/ana' }, 'the guest is given /home/ana twice'],
      [
        { readOnlyDirs: ['/bin/tools'] },
        'the guest cannot be given /bin/tools: it is under a link of the root',
      ],
    ] as [Partial<GuestView>, string][]) {
      expect(guestManifest({ ...VIEW, ...view }, HOST)).toEqual({ error });
    }
  });

  test("copies the host's entries it finds, and says which cannot be read", () => {
    const root = mkdtempSync(join(tmpdir(), 'nullrivet-host-'));
    try {
      mkdirSync(join(root, 'etc/alternatives'), { recursive: true });
      mkdirSync(join(root, 'usr/lib'), { recursive: true });
      symlinkSync('usr/lib', join(root, 'lib'));
      symlinkSync('/usr/bin/vim', join(root, 'etc/alternatives/editor'));
      writeFileSync(join(root, 'etc/alternatives/README'), 'not a link');
      writeFileSync(join(root, 'etc/ld.so.cache'), 'cache');
      expect(hostEntries(root)).toEqual({
        root: [{ path: '/lib', kind: 'link', target: 'usr/lib' }],
        etc: [
          { path: '/etc/ld.so.cache', kind: 'file', data: Buffer.from('cache') },
          { path: '/etc/alternatives', kind: 'directory' },
          { path: '/etc/alternatives/editor', kind: 'link', target: '/usr/bin/vim' },
        ],
      });
      if (process.getuid?.() !== 0) {
        chmodSync(join(root, 'etc/ld.so.cache'), 0o000);
        expect(hostEntries(root)).toMatchObject({
          error: expect.stringContaining('/etc/ld.so.cache cannot be read for the guest'),
        });
        chmodSync(join(root, 'etc/ld.so.cache'), 0o644);
        // A directory without search permission: the entry cannot even be looked at.
        chmodSync(join(root, 'etc'), 0o600);
        expect(hostEntries(root)).toMatchObject({
          error: expect.stringContaining('/etc/ld.so.cache cannot be read for the guest'),
        });
        chmodSync(join(root, 'etc'), 0o755);
      }
      for (let index = 0; index < 4097; index += 1) {
        symlinkSync('/usr/bin/true', join(root, `etc/alternatives/a${index}`));
      }
      expect(hostEntries(root)).toEqual({
        error: '/etc/alternatives holds more than 4096 entries for the guest',
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('copies the trust store whole, its links unfollowed, and nothing else of /etc/ssl', () => {
    const root = mkdtempSync(join(tmpdir(), 'nullrivet-host-'));
    try {
      mkdirSync(join(root, 'etc/ssl/certs/java'), { recursive: true });
      mkdirSync(join(root, 'etc/ssl/private'), { recursive: true });
      mkdirSync(join(root, 'etc/pki/ca-trust/extracted/pem'), { recursive: true });
      writeFileSync(join(root, 'etc/ssl/certs/ca-certificates.crt'), 'BUNDLE');
      writeFileSync(join(root, 'etc/ssl/certs/java/cacerts'), 'JKS');
      symlinkSync('/usr/share/ca-certificates/a.crt', join(root, 'etc/ssl/certs/a.pem'));
      symlinkSync('../private/host.key', join(root, 'etc/ssl/certs/key.pem'));
      writeFileSync(join(root, 'etc/ssl/private/host.key'), 'PRIVATE KEY OF THE HOST');
      writeFileSync(join(root, 'etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem'), 'PEM');
      const host = hostEntries(root);
      if ('error' in host) throw new Error(host.error);
      expect(host.etc).toEqual(
        expect.arrayContaining([
          { path: '/etc/ssl/certs', kind: 'directory' },
          { path: '/etc/ssl/certs/ca-certificates.crt', kind: 'file', data: Buffer.from('BUNDLE') },
          { path: '/etc/ssl/certs/java', kind: 'directory' },
          { path: '/etc/ssl/certs/java/cacerts', kind: 'file', data: Buffer.from('JKS') },
          {
            path: '/etc/ssl/certs/a.pem',
            kind: 'link',
            target: '/usr/share/ca-certificates/a.crt',
          },
          { path: '/etc/ssl/certs/key.pem', kind: 'link', target: '../private/host.key' },
          {
            path: '/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem',
            kind: 'file',
            data: Buffer.from('PEM'),
          },
        ]),
      );
      expect(host.etc.some(({ path }) => path.startsWith('/etc/ssl/private'))).toBe(false);
      const paths = new Map(manifest({}, host).entries.map((entry) => [entry.path, entry.kind]));
      // The directories above an entry, made for it in the guest's root.
      for (const directory of ['etc/ssl', 'etc/pki', 'etc/pki/ca-trust', 'etc/ssl/certs/java']) {
        expect(paths.get(directory)).toBe('directory');
      }
      expect(paths.get('etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem')).toBe('file');
      expect(paths.has('etc/ssl/private/host.key')).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test.if(process.getuid?.() !== 0)(
    'leaves out of the trust store what this user cannot read, as the sandbox cannot',
    () => {
      const root = mkdtempSync(join(tmpdir(), 'nullrivet-host-'));
      const sealed = join(root, 'etc/pki/tls/certs/sealed');
      try {
        mkdirSync(sealed, { recursive: true });
        writeFileSync(join(root, 'etc/pki/tls/certs/ca-bundle.crt'), 'BUNDLE');
        writeFileSync(join(root, 'etc/pki/tls/certs/root-only.pem'), 'KEY', { mode: 0o600 });
        chmodSync(join(root, 'etc/pki/tls/certs/root-only.pem'), 0o000);
        writeFileSync(join(sealed, 'host.key'), 'KEY');
        chmodSync(sealed, 0o000);
        const host = hostEntries(root);
        if ('error' in host) throw new Error(host.error);
        const paths = host.etc.map(({ path }) => path);
        expect(paths).toContain('/etc/pki/tls/certs/ca-bundle.crt');
        // The directory is there, as the sandbox shows it, and nothing of it.
        expect(paths).toContain('/etc/pki/tls/certs/sealed');
        expect(paths).not.toContain('/etc/pki/tls/certs/root-only.pem');
        expect(paths).not.toContain('/etc/pki/tls/certs/sealed/host.key');
      } finally {
        chmodSync(sealed, 0o755);
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  test.if(process.platform === 'linux')(
    "reads this host's root and /etc as the profile binds them",
    () => {
      const host = hostEntries();
      if ('error' in host) throw new Error(host.error);
      expect(
        host.root
          .map(({ path }) => path)
          .every((path) => ['/bin', '/sbin', '/lib', '/lib64', '/lib32'].includes(path)),
      ).toBe(true);
      expect(
        host.etc.every(
          ({ path }) => path.startsWith('/etc/') || path.startsWith('/var/lib/ca-certificates'),
        ),
      ).toBe(true);
      expect(() => cpioArchive(manifest({}, host).entries)).not.toThrow();
    },
  );
});

describe("the guest's QEMU", () => {
  const found = guestNetwork([]);
  if ('error' in found) throw new Error(found.error);
  const { network } = found;
  const args = (
    exports = manifest().exports,
    paths = { kernel: '/vm/kernel', initrd: '/vm/initrd' },
  ) => qemuArgs({ ...paths, memoryMiB: 1024, cpus: 2, exports, network });

  test('takes the kernel and the initramfs by their paths as written, where an option list would not', () => {
    const line = args(undefined, { kernel: '/vm/a,b', initrd: '/vm/c,d' });
    expect(line[line.indexOf('-kernel') + 1]).toBe('/vm/a,b');
    expect(line[line.indexOf('-initrd') + 1]).toBe('/vm/c,d');
    expect(() => args(undefined, { kernel: '/vm/a\nb', initrd: '/vm/c' })).toThrow(
      'QEMU cannot be given',
    );
  });

  test("ends with a status of its own when the guest's init fails", () => {
    expect(args().join(' ')).toContain('-device isa-debug-exit,iobase=0x501,iosize=0x01');
  });

  test('has no device, monitor or configuration it was not given', () => {
    const line = args();
    for (const flag of ['-nodefaults', '-no-user-config', '-no-reboot'])
      expect(line).toContain(flag);
    expect(line.slice(line.indexOf('-monitor'), line.indexOf('-monitor') + 2)).toEqual([
      '-monitor',
      'none',
    ]);
    expect(line[line.indexOf('-sandbox') + 1]).toStartWith('on,');
    expect(line[line.indexOf('-machine') + 1]).toBe(
      'q35,accel=kvm,vmport=off,smbus=off,sata=off,i8042=off,hpet=off,usb=off,smm=off,mem-merge=off',
    );
    expect(line.find((arg) => arg.startsWith('virtio-net-pci'))).toEndWith(',romfile=');
    // No virtualization extensions: the guest runs no machine of its own.
    expect(line[line.indexOf('-cpu') + 1]).toBe('host,vmx=off,svm=off');
    // No VAPIC, whose option ROM QEMU would load otherwise.
    expect(line[line.indexOf('-global') + 1]).toBe('apic-common.vapic=off');
    const netdev = line[line.indexOf('-netdev') + 1] as string;
    for (const offered of ['hostfwd', 'guestfwd', 'smb', 'tftp', 'bootfile']) {
      expect(netdev).not.toContain(offered);
    }
  });

  test.if(process.platform === 'linux')(
    "is given sockets, as the launcher's pipes are: QEMU takes the console and the ports as sockets",
    async () => {
      const child = spawn(
        '/bin/sh',
        ['-c', 'readlink /proc/self/fd/2 /proc/self/fd/3 /proc/self/fd/4'],
        {
          stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'],
        },
      );
      let seen = '';
      child.stdout?.on('data', (chunk: Buffer) => {
        seen += chunk.toString();
      });
      await new Promise((resolve) => child.once('close', resolve));
      const links = seen.trim().split('\n');
      expect(links).toHaveLength(3);
      for (const link of links) expect(link).toMatch(/^socket:\[\d+\]$/);
    },
  );

  test('runs the protocol on the sockets it inherits, one port each way, on the first slot', () => {
    const line = args().join(' ');
    expect(line).toContain('-chardev socket,id=in,fd=3');
    expect(line).toContain('-chardev socket,id=out,fd=4');
    expect(line).toContain('-device virtio-serial-pci,id=ports,addr=0x1');
    expect(line).toContain('virtserialport,bus=ports.0,nr=1,chardev=in,name=nullrivet.in');
    expect(line).toContain('virtserialport,bus=ports.0,nr=2,chardev=out,name=nullrivet.out');
  });

  test('exports each directory of the manifest, read-only where it says so, and escapes its path', () => {
    const line = args([
      { tag: 'usr', path: '/usr', readOnly: true },
      { tag: 'project', path: '/home/ana/a,b', readOnly: false },
    ]);
    expect(line).toContain(
      'local,id=usr,path=/usr,security_model=none,readonly=on,multidevs=remap',
    );
    expect(line).toContain(
      'local,id=project,path=/home/ana/a,,b,security_model=none,readonly=off,multidevs=remap',
    );
    expect(() => args([{ tag: 'Bad Tag', path: '/usr', readOnly: true }])).toThrow(
      'a 9p export cannot be tagged Bad Tag',
    );
    expect(() => args([{ tag: 'p', path: '/home/a\nb', readOnly: true }])).toThrow(
      'QEMU cannot be given',
    );
  });
});

describe("the guest's network", () => {
  const network = (text: string): Network => parseNetwork(text) as Network;
  const chosen = (networks: Network[]) => {
    const result = guestNetwork(networks);
    if ('error' in result) throw new Error(result.error);
    return result;
  };

  test('takes networks no target holds, before any other', () => {
    expect(chosen([network('198.51.100.0/24'), network('2001:db8::/32')])).toEqual({
      network: {
        network: '192.0.0.16/29',
        address: '192.0.0.19',
        prefix: 29,
        gateway: '192.0.0.17',
        dns: '192.0.0.18',
        network6: '100::/64',
        address6: '100::15',
        prefix6: 64,
        gateway6: '100::2',
        dns6: '100::3',
      },
      shadowed: [],
    });
  });

  test('moves to the next network when the scope names addresses inside one', () => {
    expect(chosen([network('192.0.0.18/32'), network('100::1/128')]).network).toMatchObject({
      network: '198.18.255.248/29',
      address: '198.18.255.251',
      gateway: '198.18.255.249',
      network6: 'fd00:3::/64',
      address6: 'fd00:3::15',
    });
  });

  test('keeps the first network under a scope that holds it whole, and says so', () => {
    const everything = [network('0.0.0.0/0'), network('::/0')];
    expect(chosen(everything)).toMatchObject({
      network: { network: '192.0.0.16/29', network6: '100::/64' },
      shadowed: everything,
    });
  });

  test('refuses a scope that names addresses inside every network the guest could have', () => {
    expect(
      guestNetwork([
        network('192.0.0.20/32'),
        network('198.18.255.250/32'),
        network('10.0.3.20/32'),
      ]),
    ).toMatchObject({
      error: expect.stringContaining(
        'the scope names addresses inside every network the guest could have',
      ),
    });
  });

  test("finds a scope's network inside the guest's own, as a refresh would bring, and no broader one", () => {
    const guest = chosen([]).network;
    expect(guestOverlap(guest, [network('198.51.100.0/24'), network('2001:db8::/32')])).toBeNull();
    expect(guestOverlap(guest, [network('192.0.0.20/32')])).toEqual(network('192.0.0.20/32'));
    expect(guestOverlap(guest, [network('100::7/128')])).toEqual(network('100::7/128'));
    expect(guestOverlap(guest, [network('0.0.0.0/0'), network('::/0')])).toBeNull();
  });
});
