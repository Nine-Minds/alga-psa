/**
 * Email Services Export
 * 
 * This module provides two distinct email services:
 * 
 * 1. SystemEmailService - For platform/system emails using environment variables
 * 2. TenantEmailService - For tenant-specific business emails using database settings
 */

// System email exports
export { SystemEmailService, getSystemEmailService } from './system/SystemEmailService';
export * from './system/types';
export { resolveSystemEmailState, isSystemEmailConfigured, resolveSystemEmailIntent, getSystemEmailIntentWarning } from './system/systemEmailState';
export { warnOnceIfSystemEmailIntendedButMissing, markSystemEmailIntentWarned } from './system/systemEmailIntentWarning';
export type { SystemEmailState, SystemEmailProviderType } from './system/systemEmailState';

// Tenant email exports
export { TenantEmailService } from './TenantEmailService';
export { DelayedEmailQueue } from './DelayedEmailQueue';
export type {
  DelayedEmailEntry,
  DelayedEmailQueueConfig,
  RedisClientLike,
  RedisClientGetter,
  EmailSendCallback
} from './DelayedEmailQueue';
export {
  reviveQueuedAttachments,
  reviveQueuedAttachmentParams,
} from './queuedAttachments';
export * from './templateProcessors';
export { EmailTemplateRenderError, renderEmailTemplate } from './renderEmailTemplate';
export type { 
  SendEmailParams as TenantEmailParams,
  EmailSettingsValidation 
} from './TenantEmailService';

// Re-export common types for convenience
export type {
  ITemplateProcessor,
  TemplateProcessorOptions,
  EmailTemplateContent
} from './templateProcessors';

export type {
  EmailAddress,
  EmailSendResult
} from './BaseEmailService';

// Ticket-scoped email threading helpers (also used by verification scripts/tests).
export {
  applyTicketThreadHeaders,
  buildTicketThreadHeaders,
  capReferences
} from './BaseEmailService';

// Send-time passes, for the paths that render a template and hand it straight
// to a provider instead of going through BaseEmailService.
export { addGradientFallback } from './branding/gradientFallback';
export {
  embedBrandLogo,
  type EmbedBrandLogoOptions,
  type EmbedBrandLogoResult,
} from './inlineBrandLogo';

// Individual email sending functions
export { sendPasswordResetEmail } from './sendPasswordResetEmail';
export { sendPortalInvitationEmail } from './sendPortalInvitationEmail';
export { sendTeamInvitationEmail } from './sendTeamInvitationEmail';
export { sendTenantRecoveryEmail } from './clientPortalTenantRecoveryEmail';
export type { SendTenantRecoveryEmailOptions, TenantRecoveryTemplateName } from './clientPortalTenantRecoveryEmail';
export { sendVerificationEmail } from './sendVerificationEmail';
export { sendCancellationFeedbackEmail } from './sendCancellationFeedbackEmail';
export { sendVendorSupportRequestEmail } from './sendVendorSupportRequestEmail';
export type {
  VendorSupportCategory,
  VendorSupportRequestData,
} from './sendVendorSupportRequestEmail';

// System email provider factory
export { SystemEmailProviderFactory } from './system/SystemEmailProviderFactory';

// Tenant email provider manager
export { EmailProviderManager } from './providers/EmailProviderManager';
export { TenantEmailOutboundAdapter } from './outbound/TenantEmailOutboundAdapter';
export type { OutboundMailPort, OutboundMailMessage, OutboundMailResult } from './outbound/OutboundMailPort';

// Outbound email diagnostics (provider-dispatched, shared kernel)
export {
  runOutboundEmailDiagnostics,
  runOutboundEmailDiagnosticsWithSettings,
} from './diagnostics/outboundDiagnostics';
export type {
  OutboundDiagnosticsSummary,
  OutboundEmailDiagnosticsOptions,
  OutboundEmailDiagnosticsReport,
  OutboundProviderType,
  OutboundStep,
} from './diagnostics/outboundTypes';

export {
  applyFromNameOverride,
  parseEmailAddress,
  resolveDefaultFromAddress,
  resolveTenantCompanyName,
} from './senderIdentity';

// Shared settings defaults
export {
  createDefaultProviderConfig,
  type EditableEmailProviderType,
} from './providerConfig';
