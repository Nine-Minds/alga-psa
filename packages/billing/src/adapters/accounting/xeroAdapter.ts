import { expandAccountingExportCharges } from '../../services/accountingExportChargeExpansion';
import { isTaxProviderInvoice } from '@alga-psa/shared/billingClients/taxProvider/invoiceTaxPending';
/* eslint-disable custom-rules/no-feature-to-feature-imports -- Accounting export adapter - intentionally bridges billing and Xero integration APIs */
import logger from '@alga-psa/core/logger';
import { Knex } from 'knex';
import {
  AccountingChangeSet,
  AccountingExportAdapter,
  AccountingExportAdapterCapabilities,
  AccountingExportAdapterContext,
  AccountingExportDeliveryResult,
  AccountingExportDeliveryDocumentFailure,
  AccountingExportTransformResult,
  AccountingExportDocument,
  AccountingExternalChange,
  ExternalInvoiceFetchResult,
  ExternalInvoiceData,
  ExternalInvoiceChargeTax,
  AdjustmentAccountingProvider,
  NormalizedExternalDocumentPayload,
  NormalizedExternalPaymentPayload,
  PendingTaxImportRecord
} from '@alga-psa/types';
import {
  XeroClientService,
  XeroInvoicePayload,
  XeroInvoiceDetails,
  XeroInvoiceLinePayload,
  XeroTrackingCategoryOption,
  XeroTaxComponentPayload
} from '@alga-psa/integrations/lib/xero/xeroClientService';
import {
  mergeTrackingOptions,
  normalizeTrackingOptions,
  resolveXeroServiceTarget,
  safeString
} from './xeroLineMapping';
import {
  parseXeroAdjustmentReference,
  xeroAllocationExternalId,
  xeroAllocationSyncToken
} from './xeroAdjustmentIdentity';
import { createHash } from 'node:crypto';
import { createTenantKnex, registerAfterCommit, tenantDb, withTransaction } from '@alga-psa/db';
import { publishEvent } from '@alga-psa/event-bus/publishers';
import { startInvoiceAutopay } from '../../services/autopayBridge';
import { issueReplenishmentAwaitingInvoiceNumber } from '../../lib/prepaidReplenishmentEmail';
import { lockInvoiceForExternalSync } from '../../lib/invoiceExternalSyncLock';
import { discountTaxDonorItemId } from '../../lib/billing/invoiceDiscountPools';
import { AccountingMappingResolver, MappingResolution } from '../../services/accountingMappingResolver';
import { CompanyAccountingSyncService } from '../../services/companySync/companySyncService';
import { KnexCompanyMappingRepository } from '../../services/companySync/companyMappingRepository';
import { buildNormalizedCompanyPayload } from '../../services/companySync/companySyncNormalizer';
import { XeroCompanyAdapter } from '../../services/companySync/adapters/xeroCompanyAdapter';
import { resolveClientExportEmail } from './exportRecipientEmails';
import { KnexInvoiceMappingRepository } from '../../repositories/invoiceMappingRepository';
import { resolveXeroRealmAliases } from '../../services/accountingSync/xeroRealmIdentity';
import { AppError, currencyFractionDigits, fromMinorUnits, toMinorUnits } from '@alga-psa/core';
import { reconcileExportLineQuantity } from './exportLineQuantity';
import { resolveInitialInvoiceNumberSource } from '../../services/accountingSync/invoiceNumberSource';
import { classifyInvoiceCreditHandling } from '../../services/prepaidReplenishmentSettlement';
import {
  buildXeroInvoiceReference,
  referenceCarriesNumber
} from '@alga-psa/integrations/lib/xero/xeroReference';

const XERO_MAX_QUANTITY_DECIMALS = 4;
const XERO_MAX_UNIT_PRICE_DECIMALS = 4;

export { buildXeroInvoiceReference };

function resolveXeroLineServicePeriod(
  line: AccountingExportAdapterContext['lines'][number]
): {
  servicePeriodStart: string | null;
  servicePeriodEnd: string | null;
} {
  if (line.payload?.service_period_source === 'financial_document_fallback') {
    return {
      servicePeriodStart: null,
      servicePeriodEnd: null
    };
  }

  // Xero can represent both boundaries, so keep the compatibility summary range on the
  // line payload and let the downstream client flatten that range into description copy
  // only when the external API cannot represent the period semantics directly.
  return {
    servicePeriodStart: line.service_period_start ?? null,
    servicePeriodEnd: line.service_period_end ?? null
  };
}

type DbInvoice = {
  invoice_id: string;
  invoice_number?: string | null;
  po_number?: string | null;
  invoice_date?: string | Date | null;
  due_date?: string | Date | null;
  client_id?: string | null;
  currency_code?: string | null;
  /** alga | pending_external | external (alga-2026-0002746). Absent on legacy fixtures = alga. */
  invoice_number_source?: string | null;
  /** Drafts exported ahead of finalize (delegated tax) have no finalized_at yet. */
  finalized_at?: string | Date | null;
  tax_source?: string | null;
  tax_provider?: string | null;
  invoice_type?: string | null;
  is_prepayment?: boolean | null;
  total_amount?: number | string | null;
  updated_at?: string | Date | null;
};

type DbCharge = {
  item_id: string;
  invoice_id: string;
  service_id?: string | null;
  description?: string | null;
  quantity?: number | null;
  unit_price?: number | null;
  seat_quantity_authoritative?: boolean;
  total_price: number;
  net_amount?: number | null;
  tax_amount?: number | null;
  tax_region?: string | null;
  is_discount?: boolean | null;
  is_taxable?: boolean | null;
  tax_treatment?: 'taxable' | 'non_taxable' | null;
  external_tax_code?: string | null;
  adjustment_source_kind?: string | null;
  applies_to_item_id?: string | null;
  applies_to_service_id?: string | null;
  manual_line_metadata?: unknown;
  is_manual?: boolean | null;
};

type DbClient = {
  client_id: string;
  client_name: string;
  billing_email?: string | null;
  region_code?: string | null;
};

type MappingRowRaw = {
  id: string;
  integration_type: string;
  alga_entity_type: string;
  alga_entity_id: string;
  external_entity_id: string;
  external_realm_id?: string | null;
  metadata?: unknown;
};

type MappingRow = {
  id: string;
  integration_type: string;
  alga_entity_type: string;
  alga_entity_id: string;
  external_entity_id: string;
  external_realm_id?: string | null;
  metadata: Record<string, any> | null;
};

interface XeroDocumentPayload {
  tenantId: string;
  connectionId?: string | null;
  invoice: XeroInvoicePayload;
  /** Charge IDs in same order as invoice.lines[] for mapping after delivery */
  chargeIds: string[];
  /** Original invoice parent and fixed-detail identities parallel to chargeIds. */
  chargeLineage: Array<{ parentChargeId: string; allocationDetailId?: string }>;
  /**
   * Who owns the invoice number. `pending_external` invoices are sent without an
   * InvoiceNumber and settled (Xero's number written back) on every delivery.
   */
  numberSource?: 'alga' | 'pending_external' | 'external';
  /**
   * Set on a draft stored as `pending_external` that the setting would now
   * number in Alga. An earlier create may have reached Xero, so `deliver`
   * returns it to `alga` only after the Reference lookup finds no live match.
   */
  useAlgaNumberIfNotInXero?: boolean;
  /** The Alga number the invoice carried when exported (provisional while pending). */
  provisionalInvoiceNumber?: string | null;
  /** invoices.updated_at at transform time; feeds the idempotency key. */
  invoiceUpdatedAt?: string | null;
  mapping: {
    clientId: string;
    source?: string;
  };
}

type LineAmountType = 'Exclusive' | 'Inclusive' | 'NoTax';

export class XeroAdapter implements AccountingExportAdapter {
  static readonly TYPE = 'xero';

  static async create(): Promise<XeroAdapter> {
    return new XeroAdapter();
  }

  readonly type = XeroAdapter.TYPE;
  private readonly companyAdapter = new XeroCompanyAdapter();

  /**
   * AlgaPay refund and credit effects. Enterprise only: the Community stub
   * supplies no provider. The generic outbound capability flags stay off.
   */
  async adjustmentAccounting(
    tenantId: string,
    targetRealm: string
  ): Promise<AdjustmentAccountingProvider | undefined> {
    const { createXeroAdjustmentProvider } = await import(
      '@enterprise/lib/billing/accountingSync/xeroAdjustmentProvider'
    );
    return createXeroAdjustmentProvider(tenantId, targetRealm);
  }

  capabilities(): AccountingExportAdapterCapabilities {
    return {
      deliveryMode: 'api',
      supportedExportTypes: ['invoice'],
      supportsPartialRetry: true,
      supportsInvoiceUpdates: true,
      supportsTaxDelegation: true,
      supportsInvoiceFetch: true,
      supportsTaxComponentImport: true, // Xero provides detailed tax component breakdown
      supportsChangePolling: true,
      // Xero outbound writes beyond invoice export are not implemented. These
      // flags make shared appliers gate them explicitly (observable exception)
      // instead of dispatching through another provider's client.
      supportsPaymentRecording: false,
      supportsOutboundPayment: false,
      supportsOutboundCredit: false,
      supportsOutboundVoid: false
    };
  }

  /**
   * Poll changed invoices, payments and credit notes since a cursor.
   *
   * Pagination: each Xero collection is fetched page by page (100 per page)
   * until a short page is returned, so the caller receives a complete change
   * set before the cycle may advance its cursor. A repeated page fails the
   * poll rather than returning an incomplete set or looping indefinitely.
   *
   * Replay/idempotency: every emitted change carries a stable external id and
   * a `syncToken` (Xero UpdatedDateUTC, plus amount for synthesized credit
   * allocations). The shared appliers no-op on an unchanged token, which makes
   * overlapping polls and the cursor overlap window safe.
   *
   * Reversals: a status of DELETED/VOIDED emits a deleted document change; a
   * removed credit allocation emits a deleted synthesized payment change for
   * the previously recorded ledger row.
   */
  async fetchChanges(
    tenantId: string,
    since: string,
    targetRealm?: string | null
  ): Promise<AccountingChangeSet> {
    if (!targetRealm) {
      throw new AppError('XERO_REALM_REQUIRED', 'Xero change polling requires a connection id');
    }

    // Conservative pre-poll watermark: any change written after this instant is
    // re-fetched on the next cycle, so a poll that outlives the cursor overlap
    // can never skip a record it happened to collect before that record was
    // written. `fetchedAt` is therefore the *start* of the poll, not its end.
    const watermark = new Date().toISOString();

    const client = await XeroClientService.create(tenantId, targetRealm);
    const changes: AccountingExternalChange[] = [];

    const [invoices, payments, creditNotes] = await Promise.all([
      this.collectChanged(client, 'invoice', since),
      this.collectChanged(client, 'payment', since),
      this.collectChanged(client, 'creditNote', since)
    ]);

    const truncated = invoices.truncated || payments.truncated || creditNotes.truncated;

    for (const record of invoices.records) {
      const change = normalizeXeroInvoice(record);
      if (change) {
        changes.push(change);
      }
    }

    for (const record of payments.records) {
      const change = normalizeXeroPayment(record);
      if (change) {
        changes.push(change);
      }
    }

    const currentCreditAllocations = new Map<string, Set<string>>();
    for (const record of creditNotes.records) {
      const documentChange = normalizeXeroCreditNote(record);
      if (documentChange) {
        changes.push(documentChange);
      }
      const creditNoteId = String(record?.CreditNoteID ?? '');
      if (!creditNoteId) {
        continue;
      }
      const allocationIds = new Set<string>();
      for (const allocationChange of normalizeXeroCreditAllocations(record)) {
        changes.push(allocationChange);
        allocationIds.add(allocationChange.externalId);
      }
      currentCreditAllocations.set(creditNoteId, allocationIds);
    }

    // Reconcile credit notes whose allocations were removed: emit a deletion
    // for any previously recorded synthetic allocation that is no longer in
    // Xero's current allocation set. Deletions are emitted before the document
    // changes that may have created them so a replacement is reversible even
    // if a consumer does not reorder; the shared cycle still sorts deletions
    // ahead of applications.
    if (currentCreditAllocations.size > 0) {
      const removed = await this.findRemovedCreditAllocations(
        tenantId,
        targetRealm,
        currentCreditAllocations
      );
      changes.unshift(...removed);
    }

    // Only a fully collected set may advance the pre-poll watermark. Timestamps
    // from individual feeds cannot represent progress through numbered pages.
    return {
      changes,
      truncated,
      fetchedAt: watermark
    };
  }

  private async collectChanged(
    client: XeroClientService,
    kind: 'invoice' | 'payment' | 'creditNote',
    since: string
  ): Promise<{ records: Array<Record<string, any>>; truncated: boolean }> {
    const records: Array<Record<string, any>> = [];
    const seenPages = new Set<string>();
    const idField = kind === 'invoice' ? 'InvoiceID' : kind === 'payment' ? 'PaymentID' : 'CreditNoteID';

    for (let page = 1; ; page += 1) {
      const result =
        kind === 'invoice'
          ? await client.listChangedInvoices(since, page)
          : kind === 'payment'
            ? await client.listChangedPayments(since, page)
            : await client.listChangedCreditNotes(since, page);

      // Detect servers ignoring the page argument without imposing a ceiling
      // that permanently strands large histories or timestamp ties. Identity,
      // not UpdatedDateUTC, determines whether a page made progress.
      const pageIds = JSON.stringify(result.records.map((record) => record[idField]).sort());
      if ((result.hasMore && result.records.length === 0) || (result.records.length > 0 && seenPages.has(pageIds))) {
        throw new AppError('XERO_PAGINATION_STALLED', `Xero ${kind} pagination did not advance at page ${page}`);
      }
      seenPages.add(pageIds);
      records.push(...result.records);

      if (!result.hasMore) {
        return { records, truncated: false };
      }
    }
  }

  private async findRemovedCreditAllocations(
    tenantId: string,
    targetRealm: string,
    current: Map<string, Set<string>>
  ): Promise<AccountingExternalChange[]> {
    const creditNoteIds = Array.from(current.keys());
    if (creditNoteIds.length === 0) {
      return [];
    }

    const { knex } = await createTenantKnex();
    // Accept the connection's uniquely-owned organisation id as a historical
    // alias for mappings created before the identity was unified.
    const realmIds = await resolveXeroRealmAliases(tenantId, targetRealm);
    const acceptedRealms = realmIds.length > 0 ? realmIds : [targetRealm];
    // `metadata->>` is a JSON expression, not a column: bind it through a raw
    // parameterized predicate so PostgreSQL evaluates the extraction instead
    // of looking for a column literally named `metadata->>xero_credit_note_id`.
    const rows = await tenantDb(knex, tenantId).table<MappingRowRaw>('tenant_external_entity_mappings')
      .select('*')
      .where('integration_type', this.type)
      .where('alga_entity_type', 'invoice_payment')
      .whereIn('external_realm_id', acceptedRealms)
      .whereNull('deleted_at')
      .whereRaw("(metadata->>'xero_credit_note_id') = ANY(?)", [creditNoteIds]);

    const removed: AccountingExternalChange[] = [];
    for (const row of rows) {
      const metadata = parseMetadata(row.metadata) ?? {};
      const creditNoteId = String(metadata.xero_credit_note_id ?? '');
      if (!creditNoteId) {
        continue;
      }
      const allocations = current.get(creditNoteId);
      if (allocations && !allocations.has(row.external_entity_id)) {
        removed.push({
          entityType: 'Payment',
          externalId: row.external_entity_id,
          deleted: true,
          updatedAt: new Date().toISOString()
        });
      }
    }
    return removed;
  }

  async transform(context: AccountingExportAdapterContext): Promise<AccountingExportTransformResult> {
    const tenantId = context.batch.tenant;
    if (!tenantId) {
      throw new AppError('XERO_TENANT_REQUIRED', 'Xero export requires batch tenant identifier');
    }
    const targetRealm = context.batch.target_realm;
    if (!targetRealm) {
      throw new AppError('XERO_REALM_REQUIRED', 'Xero export requires an immutable batch target realm');
    }

    const { knex } = await createTenantKnex();
    const companySyncService = CompanyAccountingSyncService.create({
      mappingRepository: new KnexCompanyMappingRepository(knex),
      adapterFactory: (adapterType) => (adapterType === XeroAdapter.TYPE ? this.companyAdapter : null)
    });
    const resolver = await AccountingMappingResolver.create({ companySyncService });
    const invoiceMappingRepository = new KnexInvoiceMappingRepository(knex);

    const invoicesById = await this.loadInvoices(knex, tenantId, context);
    const loadedCharges = await this.loadCharges(knex, tenantId, context);
    const expanded = await expandAccountingExportCharges(knex, tenantId, loadedCharges, context.lines);
    const chargesById = expanded.charges;
    context = { ...context, lines: expanded.lines };
    const clientData = await this.loadClients(knex, tenantId, context, invoicesById);

    const linesByInvoice = groupBy(context.lines, (line) => line.document_id);
    const documents: AccountingExportDocument[] = [];
    let providerTaxMappingResolved = false;
    let providerTaxMapping: MappingResolution | null = null;
    const resolveProviderTaxMapping = async (): Promise<MappingResolution | null> => {
      if (!providerTaxMappingResolved) {
        providerTaxMapping = await resolver.resolveProviderTaxCodeMapping({
          tenantId: context.batch.tenant,
          adapterType: this.type,
          targetRealm: context.batch.target_realm
        });
        providerTaxMappingResolved = true;
      }
      return providerTaxMapping;
    };

    for (const [invoiceId, exportLines] of linesByInvoice.entries()) {
      let invoice = invoicesById.get(invoiceId);
      if (!invoice) {
        throw new AppError('XERO_INVOICE_NOT_FOUND', `Invoice ${invoiceId} not found for tenant ${tenantId}`);
      }

      // If this invoice was already exported to Xero, look up the Xero InvoiceID
      // and the per-charge LineItemIDs so we can send them back on this export.
      // Xero upserts invoices by InvoiceNumber; without an InvoiceID on an update
      // it rematches by number and then rejects any LineItemID it doesn't already
      // have in that draft. Threading the known IDs makes the retry idempotent.
      const existingMapping = await invoiceMappingRepository.findInvoiceMapping({
        tenantId,
        adapterType: this.type,
        invoiceId,
        targetRealm
      });

      // Export suppression: a tombstoned (unlinked) mapping must never be
      // re-exported as a brand-new remote document. Unlink is an explicit
      // stop — a later export requires an explicit relink-or-recreate choice.
      if (!existingMapping) {
        const unlinked = await invoiceMappingRepository.findUnlinkedInvoiceMapping({
          tenantId,
          adapterType: this.type,
          invoiceId,
          targetRealm: context.batch.target_realm ?? null
        });
        if (unlinked) {
          throw new AppError(
            'XERO_EXPORT_UNLINKED_DOCUMENT',
            `Invoice ${invoiceId} was unlinked from Xero (external id ${unlinked.externalInvoiceId}). ` +
              'Relink it or explicitly re-create it before exporting — nothing was written to Xero.'
          );
        }
      }

      // A draft whose tax is delegated is exported before finalize. Decide its
      // number source now, with finalize's own resolver, so the first create
      // already omits InvoiceNumber when Xero is to number it. Only a first
      // export: an invoice already in Xero was numbered by whoever created it.
      let useAlgaNumberIfNotInXero = false;
      if (!existingMapping) {
        ({ invoice, useAlgaNumberIfNotInXero } = await this.resolveDraftNumberSource(knex, tenantId, invoice));
      }
      const storedChargeLineMappings = Array.isArray(
        (existingMapping?.metadata as any)?.chargeLineMappings
      )
        ? ((existingMapping!.metadata as any).chargeLineMappings as Array<{
            chargeId: string;
            xeroLineItemId: string;
          }>)
        : [];
      const knownChargeToXeroLineItemId = new Map<string, string>();
      for (const entry of storedChargeLineMappings) {
        if (entry?.chargeId && entry?.xeroLineItemId) {
          knownChargeToXeroLineItemId.set(entry.chargeId, entry.xeroLineItemId);
        }
      }

      const clientId =
        invoice.client_id ??
        exportLines.find((line) => line.client_id)?.client_id ??
        null;

      if (!clientId) {
        throw new AppError('XERO_CLIENT_MISSING', `Invoice ${invoiceId} is missing client mapping data`);
      }

      const clientRow = clientData.clients.get(clientId);
      if (!clientRow) {
        throw new AppError('XERO_CLIENT_NOT_FOUND', `Client ${clientId} missing for invoice ${invoiceId}`);
      }

      let clientMapping = clientData.mappings.get(clientId);
      if (!clientMapping) {
        const companyPayload = buildNormalizedCompanyPayload({
          companyId: clientId,
          name: clientRow.client_name ?? clientId,
          primaryEmail: clientRow.billing_email ?? null
        });

        const mappingResolution = await resolver.ensureCompanyMapping({
          tenantId,
          adapterType: this.type,
          companyId: clientId,
          payload: companyPayload,
          targetRealm
        });

        if (!mappingResolution) {
          throw new AppError('XERO_CLIENT_MAPPING_MISSING', `Unable to resolve Xero contact for client ${clientId}`);
        }

        clientMapping = mappingFromResolution(
          clientId,
          mappingResolution,
          this.type,
          targetRealm
        );
        clientData.mappings.set(clientId, clientMapping);
      }

      if (!clientMapping) {
        throw new AppError('XERO_CLIENT_MAPPING_MISSING', `No Xero contact mapping for client ${clientId}`);
      }

      const lineItems: XeroInvoiceLinePayload[] = [];
      const chargeIds: string[] = []; // Track charge IDs in same order as lineItems
      const chargeLineage: XeroDocumentPayload['chargeLineage'] = [];
      let invoiceTotal = 0;
      let detectedLineAmountType: LineAmountType | undefined;
      const isProviderInvoice = isTaxProviderInvoice(invoice);

      for (const line of exportLines) {
        if (!line.document_line_id) {
          throw new AppError('XERO_LINE_MISSING_CHARGE', `Export line ${line.line_id} missing invoice_charge_id`);
        }

        const charge = chargesById.get(line.document_line_id);
        if (!charge) {
          throw new AppError('XERO_CHARGE_NOT_FOUND', `Charge ${line.document_line_id} missing for invoice ${invoiceId}`);
        }
        const isServicelessDiscount = !charge.service_id && Boolean(charge.is_discount);
        if (!charge.service_id && !isServicelessDiscount) {
          throw new AppError('XERO_SERVICE_MISSING', `Charge ${charge.item_id} missing service_id for invoice ${invoiceId}`);
        }

        const serviceMapping = isServicelessDiscount
          ? await resolver.resolveDiscountMapping({
              tenantId: context.batch.tenant,
              adapterType: this.type,
              targetRealm: context.batch.target_realm
            })
          : await resolver.resolveServiceMapping({
              tenantId: context.batch.tenant,
              adapterType: this.type,
              serviceId: charge.service_id!,
              targetRealm: context.batch.target_realm
            });

        if (!serviceMapping) {
          throw isServicelessDiscount
            ? new AppError('XERO_DISCOUNT_MAPPING_MISSING', `No Xero mapping for discount lines on invoice ${invoiceId}`)
            : new AppError('XERO_SERVICE_MAPPING_MISSING', `No Xero mapping for service ${charge.service_id}`);
        }

        const serviceMetadata = serviceMapping.metadata ?? {};
        const lineResolution = (line.mapping_resolution ?? {}) as Record<string, any>;

        // Handle tax based on delegation mode
        const shouldExcludeTax = context.excludeTaxFromExport || context.taxDelegationMode === 'delegate';
        const xeroComputesTax = shouldExcludeTax;

        const explicitNonTaxable = charge.tax_treatment === 'non_taxable';
        const explicitTaxable = charge.tax_treatment === 'taxable';

        // A legacy line (no persisted intent) recorded as non-taxable keeps its
        // historical exemption on ordinary export, even when the client region
        // now maps to a tax type. It becomes taxable only through the explicit
        // per-invoice remediation action that persists tax_treatment='taxable'.
        const legacyExempt =
          !explicitTaxable && !explicitNonTaxable && !charge.is_discount && charge.is_taxable === false;

        // Resolve the tax region from the line. Only a delegated export falls
        // back to the client's configured region: a delegated line with no
        // internal rate still has a client region whose realm-scoped mapping
        // tells Xero which tax to apply. A non-delegated export resolves from
        // the line alone, exactly as before delegation existed.
        const chargeTaxRegion = xeroComputesTax
          ? (charge.tax_region ?? clientRow.region_code ?? null)
          : (charge.tax_region ?? null);

        const chargeHasTax = (coerceChargeCents(charge.tax_amount) ?? 0) !== 0;
        const lineNeedsProviderTaxMapping =
          chargeHasTax || (!charge.is_discount && !explicitNonTaxable && !legacyExempt);

        const taxMapping = isProviderInvoice && !xeroComputesTax
          ? (lineNeedsProviderTaxMapping ? await resolveProviderTaxMapping() : null)
          : chargeTaxRegion
            ? await resolver.resolveTaxCodeMapping({
                tenantId: context.batch.tenant,
                adapterType: this.type,
                taxRegionId: chargeTaxRegion,
                targetRealm: context.batch.target_realm
              })
            : null;

        let taxType: string | undefined = undefined;
        let taxComponents: XeroTaxComponentPayload[] | undefined = undefined;
        let taxAmountCents: number | null = null;

        // A line whose tax Xero already calculated (and Alga imported) is
        // re-exported with the tax type Xero last confirmed for it, which a Xero
        // user may have changed and the tax-only refresh imported. Re-resolving
        // the region mapping here would switch it back, so Xero would
        // recalculate a tax Alga does not hold while the mapping reads synced.
        const confirmedExternalTaxType = xeroComputesTax
          ? undefined
          : safeString(charge.external_tax_code);

        // Precedence: Xero-confirmed type (already-imported tax only) > explicit
        // line resolution > realm-scoped region mapping > service metadata. The
        // service setting is intentionally last so a region mapping wins for a
        // delegated line.
        taxType =
          confirmedExternalTaxType ??
          safeString(lineResolution.taxType) ??
          safeString(taxMapping?.external_entity_id) ??
          safeString(serviceMetadata.taxType);

        if (xeroComputesTax) {
          if (explicitNonTaxable || legacyExempt) {
            // Deliberate (or historical) exemption: never let Xero tax it.
            taxType = 'NONE';
          } else if (taxType && taxType !== 'NONE') {
            // A resolved external tax type lets Xero calculate the tax.
          } else if (charge.is_discount) {
            // Discount lines inherit the donor line's tax type below.
            taxType = undefined;
          } else {
            const lineLabel = charge.description?.trim() || charge.item_id;
            let serviceLabel: string | null = null;
            if (charge.service_id) {
              const serviceRow = await tenantDb(knex, tenantId).table('service_catalog')
                .where({ service_id: charge.service_id })
                .first('service_name');
              serviceLabel = (serviceRow?.service_name as string | undefined)?.trim() || null;
            }
            throw new AppError(
              'XERO_TAX_TYPE_UNRESOLVED',
              `Invoice ${invoice.invoice_number ?? invoiceId} line "${lineLabel}"` +
                (serviceLabel ? ` (service "${serviceLabel}")` : '') +
                ` cannot be taxed by Xero: no tax type is configured` +
                (chargeTaxRegion ? ` for tax region ${chargeTaxRegion}` : '') +
                `. Map the region to a Xero tax type, or mark the line explicitly non-taxable.`,
              {
                invoiceId,
                lineId: line.line_id,
                itemId: charge.item_id,
                serviceId: charge.service_id ?? null,
                taxRegion: chargeTaxRegion,
                taxTreatment: charge.tax_treatment ?? null
              }
            );
          }
          // Xero is the tax authority: send the TaxType and let it compute the
          // amount. Omitting Alga's tax amount prevents a zero/tax mismatch.
        } else {
          // Alga is the authority: include pre-calculated tax amounts and components.
          taxComponents = normalizeTaxComponents(
            lineResolution.taxComponents ??
              serviceMetadata.taxComponents ??
              (taxMapping?.metadata ? (taxMapping.metadata as Record<string, any>)?.components : null),
            invoice.currency_code ?? exportLines[0]?.currency_code ?? 'USD'
          );

          taxAmountCents = coerceChargeCents(charge.tax_amount);
        }

        const tracking = mergeTrackingOptions(
          normalizeTrackingOptions(lineResolution.tracking),
          normalizeTrackingOptions(serviceMetadata.tracking)
        );

        const lineAmountTypeHint = safeLineAmountType(
          lineResolution.lineAmountType ?? serviceMetadata.lineAmountType
        );
        if (lineAmountTypeHint && !detectedLineAmountType) {
          detectedLineAmountType = lineAmountTypeHint;
        }

        // Not line.notes: the export service writes delivery-failure text there
        // (e.g. XERO_NUMBER_CONFLICT), so a retried batch would send the error
        // message to Xero as the line description.
        const description =
          charge.description ??
          `Invoice ${invoice.invoice_number ?? invoice.invoice_id} line`;

        const unitAmountCents = coerceChargeCents(charge.unit_price);

        const netAmountCents = coerceChargeCents(charge.net_amount);
        if (netAmountCents === null) {
          throw new AppError(
            'XERO_CHARGE_MISSING_NET_AMOUNT',
            `Charge ${charge.item_id} on invoice ${invoiceId} is missing net_amount; run the backfill migration.`
          );
        }

        const lineQuantity = reconcileExportLineQuantity({
          quantity: charge.quantity,
          unitPriceCents: unitAmountCents,
          amountCents: netAmountCents,
          maxQuantityDecimals: XERO_MAX_QUANTITY_DECIMALS,
          authoritativeQuantity: charge.seat_quantity_authoritative,
          maxUnitPriceFractionDigits: XERO_MAX_UNIT_PRICE_DECIMALS - currencyFractionDigits(invoice.currency_code ?? exportLines[0]?.currency_code ?? 'USD'),
          lineAmountFractionDigits: 2 - currencyFractionDigits(invoice.currency_code ?? exportLines[0]?.currency_code ?? 'USD')
        });

        const servicePeriod = resolveXeroLineServicePeriod(line);

        const { targetKind, itemCode, accountCode } = resolveXeroServiceTarget(
          charge.service_id,
          serviceMapping,
          lineResolution
        );

        const payload: XeroInvoiceLinePayload = {
          lineId: line.line_id,
          externalLineItemId: knownChargeToXeroLineItemId.get(line.document_line_id) ?? null,
          amountCents: netAmountCents,
          description,
          quantity: lineQuantity.quantity,
          unitAmountCents: lineQuantity.unitPriceCents,
          itemCode,
          accountCode,
          taxType: taxType ?? undefined,
          taxAmountCents,
          taxComponents: taxComponents ?? null,
          tracking: tracking ?? null,
          servicePeriodStart: servicePeriod.servicePeriodStart,
          servicePeriodEnd: servicePeriod.servicePeriodEnd
        };

        // Export evidence: snapshot how this line's service mapping resolved
        // (kind, code, realm) onto the stored line so a failed batch can be
        // diagnosed later without reconstructing mutable mapping state. This
        // is evidence, not an input — transform re-resolves from the current
        // mapping on every run, so a retry after remediation picks up the fix
        // while the refreshed snapshot keeps recording what was actually used.
        await tenantDb(knex, tenantId).table('accounting_export_lines')
          .where({ line_id: line.line_id })
          .update({
            mapping_resolution: JSON.stringify({
              ...lineResolution,
              serviceTarget: {
                kind: targetKind,
                code: targetKind === 'account' ? accountCode : itemCode ?? null,
                realm: targetRealm,
                source: serviceMapping.source
              }
            }),
            updated_at: new Date().toISOString()
          });

        lineItems.push(payload);
        chargeIds.push(line.document_line_id);
        chargeLineage.push({
          parentChargeId: line.payload?.metadata?.allocation_parent_charge_id ?? line.document_line_id,
          allocationDetailId: line.payload?.metadata?.allocation_detail_id,
        });
        invoiceTotal += netAmountCents;
      }

      // A discount row stores no tax identity. Without a TaxType Xero applies
      // the discount account's default (usually none), so it would tax the
      // pre-discount amount whenever Xero computes tax (delegation). Give the
      // discount line the TaxType of the taxable charge it reduces; its own
      // explicit TaxAmount (0) still governs when Alga is the tax authority.
      const allChargeRows = [...chargesById.values()].filter((row: any) => row.invoice_id === invoiceId);
      const xeroComputesTax = context.excludeTaxFromExport || context.taxDelegationMode === 'delegate';
      lineItems.forEach((payload, index) => {
        // When Xero computes the tax, the discount line's own (mapping-level)
        // TaxType would exempt it, so the donor's type wins. When Alga sends
        // explicit TaxAmounts, only a missing type is filled.
        if (payload.taxType && !xeroComputesTax) return;
        const charge = chargesById.get(chargeIds[index]);
        if (!charge?.is_discount) return;
        const donorId = discountTaxDonorItemId(charge as any, allChargeRows as any);
        if (!donorId) return;
        const donorIndex = lineItems.findIndex(
          (_, j) => chargeLineage[j]?.parentChargeId === donorId || chargeIds[j] === donorId,
        );
        const donorTaxType = donorIndex >= 0 ? lineItems[donorIndex].taxType : undefined;
        if (donorTaxType) payload.taxType = donorTaxType;
      });

      if (lineItems.length === 0) {
        logger.warn('[XeroAdapter] skipping invoice with no exportable lines', {
          tenant: tenantId,
          invoiceId
        });
        continue;
      }

      const baseReference = invoice.invoice_number ?? invoiceId;
      const reference = buildXeroInvoiceReference(baseReference, invoice.po_number);

      const invoicePayload: XeroInvoicePayload = {
        invoiceId,
        externalInvoiceId: existingMapping?.externalInvoiceId ?? null,
        contactId: clientMapping.external_entity_id,
        currency: invoice.currency_code ?? exportLines[0]?.currency_code ?? null,
        // Pending invoices go to Xero without a number so Xero assigns its own;
        // Reference (below) still carries the provisional Alga number and is the
        // recovery key if the create response is lost.
        invoiceNumber: invoice.invoice_number_source === 'pending_external' ? null : invoice.invoice_number ?? null,
        reference,
        invoiceDate: formatDate(invoice.invoice_date),
        dueDate: formatDate(invoice.due_date),
        lineAmountType: detectedLineAmountType ?? defaultLineAmountType(lineItems),
        amountCents: invoiceTotal,
        lines: lineItems,
        metadata: {
          clientId,
          mappingSource: extractMappingSource(clientMapping.metadata),
          invoiceNumber: invoice.invoice_number ?? null
        }
      };

      const documentPayload: XeroDocumentPayload = {
        tenantId,
        connectionId: context.batch.target_realm ?? null,
        invoice: invoicePayload,
        chargeIds, // Alga charge IDs in same order as invoice.lines[]
        chargeLineage,
        numberSource: invoice.invoice_number_source === 'pending_external'
          ? 'pending_external'
          : invoice.invoice_number_source === 'external' ? 'external' : 'alga',
        ...(useAlgaNumberIfNotInXero ? { useAlgaNumberIfNotInXero } : {}),
        provisionalInvoiceNumber: invoice.invoice_number ?? null,
        invoiceUpdatedAt: invoice.updated_at ? new Date(invoice.updated_at).toISOString() : null,
        mapping: {
          clientId,
          source: extractMappingSource(clientMapping.metadata)
        }
      };

      documents.push({
        documentId: invoiceId,
        lineIds: [...new Set(exportLines.map((line) => line.line_id))],
        payload: documentPayload as unknown as Record<string, unknown>
      });
    }

    return {
      documents,
      metadata: {
        adapter: this.type,
        invoices: documents.length,
        lines: context.lines.length,
        taxDelegationMode: context.taxDelegationMode ?? 'none',
        taxExcluded: context.excludeTaxFromExport || context.taxDelegationMode === 'delegate'
      }
    };
  }

  async deliver(
    transformResult: AccountingExportTransformResult,
    context: AccountingExportAdapterContext
  ): Promise<AccountingExportDeliveryResult> {
    const tenantId = context.batch.tenant;
    if (!tenantId) {
      throw new AppError('XERO_TENANT_REQUIRED', 'Xero export requires batch tenant identifier');
    }
    const targetRealm = context.batch.target_realm;
    if (!targetRealm) {
      throw new AppError('XERO_REALM_REQUIRED', 'Xero export requires an immutable batch target realm');
    }

    const { knex } = await createTenantKnex();
    const client = await XeroClientService.create(tenantId, targetRealm);

    const documents = transformResult.documents;
    logger.info('[XeroAdapter] delivering invoices to Xero', {
      batchId: context.batch.batch_id,
      tenantId,
      invoiceCount: documents.length
    });

    // Serialize against invoice void on the shared invoice row lock
    // (invoiceExternalSyncLock.ts). Xero delivers the whole batch in one remote
    // call, so every invoice row is locked FOR UPDATE and confirmed not
    // cancelled BEFORE any remote mutation, and the mapping writes commit with
    // those locks held. A void that already committed cancels its invoice and
    // refuses this batch; a void that starts later queues on the same lock and
    // re-reads the mapping under its own lock once this batch commits.
    return withTransaction(knex, async (trx) => {
      const invoiceIds = Array.from(new Set(documents.map((document) => document.documentId))).sort();
      for (const invoiceId of invoiceIds) {
        await lockInvoiceForExternalSync(trx, tenantId, invoiceId);
      }

      const failedDocuments: AccountingExportDeliveryDocumentFailure[] = [];

      // Xero-numbered creates have no InvoiceNumber for Xero to match a retry on,
      // so look for an earlier attempt by Reference before creating anything.
      // Runs under the invoice locks, so two executions cannot both pass it.
      const skipped = await this.recoverPendingCreates(trx, tenantId, targetRealm, client, documents, failedDocuments);
      const postDocuments = documents.filter((document) => !skipped.has(document.documentId));
      const payloads: XeroInvoicePayload[] = postDocuments.map(
        (document) => (document.payload as unknown as XeroDocumentPayload).invoice
      );

      const idempotencyKey = this.buildIdempotencyKey(tenantId, targetRealm, postDocuments);
      const deliveryResults = payloads.length > 0
        ? await client.createInvoices(payloads, { idempotencyKey })
        : [];
      if (deliveryResults.length !== postDocuments.length) {
        throw new AppError('XERO_DELIVERY_MISMATCH', 'Xero returned unexpected number of invoices', {
          expected: postDocuments.length,
          actual: deliveryResults.length
        });
      }

      const invoiceMappingRepository = new KnexInvoiceMappingRepository(trx);

      const deliveredLines: { lineId: string; externalDocumentRef: string }[] = [];
      const settledAlgaNumbers: Array<{ invoiceId: string; previousNumber: string; invoiceNumber: string }> = [];

      for (let i = 0; i < postDocuments.length; i++) {
        const document = postDocuments[i];
        const result = deliveryResults[i];
        const payload = document.payload as unknown as XeroDocumentPayload;
        const externalRef = result.invoiceId ?? result.documentId;

        if (!externalRef) {
          throw new AppError('XERO_DELIVERY_NO_ID', 'Xero did not return an invoice identifier', {
            documentId: document.documentId
          });
        }

        // Build charge-to-Xero-line mapping from response
        // Xero may return line IDs in the raw response - extract if available
        const rawInvoice = result.raw as Record<string, any> | undefined;
        const xeroLines = rawInvoice?.LineItems ?? [];
        const chargeLineMappings: Array<{ chargeId: string; parentChargeId: string; allocationDetailId?: string; xeroLineItemId: string }> = [];

        for (let j = 0; j < payload.chargeIds.length && j < xeroLines.length; j++) {
          const xeroLineItemId = xeroLines[j]?.LineItemID;
          if (xeroLineItemId) {
            chargeLineMappings.push({
              chargeId: payload.chargeIds[j],
              parentChargeId: payload.chargeLineage[j]?.parentChargeId ?? payload.chargeIds[j],
              allocationDetailId: payload.chargeLineage[j]?.allocationDetailId,
              xeroLineItemId
            });
          }
        }

        const isPending = payload.numberSource === 'pending_external';
        const xeroNumber: string | null = result.invoiceNumber ?? rawInvoice?.InvoiceNumber ?? null;

        // Store invoice mapping with the authoritative delivery snapshot the
        // drift detector compares against, plus the charge line mappings used
        // for tax import. Older mappings that lack a snapshot are handled
        // explicitly by the drift detector (it adopts the first observed
        // document as the baseline instead of silently ignoring changes).
        const rawTotal = Number(rawInvoice?.Total);
        const exportedTotal = Number.isFinite(rawTotal)
          ? rawTotal
          : fromMinorUnits(payload.invoice.amountCents, 'en-US', payload.invoice.currency ?? 'USD');
        // Export baseline for later inbound classification. Net amounts, line
        // identities, account/item codes, contact and status let a later
        // tax-only Xero edit be told apart from a material change.
        const baselineCurrency = payload.invoice.currency ?? 'USD';
        const lineBaseline = payload.chargeIds.map((chargeId, index) => {
          const rawLine = xeroLines[index] ?? {};
          return {
            chargeId,
            lineItemId: rawLine.LineItemID != null ? String(rawLine.LineItemID) : null,
            netAmountCents: Number.isFinite(Number(rawLine.LineAmount))
              ? toMinorUnits(Number(rawLine.LineAmount), 'en-US', baselineCurrency)
              : null,
            taxAmountCents: Number.isFinite(Number(rawLine.TaxAmount))
              ? toMinorUnits(Number(rawLine.TaxAmount), 'en-US', baselineCurrency)
              : null,
            taxType: typeof rawLine.TaxType === 'string' ? rawLine.TaxType : null,
            accountCode: typeof rawLine.AccountCode === 'string' ? rawLine.AccountCode : null,
            itemCode: typeof rawLine.ItemCode === 'string' ? rawLine.ItemCode : null,
          };
        });

        const metadata: Record<string, unknown> = {
          last_exported_at: new Date().toISOString(),
          invoiceNumber: xeroNumber,
          // Plain Alga number; invoiceNumber/doc_number hold what Xero actually stores
          // (legacy exports keep their PO-suffixed number, auto-numbered ones keep AUTO-xxxx).
          // A pending invoice has no Xero-bound Alga number: until settled, Alga's
          // number is the provisional one it still carries.
          algaInvoiceNumber: isPending ? payload.provisionalInvoiceNumber ?? null : payload.invoice.invoiceNumber ?? null,
          doc_number: xeroNumber,
          sync_token: rawInvoice?.UpdatedDateUTC != null ? String(rawInvoice.UpdatedDateUTC) : null,
          exported_total: exportedTotal,
          exported_status: typeof rawInvoice?.Status === 'string' ? rawInvoice.Status : null,
          contact_id: payload.invoice.contactId ?? null,
          external_entity_type: 'Invoice',
          line_baseline: lineBaseline,
          chargeLineMappings // Store mapping for tax import
        };

        // The mapping is what stops a second Xero invoice being created, so it
        // is written first and survives whatever the settle step does next.
        await invoiceMappingRepository.upsertInvoiceMapping({
          tenantId,
          adapterType: this.type,
          invoiceId: document.documentId,
          externalInvoiceId: externalRef,
          targetRealm,
          metadata
        });

        if (isPending) {
          const outcome = await this.settleXeroAssignedNumber(trx, {
            tenantId,
            invoiceId: document.documentId,
            provisionalNumber: payload.provisionalInvoiceNumber ?? null,
            xeroNumber
          });

          if (outcome.status === 'not_returned') {
            failedDocuments.push({
              documentId: document.documentId,
              lineIds: document.lineIds,
              code: 'XERO_NUMBER_NOT_RETURNED',
              message:
                'Xero created the invoice but did not return an invoice number. The invoice stays waiting for its number; export it again to fetch the number from Xero.',
              metadata: { remoteDocumentCreated: true, externalInvoiceId: externalRef }
            });
            continue;
          }
          if (outcome.status === 'conflict') {
            failedDocuments.push({
              documentId: document.documentId,
              lineIds: document.lineIds,
              code: 'XERO_NUMBER_CONFLICT',
              message:
                `Xero numbered this invoice ${xeroNumber}, but Alga invoice ${outcome.otherInvoiceLabel} already uses ${xeroNumber}. ` +
                'Rename one of them, then retry the export.',
              metadata: { remoteDocumentCreated: true, externalInvoiceId: externalRef, xeroNumber }
            });
            continue;
          }

          if (outcome.status === 'settled') {
            // Step 5: audit trail. algaInvoiceNumber again means "the number Alga shows".
            await invoiceMappingRepository.upsertInvoiceMapping({
              tenantId,
              adapterType: this.type,
              invoiceId: document.documentId,
              externalInvoiceId: externalRef,
              targetRealm,
              metadata: {
                ...metadata,
                algaInvoiceNumber: xeroNumber,
                provisionalAlgaInvoiceNumber: outcome.previousNumber
              }
            });
            settledAlgaNumbers.push({
              invoiceId: document.documentId,
              previousNumber: outcome.previousNumber,
              invoiceNumber: xeroNumber as string
            });
          }
        }

        deliveredLines.push(
          ...document.lineIds.map((lineId) => ({
            lineId,
            externalDocumentRef: externalRef
          }))
        );
      }

      // Step 6: events, the deferred autopay and the held replenishment email run only once the transaction
      // that holds the new numbers has committed.
      for (const settled of settledAlgaNumbers) {
        registerAfterCommit(
          trx,
          async () => {
            await publishEvent({
              eventType: 'INVOICE_NUMBER_ASSIGNED',
              payload: {
                tenantId,
                occurredAt: new Date().toISOString(),
                invoiceId: settled.invoiceId,
                previousNumber: settled.previousNumber,
                invoiceNumber: settled.invoiceNumber,
                source: 'xero'
              }
            });
          },
          `INVOICE_NUMBER_ASSIGNED invoice=${settled.invoiceId}`
        );
        // Separate hook so a failed publish cannot skip autopay. Finalize skipped
        // autopay for this invoice (it would have quoted the provisional number);
        // start it now that the number is Xero's.
        registerAfterCommit(
          trx,
          async () => {
            await startInvoiceAutopay(knex, tenantId, settled.invoiceId);
          },
          `INVOICE_AUTOPAY_AFTER_XERO_NUMBER invoice=${settled.invoiceId}`
        );
        // Third independent hook, for the same reason: the held replenishment
        // email must not depend on the event publish. The claim inside is
        // idempotent (pending -> issued before enqueueing), so the
        // INVOICE_NUMBER_ASSIGNED subscriber and this hook cannot both send.
        registerAfterCommit(
          trx,
          async () => {
            await issueReplenishmentAwaitingInvoiceNumber(knex, tenantId, settled.invoiceId);
          },
          `REPLENISHMENT_EMAIL_AFTER_XERO_NUMBER invoice=${settled.invoiceId}`
        );
      }

      return {
        deliveredLines,
        failedDocuments: failedDocuments.length > 0 ? failedDocuments : undefined,
        metadata: {
          adapter: this.type,
          deliveredInvoices: documents.length - failedDocuments.length,
          ...(failedDocuments.length > 0 ? { failedInvoices: failedDocuments.length } : {})
        }
      };
    });
  }

  /**
   * Before creating a Xero-numbered invoice, look for one a previous attempt
   * already created (a lost response, or an Alga rollback after Xero committed).
   * The Reference starts with the provisional Alga number, unique per tenant; the
   * match is on that number alone (or the number then ` | PO ...`), never on the
   * whole current Reference, so a PO edited after the lost create still matches.
   *
   * One GET per batch that contains pending creates; none otherwise.
   * - exactly one live match with the same contact, not already mapped to another
   *   Alga invoice in this Xero organisation: adopt it (the create becomes an
   *   update by InvoiceID, carrying the existing line ids);
   * - none: create as normal. A draft flagged `useAlgaNumberIfNotInXero` first
   *   goes back to `alga` numbering, so the create carries the Alga number;
   * - several, one under another contact, or one already mapped to a different
   *   Alga invoice: fail that document and never create or update anything.
   *   Returns the ids of documents that must not be posted.
   *
   * Xero docs relied on:
   * - `where` filters on Reference with `==` and `StartsWith()`, combined with
   *   AND/OR: https://developer.xero.com/documentation/best-practices/api-call-efficiencies/filtering
   *   (the Invoices page lists only equality as an optimised filter for Reference:
   *   https://developer.xero.com/documentation/api/accounting/invoices);
   * - an ACCREC invoice created without InvoiceNumber is numbered by Xero from the
   *   organisation's settings (same Invoices page). The docs do not say whether a
   *   DRAFT is numbered at create, so draft-time numbering is not assumed;
   * - the Idempotency-Key header (max 128 chars, POST/PUT/PATCH) replays the first
   *   response for a repeated key:
   *   https://developer.xero.com/documentation/guides/idempotent-requests/idempotency/
   *   It is only an optimisation here; the Reference lookup covers every retry.
   */
  private async recoverPendingCreates(
    trx: Knex.Transaction,
    tenantId: string,
    targetRealm: string,
    client: XeroClientService,
    documents: AccountingExportDocument[],
    failedDocuments: AccountingExportDeliveryDocumentFailure[]
  ): Promise<Set<string>> {
    const skipped = new Set<string>();
    const pendingCreates = documents.filter((document) => {
      const payload = document.payload as unknown as XeroDocumentPayload;
      return payload.numberSource === 'pending_external' && !payload.invoice.externalInvoiceId;
    });
    if (pendingCreates.length === 0) {
      return skipped;
    }

    const provisionalNumberOf = (payload: XeroDocumentPayload): string =>
      buildXeroInvoiceReference(payload.provisionalInvoiceNumber ?? payload.invoice.invoiceId);
    const provisionalNumbers = pendingCreates.map((document) =>
      provisionalNumberOf(document.payload as unknown as XeroDocumentPayload)
    );

    const startedAt = Date.now();
    const found = await client.findInvoicesByProvisionalNumber(provisionalNumbers);
    logger.info('[XeroAdapter] Xero reference lookup for pending-number creates', {
      provisionalNumbers: provisionalNumbers.length,
      matches: found.length,
      durationMs: Date.now() - startedAt
    });

    for (const document of pendingCreates) {
      const payload = document.payload as unknown as XeroDocumentPayload;
      const matches = found.filter(
        (candidate) =>
          referenceCarriesNumber(candidate.reference, provisionalNumberOf(payload)) &&
          !['DELETED', 'VOIDED'].includes(String(candidate.status ?? '').toUpperCase())
      );

      if (matches.length === 0) {
        if (payload.useAlgaNumberIfNotInXero && !(await this.returnDraftToAlgaNumber(trx, tenantId, payload))) {
          skipped.add(document.documentId);
          failedDocuments.push({
            documentId: document.documentId,
            lineIds: document.lineIds,
            code: 'XERO_INVOICE_ALREADY_NUMBERED',
            message:
              'Another export gave this invoice its Xero number while this one was running. ' +
              'Nothing was sent to Xero. Check the invoice in Xero, then export it again.',
            metadata: { remoteDocumentCreated: true }
          });
        }
        continue;
      }

      const matchContact = (matches[0].raw as Record<string, any> | undefined)?.Contact?.ContactID;
      if (matches.length === 1 && matchContact === payload.invoice.contactId) {
        // The invoice is Xero-side state that may already belong to another Alga
        // invoice in this organisation (e.g. a restored copy reusing a provisional
        // number). Adopting it would overwrite that invoice's Xero document.
        const owner = await this.findOtherInvoiceMappedTo(
          trx, tenantId, targetRealm, matches[0].invoiceId, payload.invoice.invoiceId
        );
        if (owner) {
          skipped.add(document.documentId);
          failedDocuments.push({
            documentId: document.documentId,
            lineIds: document.lineIds,
            code: 'XERO_INVOICE_MAPPED_ELSEWHERE',
            message:
              `Xero invoice ${matches[0].invoiceNumber ?? matches[0].invoiceId} matches this invoice's reference, ` +
              'but it is already linked to a different Alga invoice in this Xero organisation. ' +
              'Nothing was sent to Xero and nothing was changed in Alga. Resolve the link, then retry the export.',
            // The Xero invoice exists, so the batch needs a person, not a blind retry.
            metadata: { remoteDocumentCreated: true, externalInvoiceId: matches[0].invoiceId, linkedInvoiceId: owner }
          });
          continue;
        }
        this.adoptExistingXeroInvoice(payload, matches[0]);
        continue;
      }

      skipped.add(document.documentId);
      failedDocuments.push({
        documentId: document.documentId,
        lineIds: document.lineIds,
        code: 'XERO_DUPLICATE_REFERENCE',
        message:
          matches.length > 1
            ? `Xero already has ${matches.length} invoices with the reference "${payload.invoice.reference}" (${matches
                .map((match) => match.invoiceNumber ?? match.invoiceId)
                .join(', ')}). Nothing was created. Remove the duplicates in Xero, then retry the export.`
            : `Xero already has an invoice with the reference "${payload.invoice.reference}" under a different contact (${
                matches[0].invoiceNumber ?? matches[0].invoiceId
              }). Nothing was created. Resolve it in Xero, then retry the export.`,
        metadata: { xeroInvoiceIds: matches.map((match) => match.invoiceId) }
      });
    }

    return skipped;
  }

  /**
   * Xero has no live invoice for this flagged draft, so number it in Alga after
   * all. Written on the delivery transaction: if the create's reply is lost, the
   * rollback leaves the draft pending and the retry looks it up again.
   *
   * Returns false when the invoice has since taken Xero's number. The payload
   * carries no InvoiceID for it, so posting it could create a second invoice.
   */
  private async returnDraftToAlgaNumber(
    trx: Knex.Transaction,
    tenantId: string,
    payload: XeroDocumentPayload
  ): Promise<boolean> {
    const invoiceId = payload.invoice.invoiceId;
    const updated = await tenantDb(trx, tenantId).table('invoices')
      .where({ invoice_id: invoiceId, invoice_number_source: 'pending_external' })
      .whereNull('finalized_at')
      .update({ invoice_number_source: 'alga', updated_at: trx.fn.now() });

    if (!updated) {
      const current = await tenantDb(trx, tenantId).table<DbInvoice>('invoices')
        .where({ invoice_id: invoiceId })
        .select('invoice_number_source')
        .first();
      if (current?.invoice_number_source === 'external') {
        return false;
      }
      // Finalized while still pending: Xero numbers it, as the payload says.
      if (current?.invoice_number_source === 'pending_external') {
        return true;
      }
    }

    payload.numberSource = 'alga';
    payload.invoice.invoiceNumber = payload.provisionalInvoiceNumber ?? null;
    return true;
  }

  /** The other Alga invoice (if any) whose live mapping already points at this Xero InvoiceID in this organisation. */
  private async findOtherInvoiceMappedTo(
    trx: Knex.Transaction,
    tenantId: string,
    targetRealm: string,
    xeroInvoiceId: string,
    algaInvoiceId: string
  ): Promise<string | null> {
    const aliases = await resolveXeroRealmAliases(tenantId, targetRealm);
    const realms = aliases.length > 0 ? aliases : [targetRealm];
    const row = await tenantDb(trx, tenantId).table<MappingRowRaw>('tenant_external_entity_mappings')
      .select('alga_entity_id')
      .where('integration_type', this.type)
      .where('alga_entity_type', 'invoice')
      .where('external_entity_id', xeroInvoiceId)
      .whereIn('external_realm_id', realms)
      .whereNot('alga_entity_id', algaInvoiceId)
      .whereNull('deleted_at')
      .first();
    return row ? String(row.alga_entity_id) : null;
  }

  private adoptExistingXeroInvoice(payload: XeroDocumentPayload, existing: XeroInvoiceDetails): void {
    payload.invoice.externalInvoiceId = existing.invoiceId;
    // Thread the existing line ids (positionally, as the delivery mapping does) so
    // the update replaces lines instead of appending duplicates.
    if (existing.lineItems.length === payload.invoice.lines.length) {
      payload.invoice.lines.forEach((line, index) => {
        if (!line.externalLineItemId && existing.lineItems[index]?.lineItemId) {
          line.externalLineItemId = existing.lineItems[index].lineItemId;
        }
      });
    }
    logger.info('[XeroAdapter] adopted existing Xero invoice for pending-number create', {
      invoiceId: payload.invoice.invoiceId,
      externalInvoiceId: existing.invoiceId
    });
  }

  /**
   * Optional Idempotency-Key for the create POST. Derived from the tenant, the
   * organisation, the pending creates and their updated_at (so the key changes
   * when an invoice is edited between attempts) plus a digest of the exact
   * payloads (so one key never meets two different bodies). Correctness does not
   * depend on it: the Reference lookup covers every retry.
   */
  private buildIdempotencyKey(
    tenantId: string,
    targetRealm: string,
    documents: AccountingExportDocument[]
  ): string | undefined {
    const pending = documents
      .map((document) => ({ document, payload: document.payload as unknown as XeroDocumentPayload }))
      .filter(({ payload }) => payload.numberSource === 'pending_external' && !payload.invoice.externalInvoiceId);
    if (pending.length === 0) {
      return undefined;
    }
    const identity = pending
      .map(({ document, payload }) => `${document.documentId}@${payload.invoiceUpdatedAt ?? ''}`)
      .sort()
      .join(',');
    const bodies = createHash('sha256')
      .update(JSON.stringify(documents.map((document) => (document.payload as unknown as XeroDocumentPayload).invoice)))
      .digest('hex');
    // 64 hex chars: inside Xero's 128-character key limit.
    return createHash('sha256').update(`${tenantId}|${targetRealm}|${identity}|${bodies}`).digest('hex');
  }

  /**
   * The settle step for a `pending_external` invoice, run on every delivery
   * (create or update) so retries converge. Inside a savepoint, writes Xero's
   * number onto the invoice and renames the unissued working PDF. A unique
   * violation rolls back only the savepoint: the mapping written before it, and
   * the rest of the batch, survive.
   */
  private async settleXeroAssignedNumber(
    trx: Knex.Transaction,
    params: { tenantId: string; invoiceId: string; provisionalNumber: string | null; xeroNumber: string | null }
  ): Promise<
    | { status: 'settled'; previousNumber: string }
    | { status: 'already_settled' }
    | { status: 'not_returned' }
    | { status: 'conflict'; otherInvoiceLabel: string }
  > {
    const { tenantId, invoiceId, xeroNumber } = params;
    if (!xeroNumber || !xeroNumber.trim()) {
      return { status: 'not_returned' };
    }

    try {
      return await trx.transaction(async (savepoint) => {
        const current = await tenantDb(savepoint, tenantId).table<DbInvoice>('invoices')
          .where({ invoice_id: invoiceId })
          .select('invoice_number', 'invoice_number_source')
          .first();
        const previousNumber = current?.invoice_number ?? params.provisionalNumber ?? '';

        const updated = await tenantDb(savepoint, tenantId).table('invoices')
          .where({ invoice_id: invoiceId, invoice_number_source: 'pending_external' })
          .update({
            invoice_number: xeroNumber,
            invoice_number_source: 'external',
            updated_at: savepoint.fn.now()
          });
        if (!updated) {
          // Settled by an earlier delivery (or no longer pending): nothing to do.
          return { status: 'already_settled' as const };
        }

        await this.renameWorkingInvoicePdf(savepoint, tenantId, invoiceId, previousNumber, xeroNumber);
        return { status: 'settled' as const, previousNumber };
      });
    } catch (error: any) {
      if (error?.code === '23505') {
        const other = await tenantDb(trx, tenantId).table<DbInvoice & { client_name?: string | null }>('invoices')
          .where({ invoice_number: xeroNumber })
          .whereNot({ invoice_id: invoiceId })
          .select('invoice_id', 'client_id')
          .first();
        const client = other?.client_id
          ? await tenantDb(trx, tenantId).table<{ client_id: string; client_name?: string | null }>('clients')
              .where({ client_id: other.client_id })
              .select('client_name')
              .first()
          : null;
        logger.warn('[XeroAdapter] Xero-assigned invoice number collides with an Alga invoice', {
          tenantId,
          invoiceId,
          xeroNumber
        });
        return {
          status: 'conflict',
          otherInvoiceLabel: client?.client_name ? `${xeroNumber} (${client.client_name})` : String(xeroNumber)
        };
      }
      throw error;
    }
  }

  /**
   * Rename the unissued working PDF (Invoice_<provisional>.pdf ->
   * Invoice_<xeroNumber>.pdf), found like pdfGenerationService.findStoredPdf with
   * clientVisible=false. Without it the next render would file a second document
   * under the new name. No issued copy can exist: client issuance is blocked
   * while the number is pending.
   */
  private async renameWorkingInvoicePdf(
    savepoint: Knex.Transaction,
    tenantId: string,
    invoiceId: string,
    previousNumber: string,
    newNumber: string
  ): Promise<void> {
    if (!previousNumber || previousNumber === newNumber) {
      return;
    }
    const db = tenantDb(savepoint, tenantId);
    const query = db.table('document_associations as da')
      .where({ 'da.entity_id': invoiceId, 'da.entity_type': 'invoice' })
      .andWhere('d.document_name', `Invoice_${previousNumber}.pdf`)
      .andWhere('d.is_client_visible', false)
      .select('d.document_id');
    db.tenantJoin(query, 'documents as d', 'da.document_id', 'd.document_id');
    const documentIds = (await query).map((row: { document_id: string }) => row.document_id);
    if (documentIds.length === 0) {
      return;
    }
    await db.table('documents')
      .whereIn('document_id', documentIds)
      .update({ document_name: `Invoice_${newNumber}.pdf`, updated_at: savepoint.fn.now() });
  }

  /**
   * For a not-yet-finalized invoice with delegated tax that is not yet mapped
   * to Xero: ask finalize's resolver what the number source will be and, when it
   * is `pending_external`, record it on the draft so this export (and finalize
   * afterwards, which keeps a resolved source) agree. A finalized invoice
   * already has its source from finalize.
   *
   * A stored `pending_external` mark that now resolves to `alga` is not written
   * here: a missing mapping does not prove Xero never received the invoice (the
   * create's reply may have been lost). It is flagged for `deliver` to decide
   * after the Reference lookup.
   */
  private async resolveDraftNumberSource(
    knex: Knex,
    tenantId: string,
    invoice: DbInvoice
  ): Promise<{ invoice: DbInvoice; useAlgaNumberIfNotInXero: boolean }> {
    const unchanged = { invoice, useAlgaNumberIfNotInXero: false };
    const source = invoice.invoice_number_source ?? 'alga';
    if (invoice.finalized_at || invoice.tax_source !== 'pending_external' || source === 'external') {
      return unchanged;
    }
    const resolved = await resolveInitialInvoiceNumberSource(
      knex,
      tenantId,
      invoice,
      classifyInvoiceCreditHandling({ ...invoice, total_amount: Number(invoice.total_amount ?? 0) })
    );
    if (resolved === source || (resolved === 'external')) {
      return unchanged;
    }
    if (source === 'pending_external') {
      return { invoice, useAlgaNumberIfNotInXero: true };
    }
    const updated = await tenantDb(knex, tenantId).table('invoices')
      .where({ invoice_id: invoice.invoice_id, invoice_number_source: source })
      .whereNull('finalized_at')
      .update({ invoice_number_source: resolved, updated_at: knex.fn.now() });
    return updated ? { ...unchanged, invoice: { ...invoice, invoice_number_source: resolved } } : unchanged;
  }

  private async loadInvoices(
    knex: Knex,
    tenantId: string,
    context: AccountingExportAdapterContext
  ): Promise<Map<string, DbInvoice>> {
    const invoiceIds = Array.from(new Set(context.lines.map((line) => line.document_id)));
    if (invoiceIds.length === 0) {
      return new Map();
    }

    const rows = await tenantDb(knex, tenantId).table<DbInvoice>('invoices')
      .select(
        'invoice_id',
        'invoice_number',
        'po_number',
        'invoice_date',
        'due_date',
        'client_id',
        'currency_code',
        'invoice_number_source',
        'finalized_at',
        'tax_source',
        'tax_provider',
        'invoice_type',
        'is_prepayment',
        'total_amount',
        'updated_at'
      )
      .whereIn('invoice_id', invoiceIds);

    return new Map(rows.map((row) => [row.invoice_id, row]));
  }

  private async loadCharges(
    knex: Knex,
    tenantId: string,
    context: AccountingExportAdapterContext
  ): Promise<Map<string, DbCharge>> {
    const chargeIds = context.lines
      .map((line) => line.document_line_id)
      .filter((id): id is string => Boolean(id));

    if (chargeIds.length === 0) {
      return new Map();
    }

    const rows = await tenantDb(knex, tenantId).table<DbCharge>('invoice_charges')
      .select(
        'item_id',
        'invoice_id',
        'service_id',
        'is_manual',
        'description',
        'quantity',
        'unit_price',
        'total_price',
        'net_amount',
        'tax_amount',
        'tax_region',
        'is_discount',
        'is_taxable',
        'tax_treatment',
        'external_tax_code',
        'adjustment_source_kind',
        'applies_to_item_id',
        'applies_to_service_id',
        'manual_line_metadata'
      )
      .whereIn('item_id', chargeIds);

    return new Map(rows.map((row) => [row.item_id, row]));
  }

  private async loadClients(
    knex: Knex,
    tenantId: string,
    context: AccountingExportAdapterContext,
    invoices: Map<string, DbInvoice>
  ): Promise<{ clients: Map<string, DbClient>; mappings: Map<string, MappingRow> }> {
    const clientIds = new Set<string>();

    for (const invoice of invoices.values()) {
      if (invoice.client_id) {
        clientIds.add(invoice.client_id);
      }
    }

    for (const line of context.lines) {
      if (line.client_id) {
        clientIds.add(line.client_id);
      }
    }

    if (clientIds.size === 0) {
      return { clients: new Map(), mappings: new Map() };
    }

    const clients = await tenantDb(knex, tenantId).table<DbClient>('clients')
      .select('client_id', 'client_name', 'billing_email', 'region_code')
      .whereIn('client_id', Array.from(clientIds));

    // The contact's email is the address the client's invoices are emailed to
    // (billing contact, billing email, billing/default location), not the raw column.
    for (const client of clients) {
      client.billing_email = await resolveClientExportEmail(knex, tenantId, client.client_id);
    }
    const clientMap = new Map(clients.map((client) => [client.client_id, client]));

    const targetRealm = context.batch.target_realm;
    // A Xero target realm is the connection id. Accept the organisation id it
    // uniquely owns as a historical alias so a contact mapping created before
    // the connection-id/organisation-id identity was unified still resolves —
    // never a different organisation or tenant (resolveXeroRealmAliases fails
    // closed on ambiguous or foreign ownership). This mirrors the resolver's
    // catalog lookup so export reuses the mapped Xero contact instead of
    // creating a duplicate. It stays realm-scoped: a legacy realm-less row is
    // still excluded when the batch targets a realm.
    const acceptedRealms = targetRealm
      ? await (async () => {
          const aliases = await resolveXeroRealmAliases(tenantId, targetRealm);
          return aliases.length > 0 ? aliases : [targetRealm];
        })()
      : [];

    const mappingRows = await tenantDb(knex, tenantId).table<MappingRowRaw>('tenant_external_entity_mappings')
      .select('*')
      .where('integration_type', this.type)
      .whereIn('alga_entity_type', ['client'])
      .whereIn('alga_entity_id', Array.from(clientIds))
      .whereNull('deleted_at')
      .modify((qb) => {
        if (targetRealm) {
          qb.whereIn('external_realm_id', acceptedRealms);
          // Prefer the exact connection id over the historical organisation
          // alias so a canonical mapping always wins when both exist.
          qb.orderByRaw('CASE WHEN external_realm_id = ? THEN 0 ELSE 1 END', [targetRealm]);
        } else {
          qb.andWhere((builder) => builder.whereNull('external_realm_id'));
        }
      });

    const mappingMap = new Map<string, MappingRow>();
    mappingRows.forEach((row: MappingRowRaw) => {
      const normalized = normalizeMapping(row);
      // First row per client wins: rows are ordered connection-id-first, so the
      // canonical mapping is never overwritten by a historical alias row.
      if (!mappingMap.has(normalized.alga_entity_id)) {
        mappingMap.set(normalized.alga_entity_id, normalized);
      }
    });

    return { clients: clientMap, mappings: mappingMap };
  }

  /**
   * Fetch invoice data including tax amounts from Xero.
   * Used to import externally calculated tax back into AlgaPSA.
   * Xero provides detailed tax component breakdown per line.
   */
  async fetchExternalInvoice(
    externalInvoiceRef: string,
    targetRealm?: string
  ): Promise<ExternalInvoiceFetchResult> {
    try {
      const { knex, tenant } = await createTenantKnex();
      if (!tenant) {
        throw new AppError('XERO_TENANT_REQUIRED', 'Unable to determine tenant from context');
      }
      const tenantId = tenant;

      if (!targetRealm) {
        return {
          success: false,
          error: 'Xero adapter requires targetRealm to fetch invoices'
        };
      }

      const client = await XeroClientService.create(tenantId, targetRealm);
      const xeroInvoice = await client.getInvoice(externalInvoiceRef);

      if (!xeroInvoice) {
        return {
          success: false,
          error: `Invoice ${externalInvoiceRef} not found in Xero`
        };
      }

      // Look up charge-to-line mapping from invoice metadata
      // This was stored during export to enable robust matching
      const mappingRow = await tenantDb(knex, tenantId).table<MappingRowRaw>('tenant_external_entity_mappings')
        .where({
          integration_type: this.type,
          alga_entity_type: 'invoice',
          external_entity_id: externalInvoiceRef,
          external_realm_id: targetRealm
        })
        .first();

      const chargeLineMappings: Array<{ chargeId: string; parentChargeId?: string; allocationDetailId?: string; xeroLineItemId: string }> =
        (mappingRow?.metadata as any)?.chargeLineMappings ?? [];

      // Keep provider split identity and original invoice parent identity together.
      const xeroLineToCharge = new Map<string, { chargeId: string; parentChargeId?: string; allocationDetailId?: string }>();
      for (const mapping of chargeLineMappings) {
        xeroLineToCharge.set(mapping.xeroLineItemId, mapping);
      }

      // Map Xero line items to external invoice charges with full tax component details
      const charges: ExternalInvoiceChargeTax[] = xeroInvoice.lineItems.map((line, index) => {
        // Calculate effective tax rate from the line if available
        // (percentage — dimensionless ratio × 100, not a minor-unit conversion)
        const effectiveRate = line.lineAmount > 0
          ? (line.taxAmount / line.lineAmount) * 100
          : undefined;

        // Map Xero tax components to our format
        const taxComponents = line.taxComponents?.map(component => ({
          name: component.name,
          rate: component.rate,
          amount: component.amount
        }));

        // Use stored charge ID if available, otherwise fall back to Xero lineItemId or positional index
        const xeroLineItemId = line.lineItemId;
        const chargeMapping = xeroLineItemId ? xeroLineToCharge.get(xeroLineItemId) : undefined;
        const lineId = chargeMapping?.chargeId ?? xeroLineItemId ?? `line-${index}`;

        return {
          lineId,
          parentChargeId: chargeMapping?.parentChargeId,
          allocationDetailId: chargeMapping?.allocationDetailId,
          externalLineId: xeroLineItemId,
          taxAmount: line.taxAmount,
          taxCode: line.taxType,
          taxRate: effectiveRate,
          taxComponents
        };
      });

      const externalInvoice: ExternalInvoiceData = {
        externalInvoiceId: xeroInvoice.invoiceId,
        externalInvoiceRef: xeroInvoice.invoiceNumber ?? xeroInvoice.reference,
        status: xeroInvoice.status ?? 'synced',
        totalTax: xeroInvoice.totalTax,
        totalAmount: xeroInvoice.total,
        currency: xeroInvoice.currencyCode,
        charges,
        metadata: {
          lineAmountTypes: xeroInvoice.lineAmountTypes,
          subTotal: xeroInvoice.subTotal,
          reference: xeroInvoice.reference
        }
      };

      logger.info('[XeroAdapter] successfully fetched invoice with tax details', {
        invoiceId: externalInvoiceRef,
        totalTax: xeroInvoice.totalTax,
        lineCount: charges.length,
        hasComponentBreakdown: charges.some(c => c.taxComponents && c.taxComponents.length > 0)
      });

      return {
        success: true,
        invoice: externalInvoice
      };
    } catch (error: any) {
      logger.error('[XeroAdapter] failed to fetch external invoice', {
        externalInvoiceRef,
        targetRealm,
        error: error.message
      });
      return {
        success: false,
        error: error.message ?? 'Failed to fetch invoice from Xero'
      };
    }
  }

  /**
   * Called after export when tax delegation is enabled.
   * Records pending tax imports for invoices exported without tax.
   */
  async onTaxDelegationExport(
    deliveryResult: AccountingExportDeliveryResult,
    context: AccountingExportAdapterContext
  ): Promise<PendingTaxImportRecord[]> {
    // Only create pending records if tax delegation is active
    if (context.taxDelegationMode !== 'delegate') {
      return [];
    }

    const pendingRecords: PendingTaxImportRecord[] = [];
    const now = new Date().toISOString();

    // Group by document to get unique invoice refs
    const invoiceRefs = new Map<string, string>();
    for (const line of deliveryResult.deliveredLines) {
      if (line.externalDocumentRef) {
        const invoiceId = this.extractInvoiceIdFromLine(context, line.lineId);
        if (invoiceId && !invoiceRefs.has(invoiceId)) {
          invoiceRefs.set(invoiceId, line.externalDocumentRef);
        }
      }
    }

    for (const [invoiceId, externalRef] of invoiceRefs.entries()) {
      pendingRecords.push({
        invoiceId,
        externalInvoiceRef: externalRef,
        adapterType: this.type,
        targetRealm: context.batch.target_realm ?? undefined,
        exportedAt: now
      });
    }

    logger.info('[XeroAdapter] created pending tax import records', {
      count: pendingRecords.length,
      batchId: context.batch.batch_id
    });

    return pendingRecords;
  }

  /**
   * Helper to get tenant ID from knex context
   */
  private async getTenantFromContext(knex: Knex): Promise<string> {
    const result = await knex.raw('SELECT current_setting(\'app.current_tenant\', true) as tenant');
    const tenant = result.rows?.[0]?.tenant;
    if (!tenant) {
      throw new AppError('XERO_TENANT_REQUIRED', 'Unable to determine tenant from context');
    }
    return tenant;
  }

  /**
   * Helper to extract invoice ID from a delivery line
   */
  private extractInvoiceIdFromLine(
    context: AccountingExportAdapterContext,
    lineId: string
  ): string | undefined {
    const line = context.lines.find(l => l.line_id === lineId);
    return line?.document_id;
  }
}

function xeroSyncToken(record: Record<string, any> | undefined): string | undefined {
  return record?.UpdatedDateUTC != null ? String(record.UpdatedDateUTC) : undefined;
}

/**
 * Normalize the date shapes Xero returns. Wrapped dates
 * (`/Date(1700000000000+0000)/`) are common in older responses; a naive
 * `new Date(value)` yields Invalid Date and downstream writes would silently
 * fall back to "now".
 */
function xeroDateToIso(value: unknown): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (typeof value === 'string') {
    const match = /^\/Date\((-?\d+)([+-]\d{4})?\)\/$/.exec(value.trim());
    if (match) {
      const ms = Number(match[1]);
      return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
    }
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
  }
  return null;
}

function adjustmentReferenceOf(record: Record<string, any>): { adjustmentReference?: string } {
  const adjustmentReference = parseXeroAdjustmentReference(record?.Reference);
  return adjustmentReference ? { adjustmentReference } : {};
}

function xeroStatusIsDeleted(status: unknown): boolean {
  return (
    typeof status === 'string' &&
    (status.toUpperCase() === 'DELETED' || status.toUpperCase() === 'VOIDED')
  );
}

function normalizeXeroInvoice(record: Record<string, any>): AccountingExternalChange | null {
  const externalId = record?.InvoiceID != null ? String(record.InvoiceID) : null;
  if (!externalId) {
    return null;
  }
  const status = record?.Status;
  const total = Number(record?.Total);
  const normalized: NormalizedExternalDocumentPayload = {
    totalAmount: Number.isFinite(total) ? total : null,
    docNumber: record?.InvoiceNumber != null ? String(record.InvoiceNumber) : null,
    isVoided: xeroStatusIsDeleted(status),
    providerMetadata: {
      xero_status: status ?? null,
      xero_type: record?.Type ?? null,
      xero_reference: record?.Reference ?? null
    }
  };
  return {
    entityType: 'Invoice',
    externalId,
    syncToken: xeroSyncToken(record),
    deleted: typeof status === 'string' && status.toUpperCase() === 'DELETED',
    updatedAt: xeroDateToIso(record?.UpdatedDateUTC) ?? undefined,
    payload: record,
    normalized
  };
}

function normalizeXeroCreditNote(record: Record<string, any>): AccountingExternalChange | null {
  const externalId = record?.CreditNoteID != null ? String(record.CreditNoteID) : null;
  if (!externalId) {
    return null;
  }
  const status = record?.Status;
  const total = Number(record?.Total);
  const normalized: NormalizedExternalDocumentPayload = {
    totalAmount: Number.isFinite(total) ? total : null,
    docNumber: record?.CreditNoteNumber != null ? String(record.CreditNoteNumber) : null,
    isVoided: xeroStatusIsDeleted(status),
    providerMetadata: { xero_status: status ?? null, xero_type: record?.Type ?? null }
  };
  return {
    entityType: 'CreditMemo',
    externalId,
    ...adjustmentReferenceOf(record),
    syncToken: xeroSyncToken(record),
    deleted: typeof status === 'string' && status.toUpperCase() === 'DELETED',
    updatedAt: xeroDateToIso(record?.UpdatedDateUTC) ?? undefined,
    payload: record,
    normalized
  };
}

function normalizeXeroPayment(record: Record<string, any>): AccountingExternalChange | null {
  const externalId = record?.PaymentID != null ? String(record.PaymentID) : null;
  if (!externalId) {
    return null;
  }
  // Xero puts a payment's currency on the invoice it was made against.
  const currencyCode = record?.CurrencyCode ?? record?.Invoice?.CurrencyCode;
  const currency = typeof currencyCode === 'string' ? currencyCode : undefined;
  const amountCents = toMinorUnits(Number(record?.Amount), 'en-US', currency ?? 'USD');
  const allocations: NormalizedExternalPaymentPayload['allocations'] = [];
  const invoiceId = record?.Invoice?.InvoiceID;
  const externalInvoiceNumber =
    typeof record?.Invoice?.InvoiceNumber === 'string' && record.Invoice.InvoiceNumber.trim().length > 0
      ? record.Invoice.InvoiceNumber.trim()
      : null;
  if (invoiceId && Number.isFinite(amountCents) && amountCents > 0) {
    allocations.push({
      externalInvoiceId: String(invoiceId),
      ...(externalInvoiceNumber ? { externalInvoiceNumber } : {}),
      amountCents
    });
  }
  const isCreditApplication = Boolean(record?.CreditNote?.CreditNoteID);
  const reference =
    typeof record?.Reference === 'string' && record.Reference.trim().length > 0
      ? record.Reference.trim()
      : externalId;
  const contact = record?.Invoice?.Contact ?? record?.Contact;
  const customerExternalId =
    contact?.ContactID !== undefined && contact?.ContactID !== null ? String(contact.ContactID) : null;
  const customerName =
    typeof contact?.Name === 'string' && contact.Name.trim().length > 0 ? contact.Name.trim() : null;

  const normalized: NormalizedExternalPaymentPayload = {
    reference,
    currency,
    txnDate: xeroDateToIso(record?.Date) ?? undefined,
    customerExternalId,
    customerName,
    totalCents: Number.isFinite(amountCents) ? amountCents : undefined,
    allocations,
    isCreditApplication,
    providerMetadata: {
      xero_status: record?.Status ?? null,
      xero_payment_type: isCreditApplication ? 'credit_application' : 'payment'
    }
  };

  return {
    entityType: 'Payment',
    externalId,
    ...adjustmentReferenceOf(record),
    syncToken: xeroSyncToken(record),
    deleted: typeof record?.Status === 'string' && record.Status.toUpperCase() === 'DELETED',
    updatedAt: xeroDateToIso(record?.UpdatedDateUTC) ?? undefined,
    payload: record,
    normalized
  };
}

interface NormalizedXeroAllocation {
  allocationId: string | null;
  invoiceId: string;
  invoiceNumber?: string | null;
  amountCents: number;
  date: string | null;
}

function makeCreditAllocationChange(
  record: Record<string, any>,
  externalId: string,
  allocation: { invoiceId: string; invoiceNumber?: string | null; amountCents: number; date: string | null },
  providerMetadata: Record<string, unknown>
): AccountingExternalChange {
  const customerExternalId =
    record?.Contact?.ContactID !== undefined && record?.Contact?.ContactID !== null
      ? String(record.Contact.ContactID)
      : null;
  const customerName =
    typeof record?.Contact?.Name === 'string' && record.Contact.Name.trim().length > 0
      ? record.Contact.Name.trim()
      : null;
  const currency = typeof record?.CurrencyCode === 'string' ? String(record.CurrencyCode) : undefined;
  const normalized: NormalizedExternalPaymentPayload = {
    reference: `Xero credit note ${record?.CreditNoteNumber ?? record?.CreditNoteID ?? ''}`,
    currency,
    txnDate: allocation.date ?? undefined,
    customerExternalId,
    customerName,
    totalCents: allocation.amountCents,
    allocations: [{
      externalInvoiceId: allocation.invoiceId,
      ...(allocation.invoiceNumber ? { externalInvoiceNumber: allocation.invoiceNumber } : {}),
      amountCents: allocation.amountCents,
    }],
    isCreditApplication: true,
    providerMetadata
  };
  return {
    entityType: 'Payment',
    externalId,
    syncToken: xeroAllocationSyncToken(record?.UpdatedDateUTC, allocation.amountCents),
    deleted: false,
    updatedAt: xeroDateToIso(record?.UpdatedDateUTC) ?? undefined,
    payload: record,
    normalized
  };
}

/**
 * Synthesize the payment changes that carry a credit note's current
 * allocations into the shared applier.
 *
 * Identity: when every allocation has an AllocationID, one change is emitted
 * per allocation (`creditnote:<noteId>:alloc:<allocationId>`). Two allocations
 * to the same invoice therefore stay distinct instead of collapsing (equal
 * amounts skipped, differing amounts replacing one another). When Xero omits
 * AllocationID, allocations are explicitly aggregated per invoice
 * (`creditnote:<noteId>:inv:<invoiceId>`, summed amount). The stable ids are
 * what let the applier replay, reverse, and reconcile removals correctly; a
 * scheme change across polls surfaces as a removal + fresh application.
 */
function normalizeXeroCreditAllocations(record: Record<string, any>): AccountingExternalChange[] {
  const creditNoteId = record?.CreditNoteID != null ? String(record.CreditNoteID) : null;
  if (!creditNoteId || xeroStatusIsDeleted(record?.Status)) {
    return [];
  }

  const rawAllocations = Array.isArray(record?.Allocations) ? record.Allocations : [];
  const allocations: NormalizedXeroAllocation[] = [];
  const creditNoteCurrency = typeof record?.CurrencyCode === 'string' ? String(record.CurrencyCode) : 'USD';
  for (const allocation of rawAllocations) {
    // A removed allocation can stay listed. It is not live credit, and leaving
    // it out is what lets its removal be detected.
    if (allocation?.IsDeleted === true) {
      continue;
    }
    const invoiceId = allocation?.Invoice?.InvoiceID;
    const amountCents = toMinorUnits(Number(allocation?.Amount), 'en-US', creditNoteCurrency);
    if (!invoiceId || !Number.isFinite(amountCents) || amountCents <= 0) {
      continue;
    }
    allocations.push({
      allocationId: typeof allocation?.AllocationID === 'string' ? allocation.AllocationID : null,
      invoiceId: String(invoiceId),
      invoiceNumber:
        typeof allocation?.Invoice?.InvoiceNumber === 'string' && allocation.Invoice.InvoiceNumber.trim().length > 0
          ? allocation.Invoice.InvoiceNumber.trim()
          : null,
      amountCents,
      date: xeroDateToIso(allocation?.Date)
    });
  }

  if (allocations.length === 0) {
    return [];
  }

  const allHaveIds = allocations.every((allocation) => Boolean(allocation.allocationId));
  if (allHaveIds) {
    return allocations.map((allocation) =>
      makeCreditAllocationChange(
        record,
        xeroAllocationExternalId(creditNoteId, allocation.allocationId!),
        allocation,
        {
          xero_credit_note_id: creditNoteId,
          xero_allocation_id: allocation.allocationId,
          xero_allocation_invoice_id: allocation.invoiceId
        }
      )
    );
  }

  const byInvoice = new Map<string, { amountCents: number; date: string | null }>();
  for (const allocation of allocations) {
    const existing = byInvoice.get(allocation.invoiceId);
    if (existing) {
      existing.amountCents += allocation.amountCents;
      if (!existing.date) {
        existing.date = allocation.date;
      }
    } else {
      byInvoice.set(allocation.invoiceId, { amountCents: allocation.amountCents, date: allocation.date });
    }
  }

  return Array.from(byInvoice.entries()).map(([invoiceId, aggregate]) =>
    makeCreditAllocationChange(
      record,
      `creditnote:${creditNoteId}:inv:${invoiceId}`,
      { invoiceId, amountCents: aggregate.amountCents, date: aggregate.date },
      {
        xero_credit_note_id: creditNoteId,
        xero_allocation_invoice_id: invoiceId,
        xero_allocations_aggregated: true
      }
    )
  );
}

function coerceChargeCents(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.round(value);
  }
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) {
    const parsed = parseInt(value.trim(), 10);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function safeLineAmountType(value: unknown): LineAmountType | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  if (value === 'Exclusive' || value === 'Inclusive' || value === 'NoTax') {
    return value;
  }
  return undefined;
}

function extractMappingSource(metadata: Record<string, any> | null): string | undefined {
  if (!metadata) return undefined;
  const source = metadata.source ?? metadata.sync_source ?? metadata.origin;
  return typeof source === 'string' ? source : undefined;
}

function normalizeTaxComponents(input: unknown, currency: string): XeroTaxComponentPayload[] | undefined {
  if (!input) return undefined;
  if (!Array.isArray(input)) {
    return undefined;
  }

  const components: XeroTaxComponentPayload[] = [];
  for (const component of input) {
    if (!component || typeof component !== 'object') {
      continue;
    }
    const raw = component as Record<string, any>;
    const normalized: XeroTaxComponentPayload = {};
    const componentId = safeString(raw.taxComponentId ?? raw.id);
    if (componentId) {
      normalized.taxComponentId = componentId;
    }
    const name = safeString(raw.name);
    if (name) {
      normalized.name = name;
    }
    if (typeof raw.rate === 'number') {
      normalized.rate = raw.rate;
    }
    if (typeof raw.amountCents === 'number') {
      // Already minor units — round only, no scaling.
      normalized.amountCents = Math.round(raw.amountCents);
    } else if (typeof raw.amount === 'number') {
      normalized.amountCents = toMinorUnits(raw.amount, 'en-US', currency);
    }

    if (Object.keys(normalized).length > 0) {
      components.push(normalized);
    }
  }

  return components.length > 0 ? components : undefined;
}

function defaultLineAmountType(lines: XeroInvoiceLinePayload[]): LineAmountType {
  if (lines.some((line) => typeof line.taxAmountCents === 'number' && line.taxAmountCents !== 0)) {
    return 'Exclusive';
  }
  // When we delegate tax calculation to Xero we still send a TaxType per line so
  // Xero knows which rate to apply. Those TaxType codes are only valid on
  // Exclusive/Inclusive invoices — on a NoTax invoice Xero overrides TaxType to
  // NONE and charges no tax, which silently breaks writeback.
  // NONE is an explicit exemption, not a rate to apply. Only a real tax type
  // requires the Exclusive/Inclusive invoice mode.
  if (lines.some((line) => Boolean(line.taxType) && line.taxType !== 'NONE')) {
    return 'Exclusive';
  }
  return 'NoTax';
}

function formatDate(value?: string | Date | null): string | undefined {
  if (!value) return undefined;
  const date = typeof value === 'string' ? new Date(value) : value;
  if (Number.isNaN(date.getTime())) {
    return undefined;
  }
  return date.toISOString().split('T')[0];
}

function normalizeMapping(mapping: MappingRowRaw): MappingRow {
  const parsed = parseMetadata(mapping.metadata);
  return {
    ...mapping,
    metadata: parsed ?? null
  };
}

function mappingFromResolution(
  clientId: string,
  resolution: MappingResolution,
  adapterType: string,
  targetRealm: string | null
): MappingRow {
  return {
    id: `runtime-${clientId}`,
    integration_type: adapterType,
    alga_entity_type: 'client',
    alga_entity_id: clientId,
    external_entity_id: resolution.external_entity_id,
    external_realm_id: targetRealm,
    metadata: resolution.metadata ?? null
  };
}

function parseMetadata(input: unknown): Record<string, any> | undefined {
  if (!input) return undefined;
  if (typeof input === 'string') {
    try {
      return JSON.parse(input);
    } catch (error) {
      logger.warn('[XeroAdapter] failed to parse mapping metadata', { error });
      return undefined;
    }
  }
  if (typeof input === 'object') {
    return input as Record<string, any>;
  }
  return undefined;
}

function groupBy<T>(items: T[], iteratee: (item: T) => string): Map<string, T[]> {
  return items.reduce<Map<string, T[]>>((acc, item) => {
    const key = iteratee(item);
    const group = acc.get(key);
    if (group) {
      group.push(item);
    } else {
      acc.set(key, [item]);
    }
    return acc;
  }, new Map<string, T[]>());
}
