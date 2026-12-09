import type { BrokerAction } from '../actions.ts';
import { type FirewallDeps, FirewallHandler } from './firewall.ts';
import type { ActionHandler, HandlerContext } from './handler.ts';
import { type SystemdDeps, SystemdHandler } from './systemd.ts';

// The handler of each action the broker carries out, fixed when it is built: an action the broker
// takes without its handler here, or with the handler of another action, does not compile.
export const actionHandlers = (
  firewall: FirewallDeps,
  systemd: SystemdDeps,
  context: HandlerContext,
) =>
  ({
    'firewall.block_ip': new FirewallHandler(firewall, context),
    'systemd.freeze_unit': new SystemdHandler(systemd, context),
  }) satisfies { readonly [A in BrokerAction]: ActionHandler<A> };

export type ActionHandlers = ReturnType<typeof actionHandlers>;
