import { FAMILY_ADAPTERS } from '../providers/catalog.ts';
import type { ProviderFamily } from '../providers/types.ts';

// What a task's environment holds, named one by one: the daemon's environment may hold the keys
// of every provider and the credentials of its channels, and a task gets none of them but the key
// of its own model's family, with that family's settings.
const PASSED = [
  'HOME',
  'PATH',
  'XDG_RUNTIME_DIR',
  'DBUS_SESSION_BUS_ADDRESS',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
  'NODE_EXTRA_CA_CERTS',
];

// Whether a task of a model of `family` is given the variable `name`.
export const passedToTask = (name: string, family: ProviderFamily): boolean =>
  PASSED.includes(name) ||
  name === FAMILY_ADAPTERS[family].apiKeyEnv ||
  name.startsWith(`NULLRIVET_${family.toUpperCase()}_`);

// Whether a task of any family is given it.
export const passedToSomeTask = (name: string): boolean =>
  (Object.keys(FAMILY_ADAPTERS) as ProviderFamily[]).some((family) => passedToTask(name, family));
