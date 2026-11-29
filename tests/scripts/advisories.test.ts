import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  candidates,
  fixingCommits,
  namesOf,
  type Reviews,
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
    const listed = candidates(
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
    expect(listed.map((vulnerability) => vulnerability.id)).toEqual([
      'DEBIAN-CVE-2026-900001',
      'DEBIAN-CVE-2019-900003',
    ]);
  });

  test('leave out one reviewed by any of the names it goes by', () => {
    const reviews = { ...REVIEWS, reviewed: { 'CVE-2026-900004': 'reviewed' } };
    const listed = candidates(
      [
        record('DEBIAN-CVE-2026-900004'),
        record('DEBIAN-CVE-2026-900006', { upstream: ['CVE-2026-900004'] }),
        record('DEBIAN-CVE-2026-900005', { upstream: ['CVE-2026-900005'] }),
      ],
      reviews,
    );
    expect(listed.map((vulnerability) => vulnerability.id)).toEqual(['DEBIAN-CVE-2026-900005']);
    expect(namesOf(record('DSA-7-1', { upstream: ['CVE-2026-1', 'DEBIAN-CVE-2026-1'] }))).toEqual([
      'DSA-7-1',
      'CVE-2026-1',
      'DEBIAN-CVE-2026-1',
    ]);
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
    expect(sorted(['hw/usb/dev-smartcard-reader.c', 'meson.build'])).toBe('away');
    expect(sorted(['hw/block/virtio-blk.c', 'hw/virtio/virtio-qmp.c'])).toBe('away');
    expect(sorted(['hw/i386/kvm/xen_evtchn.c'])).toBe('away');
    expect(sorted(['hw/ide/ahci.c'])).toBe('away');
    // Nothing to tell by, or a path the rules do not know: left to review.
    expect(sorted([])).toBe('unknown');
    expect(sorted(['include/qemu/osdep.h', 'trace-events'])).toBe('unknown');
    expect(sorted(['util/aio-posix.c'])).toBe('unknown');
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
    for (const [id, verdict] of Object.entries(REVIEWS.reviewed)) {
      expect([id, verdict.length > 20]).toEqual([id, true]);
    }
  });
});
