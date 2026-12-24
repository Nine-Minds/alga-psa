/**
 * @alga-psa/integrations - Components
 */

export * from './csv';
export { IntegrationHealthBanner } from './IntegrationHealthBanner';
export { AccountingMappingManager } from './accounting-mappings';
export type {
  AccountingMappingContext,
  AccountingMappingModule,
  AccountingMappingLoadResult,
  AccountingMappingEntityOption,
  AccountingMappingBulkCreateInput,
  AccountingMappingBulkCreateResult
} from './accounting-mappings/types';
export {
  EmailProviderConfiguration,
  EmailBlocklist,
  EmailSenderAddressesCard,
  EmailSenderCardsProvider,
  EmailSenderRoutingCard,
  OutboundEmailDiagnosticsDialog,
  INBOUND_DEFAULTS_WARNING,
  providerNeedsInboundDefaults,
  InboundTicketDefaultsManager,
  // Gmail provider components
  useOAuthPopup,
  BasicConfigCard,
  ProcessingSettingsCard,
  OAuthSection,
  baseGmailProviderSchema,
  // Provider form components
  GmailProviderForm,
  ImapProviderForm,
  MicrosoftProviderForm
} from './email';
export type { EmailProvider, MicrosoftEmailProviderConfig, GoogleEmailProviderConfig, ImapEmailProviderConfig, PublicEmailProvider, PublicMicrosoftConfig, PublicGoogleConfig, PublicImapConfig } from './email/types';
export type { BaseGmailProviderFormData, CEGmailProviderFormData } from './email/providers/gmail/schemas';
export * from './settings';
