// The daemon's arguments, as its entry point reads them. The CLI shows them too, and loads this
// module alone: the daemon's other modules are not part of a CLI run.
export const DAEMON_USAGE = 'nullrivet --daemon <config.json> [--check | --test-notifications]';
