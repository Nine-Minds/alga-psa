import { clearSettledPdfClaims, withPdfJournal, pdfAttempts, recordPreparedPdfAttempt } from './pdfDeliveryJournal';
import { DelayedEmailQueue } from '@alga-psa/email';
import { createHash, randomUUID } from 'node:crypto';
import { StorageService } from '@alga-psa/storage/StorageService';
import { isProductArtifact } from '@alga-psa/storage/productArtifacts';
import { v4 as uuidv4 } from 'uuid';
import type { Knex } from 'knex';
import logger from '@alga-psa/core/logger';

import { createTenantKnex, runWithTenant, tenantDb, withTransaction, type InvoiceDeliveryAttachmentIdentity } from '@alga-psa/db';
import { countryDateFormat, type CountryDateFormat } from '@alga-psa/core/i18n/countryDateFormat';
import { buildDocumentFileName } from '@alga-psa/core/fileNames';
import {
  resolveClientCountry,
  resolveTenantDefaultCountry,
} from '@alga-psa/tenancy/lib/tenantDefaultCountry';
import { isClientUserType, type DocumentAssociationEntityType, type IDocument, type QuoteViewModel, type QuoteViewModelCadenceGroup, type QuoteViewModelLineItem, type TemplateAst } from '@alga-psa/types';
import type { FileStore } from '@alga-psa/storage/types/storage';
import { StorageProviderFactory, generateStoragePath, FileStoreModel } from '@alga-psa/storage';
import { convertBlockContentToHTML, getMeaningfulBlockContentMarkdown } from '@alga-psa/formatting/blocknoteUtils';
import { publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { buildDocumentGeneratedPayload } from '@alga-psa/workflow-streams';
// eslint-disable-next-line custom-rules/no-feature-to-feature-imports -- filing a generated PDF is a documents write; direct model access, as quoteActions did before this moved here
import { DocumentAssociation } from '@alga-psa/documents/models';
import {
  getTenantDefaultLocale,
  getUserInfoForEmail,
  resolveEmailLocale,
} from '@alga-psa/notifications/notifications/emailLocaleResolver';
import { renderIsolatedHtmlToPdf, type RenderAssetLimits, type RenderAssetResolver } from '@alga-psa/core/rendering/isolatedRendering';
import { sanitizeEmailHtml } from '@alga-psa/shared/lib/email/sanitizeEmailHtml';

import { enrichContractChangeDescriptions } from '../lib/billing/contractChangeInvoiceProjection.server';
import { mapDbInvoiceToWasmViewModel } from '../lib/adapters/invoiceAdapters';
import { enrichInvoiceViewModelWithLocations } from '../lib/adapters/invoiceAdapters.server';
import { OPTIONAL_INCLUDED_LABEL, OPTIONAL_PENDING_LABEL, UNASSIGNED_LOCATION_LABEL, mapDbQuoteToViewModel } from '../lib/adapters/quoteAdapters';
import { mapDbSalesOrderToViewModel } from '../lib/adapters/salesOrderAdapters';
import { fetchTenantParty } from '../lib/adapters/tenantPartyAdapter';
import { attachQuoteLineImages } from './quoteLineImageService';
import { evaluateTemplateAst } from '../lib/invoice-template-ast/evaluator';
import { templateComponentAmountFields } from '../lib/invoice-template-ast/componentPricing';
import { templateBindsLicenseBreakdown } from '../lib/invoice-template-ast/licenseBreakdown';
import { INVOICE_TEMPLATE_BINDING_ALIASES } from '../lib/invoice-template-ast/bindingAliases';
import { localizeTemplateAstForLocale, loadDocumentLabelTranslator, DOCUMENT_LABEL_NAMESPACE } from '../lib/invoice-template-ast/i18nLabels';
import { cadenceI18nKey } from '../lib/quoteItemCadence';
import {
  appendAcceptanceBlockToHtmlDocument,
  renderQuoteAcceptanceBlockHtml,
  type QuoteAcceptanceDetails,
  type QuoteAcceptanceRenderOptions,
} from '../lib/quoteAcceptance';
import { PDF_FONT_FACE_CSS } from '../lib/pdf-fonts';
import { resolvePdfPrintOptionsFromAst } from '../lib/invoice-template-ast/printSettings';
import { renderTemplateAstHtmlDocument, renderTemplateWithAssets, withTemplateImageResolver } from '../lib/invoice-template-ast/server-render';
import {
  autoSelectStandardInvoiceTemplateCode,
  getStandardTemplateAstByCode,
  STANDARD_INVOICE_BY_LOCATION_CODE,
} from '../lib/invoice-template-ast/standardTemplates';
import Invoice from '../models/invoice';
import { getStandardQuoteTemplateAstByCode } from '../lib/quote-template-ast/standardTemplates';
import { resolveQuoteTemplateAst } from '../lib/quote-template-ast/templateSelection';
import { getStandardSalesOrderTemplateAstByCode } from '../lib/sales-order-template-ast/standardTemplates';
import { resolveSalesOrderTemplateAst } from '../lib/sales-order-template-ast/templateSelection';
import { browserPoolService } from './browserPoolService';
import {
  appendLicenceBreakdownAppendixToHtmlDocumentBridge,
  buildInvoiceLicenceBreakdownTemplateRowsBridge,
  isEnterpriseMarketplaceBuild,
  isMarketplaceCoreFlagEnabled,
  readClientSafeInvoiceMarketplaceEvidenceSnapshotBridge,
  renderInvoiceLicenceBreakdownAppendixHtmlBridge,
  type MarketplaceClientSafeInvoiceEvidenceSnapshotBridge,
  type MarketplaceInvoiceEvidenceActorBridge,
} from './enterpriseMarketplaceBridge';

/**
 * Localize the data-driven cadence band names and footer totals on a quote
 * view model.
 *
 * The band headers bind a `path 'name'` and the band footers bind a
 * `path 'total_label'` rather than AST i18n keys (the set of cadences is not
 * known when the template is authored), so the PDF service resolves each band's
 * `labels.cadence.*` and `labels.cadenceTotal` keys from the same `documents`
 * namespace `localizeTemplateAstForLocale` uses. Unknown cadences keep their
 * English fallback name and `${name} Total`.
 */
async function localizeQuoteCadenceGroups(
  viewModel: QuoteViewModel,
  locale?: string | null,
): Promise<void> {
  const groups = viewModel.groups_by_cadence ?? [];
  const optionalGroups = viewModel.groups_by_cadence_with_optionals ?? [];
  const locationGroups = viewModel.groups_by_location ?? [];
  if (!locale || (groups.length === 0 && optionalGroups.length === 0 && locationGroups.length === 0)) {
    return;
  }

  try {
    const { getServerTranslation } = await import('@alga-psa/ui/lib/i18n/serverOnly');
    const { t } = await getServerTranslation(locale as never, DOCUMENT_LABEL_NAMESPACE);
    const cache = new Map<string, string>();
    // The "{{cadence}} Total" template is cached per band label so a quote with
    // monthly + annual bands interpolates each band's own name once.
    const localizeTotal = (group: QuoteViewModelCadenceGroup, label: string): void => {
      const totalKey = `total::${label}`;
      let totalLabel = cache.get(totalKey);
      if (totalLabel === undefined) {
        totalLabel = String(
          t('labels.cadenceTotal', { cadence: label, defaultValue: `${label} Total` }),
        );
        cache.set(totalKey, totalLabel);
      }
      group.total_label = totalLabel;
    };

    const localize = (group: QuoteViewModelCadenceGroup): void => {
      // A quote's own section title replaces the cadence vocabulary outright:
      // the author wrote that heading, so only its footer template is localized.
      if (group.name_is_custom) {
        localizeTotal(group, group.name ?? '');
        return;
      }
      const key = cadenceI18nKey(group.cadence_key);
      if (!key) {
        group.total_label = group.total_label ?? `${group.name ?? ''} Total`;
        return;
      }
      let label = cache.get(key);
      if (label === undefined) {
        label = String(t(key, { defaultValue: group.name ?? '' }));
        cache.set(key, label);
      }
      group.name = label;
      localizeTotal(group, label);
    };
    groups.forEach(localize);
    optionalGroups.forEach(localize);

    // The "no single site" band on the by-location layout. Real locations keep
    // the name the client gave them; only the adapter's English placeholder is
    // translated.
    for (const group of locationGroups) {
      if (group.location_id === null && group.name === UNASSIGNED_LOCATION_LABEL) {
        group.name = String(
          t('labels.unassignedLocation', { defaultValue: UNASSIGNED_LOCATION_LABEL }),
        );
      }
    }

    // Per-row optional markers: the adapter emits the English fallback; every
    // collection shares the same line-item objects, so localize each once.
    const includedLabel = String(t('labels.optionalIncluded', { defaultValue: OPTIONAL_INCLUDED_LABEL }));
    const pendingLabel = String(t('labels.optionalSection', { defaultValue: OPTIONAL_PENDING_LABEL }));
    const seen = new Set<QuoteViewModelLineItem>();
    const localizeItem = (item: QuoteViewModelLineItem): void => {
      if (seen.has(item) || !item.optional_label) return;
      seen.add(item);
      item.optional_label = item.optional_label === OPTIONAL_INCLUDED_LABEL ? includedLabel : pendingLabel;
    };
    const collections: Array<QuoteViewModelLineItem[] | undefined> = [
      viewModel.line_items,
      viewModel.recurring_items,
      viewModel.onetime_items,
      viewModel.service_items,
      viewModel.product_items,
      ...groups.map((group) => group.items),
      ...groups.map((group) => group.optional_items),
      ...optionalGroups.map((group) => group.items),
      ...optionalGroups.map((group) => group.optional_items),
      ...(viewModel.groups_by_location ?? []).map((group) => group.items),
      ...(viewModel.phases ?? []).map((phase) => phase.items),
    ];
    for (const collection of collections) {
      (collection ?? []).forEach(localizeItem);
    }
  } catch (error) {
    // Never fail a render over a label: fall back to the English band names.
    console.error('Failed to localize quote cadence labels:', error);
  }
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type SalesOrderDocumentKind = 'sales-order' | 'packing-slip' | 'pick-list';

interface PDFGenerationOptions {
  /** Compare freshly rendered delivery bytes under the filing lock. */
  forEmailDelivery?: boolean;
  invoiceId?: string;
  quoteId?: string;
  salesOrderId?: string;
  salesOrderDocumentType?: SalesOrderDocumentKind;
  documentId?: string;
  invoiceNumber?: string;
  quoteNumber?: string;
  salesOrderNumber?: string;
  templateId?: string;
  version?: number;
  cacheKey?: string;
  userId: string;
  /** Keep attribution separate from the limited renderer principal for automatic jobs. */
  renderAsService?: boolean;
  /** Optional authenticated actor used for client-safe marketplace snapshot reads. */
  actor?: MarketplaceInvoiceEvidenceActorBridge;
  /**
   * Whether to include the optional customer-safe marketplace licence breakdown
   * appendix when `marketplace-core` is enabled and a snapshot with segments
   * exists. Defaults to `true`.
   */
  includeLicenceBreakdownAppendix?: boolean;
  /** Force a fresh render even when a stored document already exists. */
  regenerate?: boolean;
  /**
   * Which copy of a quote is being filed. `sent` (default) is the copy that goes
   * out with the quote; `signed` is the copy stamped with the acceptance block,
   * filed beside it as its own `-signed` document and never in place of it.
   */
  quoteVariant?: QuoteVariant;
  quoteDecisionId?: string;
  /** Required for the `signed` variant: who accepted, and how. */
  acceptance?: QuoteRenderAcceptance;
}

export type QuoteVariant = 'sent' | 'signed';

/** Acceptance details plus how to write them (tenant time zone). */
export type QuoteRenderAcceptance = QuoteAcceptanceDetails & QuoteAcceptanceRenderOptions;

/** The stored file, plus the `documents` row it was filed as (absent for the export branch). */
export type StoredPdfResult = FileStore & {
  document_id?: string;
  is_client_visible?: boolean;
  source_template_id?: string | null;
  generation_sha256?: string;
  generation_key?: string;
};

/**
 * How a generated PDF is filed against its source entity.
 *
 * `refresh` keeps one document per entity: while it is still MSP-only the filed
 * copy is re-rendered in place, so a draft invoice's document always matches the
 * invoice. Once the document has been published to the client it is the artifact
 * they received, so it is frozen and reused, and a deliberate re-render files a
 * new document rather than mutating it.
 *
 * `append` files every render as its own document (quotes: each send is its own copy).
 */
type FilingMode = 'refresh' | 'append';

/** Where a generated PDF is filed, and what it is filed against. */
interface FilingTarget {
  generationKey: string;
  sourceType: Extract<DocumentAssociationEntityType, 'invoice' | 'quote' | 'sales_order'>;
  entityId: string;
  clientId: string | null;
  folderPath: string;
  isClientVisible: boolean;
  documentName: string;
  /** Base name for the stored file — preserved from the pre-filing behaviour. */
  fileBaseName: string;
  mode: FilingMode;
}

function generationKey(tenant: string, source: string, id: string, variant: string, decision: string | null): string {
  return JSON.stringify(['v1', tenant, source, id, variant, decision]);
}

function lockGeneratedDocumentFiling(trx: Knex.Transaction, key: string) {
  return trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))', [
    'alga:generated-document-filing', key,
  ]);
}

const PDF_MIME_TYPE = 'application/pdf';
const PDF_DIGEST = /^[a-f0-9]{64}$/;
const GENERATED_UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

export class GeneratedPdfIntegrityError extends Error {
  constructor(cause?: unknown, message = 'The filed PDF could not be verified for delivery') {
    super(message, { cause });
    this.name = 'GeneratedPdfIntegrityError';
  }
}

export class PendingPdfDeliveryError extends GeneratedPdfIntegrityError {
  constructor() {
    super(undefined, 'Resolve the previous delivery before sending an updated PDF.');
    this.name = 'PendingPdfDeliveryError';
  }
}

// Chromium writes the time of the render into its leading Info dictionary.
// Ignore only that metadata when comparing two verified artifacts. Preserve the
// original bytes and digest for provenance and attachment delivery.
function matchesRenderedPdf(original: Buffer, rendered: Buffer): boolean {
  const endOfHeader = 4096;
  const withoutTimes = (bytes: Buffer) => bytes.subarray(0, endOfHeader).toString('latin1').replace(
    /^(%PDF-[^\r\n]+\r?\n%[^\r\n]+\r?\n1 0 obj\s*<<[^>]*?\/Producer \(Skia\/PDF[^)]*\)\s*)\/CreationDate \(D:\d{14}[^)]*\)\s*\/ModDate \(D:\d{14}[^)]*\)(?=\s*>>)/,
    '$1',
  );
  return original.length === rendered.length && original.subarray(endOfHeader).equals(rendered.subarray(endOfHeader)) &&
    withoutTimes(original) === withoutTimes(rendered);
}

export class GeneratedPdfVerificationUnavailableError extends GeneratedPdfIntegrityError {
  readonly retryable = true;

  constructor(cause: unknown) {
    super(cause, 'The issued PDF could not be verified because storage is unavailable. Try again.');
    this.name = 'GeneratedPdfVerificationUnavailableError';
  }
}

function isMissingPdfStorageObject(error: unknown): boolean {
  const failure = error as (NodeJS.ErrnoException & { cause?: Error }) | undefined;
  return failure?.code === 'ENOENT' || failure?.code === 'NOT_FOUND' ||
    failure?.code === 'NoSuchKey' || failure?.name === 'NoSuchKey' ||
    failure?.cause?.name === 'NoSuchKey';
}

function verifyPdfDigest(bytes: Buffer, digest: string | null | undefined): void {
  if (!digest || !PDF_DIGEST.test(digest) || createHash('sha256').update(bytes).digest('hex') !== digest) {
    throw new GeneratedPdfIntegrityError();
  }
}

/** Verify the bytes that will be attached or returned, using the digest from filing. */
export async function readGeneratedPdfForDelivery(
  stored: Pick<StoredPdfResult, 'document_id' | 'file_id' | 'mime_type' | 'generation_sha256'>,
): Promise<Buffer> {
  if (!stored.document_id || !stored.file_id || stored.mime_type !== PDF_MIME_TYPE || !stored.generation_sha256) {
    throw new GeneratedPdfIntegrityError();
  }
  const { buffer, metadata } = await StorageService.downloadFile(stored.file_id).catch((error: unknown) => {
    if (isMissingPdfStorageObject(error) || (error as { code?: string } | null)?.code === 'EXPORT_ARTIFACT') {
      throw new GeneratedPdfIntegrityError(error);
    }
    throw new GeneratedPdfVerificationUnavailableError(error);
  });
  if (metadata.mime_type !== PDF_MIME_TYPE) throw new GeneratedPdfIntegrityError();
  verifyPdfDigest(buffer, stored.generation_sha256);
  return buffer;
}

type PdfAttachmentProvenance = Omit<InvoiceDeliveryAttachmentIdentity, 'invoiceId'>;
type SalesOrderPdfSource = { salesOrderId: string; variant: 'sales-order' };
type PdfAttachmentSource = { invoiceId: string } | SalesOrderPdfSource;
export type PdfAttachmentIdentity = PdfAttachmentProvenance & PdfAttachmentSource;

function attachmentSource(source: PdfAttachmentSource) {
  return 'invoiceId' in source
    ? { sourceType: 'invoice', entityId: source.invoiceId, variant: 'invoice' } as const
    : { sourceType: 'sales_order', entityId: source.salesOrderId, variant: source.variant } as const;
}

function attachmentGenerationKey(tenant: string, source: PdfAttachmentSource): string {
  const { sourceType, entityId, variant } = attachmentSource(source);
  return generationKey(tenant, sourceType, entityId, variant, null);
}

/** Pin verified bytes before crossing the mail transport boundary. */
async function preparePdfAttachment<Source extends PdfAttachmentSource>(
  tenant: string,
  source: Source,
  stored: StoredPdfResult,
) {
  const key = attachmentGenerationKey(tenant, source);
  if (stored.tenant !== tenant || stored.generation_key !== key || !stored.document_id || !stored.generation_sha256) {
    throw new GeneratedPdfIntegrityError();
  }
  const identity: PdfAttachmentProvenance & Source = {
    ...source, tenant, documentId: stored.document_id, fileId: stored.file_id,
    generationKey: key, sha256: stored.generation_sha256,
  };
  const buffer = await readGeneratedPdfForDelivery(stored);
  const attemptId = uuidv4();
  await runWithTenant(tenant, async () => {
    const { knex } = await createTenantKnex();
    await withTransaction(knex, async (trx) => {
      await lockGeneratedDocumentFiling(trx, key);
      const reserved = await attachmentDocument(trx, identity).where({ generation_key: key }).update({
        invoice_delivery_attempts: trx.raw("array_append(coalesce(invoice_delivery_attempts, '{}'::uuid[]), ?::uuid)", [attemptId]),
      });
      if (reserved !== 1) {
        throw new GeneratedPdfIntegrityError(undefined, 'The filed PDF changed before delivery. Try again.');
      }
      await recordPreparedPdfAttempt(trx, { ...identity, attemptId });
    });
  });
  return { identity, attemptId, buffer, release: () => releasePdfAttempt(identity, attemptId) };
}

export function prepareInvoicePdfAttachment(tenant: string, invoiceId: string, stored: StoredPdfResult) {
  return preparePdfAttachment(tenant, { invoiceId }, stored);
}

export function prepareSalesOrderConfirmationAttachment(tenant: string, salesOrderId: string, stored: StoredPdfResult) {
  return preparePdfAttachment(tenant, { salesOrderId, variant: 'sales-order' }, stored);
}

export function releaseInvoicePdfAttempt(identity: InvoiceDeliveryAttachmentIdentity, attemptId: string): Promise<void> {
  return releasePdfAttempt(identity, attemptId);
}

export async function releasePdfAttempt(
  identity: PdfAttachmentIdentity,
  attemptId: string,
  transaction?: Knex.Transaction,
): Promise<void> {
  if (identity.generationKey !== attachmentGenerationKey(identity.tenant, identity)) {
    throw new GeneratedPdfIntegrityError();
  }
  await runWithTenant(identity.tenant, async () => {
    const knex = transaction ?? (await createTenantKnex()).knex;
    await withTransaction(knex, async (trx) => {
      await lockGeneratedDocumentFiling(trx, identity.generationKey);
      // The reservation token identifies this pin even when the file or its
      // provenance metadata has been damaged since filing.
      await tenantDb(trx, identity.tenant).table('documents').where({ document_id: identity.documentId })
        .whereRaw('?::uuid = ANY(invoice_delivery_attempts)', [attemptId])
        .update({ invoice_delivery_attempts: trx.raw('array_remove(invoice_delivery_attempts, ?::uuid)', [attemptId]) });
      await pdfAttempts(trx, identity.tenant).where({ attempt_id: attemptId, state: 'prepared' }).delete();
    });
  });
}

export async function isInvoicePdfAttemptPending(identity: InvoiceDeliveryAttachmentIdentity, attemptId: string): Promise<boolean> {
  if (identity.generationKey !== attachmentGenerationKey(identity.tenant, identity)) return false;
  return runWithTenant(identity.tenant, async () => {
    const { knex } = await createTenantKnex();
    return Boolean(await attachmentDocument(knex, identity)
      .where((document) => document.where({ generation_key: identity.generationKey })
        .orWhere({ generation_key: null, is_client_visible: true }))
      .whereRaw('?::uuid = ANY(invoice_delivery_attempts)', [attemptId])
      .first('document_id'));
  });
}

export function isDefinitivelyUnsent(metadata?: Record<string, unknown>): boolean {
  return metadata?.definitelyNotSent === true && metadata.requiresReconciliation !== true;
}

function attachmentDocument(conn: Knex | Knex.Transaction, identity: PdfAttachmentIdentity) {
  const db = tenantDb(conn, identity.tenant);
  const { sourceType, entityId } = attachmentSource(identity);
  const association = db.table('document_associations').where({
    entity_type: sourceType, entity_id: entityId, document_id: identity.documentId,
  }).select('document_id');
  return db.table('documents').where({
    document_id: identity.documentId, file_id: identity.fileId, generation_sha256: identity.sha256,
    mime_type: PDF_MIME_TYPE,
  }).whereIn('document_id', association);
}

/** Acknowledge the exact attachment, including replay after a later re-render. */
export async function publishPdfAttachment(identity: PdfAttachmentIdentity, attemptId?: string): Promise<void> {
  await runWithTenant(identity.tenant, async () => {
    const { knex } = await createTenantKnex();
    const key = attachmentGenerationKey(identity.tenant, identity);
    await withTransaction(knex, async (trx) => {
      await lockGeneratedDocumentFiling(trx, key);
      await publishReservedPdf(trx, identity, key, attemptId);
    });
  });
}

export const publishInvoicePdfAttachment = publishPdfAttachment;

/** A historical local delivery without attachment provenance cannot publish anew. */
export async function publishInvoicePdfAttachmentForRetry(
  tenant: string,
  invoiceId: string,
  attachment?: InvoiceDeliveryAttachmentIdentity | null,
): Promise<void> {
  if (!attachment) {
    throw new GeneratedPdfIntegrityError(undefined, 'The original invoice attachment was not recorded.');
  }
  await publishGeneratedDocumentsToClient(tenant, 'invoice', invoiceId, attachment);
}

async function publishReservedPdf(
  trx: Knex.Transaction,
  identity: PdfAttachmentIdentity,
  key: string,
  attemptId?: string,
): Promise<number> {
  if (identity.generationKey !== key || !PDF_DIGEST.test(identity.sha256)) {
    throw new GeneratedPdfIntegrityError();
  }
  const document = attachmentDocument(trx, identity)
    .where((candidate) => candidate.where({ generation_key: key })
      .orWhere({ generation_key: null, is_client_visible: true }));
  const existing = await document.clone().first(
    'is_client_visible', 'invoice_delivery_reserved', 'invoice_delivery_attempts',
  );
  const attempts: string[] = existing?.invoice_delivery_attempts ?? [];
  if (existing?.is_client_visible && existing.invoice_delivery_reserved && (!attemptId || !attempts.includes(attemptId))) {
    return 1;
  }
  if (!existing || (attemptId ? !attempts.includes(attemptId) : !existing.invoice_delivery_reserved && !attempts.length)) {
    throw new GeneratedPdfIntegrityError(undefined, 'The emailed PDF could not be matched for publication.');
  }
  const issued = 'invoiceId' in identity && !existing.is_client_visible;
  if (issued) await clearIssuedInvoiceKey(trx, identity.tenant, key);
  return document.update({
    is_client_visible: true,
    invoice_delivery_reserved: true,
    ...(issued ? { issued_invoice_key: key } : {}),
    ...(attemptId ? { invoice_delivery_attempts: trx.raw('array_remove(invoice_delivery_attempts, ?::uuid)', [attemptId]) } : {}),
  });
}

function clearIssuedInvoiceKey(trx: Knex.Transaction, tenant: string, key: string) {
  return tenantDb(trx, tenant).table('documents').where({ issued_invoice_key: key })
    .update({ issued_invoice_key: null });
}

interface RenderedPdf {
  buffer: Buffer;
  templateId: string | null;
  templateVersion: number | null;
  /** The locale this render was produced in — labels and formatting both. */
  renderedLocale: string;
}

export function escapeHtmlText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
/** Appended to the sent copy's file name to name the signed copy. */
export const SIGNED_QUOTE_FILE_SUFFIX = '-signed';

const SALES_ORDER_DOCUMENT_PREFIX: Record<SalesOrderDocumentKind, string> = {
  'sales-order': 'SalesOrder',
  'packing-slip': 'PackingSlip',
  'pick-list': 'PickList',
};

export interface QuotePDFOptions {
  userId?: string;
  quoteId: string;
  templateCode?: string;
  templateAst?: TemplateAst;
  /** When present the render carries the acceptance block (signed copy). */
  acceptance?: QuoteRenderAcceptance;
}

export interface SalesOrderPDFOptions {
  userId?: string;
  salesOrderId: string;
  /** Which Sales Order document to render — confirmation (default), packing slip, or pick list. */
  documentType?: SalesOrderDocumentKind;
  templateCode?: string;
  templateAst?: TemplateAst;
}

const DEFAULT_DOCUMENT_PDF_OPTIONS = {
  format: 'A4',
  printBackground: true,
  margin: {
    top: '10mm',
    right: '10mm',
    bottom: '10mm',
    left: '10mm',
  },
} as const;

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export class PDFGenerationService {
  constructor(
    private readonly tenant: string,
    private readonly quoteAssetLimits?: Partial<RenderAssetLimits>,
  ) {
    if (!tenant) {
      throw new Error('Tenant is required for PDF generation');
    }
  }

  // ---- Generic entry points ------------------------------------------------

  async generatePDF(options: { invoiceId?: string; quoteId?: string; salesOrderId?: string; salesOrderDocumentType?: SalesOrderDocumentKind; documentId?: string; userId: string; renderAsService?: boolean; actor?: MarketplaceInvoiceEvidenceActorBridge; includeLicenceBreakdownAppendix?: boolean; templateAst?: TemplateAst; templateId?: string; acceptance?: QuoteRenderAcceptance }): Promise<Buffer> {
    return (await this.renderPdf(options)).buffer;
  }

  private async renderPdf(options: { invoiceId?: string; quoteId?: string; salesOrderId?: string; salesOrderDocumentType?: SalesOrderDocumentKind; documentId?: string; userId: string; renderAsService?: boolean; actor?: MarketplaceInvoiceEvidenceActorBridge; includeLicenceBreakdownAppendix?: boolean; templateAst?: TemplateAst; templateId?: string; acceptance?: QuoteRenderAcceptance }): Promise<RenderedPdf> {
    let htmlContent: string;
    let templateAst: TemplateAst | null = null;
    let templateId: string | null = null;
    let templateVersion: number | null = null;

    // Resolved once, up front: the recipient's language decides the labels and
    // the number/currency formatting in the same document, and is the locale
    // recorded against the filed artifact. Their COUNTRY decides how the dates
    // in it are written, which is a different question with a different answer.
    const renderedLocale = await this.resolveRenderLocale(options);
    const renderedDateFormat = await this.resolveRenderCountry(options);

    if (options.invoiceId) {
      const result = await this.getInvoiceHtml(
        options.invoiceId,
        options.templateId,
        renderedLocale,
        renderedDateFormat,
        {
          userId: options.userId,
          renderAsService: options.renderAsService,
          actor: options.actor,
          includeLicenceBreakdownAppendix: options.includeLicenceBreakdownAppendix,
        }
      );
      htmlContent = result.htmlContent;
      templateAst = result.templateAst;
      templateId = result.templateId;
      templateVersion = result.templateVersion;
    } else if (options.quoteId) {
      return this.renderQuotePdf({
        quoteId: options.quoteId,
        userId: options.renderAsService ? undefined : options.userId,
        templateAst: options.templateAst,
        acceptance: options.acceptance,
      }, renderedLocale, renderedDateFormat);
    } else if (options.salesOrderId) {
      const result = await this.getSalesOrderHtml({ salesOrderId: options.salesOrderId, userId: options.renderAsService ? undefined : options.userId, documentType: options.salesOrderDocumentType, templateAst: options.templateAst }, renderedLocale, renderedDateFormat);
      htmlContent = result.htmlContent;
      templateAst = result.templateAst;
      templateId = result.templateId;
      templateVersion = result.templateVersion;
    } else if (options.documentId) {
      htmlContent = await this.getDocumentHtml(options.documentId);
    } else {
      throw new Error('One of invoiceId, quoteId, salesOrderId, or documentId must be provided');
    }

    return {
      buffer: await this.generatePDFBuffer(htmlContent, templateAst),
      templateId,
      templateVersion,
      renderedLocale,
    };
  }

  /**
   * Render (or reuse) a PDF, store the bytes, and file the result as a `documents`
   * row associated with its source entity and client. Once an invoice or
   * sales-order document has been published to the client it is handed straight
   * back rather than re-rendered: `generateAndStore` is called from download paths
   * too, and re-rendering there drifts from the artifact the client received.
   * Pass `regenerate` to render again anyway.
   */
  async generateAndStore(options: PDFGenerationOptions): Promise<StoredPdfResult> {
    if (options.quoteVariant === 'signed' && (!options.acceptance || !options.quoteDecisionId)) {
      throw new Error('A signed quote copy needs a recorded decision and acceptance details');
    }

    return runWithTenant(this.tenant, async () => {
      const { knex } = await createTenantKnex();
      const target = await this.resolveFilingTarget(knex, options);
      if (options.forEmailDelivery && target) {
        const queue = DelayedEmailQueue.getInstance();
        await clearSettledPdfClaims(queue, this.tenant, target.generationKey).catch(() => undefined);
        const pending = await withPdfJournal(this.tenant, (db) =>
          pdfAttempts(db, this.tenant).where({ generation_key: target.generationKey, state: 'refusing' }).first('attempt_id'));
        if (pending || await queue.hasPendingPdfRefusal(target.generationKey)) {
          throw new Error('The previous email was refused. Try again after reservation cleanup finishes.');
        }
      }

      let fileName: string;
      let sourceType: string;
      let sourceId: string;

      if (target) {
        fileName = target.fileBaseName;
        sourceType = target.sourceType;
        sourceId = target.entityId;

        if (target.mode === 'refresh' && !options.regenerate && !options.forEmailDelivery) {
          const issued = await this.findStoredPdf(knex, target, true);
          if (issued && this.matchesRequest(issued, options.templateId)) {
            return issued;
          }
        }
      } else {
        const document = await this.getDocumentRecord(options.documentId!);
        if (!document) {
          throw new Error(`Document ${options.documentId} not found.`);
        }
        fileName = document.document_name || options.documentId!;
        sourceType = 'document';
        sourceId = options.documentId!;
      }

      const rendered = await this.renderPdf({
        invoiceId: options.invoiceId,
        quoteId: options.quoteId,
        salesOrderId: options.salesOrderId,
        salesOrderDocumentType: options.salesOrderDocumentType,
        documentId: options.documentId,
        templateId: options.templateId,
        userId: options.userId,
        renderAsService: options.renderAsService || options.quoteVariant === 'signed',
        actor: options.actor,
        includeLicenceBreakdownAppendix: options.includeLicenceBreakdownAppendix,
        acceptance: options.quoteVariant === 'signed' ? options.acceptance : undefined,
      });

      const fileId = uuidv4();
      const storagePath = generateStoragePath(this.tenant, 'pdfs', `${fileName}.pdf`);

      const provider = await StorageProviderFactory.createProvider();
      const uploadResult = await provider.upload(Buffer.from(rendered.buffer), storagePath, {
        mime_type: 'application/pdf',
      });

      const fileRecord = await FileStoreModel.create(knex, {
        fileId,
        file_name: storagePath.split('/').pop()!,
        original_name: `${fileName}.pdf`,
        mime_type: 'application/pdf',
        file_size: rendered.buffer.length,
        storage_path: uploadResult.path,
        uploaded_by_id: options.userId,
      });

      const generationHash = createHash('sha256').update(rendered.buffer).digest('hex');
      let documentId = target ? undefined : options.documentId;
      let result: StoredPdfResult = { ...fileRecord };

      if (target) {
        try {
          const filed = await this.fileGeneratedDocument(
            knex,
            target,
            fileRecord,
            rendered,
            options.userId,
            { regenerate: Boolean(options.regenerate), templateId: options.templateId, forEmailDelivery: options.forEmailDelivery }
          );
          documentId = filed.document_id;
          // Filing can reuse an issued or reserved artifact under the filing lock.
          result = filed.issuedFile ?? { ...fileRecord, document_id: filed.document_id, generation_sha256: generationHash, generation_key: target.generationKey };
          // Outside the filing transaction on purpose: retiring the superseded PDF
          // is housekeeping, and a failure here must not roll the filing back.
          await this.discardStoredFile(knex, filed.supersededFileId, options.userId);
        } catch (filingError) {
          await this.discardStoredFile(knex, fileRecord.file_id, options.userId);
          throw filingError;
        }
      }

      if (documentId) {
        try {
          await publishWorkflowEvent({
            eventType: 'DOCUMENT_GENERATED',
            ctx: {
              tenantId: this.tenant,
              actor: { actorType: 'USER', actorUserId: options.userId },
            },
            payload: buildDocumentGeneratedPayload({
              documentId,
              sourceType,
              sourceId,
              generatedByUserId: options.userId,
              generatedAt: new Date().toISOString(),
              fileName: `${fileName}.pdf`,
            }),
          });
        } catch {
          // Non-blocking
        }
      }

      return result;
    });
  }

  // ---- Filing --------------------------------------------------------------

  private async resolveFilingTarget(
    knex: Knex,
    options: PDFGenerationOptions
  ): Promise<FilingTarget | null> {
    if (options.invoiceId) {
      const invoice = await tenantDb(knex, this.tenant).table('invoices')
        .where({ invoice_id: options.invoiceId })
        .first<{ invoice_number?: string | null; client_id?: string | null } | undefined>(
          'invoice_number',
          'client_id'
        );
      const invoiceNumber = options.invoiceNumber || invoice?.invoice_number || options.invoiceId;

      return {
        sourceType: 'invoice',
        generationKey: generationKey(this.tenant, 'invoice', options.invoiceId, 'invoice', null),
        entityId: options.invoiceId,
        clientId: invoice?.client_id ?? null,
        folderPath: '/Clients/Invoices',
        // Explicit, never inherited from the folder default: an invoice document
        // becomes client-visible when the invoice is sent, not when it is generated.
        isClientVisible: false,
        documentName: `Invoice_${invoiceNumber}.pdf`,
        fileBaseName: options.invoiceNumber || options.invoiceId,
        mode: 'refresh',
      };
    }

    if (options.salesOrderId) {
      const salesOrder = await tenantDb(knex, this.tenant).table('sales_orders')
        .where({ so_id: options.salesOrderId })
        .first<{ so_number?: string | null; client_id?: string | null } | undefined>('so_number', 'client_id');
      const soNumber = options.salesOrderNumber || salesOrder?.so_number || options.salesOrderId;
      const documentType = options.salesOrderDocumentType ?? 'sales-order';

      return {
        sourceType: 'sales_order',
        generationKey: generationKey(this.tenant, 'sales_order', options.salesOrderId, documentType, null),
        entityId: options.salesOrderId,
        clientId: salesOrder?.client_id ?? null,
        folderPath: '/Clients/Sales Orders',
        isClientVisible: false,
        documentName: `${SALES_ORDER_DOCUMENT_PREFIX[documentType]}_${soNumber}.pdf`,
        fileBaseName: options.salesOrderNumber || salesOrder?.so_number || options.salesOrderId,
        mode: 'refresh',
      };
    }

    if (options.quoteId) {
      const quote = await tenantDb(knex, this.tenant).table('quotes')
        .where({ quote_id: options.quoteId })
        .first<{ title?: string | null; quote_number?: string | null } | undefined>('title', 'quote_number');
      const quoteNumber = options.quoteNumber || quote?.quote_number || options.quoteId;
      const sentFileName = buildDocumentFileName(quote?.title, `Quote_${quoteNumber}`);

      if (options.quoteVariant === 'signed') {
        const signedBase = `${sentFileName.replace(/\.pdf$/i, '')}${SIGNED_QUOTE_FILE_SUFFIX}`;
        return {
          sourceType: 'quote',
          generationKey: generationKey(this.tenant, 'quote', options.quoteId, 'signed', options.quoteDecisionId!),
          entityId: options.quoteId,
          clientId: null,
          folderPath: '/Quotes/Generated',
          isClientVisible: true,
          documentName: `${signedBase}.pdf`,
          fileBaseName: signedBase,
          mode: 'refresh',
        };
      }

      const fileName = sentFileName;
      return {
        sourceType: 'quote',
        generationKey: generationKey(this.tenant, 'quote', options.quoteId, 'sent', randomUUID()),
        entityId: options.quoteId,
        // Quotes keep their pre-existing filing exactly: quote association only.
        clientId: null,
        folderPath: '/Quotes/Generated',
        isClientVisible: true,
        documentName: fileName,
        fileBaseName: fileName.replace(/\.pdf$/i, ''),
        // A quote is re-rendered on every send, and each send is its own artifact.
        mode: 'append',
      };
    }

    if (options.documentId) {
      return null;
    }

    throw new Error('One of invoiceId, quoteId, salesOrderId, or documentId must be provided');
  }

  /**
   * Read the issued copy for an already-authorized portal request. A failed
   * verification throws. Only absence of an issued candidate returns null.
   * The quote download is the sent variant, including after acceptance. The
   * separately filed signed variant uses its decision ID and is not selected here.
   */
  async readIssuedPdf(
    knex: Knex | Knex.Transaction,
    source: 'invoice' | 'quote',
    entityId: string,
    legacyOriginalNames: readonly [string, ...string[]],
  ): Promise<{ documentId: string; bytes: Buffer } | null> {
    const db = tenantDb(knex, this.tenant);
    const key = generationKey(this.tenant, source, entityId, source === 'quote' ? 'sent' : 'invoice', null);
    const sentPrefix = key.slice(0, -'null]'.length) + '"';
    const storagePrefix = `pdfs/${this.tenant}/`;
    const signedPrefix = generationKey(this.tenant, 'quote', entityId, 'signed', null).slice(0, -'null]'.length) + '"';
    const signedOriginalName = source === 'quote'
      ? `${legacyOriginalNames[0].replace(/\.pdf$/i, '')}${SIGNED_QUOTE_FILE_SUFFIX}.pdf`
      : null;
    const query = db.table('document_associations as da')
      .where({ 'da.entity_id': entityId, 'da.entity_type': source, 'd.is_client_visible': true })
      .where((candidate) => {
        if (source === 'invoice') candidate.where('d.generation_key', key).orWhere('d.issued_invoice_key', key);
        else candidate.whereLike('d.generation_key', `${sentPrefix}%`);
        // Identify evidence of issuance before validating the identity. A move or
        // rename changes neither the reserved path nor the recorded digest.
        candidate.orWhereLike('d.storage_path', `${storagePrefix}%`)
          .orWhereNotNull('d.generation_sha256');
      })
      .orderBy('da.created_at', 'desc')
      .orderBy('d.document_id', 'desc')
      .select<{
        document_id: string;
        file_id: string | null;
        storage_path: string | null;
        mime_type: string | null;
        generation_key: string | null;
        issued_invoice_key: string | null;
        generation_sha256: string | null;
      }[]>('d.document_id', 'd.file_id', 'd.storage_path', 'd.mime_type', 'd.generation_key', 'd.generation_sha256', 'd.issued_invoice_key');
    db.tenantJoin(query, 'documents as d', 'da.document_id', 'd.document_id');

    const candidates = (await query).filter(({ generation_key: storedKey }) => {
      if (source !== 'quote' || !storedKey?.startsWith(signedPrefix) || !storedKey.endsWith('"]')) return true;
      // Signed copies have a distinct generation identity and delivery path.
      const decisionId = storedKey.slice(signedPrefix.length, -2);
      return !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(decisionId);
    });
    const published = source === 'invoice' ? candidates.find((candidate) => candidate.issued_invoice_key === key) : undefined;
    if (source === 'invoice' && !published && await db.table('documents').where({ issued_invoice_key: key }).first('document_id')) {
      throw new GeneratedPdfIntegrityError();
    }
    const keyed = published ?? candidates.find((candidate) => candidate.generation_key !== null);
    if (keyed) {
      const storedKey = keyed.generation_key!;
      const rightIdentity = source === 'invoice' ? storedKey === key || (published && storedKey === null)
        : storedKey.startsWith(sentPrefix) && storedKey.endsWith('"]') &&
          GENERATED_UUID.test(storedKey.slice(sentPrefix.length, -2));
      if (!rightIdentity || !PDF_DIGEST.test(keyed.generation_sha256 ?? '')) {
        throw new GeneratedPdfIntegrityError();
      }
    }

    let selected: { issued: typeof candidates[number]; file: FileStore } | null = null;
    const historical = new Map(candidates.map((candidate) => [candidate.document_id, candidate]));
    for (const issued of keyed ? [keyed] : historical.values()) {
      const file = issued.file_id && issued.mime_type === PDF_MIME_TYPE
        ? await FileStoreModel.findById(knex, issued.file_id)
        : null;
      if (!file || file.tenant !== this.tenant || file.mime_type !== PDF_MIME_TYPE || isProductArtifact(file)) {
        throw new GeneratedPdfIntegrityError();
      }

      if (!keyed) {
        // Ordinary uploads cannot write to the historical filing namespace.
        // The original file-store name survives changes to document metadata.
        if (issued.storage_path !== file.storage_path || !file.storage_path.startsWith(storagePrefix) ||
            !/^\d+-[a-z0-9]+\.pdf$/.test(file.storage_path.slice(storagePrefix.length))) {
          throw new GeneratedPdfIntegrityError();
        }
        if (signedOriginalName && signedOriginalName === file.original_name) continue;
        if (selected || !legacyOriginalNames.includes(file.original_name)) {
          throw new GeneratedPdfIntegrityError();
        }
        const alias = await db.table('documents')
          .where({ file_id: file.file_id }).whereNot({ document_id: issued.document_id }).first('document_id');
        const otherSource = await db.table('document_associations')
          .where({ document_id: issued.document_id })
          .whereIn('entity_type', ['invoice', 'quote', 'sales_order'])
          .whereNot((association) => association.where({ entity_id: entityId, entity_type: source }))
          .first('document_id');
        if (alias || otherSource) throw new GeneratedPdfIntegrityError();
      }

      selected = { issued, file };
    }
    if (!selected) return null;
    const { issued, file } = selected;

    const provider = await StorageProviderFactory.createProvider();
    const bytes = await provider.download(file.storage_path);
    if (issued.generation_sha256 !== null) {
      verifyPdfDigest(bytes, issued.generation_sha256);
    } else if (bytes.subarray(0, 5).toString('ascii') !== '%PDF-') {
      throw new GeneratedPdfIntegrityError();
    }

    return { documentId: issued.document_id, bytes };
  }

  private async findStoredPdf(
    knexOrTrx: Knex | Knex.Transaction,
    target: FilingTarget,
    clientVisible: boolean,
    reservedOnly = false,
  ): Promise<StoredPdfResult | null> {
    const db = tenantDb(knexOrTrx, this.tenant);
    const query = db.table('documents').where({
      generation_key: target.generationKey, is_client_visible: clientVisible,
      ...(!reservedOnly ? { mime_type: PDF_MIME_TYPE } : {}),
    });
    const columns = ['document_id', 'file_id', 'generation_sha256', 'source_template_id', 'mime_type'];
    if (reservedOnly) columns.push('invoice_delivery_reserved', 'invoice_delivery_attempts');
    if (reservedOnly && clientVisible) query.whereRaw('cardinality(invoice_delivery_attempts) > 0');
    const existing = await query.first(...columns);
    if (reservedOnly && !existing?.invoice_delivery_reserved && !existing?.invoice_delivery_attempts?.length) return null;
    if (existing && reservedOnly && (existing.mime_type !== PDF_MIME_TYPE ||
        !existing.file_id || !PDF_DIGEST.test(existing.generation_sha256 ?? ''))) {
      throw new GeneratedPdfIntegrityError();
    }
    if (!existing?.file_id || !PDF_DIGEST.test(existing.generation_sha256 ?? '')) return null;

    const file = await FileStoreModel.findById(knexOrTrx, existing.file_id);
    if (!file || file.tenant !== this.tenant || file.mime_type !== PDF_MIME_TYPE || isProductArtifact(file)) {
      if (reservedOnly) throw new GeneratedPdfIntegrityError();
      return null;
    }
    try {
      const provider = await StorageProviderFactory.createProvider();
      const stream = await provider.getReadStream(file.storage_path);
      const hash = createHash('sha256');
      for await (const chunk of stream) hash.update(chunk);
      if (hash.digest('hex') !== existing.generation_sha256) {
        if (reservedOnly) throw new GeneratedPdfIntegrityError();
        return null;
      }
    } catch (error) {
      const missing = isMissingPdfStorageObject(error);
      if (error instanceof GeneratedPdfIntegrityError) throw error;
      if ((clientVisible || reservedOnly) && !missing) throw new GeneratedPdfVerificationUnavailableError(error);
      if (reservedOnly) throw new GeneratedPdfIntegrityError(error);
      return null;
    }
    return {
      ...file,
      document_id: existing.document_id,
      is_client_visible: clientVisible,
      source_template_id: existing.source_template_id ?? null,
      generation_sha256: existing.generation_sha256,
      generation_key: target.generationKey,
    };
  }

  /**
   * Whether a stored PDF answers this request. Asking for a specific template is
   * asking for that template's output, so the copy on file only counts if it is
   * what it was rendered from.
   */
  private matchesRequest(stored: StoredPdfResult, templateId?: string): boolean {
    return !templateId || stored.source_template_id === templateId;
  }

  private async fileGeneratedDocument(
    knex: Knex,
    target: FilingTarget,
    fileRecord: FileStore,
    rendered: RenderedPdf,
    userId: string,
    options: { regenerate: boolean; templateId?: string; forEmailDelivery?: boolean }
  ): Promise<{ document_id: string; issuedFile: StoredPdfResult | null; supersededFileId?: string }> {
    const renderedLocale = rendered.renderedLocale;
    const generationHash = createHash('sha256').update(rendered.buffer).digest('hex');
    const documentType = await this.resolvePdfDocumentType(knex);
    const matchesDeliveryRender = async (stored: StoredPdfResult) =>
      !options.forEmailDelivery || stored.generation_sha256 === generationHash ||
      matchesRenderedPdf(await readGeneratedPdfForDelivery(stored), rendered.buffer);

    return withTransaction(knex, async (trx: Knex.Transaction) => {
      const db = tenantDb(trx, this.tenant);
      if (target.mode === 'refresh') {
        // Serialize filing per source entity so two concurrent generations do not
        // both file the same artifact.
        await lockGeneratedDocumentFiling(trx, target.generationKey);

        if (target.sourceType === 'invoice' || target.sourceType === 'sales_order') {
          // A send may still be pending or have an ambiguous transport outcome.
          // Keep its sealed bytes available until acknowledgement publishes them.
          const reserved = await this.findStoredPdf(trx, target, false, true) ??
            (options.forEmailDelivery ? await this.findStoredPdf(trx, target, true, true) : null);
          if (reserved?.document_id) {
            if (!await matchesDeliveryRender(reserved)) throw new PendingPdfDeliveryError();
            return { document_id: reserved.document_id, issuedFile: reserved, supersededFileId: fileRecord.file_id };
          }
        }

        if (!options.regenerate) {
          const issued = await this.findStoredPdf(trx, target, true);
          if (issued?.document_id && this.matchesRequest(issued, options.templateId) &&
              await matchesDeliveryRender(issued)) {
            // Publication won the race. Downloads can reuse the issued copy.
            // An email can reuse it when it matches the new render.
            return {
              document_id: issued.document_id,
              issuedFile: issued,
              supersededFileId: fileRecord.file_id,
            };
          }
        }

        const working = await this.findStoredPdf(trx, target, false);
        if (working?.document_id) {
          // Not issued yet: keep one document per entity and point it at the fresh
          // render, so a draft invoice's filed PDF never goes stale behind the invoice.
          await db.table('documents').where({ document_id: working.document_id }).update({
            ...(documentType ?? {}),
            file_id: fileRecord.file_id,
            storage_path: fileRecord.storage_path,
            generation_sha256: generationHash,
            mime_type: 'application/pdf',
            file_size: fileRecord.file_size,
            folder_path: target.folderPath,
            edited_by: userId,
            updated_at: new Date(),
            source_template_id: rendered.templateId,
            source_template_version: rendered.templateVersion,
            rendered_locale: renderedLocale,
          });
          return {
            document_id: working.document_id,
            issuedFile: null,
            supersededFileId: working.file_id,
          };
        }
      }

      // Retire the reuse identity before reserving the key for fresh bytes.
      // Keep the previous association and digest for issued downloads.
      if (target.mode === 'refresh') {
        // Preserve the currently identifiable issued invoice on upgrades from
        // versions that recorded publication only on the reusable generation.
        if (target.sourceType === 'invoice' && !await db.table('documents')
          .where({ issued_invoice_key: target.generationKey }).first('document_id')) {
          await db.table('documents').where({
            generation_key: target.generationKey, is_client_visible: true, mime_type: PDF_MIME_TYPE,
          }).whereNotNull('generation_sha256').update({ issued_invoice_key: target.generationKey });
        }
        await db.table('documents').where({ generation_key: target.generationKey })
          .update({ generation_key: null });
      }
      const documentId = uuidv4();
      await db.table('documents').insert({
        ...(documentType ?? { type_id: null }),
        document_id: documentId,
        document_name: target.documentName,
        user_id: userId,
        created_by: userId,
        order_number: 0,
        tenant: this.tenant,
        file_id: fileRecord.file_id,
        storage_path: fileRecord.storage_path,
        mime_type: 'application/pdf',
        file_size: fileRecord.file_size,
        folder_path: target.folderPath,
        is_client_visible: target.isClientVisible,
        generation_key: target.generationKey,
        generation_sha256: generationHash,
        source_template_id: rendered.templateId,
        source_template_version: rendered.templateVersion,
        rendered_locale: renderedLocale,
      });

      await DocumentAssociation.create(trx, {
        document_id: documentId,
        entity_id: target.entityId,
        entity_type: target.sourceType,
        tenant: this.tenant,
      });

      if (target.clientId) {
        await DocumentAssociation.create(trx, {
          document_id: documentId,
          entity_id: target.clientId,
          entity_type: 'client',
          tenant: this.tenant,
        });
      }

      return { document_id: documentId, issuedFile: null };
    });
  }

  /**
   * The PDF document type, so a filed invoice carries the same type/icon as an
   * uploaded PDF and answers the Documents page's type filter.
   */
  private async resolvePdfDocumentType(
    knex: Knex
  ): Promise<(Pick<IDocument, 'type_id'> & Partial<Pick<IDocument, 'shared_type_id'>>) | null> {
    try {
      const db = tenantDb(knex, this.tenant);

      const tenantType = await db.table('document_types')
        .where({ type_name: 'application/pdf' })
        .first<{ type_id: string } | undefined>('type_id');
      if (tenantType?.type_id) {
        return { type_id: tenantType.type_id };
      }

      const sharedType = await db.table('shared_document_types')
        .where({ type_name: 'application/pdf' })
        .first<{ type_id: string } | undefined>('type_id');
      if (sharedType?.type_id) {
        return { type_id: null, shared_type_id: sharedType.type_id };
      }
    } catch (error) {
      console.error('Failed to resolve the PDF document type:', error);
    }

    return null;
  }

  /** Retire a stored PDF that is no longer any document's file, so repeat renders do not pile up. */
  private async discardStoredFile(
    knex: Knex,
    fileId: string | undefined,
    userId: string
  ): Promise<void> {
    if (!fileId) return;
    try {
      await FileStoreModel.softDelete(knex, fileId, userId);
    } catch (error) {
      console.error('Failed to retire superseded generated PDF:', error);
    }
  }

  /**
   * The client a rendered document is addressed to. Same lookups
   * `resolveFilingTarget` does, minus the filing rules: quotes are filed against
   * the quote alone, but they are still *sent* to a client, and it is that
   * client's language the document must speak.
   */
  private async resolveRecipientClientId(
    knex: Knex,
    options: { invoiceId?: string; quoteId?: string; salesOrderId?: string }
  ): Promise<string | null> {
    try {
      const db = tenantDb(knex, this.tenant);
      if (options.invoiceId) {
        const invoice = await db.table('invoices')
          .where({ invoice_id: options.invoiceId })
          .first<{ client_id?: string | null } | undefined>('client_id');
        return invoice?.client_id ?? null;
      }
      if (options.salesOrderId) {
        const salesOrder = await db.table('sales_orders')
          .where({ so_id: options.salesOrderId })
          .first<{ client_id?: string | null } | undefined>('client_id');
        return salesOrder?.client_id ?? null;
      }
      if (options.quoteId) {
        const quote = await db.table('quotes')
          .where({ quote_id: options.quoteId })
          .first<{ client_id?: string | null } | undefined>('client_id');
        return quote?.client_id ?? null;
      }
    } catch {
      // Fall through to the tenant default rather than failing the render.
    }
    return null;
  }

  /**
   * The locale a document is rendered in. English when nothing resolves — a
   * document that renders in the wrong language is recoverable, one that fails
   * to render is not.
   *
   * Public because the on-screen previews resolve it through this exact seam:
   * what an MSP sees before sending has to be what the client receives.
   */
  async resolveRenderLocale(options: {
    invoiceId?: string;
    quoteId?: string;
    salesOrderId?: string;
  }): Promise<string> {
    // A plain document render has no template chrome to translate and is never
    // filed, so there is nothing to resolve a locale for.
    if (!options.invoiceId && !options.quoteId && !options.salesOrderId) {
      return 'en';
    }
    try {
      return await runWithTenant(this.tenant, async () => {
        const { knex } = await createTenantKnex();
        const clientId = await this.resolveRecipientClientId(knex, options);
        return (await this.resolveRenderedLocale(knex, clientId)) ?? 'en';
      });
    } catch {
      return 'en';
    }
  }

  /**
   * The date shape a document is written in: digit order, separator and clock.
   *
   * Deliberately a separate resolution from the locale. The language a document
   * speaks and the way its dates are written answer to different things — a UK
   * client of a US MSP reads 30/09/2026 whether the invoice arrives in English
   * or French — so the recipient client's own country decides, falling back to
   * the tenant's, and finally to the fixed system default.
   *
   * Public for the same reason `resolveRenderLocale` is: the on-screen previews
   * go through this exact seam, so what an MSP approves is what the client gets.
   */
  async resolveRenderCountry(options: {
    invoiceId?: string;
    quoteId?: string;
    salesOrderId?: string;
  }): Promise<CountryDateFormat> {
    try {
      return await runWithTenant(this.tenant, async () => {
        const { knex } = await createTenantKnex();
        const clientId =
          options.invoiceId || options.quoteId || options.salesOrderId
            ? await this.resolveRecipientClientId(knex, options)
            : null;

        const country = clientId
          ? (await resolveClientCountry(knex, this.tenant, clientId))
            ?? (await resolveTenantDefaultCountry(knex, this.tenant))
          : await resolveTenantDefaultCountry(knex, this.tenant);

        return countryDateFormat(country?.code ?? null);
      });
    } catch {
      // A document dated in the wrong order is recoverable; one that fails to
      // render is not.
      return countryDateFormat(null);
    }
  }

  /**
   * The locale this document was issued in: the billing contact's, else the
   * client's, else the tenant's. Recorded against the stored document so every
   * artifact answers "what language was this?".
   */
  private async resolveRenderedLocale(knex: Knex, clientId: string | null): Promise<string | null> {
    try {
      if (!clientId) {
        return await getTenantDefaultLocale(this.tenant, 'client');
      }

      const client = await tenantDb(knex, this.tenant).table('clients')
        .where({ client_id: clientId })
        .first<{ billing_contact_id?: string | null; billing_email?: string | null } | undefined>(
          'billing_contact_id',
          'billing_email'
        );

      let email = client?.billing_email ?? null;
      if (client?.billing_contact_id) {
        const contact = await tenantDb(knex, this.tenant).table('contacts')
          .where({ contact_name_id: client.billing_contact_id })
          .first<{ email?: string | null } | undefined>('email');
        email = contact?.email ?? email;
      }

      const recipient = email ? await getUserInfoForEmail(this.tenant, email) : null;
      return await resolveEmailLocale(this.tenant, {
        email: email ?? '',
        userId: recipient?.userId,
        userType: 'client',
        clientId,
      });
    } catch {
      return null;
    }
  }

  // ---- Preview entry points -------------------------------------------------

  async renderInvoicePreview(options: {
    invoiceId: string;
    templateId?: string;
    templateAst?: TemplateAst;
    userId?: string;
    actor?: MarketplaceInvoiceEvidenceActorBridge;
    includeLicenceBreakdownAppendix?: boolean;
  }): Promise<{ html: string; css: string; templateAst: TemplateAst | null }> {
    return runWithTenant(this.tenant, async () => {
      const { knex } = await createTenantKnex();

      const dbInvoiceData = await this.getInvoiceForRendering(knex, options.invoiceId);
      if (!dbInvoiceData) {
        throw new Error(`Invoice ${options.invoiceId} not found`);
      }

      let templateAst: TemplateAst | null = options.templateAst ?? null;

      if (!templateAst) {
        const templateId = options.templateId ?? await this.resolveInvoiceTemplateId(knex, dbInvoiceData);
        if (!templateId) {
          throw new Error('No invoice templates available');
        }
        const templates = await this.getInvoiceTemplates(knex);
        const selected = templates.find((t: any) => t.template_id === templateId);
        templateAst = (selected?.templateAst ?? null) as TemplateAst | null;
        if (!templateAst) {
          const canonical = await this.getInvoiceTemplate(knex, templateId);
          templateAst = (canonical?.templateAst ?? null) as TemplateAst | null;
        }
      }

      if (!templateAst) {
        throw new Error('No invoice template AST available');
      }

      const renderLocale = await this.resolveRenderLocale({ invoiceId: options.invoiceId });
      const pricedInvoiceData = await this.withTemplatePricing(knex, options.invoiceId, dbInvoiceData, templateAst);
      const enrichedData = await this.enrichWithTenantClient(knex, pricedInvoiceData);
      // The service-period label is built here, in named months, so the mapper
      // needs the recipient's language too.
      const invoiceViewModel = mapDbInvoiceToWasmViewModel(enrichedData, renderLocale);
      if (!invoiceViewModel) {
        throw new Error(`Failed to map invoice ${options.invoiceId} to view model`);
      }

      const localized = await localizeTemplateAstForLocale(templateAst, renderLocale);
      const dateFormat = await this.resolveRenderCountry({ invoiceId: options.invoiceId });

      const licenceSnapshot = await this.resolveMarketplaceLicenceBreakdown(
        knex,
        options.invoiceId,
        {
          userId: options.userId,
          actor: options.actor,
          includeLicenceBreakdownAppendix: options.includeLicenceBreakdownAppendix,
        }
      );
      if (licenceSnapshot) {
        const breakdownRows = await buildInvoiceLicenceBreakdownTemplateRowsBridge(licenceSnapshot, {
          locale: localized.locale ?? renderLocale,
          dateFormat,
          t: localized.t,
        });
        if (breakdownRows.length > 0) {
          invoiceViewModel.licenseBreakdown = breakdownRows;
        }
      }

      const evaluation = evaluateTemplateAst(
        templateAst,
        invoiceViewModel as unknown as Record<string, unknown>,
        { bindingAliases: INVOICE_TEMPLATE_BINDING_ALIASES }
      );
      const rendered = await renderTemplateWithAssets(localized.ast, evaluation, {
        locale: localized.locale,
        dateFormat,
        t: localized.t,
      }, { knex, tenant: this.tenant, principal: options.userId ? { userId: options.userId } : 'service' });

      let html = rendered.html;
      if (licenceSnapshot && !templateBindsLicenseBreakdown(templateAst)) {
        const appendixHtml = await renderInvoiceLicenceBreakdownAppendixHtmlBridge(licenceSnapshot, {
          locale: localized.locale ?? renderLocale,
          dateFormat,
          t: localized.t,
        });
        html = await appendLicenceBreakdownAppendixToHtmlDocumentBridge(html, appendixHtml);
      }

      return { html, css: rendered.css, templateAst };
    });
  }

  /**
   * Render the exact full HTML document that `generatePDF` prints for an
   * invoice, including the optional customer-safe marketplace licence breakdown
   * appendix when enabled.
   */
  async renderInvoiceHtml(options: {
    invoiceId: string;
    templateId?: string;
    locale?: string;
    dateFormat?: CountryDateFormat;
    userId?: string;
    actor?: MarketplaceInvoiceEvidenceActorBridge;
    includeLicenceBreakdownAppendix?: boolean;
  }): Promise<{ htmlContent: string; templateAst: TemplateAst | null; templateId: string | null; templateVersion: number | null }> {
    const locale = options.locale ?? await this.resolveRenderLocale({ invoiceId: options.invoiceId });
    const dateFormat = options.dateFormat ?? await this.resolveRenderCountry({ invoiceId: options.invoiceId });
    return this.getInvoiceHtml(options.invoiceId, options.templateId, locale, dateFormat, {
      userId: options.userId,
      actor: options.actor,
      includeLicenceBreakdownAppendix: options.includeLicenceBreakdownAppendix,
    });
  }

  // ---- Quote-specific entry points -----------------------------------------

  async renderQuotePreview(options: QuotePDFOptions): Promise<{ html: string; css: string; templateAst: TemplateAst | null }> {
    return runWithTenant(this.tenant, async () => {
      const { knex } = await createTenantKnex();
      const quoteViewModel = await mapDbQuoteToViewModel(knex, this.tenant, options.quoteId);

      if (!quoteViewModel) {
        throw new Error(`Quote ${options.quoteId} not found`);
      }

      const renderLocale = await this.resolveRenderLocale({ quoteId: options.quoteId });
      await localizeQuoteCadenceGroups(quoteViewModel, renderLocale);

      const templateAst = options.templateAst
        ?? (options.templateCode
          ? getStandardQuoteTemplateAstByCode(options.templateCode)
          : (await resolveQuoteTemplateAst(knex, this.tenant, options.quoteId)).templateAst);

      if (!templateAst) {
        throw new Error('No quote template AST available');
      }
      return withTemplateImageResolver({
        knex, tenant: this.tenant, principal: options.userId ? { userId: options.userId } : 'service',
      }, async (resolveImage, assets) => {
        await attachQuoteLineImages(knex, this.tenant, quoteViewModel, templateAst, assets);

        const evaluation = evaluateTemplateAst(
          templateAst,
          quoteViewModel as unknown as Record<string, unknown>
        );
        const localized = await localizeTemplateAstForLocale(templateAst, renderLocale);
        const dateFormat = await this.resolveRenderCountry({ quoteId: options.quoteId });
        const rendered = await renderTemplateWithAssets(localized.ast, evaluation, {
          locale: localized.locale,
          dateFormat,
          t: localized.t,
        }, undefined, resolveImage);
        return { html: rendered.html, css: rendered.css, templateAst };
      }, this.quoteAssetLimits);
    });
  }

  // ---- Invoice HTML --------------------------------------------------------

  private async resolveInvoiceTemplateId(knex: Knex | Knex.Transaction, dbInvoiceData: any): Promise<string | null> {
    let templateId: string | null = null;

    try {
      const client = await tenantDb(knex, this.tenant).table('clients')
        .where({ client_id: dbInvoiceData.client_id })
        .first();
      if (client?.invoice_template_id) {
        templateId = client.invoice_template_id;
      }
    } catch {
      // Fall back to default template selection
    }

    if (!templateId) {
      const templates = await this.getInvoiceTemplates(knex);
      const defaultTemplate = templates.find((t: any) => t.is_default || t.isTenantDefault) ?? templates[0];
      templateId = defaultTemplate?.template_id ?? null;
    }

    return templateId;
  }

  private async resolveMarketplaceLicenceBreakdown(
    knex: Knex | Knex.Transaction,
    invoiceId: string,
    options?: {
      userId?: string;
      actor?: MarketplaceInvoiceEvidenceActorBridge;
      includeLicenceBreakdownAppendix?: boolean;
    }
  ): Promise<MarketplaceClientSafeInvoiceEvidenceSnapshotBridge | null> {
    if (options?.includeLicenceBreakdownAppendix === false) {
      return null;
    }
    if (!isEnterpriseMarketplaceBuild()) {
      return null;
    }

    const flagEnabled = await isMarketplaceCoreFlagEnabled({
      tenantId: this.tenant,
      userId: options?.actor?.user_id ?? options?.userId,
    });
    if (!flagEnabled) {
      return null;
    }

    let actor: MarketplaceInvoiceEvidenceActorBridge | null = null;
    if (options?.actor && typeof options.actor.user_id === 'string' && options.actor.user_id.trim().length > 0) {
      actor = options.actor;
    } else if (typeof options?.userId === 'string' && options.userId.trim().length > 0) {
      const userRow = await tenantDb(knex, this.tenant)
        .table('users')
        .where({ user_id: options.userId })
        .first<
          | {
              user_id: string;
              tenant?: string | null;
              user_type?: string | null;
              contact_id?: string | null;
            }
          | undefined
        >('user_id', 'tenant', 'user_type', 'contact_id');
      if (userRow?.user_id) {
        actor = {
          user_id: String(userRow.user_id),
          tenant: userRow.tenant ? String(userRow.tenant) : this.tenant,
          user_type: userRow.user_type ? String(userRow.user_type) : null,
          contact_id: userRow.contact_id ? String(userRow.contact_id) : null,
        };
      }
    }

    // Fail closed: omit the breakdown when no authenticated actor can be resolved.
    if (!actor) {
      return null;
    }

    // Never allow draft previews for client-portal actors.
    const allowDraftPreviewForInternal = !isClientUserType(actor.user_type ?? undefined);

    try {
      const snapshot = await readClientSafeInvoiceMarketplaceEvidenceSnapshotBridge(
        knex,
        this.tenant,
        {
          invoiceId,
          user: actor,
          allowDraftPreviewForInternal,
        }
      );
      if (!snapshot || !Array.isArray(snapshot.segments) || snapshot.segments.length === 0) {
        return null;
      }
      return snapshot;
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      // Omit the appendix cleanly when a draft/unfinalized snapshot cannot be
      // shown to this caller, without breaking ordinary PDF rendering.
      if (code === 'not_finalized') {
        return null;
      }
      throw error;
    }
  }

  private async getInvoiceHtml(
    invoiceId: string,
    overrideTemplateId?: string,
    locale?: string,
    dateFormat?: CountryDateFormat,
    breakdownOptions?: {
      userId?: string;
      renderAsService?: boolean;
      actor?: MarketplaceInvoiceEvidenceActorBridge;
      includeLicenceBreakdownAppendix?: boolean;
    }
  ): Promise<{ htmlContent: string; templateAst: TemplateAst | null; templateId: string | null; templateVersion: number | null }> {
    return runWithTenant(this.tenant, async () => {
      const { knex } = await createTenantKnex();
      const [dbInvoiceData, templates] = await Promise.all([
        this.getInvoiceForRendering(knex, invoiceId),
        this.getInvoiceTemplates(knex),
      ]);

      if (!dbInvoiceData) {
        throw new Error(`Invoice ${invoiceId} not found`);
      }

      const templateId = overrideTemplateId || await this.resolveInvoiceTemplateId(knex, dbInvoiceData);

      if (!templateId) {
        throw new Error('No invoice templates available for PDF generation');
      }

      const selectedTemplate = templates.find((entry: any) => entry.template_id === templateId) ?? null;
      let templateAst = (selectedTemplate?.templateAst ?? null) as TemplateAst | null;
      if (!templateAst && templateId) {
        const canonicalTemplate = await this.getInvoiceTemplate(knex, templateId);
        templateAst = (canonicalTemplate?.templateAst ?? null) as TemplateAst | null;
      }

      let renderedTemplateId: string | null = templateId ?? null;
      let renderedTemplateVersion: number | null = selectedTemplate?.version ?? null;

      if (!templateAst) {
        throw new Error(`Template ${templateId} does not have a templateAst payload.`);
      }

      const pricedInvoiceData = await this.withTemplatePricing(knex, invoiceId, dbInvoiceData, templateAst);
      const enrichedData = await this.enrichWithTenantClient(knex, pricedInvoiceData);
      // Named-month service periods follow the recipient's language.
      const invoiceViewModel = mapDbInvoiceToWasmViewModel(enrichedData, locale);

      if (!invoiceViewModel) {
        throw new Error(`Failed to map invoice ${invoiceId} to view model`);
      }

      await enrichInvoiceViewModelWithLocations(knex, this.tenant, invoiceViewModel, invoiceId);

      // Standard-fallback auto-branch: when no custom template was picked and
      // the invoice spans ≥2 distinct locations, swap in the by-location
      // standard template. Custom tenant templates are deliberately not
      // auto-swapped — they only pick up the new binding if authors opt in.
      if (
        selectedTemplate?.isStandard &&
        !overrideTemplateId &&
        invoiceViewModel.hasMultipleLocations
      ) {
        const fallbackCode = autoSelectStandardInvoiceTemplateCode({
          hasMultipleLocations: true,
        });
        if (fallbackCode === STANDARD_INVOICE_BY_LOCATION_CODE) {
          const fallbackAst = getStandardTemplateAstByCode(fallbackCode);
          if (fallbackAst) {
            templateAst = fallbackAst;
            renderedTemplateId = fallbackCode;
            renderedTemplateVersion = null;
          }
        }
      }

      const licenceSnapshot = await this.resolveMarketplaceLicenceBreakdown(
        knex,
        invoiceId,
        breakdownOptions
      );
      let documentTranslator: Awaited<ReturnType<typeof loadDocumentLabelTranslator>> = undefined;
      if (licenceSnapshot) {
        documentTranslator = await loadDocumentLabelTranslator(locale);
        const breakdownRows = await buildInvoiceLicenceBreakdownTemplateRowsBridge(licenceSnapshot, {
          locale,
          dateFormat,
          t: documentTranslator,
        });
        if (breakdownRows.length > 0) {
          invoiceViewModel.licenseBreakdown = breakdownRows;
        }
      }

      const evaluation = evaluateTemplateAst(
        templateAst,
        invoiceViewModel as unknown as Record<string, unknown>,
        { bindingAliases: INVOICE_TEMPLATE_BINDING_ALIASES }
      );

      let htmlContent = await renderTemplateAstHtmlDocument(templateAst, evaluation, {
        title: 'Invoice',
        assets: { knex, tenant: this.tenant, principal: breakdownOptions?.userId && !breakdownOptions.renderAsService ? { userId: breakdownOptions.userId } : 'service' },
        locale,
        dateFormat,
      });

      if (licenceSnapshot && !templateBindsLicenseBreakdown(templateAst)) {
        const appendixHtml = await renderInvoiceLicenceBreakdownAppendixHtmlBridge(licenceSnapshot, {
          locale,
          dateFormat,
          t: documentTranslator,
        });
        htmlContent = await appendLicenceBreakdownAppendixToHtmlDocumentBridge(
          htmlContent,
          appendixHtml
        );
      }

      return {
        htmlContent,
        templateAst,
        templateId: renderedTemplateId,
        templateVersion: renderedTemplateVersion,
      };
    });
  }

  private async enrichWithTenantClient(
    knex: Knex | Knex.Transaction,
    dbData: any,
  ): Promise<any> {
    try {
      const tenantParty = await fetchTenantParty(knex, this.tenant);
      if (!tenantParty) return dbData;

      return {
        ...dbData,
        tenantClient: {
          name: tenantParty.name,
          address: tenantParty.address,
          logoUrl: tenantParty.logo_url,
        },
      };
    } catch {
      return dbData;
    }
  }

  /**
   * Bundle component names/quantities always load; component prices load only
   * when the resolved template binds one (see templateComponentAmountFields), so
   * a template that shows quantities only never has prices in its view model.
   */
  private async getInvoiceForRendering(
    knex: Knex | Knex.Transaction,
    invoiceId: string,
    templateAst?: TemplateAst | null,
  ): Promise<any> {
    const invoice = await Invoice.getFullInvoiceById(knex, this.tenant, invoiceId, {
      includeBundlePresentation: true,
      bundleComponentAmountFields: templateComponentAmountFields(templateAst),
    });
    return invoice ? enrichContractChangeDescriptions(knex, this.tenant, invoiceId, invoice) : invoice;
  }

  private async withTemplatePricing(
    knex: Knex | Knex.Transaction,
    invoiceId: string,
    loaded: any,
    templateAst: TemplateAst,
  ): Promise<any> {
    return templateComponentAmountFields(templateAst).length > 0
      ? this.getInvoiceForRendering(knex, invoiceId, templateAst)
      : loaded;
  }

  private async getInvoiceTemplates(knex: Knex | Knex.Transaction): Promise<any[]> {
    return Invoice.getAllTemplates(knex, this.tenant);
  }

  private async getInvoiceTemplate(knex: Knex | Knex.Transaction, templateId: string): Promise<any | null> {
    const templates = await this.getInvoiceTemplates(knex);
    return templates.find((template: any) => template.template_id === templateId) ?? null;
  }

  // ---- Quote HTML ----------------------------------------------------------

  private async renderQuotePdf(
    options: QuotePDFOptions,
    locale: string,
    dateFormat: CountryDateFormat
  ): Promise<RenderedPdf> {
    return runWithTenant(this.tenant, async () => {
      const { knex } = await createTenantKnex();
      const quoteViewModel = await mapDbQuoteToViewModel(knex, this.tenant, options.quoteId, {
        acceptance: options.acceptance,
      });

      if (!quoteViewModel) {
        throw new Error(`Quote ${options.quoteId} not found`);
      }

      await localizeQuoteCadenceGroups(quoteViewModel, locale);

      let templateAst = options.templateAst ?? null;
      let templateId: string | null = null;

      if (!templateAst && options.templateCode) {
        templateAst = getStandardQuoteTemplateAstByCode(options.templateCode);
        templateId = options.templateCode;
      } else if (!templateAst) {
        const resolved = await resolveQuoteTemplateAst(knex, this.tenant, options.quoteId);
        templateAst = resolved.templateAst;
        templateId = resolved.templateId ?? resolved.standardCode ?? null;
      }

      if (!templateAst) {
        throw new Error('No quote template AST available for PDF generation');
      }
      const ast = templateAst;
      return withTemplateImageResolver({
        knex, tenant: this.tenant, principal: options.userId ? { userId: options.userId } : 'service',
      }, async (resolveImage, assets) => {
        await attachQuoteLineImages(knex, this.tenant, quoteViewModel, ast, assets);

        const evaluation = evaluateTemplateAst(
          ast,
          quoteViewModel as unknown as Record<string, unknown>
        );

        const renderedHtml = await renderTemplateAstHtmlDocument(ast, evaluation, {
          title: `Quote ${quoteViewModel.quote_number ?? ''}`.trim(),
          resolveImage,
          locale,
          dateFormat,
        });

        // One stamp for every template: the acceptance block is appended to the
        // finished document rather than authored into each template, so a signed
        // copy shows who accepted whichever layout the quote uses. The view model
        // carries the same fields for templates that want to bind them.
        const htmlContent = quoteViewModel.acceptance
          ? appendAcceptanceBlockToHtmlDocument(
              renderedHtml,
              renderQuoteAcceptanceBlockHtml(quoteViewModel.acceptance, {
                locale,
                dateFormat,
                timeZone: options.acceptance?.timeZone,
                t: await loadDocumentLabelTranslator(locale),
              })
            )
          : renderedHtml;

        return {
          buffer: await this.generatePDFBuffer(htmlContent, ast, assets),
          templateId,
          templateVersion: null,
          renderedLocale: locale,
        };
      }, this.quoteAssetLimits);
    });
  }

  // ---- Sales Order HTML ----------------------------------------------------

  private async getSalesOrderHtml(
    options: SalesOrderPDFOptions,
    locale?: string,
    dateFormat?: CountryDateFormat
  ): Promise<{ htmlContent: string; templateAst: TemplateAst | null; templateId: string | null; templateVersion: number | null }> {
    return runWithTenant(this.tenant, async () => {
      const { knex } = await createTenantKnex();
      const viewModel = await mapDbSalesOrderToViewModel(knex, this.tenant, options.salesOrderId);

      if (!viewModel) {
        throw new Error(`Sales order ${options.salesOrderId} not found`);
      }

      const documentType = options.documentType ?? 'sales-order';
      let templateAst = options.templateAst ?? null;
      let templateId: string | null = null;
      let templateVersion: number | null = null;

      if (!templateAst && options.templateCode) {
        templateAst = getStandardSalesOrderTemplateAstByCode(options.templateCode);
        templateId = options.templateCode;
      } else if (!templateAst) {
        const resolved = await resolveSalesOrderTemplateAst(knex, this.tenant, documentType, { clientId: viewModel.client_id });
        templateAst = resolved.ast;
        templateId = resolved.templateId;
        templateVersion = resolved.templateVersion;
      }

      if (!templateAst) {
        throw new Error('No sales order template AST available for PDF generation');
      }

      const evaluation = evaluateTemplateAst(
        templateAst,
        viewModel as unknown as Record<string, unknown>,
        { bindingAliases: INVOICE_TEMPLATE_BINDING_ALIASES }
      );

      const htmlContent = await renderTemplateAstHtmlDocument(templateAst, evaluation, {
        title: `Sales Order ${viewModel.so_number ?? ''}`.trim(),
        assets: { knex, tenant: this.tenant, principal: options.userId ? { userId: options.userId } : 'service' },
        locale,
        dateFormat,
      });

      return { htmlContent, templateAst, templateId, templateVersion };
    });
  }

  // ---- Document HTML -------------------------------------------------------

  private async getDocumentHtml(documentId: string): Promise<string> {
    return runWithTenant(this.tenant, async () => {
      const { knex } = await createTenantKnex();
      const document = await this.getDocumentRecord(documentId);

      if (!document) {
        throw new Error(`Document ${documentId} not found`);
      }

      let htmlContent = '';
      const db = tenantDb(knex, this.tenant);

      const blockContent = await db.table('document_block_content')
        .where({ document_id: documentId })
        .first();

      if (blockContent && getMeaningfulBlockContentMarkdown(blockContent.block_data)) {
        htmlContent = convertBlockContentToHTML(blockContent.block_data);
      }

      if (!htmlContent.trim()) {
        const textContent = await db.table('document_content')
          .where({ document_id: documentId })
          .first();

        if (textContent && textContent.content) {
          if (document.mime_type === 'text/markdown') {
            const { marked } = await import('marked');
            htmlContent = await marked(textContent.content);
          } else {
            const escapedText = textContent.content
              .replace(/&/g, '&amp;')
              .replace(/</g, '&lt;')
              .replace(/>/g, '&gt;');
            htmlContent = `<pre>${escapedText}</pre>`;
          }
        } else {
          throw new Error(`Document ${documentId} has no content`);
        }
      }

      // Stored document content can contain raw HTML even when its MIME type is
      // Markdown. Sanitize only that untrusted fragment so generated invoice
      // templates can retain their trusted inline SVG barcodes and QR codes.
      htmlContent = (await sanitizeEmailHtml(htmlContent)) ?? '';

      const escapedTitle = escapeHtmlText(document.document_name || 'Document');

      return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${escapedTitle}</title>
    <style>
${PDF_FONT_FACE_CSS}
      body { font-family: 'Inter', 'Segoe UI', system-ui, -apple-system, sans-serif; margin: 0; padding: 5mm; }
      pre { white-space: pre-wrap; word-wrap: break-word; }
      h1, h2, h3, h4, h5, h6 { margin-top: 1em; margin-bottom: 0.5em; }
      .document-title { margin-top: 0; padding-bottom: 0.4em; border-bottom: 1px solid #e2e8f0; font-size: 1.8em; }
      p { margin-top: 0; margin-bottom: 1em; }
      table { border-collapse: collapse; width: 100%; margin-bottom: 1em; }
      th, td { border: 1px solid #ddd; padding: 8px; text-align: left; }
      ul, ol { padding-left: 20px; margin-top: 0; margin-bottom: 1em; }
      blockquote { border-left: 3px solid #ddd; margin: 0 0 1em; padding: 0.5em 1em; color: #555; }
      img { max-width: 100%; height: auto; }
      a { color: #1e40af; text-decoration: underline; }
      code, pre { font-family: 'JetBrains Mono', ui-monospace, monospace; }
      code { background-color: #f1f5f9; padding: 1px 4px; border-radius: 3px; font-size: 0.9em; }
      pre code { background: none; padding: 0; }
      pre { background-color: #f8fafc; padding: 12px; border-radius: 6px; border: 1px solid #e2e8f0; }
    </style>
  </head>
  <body>
    <h1 class="document-title">${escapedTitle}</h1>
    ${htmlContent}
  </body>
</html>`;
    });
  }

  private async getDocumentRecord(documentId: string): Promise<{ document_id: string; document_name: string; mime_type?: string; tenant: string } | null> {
    const { knex } = await createTenantKnex();
    return (await tenantDb(knex, this.tenant).table('documents')
      .where({ document_id: documentId })
      .select('document_id', 'document_name', 'mime_type', 'tenant')
      .first()) ?? null;
  }

  // ---- Puppeteer -----------------------------------------------------------

  private async generatePDFBuffer(htmlContent: string, templateAst?: TemplateAst | null, assetResolver?: RenderAssetResolver): Promise<Buffer> {
    return renderIsolatedHtmlToPdf(
      browserPoolService,
      htmlContent,
      templateAst ? resolvePdfPrintOptionsFromAst(templateAst) : DEFAULT_DOCUMENT_PDF_OPTIONS,
      { unembeddableImages: templateAst ? 'omit' : 'placeholder', remoteAssets: templateAst ? 'block' : 'inline', assetResolver },
    );
  }
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export function createPDFGenerationService(tenant: string): PDFGenerationService {
  return new PDFGenerationService(tenant);
}

/**
 * Publish generated documents for an entity to the client portal using an
 * existing Knex connection or transaction. Generated invoice/sales-order
 * documents are filed MSP-only; they become client-visible at send/delivery
 * acknowledgement time, not at generation time.
 */
export async function publishGeneratedDocumentsToClientWithDb(
  conn: Knex | Knex.Transaction,
  tenant: string,
  sourceType: 'invoice',
  entityId: string,
  attachment?: InvoiceDeliveryAttachmentIdentity | null,
): Promise<number> {
  const key = generationKey(tenant, sourceType, entityId, 'invoice', null);

  const publish = async (dbConn: Knex.Transaction) => {
    const db = tenantDb(dbConn, tenant);
    const associations = await db.table('document_associations')
      .where({ entity_id: entityId, entity_type: sourceType })
      .pluck<string[]>('document_id');
    if (associations.length === 0) return 0;
    const current = db.table('documents').whereIn('document_id', associations).where({ generation_key: key });
    const document = await current.clone().first('is_client_visible');
    if (!document) return 0;
    if (document.is_client_visible) return 1;
    await clearIssuedInvoiceKey(dbConn, tenant, key);
    return current.update({ is_client_visible: true, issued_invoice_key: key });
  };

  if (attachment && (attachment.tenant !== tenant || attachment.invoiceId !== entityId)) {
    throw new GeneratedPdfIntegrityError();
  }
  return withTransaction(conn, async (trx) => {
    await lockGeneratedDocumentFiling(trx, key);
    return attachment ? publishReservedPdf(trx, attachment, key) : publish(trx);
  });
}

/** Publish the filed document at acknowledgement time. */
export async function publishGeneratedDocumentsToClient(
  tenant: string,
  sourceType: 'invoice',
  entityId: string,
  attachment?: InvoiceDeliveryAttachmentIdentity | null,
): Promise<number> {
  return runWithTenant(tenant, async () => {
    const { knex } = await createTenantKnex();
    return publishGeneratedDocumentsToClientWithDb(knex, tenant, sourceType, entityId, attachment);
  });
}
