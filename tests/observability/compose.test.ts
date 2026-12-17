import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

// What the observability stack must hold however it is changed: images pinned, the services on a
// network with no route out of the host, the gateway the only way in, on 127.0.0.1 alone and to no
// page of another origin, and Grafana signed in, with nothing of it sent out of the host.

const OBSERVABILITY = resolve(import.meta.dir, '../../observability');
const read = (file: string): string => readFileSync(join(OBSERVABILITY, file), 'utf8');

interface Service {
  image: string;
  command?: string[];
  ports?: string[];
  networks?: string[] | Record<string, { ipv4_address?: string } | null>;
  network_mode?: string;
  environment?: Record<string, string>;
  user?: string;
  read_only?: boolean;
  cap_drop?: string[];
  security_opt?: string[];
  volumes?: string[];
}
interface Compose {
  services: Record<string, Service>;
  networks?: Record<
    string,
    {
      internal?: boolean;
      enable_ipv6?: boolean;
      driver_opts?: Record<string, string>;
      ipam?: { config?: { subnet?: string; ip_range?: string }[] };
    }
  >;
}

const networksOf = (service: Service): string[] =>
  Array.isArray(service.networks) ? service.networks : Object.keys(service.networks ?? {});
const addressOf = (service: Service): string | undefined =>
  Array.isArray(service.networks) ? undefined : service.networks?.observability?.ipv4_address;
const ipv4 = (address: string): number =>
  address.split('.').reduce((value, part) => value * 256 + Number(part), 0);
const within = (address: string, range: string): boolean => {
  const [base, bits] = range.split('/');
  const size = 2 ** (32 - Number(bits));
  const start = ipv4(base as string);
  return ipv4(address) >= start && ipv4(address) < start + size;
};

// Each `server { ... }` block of the gateway's configuration, with what it nests.
const serverBlocks = (text: string): string[] => {
  const blocks: string[] = [];
  const opening = /\bserver\s*\{/g;
  for (let match = opening.exec(text); match !== null; match = opening.exec(text)) {
    let depth = 1;
    let end = match.index + match[0].length;
    for (; depth > 0 && end < text.length; end++) {
      if (text[end] === '{') depth++;
      if (text[end] === '}') depth--;
    }
    blocks.push(text.slice(match.index, end));
    opening.lastIndex = end;
  }
  return blocks;
};

const collecting = Bun.YAML.parse(read('compose.yaml')) as Compose;
const grafana = Bun.YAML.parse(read('compose.grafana.yaml')) as Compose;
// Each service once; compose.grafana.yaml adds only a port to the gateway.
const { gateway: _, ...added } = grafana.services;
const services = { ...collecting.services, ...added };
const SERVICE_OF_PORT: Record<string, string> = {
  4318: 'collector',
  3200: 'tempo',
  9090: 'prometheus',
  3000: 'grafana',
};
const published = [
  ...(collecting.services.gateway?.ports ?? []),
  ...(grafana.services.gateway?.ports ?? []),
];

describe('the observability stack', () => {
  test('pins every image by version and digest', () => {
    expect(Object.keys(grafana.services.gateway ?? {})).toEqual(['ports']);
    for (const [name, service] of Object.entries(services)) {
      expect(`${name} ${service.image}`).toMatch(/^\S+ [\w./-]+:[\w.-]+@sha256:[0-9a-f]{64}$/);
    }
  });

  test('publishes ports from the gateway alone, each on 127.0.0.1', () => {
    for (const [name, service] of Object.entries(services)) {
      if (name !== 'gateway') expect(`${name} ${service.ports ?? 'none'}`).toBe(`${name} none`);
    }
    expect(published.length).toBeGreaterThan(0);
    for (const port of published) expect(port).toMatch(/^127\.0\.0\.1:(\d+):\1$/);
  });

  test('keeps the services on a network with no route out of the host, and no address of it', () => {
    expect(collecting.networks?.observability?.internal).toBe(true);
    // Without it the host has an address on the network: its processes reach the services
    // without the gateway, and the services reach the host's.
    expect(
      collecting.networks?.observability?.driver_opts?.[
        'com.docker.network.bridge.gateway_mode_ipv4'
      ],
    ).toBe('isolated');
    // The host's Docker may turn IPv6 on for every network, and the gateway mode is of IPv4: the
    // host would have an IPv6 address on the network.
    for (const network of ['observability', 'edge']) {
      expect(`${network} ${collecting.networks?.[network]?.enable_ipv6}`).toBe(`${network} false`);
    }
    // A second file's network of the same name would be merged into this one.
    expect(grafana.networks).toBeUndefined();
    for (const [name, service] of Object.entries(services)) {
      expect(`${name} ${service.network_mode ?? 'none'}`).toBe(`${name} none`);
      if (name !== 'gateway')
        expect(`${name} ${networksOf(service)}`).toBe(`${name} observability`);
    }
  });

  test("gives each service a fixed address of that network, apart from the gateway's", () => {
    const [config] = collecting.networks?.observability?.ipam?.config ?? [];
    const subnet = config?.subnet ?? '';
    const dynamic = config?.ip_range ?? '';
    expect(subnet).toMatch(/^\d+\.\d+\.\d+\.\d+\/\d+$/);
    expect(dynamic).toMatch(/^\d+\.\d+\.\d+\.\d+\/\d+$/);
    const addresses = Object.entries(services)
      .filter(([name]) => name !== 'gateway')
      .map(([name, service]) => [name, addressOf(service) ?? ''] as const);
    for (const [name, address] of addresses) {
      expect(`${name} ${within(address, subnet)} ${within(address, dynamic)}`).toBe(
        `${name} true false`,
      );
    }
    expect(new Set(addresses.map(([, address]) => address)).size).toBe(addresses.length);
  });

  test('gives the gateway no outbound translation, no root, no capability and no writes', () => {
    const gateway = collecting.services.gateway as Service;
    expect(gateway.networks).toEqual(['observability', 'edge']);
    expect(
      collecting.networks?.edge?.driver_opts?.['com.docker.network.bridge.enable_ip_masquerade'],
    ).toBe('false');
    expect(gateway.user).toMatch(/^[1-9]\d*:[1-9]\d*$/);
    expect(gateway.read_only).toBe(true);
    expect(gateway.cap_drop).toEqual(['ALL']);
    expect(gateway.security_opt).toContain('no-new-privileges:true');
  });

  test("passes each published port to its service's fixed address, by the loopback's names alone", () => {
    const conf = read('gateway.conf');
    // No resolver, which could give a stopped service's name another host's address, and no TCP
    // passing, which would read no name.
    expect(conf).not.toMatch(/^\s*resolver\s/m);
    expect(conf).not.toMatch(/\bstream\s*\{/);
    const servers = serverBlocks(conf).map((block) => ({
      listens: [...block.matchAll(/listen (\d+)( default_server)?;/g)].map(
        ([, port, fallback]) => ({
          port,
          fallback: fallback !== undefined,
        }),
      ),
      names: /server_name ([^;]+);/.exec(block)?.[1],
      upstream: /proxy_pass http:\/\/([^;]+);/.exec(block)?.[1],
      returns: /return (\d+);/.exec(block)?.[1],
    }));
    const ports = published.map((port) => port.split(':')[1] as string);
    const byAddress = new Map(
      Object.entries(services).map(([name, service]) => [addressOf(service), name]),
    );
    for (const port of ports) {
      const fallback = servers.filter((server) =>
        server.listens.some((listen) => listen.port === port && listen.fallback),
      );
      expect(fallback.map(({ returns, upstream }) => ({ returns, upstream }))).toEqual([
        { returns: '421', upstream: undefined },
      ]);
      const taken = servers.filter((server) =>
        server.listens.some((listen) => listen.port === port && !listen.fallback),
      );
      expect(taken.map(({ names }) => names)).toEqual(['127.0.0.1 localhost']);
      const [address, upstreamPort] = (taken[0]?.upstream ?? '').split(':');
      expect(`${port} ${byAddress.get(address) ?? address} ${upstreamPort}`).toBe(
        `${port} ${SERVICE_OF_PORT[port]} ${port}`,
      );
    }
  });

  test('refuses a page of another origin on every port, and Prometheus allows none', () => {
    const conf = read('gateway.conf');
    // A request without an origin, or whose origin is the address it was sent to, alone.
    expect(
      /map "\$http_origin \$http_host" \$foreign_origin \{([^}]*)\}/.exec(conf)?.[1]?.trim(),
    ).toBe(['default 1;', '"~^ " 0;', '"~^http://(\\S+) \\1$" 0;'].join('\n    '));
    const taken = serverBlocks(conf).filter((block) => !block.includes('default_server'));
    expect(taken.length).toBe(published.length);
    for (const block of taken) {
      const port = /listen (\d+);/.exec(block)?.[1];
      expect(`${port} ${/if \(\$foreign_origin\) \{\s*return 403;\s*\}/.test(block)}`).toBe(
        `${port} true`,
      );
    }
    expect(collecting.services.prometheus?.command).toContain('--web.cors.origin=');
  });

  test("requires Grafana's admin's password, and turns off anonymous use and what leaves the host", () => {
    const environment = grafana.services.grafana?.environment ?? {};
    expect(environment.GF_SECURITY_ADMIN_PASSWORD).toMatch(/^\$\{GRAFANA_ADMIN_PASSWORD:\?.+\}$/);
    expect(environment).toMatchObject({
      GF_AUTH_ANONYMOUS_ENABLED: 'false',
      GF_USERS_ALLOW_SIGN_UP: 'false',
      GF_USERS_ALLOW_ORG_CREATE: 'false',
      GF_SECURITY_DISABLE_GRAVATAR: 'true',
      GF_ANALYTICS_REPORTING_ENABLED: 'false',
      GF_ANALYTICS_CHECK_FOR_UPDATES: 'false',
      GF_ANALYTICS_CHECK_FOR_PLUGIN_UPDATES: 'false',
      GF_PLUGINS_PREINSTALL_DISABLED: 'true',
      GF_PLUGINS_PLUGIN_ADMIN_ENABLED: 'false',
      GF_NEWS_NEWS_FEED_ENABLED: 'false',
      GF_SNAPSHOTS_EXTERNAL_ENABLED: 'false',
      GF_PUBLIC_DASHBOARDS_ENABLED: 'false',
    });
  });

  test("gives Grafana the stack's Prometheus and Tempo, by fixed uids, not editable", () => {
    const { datasources } = Bun.YAML.parse(
      read('grafana/provisioning/datasources/datasources.yaml'),
    ) as {
      datasources: { uid: string; type: string; url: string; editable: boolean }[];
    };
    expect(
      datasources.map(({ uid, type, url, editable }) => ({ uid, type, url, editable })),
    ).toEqual([
      { uid: 'prometheus', type: 'prometheus', url: 'http://prometheus:9090', editable: false },
      { uid: 'tempo', type: 'tempo', url: 'http://tempo:3200', editable: false },
    ]);
  });

  test("turns off Tempo's report of its use", () => {
    const tempo = Bun.YAML.parse(read('tempo.yaml')) as {
      usage_report?: { reporting_enabled?: boolean };
    };
    expect(tempo.usage_report?.reporting_enabled).toBe(false);
  });

  test('keeps the file of the password out of the repository', () => {
    const git = (args: string[]) =>
      Bun.spawnSync(['git', ...args], { cwd: OBSERVABILITY, stdout: 'pipe', stderr: 'pipe' });
    const tracked = git(['ls-files', '--', '.']).stdout.toString().split('\n');
    expect(tracked.filter((file) => /(^|\/)\.env/.test(file))).toEqual([]);
    expect(git(['check-ignore', '-q', '.env']).exitCode).toBe(0);
  });
});
