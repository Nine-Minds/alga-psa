import { findAdjustmentCreditNotes } from './accountingSync/adjustmentDocumentExportGuard';
import { expandAccountingExportCharges } from './accountingExportChargeExpansion';
import { createTenantKnex, tenantDb } from '@alga-psa/db';
import { AccountingExportRepository } from '../repositories/accountingExportRepository';
import { AccountingMappingResolver, type MappingResolution } from './accountingMappingResolver';
import { getAccountingSyncSettings } from './accountingSync/accountingSyncSettings';
import type {
  AccountingExportAdapter,
  AccountingExportLine,
  AccountingExportServicePeriodSource
} from '@alga-psa/types';
import { normalizeAccountingExportCalendarDate } from './accountingExportDateUtils';
import {
  normalizeAndSortAccountingExportRecurringPeriods,
  projectAccountingExportRecurringPeriods,
  type AccountingExportRecurringPeriodInput
} from './accountingExportServicePeriods';
import {
  AUTOMATIC_DISCOUNT_MAPPING_ID,
  DISCOUNT_MAPPING_ENTITY_TYPE,
  PROVIDER_TAX_MAPPING_ENTITY_TYPE,
  PROVIDER_TAX_MAPPING_ID
} from '@alga-psa/types';
import { isTaxProviderInvoice } from '@alga-psa/shared/billingClients/taxProvider/invoiceTaxPending';

/** Adapter lookup for provider-specific rules; AccountingAdapterRegistry satisfies it. */
export type AccountingExportAdapterLookup = {
  get(adapterType: string): AccountingExportAdapter | undefined;
};

function readExternalDisplayName(metadata: unknown): string | null {
  if (!metadata || typeof metadata !== 'object') return null;
  const value = (metadata as Record<string, unknown>).externalDisplayName;
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function safeString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function formatXeroTaxRegionLabel(regionCode: string, regionName?: string | null): string {
  const code = regionCode.trim();
  const name = regionName?.trim() ?? '';
  if (name && name !== code) {
    return `${name} (${code})`;
  }
  return code;
}

type ChargeProjection = {
  tenant: string;
  item_id: string;
  invoice_id?: string | null;
  service_id?: string | null;
  tax_region?: string | null;
  net_amount?: number | string | null;
  tax_amount?: number | string | null;
  description?: string | null;
  is_discount?: boolean | null;
  is_taxable?: boolean | null;
  tax_treatment?: 'taxable' | 'non_taxable' | null;
  external_tax_code?: string | null;
};

type ChargeDetailProjection = {
  tenant: string;
  item_id: string;
  service_period_start?: string | Date | null;
  service_period_end?: string | Date | null;
  billing_timing?: 'arrears' | 'advance' | null;
};

type NormalizedRecurringPeriod = {
  service_period_start: string | null;
  service_period_end: string | null;
  billing_timing: 'arrears' | 'advance' | null;
};

type InvoiceProjection = {
  tenant: string;
  invoice_id: string;
  invoice_number?: string | null;
  client_id?: string | null;
  tax_source?: string | null;
  tax_provider?: string | null;
  invoice_type?: string | null;
};

type ClientProjection = {
  tenant: string;
  client_id: string;
  client_name?: string | null;
  region_code?: string | null;
};

type TaxRegionProjection = {
  tenant: string;
  region_code: string;
  region_name?: string | null;
};

type ServiceProjection = {
  tenant: string;
  service_id: string;
  service_name: string;
  item_kind?: string | null;
};

function buildLineServicePeriodMetadata(
  line: Pick<AccountingExportLine, 'service_period_start' | 'service_period_end'>
): Record<string, string> | null {
  const metadata: Record<string, string> = {};

  if (line.service_period_start) {
    metadata.service_period_start = String(line.service_period_start);
  }
  if (line.service_period_end) {
    metadata.service_period_end = String(line.service_period_end);
  }

  return Object.keys(metadata).length > 0 ? metadata : null;
}

function mergeErrorMetadata(
  line: Pick<AccountingExportLine, 'service_period_start' | 'service_period_end'> | null | undefined,
  metadata?: Record<string, unknown> | null
): Record<string, unknown> | null {
  const lineMetadata = line ? buildLineServicePeriodMetadata(line) : null;
  if (!lineMetadata && !metadata) {
    return null;
  }

  return {
    ...(metadata ?? {}),
    ...(lineMetadata ?? {})
  };
}

export class AccountingExportValidation {
  static async ensureMappingsForBatch(batchId: string, adapters?: AccountingExportAdapterLookup, options: { preserveBatchStatus?: boolean } = {}): Promise<void> {
    const repo = await AccountingExportRepository.create();
    const batch = await repo.getBatch(batchId);
    if (!batch) {
      throw new Error(`Export batch ${batchId} not found`);
    }

    const tenant = batch.tenant;
    if (!tenant) {
      throw new Error(`Export batch ${batchId} is missing tenant context`);
    }

    let lines = await repo.listLines(batchId);
    const { knex } = await createTenantKnex();
    const db = tenantDb(knex, tenant);
    const validationTimestamp = new Date().toISOString();

    // Clear prior unresolved validation errors so each validation run reflects current mappings.
    await db.table('accounting_export_errors')
      .where({
        batch_id: batchId,
        resolution_state: 'open'
      })
      .update({
        resolution_state: 'resolved',
        resolved_at: validationTimestamp
      });

    if (batch.export_type === 'vendor_bill') {
      if (!batch.tenant) {
        throw new Error(`Export batch ${batchId} is missing tenant context`);
      }
      if (batch.adapter_type === 'quickbooks_online') {
        const firstLine = lines[0] ?? null;
        if (!batch.target_realm && firstLine) {
          await repo.addError({
            batch_id: batchId,
            line_id: firstLine.line_id,
            code: 'missing_target_realm',
            message: 'Connect QuickBooks Online before exporting vendor bills.',
            metadata: mergeErrorMetadata(firstLine)
          });
        }

        const settings = await getAccountingSyncSettings(knex, batch.tenant);
        if (!settings.defaultExpenseAccountRef && firstLine) {
          await repo.addError({
            batch_id: batchId,
            line_id: firstLine.line_id,
            code: 'missing_default_expense_account',
            message: 'Set a default QuickBooks expense account before exporting vendor bills.',
            metadata: mergeErrorMetadata(firstLine)
          });
        }
      }

      const errors = await repo.listErrors(batchId);
      const openErrors = errors.filter((item) => item.resolution_state === 'open');
      if (!options.preserveBatchStatus) {
        await repo.updateBatchStatus(batchId, { status: openErrors.length === 0 ? 'ready' : 'needs_attention' });
      }
      return;
    }

    const resolver = await AccountingMappingResolver.create();
    const adapterType = batch.adapter_type;
    const isQuickBooksDesktop = adapterType === 'quickbooks_desktop';
    // Desktop invoice lines must name an item (see QuickBooksDesktopAdapter), so a
    // Desktop service/discount mapping without one blocks the batch like a
    // missing mapping does, and the export prompt fills the item in.
    const lacksDesktopItem = (mapping: MappingResolution | null): boolean => {
      if (!isQuickBooksDesktop || !mapping) return false;
      const item = mapping.metadata?.qbdItem;
      return typeof item !== 'string' || item.trim().length === 0;
    };
    const desktopMappingRef = (mapping: MappingResolution | null): Record<string, unknown> =>
      isQuickBooksDesktop && mapping
        ? { desktop_account: mapping.external_entity_id, desktop_mapping_source: mapping.source }
        : {};
    const isQuickBooks = adapterType === 'quickbooks_online' || adapterType === 'quickbooks_csv';
    // Company sync and mapping resolution stay period-agnostic. Export validation is the first
    // accounting seam that should care about recurring timing, and it must use canonical
    // export-line service periods rather than invoice-header billing dates.

    const chargeIds = new Set<string>();
    const invoiceIds = new Set<string>();
    const firstLineByInvoice = new Map<string, string>();
    const lineById = new Map<string, AccountingExportLine>();

    for (const line of lines) {
      lineById.set(line.line_id, line);
      if (line.document_line_id) {
        chargeIds.add(line.document_line_id);
      }
      if (line.document_id) {
        invoiceIds.add(line.document_id);
        if (!firstLineByInvoice.has(line.document_id)) {
          firstLineByInvoice.set(line.document_id, line.line_id);
        }
      }
    }

    const charges =
      chargeIds.size > 0
        ? await db.table<ChargeProjection>('invoice_charges')
            .select(
              'item_id',
              'invoice_id',
              'service_id',
              'tax_region',
              'net_amount',
              'description',
              'is_discount',
              'is_manual',
              'tax_amount',
              'is_taxable',
              'tax_treatment',
              'external_tax_code'
            )
            .whereIn('item_id', Array.from(chargeIds))
        : [];

    // Validate persisted Xero amounts before fixed-parent expansion. Expansion
    // needs a real parent amount to reconcile its allocations; a null amount
    // must remain a line-level readiness error and must never reach the adapter.
    const rawChargeById = new Map(charges.map((charge) => [charge.item_id, charge]));
    const missingNetAmountLineIds = new Set<string>();
    if (adapterType === 'xero') {
      for (const line of lines) {
        if (!line.document_line_id) continue;
        const charge = rawChargeById.get(line.document_line_id);
        if (!charge || (charge.net_amount !== null && charge.net_amount !== undefined)) continue;
        await repo.addError({
          batch_id: batchId,
          line_id: line.line_id,
          code: 'missing_net_amount',
          message: `Charge ${line.document_line_id} is missing its net amount. Repair the invoice, then cancel and recreate this export batch.`,
          metadata: mergeErrorMetadata(line, { invoice_charge_id: line.document_line_id })
        });
        missingNetAmountLineIds.add(line.line_id);
      }
    }

    const expanded = await expandAccountingExportCharges(knex, tenant, new Map(charges.map((charge) => [charge.item_id, charge])), lines);
    const chargesById = expanded.charges;
    lines = expanded.lines;
    const chargeDetailRows =
      chargeIds.size > 0
        ? await db.table<ChargeDetailProjection>('invoice_charge_details')
            .select('item_id', 'service_period_start', 'service_period_end', 'billing_timing')
            .whereIn('item_id', Array.from(chargeIds))
            .orderBy('service_period_start', 'asc')
        : [];
    const detailRowsByChargeId = new Map<string, Array<(typeof chargeDetailRows)[number]>>();
    for (const detailRow of chargeDetailRows) {
      const existing = detailRowsByChargeId.get(detailRow.item_id) ?? [];
      existing.push(detailRow);
      detailRowsByChargeId.set(detailRow.item_id, existing);
    }
    const canonicalPeriodsByChargeId = new Map<string, NormalizedRecurringPeriod[]>();
    for (const [itemId, detailRows] of detailRowsByChargeId) {
      const projected = projectAccountingExportRecurringPeriods(detailRows);
      if (projected.length > 0) {
        canonicalPeriodsByChargeId.set(itemId, projected);
      }
    }

    const invoiceRows =
      invoiceIds.size > 0
        ? await db.table<InvoiceProjection>('invoices')
            .select('invoice_id', 'invoice_number', 'client_id', 'tax_source', 'tax_provider', 'invoice_type')
            .whereIn('invoice_id', Array.from(invoiceIds))
        : [];
    const adjustmentCreditNotes = await findAdjustmentCreditNotes(
      knex, tenant, invoiceRows.filter(invoice => invoice.invoice_type === 'credit_note').map(invoice => invoice.invoice_id)
    );
    for (const invoiceId of adjustmentCreditNotes) {
      const lineId = firstLineByInvoice.get(invoiceId);
      if (lineId) {
        await repo.addError({
          batch_id: batchId,
          line_id: lineId,
          code: 'adjustment_credit_note_not_exportable',
          message: 'AlgaPay adjustment credit notes are excluded from document export.',
        });
      }
    }
    // Keep blocked documents out of adapter tax checks as well as delivery.
    lines = lines.filter(line => !line.document_id || !adjustmentCreditNotes.has(line.document_id));
    const invoices = invoiceRows.filter(invoice => !adjustmentCreditNotes.has(invoice.invoice_id));
    const invoiceById = new Map(invoices.map((row) => [row.invoice_id, row]));
    const clientIds = new Set<string>();
    if (isQuickBooks || isQuickBooksDesktop || adapterType === 'xero') {
      for (const invoice of invoices) {
        if (invoice.client_id) {
          clientIds.add(invoice.client_id);
        }
      }
    }

    // Prepayments are excluded from QBO export. Emit an error per invoice so the
    // batch UI surfaces a clear, actionable message before attempting delivery.
    if (adapterType === 'quickbooks_online') {
      for (const invoice of invoices) {
        if (invoice.invoice_type === 'prepayment') {
          const lineId = firstLineByInvoice.get(invoice.invoice_id);
          const line = lineId ? lineById.get(lineId) : null;
          if (lineId) {
            await repo.addError({
              batch_id: batchId,
              line_id: lineId,
              code: 'prepayment_not_exportable',
              message: 'Prepayment invoices are not exported to accounting systems.',
              metadata: mergeErrorMetadata(line, { invoice_id: invoice.invoice_id })
            });
          }
        }
      }
    }

    const clients =
      clientIds.size > 0
        ? await db.table<ClientProjection>('clients')
            .select('client_id', 'client_name', 'region_code')
            .whereIn('client_id', Array.from(clientIds))
        : [];
    const clientsById = new Map(clients.map((row) => [row.client_id, row]));

    const taxRegionNameByCode = new Map<string, string>();
    if (adapterType === 'xero') {
      const candidateTaxRegions = new Set<string>();
      for (const charge of chargesById.values()) {
        const region = safeString(charge.tax_region);
        if (region) candidateTaxRegions.add(region);
      }
      for (const client of clients) {
        const region = safeString(client.region_code);
        if (region) candidateTaxRegions.add(region);
      }
      if (candidateTaxRegions.size > 0) {
        const taxRegionRows = await db.table<TaxRegionProjection>('tax_regions')
          .select('region_code', 'region_name')
          .whereIn('region_code', Array.from(candidateTaxRegions));
        for (const row of taxRegionRows) {
          if (row.region_code && row.region_name) {
            taxRegionNameByCode.set(row.region_code, row.region_name);
          }
        }
      }
    }

    // With customer auto-provisioning off (the default), an unmapped customer
    // is a validation failure, not a license for the delivery path to write
    // to the QBO customer list from a background job.
    if (adapterType === 'quickbooks_online' && clientIds.size > 0 && tenant) {
      const syncSettings = await getAccountingSyncSettings(knex, tenant);
      if (!syncSettings.autoProvisionCustomers) {
        const mappedRows = await knex('tenant_external_entity_mappings')
          .where({
            tenant,
            integration_type: 'quickbooks_online',
            alga_entity_type: 'client'
          })
          .whereIn('alga_entity_id', Array.from(clientIds))
          .modify((builder) => {
            // Realm-exact: a mapping in another realm (or a legacy realm-less
            // row) does not make a customer exportable into this batch's
            // realm, so it must not pass validation either.
            const targetRealm = batch.target_realm;
            if (targetRealm) {
              builder.andWhere('external_realm_id', targetRealm);
            } else {
              builder.whereNull('external_realm_id');
            }
          })
          .select('alga_entity_id');
        const mappedClientIds = new Set(mappedRows.map((row: any) => row.alga_entity_id));
        const flaggedClients = new Set<string>();

        for (const invoice of invoices) {
          if (!invoice.client_id || mappedClientIds.has(invoice.client_id) || flaggedClients.has(invoice.client_id)) {
            continue;
          }
          const lineId = firstLineByInvoice.get(invoice.invoice_id);
          const line = lineId ? lineById.get(lineId) : null;
          if (lineId) {
            const clientName = clientsById.get(invoice.client_id)?.client_name ?? invoice.client_id;
            await repo.addError({
              batch_id: batchId,
              line_id: lineId,
              code: 'missing_customer_mapping',
              message: `Customer "${clientName}" is not mapped to a QuickBooks customer. Link or create it from the QuickBooks customer mapping screen, or enable automatic customer creation in sync settings.`,
              metadata: mergeErrorMetadata(line, {
                client_id: invoice.client_id,
                client_name: clientName
              })
            });
            flaggedClients.add(invoice.client_id);
          }
        }
      }
    }

    // QuickBooks Desktop creates any customer name it does not know when it
    // imports an IIF file, so an unmapped client must be decided explicitly
    // (link to an existing customer or create it) rather than guessed.
    if (isQuickBooksDesktop) {
      const flaggedClients = new Set<string>();
      for (const invoice of invoices) {
        if (!invoice.client_id || flaggedClients.has(invoice.client_id)) {
          continue;
        }
        const mapping = await resolver.resolveClientMapping({
          tenantId: tenant,
          adapterType,
          clientId: invoice.client_id,
          targetRealm: batch.target_realm
        });
        flaggedClients.add(invoice.client_id);
        if (mapping) {
          continue;
        }
        const lineId = firstLineByInvoice.get(invoice.invoice_id);
        const line = lineId ? lineById.get(lineId) : null;
        if (lineId) {
          const clientName = clientsById.get(invoice.client_id)?.client_name ?? invoice.client_id;
          await repo.addError({
            batch_id: batchId,
            line_id: lineId,
            code: 'missing_client_mapping',
            message: `No QuickBooks customer mapping for client "${clientName}"`,
            metadata: mergeErrorMetadata(line, {
              client_id: invoice.client_id,
              client_name: clientName,
              alga_entity_type: 'client',
              alga_entity_id: invoice.client_id,
              alga_name: clientName
            })
          });
        }
      }
    }

    const checkedTaxRegions = new Set<string>();
    const missingTaxRegions = new Set<string>();
    const invalidTaxRegions = new Set<string>();
    const taxMappingByRegion = new Map<string, MappingResolution | null>();
    let providerTaxChecked = false;
    let providerTaxMapping: MappingResolution | null = null;
    let providerTaxMissingReported = false;
    let providerTaxInvalidReported = false;
    const missingClientRefs = new Set<string>();
    const checkedServiceMappings = new Set<string>();
    const missingServiceMappings = new Set<string>();
    const serviceMappingByKey = new Map<string, MappingResolution | null>();

    // Asked of the adapter at most once per batch, and only once a tax mapping
    // actually needs judging: the answer can cost a provider round trip.
    let allowedLineTaxCodes: ReadonlySet<string> | null | undefined;
    const getAllowedLineTaxCodes = async (): Promise<ReadonlySet<string> | null> => {
      if (allowedLineTaxCodes === undefined) {
        allowedLineTaxCodes =
          (await adapters?.get(adapterType)?.allowedLineTaxCodes?.(tenant, batch.target_realm)) ?? null;
      }
      return allowedLineTaxCodes;
    };

    const serviceIds = new Set<string>();
    for (const charge of chargesById.values()) {
      if (charge.service_id) {
        serviceIds.add(charge.service_id);
      }
    }

    const services =
      serviceIds.size > 0
        ? await db.table<ServiceProjection>('service_catalog')
            .select('service_id', 'service_name', 'item_kind')
            .whereIn('service_id', Array.from(serviceIds))
        : [];
    const serviceNameById = new Map<string, string>(
      services.map((row) => [row.service_id, row.service_name])
    );
    const serviceKindById = new Map<string, string | null>(
      services.map((row) => [row.service_id, row.item_kind ?? null])
    );

    for (const line of lines) {
      if (missingNetAmountLineIds.has(line.line_id)) continue;
      if (!line.document_line_id) {
        await repo.addError({
          batch_id: batchId,
          line_id: line.line_id,
          code: 'missing_charge_id',
          message: 'Line missing invoice_charge_id',
          metadata: mergeErrorMetadata(line)
        });
        continue;
      }

      const charge = chargesById.get(line.document_line_id);
      if (adapterType === 'xero' && (charge?.net_amount === null || charge?.net_amount === undefined)) {
        await repo.addError({
          batch_id: batchId,
          line_id: line.line_id,
          code: 'missing_net_amount',
          message: `Charge ${line.document_line_id} is missing its net amount. Repair the invoice, then cancel and recreate this export batch.`,
          metadata: mergeErrorMetadata(line, { invoice_charge_id: line.document_line_id })
        });
        continue;
      }
      const isServicelessDiscount = Boolean(charge && !charge.service_id && charge.is_discount);
      if (!charge || (!charge.service_id && !isServicelessDiscount)) {
        await repo.addError({
          batch_id: batchId,
          line_id: line.line_id,
          code: 'missing_service',
          message: `Assign a service to '${charge?.description ?? 'charge'}' on invoice ${line.document_id ?? 'unknown'} (line ${line.line_id}).`,
          metadata: mergeErrorMetadata(line, {
            invoice_charge_id: line.document_line_id,
            invoice_id: line.document_id ?? null,
            description: charge?.description ?? null
          })
        });
        continue;
      }

      const canonicalPeriods = canonicalPeriodsByChargeId.get(lineById.get(line.line_id)?.document_line_id ?? line.document_line_id) ?? [];
      const exportSource = normalizeExportLineServicePeriodSource(line.payload);
      const exportSummaryStart = normalizeIsoString(line.service_period_start);
      const exportSummaryEnd = normalizeIsoString(line.service_period_end);
      const expectedSource: AccountingExportServicePeriodSource =
        canonicalPeriods.length > 0
          ? 'canonical_detail_periods'
          : exportSummaryStart || exportSummaryEnd
            ? 'invoice_header_fallback'
            : 'financial_document_fallback';

      if (canonicalPeriods.length > 0) {
        const exportPeriods = normalizeExportLinePeriods(line.payload);
        const expectedSummaryStart = canonicalPeriods[0]?.service_period_start ?? null;
        const expectedSummaryEnd = canonicalPeriods[canonicalPeriods.length - 1]?.service_period_end ?? null;
        const sourceMismatch = exportSource !== expectedSource;
        const summaryMismatch =
          exportSummaryStart !== expectedSummaryStart || exportSummaryEnd !== expectedSummaryEnd;
        const detailMismatch = !areRecurringPeriodsEqual(exportPeriods, canonicalPeriods);

        if (sourceMismatch || summaryMismatch || detailMismatch) {
          await repo.addError({
            batch_id: batchId,
            line_id: line.line_id,
            code: 'service_period_projection_mismatch',
            message: 'Export line service periods do not match canonical invoice charge details',
            metadata: {
              invoice_charge_id: line.document_line_id,
              expected_summary: {
                service_period_start: expectedSummaryStart,
                service_period_end: expectedSummaryEnd
              },
              actual_summary: {
                service_period_start: exportSummaryStart,
                service_period_end: exportSummaryEnd
              },
              expected_source: expectedSource,
              actual_source: exportSource ?? null,
              expected_detail_periods: canonicalPeriods,
              actual_detail_periods: exportPeriods
            }
          });
          continue;
        }
      } else {
        const exportPeriods = normalizeExportLinePeriods(line.payload);
        const sourceMismatch = exportSource !== expectedSource;
        const detailMismatch = exportPeriods.length > 0;

        if (sourceMismatch || detailMismatch) {
          await repo.addError({
            batch_id: batchId,
            line_id: line.line_id,
            code: 'service_period_projection_mismatch',
            message: 'Historical or financial export lines must not claim canonical recurring detail periods',
            metadata: {
              invoice_charge_id: line.document_line_id,
              expected_source: expectedSource,
              actual_source: exportSource ?? null,
              expected_detail_periods: [],
              actual_detail_periods: exportPeriods,
              actual_summary: {
                service_period_start: exportSummaryStart,
                service_period_end: exportSummaryEnd
              }
            }
          });
          continue;
        }
      }

      const discountMappingKey = `discount:${batch.target_realm ?? 'default'}`;
      if (isServicelessDiscount && !checkedServiceMappings.has(discountMappingKey)) {
        const mapping = await resolver.resolveDiscountMapping({
          tenantId: tenant,
          adapterType,
          targetRealm: batch.target_realm
        });
        const discountLacksItem = Boolean(mapping) && lacksDesktopItem(mapping);
        if (!mapping || discountLacksItem) {
          await repo.addError({
            batch_id: batchId,
            line_id: line.line_id,
            code: 'missing_discount_mapping',
            message: discountLacksItem
              ? 'The QuickBooks Desktop discount mapping has no item name. Set the item on Settings → Integrations → QuickBooks Desktop → Discounts.'
              : 'No mapping for automatic discounts. Map a discount item under Settings → Integrations → Accounting → Discounts.',
            metadata: mergeErrorMetadata(line, {
              invoice_charge_id: line.document_line_id,
              alga_entity_type: DISCOUNT_MAPPING_ENTITY_TYPE,
              alga_entity_id: AUTOMATIC_DISCOUNT_MAPPING_ID,
              alga_name: 'Discount',
              ...desktopMappingRef(mapping)
            })
          });
        }
        checkedServiceMappings.add(discountMappingKey);
      }

      const serviceMappingKey = `${charge.service_id}:${batch.target_realm ?? 'default'}`;
      let resolvedServiceMapping: MappingResolution | null = null;
      if (charge.service_id) {
        if (!checkedServiceMappings.has(serviceMappingKey)) {
          const mapping = await resolver.resolveServiceMapping({
            tenantId: tenant,
            adapterType,
            targetRealm: batch.target_realm,
            serviceId: charge.service_id
          });
          serviceMappingByKey.set(serviceMappingKey, mapping);
          const serviceLacksItem = Boolean(mapping) && lacksDesktopItem(mapping);

          if ((!mapping || serviceLacksItem) && !missingServiceMappings.has(serviceMappingKey)) {
            const serviceName = serviceNameById.get(charge.service_id) ?? null;
            const serviceLabel = serviceName ? `"${serviceName}"` : charge.service_id;
            await repo.addError({
              batch_id: batchId,
              line_id: line.line_id,
              code: 'missing_service_mapping',
              message: serviceLacksItem
                ? `The QuickBooks Desktop mapping for service ${serviceLabel} has no item name`
                : `No mapping for service ${serviceLabel}`,
              metadata: mergeErrorMetadata(line, {
                service_id: charge.service_id,
                service_name: serviceName,
                alga_entity_type: 'service',
                alga_entity_id: charge.service_id,
                alga_name: serviceName,
                item_kind: serviceKindById.get(charge.service_id) ?? null,
                ...desktopMappingRef(mapping)
              })
            });
            missingServiceMappings.add(serviceMappingKey);
          }
          checkedServiceMappings.add(serviceMappingKey);
        }
        resolvedServiceMapping = serviceMappingByKey.get(serviceMappingKey) ?? null;
      }

      const invoice = line.document_id ? invoiceById.get(line.document_id) : undefined;
      const invoiceTaxSource = invoice?.tax_source ?? null;
      const invoiceDelegatesTax =
        invoiceTaxSource === 'external' || invoiceTaxSource === 'pending_external';
      const isProviderInvoice = isTaxProviderInvoice(invoice);

      // Tax-provider invoices carry provider-computed tax and resolve a single
      // provider tax code in XeroAdapter rather than per-region mappings.
      if (adapterType === 'xero' && !(isProviderInvoice && !invoiceDelegatesTax)) {
        const explicitNonTaxable = charge.tax_treatment === 'non_taxable';
        const explicitTaxable = charge.tax_treatment === 'taxable';
        const legacyExempt =
          !explicitTaxable && !explicitNonTaxable && !charge.is_discount && charge.is_taxable === false;
        const isSkippedXeroTaxLine =
          Boolean(charge.is_discount) ||
          explicitNonTaxable ||
          legacyExempt ||
          (!invoiceDelegatesTax && charge.is_taxable === false);

        if (!isSkippedXeroTaxLine) {
          const clientRegionCode = invoice?.client_id
            ? safeString(clientsById.get(invoice.client_id)?.region_code)
            : null;
          const chargeTaxRegion = safeString(charge.tax_region);
          const effectiveRegion = invoiceDelegatesTax
            ? (chargeTaxRegion ?? clientRegionCode ?? null)
            : chargeTaxRegion;

          let taxMapping: MappingResolution | null = null;
          if (effectiveRegion) {
            const cacheKey = `${effectiveRegion}:${batch.target_realm ?? 'default'}`;
            if (!checkedTaxRegions.has(cacheKey)) {
              const resolved = await resolver.resolveTaxCodeMapping({
                tenantId: tenant,
                adapterType: 'xero',
                taxRegionId: effectiveRegion,
                targetRealm: batch.target_realm
              });
              taxMappingByRegion.set(cacheKey, resolved);
              checkedTaxRegions.add(cacheKey);
            }
            taxMapping = taxMappingByRegion.get(cacheKey) ?? null;
          }

          // Match XeroAdapter.transform: pending_external asks Xero to compute tax
          // from scratch, while already-imported external/internal lines honor a
          // confirmed external_tax_code if present.
          const confirmedExternalTaxType =
            invoiceTaxSource === 'pending_external' ? null : safeString(charge.external_tax_code);
          const lineResolution = (line.mapping_resolution ?? {}) as Record<string, unknown>;
          const lineTaxType = safeString(lineResolution.taxType);
          const serviceTaxType = safeString(resolvedServiceMapping?.metadata?.taxType);
          const resolvedTaxType =
            confirmedExternalTaxType ??
            lineTaxType ??
            safeString(taxMapping?.external_entity_id) ??
            serviceTaxType;
          const hasResolvedTaxType =
            invoiceTaxSource === 'pending_external'
              ? Boolean(resolvedTaxType && resolvedTaxType !== 'NONE')
              : Boolean(resolvedTaxType);
          const requiresXeroTaxType = Boolean(effectiveRegion) || invoiceDelegatesTax;

          if (requiresXeroTaxType && !hasResolvedTaxType) {
            const invoiceLabel = invoice?.invoice_number ?? line.document_id ?? 'unknown';
            const lineLabel = charge.description?.trim() || charge.item_id;
            const serviceName = charge.service_id ? (serviceNameById.get(charge.service_id) ?? null) : null;
            const servicePart = serviceName ? ` (service "${serviceName}")` : '';
            const regionName = effectiveRegion ? (taxRegionNameByCode.get(effectiveRegion) ?? null) : null;
            const regionLabel = effectiveRegion
              ? formatXeroTaxRegionLabel(effectiveRegion, regionName)
              : null;

            const message = regionLabel
              ? `Invoice ${invoiceLabel} line "${lineLabel}"${servicePart} cannot be exported to Xero: tax region ${regionLabel} is not mapped to a Xero tax type. Map it in Settings → Integrations → Accounting → Xero → Tax codes, or mark the line explicitly non-taxable.`
              : `Invoice ${invoiceLabel} line "${lineLabel}"${servicePart} cannot be taxed by Xero: no tax region or Xero tax type is configured. Assign a tax region or map it in Settings → Integrations → Accounting → Xero → Tax codes, or mark the line explicitly non-taxable.`;

            await repo.addError({
              batch_id: batchId,
              line_id: line.line_id,
              code: 'missing_tax_mapping',
              message,
              metadata: mergeErrorMetadata(line, {
                adapter_type: 'xero',
                target_realm: batch.target_realm ?? null,
                invoice_id: line.document_id ?? null,
                invoice_number: invoice?.invoice_number ?? null,
                invoice_charge_id: line.document_line_id,
                service_id: charge.service_id ?? null,
                service_name: serviceName,
                tax_region: effectiveRegion,
                tax_region_name: regionName
              })
            });
          }
        }
      }

      if ((isQuickBooks || adapterType === 'quickbooks_desktop') && !invoiceDelegatesTax) {
        if (isProviderInvoice) {
          const lineNeedsProviderTaxMapping =
            (!charge.is_discount && charge.is_taxable !== false) || Number(charge.tax_amount ?? 0) !== 0;

          if (lineNeedsProviderTaxMapping) {
            if (!providerTaxChecked) {
              providerTaxMapping = await resolver.resolveProviderTaxCodeMapping({
                tenantId: tenant,
                adapterType,
                targetRealm: batch.target_realm
              });
              providerTaxChecked = true;
            }

            if (!providerTaxMapping && !providerTaxMissingReported) {
              await repo.addError({
                batch_id: batchId,
                line_id: line.line_id,
                code: 'missing_tax_mapping',
                message: 'No QuickBooks tax code mapping for tax provider invoices. Configure the provider tax mapping before exporting.',
                metadata: mergeErrorMetadata(line, {
                  alga_entity_type: PROVIDER_TAX_MAPPING_ENTITY_TYPE,
                  alga_entity_id: PROVIDER_TAX_MAPPING_ID,
                  tax_provider: invoice?.tax_provider ?? null
                })
              });
              providerTaxMissingReported = true;
            }

            if (
              providerTaxMapping &&
              charge.is_taxable !== false &&
              !providerTaxInvalidReported &&
              (await getAllowedLineTaxCodes())?.has(providerTaxMapping.external_entity_id) === false
            ) {
              const mappedName =
                readExternalDisplayName(providerTaxMapping.metadata) ?? providerTaxMapping.external_entity_id;
              await repo.addError({
                batch_id: batchId,
                line_id: line.line_id,
                code: 'invalid_tax_mapping',
                message: `Provider tax is mapped to QuickBooks tax code "${mappedName}", which QuickBooks rejects on Automated Sales Tax companies. Map it to TAX or NON under Settings → Integrations → Accounting → QuickBooks → Tax codes.`,
                metadata: mergeErrorMetadata(line, {
                  alga_entity_type: PROVIDER_TAX_MAPPING_ENTITY_TYPE,
                  alga_entity_id: PROVIDER_TAX_MAPPING_ID,
                  tax_provider: invoice?.tax_provider ?? null,
                  external_entity_id: providerTaxMapping.external_entity_id,
                  external_display_name: mappedName
                })
              });
              providerTaxInvalidReported = true;
            }
          }
        } else if (charge.tax_region) {
          const cacheKey = `${charge.tax_region}:${batch.target_realm ?? 'default'}`;
          if (!checkedTaxRegions.has(cacheKey)) {
            const taxMapping = await resolver.resolveTaxCodeMapping({
              tenantId: tenant,
              adapterType,
              taxRegionId: charge.tax_region,
              targetRealm: batch.target_realm
            });
            if (!taxMapping && !missingTaxRegions.has(cacheKey)) {
              await repo.addError({
                batch_id: batchId,
                line_id: line.line_id,
                code: 'missing_tax_mapping',
                message: `No tax code mapping for region ${charge.tax_region}`,
                metadata: mergeErrorMetadata(line, {
                  tax_region: charge.tax_region
                })
              });
              missingTaxRegions.add(cacheKey);
            }
            taxMappingByRegion.set(cacheKey, taxMapping);
            checkedTaxRegions.add(cacheKey);
          }

          // Taxability is a property of the charge, not of the region, so this
          // runs for every line even after the region's mapping has been
          // resolved once. A non-taxable line is exempt from the check: the
          // exporter sends NON for it on an AST realm whatever the mapping says.
          const resolvedTaxMapping = taxMappingByRegion.get(cacheKey) ?? null;
          if (
            resolvedTaxMapping &&
            charge.is_taxable !== false &&
            !invalidTaxRegions.has(cacheKey) &&
            (await getAllowedLineTaxCodes())?.has(resolvedTaxMapping.external_entity_id) === false
          ) {
            const mappedName =
              readExternalDisplayName(resolvedTaxMapping.metadata) ?? resolvedTaxMapping.external_entity_id;
            await repo.addError({
              batch_id: batchId,
              line_id: line.line_id,
              code: 'invalid_tax_mapping',
              message: `Tax region ${charge.tax_region} is mapped to QuickBooks tax code "${mappedName}", which QuickBooks rejects on Automated Sales Tax companies. Map it to TAX or NON under Settings → Integrations → Accounting → QuickBooks → Tax codes.`,
              metadata: mergeErrorMetadata(line, {
                tax_region: charge.tax_region,
                external_entity_id: resolvedTaxMapping.external_entity_id,
                external_display_name: mappedName
              })
            });
            invalidTaxRegions.add(cacheKey);
          }
        }
      }
    }

    if (isQuickBooks) {
      if (adapterType === 'quickbooks_online' && !batch.target_realm && lines.length > 0) {
        const firstLine = lines[0];
        await repo.addError({
          batch_id: batchId,
          line_id: firstLine.line_id,
          code: 'missing_target_realm',
          message: 'Connect QuickBooks Online before exporting.',
          metadata: mergeErrorMetadata(firstLine)
        });
      }

      for (const invoice of invoices) {
        const clientRef = invoice.client_id ?? null;
        if (!clientRef) {
          const lineId = firstLineByInvoice.get(invoice.invoice_id);
          const line = lineId ? lineById.get(lineId) : null;
          if (lineId && !missingClientRefs.has(invoice.invoice_id)) {
            await repo.addError({
              batch_id: batchId,
              line_id: lineId,
              code: 'missing_client_reference',
              message: `Invoice ${invoice.invoice_id} is missing a client association`,
              metadata: mergeErrorMetadata(line, {
                invoice_id: invoice.invoice_id
              })
            });
            missingClientRefs.add(invoice.invoice_id);
          }
        }
      }
    }

    const errors = await repo.listErrors(batchId);
    const openErrors = errors.filter((item) => item.resolution_state === 'open');
    const cleanedStatus = openErrors.length === 0 ? 'ready' : 'needs_attention';
    if (!options.preserveBatchStatus) {
      await repo.updateBatchStatus(batchId, { status: cleanedStatus });
    }
  }
}

function normalizeIsoString(value: unknown): string | null {
  return normalizeAccountingExportCalendarDate(value) ?? null;
}

function normalizeExportLinePeriods(
  payload: { recurring_detail_periods?: unknown } | null | undefined
): NormalizedRecurringPeriod[] {
  if (!payload || !Array.isArray(payload.recurring_detail_periods)) {
    return [];
  }

  return normalizeAndSortAccountingExportRecurringPeriods(
    payload.recurring_detail_periods as AccountingExportRecurringPeriodInput[]
  );
}

function normalizeExportLineServicePeriodSource(
  payload: { service_period_source?: unknown } | null | undefined
): AccountingExportServicePeriodSource | null {
  if (!payload) {
    return null;
  }

  return payload.service_period_source === 'canonical_detail_periods' ||
    payload.service_period_source === 'invoice_header_fallback' ||
    payload.service_period_source === 'financial_document_fallback'
    ? payload.service_period_source
    : null;
}

function areRecurringPeriodsEqual(
  left: NormalizedRecurringPeriod[],
  right: NormalizedRecurringPeriod[]
): boolean {
  if (left.length !== right.length) {
    return false;
  }

  for (let index = 0; index < left.length; index += 1) {
    if (
      left[index].service_period_start !== right[index].service_period_start ||
      left[index].service_period_end !== right[index].service_period_end ||
      left[index].billing_timing !== right[index].billing_timing
    ) {
      return false;
    }
  }

  return true;
}
