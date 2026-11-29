import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  fixedIn,
  namesOf,
  type Reviews,
  toReview,
  type Vulnerability,
} from '../../scripts/advisories.ts';

const REVIEWS: Reviews = {
  since: '2026-01-01',
  packages: {},
  reviewed: { 'CVE-2026-1': 'reviewed by its upstream name', 'DSA-9-1': 'reviewed by its own' },
};
const QEMU = { ecosystem: 'Debian', only: '9p|virtio-net', why: 'the guest reaches these' };

const advisory = (id: string, fields: Partial<Vulnerability> = {}): Vulnerability => ({
  id,
  published: '2026-06-01T00:00:00Z',
  ...(fields.details === undefined ? { summary: 'a flaw of 9p' } : {}),
  ...fields,
});

describe('the advisories left to review', () => {
  test('are those since the date reviewed from, of the components the sandbox uses', () => {
    const listed = toReview(
      QEMU,
      [
        advisory('DEBIAN-CVE-2026-2'),
        advisory('DEBIAN-CVE-2026-3', { summary: 'a flaw of the NBD server' }),
        advisory('DEBIAN-CVE-2025-4', { published: '2025-12-31T23:59:59Z' }),
        advisory('DEBIAN-CVE-2026-5', { details: 'in VIRTIO-NET, said in the details' }),
      ],
      REVIEWS,
    );
    expect(listed.map((vulnerability) => vulnerability.id)).toEqual([
      'DEBIAN-CVE-2026-2',
      'DEBIAN-CVE-2026-5',
    ]);
  });

  test('leave out one reviewed by any of its names, and take every component of a program watched whole', () => {
    const whole = { ecosystem: 'Debian', why: 'every profile' };
    const listed = toReview(
      whole,
      [
        advisory('DEBIAN-CVE-2026-1'),
        advisory('DSA-7-1', { upstream: ['CVE-2026-1'] }),
        advisory('DSA-9-1'),
        advisory('DEBIAN-CVE-2026-6', { summary: 'a flaw of anything' }),
      ],
      REVIEWS,
    );
    expect(listed.map((vulnerability) => vulnerability.id)).toEqual(['DEBIAN-CVE-2026-6']);
  });

  test('are named by every name they go by, once each, with the releases that fix them', () => {
    const named = advisory('DSA-7-1', { upstream: ['CVE-2026-1', 'DEBIAN-CVE-2026-1'] });
    expect(namesOf(named)).toEqual(['DSA-7-1', 'CVE-2026-1', 'DEBIAN-CVE-2026-1']);
    expect(
      fixedIn(
        advisory('DEBIAN-CVE-2026-1', {
          affected: [
            { package: { ecosystem: 'Debian:13' }, ranges: [{ events: [{ introduced: '0' }] }] },
            {
              package: { ecosystem: 'Debian:14' },
              ranges: [{ events: [{ introduced: '0' }, { fixed: '4.9.7-1' }] }],
            },
          ],
        }),
      ),
    ).toEqual(['Debian:14: 4.9.7-1']);
  });

  test('are read against a list whose every program says why, and every review its verdict', () => {
    const reviews = JSON.parse(
      readFileSync(join(import.meta.dir, '../../scripts/advisories.json'), 'utf8'),
    ) as Reviews;
    expect(reviews.since).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    for (const [name, watched] of Object.entries(reviews.packages)) {
      expect([name, watched.ecosystem, watched.why.length > 0]).toEqual([name, 'Debian', true]);
      if (watched.only !== undefined)
        expect(() => new RegExp(watched.only as string)).not.toThrow();
    }
    for (const [id, verdict] of Object.entries(reviews.reviewed)) {
      expect([id, verdict.length > 20]).toEqual([id, true]);
    }
  });
});
