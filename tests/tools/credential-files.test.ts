import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  credentialsAt,
  credentialsFilter,
  homeDirectories,
  locateCredentials,
} from '../../src/tools/credential-files.ts';

const HOME = '/home/user';
const at = (path: string): string | undefined => credentialsAt(path, [HOME]);

describe('credentialsAt', () => {
  test('finds the files of credentials by their names, wherever they are', () => {
    for (const path of [
      '/work/app/.env',
      '/work/app/.env.production',
      '/srv/.netrc',
      '/work/.npmrc',
      '/work/.git-credentials',
      '/backup/.aws/credentials',
      '/backup/.docker/config.json',
    ]) {
      expect(at(path)).toBe('a file of credentials, by its name');
    }
    for (const path of ['/srv/tls/server.key', '/srv/tls/chain.pem', '/backup/keys/id_ed25519']) {
      expect(at(path)).toBe('a private key or a certificate, by its name');
    }
  });

  test('finds what the directories of credentials of the home hold, and the directories', () => {
    expect(at(`${HOME}/.ssh`)).toBe('SSH keys and their configuration');
    expect(at(`${HOME}/.ssh/config`)).toBe('SSH keys and their configuration');
    expect(at(`${HOME}/.gnupg/private-keys-v1.d/a.key`)).toBeDefined();
    expect(at(`${HOME}/.config/gh/hosts.yml`)).toBe("the GitHub CLI's credentials");
    expect(at(`${HOME}/.kube/config`)).toBe('Kubernetes credentials');
    expect(at(`${HOME}/.aws/config`)).toBe('AWS credentials');
    expect(at(`${HOME}/.SSH/id_custom`)).toBe('SSH keys and their configuration');
  });

  test('finds the credentials of the system and the environment of processes', () => {
    expect(at('/etc/shadow')).toBe('password hashes of the system');
    expect(at('/etc/gshadow-')).toBe('password hashes of the system');
    expect(at('/etc/ssh/ssh_host_ed25519_key')).toBe('an SSH host private key');
    expect(at('/proc/1234/environ')).toContain("a process's environment");
    expect(at('/proc/self/task/77/environ')).toContain("a process's environment");
  });

  test('leaves other files alone', () => {
    for (const path of [
      '/work/app/.env.example',
      '/work/app/src/env.ts',
      `${HOME}/notes.txt`,
      `${HOME}/.config/nvim/init.lua`,
      `${HOME}/.sshrc`,
      '/var/log/syslog',
      '/etc/ssh/sshd_config',
      '/etc/ssh/ssh_host_ed25519_key.pub',
      '/etc/passwd',
      '/proc/1234/status',
      '/work/credentials',
    ]) {
      expect(at(path)).toBeUndefined();
    }
  });
});

describe('locateCredentials', () => {
  let home: string;

  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), 'nullrivet-home-')));
    mkdirSync(join(home, '.ssh'));
    writeFileSync(join(home, '.ssh', 'id_rsa'), 'key\n');
    writeFileSync(join(home, 'notes.txt'), 'notes\n');
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  test('follows links to the file the read reaches', () => {
    symlinkSync(join(home, '.ssh', 'id_rsa'), join(home, 'innocent.txt'));
    expect(locateCredentials(join(home, 'innocent.txt'), [home])).toEqual({
      path: join(home, '.ssh', 'id_rsa'),
      what: 'a private key or a certificate, by its name',
    });
    expect(locateCredentials(join(home, 'notes.txt'), [home])).toBeUndefined();
  });

  test('finds a link named as credentials, wherever it leads, and a home reached through a link', () => {
    symlinkSync(join(home, 'notes.txt'), join(home, '.env'));
    expect(locateCredentials(join(home, '.env'), [home])).toEqual({
      path: join(home, 'notes.txt'),
      what: 'a file of credentials, by its name',
    });
    const linkedHome = `${home}-link`;
    symlinkSync(home, linkedHome);
    try {
      expect(
        locateCredentials(join(home, '.ssh', 'config'), homeDirectories(linkedHome))?.what,
      ).toBe('SSH keys and their configuration');
    } finally {
      rmSync(linkedHome);
    }
  });

  test('a search filter finds the same, through a link on the file or on its directory', () => {
    const project = join(home, 'project');
    mkdirSync(project);
    writeFileSync(join(project, 'app.ts'), 'x\n');
    symlinkSync(join(home, '.ssh', 'id_rsa'), join(project, 'notes.txt'));
    symlinkSync(join(home, '.ssh'), join(project, 'keys'));
    const filter = credentialsFilter([home]);
    expect(filter(join(project, 'app.ts'))).toBeUndefined();
    expect(filter(join(project, 'notes.txt'))?.path).toBe(join(home, '.ssh', 'id_rsa'));
    // As a search of the index lists a tracked file whose directory became a link.
    expect(filter(join(project, 'keys', 'config'))).toEqual({
      path: join(home, '.ssh', 'config'),
      what: 'SSH keys and their configuration',
    });
    expect(filter(join(project, 'gone.txt'))).toBeUndefined();
  });
});
