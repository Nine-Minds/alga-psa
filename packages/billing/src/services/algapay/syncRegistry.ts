import { registerAlgaPayConfirmationHandlers } from './confirmationHandlers';
import { registerAlgaPayDelegationMutationHandlers } from './delegationMutationHandlers';
import { registerAlgaPayDeliveryHandlers } from './deliveryHandlers';
import { registerAlgaPayMoneyPostingHandlers } from './moneyPostingHandlers';
import { registerAlgaPayPublishHandlers } from './publishHandlers';
import { AlgaPaySyncHandlerRegistry } from './syncRegistryCore';

export * from './syncRegistryCore';

const defaultServerRegistry = new AlgaPaySyncHandlerRegistry();
let defaultServerRegistryInitialized = false;

/**
 * Process-wide AlgaPay sync handler registry used by the background job runner.
 * Automatically registers built-in domain handlers (S7 publish, S8 delivery, S9 delegation
 * mutation, S10 automatic debit confirmation, and S11 money posting handlers).
 */
export function getAlgaPaySyncHandlerRegistry(): AlgaPaySyncHandlerRegistry {
  if (!defaultServerRegistryInitialized) {
    defaultServerRegistryInitialized = true;
    registerAlgaPayPublishHandlers(defaultServerRegistry);
    registerAlgaPayDeliveryHandlers(defaultServerRegistry);
    registerAlgaPayDelegationMutationHandlers(defaultServerRegistry);
    registerAlgaPayConfirmationHandlers(defaultServerRegistry);
    registerAlgaPayMoneyPostingHandlers(defaultServerRegistry);
  }
  return defaultServerRegistry;
}
