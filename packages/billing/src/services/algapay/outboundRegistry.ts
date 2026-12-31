import { registerAlgaPayAuthorizationHandlers } from './authorizationHandlers';
import { registerAlgaPayDelegationMutationHandlers } from './delegationMutationHandlers';
import { registerAlgaPayPublishHandlers } from './publishHandlers';
import { registerAlgaPayRefundHandlers } from './refundHandlers';
import { AlgaPaySyncHandlerRegistry } from './syncRegistryCore';

const outboundServerRegistry = new AlgaPaySyncHandlerRegistry();
let outboundServerRegistryInitialized = false;

/**
 * Outbound-only AlgaPay handler registry for interactive server actions that dispatch outbox
 * commands without loading inbound money-posting / receivables / accounting-sync dependencies.
 */
export function getAlgaPayOutboundSyncHandlerRegistry(): AlgaPaySyncHandlerRegistry {
  if (!outboundServerRegistryInitialized) {
    outboundServerRegistryInitialized = true;
    registerAlgaPayPublishHandlers(outboundServerRegistry);
    registerAlgaPayDelegationMutationHandlers(outboundServerRegistry);
    registerAlgaPayAuthorizationHandlers(outboundServerRegistry);
    registerAlgaPayRefundHandlers(outboundServerRegistry);
  }
  return outboundServerRegistry;
}
