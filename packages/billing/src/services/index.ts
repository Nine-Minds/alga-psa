/**
 * @alga-psa/billing - Services
 *
 * Business logic services for billing operations (tax calculation, invoice generation).
 */

export { TaxService } from './taxService';
export {
  resolveInvoiceBillingRecipient,
  type InvoiceBillingRecipient,
  type InvoiceBillingRecipientSource,
} from './invoiceBillingRecipientService';
export { ensureInvoiceEmailLinks } from './ensureInvoiceEmailLinks';
export { authorizeInvoicesForZip, InvoiceZipAccessDeniedError } from '../lib/invoiceZipAuthorization';
export { BillingEngine } from '../lib/billing/billingEngine';
export { recalculateQuoteFinancials, resolveQuoteItemTaxesIfIncluded } from './quoteCalculationService';
export { getClientIdFromPortalUser, hasClientBillingReadPermission } from './clientPortalAccess';
export {
  decideQuote,
  listQuoteDecisions,
  authorizePortalUserForQuote,
  type DecideQuoteInput,
  type QuoteDecisionAction,
  type QuoteDecisionActor,
  type QuoteDecisionContext,
  type QuoteDecisionForbiddenReason,
  type QuoteDecisionMethod,
  type QuoteDecisionResult,
  type QuoteDecisionSelections,
  type QuoteDecisionSigner,
  type QuoteDecisionTotals,
  type PortalQuoteAccessResult,
} from './quoteDecisionService';
export {
  PDFGenerationService,
  createPDFGenerationService,
  publishGeneratedDocumentsToClient,
  publishGeneratedDocumentsToClientWithDb,
  type StoredPdfResult,
} from './pdfGenerationService';
export {
  getStoredInvoicePdf,
  InvoicePdfDeliveryError,
  type InvoicePdfDeliveryStage,
  type InvoicePdfDeliveryOptions,
} from './invoicePdfDeliveryService';
export {
  finalizeLinkAcceptedQuote,
  type FinalizeLinkAcceptedQuoteResult,
} from './quoteAcceptanceFinalizationService';
export {
  notifyMspOfQuoteDecision,
  QUOTE_DECISION_NOTIFICATION_LEDGER,
  type QuoteDecisionNotificationInput,
} from './quoteDecisionNotificationService';
export {
  enqueueQuoteDecisionMspNotification,
  QUOTE_DECISION_MSP_NOTIFICATION_JOB,
  type QuoteDecisionMspNotificationJobData,
} from './quoteDecisionNotificationJob';
export { generatePendingQuoteImagePreviews, loadQuoteLineThumbnails } from './quoteLineImageService';
export { loadQuoteAcceptance, type QuoteAcceptanceDetails } from '../lib/quoteAcceptance';
export {
  buildQuoteConversionPreview,
  convertQuoteToDraftContract,
  convertQuoteToDraftContractAndInvoice,
  convertQuoteToDraftInvoice,
  convertQuoteToDraftSalesOrder,
  type QuoteToContractConversionResult,
  type QuoteToBothConversionResult,
  type QuoteToInvoiceConversionResult,
  type QuoteToSalesOrderConversionResult,
} from './quoteConversionService';
export {
  ContractLineServiceConfigurationService,
  MidPeriodTrueUpError,
  RecurringUnitRevisionError,
  isRecurringUnitRevisionError,
  type MidPeriodTrueUpRequest,
  type UpdateConfigurationResult,
} from './contractLineServiceConfigurationService';
export { ClientContractServiceConfigurationService } from './clientContractServiceConfigurationService';
export {
  computeEntryAmounts,
  validateAllocation,
  evaluatePhaseReadiness,
  evaluateDateReadiness,
  computeCapWriteDown,
  detectThresholdCrossings,
  computeDepositReconciliation,
} from './projectBillingService';
export type {
  AllocationValidationResult,
  CapWriteDownResult,
  DepositReconciliationEntry,
} from './projectBillingService';

// Accounting export services
export { AccountingExportService, type ExternalTaxImporter } from './accountingExportService';
export { AccountingExportInvoiceSelector, type InvoiceSelectionFilters, type InvoicePreviewLine } from './accountingExportInvoiceSelector';
export { AccountingExportValidation } from './accountingExportValidation';

// Accounting export repository
export {
  AccountingExportRepository,
  type CreateExportBatchInput,
  type CreateExportLineInput,
  type CreateExportErrorInput,
  type UpdateExportBatchStatusInput
} from '../repositories/accountingExportRepository';

// Accounting adapters
export { AccountingAdapterRegistry, ADAPTER_EXPORT_CAPABILITIES } from '../adapters/accounting/registry';
export { QuickBooksOnlineAdapter, buildQboPrivateNoteForPurchaseOrder } from '../adapters/accounting/quickBooksOnlineAdapter';
export { QuickBooksCSVAdapter, buildQuickBooksCsvMemo } from '../adapters/accounting/quickBooksCSVAdapter';
export { QuickBooksDesktopAdapter } from '../adapters/accounting/quickBooksDesktopAdapter';
export { XeroAdapter, buildXeroInvoiceReference } from '../adapters/accounting/xeroAdapter';
export { XeroCsvAdapter, buildXeroCsvReference } from '../adapters/accounting/xeroCsvAdapter';

// External tax import
export {
  ExternalTaxImportService,
  getExternalTaxImportService,
  type SingleImportResult,
  type BatchImportResult,
  type ReconciliationResult
} from './externalTaxImportService';
export {
  resolvePdfPrintOptionsFromAst,
  resolvePrintResolutionInputFromAst,
  resolveTemplatePrintSettingsFromAst,
} from '../lib/invoice-template-ast/printSettings';

// Accounting sync engine (closed-loop sync cycles)
export {
  runAccountingSyncCycle,
  CURSOR_OVERLAP_MS,
  type RunCycleParams,
  type RunCycleResult
} from './accountingSync/accountingSyncCycleService';
export {
  getAccountingSyncSettings,
  updateAccountingSyncSettings,
  type AccountingSyncSettings
} from './accountingSync/accountingSyncSettings';
export { SyncOperationsRepository, MAX_OP_ATTEMPTS } from './accountingSync/syncOperationsRepository';
export { SyncCycleRepository } from './accountingSync/syncCycleRepository';
export { SyncMappingLedger } from './accountingSync/syncMappingLedger';
export {
  recordExternalPayment,
  reverseExternalPayment,
  computeBalanceDue
} from './accountingSync/recordExternalPayment';
export {
  registerInvoiceTerminalStatusHandler,
  notifyInvoiceTerminalStatus,
  listActiveInvoicePaymentLinks,
  listPendingInvoicePaymentLinks,
  type InvoiceTerminalStatusParams,
  type InvoiceTerminalStatusHandler,
} from './accountingSync/invoiceTerminalStatusHandlers';
export { WorkflowTaskSyncExceptionService, SEALED_ROLE_ID, OPEN_EXCEPTION_STATUSES } from './accountingSync/syncExceptionService';
export {
  classifyTask,
  repairTenant,
  parseRepairCliArgs,
  computeRepairExitCode,
  type KeepReason,
  type RepairReason,
  type ReviewReason,
  type TaskClassification,
  type RoleMetadata,
  type ClassifiableTask,
  type ClassifyTaskInput,
  type RepairReviewItem,
  type TenantRepairReport,
  type RepairTenantOptions,
  type ParsedRepairCliArgs,
  type RepairCliTenantOutcome,
} from './accountingSync/repairExceptionAssignments';
export { findAdminUserIds } from './accountingSync/syncNotificationService';
export {
  enqueueInvoiceAutoExport,
  enqueueInvoiceVoid,
  enqueueVendorBillAutoExport,
  enqueueVendorBillExportRetry,
  satisfyExportOpsForManualBatch
} from './accountingSync/syncProducers';
export {
  resolveConnectedAccountingIntegration,
  type ConnectedAccountingIntegration,
  type ConnectedAccountingAdapterType
} from './accountingSync/connectedAccountingIntegration';
export {
  SYNC_EXCEPTION_TASK_TYPES,
  type SyncExceptionService,
  type SyncExceptionInput,
  type SyncExceptionType
} from './accountingSync/syncExceptions.types';
export {
  emptyCycleStats,
  MAPPING_SYNC_STATUS,
  type AccountingSyncCycleStats,
  type AccountingSyncOperation
} from './accountingSync/accountingSync.types';
export { verifyAndCompletePublicSetup, type SetupInspection } from './publicSetupConfirmation';
export {
  QuoteAccessLinks,
  QUOTE_ACCESS_TOKEN_LENGTH,
  computeQuoteAccessExpiry,
  hashQuoteAccessToken,
  type IQuoteAccessLink,
  type QuoteAccessLinkRevokeReason,
  type QuoteAccessResolveFailure,
  type QuoteAccessResolveResult,
} from './quoteAccessLinks';
export {
  computePublicQuoteFingerprint,
  fingerprintPublicQuoteView,
  loadPublicQuoteContent,
  loadPublicQuoteImages,
  loadPublicQuoteView,
  projectPublicQuote,
  projectPublicQuoteItems,
  recordQuoteViewedViaEmailLink,
  resolveQuoteRecipientLocale,
  PUBLIC_QUOTE_FIELDS,
  PUBLIC_QUOTE_ITEM_FIELDS,
  type PublicQuote,
  type PublicQuoteContent,
  type PublicQuoteItem,
  type PublicQuoteLocation,
  type PublicQuoteView,
} from './publicQuoteView';

// Label batch rendering (work tags, asset / stock-unit labels): one PDF from N authorized view models.
export {
  renderLabelBatchPdf,
  renderHtmlToPdf,
  resolveLabelTemplateForTenant,
  listLabelTemplatesForTenant,
} from './labelPdfService';
export type { ResolvedLabelTemplate } from '../lib/label-batch/resolveLabelTemplate';
// Registered document types rendered on demand from a caller-built view model (C6 packing manifest).
export { renderRegisteredDocumentPdf } from './registeredDocumentPdfService';
export { LabelRenderError } from '../lib/label-batch/renderLabelBatchHtml';
export type { LabelPrintItem } from '../lib/label-batch/renderLabelBatchHtml';
export { LabelLayoutError, isWorksheetLabelTemplate, resolveCommonTemplatePageSize } from '../lib/label-batch/layout';
export type { LabelBatchLayout, LabelLayoutErrorCode, OnePerPageLayout, GridLayout } from '../lib/label-batch/layout';
export { getStandardLabelTemplateAstByCode, resolveLabelTemplateAst } from '../lib/label-template-ast/standardTemplates';

export {
  submitQuoteLinkDecision,
  getCurrentQuoteAgreement,
  hashQuoteAgreementText,
  QUOTE_LINK_DECISION_LIMITS,
  type QuoteAgreementDescriptor,
  type QuoteLinkDecisionInput,
  type QuoteLinkCommittedSnapshot,
  type QuoteLinkDecisionOutcome,
  type QuoteLinkInputProblem,
  type QuoteLinkRequestContext,
  type CommittedQuoteLinkDecision,
  type QuoteLinkDecisionHooks,
} from './quoteLinkDecisionService';

export {
  ContractTemplateLineNotFoundError,
  ContractTemplateLineValidationError,
  fetchContractTemplates,
  fetchContractTemplateById,
  fetchContractTemplateLines,
  fetchContractTemplateLineById,
  updateContractTemplateLineInTransaction,
  type ContractTemplateRecord,
  type ContractTemplateWithLines,
  type CanonicalContractTemplateLine,
  type ListContractTemplatesOptions,
  type UpdateContractTemplateLineInput,
  type UpdateContractTemplateLineResult,
} from '../repositories/contractTemplateLineRepository';

// Stamped receipt for an accepted asset checkout (S33 F036; S39 reuses it for portal acceptance).
export {
  storeCheckoutAcceptanceReceipt,
  buildCheckoutAcceptanceReceiptHtml,
  type StoreReceiptResult,
} from './checkoutAcceptanceReceiptService';

// Quotes already ordered in an outside quoting tool: accept, convert, win the opportunity.
export * from './orderedQuoteImport';

export * from './clientQuoteProjection';
export { loadQuoteDecisionSnapshot } from './quoteDecisionSnapshots';
