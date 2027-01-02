import { quickBooksTermRule, type QuickBooksTermFields } from '@alga-psa/shared/billingClients/paymentTermMapping';
import { isTaxProviderInvoice } from '@alga-psa/shared/billingClients/taxProvider/invoiceTaxPending';
import { mappedInvoiceTerm } from './invoicePaymentTerm';
import type { InvoiceTermSnapshot } from '@alga-psa/types';
import { expandAccountingExportCharges } from '../../services/accountingExportChargeExpansion';
/* eslint-disable custom-rules/no-feature-to-feature-imports -- Accounting export adapter - intentionally bridges billing and QuickBooks integration APIs */
import logger from '@alga-psa/core/logger';
import { AppError, currencyFractionDigits, fromMinorUnits, toMinorUnits } from '@alga-psa/core';
import { Knex } from 'knex';
import {
  AccountingChangeSet,
  AccountingExportAdapter,
  AccountingExportAdapterCapabilities,
  AccountingExportAdapterContext,
  AccountingExportDeliveryDocumentFailure,
  AccountingExportDeliveryResult,
  AccountingExportTransformResult,
  AccountingExportDocument,
  AccountingExternalChange,
  AccountingProviderOperations,
  AdjustmentAccountingProvider,
  ExternalInvoiceFetchResult,
  ExternalInvoiceData,
  ExternalInvoiceChargeTax,
  ExternalTaxComponent,
  NormalizedExternalDocumentPayload,
  NormalizedExternalPaymentPayload,
  PendingTaxImportRecord
} from '@alga-psa/types';
import { createQboProviderOperations } from './qboProviderOperations';
import { attributeQboAdjustmentChanges, createQboAdjustmentAccounting } from './qboAdjustmentAccounting';
import { allocateDiscountsBeforeTax, type DiscountPool } from '../../lib/discountAllocationBeforeTax';
import { discountPoolFromInvoiceRow, discountTaxDonorItemId } from '../../lib/billing/invoiceDiscountPools';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { lockInvoiceForExternalSync } from '../../lib/invoiceExternalSyncLock';
import { AccountingMappingResolver, MappingResolution } from '../../services/accountingMappingResolver';
import { CompanyAccountingSyncService } from '../../services/companySync/companySyncService';
import { KnexCompanyMappingRepository } from '../../services/companySync/companyMappingRepository';
import { buildNormalizedCompanyPayload } from '../../services/companySync/companySyncNormalizer';
import { QuickBooksOnlineCompanyAdapter } from '../../services/companySync/adapters/quickBooksCompanyAdapter';
import { KnexInvoiceMappingRepository } from '../../repositories/invoiceMappingRepository';
import {
  BILLING_PROFILE_ENTITY_TYPE,
  CLIENT_ENTITY_TYPE,
  resolveInvoiceExportTarget,
} from '@alga-psa/shared/billingClients/billingProfileExternalMapping';
import { algaMappingConflictTarget } from '@alga-psa/shared/externalMappings/algaMappingConflictTarget';
import { QboClientService } from '@alga-psa/integrations/lib/qbo/qboClientService';
import {
  QBO_AST_PSEUDO_TAX_CODES,
  QBO_PSEUDO_TAX_CODE_NON_TAXABLE,
  QBO_PSEUDO_TAX_CODE_TAXABLE,
  QboInvoice,
  QboInvoiceLine,
  QboSalesItemLineDetail
} from '@alga-psa/integrations/lib/qbo/types';
import { isQboAutomatedSalesTaxEnabled } from '@alga-psa/integrations/lib/qbo/qboTaxSettings';
import {
  getQboCompanyCountry,
  isQboUnitedStatesCompany,
  isUnitedStatesQboCountry
} from '@alga-psa/integrations/lib/qbo/qboCompanyCountry';
import { getAccountingSyncSettings } from '../../services/accountingSync/accountingSyncSettings';
import { reconcileExportLineQuantity } from './exportLineQuantity';
import {
  fitBillEmailCc,
  isSingleQboAddress,
  resolveClientExportEmail,
  resolveExportCopyEmails,
  resolveExportRecipientEmails
} from './exportRecipientEmails';

const QBO_MAX_QUANTITY_DECIMALS = 6;
const QBO_MAX_UNIT_PRICE_DECIMALS = 7;

/**
 * QuickBooks' US pseudo tax codes. Intuit ships exactly these two on every US
 * company file and no others can be created: TAX hands the line to the
 * Automated Sales Tax engine, NON opts it out.
 *
 * Since Intuit's 2018-08-10 AST change an *absent* line TaxCodeRef no longer
 * means "not taxable" — AST treats it as TAX and falls back to the item's own
 * taxability. Opting a line out therefore requires sending NON explicitly.
 */

type DbInvoice = InvoiceTermSnapshot & {
  invoice_id: string;
  invoice_number: string;
  po_number?: string | null;
  invoice_date: string | Date;
  due_date?: string | Date | null;
  total_amount: number;
  client_id?: string | null;
  currency_code?: string | null;
  exchange_rate_basis_points?: number | null;
  invoice_type?: string | null;
  billing_profile_id?: string | null;
  tax_source?: string | null;
  tax_provider?: string | null;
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
  is_taxable?: boolean | null;
  is_discount?: boolean | null;
  tax_region?: string | null;
  adjustment_source_kind?: string | null;
  applies_to_item_id?: string | null;
  applies_to_service_id?: string | null;
  manual_line_metadata?: unknown;
  is_manual?: boolean | null;
};

type DbClient = {
  client_id: string;
  client_name: string;
  payment_terms?: string | null;
  billing_email?: string | null;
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

interface InvoiceDocumentPayload {
  invoice: QboInvoice;
  clientId: string;
  /** Charge IDs in same order as invoice.Line[] for mapping after delivery */
  chargeIds: string[];
  /** Original invoice parent and fixed-detail identities parallel to chargeIds. */
  chargeLineage: Array<{ parentChargeId: string; allocationDetailId?: string }>;
  mapping?: {
    customerId: string;
    source?: string;
  };
  totals: {
    amountCents: number;
  };
  /** QBO entity type: 'Invoice' for standard invoices, 'CreditMemo' for credit notes. */
  documentType?: 'Invoice' | 'CreditMemo';
  /** Copy recipients that did not fit in BillEmailCc. */
  billEmailCcOmitted?: string[];
}

type BillEmailCcOmission = { invoiceId: string; emails: string[] };

type DbVendorBill = {
  bill_id: string;
  bill_number: string;
  vendor_id: string;
  vendor_name: string | null;
  bill_date: string | Date;
  due_date?: string | Date | null;
  total_amount: number | string;
  currency_code?: string | null;
  notes?: string | null;
};

type DbVendorBillLine = {
  bill_line_id: string;
  bill_id: string;
  service_id?: string | null;
  service_name?: string | null;
  description?: string | null;
  quantity: number | string;
  unit_cost: number | string;
  amount: number | string;
};

type QboBillLine = {
  Id?: string;
  Amount: number;
  DetailType: 'AccountBasedExpenseLineDetail';
  Description?: string;
  AccountBasedExpenseLineDetail: {
    AccountRef: { value: string; name?: string };
    ClassRef?: { value: string; name?: string };
  };
};

type QboBill = {
  Id?: string;
  SyncToken?: string;
  DocNumber?: string;
  TxnDate?: string;
  DueDate?: string;
  VendorRef: { value: string; name?: string };
  Line: QboBillLine[];
  CurrencyRef?: { value: string };
  PrivateNote?: string;
  TotalAmt?: number;
};

interface VendorBillDocumentPayload {
  bill: Omit<QboBill, 'VendorRef'>;
  billId: string;
  vendorId: string;
  vendorName: string;
  expenseAccountRef: { value: string; name?: string };
  totals: {
    amountCents: number;
  };
}

export function buildQboPrivateNoteForPurchaseOrder(poNumber: string): string {
  return `PO: ${poNumber}`;
}

function resolveQboServiceDate(line: AccountingExportAdapterContext['lines'][number]): string | null {
  if (line.payload?.service_period_source === 'financial_document_fallback') {
    return null;
  }

  // QuickBooks line items can carry one service date, not a full service-period range.
  // For canonical recurring ranges we pin that date to the first covered day; if only one
  // boundary survives fallback shaping, export whichever boundary remains.
  return line.service_period_start ?? line.service_period_end ?? null;
}

/**
 * Testing note: transform/deliver behavior against real QBO semantics
 * (SyncTokens, duplicate customer names, recomputed totals) can be exercised
 * with the stateful in-memory simulator at
 * ../../services/accountingSync/testing/qboSimulator.ts — see its README.
 */
export class QuickBooksOnlineAdapter implements AccountingExportAdapter {
  static readonly TYPE = 'quickbooks_online';

  static async create(): Promise<QuickBooksOnlineAdapter> {
    return new QuickBooksOnlineAdapter();
  }

  readonly type = QuickBooksOnlineAdapter.TYPE;
  private readonly companyAdapter = new QuickBooksOnlineCompanyAdapter();

  /**
   * A US Automated Sales Tax company accepts only TAX/NON on a line. Strict
   * on the country, unlike transform: an unreadable company restricts nothing,
   * so a transient QuickBooks error can't block a non-US batch.
   */
  async allowedLineTaxCodes(
    tenantId: string,
    targetRealm?: string | null
  ): Promise<ReadonlySet<string> | null> {
    if (!targetRealm) return null;
    const { knex } = await createTenantKnex();
    if (!(await isQboAutomatedSalesTaxEnabled(knex, tenantId, targetRealm))) return null;
    return (await isQboUnitedStatesCompany(tenantId, targetRealm)) ? QBO_AST_PSEUDO_TAX_CODES : null;
  }

  capabilities(): AccountingExportAdapterCapabilities {
    return {
      deliveryMode: 'api',
      supportedExportTypes: ['invoice', 'vendor_bill'],
      supportsPartialRetry: true,
      supportsInvoiceUpdates: true,
      supportsTaxDelegation: true,
      supportsInvoiceFetch: true,
      supportsTaxComponentImport: true, // QBO provides tax components at invoice level via TxnTaxDetail.TaxLine
      supportsChangePolling: true,
      supportsPaymentRecording: true,
      supportsOutboundPayment: true,
      supportsOutboundCredit: true,
      supportsOutboundVoid: true
    };
  }

  providerOperations(tenantId: string, targetRealm: string): Promise<AccountingProviderOperations> {
    return createQboProviderOperations(tenantId, targetRealm);
  }

  async adjustmentAccounting(tenantId: string, targetRealm: string): Promise<AdjustmentAccountingProvider> {
    return createQboAdjustmentAccounting(tenantId, targetRealm);
  }

  async fetchChanges(tenantId: string, since: string, targetRealm?: string | null): Promise<AccountingChangeSet> {
    // Conservative pre-poll watermark mirrors the Xero adapter: next cycle
    // re-fetches anything written after this instant, so a long fetch cannot
    // skip a record it failed to reach.
    const watermark = new Date().toISOString();
    const qboClient = await QboClientService.create(tenantId, targetRealm ?? null);
    const changeSet = await qboClient.fetchChanges(since);
    const changes = await attributeQboAdjustmentChanges(
      changeSet.changes.map((change) => normalizeQboChange(change)),
      { tenantId, targetRealm, read: (entityType, id) => qboClient.read<Record<string, any>>(entityType, id) }
    );

    // No nextCursor: QBO's CDC cap is per-entity and the shared timestamp
    // cannot describe which entity feed is unfinished. A truncated poll keeps
    // the cursor so no unread change is skipped.
    return {
      changes,
      truncated: changeSet.truncated,
      fetchedAt: watermark
    };
  }

  async transform(context: AccountingExportAdapterContext): Promise<AccountingExportTransformResult> {
    const tenantId = context.batch.tenant;
    if (!tenantId) {
      throw new Error('QuickBooks adapter requires batch tenant identifier');
    }
    if (!context.batch.target_realm) {
      throw new Error('QuickBooks adapter requires an immutable batch target realm to transform invoices');
    }
    const { knex } = await createTenantKnex();

    if (context.batch.export_type === 'vendor_bill') {
      return this.transformVendorBills(context, knex, tenantId);
    }

    const companySyncService = CompanyAccountingSyncService.create({
      mappingRepository: new KnexCompanyMappingRepository(knex),
      adapterFactory: (adapterType) =>
        adapterType === QuickBooksOnlineAdapter.TYPE ? this.companyAdapter : null
    });

    // Read tenant sync settings once per transform for class/department defaults
    const syncSettings = await getAccountingSyncSettings(knex, tenantId).catch(() => null);
    const tenantDefaultClassRef = syncSettings?.defaultClassRef ?? null;
    const tenantDefaultDepartmentRef = syncSettings?.defaultDepartmentRef ?? null;

    // Automated Sales Tax is a property of the QuickBooks company file, so it is
    // resolved once per batch rather than per line. A batch with no target realm
    // cannot be on AST, and the flag stays false — behavior identical to before.
    const automatedSalesTaxEnabled = await isQboAutomatedSalesTaxEnabled(
      knex,
      tenantId,
      context.batch.target_realm
    );

    // TAX/NON is a US-only rule: a non-US AST company keeps its own codes.
    // Read lazily, once per batch. An unreadable country counts as US, so a
    // failed lookup can't bring back the 6100 fault on a US company.
    let astCompanyKnownNonUs: boolean | null = null;
    const isAstCompanyKnownNonUs = async (): Promise<boolean> => {
      if (astCompanyKnownNonUs === null) {
        const country = await getQboCompanyCountry(tenantId, context.batch.target_realm);
        astCompanyKnownNonUs = country !== null && !isUnitedStatesQboCountry(country);
      }
      return astCompanyKnownNonUs;
    };

    const invoicesById = await this.loadInvoices(knex, tenantId, context);
    const loadedCharges = await this.loadCharges(knex, tenantId, context);
    const expanded = await expandAccountingExportCharges(knex, tenantId, loadedCharges, context.lines);
    const chargesById = expanded.charges;
    context = { ...context, lines: expanded.lines };
    const clientData = await this.loadClients(knex, tenantId, context, invoicesById);
    const resolver = await AccountingMappingResolver.create({ companySyncService });

    const linesByInvoice = groupBy(context.lines, (line) => line.document_id);
    const documents: AccountingExportDocument[] = [];
    const copiesOmitted: BillEmailCcOmission[] = [];
    const taxCodeCache = new Map<string, string | null>();
    let providerTaxCodeResolved = false;
    let providerTaxCodeRef: string | null = null;
    const resolveProviderTaxCode = async (): Promise<string | null> => {
      if (!providerTaxCodeResolved) {
        const taxMapping = await resolver.resolveProviderTaxCodeMapping({
          tenantId: context.batch.tenant,
          adapterType: this.type,
          targetRealm: context.batch.target_realm
        });
        providerTaxCodeRef = taxMapping?.external_entity_id ?? null;
        providerTaxCodeResolved = true;
      }
      return providerTaxCodeRef;
    };
    let termClient: QboClientService | undefined;
    const getTerm = mappedInvoiceTerm(resolver, {
      tenantId, adapterType: this.type, targetRealm: context.batch.target_realm,
    }, async id => {
      termClient ??= await QboClientService.create(tenantId, context.batch.target_realm ?? null);
      return quickBooksTermRule(await termClient.read<QuickBooksTermFields>('Term', id));
    });

    for (const [invoiceId, exportLines] of linesByInvoice.entries()) {
      const invoice = invoicesById.get(invoiceId);
      if (!invoice) {
        throw new Error(`QuickBooks adapter: invoice ${invoiceId} not found for tenant ${tenantId}`);
      }

      const clientId =
        invoice.client_id ??
        exportLines.find((line) => line.client_id)?.client_id ??
        null;

      if (!clientId) {
        throw new Error(`QuickBooks adapter: invoice ${invoiceId} is missing client mapping data`);
      }

      const clientRow = clientData.clients.get(clientId);
      if (!clientRow) {
        throw new Error(`QuickBooks adapter: client ${clientId} not found for invoice ${invoiceId}`);
      }

      // Which external customer this invoice belongs to: the client's parent
      // customer, or the sub-customer of the profile that billed it (F121).
      // An invoice raised for a separately-billing site is a demand on that
      // site — exporting it against the parent puts the balance on the wrong
      // ledger and the wrong statement.
      const exportTarget = await resolveInvoiceExportTarget(
        knex,
        tenantId,
        clientId,
        clientRow.client_name ?? clientId,
        invoice.billing_profile_id ?? null
      );

      let clientMapping = clientData.mappings.get(exportTarget.algaEntityId);
      if (!clientMapping) {
        // Defense in depth behind the batch-validation check: without explicit
        // opt-in, the delivery path never creates or links QBO customers —
        // that decision belongs to a human in the mapping wizard.
        if (!syncSettings?.autoProvisionCustomers) {
          throw new Error(
            `QuickBooks adapter: customer "${exportTarget.displayName}" has no QuickBooks mapping and automatic customer creation is disabled — link the customer from the QuickBooks customer mapping screen`
          );
        }

        if (!context.batch.target_realm) {
          throw new Error('QuickBooks adapter requires batch target realm to sync customers');
        }

        // A sub-customer cannot be created without its parent, so the client's
        // own customer is resolved first (F118).
        let parentExternalId: string | null = null;
        if (exportTarget.isSubCustomer) {
          const parentMapping =
            clientData.mappings.get(clientId) ??
            mappingFromResolution(
              clientId,
              (await resolver.ensureCompanyMapping({
                tenantId,
                adapterType: this.type,
                companyId: clientId,
                payload: buildNormalizedCompanyPayload({
                  companyId: clientId,
                  name: clientRow.client_name ?? clientId,
                  primaryEmail: clientRow.billing_email ?? null
                }),
                targetRealm: context.batch.target_realm
              })) ??
                (() => {
                  throw new Error(
                    `QuickBooks adapter: unable to resolve parent customer for client ${clientId}`
                  );
                })(),
              this.type,
              context.batch.target_realm
            );
          clientData.mappings.set(clientId, parentMapping);
          parentExternalId = parentMapping.external_entity_id;
        }

        // A sub-customer is a separately-billing profile, so it carries that
        // profile's own AP address rather than the parent's.
        const companyPayload = buildNormalizedCompanyPayload({
          companyId: exportTarget.algaEntityId,
          name: exportTarget.displayName,
          primaryEmail: exportTarget.isSubCustomer
            ? clientData.recipientEmails?.get(invoiceId) ?? clientRow.billing_email ?? null
            : clientRow.billing_email ?? null
        });
        companyPayload.parentExternalId = parentExternalId;

        const mappingResolution = await resolver.ensureCompanyMapping({
          tenantId,
          adapterType: this.type,
          companyId: exportTarget.algaEntityId,
          payload: companyPayload,
          targetRealm: context.batch.target_realm,
          algaEntityType: exportTarget.algaEntityType
        });

        if (!mappingResolution) {
          throw new Error(`QuickBooks adapter: unable to resolve customer for client ${clientId}`);
        }

        clientMapping = mappingFromResolution(
          exportTarget.algaEntityId,
          mappingResolution,
          this.type,
          context.batch.target_realm
        );
        clientData.mappings.set(exportTarget.algaEntityId, clientMapping);
      }

      if (!clientMapping) {
        throw new Error(`QuickBooks adapter: no QuickBooks customer mapping for client ${clientId}`);
      }

      const qboLines: QboInvoiceLine[] = [];
      const chargeIds: string[] = []; // Track charge IDs in same order as qboLines
      const chargeLineage: InvoiceDocumentPayload['chargeLineage'] = [];
      let invoiceNetCents = 0;
      let invoiceTaxCents = 0;
      // Credit notes store negative amounts in Alga; QBO CreditMemos require positive amounts.
      const isCreditNote = invoice.invoice_type === 'credit_note';
      const invoiceCurrency = invoice.currency_code ?? 'USD';
      const shouldIncludeAuthoritativeTax =
        !context.excludeTaxFromExport && context.taxDelegationMode !== 'delegate';
      const isProviderInvoice = isTaxProviderInvoice(invoice);
      const allChargeRows = [...chargesById.values()].filter((row: any) => row.invoice_id === invoiceId || row.invoice_id === undefined);
      let exportsDiscountLine = false;
      for (const line of exportLines) {
        if (!line.document_line_id) {
          throw new Error(`QuickBooks adapter: export line ${line.line_id} has no invoice_charge_id`);
        }
        const charge = chargesById.get(line.document_line_id);
        if (!charge) {
          throw new Error(`QuickBooks adapter: charge ${line.document_line_id} missing for invoice ${invoiceId}`);
        }
        const isServicelessDiscount = !charge.service_id && Boolean(charge.is_discount);
        if (!charge.service_id && !isServicelessDiscount) {
          throw new Error(`QuickBooks adapter: charge ${charge.item_id} missing service_id for invoice ${invoiceId}`);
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
          throw new Error(
            isServicelessDiscount
              ? `QuickBooks adapter: no discount mapping for invoice ${invoiceId}`
              : `QuickBooks adapter: no mapping for service ${charge.service_id}`
          );
        }

        const salesDetail: QboSalesItemLineDetail = {
          ItemRef: { value: serviceMapping.external_entity_id }
        };

        const serviceDate = resolveQboServiceDate(line);
        if (serviceDate) {
          const formatted = formatDate(serviceDate);
          if (formatted) {
            salesDetail.ServiceDate = formatted;
          }
        }

        // ClassRef: per-item mapping metadata.classId takes precedence over tenant default
        const serviceMeta = serviceMapping.metadata as Record<string, any> | null | undefined;
        const itemClassId: string | null =
          typeof serviceMeta?.classId === 'string' && serviceMeta.classId
            ? serviceMeta.classId
            : null;
        if (itemClassId) {
          salesDetail.ClassRef = { value: itemClassId };
        } else if (tenantDefaultClassRef) {
          salesDetail.ClassRef = { value: tenantDefaultClassRef.value };
        }

        // Handle tax based on delegation mode
        const shouldExcludeTax = context.excludeTaxFromExport || context.taxDelegationMode === 'delegate';

        // A discount row stores no tax identity of its own. QuickBooks only
        // taxes the discounted base if the discount line carries the tax code of
        // the taxable charge it reduces, so borrow it (and never mark such a
        // line NON, which would leave QuickBooks taxing the full amount).
        const discountDonorId = charge.is_discount
          ? discountTaxDonorItemId(charge as any, allChargeRows as any)
          : null;
        const discountDonor = discountDonorId ? chargesById.get(discountDonorId) ?? null : null;
        const lineIsExempt = charge.is_taxable === false && !discountDonorId;

        // Delegating tax to an Automated Sales Tax company is the one case where
        // the line still needs a TaxCodeRef: Alga is deliberately not sending a
        // tax total, so the only thing that makes QuickBooks tax the line at all
        // is the line's own tax code. Without it AST returns TotalTax 0 and the
        // import-back path faithfully writes that zero onto the invoice.
        const shouldSendAstTaxCode =
          automatedSalesTaxEnabled && context.taxDelegationMode === 'delegate';

        if (!shouldExcludeTax || shouldSendAstTaxCode) {
          let taxCodeRef: string | null = null;
          const providerLineHasTax = (coerceChargeCents(charge.tax_amount) ?? 0) !== 0;
          if (isProviderInvoice && !shouldExcludeTax) {
            if (!lineIsExempt || providerLineHasTax) {
              taxCodeRef = await resolveProviderTaxCode();
            }
          } else {
            const taxRegion = charge.tax_region ?? discountDonor?.tax_region;
            if (taxRegion) {
              const cached = taxCodeCache.get(taxRegion);
              if (cached === undefined) {
                const taxMapping = await resolver.resolveTaxCodeMapping({
                  tenantId: context.batch.tenant,
                  adapterType: this.type,
                  taxRegionId: taxRegion,
                  targetRealm: context.batch.target_realm
                });
                taxCodeRef = taxMapping?.external_entity_id ?? null;
                taxCodeCache.set(taxRegion, taxCodeRef);
              } else {
                taxCodeRef = cached;
              }
            }
          }

          // Only an AST batch pays for the country read.
          const astPseudoCodesApply =
            automatedSalesTaxEnabled && !(await isAstCompanyKnownNonUs());

          if (shouldSendAstTaxCode && astPseudoCodesApply) {
            // A non-taxable charge must say NON out loud; an omitted code reads
            // as taxable to AST. Everything else falls back to the TAX pseudo
            // code so the AST engine picks the jurisdiction and rate itself.
            salesDetail.TaxCodeRef = {
              value:
                lineIsExempt
                  ? QBO_PSEUDO_TAX_CODE_NON_TAXABLE
                  : taxCodeRef ?? QBO_PSEUDO_TAX_CODE_TAXABLE
            };
          } else if (astPseudoCodesApply && lineIsExempt && !(isProviderInvoice && providerLineHasTax)) {
            // Alga owns the tax total here, but the line still carries a code,
            // and on a US AST company Intuit accepts only TAX/NON — a mapped
            // catalog code faults the whole invoice with "Invalid Line
            // TaxCode" (6100). An exempt line says NON regardless of what its
            // region is mapped to; omitting the code would read as taxable.
            salesDetail.TaxCodeRef = { value: QBO_PSEUDO_TAX_CODE_NON_TAXABLE };
          } else if (taxCodeRef) {
            salesDetail.TaxCodeRef = { value: taxCodeRef };
          }
        }
        // Note: When tax is excluded and the realm is not on AST, we don't set
        // TaxCodeRef. QBO will apply default tax behavior or NON depending on
        // settings. We never set GlobalTaxCalculation: Intuit documents it as
        // non-US only, and sending it on a US-locale transaction faults.

        const rawNetAmountCents = coerceChargeCents(charge.net_amount);
        if (rawNetAmountCents === null) {
          throw new AppError(
            'QBO_CHARGE_MISSING_NET_AMOUNT',
            `Charge ${charge.item_id} on invoice ${invoiceId} is missing net_amount; run the backfill migration.`
          );
        }
        const netAmountCents = isCreditNote ? Math.abs(rawNetAmountCents) : rawNetAmountCents;
        invoiceNetCents += netAmountCents;

        const rawUnitPriceCents = coerceChargeCents(charge.unit_price);
        const lineQuantity = reconcileExportLineQuantity({
          quantity: charge.quantity,
          unitPriceCents:
            rawUnitPriceCents !== null && isCreditNote ? Math.abs(rawUnitPriceCents) : rawUnitPriceCents,
          amountCents: netAmountCents,
          maxQuantityDecimals: QBO_MAX_QUANTITY_DECIMALS,
          authoritativeQuantity: charge.seat_quantity_authoritative,
          maxUnitPriceFractionDigits: QBO_MAX_UNIT_PRICE_DECIMALS - currencyFractionDigits(invoiceCurrency),
          lineAmountFractionDigits: 2 - currencyFractionDigits(invoiceCurrency)
        });
        salesDetail.Qty = isCreditNote ? Math.abs(lineQuantity.quantity) : lineQuantity.quantity;
        salesDetail.UnitPrice = Number(
          fromMinorUnits(lineQuantity.unitPriceCents, 'en-US', invoiceCurrency).toFixed(QBO_MAX_UNIT_PRICE_DECIMALS)
        );
        if (shouldIncludeAuthoritativeTax) {
          const rawTaxCents = coerceChargeCents(charge.tax_amount);
          if (rawTaxCents !== null) {
            invoiceTaxCents += isCreditNote ? Math.abs(rawTaxCents) : rawTaxCents;
          }
        }

        if (charge.is_discount && !isCreditNote) exportsDiscountLine = true;
        qboLines.push({
          Amount: fromMinorUnits(netAmountCents, 'en-US', invoiceCurrency),
          DetailType: 'SalesItemLineDetail',
          Description: charge.description ?? undefined,
          SalesItemLineDetail: salesDetail
        });
        chargeIds.push(line.document_line_id);
        chargeLineage.push({
          parentChargeId: line.payload?.metadata?.allocation_parent_charge_id ?? line.document_line_id,
          allocationDetailId: line.payload?.metadata?.allocation_detail_id,
        });
      }

      if (qboLines.length === 0) {
        logger.warn('QuickBooks adapter: skipping invoice with no lines', { invoiceId, tenant: tenantId });
        continue;
      }

      const qboInvoice: QboInvoice = {
        DocNumber: invoice.invoice_number,
        TxnDate: formatDate(invoice.invoice_date),
        DueDate: formatDate(invoice.due_date),
        CustomerRef: {
          value: clientMapping.external_entity_id
        },
        Line: qboLines
      };

      if (exportsDiscountLine) {
        // QuickBooks' default taxes BEFORE the discount. Alga taxes the
        // discounted base, so tell QuickBooks to do the same.
        qboInvoice.ApplyTaxAfterDiscount = true;
      }

      if (shouldIncludeAuthoritativeTax && invoiceTaxCents > 0) {
        // Push Alga's authoritative tax total so QBO's books match Alga's internal calculation.
        qboInvoice.TxnTaxDetail = { TotalTax: fromMinorUnits(invoiceTaxCents, 'en-US', invoiceCurrency) };
      }

      if (invoice.po_number) {
        qboInvoice.PrivateNote = buildQboPrivateNoteForPurchaseOrder(invoice.po_number);
      }

      // DepartmentRef: tenant default at the invoice header level
      if (tenantDefaultDepartmentRef) {
        qboInvoice.DepartmentRef = { value: tenantDefaultDepartmentRef.value };
      }

      const termRef = await getTerm(invoice, clientRow?.payment_terms);
      if (termRef) qboInvoice.SalesTermRef = { value: termRef };

      if (invoice.currency_code) {
        qboInvoice.CurrencyRef = { value: invoice.currency_code };
      }

      if (invoice.exchange_rate_basis_points) {
        qboInvoice.ExchangeRate = basisPointsToRate(invoice.exchange_rate_basis_points);
      }

      const billEmail = clientData.recipientEmails?.get(invoiceId) ?? clientRow?.billing_email ?? null;
      let billEmailCcOmitted: string[] = [];
      if (billEmail && !isSingleQboAddress(billEmail)) {
        logger.warn('QuickBooks adapter: billing address is not a single address, exporting without it', {
          invoiceId,
          tenant: tenantId
        });
      } else if (billEmail) {
        qboInvoice.BillEmail = { Address: billEmail };
        // Invoices only: QuickBooks is not confirmed to accept BillEmailCc on a CreditMemo.
        const cc = fitBillEmailCc(isCreditNote ? [] : clientData.copyEmails?.get(invoiceId) ?? []);
        if (cc.value) {
          qboInvoice.BillEmailCc = { Address: cc.value };
        }
        billEmailCcOmitted = cc.omitted;
      }
      if (billEmailCcOmitted.length > 0) {
        copiesOmitted.push({ invoiceId, emails: billEmailCcOmitted });
        logger.warn('QuickBooks adapter: some invoice copy recipients did not fit in BillEmailCc', {
          invoiceId,
          tenant: tenantId,
          omitted: billEmailCcOmitted.length
        });
      }

      const clientMetadataRaw = clientMapping.metadata ?? {};
      const clientMetadata = clientMetadataRaw as Record<string, any>;
      const mappingSource =
        typeof clientMetadata?.source === 'string'
          ? clientMetadata.source
          : typeof clientMetadata?.sync_source === 'string'
            ? clientMetadata.sync_source
            : undefined;

      const payload: InvoiceDocumentPayload = {
        invoice: qboInvoice,
        clientId,
        chargeIds, // Alga charge IDs in same order as invoice.Line[]
        chargeLineage,
        mapping: {
          customerId: clientMapping.external_entity_id,
          source: mappingSource ?? 'mapping_table'
        },
        totals: {
          amountCents: invoiceNetCents
        },
        documentType: isCreditNote ? 'CreditMemo' : 'Invoice',
        ...(billEmailCcOmitted.length > 0 ? { billEmailCcOmitted } : {})
      };

      documents.push({
        documentId: invoiceId,
        lineIds: [...new Set(exportLines.map((line) => line.line_id))],
        payload: payload as unknown as Record<string, unknown>
      });
    }

    return {
      documents,
      metadata: {
        adapter: this.type,
        invoices: documents.length,
        lines: context.lines.length,
        taxDelegationMode: context.taxDelegationMode ?? 'none',
        taxExcluded: context.excludeTaxFromExport || context.taxDelegationMode === 'delegate',
        automatedSalesTax: automatedSalesTaxEnabled,
        ...(copiesOmitted.length > 0 ? { billEmailCcOmitted: copiesOmitted } : {})
      }
    };
  }

  async deliver(
    transformResult: AccountingExportTransformResult,
    context: AccountingExportAdapterContext
  ): Promise<AccountingExportDeliveryResult> {
    const { knex } = await createTenantKnex();
    const tenantId = context.batch.tenant;
    if (!tenantId) {
      throw new Error('QuickBooks adapter requires batch tenant identifier for delivery');
    }

    const realmId = context.batch.target_realm;
    if (!realmId) {
      throw new Error('QuickBooks adapter requires an immutable batch target realm to deliver invoices');
    }
    const qboClient = await QboClientService.create(tenantId, realmId);

    if (context.batch.export_type === 'vendor_bill') {
      return this.deliverVendorBillDocuments(transformResult, context, qboClient, knex, {
        tenantId,
        realmId
      });
    }

    // Invoice/CreditMemo delivery serializes against invoice void on the shared
    // invoice row lock (invoiceExternalSyncLock.ts). The whole batch runs in
    // one transaction: each invoice row is locked FOR UPDATE and confirmed not
    // cancelled before its remote mutation, and the mapping writes commit with
    // those locks held. A concurrent void therefore either waits until the
    // batch commits and then re-reads the mapping under its own lock (enqueuing
    // the remote void), or commits first and causes the export of its invoice
    // to be refused — never a cancelled local invoice with a live remote copy
    // and no void op.
    return withTransaction(knex, async (trx) => {
      const invoiceMappingRepository = new KnexInvoiceMappingRepository(trx);

      const deliveredLines: AccountingExportDeliveryResult['deliveredLines'] = [];
      const copiesOmitted: BillEmailCcOmission[] = [];
      const failedDocuments: AccountingExportDeliveryDocumentFailure[] = [];

      // One batch transaction holds every invoice row lock until it commits,
      // so lock acquisition must be in a consistent order to avoid a 40P01
      // deadlock between two concurrent batches delivering the same invoices
      // (the same discipline the Xero adapter follows).
      const documents = [...transformResult.documents].sort((a, b) =>
        a.documentId.localeCompare(b.documentId)
      );

      for (const document of documents) {
        try {
          const externalRef = await this.deliverInvoiceDocument(document, qboClient, invoiceMappingRepository, {
            tenantId,
            realmId,
            trx
          });

          const { billEmailCcOmitted } = document.payload as unknown as InvoiceDocumentPayload;
          if (billEmailCcOmitted) {
            copiesOmitted.push({ invoiceId: document.documentId, emails: billEmailCcOmitted });
          }
          deliveredLines.push(
            ...document.lineIds.map((lineId) => ({
              lineId,
              externalDocumentRef: externalRef,
              ...(billEmailCcOmitted ? { metadata: { billEmailCcOmitted } } : {})
            }))
          );
        } catch (error) {
          // Auth/connection failures affect every remaining call, so isolating them
          // per invoice would only repeat the same failure across the batch.
          if (error instanceof AppError && error.code === 'QBO_AUTH_ERROR') {
            throw error;
          }

          const code = error instanceof AppError ? error.code : 'QBO_DELIVERY_ERROR';
          const message = error instanceof Error ? error.message : 'Unknown QuickBooks delivery error';
          logger.warn('QuickBooks adapter: invoice delivery failed, continuing with remaining invoices', {
            invoiceId: document.documentId,
            tenant: tenantId,
            code,
            error: message
          });
          failedDocuments.push({
            documentId: document.documentId,
            lineIds: document.lineIds,
            code,
            message
          });
        }
      }

      return {
        deliveredLines,
        failedDocuments: failedDocuments.length > 0 ? failedDocuments : undefined,
        metadata: {
          adapter: this.type,
          deliveredInvoices: transformResult.documents.length - failedDocuments.length,
        failedInvoices: failedDocuments.length,
          ...(copiesOmitted.length > 0 ? { billEmailCcOmitted: copiesOmitted } : {})
        }
      };
    });
  }

  private async transformVendorBills(
    context: AccountingExportAdapterContext,
    knex: Knex,
    tenantId: string
  ): Promise<AccountingExportTransformResult> {
    const syncSettings = await getAccountingSyncSettings(knex, tenantId).catch(() => null);
    const expenseAccountRef = syncSettings?.defaultExpenseAccountRef ?? null;
    if (!expenseAccountRef) {
      throw new AppError(
        'QBO_VENDOR_BILL_EXPENSE_ACCOUNT_REQUIRED',
        'QuickBooks vendor bill export requires settings.accountingSync.defaultExpenseAccountRef.'
      );
    }

    const tenantDefaultClassRef = syncSettings?.defaultClassRef ?? null;
    const billIds = Array.from(new Set(context.lines.map((line) => line.document_id).filter(Boolean)));
    const [billsById, linesByBillId] = await Promise.all([
      this.loadVendorBills(knex, tenantId, billIds),
      this.loadVendorBillLines(knex, tenantId, billIds)
    ]);

    const exportLinesByBill = groupBy(context.lines, (line) => line.document_id);
    const documents: AccountingExportDocument[] = [];

    for (const [billId, exportLines] of exportLinesByBill.entries()) {
      const bill = billsById.get(billId);
      if (!bill) {
        throw new Error(`QuickBooks adapter: vendor bill ${billId} not found for tenant ${tenantId}`);
      }
      const vendorName = bill.vendor_name?.trim();
      if (!vendorName) {
        throw new Error(`QuickBooks adapter: vendor bill ${billId} is missing vendor name`);
      }

      const billLines = linesByBillId.get(billId) ?? [];
      if (billLines.length === 0) {
        throw new Error(`QuickBooks adapter: vendor bill ${billId} has no lines`);
      }

      const billCurrency = bill.currency_code ?? 'USD';
      const qboLines: QboBillLine[] = billLines.map((line) => {
        const amountCents = Number(line.amount ?? 0);
        const detail: QboBillLine['AccountBasedExpenseLineDetail'] = {
          AccountRef: {
            value: expenseAccountRef.value,
            name: expenseAccountRef.name
          }
        };
        if (tenantDefaultClassRef) {
          detail.ClassRef = {
            value: tenantDefaultClassRef.value,
            name: tenantDefaultClassRef.name
          };
        }

        return {
          Amount: fromMinorUnits(amountCents, 'en-US', billCurrency),
          DetailType: 'AccountBasedExpenseLineDetail',
          Description: line.description ?? line.service_name ?? undefined,
          AccountBasedExpenseLineDetail: detail
        };
      });

      const qboBill: Omit<QboBill, 'VendorRef'> = {
        DocNumber: bill.bill_number,
        TxnDate: formatDate(bill.bill_date),
        DueDate: formatDate(bill.due_date),
        Line: qboLines
      };

      if (bill.currency_code) {
        qboBill.CurrencyRef = { value: bill.currency_code };
      }
      if (bill.notes) {
        qboBill.PrivateNote = bill.notes;
      }

      const payload: VendorBillDocumentPayload = {
        bill: qboBill,
        billId,
        vendorId: bill.vendor_id,
        vendorName,
        expenseAccountRef,
        totals: {
          amountCents: Math.round(Number(bill.total_amount ?? 0))
        }
      };

      documents.push({
        documentId: billId,
        lineIds: [...new Set(exportLines.map((line) => line.line_id))],
        payload: payload as unknown as Record<string, unknown>
      });
    }

    return {
      documents,
      metadata: {
        adapter: this.type,
        vendorBills: documents.length,
        lines: context.lines.length
      }
    };
  }

  private async deliverVendorBillDocuments(
    transformResult: AccountingExportTransformResult,
    context: AccountingExportAdapterContext,
    qboClient: QboClientService,
    knex: Knex,
    target: { tenantId: string; realmId: string }
  ): Promise<AccountingExportDeliveryResult> {
    const deliveredLines: { lineId: string; externalDocumentRef?: string | null }[] = [];
    const failedDocuments: AccountingExportDeliveryDocumentFailure[] = [];

    for (const document of transformResult.documents) {
      try {
        const externalRef = await this.deliverVendorBillDocument(document, qboClient, knex, target);
        deliveredLines.push(
          ...document.lineIds.map((lineId) => ({
            lineId,
            externalDocumentRef: externalRef
          }))
        );
      } catch (error) {
        if (error instanceof AppError && error.code === 'QBO_AUTH_ERROR') {
          throw error;
        }
        const code = error instanceof AppError ? error.code : 'QBO_VENDOR_BILL_DELIVERY_ERROR';
        const message = error instanceof Error ? error.message : 'Unknown QuickBooks vendor bill delivery error';
        logger.warn('QuickBooks adapter: vendor bill delivery failed, continuing with remaining bills', {
          billId: document.documentId,
          tenant: context.batch.tenant,
          code,
          error: message
        });
        failedDocuments.push({
          documentId: document.documentId,
          lineIds: document.lineIds,
          code,
          message
        });
      }
    }

    return {
      deliveredLines,
      failedDocuments: failedDocuments.length > 0 ? failedDocuments : undefined,
      metadata: {
        adapter: this.type,
        deliveredVendorBills: transformResult.documents.length - failedDocuments.length,
        failedVendorBills: failedDocuments.length
      }
    };
  }

  private async deliverVendorBillDocument(
    document: AccountingExportDocument,
    qboClient: QboClientService,
    knex: Knex,
    target: { tenantId: string; realmId: string }
  ): Promise<string> {
    const payload = document.payload as unknown as VendorBillDocumentPayload;
    const existingMapping = await this.findExternalEntityMapping(knex, {
      tenantId: target.tenantId,
      entityType: 'vendor_bill',
      entityId: document.documentId,
      targetRealm: target.realmId
    });
    if (existingMapping?.external_entity_id) {
      return existingMapping.external_entity_id;
    }

    const vendorRef = await this.ensureQboVendor(qboClient, payload.vendorName);
    const billPayload: QboBill = {
      ...payload.bill,
      VendorRef: vendorRef
    };

    const response = await qboClient.create<QboBill>('Bill', billPayload);
    const externalRef = response.Id;
    if (!externalRef) {
      throw new Error('QuickBooks adapter: QBO response missing Bill Id');
    }

    await this.upsertExternalEntityMapping(knex, {
      tenantId: target.tenantId,
      entityType: 'vendor_bill',
      entityId: document.documentId,
      externalEntityId: externalRef,
      targetRealm: target.realmId,
      metadata: {
        sync_token: response.SyncToken ?? null,
        last_exported_at: new Date().toISOString(),
        doc_number: response.DocNumber ?? payload.bill.DocNumber ?? null,
        vendor_id: payload.vendorId,
        qbo_vendor_id: vendorRef.value,
        expense_account_ref: payload.expenseAccountRef,
        exported_total: typeof response.TotalAmt === 'number'
          ? response.TotalAmt
          : fromMinorUnits(payload.totals.amountCents, 'en-US', payload.bill.CurrencyRef?.value ?? 'USD'),
        external_entity_type: 'Bill'
      }
    });

    return externalRef;
  }

  private async ensureQboVendor(
    qboClient: QboClientService,
    displayName: string
  ): Promise<{ value: string; name?: string }> {
    const escaped = escapeQboString(displayName);
    const rows = await qboClient.query<any>(`SELECT Id, DisplayName FROM Vendor WHERE DisplayName = '${escaped}'`);
    const existing = Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
    const existingId = existing?.Id ?? existing?.id;
    if (existingId) {
      return {
        value: String(existingId),
        name: existing.DisplayName ?? displayName
      };
    }

    const created = await qboClient.create<any>('Vendor', { DisplayName: displayName });
    const createdId = created?.Id ?? created?.id;
    if (!createdId) {
      throw new Error(`QuickBooks adapter: QBO response missing Vendor Id for ${displayName}`);
    }
    return {
      value: String(createdId),
      name: created.DisplayName ?? displayName
    };
  }

  private async loadVendorBills(
    knex: Knex,
    tenantId: string,
    billIds: string[]
  ): Promise<Map<string, DbVendorBill>> {
    if (billIds.length === 0) {
      return new Map();
    }

    const rows = await knex<DbVendorBill>('vendor_bills as vb')
      .leftJoin('vendors as v', function joinVendor() {
        this.on('v.vendor_id', '=', 'vb.vendor_id').andOn('v.tenant', '=', 'vb.tenant');
      })
      .where('vb.tenant', tenantId)
      .whereIn('vb.bill_id', billIds)
      .select(
        'vb.bill_id',
        'vb.bill_number',
        'vb.vendor_id',
        'v.vendor_name',
        'vb.bill_date',
        'vb.due_date',
        'vb.total_amount',
        'vb.currency_code',
        'vb.notes'
      );

    return new Map(rows.map((row) => [row.bill_id, row]));
  }

  private async loadVendorBillLines(
    knex: Knex,
    tenantId: string,
    billIds: string[]
  ): Promise<Map<string, DbVendorBillLine[]>> {
    if (billIds.length === 0) {
      return new Map();
    }

    const rows = await knex<DbVendorBillLine>('vendor_bill_lines as vbl')
      .leftJoin('service_catalog as sc', function joinService() {
        this.on('sc.service_id', '=', 'vbl.service_id').andOn('sc.tenant', '=', 'vbl.tenant');
      })
      .where('vbl.tenant', tenantId)
      .whereIn('vbl.bill_id', billIds)
      .orderBy('vbl.created_at', 'asc')
      .select(
        'vbl.bill_line_id',
        'vbl.bill_id',
        'vbl.service_id',
        'sc.service_name',
        'vbl.description',
        'vbl.quantity',
        'vbl.unit_cost',
        'vbl.amount'
      );

    return groupBy(rows, (row) => row.bill_id);
  }

  private async findExternalEntityMapping(
    knex: Knex,
    params: {
      tenantId: string;
      entityType: string;
      entityId: string;
      targetRealm?: string | null;
    }
  ): Promise<{ external_entity_id: string; metadata?: unknown } | null> {
    const query = knex('tenant_external_entity_mappings')
      .where({
        tenant: params.tenantId,
        integration_type: this.type,
        alga_entity_type: params.entityType,
        alga_entity_id: params.entityId,
      })
      .whereNull('deleted_at')
      .select('external_entity_id', 'metadata');

    // Realm-exact: QBO entity ids are company-local, so a mapping only means
    // anything within its own realm. Legacy realm-less rows are never usable
    // for a remote write — they await backfill or reconciliation.
    if (params.targetRealm) {
      query.andWhere('external_realm_id', params.targetRealm);
    } else {
      query.whereNull('external_realm_id');
    }

    const row = await query.first();
    return row ?? null;
  }

  private async upsertExternalEntityMapping(
    knex: Knex,
    params: {
      tenantId: string;
      entityType: string;
      entityId: string;
      externalEntityId: string;
      targetRealm?: string | null;
      metadata?: Record<string, unknown> | null;
    }
  ): Promise<void> {
    const now = new Date().toISOString();
    await knex('tenant_external_entity_mappings')
      .insert({
        id: knex.raw('gen_random_uuid()'),
        tenant: params.tenantId,
        integration_type: this.type,
        alga_entity_type: params.entityType,
        alga_entity_id: params.entityId,
        external_entity_id: params.externalEntityId,
        external_realm_id: params.targetRealm ?? null,
        sync_status: 'synced',
        last_synced_at: now,
        metadata: params.metadata ?? null,
        created_at: now,
        updated_at: now
      })
      // Matches idx_unique_alga_mapping, which includes the realm expression —
      // the same local entity may be mapped once per realm.
      .onConflict(algaMappingConflictTarget(knex))
      .merge({
        external_entity_id: params.externalEntityId,
        external_realm_id: params.targetRealm ?? null,
        sync_status: 'synced',
        last_synced_at: now,
        metadata: params.metadata ?? null,
        updated_at: now
      });
  }

  private async deliverInvoiceDocument(
    document: AccountingExportDocument,
    qboClient: QboClientService,
    invoiceMappingRepository: KnexInvoiceMappingRepository,
    target: { tenantId: string; realmId: string; trx: Knex.Transaction }
  ): Promise<string> {
    const { tenantId, realmId, trx } = target;
    const payload = document.payload as unknown as InvoiceDocumentPayload;

    // Serialize against a concurrent void before touching the remote document
    // or its mapping: the invoice row is locked FOR UPDATE and confirmed not
    // cancelled. A void that already committed shows its cancelled status here
    // and the export is refused; a void that starts later queues on this same
    // lock until the mapping commits, then re-reads the mapping under its own
    // lock and enqueues the remote void.
    await lockInvoiceForExternalSync(trx, tenantId, document.documentId);

    const mapping = await invoiceMappingRepository.findInvoiceMapping({
      tenantId,
      adapterType: this.type,
      invoiceId: document.documentId,
      targetRealm: realmId
    });

    // Export suppression: a tombstoned (unlinked) mapping must never be
    // re-exported as a brand-new remote document. Unlink is an explicit stop —
    // a later export requires an explicit relink-or-recreate choice.
    if (!mapping) {
      const unlinked = await invoiceMappingRepository.findUnlinkedInvoiceMapping({
        tenantId,
        adapterType: this.type,
        invoiceId: document.documentId,
        targetRealm: realmId
      });
      if (unlinked) {
        throw new AppError(
          'QBO_EXPORT_UNLINKED_DOCUMENT',
          `Invoice ${document.documentId} was unlinked from QuickBooks (external id ${unlinked.externalInvoiceId}). ` +
            'Relink it or explicitly re-create it before exporting — nothing was written to QuickBooks.'
        );
      }
    }

    const mappingMetadata = mapping?.metadata ?? null;
    const existingMetadata = mappingMetadata ?? undefined;
    const qboEntityType = payload.documentType ?? 'Invoice';
    const billEmailCc = payload.invoice.BillEmailCc?.Address ?? null;
    const exportedBillEmailCc = existingMetadata?.exported_bill_email_cc ?? null;
    let response: QboInvoice;

    if (mapping?.externalInvoiceId) {
      // Always read the live SyncToken: the stored one is stale whenever QBO
      // changed out-of-band (which is precisely the drift re-export case) and
      // QBO rejects updates with stale tokens (error 5010).
      let syncToken: string | undefined;
      try {
        const remoteInvoice = await qboClient.read<QboInvoice>(qboEntityType, mapping.externalInvoiceId);
        syncToken = remoteInvoice?.SyncToken !== undefined ? String(remoteInvoice.SyncToken) : undefined;
      } catch {
        // fall back to the stored token below
      }
      if (!syncToken) {
        const stored = existingMetadata?.sync_token ?? existingMetadata?.syncToken;
        syncToken = stored != null ? String(stored) : undefined;
      }

      if (!syncToken) {
        throw new Error(`QuickBooks adapter: missing SyncToken for invoice ${document.documentId}`);
      }

      const updatePayload = {
        ...payload.invoice,
        // A sparse update keeps what it is not told about, so copies we once sent are cleared by name.
        ...(exportedBillEmailCc && !billEmailCc ? { BillEmailCc: { Address: '' } } : {}),
        Id: mapping.externalInvoiceId,
        SyncToken: syncToken as string,
        sparse: true
      } as { [key: string]: any; Id: string; SyncToken: string };

      response = await qboClient.update<QboInvoice>(qboEntityType, updatePayload);
    } else {
      response = await qboClient.create<QboInvoice>(qboEntityType, payload.invoice);
    }

    // Build charge-to-QBO-line mapping from response
    // QBO returns lines in same order as sent, filter to SalesItemLineDetail only
    const qboSalesLines = (response.Line ?? [])
      .filter((line: QboInvoiceLine) => line.DetailType === 'SalesItemLineDetail');
    const chargeLineMappings: Array<{ chargeId: string; parentChargeId: string; allocationDetailId?: string; qboLineId: string }> = [];
    for (let i = 0; i < payload.chargeIds.length && i < qboSalesLines.length; i++) {
      const qboLineId = qboSalesLines[i].Id;
      if (qboLineId) {
        chargeLineMappings.push({
          chargeId: payload.chargeIds[i],
          parentChargeId: payload.chargeLineage[i]?.parentChargeId ?? payload.chargeIds[i],
          allocationDetailId: payload.chargeLineage[i]?.allocationDetailId,
          qboLineId
        });
      }
    }

    const metadata = {
      ...(existingMetadata ?? {}),
      sync_token: response.SyncToken ?? existingMetadata?.sync_token ?? null,
      last_exported_at: new Date().toISOString(),
      // Drift baseline: what we believe the document looks like in QBO.
      exported_total: typeof response.TotalAmt === 'number' ? response.TotalAmt : (existingMetadata?.exported_total ?? null),
      doc_number: response.DocNumber ?? existingMetadata?.doc_number ?? null,
      ...(billEmailCc || exportedBillEmailCc ? { exported_bill_email_cc: billEmailCc } : {}),
      chargeLineMappings, // Store mapping for tax import
      external_entity_type: qboEntityType
    };

    const externalRef = response.Id;
    if (!externalRef) {
      throw new Error('QuickBooks adapter: QBO response missing Invoice Id');
    }

    await invoiceMappingRepository.upsertInvoiceMapping({
      tenantId,
      adapterType: this.type,
      invoiceId: document.documentId,
      externalInvoiceId: externalRef,
      targetRealm: realmId,
      metadata
    });

    return externalRef;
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
        'payment_term_id', 'payment_term_name', 'payment_term_rule', 'payment_term_source', 'due_date_overridden',
        'total_amount',
        'client_id',
        'currency_code',
        'exchange_rate_basis_points',
        'invoice_type',
        'billing_profile_id',
        'tax_source',
        'tax_provider'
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
        'is_taxable',
        'is_discount',
        'tax_region',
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
  ): Promise<{ clients: Map<string, DbClient>; mappings: Map<string, MappingRow>; recipientEmails?: Map<string, string | null>; copyEmails?: Map<string, string[]> }> {
    const clientIds = new Set<string>();
    // Profiles the invoices in this batch bill for. A sub-customer mapping is
    // keyed on the profile, not the client (F121).
    const profileIds = new Set<string>();

    for (const invoice of invoices.values()) {
      if (invoice.client_id) {
        clientIds.add(invoice.client_id);
      }
      if (invoice.billing_profile_id) {
        profileIds.add(invoice.billing_profile_id);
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
      .select('client_id', 'client_name', 'billing_email', 'payment_terms')
      .whereIn('client_id', Array.from(clientIds));

    // The customer's email is the address its invoices are emailed to (billing
    // contact, billing email, billing/default location), not the raw column;
    // a sub-customer's is resolved per invoice through its billing profile.
    for (const client of clients) {
      client.billing_email = await resolveClientExportEmail(knex, tenantId, client.client_id);
    }
    const clientMap = new Map(clients.map((client) => [client.client_id, client]));
    const addressedInvoices = Array.from(invoices.values()).filter(
      (invoice): invoice is DbInvoice & { client_id: string } => Boolean(invoice.client_id),
    );
    const recipientEmails = await resolveExportRecipientEmails(knex, tenantId, addressedInvoices);
    const copyEmails = await resolveExportCopyEmails(knex, tenantId, addressedInvoices, recipientEmails);

    const mappingRows = await tenantDb(knex, tenantId).table<MappingRowRaw>('tenant_external_entity_mappings')
      .select('*')
      .where('integration_type', this.type)
      // Profile-level rows sit in the same table under a second entity type
      // (F116). Loading both here keeps the export a single query rather than
      // a per-invoice lookup.
      .whereIn('alga_entity_type', [CLIENT_ENTITY_TYPE, BILLING_PROFILE_ENTITY_TYPE])
      .whereIn('alga_entity_id', [...clientIds, ...profileIds])
      .whereNull('deleted_at')
      .modify((qb) => {
        // Realm-exact: a customer/profile mapping from another realm (or a
        // legacy realm-less row) must not select the QBO customer this batch
        // exports against.
        if (context.batch.target_realm) {
          qb.andWhere('external_realm_id', context.batch.target_realm);
        } else {
          qb.andWhere((builder) => builder.whereNull('external_realm_id'));
        }
      });

    const mappingMap = new Map<string, MappingRow>();
    mappingRows.forEach((row: MappingRowRaw) => {
      const normalized = normalizeMapping(row);
      mappingMap.set(normalized.alga_entity_id, normalized);
    });

    return { clients: clientMap, mappings: mappingMap, recipientEmails, copyEmails };
  }

  /**
   * Fetch invoice data including tax amounts from QuickBooks Online.
   * Used to import externally calculated tax back into AlgaPSA.
   */
  async fetchExternalInvoice(
    externalInvoiceRef: string,
    targetRealm?: string
  ): Promise<ExternalInvoiceFetchResult> {
    try {
      const { knex, tenant } = await createTenantKnex();
      if (!tenant) {
        throw new AppError('QBO_TENANT_REQUIRED', 'Unable to determine tenant from context');
      }
      const tenantId = tenant;

      if (!targetRealm) {
        return {
          success: false,
          error: 'QuickBooks adapter requires targetRealm to fetch invoices'
        };
      }

      const qboClient = await QboClientService.create(tenantId, targetRealm);
      const qboInvoice = await qboClient.read<QboInvoice>('Invoice', externalInvoiceRef);

      if (!qboInvoice) {
        return {
          success: false,
          error: `Invoice ${externalInvoiceRef} not found in QuickBooks`
        };
      }

      // Look up charge-to-line mapping from invoice metadata
      // This was stored during export to enable robust matching
      const mappingRow = await tenantDb(knex, tenantId).table<MappingRowRaw>('tenant_external_entity_mappings')
        .where({
          integration_type: this.type,
          alga_entity_type: 'invoice',
          external_entity_id: externalInvoiceRef,
          // QBO ids are company-local: the same Invoice id can exist in two
          // realms, so the metadata lookup must be scoped to the realm the
          // invoice was fetched from.
          external_realm_id: targetRealm
        })
        .first();

      const chargeLineMappings: Array<{ chargeId: string; parentChargeId?: string; allocationDetailId?: string; qboLineId: string }> =
        (mappingRow?.metadata as any)?.chargeLineMappings ?? [];

      // Discounts and credits are not part of the positive-charge tax basis
      // used by the invoice pipeline. QBO's invoice tax total must be allocated
      // across the eligible charge lines without letting a negative discount
      // line dilute that basis.
      const discountChargeIds = mappingRow?.alga_entity_id
        ? new Set<string>((await tenantDb(knex, tenantId).table('invoice_charges')
            .where({ invoice_id: mappingRow.alga_entity_id, is_discount: true })
            .pluck('item_id')) as string[])
        : new Set<string>();

      // Keep provider split identity and original invoice parent identity together.
      const qboLineToCharge = new Map<string, { chargeId: string; parentChargeId?: string; allocationDetailId?: string }>();
      for (const mapping of chargeLineMappings) {
        qboLineToCharge.set(mapping.qboLineId, mapping);
      }

      // Calculate total tax from QBO invoice
      const qboInvoiceCurrency = qboInvoice.CurrencyRef?.value ?? 'USD';
      const totalTax = toMinorUnits(qboInvoice.TxnTaxDetail?.TotalTax ?? 0, 'en-US', qboInvoiceCurrency);
      const totalAmount = toMinorUnits(qboInvoice.TotalAmt ?? 0, 'en-US', qboInvoiceCurrency);

      // Extract line items with their amounts for proportional tax distribution
      const lineItems: Array<{
        lineId: string;
        parentChargeId?: string;
        allocationDetailId?: string;
        externalLineId?: string;
        amount: number;
        taxCode?: string;
        isDiscount: boolean;
      }> = [];
      let lineIndex = 0;

      for (const line of qboInvoice.Line ?? []) {
        if (line.DetailType === 'SalesItemLineDetail' && line.SalesItemLineDetail) {
          const detail = line.SalesItemLineDetail;
          // QBO line Amount is the line total before tax
          const lineAmount = toMinorUnits(line.Amount ?? 0, 'en-US', qboInvoiceCurrency);
          const qboLineId = line.Id ?? undefined;

          // Use stored charge ID if available, otherwise fall back to positional index
          const chargeMapping = qboLineId ? qboLineToCharge.get(qboLineId) : undefined;
          const lineId = chargeMapping?.chargeId ?? `line-${lineIndex}`;

          lineItems.push({
            lineId,
            parentChargeId: chargeMapping?.parentChargeId,
            allocationDetailId: chargeMapping?.allocationDetailId,
            externalLineId: qboLineId,
            amount: lineAmount,
            taxCode: detail.TaxCodeRef?.value,
            isDiscount: Boolean(
              (chargeMapping?.parentChargeId && discountChargeIds.has(chargeMapping.parentChargeId)) ||
              (chargeMapping?.chargeId && discountChargeIds.has(chargeMapping.chargeId))
            ),
          });
          lineIndex++;
        }
      }

      // Discounts and credits keep their provider identity but receive no tax
      // share. The invoice pipeline taxes its eligible positive-charge base.
      const taxableLineItems = lineItems.filter(item => !item.isDiscount);
      // QuickBooks taxes the discounted base, so the invoice tax total must be
      // spread by each line's post-discount base, not its gross amount. The
      // same allocation Alga uses when it is the tax authority is applied to
      // the stored discount rows; lines it cannot attribute fall back to gross.
      const spreadWeightByLine = new Map<string, number>();
      if (mappingRow?.alga_entity_id && lineItems.some(item => item.isDiscount)) {
        const chargeRows = (await tenantDb(knex, tenantId).table('invoice_charges')
          .where({ invoice_id: mappingRow.alga_entity_id })
          .select(
            'item_id', 'net_amount', 'is_discount', 'is_taxable', 'manual_line_metadata',
            'adjustment_source_kind', 'applies_to_item_id', 'applies_to_service_id', 'is_manual', 'service_id', 'tax_region'
          )) as Array<Record<string, any>>;
        const pools: DiscountPool[] = [];
        for (const row of chargeRows) {
          if (row.is_discount) {
            const pool = discountPoolFromInvoiceRow(row as any);
            if (pool) pools.push(pool);
          }
        }
        if (pools.length > 0) {
          const exemptCharges = new Set(chargeRows.filter(r => r.is_taxable === false).map(r => String(r.item_id)));
          const entities = taxableLineItems.map(item => {
            const ownerId = item.parentChargeId ?? item.lineId;
            return {
              id: item.lineId,
              itemId: ownerId,
              amount: Math.max(0, item.amount),
              region: 'qbo',
              taxable: !exemptCharges.has(ownerId)
            };
          });
          const allocation = allocateDiscountsBeforeTax({ entities, pools });
          for (const entity of entities) {
            spreadWeightByLine.set(entity.id, allocation.taxableAmountById.get(entity.id) ?? entity.amount);
          }
        }
      }
      const weightOf = (item: { lineId: string; amount: number }) =>
        spreadWeightByLine.has(item.lineId) ? spreadWeightByLine.get(item.lineId)! : item.amount;
      let subtotal = taxableLineItems.reduce((sum, item) => sum + weightOf(item), 0);
      if (subtotal <= 0) {
        // Every taxable base was discounted away; keep the gross spread so the
        // external total stays attributed rather than dropped.
        spreadWeightByLine.clear();
        subtotal = taxableLineItems.reduce((sum, item) => sum + item.amount, 0);
      }
      const lastTaxableLineIndex = lineItems.reduce((last, item, index) => item.isDiscount ? last : index, -1);

      // Distribute tax proportionally across lines based on line amounts
      // Using documented rounding algorithm from docs/tax_calculation_allocation.md:
      // - Use Math.floor() for each line's proportional share
      // - Assign remainder to the LAST item to ensure sum equals total
      const charges: ExternalInvoiceChargeTax[] = lineItems.map((item, index) => {
        let taxAmount = 0;

        if (!item.isDiscount && subtotal > 0 && totalTax > 0) {
          // Proportional distribution: itemTax = floor((itemNetAmount / totalRegionalNet) * totalGroupTax)
          taxAmount = Math.floor((weightOf(item) / subtotal) * totalTax);
        }

        // Calculate effective tax rate for this line
        // Percentage (dimensionless ratio × 100), not a currency minor-unit conversion.
        const effectiveRate = item.amount > 0 ? (taxAmount / item.amount) * 100 : undefined;

        return {
          lineId: item.lineId,
          parentChargeId: item.parentChargeId,
          allocationDetailId: item.allocationDetailId,
          externalLineId: item.externalLineId,
          taxAmount,
          taxCode: item.taxCode,
          taxRate: effectiveRate
        };
      });

      // Handle rounding - assign remainder to the LAST item (per documented algorithm)
      if (charges.length > 0 && totalTax > 0) {
        const distributedTax = charges.reduce((sum, c) => sum + c.taxAmount, 0);
        const roundingDiff = totalTax - distributedTax;
        if (roundingDiff !== 0) {
          // Apply rounding difference to the last eligible charge, never to a
          // discount or credit row.
          if (lastTaxableLineIndex >= 0) charges[lastTaxableLineIndex].taxAmount += roundingDiff;
        }
      }

      // Extract tax component breakdown from TxnTaxDetail.TaxLine[]
      // QBO provides this at the invoice level (not per-line like Xero)
      const taxLines = qboInvoice.TxnTaxDetail?.TaxLine ?? [];
      const invoiceTaxComponents: ExternalTaxComponent[] = taxLines
        .filter(line => line.TaxLineDetailType === 'TaxLineDetail' || line.Amount !== undefined)
        .map(line => ({
          name: line.TaxRateRef?.name ?? line.TaxRateRef?.value ?? 'Tax',
          rate: line.TaxPercent ?? 0,
          amount: toMinorUnits(line.Amount ?? 0, 'en-US', qboInvoiceCurrency)
        }));

      // If we have tax components, distribute them proportionally to line items
      // Using documented rounding algorithm: floor + remainder to last item
      if (invoiceTaxComponents.length > 0 && charges.length > 0) {
        // For each tax component, distribute to charges proportionally
        for (const component of invoiceTaxComponents) {
          let distributedComponentTax = 0;

          for (let i = 0; i < charges.length; i++) {
            const charge = charges[i];
            if (!charge.taxComponents) {
              charge.taxComponents = [];
            }

            if (!lineItems[i].isDiscount && subtotal > 0 && charge.taxAmount > 0) {
              const isLastCharge = i === lastTaxableLineIndex;
              let componentAmount: number;

              if (isLastCharge) {
                // Last item gets the remainder
                componentAmount = component.amount - distributedComponentTax;
              } else {
                // Use floor for all but the last
                const proportion = charge.taxAmount / totalTax;
                componentAmount = Math.floor(component.amount * proportion);
                distributedComponentTax += componentAmount;
              }

              charge.taxComponents.push({
                name: component.name,
                rate: component.rate,
                amount: componentAmount
              });
            }
          }
        }
      }

      const externalInvoice: ExternalInvoiceData = {
        externalInvoiceId: qboInvoice.Id ?? externalInvoiceRef,
        externalInvoiceRef: qboInvoice.DocNumber ?? undefined,
        status: 'synced', // QBO invoice was fetched successfully
        totalTax,
        totalAmount,
        currency: qboInvoice.CurrencyRef?.value,
        charges,
        metadata: {
          syncToken: qboInvoice.SyncToken,
          txnDate: qboInvoice.TxnDate,
          dueDate: qboInvoice.DueDate,
          customerId: qboInvoice.CustomerRef?.value,
          // Include invoice-level tax components for reference
          taxComponents: invoiceTaxComponents.length > 0 ? invoiceTaxComponents : undefined,
          txnTaxCodeRef: qboInvoice.TxnTaxDetail?.TxnTaxCodeRef?.value
        }
      };

      return {
        success: true,
        invoice: externalInvoice
      };
    } catch (error: any) {
      logger.error('QuickBooks adapter: failed to fetch external invoice', {
        externalInvoiceRef,
        targetRealm,
        error: error.message
      });
      return {
        success: false,
        error: error.message ?? 'Failed to fetch invoice from QuickBooks'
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
        // We need to correlate back to the invoice ID
        // The lineId format should help us map back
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

    logger.info('QuickBooks adapter: created pending tax import records', {
      count: pendingRecords.length,
      batchId: context.batch.batch_id
    });

    return pendingRecords;
  }

  /**
   * Helper to get tenant ID from knex context
   */
  private async getTenantFromContext(knex: Knex): Promise<string> {
    // The tenant is typically set in the knex context via RLS
    // This is a workaround to extract it
    const result = await knex.raw('SELECT current_setting(\'app.current_tenant\', true) as tenant');
    const tenant = result.rows?.[0]?.tenant;
    if (!tenant) {
      throw new Error('QuickBooks adapter: unable to determine tenant from context');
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

function escapeQboString(value: string): string {
  return value.replace(/'/g, "''");
}

function formatDate(value?: string | Date | null): string | undefined {
  if (!value) return undefined;
  const date = typeof value === 'string' ? new Date(value) : value;
  if (Number.isNaN(date.getTime())) {
    return undefined;
  }
  return date.toISOString().split('T')[0];
}

function basisPointsToRate(bps: number): number {
  return Math.round(bps) / 10_000;
}

function parseMetadata(input: unknown): Record<string, any> | undefined {
  if (!input) {
    return undefined;
  }
  if (typeof input === 'string') {
    try {
      return JSON.parse(input);
    } catch (error) {
      logger.warn('QuickBooks adapter: failed to parse mapping metadata string', { error });
      return undefined;
    }
  }
  if (typeof input === 'object') {
    return input as Record<string, any>;
  }
  return undefined;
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

export function normalizeQboChange(change: AccountingExternalChange): AccountingExternalChange {
  const payload = change.payload as Record<string, any> | undefined;

  if (change.entityType === 'Payment') {
    return { ...change, normalized: normalizeQboPayment(payload, change.externalId) };
  }

  if (change.entityType === 'Invoice' || change.entityType === 'CreditMemo') {
    return { ...change, normalized: normalizeQboDocument(payload) };
  }

  // Customers/refunds keep their raw payload; the customer applier is QBO-only
  // and refunds are counted, not applied.
  return change;
}

function normalizeQboPayment(
  payload: Record<string, any> | undefined,
  externalId: string
): NormalizedExternalPaymentPayload {
  const lines = Array.isArray(payload?.Line) ? (payload!.Line as any[]) : [];
  const allocations: NormalizedExternalPaymentPayload['allocations'] = [];
  let isCreditApplication = false;
  const currency =
    typeof payload?.CurrencyRef?.value === 'string' ? String(payload.CurrencyRef.value) : undefined;
  const paymentCurrency = currency ?? 'USD';

  for (const line of lines) {
    const linkedTxns = Array.isArray(line?.LinkedTxn) ? line.LinkedTxn : [];
    if (linkedTxns.some((txn: any) => txn?.TxnType === 'CreditMemo')) {
      isCreditApplication = true;
    }
    const invoiceTxn = linkedTxns.find((txn: any) => txn?.TxnType === 'Invoice' && txn?.TxnId);
    const amountCents = toMinorUnits(Number(line?.Amount), 'en-US', paymentCurrency);
    if (invoiceTxn && Number.isFinite(amountCents) && amountCents > 0) {
      const externalInvoiceNumber =
        typeof invoiceTxn.TxnNum === 'string' && invoiceTxn.TxnNum.trim().length > 0
          ? invoiceTxn.TxnNum.trim()
          : null;
      allocations.push({
        externalInvoiceId: String(invoiceTxn.TxnId),
        ...(externalInvoiceNumber ? { externalInvoiceNumber } : {}),
        amountCents
      });
    }
  }

  const ref = payload?.PaymentRefNum;
  const reference = typeof ref === 'string' && ref.trim().length > 0 ? ref.trim() : externalId;
  const txnDate = typeof payload?.TxnDate === 'string' ? payload.TxnDate : undefined;
  const customerExternalId =
    payload?.CustomerRef?.value !== undefined && payload?.CustomerRef?.value !== null
      ? String(payload.CustomerRef.value)
      : null;
  const customerName =
    typeof payload?.CustomerRef?.name === 'string' && payload.CustomerRef.name.trim().length > 0
      ? payload.CustomerRef.name.trim()
      : null;
  const totalCents = Number.isFinite(Number(payload?.TotalAmt))
    ? toMinorUnits(Number(payload?.TotalAmt), 'en-US', paymentCurrency)
    : undefined;
  const unappliedCents = Number.isFinite(Number(payload?.UnappliedAmt))
    ? toMinorUnits(Number(payload?.UnappliedAmt), 'en-US', paymentCurrency)
    : undefined;

  return {
    reference,
    currency,
    txnDate,
    customerExternalId,
    customerName,
    totalCents,
    unappliedCents,
    allocations,
    isCreditApplication,
    providerMetadata: {
      qbo_payment_kind: isCreditApplication ? 'credit_application' : 'payment',
      ...(txnDate ? { qbo_txn_date: txnDate } : {})
    }
  };
}

function normalizeQboDocument(payload: Record<string, any> | undefined): NormalizedExternalDocumentPayload {
  const totalAmount = Number.isFinite(Number(payload?.TotalAmt)) ? Number(payload?.TotalAmt) : null;
  const docNumber = payload?.DocNumber !== undefined && payload?.DocNumber !== null ? String(payload.DocNumber) : null;
  const isVoided =
    totalAmount === 0 &&
    typeof payload?.PrivateNote === 'string' &&
    /voided/i.test(String(payload?.PrivateNote));

  return { totalAmount, docNumber, isVoided };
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
