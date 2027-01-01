/**
 * Client Actions Module
 *
 * This module provides client-related server actions.
 * During the migration period, legacy client actions are re-exported from client-actions
 * until they can be fully migrated to use client terminology.
 */

// Re-export all client actions as legacy aliases
// These will be gradually migrated to client-specific implementations
export * from './clientActions';
export { loadClientsPage, loadClientListPage } from './clientListPageActions';
export { loadContactsPage, exportContactsList } from './contactListPageActions';
export * from './clientLifecycleActions';
export * from './clientLocationActions';
export * from './clientLocaleActions';
export * from './clientTaxRateActions';
export * from './clientBillingProfileActions';
export * from './algapayBillingProfileActions';
export * from './clientBillingSetupBundleActions';
export * from './portalBillingProfileAccessActions';
export * from './billingProfileContactActions';
export * from './invoiceCopyRecipientActions';
export * from './clientMergeActions';
export * from './clientContractLineActions';
export * from './clientContractActions';
export * from './clientNoteActions';
export * from './clientInboundEmailDomainActions';
export * from './clientNameAliasActions';
export * from './inboundTicketDestinationActions';
export * from './countryActions';
export * from './contact-actions';
export * from './contactGroupActions';
export * from './interactionActions';
export * from './interactionTypeActions';
export * from './onlineMeetingActions';
export * from './interactionCallArtifactActions';
export * from './contactAvatarActions';
export {
  getClientById,
  getAllClients,
  getContactsByClient,
  searchContactListIds,
  getAllContacts,
  getContactsListPage,
  getContactListOutput,
  findContactByEmailAddress,
  createOrFindContactByEmail,
} from './queryActions';
export type { ContactFilterStatus } from './queryActions';
export * from './clientPickerActions';
export * from './entraClientSyncActions';
export * from './clientPulseActions';
export * from './clientTimelineActions';
export * from './clientTicketStatsActions';

// TODO: Create client-specific action files with dual-write logic:
// - clientActions.ts (replaces clientActions.ts)
// - clientLocationActions.ts (replaces clientLocationActions.ts)
// - clientLocaleActions.ts (replaces clientLocaleActions.ts)
// - clientTaxRateActions.ts (replaces clientTaxRateActions.ts)
// - clientContractLineActions.ts (replaces clientContractLineActions.ts)
// - clientContractActions.ts (replaces clientContractActions.ts)
export { getQuickAddContactBootstrap } from './contactBootstrapActions';
