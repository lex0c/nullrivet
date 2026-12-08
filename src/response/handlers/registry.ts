import type { BrokerAction } from '../actions.ts';
import { type FirewallDeps, FirewallHandler } from './firewall.ts';
import type { ActionHandler, HandlerContext } from './handler.ts';

// The handler of each action the broker carries out, fixed when it is built: an action the broker
// takes without its handler here, or with the handler of another action, does not compile.
export const actionHandlers = (deps: FirewallDeps, context: HandlerContext) =>
  ({
    'firewall.block_ip': new FirewallHandler(deps, context),
  }) satisfies { readonly [A in BrokerAction]: ActionHandler & { readonly action: A } };

export type ActionHandlers = ReturnType<typeof actionHandlers>;
