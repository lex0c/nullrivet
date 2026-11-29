import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  diffPaths,
  fixingCommits,
  namesOf,
  type Reviews,
  recordOf,
  sameCommits,
  select,
  sortByFiles,
  stillOpen,
  trackerNotes,
  type Vulnerability,
} from '../../scripts/advisories.ts';

const REVIEWS = JSON.parse(
  readFileSync(join(import.meta.dir, '../../scripts/advisories.json'), 'utf8'),
) as Reviews;
const QEMU = REVIEWS.packages.qemu as NonNullable<Reviews['packages']['qemu']>;

// A record as OSV.dev gives Debian's: no description, the fix in the newest release or not yet.
const record = (id: string, fields: Partial<Vulnerability> = {}): Vulnerability => ({
  id,
  published: '2026-11-20T00:00:00Z',
  affected: [
    { package: { ecosystem: 'Debian:13' }, ranges: [{ events: [{ introduced: '0' }] }] },
    {
      package: { ecosystem: 'Debian:14' },
      ranges: [{ events: [{ introduced: '0' }, { fixed: '1:11.2.0+ds-1' }] }],
    },
  ],
  ...fields,
});
const unfixed = [
  { package: { ecosystem: 'Debian:13' }, ranges: [{ events: [{ introduced: '0' }] }] },
  { package: { ecosystem: 'Debian:14' }, ranges: [{ events: [{ introduced: '0' }] }] },
];

describe('the advisories left to review', () => {
  test('are those published since the list was reviewed, and those still unfixed whatever their age', () => {
    const listed = select(
      [
        record('DEBIAN-CVE-2026-900001'),
        record('DEBIAN-CVE-2019-900002', { published: '2019-05-01T00:00:00Z' }),
        record('DEBIAN-CVE-2019-900003', { published: '2019-05-01T00:00:00Z', affected: unfixed }),
        // Debian's bulletins gather CVEs that have records of their own.
        record('DSA-9999-1', { affected: unfixed }),
        record('DLA-9999-1'),
      ],
      REVIEWS,
    );
    expect(listed.map(({ kind, vulnerability }) => [kind, vulnerability.id])).toEqual([
      ['new', 'DEBIAN-CVE-2026-900001'],
      ['new', 'DEBIAN-CVE-2019-900003'],
    ]);
  });

  test('take one reviewed by any of the names it goes by as reviewed, until its record changes', () => {
    const reviewed = record('DEBIAN-CVE-2026-900004');
    const reviews = {
      ...REVIEWS,
      reviewed: { 'CVE-2026-900004': { verdict: 'reviewed', record: recordOf(reviewed) } },
    };
    const listed = select(
      [
        reviewed,
        record('DEBIAN-CVE-2026-900006', { upstream: ['CVE-2026-900004'] }),
        record('DEBIAN-CVE-2026-900005', { upstream: ['CVE-2026-900005'] }),
        // Old, fixed, and reviewed: examined again for a fix that now shows in no release.
        record('DEBIAN-CVE-2019-900004', {
          published: '2019-05-01T00:00:00Z',
          upstream: ['CVE-2026-900004'],
          affected: unfixed,
        }),
      ],
      reviews,
    );
    expect(listed.map(({ kind, vulnerability }) => [kind, vulnerability.id])).toEqual([
      ['kept', 'DEBIAN-CVE-2026-900004'],
      ['changed', 'DEBIAN-CVE-2026-900006'],
      ['new', 'DEBIAN-CVE-2026-900005'],
      ['changed', 'DEBIAN-CVE-2019-900004'],
    ]);
    expect(namesOf(record('DSA-7-1', { upstream: ['CVE-2026-1', 'DEBIAN-CVE-2026-1'] }))).toEqual([
      'DSA-7-1',
      'CVE-2026-1',
      'DEBIAN-CVE-2026-1',
    ]);
  });

  // OSV.dev regenerates Debian's records in batches: a new time, references or versions listed
  // are no new fact of the flaw, a text, a name, a severity or a release fixed are.
  test('sum a record by what its verdict rests on, not by when OSV.dev wrote it', () => {
    const base = record('DEBIAN-CVE-2026-1', { upstream: ['CVE-2026-1'], details: 'a flaw' });
    const same = recordOf(base);
    expect(
      recordOf({
        ...base,
        modified: '2026-11-28T00:00:00Z',
        published: '2026-11-21T00:00:00Z',
        affected: (base.affected ?? []).map((entry) => ({ ...entry, versions: ['1:11.2.0'] })),
      }),
    ).toBe(same);
    expect(recordOf({ ...base, upstream: ['CVE-2026-1'], aliases: [] })).toBe(same);
    for (const changed of [
      { details: 'a flaw of virtio-net too' },
      { upstream: ['CVE-2026-1', 'CVE-2026-2'] },
      { severity: [{ type: 'CVSS_V3', score: 'CVSS:3.1/AV:L' }] },
      { affected: unfixed },
    ]) {
      expect(recordOf({ ...base, ...changed })).not.toBe(same);
    }
    expect(sameCommits(['b', 'a'], ['a', 'b'])).toBe(true);
    expect(sameCommits(['a'], ['a', 'b'])).toBe(false);
  });

  test('tell a fix in the newest release from one in an older release alone', () => {
    expect(stillOpen(record('DEBIAN-CVE-2026-1'))).toBe(false);
    expect(stillOpen(record('DEBIAN-CVE-2026-1', { affected: unfixed }))).toBe(true);
    const olderOnly = [
      {
        package: { ecosystem: 'Debian:13' },
        ranges: [{ events: [{ introduced: '0' }, { fixed: '1:10.0.14' }] }],
      },
      { package: { ecosystem: 'Debian:14' }, ranges: [{ events: [{ introduced: '0' }] }] },
    ];
    expect(stillOpen(record('DEBIAN-CVE-2026-1', { affected: olderOnly }))).toBe(true);
    expect(stillOpen(record('DEBIAN-CVE-2026-1', { affected: [] }))).toBe(true);
  });
});

describe("QEMU's advisories, sorted by the files their fixes touch", () => {
  test('read the commits the tracker names as fixes, not those it names as their cause', () => {
    const page =
      '<pre>[trixie] - qemu &lt;no-dsa&gt;\nIntroduced by: https://gitlab.com/qemu-project/qemu/-/commit/1111111111\nFixed by: https://gitlab.com/qemu-project/qemu/-/commit/2222222222 (v11.1.0-rc2)\nFixed by: https://gitlab.com/qemu-project/qemu/-/commit/3333333333 (v11.0.4)\nFixed by: https://gitlab.com/other/qemu/-/commit/4444444444</pre>';
    expect(fixingCommits(trackerNotes(page), 'qemu-project/qemu')).toEqual([
      '2222222222',
      '3333333333',
    ]);
    expect(trackerNotes(page)).toContain('<no-dsa>');
  });

  // Planted advisories, as the list's own rules read them: what the guest has, what it has not,
  // and what tells neither.
  test("hold one that touches the guest's devices for review, and pass one of a device it lacks", () => {
    const sorted = (files: string[]) => sortByFiles(files, QEMU).kind;
    expect(sorted(['hw/9pfs/9p.c', 'include/hw/9pfs/9p.h'])).toBe('reachable');
    expect(sorted(['hw/net/virtio-net.c'])).toBe('reachable');
    expect(sorted(['hw/virtio/virtio.c', 'hw/block/virtio-blk.c'])).toBe('reachable');
    expect(sorted(['io/channel-socket.c'])).toBe('reachable');
    expect(sorted(['hw/usb/dev-smartcard-reader.c', 'hw/usb/meson.build'])).toBe('away');
    expect(sorted(['hw/block/virtio-blk.c', 'hw/virtio/virtio-qmp.c'])).toBe('away');
    expect(sorted(['hw/i386/kvm/xen_evtchn.c'])).toBe('away');
    expect(sorted(['hw/ide/ahci.c'])).toBe('away');
    // A header is read as the code it mirrors: one of a device the guest lacks, away; one shared,
    // as the main loop's or the memory API's, tells nothing, and so leaves it to review.
    expect(sorted(['hw/usb/hcd-xhci.c', 'include/hw/usb/xhci.h', 'hw/usb/trace-events'])).toBe(
      'away',
    );
    expect(sorted(['include/hw/9pfs/9p.h'])).toBe('reachable');
    expect(sorted(['hw/usb/hcd-xhci.c', 'include/qemu/osdep.h'])).toBe('unknown');
    expect(sorted(['hw/usb/hcd-xhci.c', 'include/block/aio.h'])).toBe('unknown');
    expect(sorted(['hw/usb/hcd-xhci.c', 'include/exec/memory.h'])).toBe('unknown');
    expect(sorted(['hw/usb/hcd-xhci.c', 'include/system/rng.h'])).toBe('unknown');
    // Build files, generators and the QAPI schema are code too, but under a directory the rules
    // place.
    expect(sorted(['hw/usb/hcd-xhci.c', 'meson.build'])).toBe('unknown');
    expect(sorted(['hw/usb/hcd-xhci.c', 'scripts/qapi/gen.py'])).toBe('unknown');
    expect(sorted(['hw/usb/hcd-xhci.c', 'qapi/net.json'])).toBe('unknown');
    expect(sorted(['hw/usb/hcd-xhci.c', 'rust/hw/char/pl011/src/device.rs'])).toBe('away');
    // Tests and documentation alone tell nothing either way.
    expect(sorted(['hw/usb/hcd-xhci.c', 'tests/qtest/usb-hcd-xhci-test.c', 'docs/usb.rst'])).toBe(
      'away',
    );
    expect(sorted(['tests/qtest/virtio-net-test.c'])).toBe('unknown');
    // Nothing to tell by, or a path the rules do not know: left to review.
    expect(sorted([])).toBe('unknown');
    expect(sorted(['include/qemu/osdep.h', 'trace-events'])).toBe('unknown');
    expect(sorted(['util/aio-posix.c'])).toBe('unknown');
  });

  test("read a file renamed by both its names, so that a move out of the guest's devices is seen", () => {
    const paths = diffPaths([
      { old_path: 'hw/net/virtio-net.c', new_path: 'hw/usb/moved.c' },
      { old_path: 'hw/usb/dev-smartcard-reader.c', new_path: 'hw/usb/dev-smartcard-reader.c' },
    ]);
    expect(paths).toEqual([
      'hw/net/virtio-net.c',
      'hw/usb/moved.c',
      'hw/usb/dev-smartcard-reader.c',
    ]);
    expect(sortByFiles(paths, QEMU).kind).toBe('reachable');
  });

  test('every rule of the list is a pattern, every package says why, every review its verdict', () => {
    expect(REVIEWS.since).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    for (const [name, watched] of Object.entries(REVIEWS.packages)) {
      expect([name, watched.ecosystem, watched.why.length > 0, watched.atLeast >= 0]).toEqual([
        name,
        'Debian',
        true,
        true,
      ]);
      for (const pattern of [
        ...(watched.reachable ?? []),
        ...(watched.away ?? []),
        ...(watched.quiet ?? []),
      ]) {
        expect(() => new RegExp(pattern)).not.toThrow();
      }
    }
    for (const [id, review] of Object.entries(REVIEWS.reviewed)) {
      expect([
        id,
        review.verdict.length > 20,
        /^[0-9a-f]{64}$/.test(review.record),
        (review.fixes ?? []).every((commit) => /^[0-9a-f]{7,40}$/.test(commit)),
      ]).toEqual([id, true, true, true]);
    }
  });
});
