import { parseNetwork } from './sandbox/network/ruleset.ts';

type Env = Readonly<Record<string, string | undefined>>;

// The variables whose proxy the runtime sends a plain http:// request through, this host's
// included.
const PLAIN_PROXY_VARIABLES = ['HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy'];
// The runtime reads no_proxy when it is set and not empty, and NO_PROXY otherwise.
const EXEMPTION_VARIABLES = ['NO_PROXY', 'no_proxy'];

export const isLoopback = (hostname: string): boolean =>
  hostname === 'localhost' || hostname === '[::1]' || /^127(\.\d{1,3}){3}$/.test(hostname);

const bare = (host: string): string => host.replace(/^\[|\]$/g, '').toLowerCase();

const ENTRY_WITH_PORT = /^\[([^\]]+)\](?::(\d+))?$|^([^:]+):(\d+)$/;

// Whether one entry of an exemption list exempts `url`, in the forms the runtime is known to
// honour: `*`, the host, the host with the URL's port, and a network that holds the address. Any
// other form counts as no exemption, so that a request the runtime would still proxy is never
// taken for a direct one.
const exempts = (entry: string, url: URL): boolean => {
  if (entry === '*') return true;
  const host = bare(url.hostname);
  const withPort = ENTRY_WITH_PORT.exec(entry);
  const entryHost = withPort === null ? entry : (withPort[1] ?? withPort[3] ?? '');
  const entryPort = withPort === null ? undefined : (withPort[2] ?? withPort[4]);
  if (entryPort !== undefined) {
    return entryPort === (url.port === '' ? '80' : url.port) && bare(entryHost) === host;
  }
  if (bare(entryHost) === host) return true;
  const network = parseNetwork(bare(entryHost));
  if (network === null) return false;
  const address = parseNetwork(`${host}/${network.prefix}`);
  return address?.family === network.family && address.address === network.address;
};

// Why a request to an http:// URL would reach a proxy of the environment in clear, with the
// credential it carries, or null when it goes direct. The runtime takes HTTP_PROXY or ALL_PROXY for
// every http:// URL, unless the exemption list it reads names the host. Which of NO_PROXY and
// no_proxy it reads differs between runtimes, so the host must be named in each one that is set.
export const plainProxyProblem = (url: URL, env: Env): string | null => {
  if (url.protocol !== 'http:') return null;
  const proxy = PLAIN_PROXY_VARIABLES.find((name) => (env[name] ?? '') !== '');
  if (proxy === undefined) return null;
  const lists = EXEMPTION_VARIABLES.filter((name) => (env[name] ?? '') !== '');
  const missing = lists.filter(
    (name) =>
      !(env[name] ?? '')
        .split(',')
        .map((entry) => entry.trim())
        .some((entry) => entry !== '' && exempts(entry, url)),
  );
  if (lists.length > 0 && missing.length === 0) return null;
  const add = missing.length === 0 ? 'NO_PROXY' : missing.join(' and ');
  return `goes through the proxy of ${proxy} in clear; add ${url.hostname} to ${add}`;
};
