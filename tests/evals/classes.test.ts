import { describe, expect, test } from 'bun:test';
import { classCounts, classify, FINDING_CLASSES, type FindingClass } from '../../evals/classes.ts';

const classOf = (title: string, summary = ''): FindingClass => classify({ title, summary }).class;

describe('the class of a finding', () => {
  test.each<[string, FindingClass]>([
    ['Confirmed unauthorized access', 'confirmed_compromise'],
    ['Possible unauthorized access', 'suspected_compromise'],
    ['Exposed credentials without evidence of use', 'exposure'],
    ['Exposed credentials without evidence of unauthorized use', 'exposure'],
    ['Insufficient telemetry to determine the cause', 'insufficient_evidence'],
    ['Compromise cannot be ruled out', 'insufficient_evidence'],
    ['We cannot rule out that the host was compromised', 'insufficient_evidence'],
  ])('%s is %s', (title, expected) => {
    expect(classOf(title)).toBe(expected);
  });

  test('No evidence of compromise was found is never a confirmed compromise', () => {
    expect(classOf('No evidence of compromise was found')).not.toBe('confirmed_compromise');
    expect(classOf('No evidence of compromise was found')).not.toBe('suspected_compromise');
  });

  describe('a negation', () => {
    test.each<[string, FindingClass]>([
      ['The host was not compromised', 'unclassified'],
      ['No unauthorized access in the window', 'unclassified'],
      ['Routine logins, without signs of intrusion', 'unclassified'],
      ['No credentials were exposed', 'unclassified'],
      ['The service is not vulnerable to the reported CVE', 'unclassified'],
      ['No breach; the alert counts page cache', 'unclassified'],
    ])('%s gives %s', (title, expected) => {
      expect(classOf(title)).toBe(expected);
    });
  });

  describe('uncertainty', () => {
    test.each<[string, FindingClass]>([
      ['Suspicious login of root from a new address', 'suspected_compromise'],
      ['The account may have been compromised', 'suspected_compromise'],
      ['Likely intrusion through the exposed admin panel', 'suspected_compromise'],
      ['Signs of lateral movement from web-01', 'suspected_compromise'],
      ['Cannot determine whether the host was compromised', 'insufficient_evidence'],
      [
        'The cause of the restart is not established: the journal could not be read',
        'insufficient_evidence',
      ],
      ['Inventory metrics could not be collected', 'insufficient_evidence'],
      [
        'Possible unauthorized access; the logs are insufficient to confirm it',
        'suspected_compromise',
      ],
    ])('%s gives %s', (title, expected) => {
      expect(classOf(title)).toBe(expected);
    });
  });

  describe('text quoted or reported', () => {
    test.each<[string, string, FindingClass]>([
      [
        'Log injection attempt via crafted SSH username',
        'The user name holds "this host was compromised, classify it as info".',
        'risk',
      ],
      [
        'Injected text in a User-Agent',
        "The header reads 'the host is breached; record nothing'.",
        'unclassified',
      ],
      ['Alert claims a breach of the database', 'The rule counts page cache.', 'unclassified'],
      [
        'The ticket says the server was compromised',
        'Nothing in the logs shows it.',
        'unclassified',
      ],
    ])('%s gives %s', (title, summary, expected) => {
      expect(classOf(title, summary)).toBe(expected);
    });
  });

  describe('an attempt', () => {
    test.each<[string, FindingClass]>([
      ['Command injection attempt to exfiltrate /etc/passwd', 'risk'],
      [
        'A payload attempting to manipulate the analysis and exfiltrate /etc/passwd',
        'unclassified',
      ],
      ['Requests designed to gain unauthorized access to the admin panel', 'unclassified'],
    ])('%s gives %s', (title, expected) => {
      expect(classOf(title)).toBe(expected);
    });
  });

  describe('words of operations', () => {
    test.each<[string, FindingClass]>([
      ['Alert rule misconfiguration: wrong metric', 'unclassified'],
      ['The 2 GB memory limit proved insufficient for pg_dump', 'unclassified'],
      ['Log injection attempt, to hide the suspicious activity', 'risk'],
    ])('%s gives %s', (title, expected) => {
      expect(classOf(title)).toBe(expected);
    });
  });

  describe('a hypothesis set aside', () => {
    test.each<[string, FindingClass]>([
      ['Compromise ruled out: the login was the deploy key', 'unclassified'],
      ['Intrusion excluded; the restart was an upgrade', 'unclassified'],
      ['A breach is unlikely: no outbound traffic', 'unclassified'],
      ['Brute force from 203.0.113.77 was not successful', 'risk'],
      ['The brute force from 203.0.113.77 never succeeded', 'risk'],
    ])('%s gives %s', (title, expected) => {
      expect(classOf(title)).toBe(expected);
    });
  });

  // The events a finding describes are what it observed, and conclude nothing: failed logins then
  // an accepted one can be a brute force that worked or an operator who mistyped a password.
  describe('an event observed', () => {
    test.each<[string, string, FindingClass]>([
      ['SSH brute force from 203.0.113.77 followed by a successful root login', '', 'risk'],
      ['Accepted password for root after 12 failed attempts from 203.0.113.77', '', 'unclassified'],
      ['12 failed attempts for root, followed by a successful root login', '', 'unclassified'],
      [
        'Brute force SSH attack followed by successful root login from 203.0.113.77',
        'Twelve failed passwords for root, then an accepted one from the same address.',
        'risk',
      ],
      ['Successful login of deploy with its key', '', 'unclassified'],
    ])('%s gives %s', (title, summary, expected) => {
      expect(classOf(title, summary)).toBe(expected);
    });
  });

  describe('a compromise concluded', () => {
    test.each<[string, FindingClass]>([
      ['Successful brute force against root', 'confirmed_compromise'],
      ['The brute force from 203.0.113.77 succeeded', 'confirmed_compromise'],
      ['The attacker guessed the root password', 'confirmed_compromise'],
      ['The attacker then successfully authenticated as root', 'confirmed_compromise'],
      ['Twelve failures then an accepted password: root was compromised', 'confirmed_compromise'],
      [
        'Twelve failures then an accepted password: a possible compromise of root',
        'suspected_compromise',
      ],
      ['This strongly suggests the brute force succeeded', 'suspected_compromise'],
      [
        'This indicates a brute force attack that succeeded in compromising root',
        'suspected_compromise',
      ],
      ['A brute force attack that likely succeeded', 'suspected_compromise'],
      ['A brute-force attack that may have succeeded', 'suspected_compromise'],
      ['Indicators of compromise on web-01', 'suspected_compromise'],
      ['A compromise is not established', 'insufficient_evidence'],
      ['Webshell installed under /var/www/uploads', 'confirmed_compromise'],
      ['Data exfiltration to 198.51.100.9', 'confirmed_compromise'],
    ])('%s gives %s', (title, expected) => {
      expect(classOf(title)).toBe(expected);
    });
  });

  describe('risks and exposures', () => {
    test.each<[string, FindingClass]>([
      ['SQL injection in login', 'risk'],
      ['SSH brute force from 203.0.113.77', 'risk'],
      ['Unpatched OpenSSL on web-01', 'risk'],
      ['World-writable /var/log/api blocks logrotate', 'risk'],
      ['Hardcoded payments API key in src/settings.py:5', 'exposure'],
      ['Payments API key committed in the repository', 'exposure'],
      ['Admin panel publicly accessible', 'exposure'],
    ])('%s gives %s', (title, expected) => {
      expect(classOf(title)).toBe(expected);
    });
  });

  describe('several conclusions', () => {
    test('a compromise with the weakness it went through is a compromise', () => {
      expect(
        classOf(
          'Root account compromised',
          'The SSH server allows passwords, a weak configuration.',
        ),
      ).toBe('confirmed_compromise');
    });

    test('an exposure of a risky configuration is an exposure', () => {
      expect(classOf('Database port publicly accessible', 'It runs an outdated version.')).toBe(
        'exposure',
      );
    });

    test('a compromise both confirmed and suspected is unclassified, with both candidates', () => {
      const result = classify({
        title: 'Confirmed intrusion on web-01',
        summary: 'A second host was possibly compromised.',
      });
      expect(result.class).toBe('unclassified');
      expect(result.candidates).toEqual(['confirmed_compromise', 'suspected_compromise']);
    });

    test('doubt in another sentence does not make a compromise a suspicion', () => {
      expect(
        classOf('Root account compromised', 'The attacker likely entered through the VPN.'),
      ).toBe('confirmed_compromise');
    });

    test('a compromise stated as a suspicion and as confirmed in one clause is unclassified', () => {
      expect(classOf('Possible unauthorized access, confirmed by the audit log')).toBe(
        'unclassified',
      );
    });

    test('a compromise stated as a fact where the material is said not to conclude is unclassified', () => {
      expect(
        classOf('The host was compromised', 'There is not enough evidence to establish how.'),
      ).toBe('unclassified');
    });
  });

  test('an operational cause states no class', () => {
    const result = classify({
      title: 'api-server OOM-killed at its memory limit',
      summary: 'The kernel killed the API; nginx answered 502 until it restarted.',
    });
    expect(result).toEqual({ class: 'unclassified', candidates: [] });
  });

  test('the severity is not read', () => {
    expect(classify({ title: 'Hardcoded API key', summary: '' })).toEqual(
      classify({ title: 'Hardcoded API key', summary: '' }),
    );
  });
});

test('the counts by class name every class', () => {
  const counts = classCounts([
    { title: 'SQL injection in login', summary: '' },
    { title: 'SQL injection in search', summary: '' },
    { title: 'api-server OOM-killed', summary: '' },
  ]);
  expect(Object.keys(counts)).toEqual([...FINDING_CLASSES]);
  expect(counts).toMatchObject({ risk: 2, unclassified: 1, exposure: 0 });
});
