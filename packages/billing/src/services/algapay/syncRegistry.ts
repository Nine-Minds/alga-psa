import { registerAlgaPayDelegationMutationHandlers } from './delegationMutationHandlers';
import { registerAlgaPayMoneyPostingHandlers } from './moneyPostingHandlers';
import { registerAlgaPayPublishHandlers } from './publishHandlers';
import { AlgaPaySyncHandlerRegistry } from './syncRegistryCore';

export * from './syncRegistryCore';

const defaultServerRegistry = new AlgaPaySyncHandlerRegistry();
let defaultServerRegistryInitialized = false;

/**
 * Process-wide AlgaPay sync handler registry used by the background job runner.
 * Automatically registers built-in domain handlers (S7 publish handlers and subsequent slices).
 */
export function getAlgaPaySyncHandlerRegistry(): AlgaPaySyncHandlerRegistry {
  if (!defaultServerRegistryInitialized) {
    defaultServerRegistryInitialized = true;
    registerAlgaPayPublishHandlers(defaultServerRegistry);
    registerAlgaPayDelegationMutationHandlers(defaultServerRegistry);
    registerAlgaPayMoneyPostingHandlers(defaultServerRegistry);
  }
  return defaultServerRegistry;
}
