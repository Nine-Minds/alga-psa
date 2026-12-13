// @ts-nocheck
'use server'

import { tenantDb, withTransaction, resolveTenantToday } from '@alga-psa/db';
import { Knex } from 'knex';
import { requireTenantId } from '@alga-psa/db';
import { SharedNumberingService } from '@alga-psa/shared/services/numberingService';
import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { getAnalyticsAsync } from '../lib/authHelpers';
import { BillingEngine, UnresolvedCatalogPricingError } from '../lib/billing/billingEngine';
import { reconcileWindowAttribution } from '../lib/billing/contractLineAttributionWriter';
import { listUnmaterializedClientCadenceWindowLineIds } from '../lib/billing/clientCadenceWindowMaterialization';
import {
  chargeBelongsToScope,
  getCycleBillingProfileId,
  type InvoiceProfileScope,
  resolveInvoiceProfileForAttribution,
  resolveInvoiceProfileScope,
  scopeChargesToProfile,
} from '../lib/billing/billingProfileInvoiceScope';
import { resolveEffectiveBillingIdentity } from '@alga-psa/shared/billingClients/billingProfileSettings';
import { findRecurringInvoiceBillingCycle } from '../lib/billing/recurringInvoiceBillingCycle';
import { paymentMethodDisplayLabel } from '@alga-psa/shared/billingClients/paymentPreferences';
import { prepaidBlockFeeDescription } from '../lib/billing/compute/prepaidBlockDescriptions';
import { claimTicketChargeSources } from '../lib/billing/ticketChargeClaims';
import { dueDateForPaymentTerms } from '../lib/billing/invoiceDueDate';
import ProjectBillingCapUsage from '../models/projectBillingCapUsage';
import ProjectBillingConfig from '../models/projectBillingConfig';
import ProjectBillingScheduleEntry from '../models/projectBillingScheduleEntry';
import {
  capAppliesToInvoiceCurrency,
  computeCapWriteDown,
  detectThresholdCrossings,
  isFirstProjectCapOverage,
} from '../services/projectBillingService';
import ClientContractLine from '../models/clientContractLine';
import { Session } from 'next-auth';
import {
  IInvoiceCharge,
  IInvoice,
  IRecurringDueSelectionInput,
  PreviewInvoiceResponse,
  InvoiceBillingEmailWarning,
  RecurringInvoiceFailureCode,
  InvoiceViewModel,
  DEFAULT_RECURRING_SERVICE_PERIOD_DUE_SELECTION_STATES,
} from '@alga-psa/types';
import { WasmInvoiceViewModel } from '@alga-psa/types';
import { IBillingResult, IBillingCharge, IBucketCharge, IUsageBasedCharge, ITimeBasedCharge, IFixedPriceCharge, IProductCharge, ILicenseCharge, IPrepaidBlockCharge, IUsageServicePeriodStatus, IFixedLineBlocker, BillingCycleType } from '@alga-psa/types';
import { IClient, IClientWithLocation } from '@alga-psa/types';
import Invoice from '@alga-psa/billing/models/invoice';
import { applyInvoiceDiscountSummary, attachInvoiceTimeCollections } from '../lib/adapters/invoiceAdapters';
import { buildBundleComponents, buildPreviewFixedBundles } from '../lib/invoiceBundleComponents';
import { createTenantKnex } from '@alga-psa/db';
import { Temporal } from '@js-temporal/polyfill';
import { createPDFGenerationService } from '../services/pdfGenerationService';
import { getStoredInvoicePdf } from '../services/invoicePdfDeliveryService';
import { toPlainDate, toISODate, toISOTimestamp } from '@alga-psa/core';
import { ISO8601String } from '@alga-psa/types';
import { TaxService } from '../services/taxService';
import { ITaxCalculationResult } from '@alga-psa/types';
import { v4 as uuidv4 } from 'uuid';
import { resolveUnitOfMeasure } from '@alga-psa/core/unitOfMeasure';
import { auditLog } from '@alga-psa/db';
import { fetchTenantParty } from '../lib/adapters/tenantPartyAdapter';
import { calculateAndDistributeTax, claimRecurringServicePeriodsForSelectionInputs, describeTimeCharge, getClientDetails, persistInvoiceCharges, updateInvoiceTotalsAndRecordTransaction, validateClientBillingEmail } from '../services/invoiceService';
import { previewAutomaticInvoiceDiscounts, reconcileAutomaticInvoiceAdjustments } from '../services/invoiceAutomaticAdjustments';
import {
  reconcileContractChangeAdjustmentsForInvoice,
  releaseOrphanedContractAdjustments,
} from '../lib/billing/reconcileContractChangeAdjustments';




// TODO: Import these from billingAndTax.ts once created
import { getNextBillingDate } from './billingAndTax';
import { calculatePreviewTaxAfterDiscounts } from '../lib/billing/taxAfterDiscounts';
import { getClientDefaultTaxRegionCode } from '@alga-psa/shared/billingClients';
import {
  DEFAULT_SUPPRESS_ZERO_DOLLAR_INVOICES,
  DEFAULT_ZERO_DOLLAR_INVOICE_HANDLING,
} from '@alga-psa/shared/billingClients/billingSettingsDefaults';
import { applyCreditToInvoice } from './creditActions';
import { getCurrencySymbol } from '@alga-psa/core';
import { getInitialInvoiceTaxSource, shouldUseTaxDelegation } from './taxSourceActions';
import { formatCurrencyFromMinorUnits } from '@alga-psa/core';
import { finalizeInvoiceWithKnex } from './invoiceModification';
import {
  computePurchaseOrderOverage,
  getClientContractPurchaseOrderContext,
  getPurchaseOrderConsumedCents
} from '@alga-psa/billing/services/purchaseOrderService';
import {
  buildClientCadenceDueSelectionInput,
  buildContractCadenceDueSelectionInput,
} from '@alga-psa/shared/billingClients/recurringRunExecutionIdentity';
import {
  canonicalizeRecurringServicePeriodScheduleKey,
  parseRecurringServicePeriodScheduleKey,
} from '@alga-psa/shared/billingClients/recurringServicePeriodKeys';
import {
  DUPLICATE_RECURRING_INVOICE_CODE,
  DUPLICATE_RECURRING_INVOICE_MESSAGE_KEY,
  NO_BILLING_EMAIL_MESSAGE_KEY,
  TIME_APPROVAL_REQUIRED_MESSAGE_KEY,
  USAGE_RECORDS_MISSING_MESSAGE_KEY,
  USAGE_RECORDS_MISSING_ACK_REQUIRED_MESSAGE_KEY,
  USAGE_PERIOD_TOTAL_STALE_MESSAGE_KEY,
  RECURRING_PRICING_STALE_MESSAGE_KEY,
  USAGE_CALCULATION_ERROR_MESSAGE_KEY,
  FIXED_LINE_RATE_UNRESOLVED_MESSAGE_KEY,
  FIXED_LINE_NO_SERVICES_MESSAGE_KEY,
} from './invoiceGeneration.constants';
import {
  ManualInvoiceError,
  type HandledManualInvoiceErrorCode,
} from '../errors/manualInvoiceErrors';
import { scheduleRecurringUnitRevisionInTransaction } from '../lib/billing/seatRevisions';
import { resolveRecurringUnitKind } from '@alga-psa/shared/billingClients/recurringUnitPricing';
import type { IContractLineUnitPricingRevisionInput } from '@alga-psa/types';
import { lockTenantBilling } from '../lib/billing/billingMutationLock';
import {
  bindUsagePeriodTotalInputs,
  type IExpectedUsagePeriodTotal,
} from '../lib/billing/usagePeriodTotalIdentity';
import {
  bindRecurringPricingSources,
  findStaleRecurringPricingSources,
  type IExpectedRecurringPricingSource,
} from '../lib/billing/recurringPricingIdentity';
import type { HandledRecurringFailureCode } from './recurringBillingRunActions.shared';
import {
  explainedPreviewFailureFromMessage,
  invoiceGenerationActionErrorFrom,
  newSupportReference,
  unexpectedInvoiceFailureMessage,
  type InvoiceGenerationActionError,
} from './invoiceGenerationActionErrors';
import {
  detectRecurringApprovalBlockers,
  formatApprovalBlockedReason,
} from './recurringApprovalBlockers';
import {
  actionError,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import {
  buildProjectBillingSchedulePayload,
  buildProjectBudgetExceededPayload,
  buildProjectBudgetThresholdReachedPayload,
} from '@alga-psa/workflow-streams';
// TODO: Move these type guards to billingAndTax.ts or a shared utility file

function isReturnedActionError(value: unknown): value is InvoiceGenerationActionError {
  return Boolean(
    value &&
      typeof value === 'object' &&
      (
        typeof (value as { actionError?: unknown }).actionError === 'string' ||
        typeof (value as { permissionError?: unknown }).permissionError === 'string'
      )
  );
}

function unwrapBillingHelperResult<T>(value: T | InvoiceGenerationActionError): T {
  if (isReturnedActionError(value)) {
    throw new Error('permissionError' in value ? value.permissionError : value.actionError);
  }

  return value;
}

function isFixedPriceCharge(charge: IBillingCharge): charge is IFixedPriceCharge {
  return charge.type === 'fixed';
}

function isTimeBasedCharge(charge: IBillingCharge): charge is ITimeBasedCharge {
  return charge.type === 'time';
}

function isUsageBasedCharge(charge: IBillingCharge): charge is IUsageBasedCharge {
  return charge.type === 'usage';
}

function isBucketCharge(charge: IBillingCharge): charge is IBucketCharge {
  return charge.type === 'bucket';
}

function isHourBlockCharge(charge: IBillingCharge): charge is IHourBlockCharge {
  return charge.type === 'hour_block';
}

function isPrepaidBlockCharge(charge: IBillingCharge): charge is IPrepaidBlockCharge {
  return charge.type === 'prepaid_block';
}

function isProductCharge(charge: IBillingCharge): charge is IProductCharge {
  return charge.type === 'product';
}

function isLicenseCharge(charge: IBillingCharge): charge is ILicenseCharge {
  return charge.type === 'license';
}

function isProjectScheduleCharge(charge: IBillingCharge): boolean {
  return charge.type === 'project_milestone' || charge.type === 'project_deposit';
}

function getProjectChargeMetadata(charge: IBillingCharge): {
  projectId: string;
  projectName: string;
  projectNumber: string;
} | null {
  const candidate = charge as IBillingCharge & {
    project_id?: string;
    project_name?: string;
    project_number?: string;
  };
  if (!candidate.project_id || !candidate.project_name) {
    return null;
  }
  return {
    projectId: candidate.project_id,
    projectName: candidate.project_name,
    projectNumber: candidate.project_number ?? '',
  };
}

function getSingleClientContractIdFromCharges(charges: IBillingCharge[]): string | null {
  const ids = Array.from(
    new Set(
      charges
        .map((c) => c.client_contract_id)
        .filter((value): value is string => Boolean(value && value.trim().length > 0))
    )
  );

  if (ids.length === 0) {
    return null;
  }
  if (ids.length > 1) {
    // Multi-assignment combined invoices do not require a synthetic header owner.
    return null;
  }
  return ids[0];
}

// TODO: Move to billingAndTax.ts or a shared utility file
// Uses local type guards now
function getChargeQuantity(charge: IBillingCharge): number {
  if (isBucketCharge(charge)) return charge.isUsageBucket ? charge.overageUnits ?? charge.quantity ?? 0 : charge.overageHours;
  if (isHourBlockCharge(charge)) return charge.hoursUsed;
  if (isPrepaidBlockCharge(charge)) return charge.quantity;
  if (isFixedPriceCharge(charge) || isUsageBasedCharge(charge)) return charge.quantity;
  if (isTimeBasedCharge(charge)) return charge.duration;
  if (isProductCharge(charge) || isLicenseCharge(charge)) return charge.quantity;
  return 1;
}

// TODO: Move to billingAndTax.ts or a shared utility file
// Uses local type guards now
function getChargeUnitPrice(charge: IBillingCharge): number {
  if (isBucketCharge(charge)) return charge.overageRate;
  if (isHourBlockCharge(charge)) return 0;
  if (isPrepaidBlockCharge(charge)) return charge.rate;
  return charge.rate;
}

/**
 * Bucket-style description for a prepaid-hour-block informational line:
 * "Prepaid hour block (Svc) — 4.0 hrs consumed, 12.5 hrs remaining".
 */
/** Overtime segments and late (closed-period) time say so; see describeTimeCharge. */
function timeChargeDescription(charge: IBillingCharge): string {
  return isTimeBasedCharge(charge) ? describeTimeCharge(charge) : charge.serviceName;
}

function formatHourBlockChargeDescription(charge: IHourBlockCharge): string {
  const hourShortLabel = resolveUnitOfMeasure({ fallback: 'HUR' }).shortLabel;
  return `Prepaid hour block (${charge.serviceName}) — ${charge.hoursUsed.toFixed(1)} ${hourShortLabel} consumed, ${charge.hoursRemaining.toFixed(1)} ${hourShortLabel} remaining`;
}

function formatPrepaidBlockChargeDescription(charge: IPrepaidBlockCharge): string {
  return prepaidBlockFeeDescription({ name: charge.serviceName, hours: charge.quantity });
}

function normalizePreviewRecurringDetailPeriods(
  item: Pick<IBillingCharge, 'recurringDetailPeriods' | 'servicePeriodStart' | 'servicePeriodEnd' | 'billingTiming'> |
    Pick<IInvoiceCharge, 'recurring_detail_periods' | 'service_period_start' | 'service_period_end' | 'billing_timing'>
) {
  const camelCaseCandidate = 'recurringDetailPeriods' in item ? item.recurringDetailPeriods : undefined;
  const snakeCaseCandidate = 'recurring_detail_periods' in item ? item.recurring_detail_periods : undefined;
  const candidate = Array.isArray(camelCaseCandidate)
    ? camelCaseCandidate
    : Array.isArray(snakeCaseCandidate)
      ? snakeCaseCandidate.map((detail) => ({
          servicePeriodStart: detail.service_period_start ?? null,
          servicePeriodEnd: detail.service_period_end ?? null,
          billingTiming: detail.billing_timing ?? null,
        }))
      : [];

  const normalized = candidate
    .map((detail) => ({
      servicePeriodStart: detail.servicePeriodStart ?? null,
      servicePeriodEnd: detail.servicePeriodEnd ?? null,
      billingTiming: detail.billingTiming ?? null,
    }))
    .filter((detail) => detail.servicePeriodStart || detail.servicePeriodEnd || detail.billingTiming)
    .sort((left, right) => {
      if (left.servicePeriodStart !== right.servicePeriodStart) {
        return String(left.servicePeriodStart ?? '').localeCompare(String(right.servicePeriodStart ?? ''));
      }
      return String(left.servicePeriodEnd ?? '').localeCompare(String(right.servicePeriodEnd ?? ''));
    });

  return normalized.length > 0 ? normalized : undefined;
}

function resolvePreviewRecurringSummary(
  item: Pick<IBillingCharge, 'recurringDetailPeriods' | 'servicePeriodStart' | 'servicePeriodEnd' | 'billingTiming'> |
    Pick<IInvoiceCharge, 'recurring_detail_periods' | 'service_period_start' | 'service_period_end' | 'billing_timing'>
) {
  const recurringDetailPeriods = normalizePreviewRecurringDetailPeriods(item);
  const explicitStart =
    'servicePeriodStart' in item ? item.servicePeriodStart : item.service_period_start;
  const explicitEnd =
    'servicePeriodEnd' in item ? item.servicePeriodEnd : item.service_period_end;
  const explicitBillingTiming =
    'billingTiming' in item ? item.billingTiming : item.billing_timing;

  const servicePeriodStart =
    explicitStart ?? recurringDetailPeriods?.[0]?.servicePeriodStart ?? null;
  const servicePeriodEnd =
    explicitEnd ?? recurringDetailPeriods?.[recurringDetailPeriods.length - 1]?.servicePeriodEnd ?? null;
  const billingTiming = explicitBillingTiming ?? (() => {
    if (!recurringDetailPeriods || recurringDetailPeriods.length === 0) {
      return null;
    }

    const timings = [...new Set(recurringDetailPeriods.map((detail) => detail.billingTiming).filter(Boolean))];
    return timings.length === 1 ? timings[0] ?? null : null;
  })();

  return {
    recurringDetailPeriods,
    servicePeriodStart,
    servicePeriodEnd,
    billingTiming,
  };
}

/**
 * Preview items carry the same immutable work-item snapshot the persisted
 * path writes to invoice_time_entries, so the preview's ticket-level
 * collections are built by the exact adapter the PDF path uses.
 */
function previewTimeEntrySnapshots(
  charge: IBillingCharge,
): IInvoiceCharge['time_entry_snapshots'] {
  if (charge.type !== 'time') {
    return undefined;
  }
  const timeCharge = charge as ITimeBasedCharge;
  if (!timeCharge.workItemSnapshot) {
    return undefined;
  }
  return [{ ...timeCharge.workItemSnapshot, entryId: timeCharge.entryId }];
}

function buildPreviewViewModelItem(item: IInvoiceCharge) {
  const recurringSummary = resolvePreviewRecurringSummary(item);
  // The draft is operator-only, so component money is always included.
  const bundle = buildBundleComponents(item.bundle_presentation, {
    includePricing: true,
    amounts: item.bundle_component_amounts,
  });
  return {
    ...(bundle ? { subtitle: bundle.subtitle, hasComponents: bundle.hasComponents, components: bundle.components } : {}),
    id: item.item_id,
    description: item.description,
    quantity: item.quantity,
    unitPrice: item.unit_price,
    total: item.total_price,
    servicePeriodStart: recurringSummary.servicePeriodStart,
    servicePeriodEnd: recurringSummary.servicePeriodEnd,
    billingTiming: recurringSummary.billingTiming,
    recurringDetailPeriods: recurringSummary.recurringDetailPeriods,
  };
}

function hasPersistedInvoiceContent(billingResult: IBillingResult): boolean {
  return (
    (billingResult.charges?.length ?? 0) > 0 ||
    (billingResult.discounts?.length ?? 0) > 0 ||
    (billingResult.adjustments?.length ?? 0) > 0
  );
}

type ProjectCapPersistenceDelta = {
  configId: string;
  projectId: string;
  cap: number;
  billedAfter: number;
  billed: number;
  writtenDown: number;
  writtenDownBefore: number;
  writtenDownAfter: number;
  notifiedThresholds: number[];
};

async function prepareProjectCapChargesForPersistence(
  trx: Knex.Transaction,
  charges: IBillingCharge[],
  invoiceCurrency: string | null,
): Promise<ProjectCapPersistenceDelta[]> {
  type ProjectCapCharge = IBillingCharge & {
    project_billing_config_id: string;
    project_cap_original_amount?: number;
    project_cap_original_tax_amount?: number;
    write_down_amount?: number;
    write_down_reason?: 'project_cap';
  };
  const chargesByConfig = new Map<string, ProjectCapCharge[]>();

  for (const charge of charges) {
    const candidate = charge as IBillingCharge & {
      project_billing_config_id?: string;
      project_cap_original_amount?: number;
      project_cap_original_tax_amount?: number;
      write_down_amount?: number;
      write_down_reason?: 'project_cap';
    };
    if (!candidate.project_billing_config_id) {
      continue;
    }
    const grouped = chargesByConfig.get(candidate.project_billing_config_id) ?? [];
    grouped.push(candidate as ProjectCapCharge);
    chargesByConfig.set(candidate.project_billing_config_id, grouped);
  }

  const deltas: ProjectCapPersistenceDelta[] = [];
  for (const [configId, configCharges] of chargesByConfig) {
    const config = await ProjectBillingConfig.getById(configId, trx);
    if (!config || config.cap_amount === null) {
      continue;
    }
    // A cap counted in another currency would write these charges down against
    // a number that means nothing here; the engine warns the biller instead.
    if (!capAppliesToInvoiceCurrency(config.currency, invoiceCurrency)) {
      continue;
    }

    await ProjectBillingCapUsage.ensureRow(configId, trx);
    const usage = await ProjectBillingCapUsage.getForUpdate(configId, trx);
    if (!usage) {
      throw new Error(`Project billing cap usage ${configId} could not be locked`);
    }

    const previousBilled = usage.billed_amount;
    const previousWrittenDown = usage.written_down_amount;
    let runningBilled = previousBilled;
    let billedDelta = 0;
    let writtenDownDelta = 0;

    for (const charge of configCharges) {
      const originalAmount = charge.project_cap_original_amount
        ?? charge.total + (charge.write_down_amount ?? 0);
      const originalTaxAmount = charge.project_cap_original_tax_amount
        ?? charge.tax_amount
        ?? 0;
      charge.project_cap_original_amount = originalAmount;
      charge.project_cap_original_tax_amount = originalTaxAmount;

      const result = computeCapWriteDown(
        config.cap_amount,
        runningBilled,
        originalAmount,
      );
      charge.total = result.billable;
      if (charge.type === 'time') {
        const timeCharge = charge as ITimeBasedCharge;
        if (timeCharge.workItemSnapshot?.version === 2 && timeCharge.workItemSnapshot.rateKind === 'uniform' && timeCharge.workItemSnapshot.netAmount !== charge.total) {
          timeCharge.workItemSnapshot = { ...timeCharge.workItemSnapshot, rateKind: 'unknown', uniformRate: null };
        }
      }
      charge.write_down_amount = result.writtenDown;
      charge.write_down_reason = result.writtenDown > 0 ? 'project_cap' : undefined;
      charge.tax_amount = originalAmount > 0
        ? Math.round(originalTaxAmount * (result.billable / originalAmount))
        : 0;
      runningBilled += result.billable;
      billedDelta += result.billable;
      writtenDownDelta += result.writtenDown;
    }

    const notifiedThresholds = detectThresholdCrossings(
      config.cap_amount,
      previousBilled,
      runningBilled,
      config.cap_notify_thresholds,
      usage.notified_thresholds,
    );

    await ProjectBillingCapUsage.increment(
      configId,
      { billed: billedDelta, writtenDown: writtenDownDelta },
      trx,
    );
    for (const threshold of notifiedThresholds) {
      await ProjectBillingCapUsage.recordNotifiedThreshold(configId, threshold, trx);
    }

    deltas.push({
      configId,
      projectId: config.project_id,
      cap: config.cap_amount,
      billedAfter: runningBilled,
      billed: billedDelta,
      writtenDown: writtenDownDelta,
      writtenDownBefore: previousWrittenDown,
      writtenDownAfter: previousWrittenDown + writtenDownDelta,
      notifiedThresholds,
    });
  }

  return deltas;
}

async function persistProjectScheduleCharges(
  trx: Knex.Transaction,
  invoiceId: string,
  charges: IBillingCharge[],
  client: IClient,
  tenant: string,
  userId: string,
): Promise<number> {
  if (charges.length === 0) {
    return 0;
  }

  let subtotal = 0;
  const now = Temporal.Now.instant().toString();
  let exportServiceIds: Awaited<ReturnType<typeof ensureProjectScheduleExportServices>> | null = null;

  for (const charge of charges) {
    const projectCharge = charge as IBillingCharge & {
      schedule_entry_id: string;
    };
    let itemId: string | null = null;
    if (charge.total !== 0 || (charge.tax_amount || 0) !== 0) {
      exportServiceIds ??= await ensureProjectScheduleExportServices(trx, tenant);
      itemId = uuidv4();
      const unit = resolveUnitOfMeasure({
        catalog: charge.unit_code ? { code: charge.unit_code, label: charge.unit_label } : null,
        fallback: charge.type === 'time' ? 'HUR' : 'C62',
      });
      await tenantDb(trx, tenant).table('invoice_charges').insert({
        item_id: itemId,
        invoice_id: invoiceId,
        service_id: charge.serviceId ?? exportServiceIds[charge.type as 'project_milestone' | 'project_deposit'],
        unit_code: unit.code,
        unit_label: unit.label,
        description: charge.serviceName,
        quantity: charge.quantity ?? 1,
        unit_price: charge.rate,
        net_amount: charge.total,
        tax_amount: charge.tax_amount || 0,
        tax_region: charge.tax_region || client.tax_region,
        tax_rate: charge.tax_rate || 0,
        total_price: charge.total + (charge.tax_amount || 0),
        is_manual: false,
        is_discount: false,
        is_taxable: charge.is_taxable ?? false,
        billing_profile_id: charge.billing_profile_id ?? null,
        billing_profile_source: charge.billing_profile_source ?? null,
        created_by: userId,
        created_at: now,
        tenant,
      });
    }

    const transitioned = await ProjectBillingScheduleEntry.transitionStatus(
      projectCharge.schedule_entry_id,
      'approved',
      'invoiced',
      {
        invoice_id: invoiceId,
        invoice_charge_id: itemId,
      },
      trx,
    );
    if (!transitioned) {
      throw new Error(
        `Project billing schedule entry ${projectCharge.schedule_entry_id} is no longer approved`,
      );
    }
    subtotal += charge.total;
  }

  return subtotal;
}

async function ensureProjectScheduleExportServices(
  trx: Knex.Transaction,
  tenant: string,
): Promise<Record<'project_milestone' | 'project_deposit', string>> {
  await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`project-billing-export-services:${tenant}`]);
  const db = tenantDb(trx, tenant);
  let serviceType = await db.table('service_types')
    .where({ name: 'Project Billing' })
    .first('id');
  if (!serviceType) {
    const maxOrder = await db.table('service_types').max({ max_order: 'order_number' }).first();
    [serviceType] = await db.table('service_types').insert({
      id: uuidv4(),
      tenant,
      name: 'Project Billing',
      description: 'System services used to map project billing charges to accounting items',
      is_active: true,
      order_number: Number(maxOrder?.max_order ?? 0) + 1,
    }).returning('id');
  }

  const definitions = [
    {
      chargeType: 'project_milestone' as const,
      serviceName: 'Project Milestone',
      description: 'Project milestone billing charge',
    },
    {
      chargeType: 'project_deposit' as const,
      serviceName: 'Project Deposit',
      description: 'Project deposit billing charge',
    },
  ];
  const result = {} as Record<'project_milestone' | 'project_deposit', string>;
  for (const definition of definitions) {
    let service = await db.table('service_catalog')
      .where({
        service_name: definition.serviceName,
        item_kind: 'service',
        custom_service_type_id: serviceType.id,
      })
      .first('service_id');
    if (!service) {
      [service] = await db.table('service_catalog').insert({
        service_id: uuidv4(),
        tenant,
        service_name: definition.serviceName,
        description: definition.description,
        custom_service_type_id: serviceType.id,
        billing_method: 'fixed',
        default_rate: 0,
        unit_of_measure: 'Each',
        item_kind: 'service',
        is_active: true,
      }).returning('service_id');
    }
    result[definition.chargeType] = String(service.service_id);
  }
  return result;
}

type RecurringBridgeMetadata = {
  billingCycleId?: string | null;
};

function resolveRecurringInvoiceBridgeId(bridgeMetadata?: RecurringBridgeMetadata | null): string | null {
  return bridgeMetadata?.billingCycleId ?? null;
}

function normalizeRecurringWindowDate(value: ISO8601String): ISO8601String {
  return toISODate(toPlainDate(value));
}

function buildRecurringWindowErrorContext(
  selectorInput: IRecurringDueSelectionInput,
) {
  return {
    executionIdentityKey: selectorInput.executionWindow.identityKey,
  };
}

function withRecurringWindowErrorContext<T extends Error>(
  error: T,
  selectorInput: IRecurringDueSelectionInput,
): T {
  Object.assign(error, buildRecurringWindowErrorContext(selectorInput));
  return error;
}

function buildPreviewInvoiceFailure(
  selectorInput: IRecurringDueSelectionInput,
  error: string,
  code?: HandledRecurringFailureCode,
  params?: Record<string, string>,
  usageServicePeriodStatuses?: IUsageServicePeriodStatus[],
): PreviewInvoiceResponse {
  return {
    success: false,
    error,
    ...(code ? { code } : {}),
    ...(params ? { params } : {}),
    ...(usageServicePeriodStatuses && usageServicePeriodStatuses.length > 0
      ? { usageServicePeriodStatuses }
      : {}),
    ...buildRecurringWindowErrorContext(selectorInput),
  };
}

/**
 * Builds the coded `USAGE_RECORDS_MISSING` failure for a preview window whose
 * usage-billed services have no eligible usage records. Usage billing is
 * record-driven: no record means missing usage — not zero and not an error —
 * so the failure names the services and the applicable service period and the
 * UI routes the user to record usage for that period.
 */
function buildMissingUsageRecordsError(
  statuses: IUsageServicePeriodStatus[],
): ManualInvoiceError {
  const serviceNames = Array.from(
    new Set(
      statuses.map((status) => status.service_name ?? status.service_id),
    ),
  );
  const serviceIds = Array.from(new Set(statuses.map((status) => status.service_id)));
  const periodStart = statuses[0].service_period_start;
  const periodEnd = statuses[0].service_period_end;
  return new ManualInvoiceError(
    'USAGE_RECORDS_MISSING',
    `No eligible usage records for ${serviceNames.join(', ')} in the service period ${periodStart} to ${periodEnd}. Record usage for this period (or a zero-usage entry) to bill these services.`,
    {
      services: serviceNames.join(', '),
      // Not interpolated into copy; lets the UI prefill the Usage Tracking
      // route so "Record Usage" lands on the affected service directly.
      serviceIds: serviceIds.join(','),
      periodStart,
      periodEnd,
    },
    statuses,
  );
}

/**
 * Selects the statuses that mean "due but unreported" — the only states a
 * mixed-invoice omission acknowledgement may cover. Explicit zeros,
 * already-invoiced evidence, attribution exclusions, and calculation errors
 * are distinct typed states and are never collapsed into "unreported".
 */
function selectUnreportedUsageStatuses(
  statuses: IUsageServicePeriodStatus[],
): IUsageServicePeriodStatus[] {
  return statuses.filter(
    (status) => status.status === 'missing_usage' || status.status === 'unreported',
  );
}

/**
 * Builds the coded `USAGE_RECORDS_MISSING_ACK_REQUIRED` failure for a window
 * that has billable charges but also usage services without a report.
 * Generating would omit those obligations from the invoice, so interactive
 * generation requires an explicit acknowledgement (retry with
 * `acknowledgeUnreportedUsage`) and the automated recurring run surfaces the
 * coded incomplete-usage failure instead of silently finalizing the window.
 */
function buildUsageAcknowledgementRequiredError(
  statuses: IUsageServicePeriodStatus[],
): ManualInvoiceError {
  const serviceNames = Array.from(
    new Set(statuses.map((status) => status.service_name ?? status.service_id)),
  );
  const serviceIds = Array.from(new Set(statuses.map((status) => status.service_id)));
  const periodStart = statuses[0].service_period_start;
  const periodEnd = statuses[0].service_period_end;
  return new ManualInvoiceError(
    'USAGE_RECORDS_MISSING_ACK_REQUIRED',
    `This invoice window has billable charges, but ${serviceNames.join(', ')} ${serviceNames.length === 1 ? 'has' : 'have'} no usage reported for the service period ${periodStart} to ${periodEnd}. Record the usage first, or explicitly acknowledge generating without it — the unreported services stay billable later.`,
    {
      services: serviceNames.join(', '),
      serviceIds: serviceIds.join(','),
      periodStart,
      periodEnd,
      // Marker the UI uses to offer "generate anyway" with an explicit
      // acknowledgement; params cross the action boundary untranslated.
      acknowledgeRequired: 'true',
    },
  );
}

/**
 * Builds the coded `USAGE_CALCULATION_ERROR` failure for services whose
 * recorded usage could not be priced. Generation never silently omits a
 * recorded charge, and the failure must not read as "record usage".
 */
function buildUsageCalculationError(
  statuses: IUsageServicePeriodStatus[],
): ManualInvoiceError {
  const serviceNames = Array.from(
    new Set(statuses.map((status) => status.service_name ?? status.service_id)),
  );
  const serviceIds = Array.from(new Set(statuses.map((status) => status.service_id)));
  const periodStart = statuses[0].service_period_start;
  const periodEnd = statuses[0].service_period_end;
  // Per-service diagnostics stay structured so an all-error window still names
  // every withheld report (service, period, recorded quantity) instead of
  // collapsing to one sentence.
  const details = statuses
    .map(
      (status) =>
        `${status.service_name ?? status.service_id} (${status.service_period_start} to ${status.service_period_end}): recorded quantity ${status.quantity ?? 0} could not be priced`,
    )
    .join('; ');
  return new ManualInvoiceError(
    'USAGE_CALCULATION_ERROR',
    `Usage for ${serviceNames.join(', ')} in the service period ${periodStart} to ${periodEnd} is recorded but could not be priced. Fix the service pricing (catalog price in the contract currency, a custom rate, or rate tiers), then try again. Do not record replacement usage.`,
    {
      services: serviceNames.join(', '),
      serviceIds: serviceIds.join(','),
      periodStart,
      periodEnd,
      details,
    },
    statuses,
  );
}

/**
 * Builds the coded failure for fixed-fee contract lines the engine could not
 * price: `FIXED_LINE_RATE_UNRESOLVED` (no rate) or `FIXED_LINE_NO_SERVICES`
 * (a rate, but no service to bill it on). Preview and generation both refuse
 * with it: an unpriceable fixed line must never produce a silently short (or
 * "Nothing to bill") invoice. The engine's blockers are the single source of
 * truth. When both kinds are present the missing-rate failure is reported
 * first; the other surfaces once it is fixed.
 */
function buildFixedLineBlockerError(
  blockers: IFixedLineBlocker[],
): ManualInvoiceError {
  const code = blockers.some((blocker) => blocker.code === 'FIXED_LINE_RATE_UNRESOLVED')
    ? 'FIXED_LINE_RATE_UNRESOLVED'
    : 'FIXED_LINE_NO_SERVICES';
  const lines = Array.from(
    new Map(
      blockers
        .filter((blocker) => blocker.code === code)
        .map((blocker) => [blocker.contractLineId, blocker]),
    ).values(),
  );
  const lineNames = lines.map((blocker) => blocker.contractLineName);
  const message =
    code === 'FIXED_LINE_RATE_UNRESOLVED'
      ? `Fixed fee line ${lineNames.join(', ')} has no rate. Set a rate on the contract line (or a price for its services in the contract currency), then try again.`
      : `Fixed fee line ${lineNames.join(', ')} has a rate but no service to bill it on. Add a service to the contract line, then try again.`;
  return new ManualInvoiceError(code, message, {
    lines: lineNames.join(', '),
    lineIds: lines.map((blocker) => blocker.contractLineId).join(','),
    count: String(lines.length),
  });
}

function resolveEmptyWindowPeriodDates(
  billingResult: IBillingResult,
  selectorInput: IRecurringDueSelectionInput,
): { periodStart: string; periodEnd: string } {
  if (billingResult.emptyReason?.periodStart && billingResult.emptyReason?.periodEnd) {
    return {
      periodStart: String(billingResult.emptyReason.periodStart).slice(0, 10),
      periodEnd: String(billingResult.emptyReason.periodEnd).slice(0, 10),
    };
  }

  const periodKey = selectorInput.executionWindow.periodKey ?? '';
  const periodKeyMatch = periodKey.match(/^period:(\d{4}-\d{2}-\d{2}):(\d{4}-\d{2}-\d{2})$/);
  if (periodKeyMatch?.[1] && periodKeyMatch?.[2]) {
    return {
      periodStart: periodKeyMatch[1],
      periodEnd: toISODate(toPlainDate(periodKeyMatch[2]).subtract({ days: 1 })),
    };
  }

  const startDate = String(selectorInput.windowStart).slice(0, 10);
  const endDate = toISODate(toPlainDate(String(selectorInput.windowEnd).slice(0, 10)).subtract({ days: 1 }));
  return { periodStart: startDate, periodEnd: endDate };
}

function buildNoBillableActivityError(
  billingResult: IBillingResult,
  selectorInput: IRecurringDueSelectionInput,
): ManualInvoiceError {
  const { periodStart, periodEnd } = resolveEmptyWindowPeriodDates(billingResult, selectorInput);
  return new ManualInvoiceError(
    'NO_BILLABLE_ACTIVITY',
    `No approved billable time or usage falls in the service period ${periodStart} to ${periodEnd}. You can skip this period without creating an invoice; any time approved for it later will bill on the next invoice.`,
    { periodStart, periodEnd },
  );
}

function buildBillingResultError(
  billingResult: IBillingResult & { error?: string },
  selectorInput: IRecurringDueSelectionInput,
): Error {
  if (billingResult.emptyReason?.code === 'NO_ACTIVE_CONTRACT_LINES') {
    return new ManualInvoiceError(
      'NO_ACTIVE_CONTRACT_LINES',
      'No contract line is active for this billing period. Check the contract start and end dates and that the contract is active.',
    );
  }
  if (billingResult.emptyReason?.code === 'RECURRING_PERIODS_NOT_MATERIALIZED') {
    return new ManualInvoiceError(
      'RECURRING_PERIODS_NOT_MATERIALIZED',
      "Service periods haven't been generated for this billing window yet. Use Fix all on the Automatic Invoices page, or check Billing > Service Periods, then preview again.",
    );
  }
  if (billingResult.emptyReason?.code === 'NO_BILLABLE_ACTIVITY') {
    return buildNoBillableActivityError(billingResult, selectorInput);
  }
  return new Error(billingResult.error ?? 'An error occurred while calculating billing');
}

export type { IExpectedUsagePeriodTotal } from '../lib/billing/usagePeriodTotalIdentity';
export type { IExpectedRecurringPricingSource } from '../lib/billing/recurringPricingIdentity';

/**
 * Options accepted by every recurring invoice-generation entry point. All
 * fields are optional and absent for legacy/automated callers, which keep the
 * existing recompute-from-database behavior.
 */
export interface IInvoiceGenerationRequestOptions {
  /** Explicit invoice destination, validated against the client and every selected charge. */
  billingProfileId?: string;
  allowPoOverage?: boolean;
  /**
   * Tenant-local invoice date to stamp instead of "today". Passed by the
   * calendar month-end close so the invoice is dated to the closed month.
   */
  invoiceDate?: string;
  /**
   * Explicit operator acknowledgement that usage services without a report may
   * be omitted from this invoice. The omitted obligations are not consumed and
   * stay billable later. Without it, a window that mixes billable charges with
   * unreported usage fails with `USAGE_RECORDS_MISSING_ACK_REQUIRED`.
   */
  acknowledgeUnreportedUsage?: boolean;
  /**
   * Period-total revisions the caller previewed. Generation refuses with
   * `USAGE_PERIOD_TOTAL_STALE` when the stored total was edited, deleted, or
   * already consumed since the preview, instead of silently billing different
   * numbers than the operator approved.
   */
  expectedUsagePeriodTotals?: IExpectedUsagePeriodTotal[];
  /**
   * Recurring quantity/price revision sources the caller previewed. Generation
   * refuses with `RECURRING_PRICING_STALE` when the selected revision, its
   * version, its policy, its quantity, or the inherited catalog price identity
   * changed since the preview, instead of silently billing different numbers.
   */
  expectedRecurringPricingSources?: IExpectedRecurringPricingSource[];
}

/**
 * Enforces preview/generation consistency for recurring quantity/price
 * revisions. Every reviewed source must still be present with the same
 * revision/version/policy/rate/catalog identity; an unreviewed new source is
 * also stale. Legacy/automated callers pass nothing and are unaffected.
 */
function assertExpectedRecurringPricingSourcesCurrent(params: {
  charges: IBillingCharge[];
  expected: IExpectedRecurringPricingSource[];
}): void {
  const stale = findStaleRecurringPricingSources({
    expected: params.expected,
    current: bindRecurringPricingSources(params.charges),
  });
  if (stale.length > 0) {
    throw new ManualInvoiceError(
      'RECURRING_PRICING_STALE',
      `The preview is out of date: ${stale.map((detail) => detail.reason).join('; ')}. Re-run the preview to see the current numbers, then generate again.`,
      {
        serviceIds: stale.map((detail) => detail.serviceId).join(','),
        details: stale.map((detail) => detail.reason).join('; '),
      },
    );
  }
}

/**
 * Enforces preview/generation consistency for period totals: every expected
 * (previewed) total must still be present in the freshly recomputed charges
 * with exactly the previewed identity — same stored row, same revision, same
 * billable quantity, and same priced amount. Revision alone cannot see a
 * delete + re-report (revisions restart on the new row) or a pricing or
 * configuration change that reprices an unchanged report; the content fields
 * close both gaps. Reads the stored totals only to phrase why a mismatch
 * happened (edited / replaced / deleted / already invoiced / repriced).
 */
async function assertExpectedUsagePeriodTotalsCurrent(params: {
  knex: Knex;
  tenant: string;
  clientId: string;
  charges: IBillingCharge[];
  expected: IExpectedUsagePeriodTotal[];
  statuses?: IUsageServicePeriodStatus[];
}): Promise<void> {
  const keyOf = (
    lineId: string | undefined,
    serviceId: string | undefined,
    periodStart: string | null | undefined,
    periodEnd: string | null | undefined,
  ) => `${lineId ?? ''}|${serviceId ?? ''}|${(periodStart ?? '').slice(0, 10)}|${(periodEnd ?? '').slice(0, 10)}`;

  const identities = await bindUsagePeriodTotalInputs(
    params.knex, params.tenant, params.clientId, params.charges, params.statuses,
  );
  const currentByKey = new Map(identities.map(identity => [keyOf(identity.clientContractLineId, identity.serviceId, identity.periodStart, identity.periodEnd), identity]));
  const staleDescriptions: string[] = [];
  const staleServiceIds: string[] = [];
  for (const expected of params.expected) {
    const current = currentByKey.get(keyOf(expected.clientContractLineId, expected.serviceId, expected.periodStart, expected.periodEnd));
    if (current && expected.billingInputsHash && current.billingInputsHash === expected.billingInputsHash
      && current.periodTotalId === expected.periodTotalId && current.configId === expected.configId
      && current.revision === Number(expected.revision) && current.quantity === expected.quantity
      && current.totalCents === expected.totalCents) continue;
    staleServiceIds.push(expected.serviceId);
    staleDescriptions.push(`the report or billing inputs for service ${expected.serviceId} (${expected.periodStart} to ${expected.periodEnd}) changed since preview`);
  }

  for (const current of identities) {
    if (params.expected.some(expected => keyOf(expected.clientContractLineId, expected.serviceId, expected.periodStart, expected.periodEnd) === keyOf(current.clientContractLineId, current.serviceId, current.periodStart, current.periodEnd))) continue;
    staleServiceIds.push(current.serviceId);
    staleDescriptions.push(`service ${current.serviceId} (${current.periodStart} to ${current.periodEnd}) was not in the reviewed usage selection`);
  }
  if (staleDescriptions.length > 0) {
    throw new ManualInvoiceError(
      'USAGE_PERIOD_TOTAL_STALE',
      `The preview is out of date: ${staleDescriptions.join('; ')}. Re-run the preview to see the current numbers, then generate again.`,
      {
        serviceIds: staleServiceIds.join(','),
        details: staleDescriptions.join('; '),
      },
    );
  }
}

/**
 * Maps a preview failure to the user-safe message plus the structured, known
 * failure (code/params) the UI needs to render localized, actionable guidance.
 * Unknown/internal failures carry no code, so the UI keeps the generic string.
 */
function previewInvoiceErrorInfo(error: unknown): {
  message: string;
  code?: HandledRecurringFailureCode;
  params?: Record<string, string>;
  usageServicePeriodStatuses?: IUsageServicePeriodStatus[];
} {
  const message = error instanceof Error ? error.message : '';

  if (message.startsWith('Permission denied:')) {
    return { message };
  }

  // The engine raises these as plain sentences from several throw sites shared
  // with generation, so preview recognizes them here and hands the UI a stable
  // code plus an actionable English fallback. The generation path is untouched.
  const explainedFailure = explainedPreviewFailureFromMessage(message);
  if (explainedFailure) {
    return explainedFailure;
  }

  if (/^Billing cycle .+ not found for client .+$/.test(message)) {
    return { message: 'Billing cycle not found' };
  }

  if (/^Billing cycle .+ has invalid dates/.test(message)) {
    return { message: 'Billing cycle has invalid dates' };
  }

  if (/^Billing Error: Client .+ has active contracts in multiple currencies \(.+\)\. Mixed currency billing is not supported\.$/.test(message)) {
    return { message: 'This client has active contracts in multiple currencies. Mixed currency billing is not supported.' };
  }

  if (/^Client .+ not found in tenant .+$/.test(message)) {
    return { message: 'Client not found' };
  }

  const expectedMessages = new Set([
    'Grouped recurring selection inputs must share the same client and invoice window.',
    'Invalid billing cycle dates',
    'Invoice period cannot span billing cycle change',
    'No recurring execution windows selected',
    'No recurring selections were provided for preview.',
    'Recurring selector input execution window kind is not supported.',
    'Recurring selector input is missing client-cadence assignment identity (schedule key).',
    'Recurring selector input is missing contract-cadence assignment identity (contract line).',
  ]);

  if (expectedMessages.has(message)) {
    return { message };
  }

  // A coded billing validation error carries its code/params straight to the UI
  // so preview surfaces the same localized remediation as its sibling flows.
  // Only allowlisted codes cross; unsupported codes take the generic fallback
  // so raw validation detail never reaches the user. USAGE_CALCULATION_ERROR
  // is allowlisted so an all-error window keeps its structured per-service
  // diagnostics (serviceIds/details) instead of collapsing to a flat string.
  if (
    error instanceof ManualInvoiceError &&
    (error.code === 'BILLING_PROFILE_MISMATCH' ||
      error.code === 'BILLING_PROFILE_NOT_FOUND' ||
      error.code === 'NO_BILLING_EMAIL' ||
      error.code === 'USAGE_RECORDS_MISSING' ||
      error.code === 'USAGE_CALCULATION_ERROR' ||
      error.code === 'FIXED_LINE_RATE_UNRESOLVED' ||
      error.code === 'FIXED_LINE_NO_SERVICES' ||
      error.code === 'NO_BILLABLE_ACTIVITY' ||
      error.code === 'NO_ACTIVE_CONTRACT_LINES' ||
      error.code === 'RECURRING_PERIODS_NOT_MATERIALIZED')
  ) {
    return {
      message: error.message,
      code: error.code,
      params: error.params,
      ...(error.usageStatuses && error.usageStatuses.length > 0
        ? { usageServicePeriodStatuses: error.usageStatuses }
        : {}),
    };
  }

  // Same mapping the generation path uses, so preview surfaces database and
  // validation causes with the same actionable text as its sibling flows.
  const mapped = invoiceGenerationActionErrorFrom(error);
  if (mapped) {
    return 'permissionError' in mapped ? { message: mapped.permissionError } : { message: mapped.actionError };
  }

  // Unknown/internal exceptions never leak their raw message to the user; the
  // full cause stays server-side, tied to a short reference the operator can quote.
  const ref = newSupportReference();
  console.error('[previewInvoiceErrorInfo] Unexpected preview failure', { ref }, error);
  return { message: unexpectedInvoiceFailureMessage(ref), code: 'UNEXPECTED', params: { ref } };
}

function logPreviewInvoiceFailure(
  action: string,
  context: Record<string, unknown>,
  error: unknown,
): void {
  console.error(`[${action}] Invoice preview failed:`, context, error);
}

async function withInvoiceGenerationActionErrors<T>(work: () => Promise<T>): Promise<T | InvoiceGenerationActionError> {
  try {
    return await work();
  } catch (error) {
    const expected = invoiceGenerationActionErrorFrom(error);
    if (expected) {
      // Expected errors are returned (not thrown) to the client; log the original
      // server-side so the real cause is never silently discarded.
      console.error('[withInvoiceGenerationActionErrors] Returning expected action error:', error);
      return expected;
    }
    throw error;
  }
}

function buildDuplicateRecurringInvoiceError(input: {
  selectorInput: IRecurringDueSelectionInput;
  invoiceId: string;
}): Error {
  const error = new Error(
    'Invoice already exists for this recurring execution window',
  );

  Object.assign(error, {
    code: DUPLICATE_RECURRING_INVOICE_CODE,
    executionIdentityKey: input.selectorInput.executionWindow.identityKey,
    invoiceId: input.invoiceId,
  });

  return error;
}

async function findExistingRecurringInvoiceForSelectionInput(params: {
  knex: Knex;
  tenant: string;
  selectorInput: IRecurringDueSelectionInput;
}): Promise<{ invoiceId: string } | null> {
  const executionWindow = params.selectorInput.executionWindow;
  const selectedObligations = executionWindow.kind === 'client_cadence_window'
    ? await withTransaction(params.knex, async (trx: Knex.Transaction) => {
      const db = tenantDb(trx, params.tenant);
      const query = db.table('recurring_service_periods as rsp');
      db.tenantJoin(query, 'contract_lines as cl', 'cl.contract_line_id', 'rsp.obligation_id');
      db.tenantJoin(query, 'contracts as ct', 'ct.contract_id', 'cl.contract_id');
      db.tenantJoin(query, 'client_contracts as cc', 'cc.contract_id', 'ct.contract_id');
      return query.where({
        'rsp.cadence_owner': 'client',
        'rsp.schedule_key': canonicalizeRecurringServicePeriodScheduleKey(executionWindow.scheduleKey ?? ''),
        'rsp.period_key': executionWindow.periodKey,
        'rsp.invoice_window_start': params.selectorInput.windowStart,
        'rsp.invoice_window_end': params.selectorInput.windowEnd,
        'ct.owner_client_id': params.selectorInput.clientId,
        'cc.client_id': params.selectorInput.clientId,
      }).whereNotIn('rsp.lifecycle_state', ['archived', 'superseded'])
        .select('rsp.obligation_id', 'rsp.invoice_id', 'rsp.invoice_charge_id', 'cl.billing_profile_id as line_profile_id', 'ct.contract_id', 'cc.billing_profile_id as contract_profile_id');
    })
    : [];
  const selectedProfileId = executionWindow.kind === 'client_cadence_window'
    ? await resolveRecurringSelectionBillingProfileId(params.knex, params.tenant, [params.selectorInput])
    : null;
  const findExistingByChargeDetails = async () => withTransaction(
    params.knex,
    async (trx: Knex.Transaction) => {
      const db = tenantDb(trx, params.tenant);
      const query = db.table('invoices as i')
        .distinct('i.invoice_id')
        .where({
          'i.tenant': params.tenant,
          'i.billing_period_start': params.selectorInput.windowStart,
          'i.billing_period_end': params.selectorInput.windowEnd,
        })
        .whereNotIn('i.status', ['cancelled']);

      db.tenantJoin(query, 'invoice_charges as ic', 'ic.invoice_id', 'i.invoice_id');
      db.tenantJoin(query, 'invoice_charge_details as iid', 'iid.item_id', 'ic.item_id');

      if (executionWindow.kind === 'contract_cadence_window' && executionWindow.contractLineId) {
        db.tenantJoin(
          query,
          'contract_line_service_configuration as clsc',
          'clsc.config_id',
          'iid.config_id',
        );
        query.where('clsc.contract_line_id', executionWindow.contractLineId);
      } else if (executionWindow.kind === 'client_cadence_window') {
        const lineIds = [...new Set(selectedObligations.map((row: any) => row.obligation_id).filter(Boolean))];
        if (!lineIds.length) return null;
        db.tenantJoin(query, 'contract_line_service_configuration as clsc', 'clsc.config_id', 'iid.config_id');
        query.where('i.client_id', params.selectorInput.clientId)
          .whereIn('clsc.contract_line_id', lineIds)
          .where('i.billing_profile_id', selectedProfileId);
      } else {
        return null;
      }

      const row = await query.first('i.invoice_id');
      return row?.invoice_id ? { invoiceId: row.invoice_id } : null;
    },
  );

  if (
    executionWindow.kind === 'client_cadence_window'
    && executionWindow.scheduleKey
    && executionWindow.periodKey
  ) {
    const linkedInvoices = [...new Set(selectedObligations.map((row: any) => row.invoice_id).filter(Boolean))];
    if (linkedInvoices.length) {
      const linked = await tenantDb(params.knex, params.tenant).table('invoices')
        .whereIn('invoice_id', linkedInvoices)
        .where({ client_id: params.selectorInput.clientId })
        .whereNotIn('status', ['cancelled'])
        .first('invoice_id');
      if (linked?.invoice_id) return { invoiceId: linked.invoice_id };
    }
    return findExistingByChargeDetails();
  }

  if (
    executionWindow.kind === 'contract_cadence_window'
    && executionWindow.contractLineId
  ) {
    const { linkedRow, hasPendingRow } = await withTransaction(params.knex, async (trx: Knex.Transaction) => {
      const periods = () => tenantDb(trx, params.tenant).table('recurring_service_periods')
        .where({
          cadence_owner: 'contract',
          obligation_id: executionWindow.contractLineId,
          invoice_window_start: params.selectorInput.windowStart,
          invoice_window_end: params.selectorInput.windowEnd,
        });
      const rows = (await periods().select(
        'invoice_id', 'lifecycle_state', 'provenance_kind', 'reason_code',
      )) as Array<{
        invoice_id: string | null;
        lifecycle_state?: string | null;
        provenance_kind?: string | null;
        reason_code?: string | null;
      }>;
      return {
        linkedRow: rows.find((row) => row.invoice_id) ?? null,
        // A period of the same line and window that is still waiting to be invoiced. This
        // happens when a repair adds an arrears catch-up row beside an advance period
        // that was already invoiced for the same window (arrears-only line repair).
        hasPendingRow: rows.some((row) => !row.invoice_id
          && row.provenance_kind === 'repair'
          && row.reason_code === 'stranded_advance_catch_up'
          && ['generated', 'edited', 'locked'].includes(String(row.lifecycle_state))),
      };
    });

    if (hasPendingRow) {
      // A repair catch-up sibling still has to be billed; the window is not a duplicate.
      return null;
    }

    return linkedRow?.invoice_id
      ? { invoiceId: linkedRow.invoice_id }
      : findExistingByChargeDetails();
  }

  return null;
}

async function resolveCanonicalClientCadenceSelectorInput(params: {
  knex: Knex;
  tenant: string;
  clientId: string;
  windowStart: ISO8601String;
  windowEnd: ISO8601String;
}): Promise<IRecurringDueSelectionInput> {
  const normalizedWindowStart = normalizeRecurringWindowDate(params.windowStart);
  const normalizedWindowEnd = normalizeRecurringWindowDate(params.windowEnd);

  const recurringServicePeriod = await withTransaction(
    params.knex,
    async (trx: Knex.Transaction) => {
      const db = tenantDb(trx, params.tenant);
      const query = db.table('recurring_service_periods as rsp');
      db.tenantJoin(query, 'contract_lines as cl', 'cl.contract_line_id', 'rsp.obligation_id');
      db.tenantJoin(query, 'contracts as ct', 'ct.contract_id', 'cl.contract_id');
      db.tenantJoin(query, 'clients as c', 'c.client_id', 'ct.owner_client_id');

      return query
        .where({
          'rsp.cadence_owner': 'client',
          'c.client_id': params.clientId,
          'rsp.invoice_window_start': normalizedWindowStart,
          'rsp.invoice_window_end': normalizedWindowEnd,
        })
        .whereNotIn('rsp.lifecycle_state', ['archived', 'superseded'])
        .orderBy('rsp.service_period_start', 'asc')
        .orderBy('rsp.revision', 'asc')
        .first('rsp.schedule_key', 'rsp.period_key');
    },
  );

  if (!recurringServicePeriod?.schedule_key || !recurringServicePeriod?.period_key) {
    throw new Error(
      'Recurring service periods were not materialized for this client billing schedule window.',
    );
  }

  return buildClientCadenceDueSelectionInput({
    clientId: params.clientId,
    scheduleKey: recurringServicePeriod.schedule_key,
    periodKey: recurringServicePeriod.period_key,
    windowStart: normalizedWindowStart,
    windowEnd: normalizedWindowEnd,
  });
}

/**
 * Resolves every live recurring obligation (anything not archived or
 * superseded) in a client's invoice window, **including obligations that are
 * already billed**. It is meant for whole-window previews such as
 * previewRecurringUnitRevisionInvoiceImpact. Generation must not select its
 * members here: a billed member trips the duplicate-invoice guard for the whole
 * request. Generation selects members through due-work
 * (getAvailableRecurringDueWork), which only offers unbilled obligations.
 * A client window can contain multiple client-cadence schedules (one per
 * contract line) plus contract-cadence lines whose invoice window coincides.
 */
async function resolveCanonicalSelectorInputsForClientWindow(params: {
  knex: Knex;
  tenant: string;
  clientId: string;
  windowStart: ISO8601String;
  windowEnd: ISO8601String;
}): Promise<IRecurringDueSelectionInput[]> {
  const normalizedWindowStart = normalizeRecurringWindowDate(params.windowStart);
  const normalizedWindowEnd = normalizeRecurringWindowDate(params.windowEnd);

  const buildWindowRowsQuery = (trx: Knex.Transaction) =>
    (() => {
      const db = tenantDb(trx, params.tenant);
      const query = db.table('recurring_service_periods as rsp');
      db.tenantJoin(query, 'contract_lines as cl', 'cl.contract_line_id', 'rsp.obligation_id');
      db.tenantJoin(query, 'contracts as ct', 'ct.contract_id', 'cl.contract_id');
      db.tenantJoin(query, 'clients as c', 'c.client_id', 'ct.owner_client_id');
      return query;
    })()
      .where({
        'c.client_id': params.clientId,
        'rsp.invoice_window_start': normalizedWindowStart,
        'rsp.invoice_window_end': normalizedWindowEnd,
      })
      .whereNotIn('rsp.lifecycle_state', ['archived', 'superseded'])
      .orderBy('rsp.service_period_start', 'asc')
      .orderBy('rsp.revision', 'asc')
      .select(
        'rsp.cadence_owner',
        'rsp.schedule_key',
        'rsp.period_key',
        'rsp.obligation_id',
        'ct.contract_id',
      );

  const windowRows = await withTransaction(
    params.knex,
    async (trx: Knex.Transaction) => {
      const clientCadenceRows = await buildWindowRowsQuery(trx)
        .where('rsp.cadence_owner', 'client');
      const contractCadenceRows = await buildWindowRowsQuery(trx)
        .where('rsp.cadence_owner', 'contract');
      return [...clientCadenceRows, ...contractCadenceRows];
    },
  );

  const selectorInputs: IRecurringDueSelectionInput[] = [];
  const seenClientCadenceKeys = new Set<string>();
  const seenContractLineIds = new Set<string>();

  for (const row of windowRows) {
    if (row.cadence_owner === 'client') {
      if (!row.schedule_key || !row.period_key) {
        continue;
      }
      const dedupeKey = `${row.schedule_key}::${row.period_key}`;
      if (seenClientCadenceKeys.has(dedupeKey)) {
        continue;
      }
      seenClientCadenceKeys.add(dedupeKey);
      selectorInputs.push(buildClientCadenceDueSelectionInput({
        clientId: params.clientId,
        scheduleKey: row.schedule_key,
        periodKey: row.period_key,
        windowStart: normalizedWindowStart,
        windowEnd: normalizedWindowEnd,
      }));
      continue;
    }

    if (!row.obligation_id || seenContractLineIds.has(row.obligation_id)) {
      continue;
    }
    seenContractLineIds.add(row.obligation_id);
    selectorInputs.push(buildContractCadenceDueSelectionInput({
      clientId: params.clientId,
      contractId: row.contract_id ?? null,
      contractLineId: row.obligation_id,
      windowStart: normalizedWindowStart,
      windowEnd: normalizedWindowEnd,
    }));
  }

  if (selectorInputs.length === 0) {
    throw new Error(
      'Recurring service periods were not materialized for this client billing schedule window.',
    );
  }

  return selectorInputs;
}

async function assertClientCadenceWindowFullyMaterialized(params: {
  knex: Knex;
  tenant: string;
  clientId: string;
  windowStart: ISO8601String;
  windowEnd: ISO8601String;
}): Promise<void> {
  const missingLineIds = await listUnmaterializedClientCadenceWindowLineIds(params);

  if (missingLineIds.length > 0) {
    throw new Error(
      'Recurring service periods were not materialized for this recurring execution window.',
    );
  }
}

async function normalizeRecurringSelectorInput(params: {
  knex: Knex;
  tenant: string;
  selectorInput: IRecurringDueSelectionInput;
}): Promise<IRecurringDueSelectionInput> {
  const normalizedWindowStart = normalizeRecurringWindowDate(
    params.selectorInput.windowStart,
  );
  const normalizedWindowEnd = normalizeRecurringWindowDate(
    params.selectorInput.windowEnd,
  );

  if (isNonPeriodSelectorInput(params.selectorInput)) {
    return buildClientCadenceDueSelectionInput({
      clientId: params.selectorInput.clientId,
      scheduleKey: params.selectorInput.executionWindow.scheduleKey ?? '',
      periodKey: params.selectorInput.executionWindow.periodKey ?? '',
      windowStart: normalizedWindowStart,
      windowEnd: normalizedWindowEnd,
    });
  }

  if (params.selectorInput.executionWindow.kind === 'client_cadence_window') {
    const recurringServicePeriod = await withTransaction(
      params.knex,
      async (trx: Knex.Transaction) => {
        const db = tenantDb(trx, params.tenant);
        const query = db.table('recurring_service_periods as rsp');
        db.tenantJoin(query, 'contract_lines as cl', 'cl.contract_line_id', 'rsp.obligation_id');
        db.tenantJoin(query, 'contracts as ct', 'ct.contract_id', 'cl.contract_id');
        db.tenantJoin(query, 'clients as c', 'c.client_id', 'ct.owner_client_id');

        return query
          .where({
            'rsp.cadence_owner': 'client',
            'rsp.schedule_key': canonicalizeRecurringServicePeriodScheduleKey(params.selectorInput.executionWindow.scheduleKey ?? ''),
            'rsp.period_key': params.selectorInput.executionWindow.periodKey,
            'rsp.invoice_window_start': normalizedWindowStart,
            'rsp.invoice_window_end': normalizedWindowEnd,
            'c.client_id': params.selectorInput.clientId,
          })
            .whereNotIn('rsp.lifecycle_state', ['archived', 'superseded'])
          .orderBy('rsp.service_period_start', 'asc')
          .orderBy('rsp.revision', 'asc')
          .first('rsp.schedule_key', 'rsp.period_key');
      },
    );

    if (!recurringServicePeriod?.schedule_key || !recurringServicePeriod?.period_key) {
      throw new Error(
        'Recurring service periods were not materialized for this recurring execution window.',
      );
    }

    await assertClientCadenceWindowFullyMaterialized({
      knex: params.knex,
      tenant: params.tenant,
      clientId: params.selectorInput.clientId,
      windowStart: normalizedWindowStart,
      windowEnd: normalizedWindowEnd,
    });

    return buildClientCadenceDueSelectionInput({
      clientId: params.selectorInput.clientId,
      scheduleKey: recurringServicePeriod.schedule_key,
      periodKey: recurringServicePeriod.period_key,
      windowStart: normalizedWindowStart,
      windowEnd: normalizedWindowEnd,
    });
  }

  if (params.selectorInput.executionWindow.kind === 'contract_cadence_window') {
    const recurringServicePeriod = await withTransaction(
      params.knex,
      async (trx: Knex.Transaction) => {
        const db = tenantDb(trx, params.tenant);
        const query = db.table('recurring_service_periods as rsp');
        db.tenantJoin(query, 'contract_lines as cl', 'cl.contract_line_id', 'rsp.obligation_id');
        db.tenantJoin(query, 'contracts as ct', 'ct.contract_id', 'cl.contract_id');
        db.tenantJoin(query, 'clients as c', 'c.client_id', 'ct.owner_client_id');

        query
          .where({
            'rsp.cadence_owner': 'contract',
            'rsp.invoice_window_start': normalizedWindowStart,
            'rsp.invoice_window_end': normalizedWindowEnd,
            'c.client_id': params.selectorInput.clientId,
          })
          .whereNotIn('rsp.lifecycle_state', ['archived', 'superseded']);

        if (params.selectorInput.executionWindow.contractId) {
          query.where({
            'ct.contract_id': params.selectorInput.executionWindow.contractId,
          });
        }

        if (params.selectorInput.executionWindow.contractLineId) {
          query.where({
            'rsp.obligation_id': params.selectorInput.executionWindow.contractLineId,
          });
        }

        return query
          .orderBy('rsp.service_period_start', 'asc')
          .orderBy('rsp.revision', 'asc')
          .first('rsp.obligation_id');
      },
    );

    if (!recurringServicePeriod?.obligation_id) {
      throw new Error(
        'Recurring service periods were not materialized for this recurring execution window.',
      );
    }

    return buildContractCadenceDueSelectionInput({
      clientId: params.selectorInput.clientId,
      contractId: params.selectorInput.executionWindow.contractId ?? null,
      contractLineId:
        params.selectorInput.executionWindow.contractLineId
        ?? recurringServicePeriod.obligation_id,
      windowStart: normalizedWindowStart,
      windowEnd: normalizedWindowEnd,
      chargeStream: params.selectorInput.executionWindow.chargeStream ?? null,
    });
  }

  return params.selectorInput;
}

/**
 * Invoice total (tax included) the way generation will compute it: automatic
 * discounts reduce both the total and the taxable base before tax, via the
 * same preview adjustments and allocation the main preview uses. Used by the
 * purchase-order overage checks so they agree with the generated invoice.
 */
async function previewInvoiceTotalAfterDiscounts(
  knex: Knex,
  tenant: string,
  charges: IBillingCharge[],
  grossTotal: number,
  clientId: string,
  cycleEnd: ISO8601String,
  defaultTaxRegion: string,
  currencyCode: string,
): Promise<number> {
  const adjustments = await previewAutomaticInvoiceDiscounts(
    knex, tenant, clientId, charges, (await resolveTenantToday(knex, tenant)).toString(),
  );
  const tax = await calculatePreviewTaxAfterDiscounts(
    charges,
    clientId,
    cycleEnd,
    defaultTaxRegion,
    currencyCode,
    { discounts: adjustments.discounts, chargeItemIds: adjustments.chargeItemIds },
  );
  const discountTotal = adjustments.discounts.reduce((sum, discount) => sum + Math.abs(Number(discount.amount) || 0), 0);
  return Math.trunc(Math.max(0, grossTotal - discountTotal) + tax);
}

function parseClientContractLineIdFromScheduleKey(scheduleKey: string | null | undefined): string | null {
  const parsed = parseRecurringServicePeriodScheduleKey(scheduleKey);
  return parsed?.cadenceOwner === 'client' ? parsed.obligationId : null;
}

function parseUnresolvedSelectionFromScheduleKey(scheduleKey: string | null | undefined): {
  chargeType: 'time' | 'usage';
  recordId: string;
} | null {
  if (!scheduleKey) {
    return null;
  }

  // Keep `non_contract` parse support only for historical schedule keys.
  const match = scheduleKey.match(/:(?:unresolved|non_contract):(time|usage):([^:]+)$/);
  if (!match?.[1] || !match?.[2]) {
    return null;
  }

  return {
    chargeType: match[1] as 'time' | 'usage',
    recordId: match[2],
  };
}

/**
 * `schedule:{tenant}:prepaid_block:{issuanceId}` identifies a scheduled Prepaid
 * Block issuance (contract_line_block_issuances), not a recurring obligation.
 * Like unresolved time/usage keys it rides in a client-cadence selector and has
 * no recurring_service_periods rows.
 */
function parsePrepaidBlockSelectionFromScheduleKey(
  scheduleKey: string | null | undefined,
): { issuanceId: string } | null {
  if (!scheduleKey) {
    return null;
  }
  const match = scheduleKey.match(/^schedule:[^:]+:prepaid_block:([^:]+)$/);
  return match?.[1] ? { issuanceId: match[1] } : null;
}

function isPrepaidBlockSelectorInput(selectorInput: IRecurringDueSelectionInput): boolean {
  return (
    selectorInput.executionWindow.kind === 'client_cadence_window'
    && Boolean(
      parsePrepaidBlockSelectionFromScheduleKey(selectorInput.executionWindow.scheduleKey ?? null),
    )
  );
}

/** Selectors that identify source records rather than persisted recurring obligations. */
function isNonPeriodSelectorInput(selectorInput: IRecurringDueSelectionInput): boolean {
  return isUnresolvedSelectorInput(selectorInput) || isPrepaidBlockSelectorInput(selectorInput);
}

function isUnresolvedSelectorInput(selectorInput: IRecurringDueSelectionInput): boolean {
  if (selectorInput.executionWindow.kind !== 'client_cadence_window') {
    return false;
  }

  return Boolean(
    parseUnresolvedSelectionFromScheduleKey(selectorInput.executionWindow.scheduleKey ?? null),
  );
}

function getSelectedRecurringObligationIdFromSelectorInput(
  selectorInput: IRecurringDueSelectionInput,
): string {
  const executionWindow = selectorInput.executionWindow;
  if (executionWindow.kind === 'client_cadence_window') {
    const nonContractSelection = parseUnresolvedSelectionFromScheduleKey(
      executionWindow.scheduleKey,
    );
    const prepaidBlockSelection = parsePrepaidBlockSelectionFromScheduleKey(
      executionWindow.scheduleKey,
    );
    if (prepaidBlockSelection) {
      return `__prepaid_block__:${prepaidBlockSelection.issuanceId}`;
    }
    if (nonContractSelection) {
      return `__unresolved__:${nonContractSelection.chargeType}:${nonContractSelection.recordId}`;
    }

    const selectedClientContractLineId = parseClientContractLineIdFromScheduleKey(
      executionWindow.scheduleKey,
    );
    if (!selectedClientContractLineId) {
      throw new Error(
        'Recurring selector input is missing client-cadence assignment identity (schedule key).',
      );
    }
    return selectedClientContractLineId;
  }

  if (executionWindow.kind === 'contract_cadence_window') {
    const selectedContractLineId = executionWindow.contractLineId;
    if (!selectedContractLineId) {
      throw new Error(
        'Recurring selector input is missing contract-cadence assignment identity (contract line).',
      );
    }
    return selectedContractLineId;
  }

  throw new Error('Recurring selector input execution window kind is not supported.');
}

/**
 * Scopes the engine's selections to the selected obligations. Selections are
 * keyed by line, then stream, so scoping by line keeps every stream of a
 * selected line (a line is due when any of its streams is).
 */
function scopeRecurringTimingSelectionsForSelectorInputs(
  recurringTimingSelections: Record<string, unknown>,
  selectorInputs: IRecurringDueSelectionInput[],
): Record<string, unknown> {
  const matchesObligationId = (obligationId: string, selectedId: string): boolean => {
    return (
      obligationId === selectedId
      || obligationId.endsWith(`:${selectedId}`)
      || obligationId.endsWith(`-${selectedId}`)
    );
  };

  const selectedObligationIds = Array.from(
    new Set(selectorInputs.map(getSelectedRecurringObligationIdFromSelectorInput)),
  );
  const selectedContractObligationIds = selectedObligationIds.filter(
    (obligationId) =>
      !obligationId.startsWith('__unresolved__:') && !obligationId.startsWith('__prepaid_block__:'),
  );
  const selectionEntries = Object.entries(recurringTimingSelections ?? {});
  if (selectionEntries.length === 0) {
    return recurringTimingSelections ?? {};
  }

  if (selectedContractObligationIds.length === 0) {
    return {};
  }

  const scoped = Object.fromEntries(
    selectionEntries.filter(([obligationId]) =>
      selectedContractObligationIds.some((selectedId) =>
        matchesObligationId(obligationId, selectedId),
      ),
    ),
  );
  if (Object.keys(scoped).length === 0) {
    throw new Error(
      'Recurring service periods were not materialized for this recurring execution window.',
    );
  }
  return scoped;
}

function assertSameRecurringSelectionWindow(
  selectorInputs: IRecurringDueSelectionInput[],
): IRecurringDueSelectionInput {
  if (selectorInputs.length === 0) {
    throw new Error('No recurring execution windows selected');
  }

  const first = selectorInputs[0];
  const hasMismatchedWindow = selectorInputs.some((selectorInput) =>
    selectorInput.clientId !== first.clientId
    || selectorInput.windowStart !== first.windowStart
    || selectorInput.windowEnd !== first.windowEnd,
  );
  if (hasMismatchedWindow) {
    throw new Error(
      'Grouped recurring selection inputs must share the same client and invoice window.',
    );
  }
  return first;
}

async function resolveApprovalBlockerRowsForSelectorInputs(params: {
  knex: Knex;
  tenant: string;
  selectorInputs: IRecurringDueSelectionInput[];
}): Promise<Array<{
  executionIdentityKey: string;
  clientId: string;
  servicePeriodStart: ISO8601String;
  servicePeriodEnd: ISO8601String;
  contractLineId?: string | null;
  scheduleKey?: string | null;
}>> {
  const canonicalSelection = assertSameRecurringSelectionWindow(params.selectorInputs);
  const resolvedRows: Array<{
    executionIdentityKey: string;
    clientId: string;
    servicePeriodStart: ISO8601String;
    servicePeriodEnd: ISO8601String;
    contractLineId?: string | null;
    scheduleKey?: string | null;
  }> = [];

  // A mixed-charge window is blocked in full by its unapproved time (T003/T008):
  // any selection that touches a persisted period, or carries unresolved time,
  // checks the whole window. Only a selection made solely of source-record rows
  // that owe no time (prepaid_block issuances, usage) skips the lookup: a block
  // charge does not depend on time, so block rows alone must not inherit the
  // window's other lines' unapproved entries.
  const selectsPersistedPeriod = params.selectorInputs.some((selectorInput) => !isNonPeriodSelectorInput(selectorInput));
  const checksWholeWindow = selectsPersistedPeriod || params.selectorInputs.some(isUnresolvedSelectorInput);
  const persistedWindowRows = !checksWholeWindow ? [] : await withTransaction(params.knex, async (trx: Knex.Transaction) => {
    const db = tenantDb(trx, params.tenant);
    const query = db.table('recurring_service_periods as rsp');
    db.tenantJoin(query, 'contract_lines as cl', 'cl.contract_line_id', 'rsp.obligation_id');
    db.tenantJoin(query, 'contracts as ct', 'ct.contract_id', 'cl.contract_id');

    return query
      .where('ct.owner_client_id', canonicalSelection.clientId)
      .where('rsp.invoice_window_start', canonicalSelection.windowStart)
      .where('rsp.invoice_window_end', canonicalSelection.windowEnd)
      .whereIn('rsp.lifecycle_state', [...DEFAULT_RECURRING_SERVICE_PERIOD_DUE_SELECTION_STATES])
      .select('rsp.obligation_id', 'rsp.service_period_start', 'rsp.service_period_end', 'rsp.schedule_key');
  });

  for (const row of persistedWindowRows) {
    resolvedRows.push({
      executionIdentityKey: canonicalSelection.executionWindow.identityKey,
      clientId: canonicalSelection.clientId,
      servicePeriodStart: row.service_period_start,
      servicePeriodEnd: row.service_period_end,
      contractLineId: row.obligation_id ?? null,
      scheduleKey: row.schedule_key ?? null,
    });
  }

  for (const selectorInput of params.selectorInputs) {
    const executionWindow = selectorInput.executionWindow;
    const unresolvedSelection = parseUnresolvedSelectionFromScheduleKey(
      executionWindow.kind === 'client_cadence_window'
        ? executionWindow.scheduleKey ?? null
        : null,
    );

    if (unresolvedSelection?.chargeType === 'time') {
      resolvedRows.push({
        executionIdentityKey: canonicalSelection.executionWindow.identityKey,
        clientId: selectorInput.clientId,
        servicePeriodStart: selectorInput.windowStart,
        servicePeriodEnd: selectorInput.windowEnd,
        scheduleKey: executionWindow.scheduleKey ?? null,
      });
    }
  }

  return resolvedRows;
}

export async function calculateBillingForSelectionInputs(input: {
  billingEngine: BillingEngine;
  selectorInputs: IRecurringDueSelectionInput[];
}) {
  const canonicalSelection = assertSameRecurringSelectionWindow(input.selectorInputs);
  const selectedNonContractSelections = input.selectorInputs
    .map((selectorInput) =>
      parseUnresolvedSelectionFromScheduleKey(
        selectorInput.executionWindow.kind === 'client_cadence_window'
          ? selectorInput.executionWindow.scheduleKey ?? null
          : null,
      ),
    )
    .filter((selection): selection is { chargeType: 'time' | 'usage'; recordId: string } =>
      Boolean(selection),
    );
  const nonContractTimeEntryIds = selectedNonContractSelections
    .filter((selection) => selection.chargeType === 'time')
    .map((selection) => selection.recordId);
  const nonContractUsageRecordIds = selectedNonContractSelections
    .filter((selection) => selection.chargeType === 'usage')
    .map((selection) => selection.recordId);

  const prepaidBlockIssuanceIds = Array.from(
    new Set(
      input.selectorInputs
        .map((selectorInput) =>
          parsePrepaidBlockSelectionFromScheduleKey(
            selectorInput.executionWindow.kind === 'client_cadence_window'
              ? selectorInput.executionWindow.scheduleKey ?? null
              : null,
          ),
        )
        .filter((selection): selection is { issuanceId: string } => Boolean(selection))
        .map((selection) => selection.issuanceId),
    ),
  );

  // A selection made only of source-record rows (unresolved time/usage, prepaid
  // block issuances) selects no persisted periods, and scoping below would
  // discard them anyway. Skipping the lookup also lets a client whose only live
  // line is an Hourly / Prepaid Block line (which has no materialized periods)
  // generate instead of failing the "not materialized" guard.
  const selectsPersistedPeriods = input.selectorInputs.some((selectorInput) => !isNonPeriodSelectorInput(selectorInput));
  const recurringTimingSelections = selectsPersistedPeriods
    ? await input.billingEngine.selectDueRecurringServicePeriodsForBillingWindow(
      canonicalSelection.clientId,
      canonicalSelection.windowStart,
      canonicalSelection.windowEnd,
    )
    : {};
  const scopedRecurringTimingSelections = scopeRecurringTimingSelectionsForSelectorInputs(
    recurringTimingSelections,
    input.selectorInputs,
  );

  return input.billingEngine.calculateBillingForExecutionWindow(
    canonicalSelection.clientId,
    canonicalSelection.windowStart,
    canonicalSelection.windowEnd,
    {
      recurringTimingSelections: scopedRecurringTimingSelections,
      recurringTimingSelectionSource: 'persisted',
      ...(prepaidBlockIssuanceIds.length > 0
        ? { prepaidBlockSelection: { issuanceIds: prepaidBlockIssuanceIds } }
        : {}),
      nonContractSelection: {
        include: selectedNonContractSelections.length > 0,
        timeEntryIds: nonContractTimeEntryIds,
        usageRecordIds: nonContractUsageRecordIds,
      },
    },
  );
}

class RollbackReconciliation extends Error {
  constructor(readonly billingResult: IBillingResult) {
    super('Reconciliation was intentionally rolled back after calculation.');
    this.name = 'RollbackReconciliation';
  }
}

/**
 * Reconcile only at an explicit billing boundary. Generation commits the
 * reconciliation transaction after calculation; preview and PO checks throw a
 * sentinel so the same calculation sees the writes but the transaction rolls
 * them back before returning.
 */
async function calculateBillingWithReconciledAttribution(params: {
  knex: Knex;
  tenant: string;
  selectorInputs: IRecurringDueSelectionInput[];
  persistReconciliation: boolean;
}): Promise<IBillingResult> {
  const canonicalSelection = assertSameRecurringSelectionWindow(params.selectorInputs);

  // Arrears periods are billed in a window AFTER the service period they cover,
  // and the loaders read activity by service period. Reconcile the union of the
  // invoice window and the service periods being billed, otherwise activity in
  // an arrears period (every Hourly/Usage period) is never attributed.
  const servicePeriodRows = await resolveApprovalBlockerRowsForSelectorInputs({
    knex: params.knex,
    tenant: params.tenant,
    selectorInputs: params.selectorInputs,
  });
  const toDateOnlyString = (value: unknown): string =>
    value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);
  const reconcileStarts = [
    canonicalSelection.windowStart,
    ...servicePeriodRows.map((row) => toDateOnlyString(row.servicePeriodStart)),
  ].sort();
  const reconcileEnds = [
    canonicalSelection.windowEnd,
    ...servicePeriodRows.map((row) => toDateOnlyString(row.servicePeriodEnd)),
  ].sort();
  const reconcileWindowStart = reconcileStarts[0];
  const reconcileWindowEnd = reconcileEnds[reconcileEnds.length - 1];

  try {
    return await withTransaction(params.knex, async (trx: Knex.Transaction) => {
      await reconcileWindowAttribution({
        trx,
        tenant: params.tenant,
        clientId: canonicalSelection.clientId,
        windowStart: reconcileWindowStart,
        windowEnd: reconcileWindowEnd,
      });

      await lockTenantBilling(trx, params.tenant);
      const billingResult = await calculateBillingForSelectionInputs({
        billingEngine: BillingEngine.forTransaction(trx, params.tenant),
        selectorInputs: params.selectorInputs,
      });

      billingResult.expectedUsagePeriodTotals = await bindUsagePeriodTotalInputs(
        trx, params.tenant, canonicalSelection.clientId, billingResult.charges, billingResult.usageServicePeriodStatuses,
      );
      if (params.persistReconciliation && billingResult.error) {
        throw buildBillingResultError(billingResult, canonicalSelection);
      }
      if (!params.persistReconciliation) {
        throw new RollbackReconciliation(billingResult);
      }
      return billingResult;
    });
  } catch (error) {
    if (error instanceof RollbackReconciliation) {
      return error.billingResult;
    }
    throw error;
  }
}

export async function calculateBillingForSelectionInput(input: {
  billingEngine: BillingEngine;
  selectorInput: IRecurringDueSelectionInput;
}) {
  return calculateBillingForSelectionInputs({
    billingEngine: input.billingEngine,
    selectorInputs: [input.selectorInput],
  });
}

export type PurchaseOrderOverageDecision = 'allow' | 'skip';

export type PurchaseOrderOverageResult = {
  client_contract_id: string;
  po_number: string | null;
  authorized_cents: number;
  consumed_cents: number;
  remaining_cents: number;
  invoice_total_cents: number;
  overage_cents: number;
};

async function getPurchaseOrderOverageForSelectionInputInternal(params: {
  knex: Knex;
  tenant: string;
  selectorInput: IRecurringDueSelectionInput;
}): Promise<PurchaseOrderOverageResult | null> {
  const { knex, tenant } = params;
  const selectorInput = await normalizeRecurringSelectorInput(params);
  const client_id = selectorInput.clientId;
  const cycleEnd = selectorInput.windowEnd;

  const billingResult = await calculateBillingWithReconciledAttribution({
    knex,
    tenant,
    selectorInputs: [selectorInput],
    persistReconciliation: false,
  });
  if (billingResult.error) {
    throw new Error(billingResult.error);
  }

  const clientContractId = getSingleClientContractIdFromCharges(billingResult.charges);
  if (!clientContractId) {
    return null;
  }

  const poContext = await getClientContractPurchaseOrderContext({
    knex,
    tenant,
    clientContractId,
  });

  if (poContext.po_amount == null) {
    return null;
  }

  const client = await getClientDetails(knex, tenant, client_id);
  const defaultRegion = await getClientDefaultTaxRegionCode(knex, tenant, client_id);
  const invoiceTotal = await previewInvoiceTotalAfterDiscounts(
    knex,
    tenant,
    billingResult.charges,
    billingResult.totalAmount,
    client_id,
    cycleEnd,
    defaultRegion || client?.tax_region || '',
    billingResult.currency_code || 'USD',
  );

  const consumed = await getPurchaseOrderConsumedCents({ knex, tenant, clientContractId });
  const computed = computePurchaseOrderOverage({
    authorizedCents: poContext.po_amount,
    consumedCents: consumed,
    invoiceTotalCents: invoiceTotal,
  });

  return {
    client_contract_id: clientContractId,
    po_number: poContext.po_number,
    authorized_cents: computed.authorizedCents,
    consumed_cents: computed.consumedCents,
    remaining_cents: computed.remainingCents,
    invoice_total_cents: computed.invoiceTotalCents,
    overage_cents: computed.overageCents,
  };
}

export const getPurchaseOrderOverageForSelectionInput = withAuth(async (
  user,
  { tenant },
  selectorInput: IRecurringDueSelectionInput,
): Promise<PurchaseOrderOverageResult | null | InvoiceGenerationActionError> => {
  return withInvoiceGenerationActionErrors(async () => {
  const { knex } = await createTenantKnex();

  if (!await hasPermission(user, 'invoice', 'create') && !await hasPermission(user, 'invoice', 'generate')) {
    throw new Error('Permission denied: Cannot generate invoices');
  }

  return getPurchaseOrderOverageForSelectionInputInternal({
    knex,
    tenant,
    selectorInput,
  });
  });
});

export const getPurchaseOrderOverageForBillingCycle = withAuth(async (
  user,
  { tenant },
  billing_cycle_id: string
): Promise<PurchaseOrderOverageResult | null | InvoiceGenerationActionError> => {
  return withInvoiceGenerationActionErrors(async () => {
  const { knex } = await createTenantKnex();

  const billingCycle = await withTransaction(knex, async (trx: Knex.Transaction) => {
    if (!await hasPermission(user, 'invoice', 'create', trx) && !await hasPermission(user, 'invoice', 'generate', trx)) {
      throw new Error('Permission denied: Cannot generate invoices');
    }

    return await tenantDb(trx, tenant).table('client_billing_cycles')
      .where({ billing_cycle_id })
      .first();
  });

  if (!billingCycle) {
    throw new Error('Billing cycle not found');
  }

  const { client_id, period_start_date, period_end_date, effective_date } = billingCycle;

  let cycleStart: ISO8601String;
  let cycleEnd: ISO8601String;

  if (period_start_date && period_end_date) {
    cycleStart = toISOTimestamp(toPlainDate(period_start_date));
    cycleEnd = toISOTimestamp(toPlainDate(period_end_date));
  } else if (effective_date) {
    const effectiveDateUTC = toISOTimestamp(toPlainDate(effective_date));
    cycleStart = effectiveDateUTC;
    cycleEnd = unwrapBillingHelperResult(await getNextBillingDate(client_id, effectiveDateUTC));
  } else {
    throw new Error('Invalid billing cycle dates');
  }

  return getPurchaseOrderOverageForSelectionInputInternal({
    knex,
    tenant,
    selectorInput: await resolveCanonicalClientCadenceSelectorInput({
      knex,
      tenant,
      clientId: client_id,
      windowStart: cycleStart,
      windowEnd: cycleEnd,
    }),
  });
  });
});

// TODO: Move to billingAndTax.ts
async function calculateChargeDetails(
  charge: IBillingCharge,
  clientId: string,
  endDate: ISO8601String,
  taxService: TaxService,
  defaultTaxRegion: string,
  currencyCode: string
): Promise<{ netAmount: number; taxCalculationResult: ITaxCalculationResult }> {
  let netAmount: number;

  if ('overageHours' in charge && 'overageRate' in charge) {
    const bucketCharge = charge as IBucketCharge;
    netAmount = bucketCharge.overageHours > 0 ? Math.ceil(bucketCharge.total) : 0;
  } else {
    netAmount = Math.ceil(charge.total);
  }

  let taxCalculationResult: ITaxCalculationResult;

  // Check if it's a fixed price charge with pre-calculated tax
  if (isFixedPriceCharge(charge) && charge.tax_amount !== undefined && charge.tax_rate !== undefined) {
    // Use the pre-calculated tax from BillingEngine for fixed fee charges
    taxCalculationResult = {
      taxAmount: charge.tax_amount,
      taxRate: charge.tax_rate,
    };
  } else {
    // Otherwise, calculate tax (for time, usage, etc., or if fixed fee somehow missed pre-calc)
    taxCalculationResult = charge.is_taxable !== false && netAmount > 0
      ? await taxService.calculateTax(
        clientId,
        netAmount,
        endDate,
        charge.tax_region || defaultTaxRegion,
        true,
        currencyCode
      )
      : { taxAmount: 0, taxRate: 0 };
  }
  return { netAmount, taxCalculationResult };
}

// Adapter function to convert data to WasmInvoiceViewModel
async function adaptToWasmViewModel(
  billingResult: IBillingResult,
  client: IClientWithLocation | null,
  invoiceItems: IInvoiceCharge[],
  dueDate: string,
  previewTax: number,
  tenant: string | null // Added tenant for fetching tenant client info
): Promise<WasmInvoiceViewModel> {
  // Tenant party (name, address, Settings > Branding logo) comes from the same
  // adapter the invoice screen view and the PDF use.
  let tenantClientInfo: { name: any; address: any; logoUrl: string | null } | null = null;
  let poNumber: string | null = null;
  if (tenant) {
    const { knex } = await createTenantKnex(tenant); // Get knex instance again if needed
    const tenantParty = await fetchTenantParty(knex, tenant);
    if (tenantParty) {
      tenantClientInfo = {
        name: tenantParty.name,
        address: tenantParty.address || 'N/A',
        logoUrl: tenantParty.logo_url,
      };
    }

    const clientContractId = getSingleClientContractIdFromCharges(billingResult.charges);
    if (clientContractId) {
      poNumber = (await getClientContractPurchaseOrderContext({ knex, tenant, clientContractId })).po_number;
    }
  }

  for (const item of invoiceItems) {
    if (item.time_entry_links) {
      item.tenant = tenant;
      item.time_entry_links = item.time_entry_links.map((link) => ({ ...link, itemId: item.item_id, invoiceId: item.invoice_id, tenant }));
    }
  }
  // Use the same signed, rounded discount lines as invoice persistence. Tax
  // remains the existing engine policy; scheduling does not change that policy.
  const discountItems = billingResult.discounts.map((discount) => {
    const amount = Math.round(-(discount.amount || 0));
    return { id: `preview-discount-${discount.discount_id}`, description: discount.discount_name,
      quantity: 1, unitPrice: amount, total: amount, isDiscount: true };
  });
  const discountAdjustment = discountItems.reduce((sum, item) => sum + item.total, 0);
  const previewViewModelItems = [...invoiceItems.map(buildPreviewViewModelItem), ...discountItems];

  const previewViewModel: WasmInvoiceViewModel = {
    invoiceNumber: 'PREVIEW',
    issueDate: toISODate(
      tenant
        ? await resolveTenantToday((await createTenantKnex(tenant)).knex, tenant)
        : Temporal.Now.plainDateISO(),
    ),
    dueDate: dueDate,
    currencyCode: billingResult.currency_code || 'USD',
    poNumber,
    customer: {
      name: client?.client_name || 'N/A',
      address: client?.location_address || 'N/A',
    },
    tenantClient: tenantClientInfo, // Use fetched tenant client info
    items: previewViewModelItems,
    subtotal: billingResult.totalAmount + discountAdjustment,
    tax: previewTax,
    total: billingResult.totalAmount + discountAdjustment + previewTax,
    // notes: undefined, // Add if needed
  };

  // Same collection builder as the persisted-invoice read path, so the
  // preview's ticket-level detail matches the generated PDF by construction.
  attachInvoiceTimeCollections(previewViewModel, invoiceItems);
  applyInvoiceDiscountSummary(previewViewModel);

  return previewViewModel;
}

export type RecurringRevisionInvoiceImpact = {
  success: true;
  before: WasmInvoiceViewModel;
  after: WasmInvoiceViewModel;
  windowStart: string;
  windowEnd: string;
} | { success: false; error: string };

/** Calculate a proposed revision through the invoice pipeline, without saving it. */
export const previewRecurringRevisionInvoiceImpact = withAuth(async (
  user, { tenant }, input: IContractLineUnitPricingRevisionInput,
): Promise<RecurringRevisionInvoiceImpact> => {
  if (!await hasPermission(user, 'billing', 'update') ||
      (!await hasPermission(user, 'invoice', 'create') && !await hasPermission(user, 'invoice', 'generate'))) {
    return { success: false, error: 'Permission denied: billing update and invoice preview access required.' };
  }
  const { knex } = await createTenantKnex();
  // Carry the result out through rollback, including when the caller already
  // has a transaction. Neither a revision nor its history may survive preview.
  class PreviewRollback extends Error {
    constructor(readonly result: RecurringRevisionInvoiceImpact) { super('Preview rollback'); }
  }
  try {
    await knex.transaction(async (trx: Knex.Transaction) => {
      await lockTenantBilling(trx, tenant);
      const db = tenantDb(trx, tenant);
      const config = await db.table('contract_line_service_configuration as cfg')
        .join('contract_line_service_fixed_config as fc', function () {
          this.on('fc.config_id', 'cfg.config_id').andOn('fc.tenant', 'cfg.tenant');
        }).join('service_catalog as sc', function () {
          this.on('sc.service_id', 'cfg.service_id').andOn('sc.tenant', 'cfg.tenant');
        }).where({ 'cfg.config_id': input.config_id, 'cfg.contract_line_id': input.contract_line_id,
          'cfg.service_id': input.service_id })
        .first('cfg.configuration_type', 'fc.pricing_basis', 'sc.item_kind');
      const kind = config && resolveRecurringUnitKind({ configurationType: config.configuration_type,
        pricingBasis: config.pricing_basis, itemKind: config.item_kind });
      if (!kind) throw new Error('This item does not support recurring quantity changes.');
      // Resolve the invoice window from the period the true-up actually lands
      // on: for a mid-period change that is the period containing the change
      // date, not the next standing boundary. Boundary-only previews keep the
      // selected period.
      const windowAnchor =
        input.allow_mid_period && input.mid_period_effective_date
          ? String(input.mid_period_effective_date)
          : String(input.effective_period_start);
      const period = await db.table('recurring_service_periods as rsp')
        .join('contract_lines as cl', function () {
          this.on('cl.contract_line_id', '=', 'rsp.obligation_id').andOn('cl.tenant', '=', 'rsp.tenant');
        }).join('contracts as ct', function () {
          this.on('ct.contract_id', '=', 'cl.contract_id').andOn('ct.tenant', '=', 'cl.tenant');
        }).where({ 'rsp.obligation_id': input.contract_line_id })
        .where('rsp.service_period_start', '<=', windowAnchor)
        .andWhere('rsp.service_period_end', '>', windowAnchor)
        .whereNotIn('rsp.lifecycle_state', ['archived', 'superseded'])
        .first('rsp.invoice_window_start', 'rsp.invoice_window_end', 'ct.owner_client_id');
      if (!period) throw new Error('No service period is available for this boundary. Prepare service periods in Billing, then retry the preview.');
      const windowStart = normalizeRecurringWindowDate(period.invoice_window_start);
      const windowEnd = normalizeRecurringWindowDate(period.invoice_window_end);
      const selectorInputs = await resolveCanonicalSelectorInputsForClientWindow({
        knex: trx, tenant, clientId: period.owner_client_id, windowStart, windowEnd,
      });
      const before = await buildPreviewInvoiceForSelectionInputs({ knex: trx, tenant, selectorInputs });
      const scheduled = await scheduleRecurringUnitRevisionInTransaction({
        trx, tenant, userId: user.user_id, kind,
        contractLineId: input.contract_line_id, serviceId: input.service_id, configId: input.config_id,
        quantity: input.quantity, pricePolicy: input.price_policy ?? 'override',
        unitRateCents: input.unit_rate_cents, effectivePeriodStart: input.effective_period_start,
        allowMidPeriod: Boolean(input.allow_mid_period),
        midPeriodEffectiveDate: input.mid_period_effective_date ?? null,
        expectedVersion: input.expected_version,
      });
      if (!scheduled.ok) throw new Error(scheduled.error);
      const after = await buildPreviewInvoiceForSelectionInputs({ knex: trx, tenant, selectorInputs });
      throw new PreviewRollback({ success: true, before: before.viewModel, after: after.viewModel, windowStart, windowEnd });
    });
    return { success: false, error: 'Invoice impact could not be calculated.' };
  } catch (error) {
    if (error instanceof PreviewRollback) return error.result;
    return { success: false, error: error instanceof Error ? error.message : 'Invoice impact could not be calculated.' };
  }
});

interface BuiltPreviewInvoice {
  billingProfileId: string;
  viewModel: WasmInvoiceViewModel;
  /**
   * Usage-billed services in the previewed window whose due service period has
   * no eligible usage record. Present alongside a successful preview when the
   * window still has other charges (a window with no charges at all fails with
   * the coded USAGE_RECORDS_MISSING error instead).
   */
  usageServicePeriodStatuses?: IUsageServicePeriodStatus[];
  /**
   * Full previewed identity (row, revision, quantity, priced amount) of every
   * period-total-backed usage charge, for the caller to hand back to
   * generation so finalization refuses when a report or its pricing changed
   * after the preview.
   */
  expectedUsagePeriodTotals?: IExpectedUsagePeriodTotal[];
  /**
   * Recurring revision/catalog sources every charge was priced from, for the
   * caller to hand back to generation so finalization refuses when a scheduled
   * revision or its catalog source changed after the preview. Always present
   * after a successful preview — an empty array means the preview reviewed no
   * scheduled sources, which generation treats as a reviewed (empty) set.
   */
  expectedRecurringPricingSources: IExpectedRecurringPricingSource[];
  /** Set when the billed client/profile has no address to email the invoice to. */
  billingEmailWarning?: InvoiceBillingEmailWarning;
}

async function buildPreviewInvoiceForSelectionInputs(params: {
  knex: Knex;
  tenant: string;
  selectorInputs: IRecurringDueSelectionInput[];
  /**
   * Explicit invoice destination. When omitted, resolve it from the selected
   * work, using the client's default only when the work has no separate destination.
   */
  billingProfileId?: string | null;
  /**
   * Fold each Fixed line's per-service charges into one bundle item (the shape
   * generation persists) so template renderers show the same layout as the
   * final invoice. Off by default: the Automatic Invoices dialog is an operator
   * table that keeps the per-service view.
   */
  consolidateFixedBundles?: boolean;
}): Promise<BuiltPreviewInvoice> {
  const { knex, tenant, selectorInputs } = params;
  const canonicalSelection = assertSameRecurringSelectionWindow(selectorInputs);
  const client_id = canonicalSelection.clientId;
  const selectedProfileId = await resolveRecurringSelectionBillingProfileId(
    knex,
    tenant,
    selectorInputs,
    { billingProfileId: params.billingProfileId },
  );
  const cycleEnd = canonicalSelection.windowEnd;
  const previewInvoiceKey = selectorInputs
    .map((selectorInput) => selectorInput.executionWindow.identityKey)
    .sort()
    .join('|');

  const clientForValidation = await tenantDb(knex, tenant).table('clients')
    .where({ client_id })
    .select('client_name')
    .first();

  // Advisory: the preview still renders without an address, the dialog just
  // warns that the invoice cannot be emailed or paid online until one is set.
  let billingEmailWarning: InvoiceBillingEmailWarning | undefined;
  if (clientForValidation) {
    const emailValidation = await validateClientBillingEmail(
      knex,
      tenant,
      client_id,
      clientForValidation.client_name,
      selectedProfileId,
    );
    if (!emailValidation.valid) {
      billingEmailWarning = {
        code: 'NO_BILLING_EMAIL',
        params: { clientName: clientForValidation.client_name },
      };
    }
  }

  const billingResult = await calculateBillingWithReconciledAttribution({
    knex,
    tenant,
    selectorInputs,
    persistReconciliation: false,
  });

  if (billingResult.error) {
    throw withRecurringWindowErrorContext(
      buildBillingResultError(billingResult, canonicalSelection),
      canonicalSelection,
    );
  }

  if (billingResult.fixedLineBlockers && billingResult.fixedLineBlockers.length > 0) {
    // An unpriceable fixed line is named even when other charges exist: the
    // preview must not present a short invoice as the full amount due.
    throw withRecurringWindowErrorContext(
      buildFixedLineBlockerError(billingResult.fixedLineBlockers),
      canonicalSelection,
    );
  }

  if (billingResult.charges.length === 0) {
    const usageStatuses = billingResult.usageServicePeriodStatuses ?? [];
    const calculationErrorStatuses = usageStatuses.filter(
      (status) => status.status === 'calculation_error',
    );
    if (calculationErrorStatuses.length > 0) {
      // Recorded usage that could not be priced is a calculation error, never
      // "record usage": fail with the typed pricing state.
      throw withRecurringWindowErrorContext(
        buildUsageCalculationError(calculationErrorStatuses),
        canonicalSelection,
      );
    }
    const missingUsageStatuses = selectUnreportedUsageStatuses(usageStatuses);
    if (missingUsageStatuses.length > 0) {
      // Not a generic empty preview: usage-billed services are due but have no
      // usage records for the period. Fail with the coded, actionable state.
      // Other typed states (already invoiced, attribution excluded) never
      // masquerade as missing usage.
      throw withRecurringWindowErrorContext(
        buildMissingUsageRecordsError(missingUsageStatuses),
        canonicalSelection,
      );
    }
    // Explicit zero, already invoiced, and excluded attribution remain visible evidence.
    if (usageStatuses.length === 0) {
      throw withRecurringWindowErrorContext(
        buildNoBillableActivityError(billingResult, canonicalSelection),
        canonicalSelection,
      );
    }
  }

  const client = await getClientDetails(knex, tenant, client_id);
  const previewInvoiceDate = (await resolveTenantToday(knex, tenant)).toString();
  // Same resolution as generation: the profile's terms and payment method,
  // inheriting the client's field by field.
  const previewBillingIdentity = await resolveEffectiveBillingIdentity(
    knex,
    tenant,
    client_id,
    selectedProfileId,
  );
  const due_date = dueDateForPaymentTerms(previewInvoiceDate, previewBillingIdentity.paymentTerms);
  const previewProfileScope = await resolveInvoiceProfileScope(
    knex,
    tenant,
    client_id,
    selectedProfileId,
  );
  assertSelectionChargesFitProfileScope(billingResult.charges, previewProfileScope);
  const previewCharges = scopeChargesToProfile(billingResult.charges, previewProfileScope);
  if (billingResult.charges.length > 0 && previewCharges.length === 0) {
    throw withRecurringWindowErrorContext(
      new Error('The selected billing profile has no eligible charges in this recurring window.'),
      canonicalSelection,
    );
  }
  const chargesByContractGroup: { [key: string]: IBillingCharge[] } = {};
  const chargesByProjectGroup: { [key: string]: IBillingCharge[] } = {};
  const nonContractAssociatedCharges: IBillingCharge[] = [];

  for (const charge of previewCharges) {
    const projectMetadata = getProjectChargeMetadata(charge);
    if (projectMetadata) {
      if (!chargesByProjectGroup[projectMetadata.projectId]) {
        chargesByProjectGroup[projectMetadata.projectId] = [];
      }
      chargesByProjectGroup[projectMetadata.projectId].push(charge);
    } else if (charge.client_contract_id && charge.contract_name) {
      const contractKey = charge.contract_name;
      if (!chargesByContractGroup[contractKey]) {
        chargesByContractGroup[contractKey] = [];
      }
      chargesByContractGroup[contractKey].push(charge);
    } else {
      nonContractAssociatedCharges.push(charge);
    }
  }

  const invoiceItems: IInvoiceCharge[] = [];

  nonContractAssociatedCharges.forEach(charge => {
    const recurringSummary = resolvePreviewRecurringSummary(charge);
    invoiceItems.push({
      item_id: 'preview-' + uuidv4(),
      invoice_id: `preview-${previewInvoiceKey}`,
      service_id: charge.serviceId,
      description: isHourBlockCharge(charge)
        ? formatHourBlockChargeDescription(charge)
        : isPrepaidBlockCharge(charge)
          ? formatPrepaidBlockChargeDescription(charge)
          : (timeChargeDescription(charge) || 'Charge'),
      quantity: getChargeQuantity(charge),
      unit_price: getChargeUnitPrice(charge),
      total_price: charge.total,
      tax_amount: charge.tax_amount || 0,
      tax_rate: charge.tax_rate || 0,
      tax_region: charge.tax_region || '',
      net_amount: charge.total,
      is_manual: false,
      rate: charge.rate,
      service_period_start: recurringSummary.servicePeriodStart,
      service_period_end: recurringSummary.servicePeriodEnd,
      billing_timing: recurringSummary.billingTiming,
      recurring_detail_periods: recurringSummary.recurringDetailPeriods?.map((period) => ({
        service_period_start: period.servicePeriodStart ?? null,
        service_period_end: period.servicePeriodEnd ?? null,
        billing_timing: period.billingTiming ?? null,
      })),
      billing_charge_type: charge.type,
      time_entry_links: charge.type === 'time' ? [{ itemId: '', entryId: (charge as ITimeBasedCharge).entryId, invoiceId: '', tenant, snapshot: (charge as ITimeBasedCharge).workItemSnapshot ?? null }] : [],
      time_entry_snapshots: previewTimeEntrySnapshots(charge),
    });
  });

  const previewBundles = params.consolidateFixedBundles
    ? await buildPreviewFixedBundles(knex, tenant, Object.values(chargesByContractGroup).flat())
    : [];
  const bundledCharges = new Set<unknown>(previewBundles.flatMap((bundle) => bundle.charges));
  for (const bundle of previewBundles) {
    const first = bundle.charges[0];
    invoiceItems.push({
      item_id: 'preview-' + uuidv4(),
      invoice_id: `preview-${previewInvoiceKey}`,
      description: bundle.title,
      quantity: 1,
      unit_price: bundle.total,
      total_price: bundle.total,
      tax_amount: bundle.charges.reduce((sum, c) => sum + (c.tax_amount || 0), 0),
      tax_rate: first.tax_rate || 0,
      tax_region: first.tax_region || '',
      net_amount: bundle.total,
      is_manual: false,
      rate: bundle.total,
      client_contract_id: first.client_contract_id,
      contract_name: first.contract_name,
      billing_charge_type: 'fixed',
      bundle_presentation: bundle.snapshot,
      bundle_component_amounts: bundle.amounts,
    } as IInvoiceCharge);
  }

  for (const [contractKey, allContractCharges] of Object.entries(chargesByContractGroup)) {
    const contractGroupName = contractKey;
    const charges = allContractCharges.filter((charge) => !bundledCharges.has(charge));
    if (charges.length === 0) continue;
    const clientContractGroupId = charges[0].client_contract_id;
    const contractGroupHeaderId = 'preview-' + uuidv4();
    invoiceItems.push({
      item_id: contractGroupHeaderId,
      invoice_id: `preview-${previewInvoiceKey}`,
      description: `Contract: ${contractGroupName}`,
      quantity: 1,
      unit_price: 0,
      total_price: 0,
      net_amount: 0,
      tax_amount: 0,
      tax_rate: 0,
      is_manual: false,
      is_bundle_header: true,
      client_contract_id: clientContractGroupId,
      contract_name: contractGroupName,
      rate: 0
    });

    charges.forEach(charge => {
      const recurringSummary = resolvePreviewRecurringSummary(charge);
      let description = timeChargeDescription(charge);
      if (isBucketCharge(charge)) {
        const currencySymbol = getCurrencySymbol(billingResult.currency_code || 'USD');
        const hourShortLabel = resolveUnitOfMeasure({ fallback: 'HUR' }).shortLabel;
        if (charge.isUsageBucket) {
          const unitLabel = charge.unitOfMeasure?.trim() || resolveUnitOfMeasure({ fallback: 'C62' }).pluralLabel;
          const unitsUsed = charge.unitsUsed ?? charge.hoursUsed;
          const overageUnits = charge.overageUnits ?? charge.quantity ?? 0;
          const unitsIncluded = charge.includedUnits ?? Math.max(0, unitsUsed - overageUnits);
          if (overageUnits > 0) {
            description = `${charge.serviceName} - ${unitsUsed.toFixed(2)} ${unitLabel} used (${unitsIncluded.toFixed(2)} ${unitLabel} included + ${overageUnits.toFixed(2)} ${unitLabel} overage @ ${currencySymbol}${(charge.overageRate / 100).toFixed(2)}/${unitLabel})`;
          } else {
            description = `${charge.serviceName} - ${unitsUsed.toFixed(2)} ${unitLabel} used (within ${unitsIncluded.toFixed(2)} ${unitLabel} included)`;
          }
        } else {
          const hoursIncluded = charge.hoursUsed - charge.overageHours;
          if (charge.overageHours > 0) {
            description = `${charge.serviceName} - ${charge.hoursUsed.toFixed(2)} ${hourShortLabel} used (${hoursIncluded.toFixed(2)} ${hourShortLabel} included + ${charge.overageHours.toFixed(2)} ${hourShortLabel} overage @ ${currencySymbol}${(charge.overageRate / 100).toFixed(2)}/${hourShortLabel})`;
          } else {
            description = `${charge.serviceName} - ${charge.hoursUsed.toFixed(2)} ${hourShortLabel} used (within ${hoursIncluded.toFixed(2)} ${hourShortLabel} included)`;
          }
        }
      }

      invoiceItems.push({
        item_id: 'preview-' + uuidv4(),
        invoice_id: `preview-${previewInvoiceKey}`,
        service_id: charge.serviceId,
        description: description,
        quantity: getChargeQuantity(charge),
        unit_price: getChargeUnitPrice(charge),
        total_price: charge.total,
        tax_amount: charge.tax_amount || 0,
        tax_rate: charge.tax_rate || 0,
        tax_region: charge.tax_region || '',
        net_amount: charge.total,
        is_manual: false,
        client_contract_id: clientContractGroupId,
        contract_name: contractGroupName,
        parent_item_id: contractGroupHeaderId,
        rate: charge.rate,
        service_period_start: recurringSummary.servicePeriodStart,
        service_period_end: recurringSummary.servicePeriodEnd,
        billing_timing: recurringSummary.billingTiming,
        recurring_detail_periods: recurringSummary.recurringDetailPeriods?.map((period) => ({
          service_period_start: period.servicePeriodStart ?? null,
          service_period_end: period.servicePeriodEnd ?? null,
          billing_timing: period.billingTiming ?? null,
        })),
        billing_charge_type: charge.type,
        time_entry_links: charge.type === 'time' ? [{ itemId: '', entryId: (charge as ITimeBasedCharge).entryId, invoiceId: '', tenant, snapshot: (charge as ITimeBasedCharge).workItemSnapshot ?? null }] : [],
        time_entry_snapshots: previewTimeEntrySnapshots(charge),
      });
    });
  }

  for (const charges of Object.values(chargesByProjectGroup)) {
    const metadata = getProjectChargeMetadata(charges[0]);
    if (!metadata) continue;

    const projectGroupHeaderId = 'preview-' + uuidv4();
    invoiceItems.push({
      item_id: projectGroupHeaderId,
      invoice_id: `preview-${previewInvoiceKey}`,
      description: `Project: ${metadata.projectName}`,
      quantity: 1,
      unit_price: 0,
      total_price: 0,
      net_amount: 0,
      tax_amount: 0,
      tax_rate: 0,
      is_manual: false,
      is_bundle_header: true,
      rate: 0,
    });

    charges.forEach((charge) => {
      const recurringSummary = resolvePreviewRecurringSummary(charge);
      invoiceItems.push({
        item_id: 'preview-' + uuidv4(),
        invoice_id: `preview-${previewInvoiceKey}`,
        service_id: charge.serviceId,
        description: charge.serviceName || 'Project charge',
        quantity: getChargeQuantity(charge),
        unit_price: getChargeUnitPrice(charge),
        total_price: charge.total,
        tax_amount: charge.tax_amount || 0,
        tax_rate: charge.tax_rate || 0,
        tax_region: charge.tax_region || '',
        net_amount: charge.total,
        is_manual: false,
        parent_item_id: projectGroupHeaderId,
        rate: charge.rate,
        service_period_start: recurringSummary.servicePeriodStart,
        service_period_end: recurringSummary.servicePeriodEnd,
        billing_timing: recurringSummary.billingTiming,
        recurring_detail_periods: recurringSummary.recurringDetailPeriods?.map((period) => ({
          service_period_start: period.servicePeriodStart ?? null,
          service_period_end: period.servicePeriodEnd ?? null,
          billing_timing: period.billingTiming ?? null,
        })),
        billing_charge_type: charge.type,
        time_entry_links: charge.type === 'time' ? [{ itemId: '', entryId: (charge as ITimeBasedCharge).entryId, invoiceId: '', tenant, snapshot: (charge as ITimeBasedCharge).workItemSnapshot ?? null }] : [],
        time_entry_snapshots: previewTimeEntrySnapshots(charge),
      });
    });
  }

  const adjustments = await previewAutomaticInvoiceDiscounts(
    knex, tenant, client_id, previewCharges, previewInvoiceDate,
  );

  // Same allocation and per-region tax as generation: discounts lower the
  // taxable base before tax, so the preview equals the generated invoice.
  const previewTax = await calculatePreviewTaxAfterDiscounts(
    previewCharges,
    client_id,
    cycleEnd,
    client?.tax_region || '',
    billingResult.currency_code || 'USD',
    { discounts: adjustments.discounts, chargeItemIds: adjustments.chargeItemIds },
  );

  const viewModel = await adaptToWasmViewModel(
    {
      ...billingResult,
      charges: previewCharges,
      totalAmount: previewCharges.reduce((sum, charge) => sum + charge.total, 0),
      discounts: adjustments.discounts.map((discount) => ({
        tenant,
        discount_id: discount.discount_id,
        discount_name: discount.discount_name,
        discount_type: discount.discount_type,
        value: discount.value,
        amount: discount.amount,
      })),
    },
    client,
    invoiceItems,
    due_date,
    previewTax,
    tenant,
  );
  viewModel.paymentMethod = paymentMethodDisplayLabel(previewBillingIdentity.preferredPaymentMethod);

  const usageServicePeriodStatuses = billingResult.usageServicePeriodStatuses;
  const expectedUsagePeriodTotals = billingResult.expectedUsagePeriodTotals ?? [];
  // Always present, even when empty: an empty review must still bind generation
  // to "no scheduled revisions were billed", otherwise an untouched-contract
  // preview followed by a concurrent first revision would silently bill it.
  const expectedRecurringPricingSources = bindRecurringPricingSources(billingResult.charges);
  return {
    viewModel,
    billingProfileId: previewProfileScope.billingProfileId,
    ...(usageServicePeriodStatuses && usageServicePeriodStatuses.length > 0
      ? { usageServicePeriodStatuses }
      : {}),
    ...(expectedUsagePeriodTotals.length > 0 ? { expectedUsagePeriodTotals } : {}),
    expectedRecurringPricingSources,
    ...(billingEmailWarning ? { billingEmailWarning } : {}),
  };
}

/**
 * A Generate row's execution identity is the authoritative selection boundary.
 * Resolve its contract assignment before looking at the legacy cycle bridge so
 * a stale/default cycle can never redirect the invoice or its charge scope.
 */
async function resolveRecurringSelectionBillingProfileId(
  knex: Knex | Knex.Transaction,
  tenant: string,
  selectorInputs: IRecurringDueSelectionInput[],
  options: { billingProfileId?: string | null } = {},
): Promise<string | null> {
  const clientId = assertSameRecurringSelectionWindow(selectorInputs).clientId;
  const defaultScope = await resolveInvoiceProfileScope(knex, tenant, clientId, null);
  const defaultProfileId = defaultScope.billingProfileId;
  const resolvedProfileIds = new Set<string>();

  for (const selector of selectorInputs) {
    const executionWindow = selector.executionWindow;
    if (selector.clientId !== clientId || (executionWindow.clientId && executionWindow.clientId !== clientId)) {
      throw new Error('A recurring selection contains inconsistent client identifiers.');
    }
    if (executionWindow.kind === 'client_cadence_window') {
      if (!executionWindow.scheduleKey || !executionWindow.periodKey) {
        throw new Error('A client-cadence recurring selection must include its schedule and period keys.');
      }
      // Non-contract time/usage keys identify source records, not persisted
      // recurring obligations. Their eligibility and charge attribution are
      // resolved by the billing engine; they supply no contract profile here.
      if (isNonPeriodSelectorInput(selector)) {
        continue;
      }
      const db = tenantDb(knex, tenant);
      const query = db.table('recurring_service_periods as rsp');
      db.tenantJoin(query, 'contract_lines as cl', 'cl.contract_line_id', 'rsp.obligation_id');
      db.tenantJoin(query, 'contracts as ct', 'ct.contract_id', 'cl.contract_id');
      db.tenantJoin(query, 'client_contracts as cc', 'cc.contract_id', 'ct.contract_id');
      const obligations = await query.where({
        'rsp.cadence_owner': 'client',
        'rsp.schedule_key': canonicalizeRecurringServicePeriodScheduleKey(executionWindow.scheduleKey ?? ''),
        'rsp.period_key': executionWindow.periodKey,
        'rsp.invoice_window_start': selector.windowStart,
        'rsp.invoice_window_end': selector.windowEnd,
        'ct.owner_client_id': clientId,
        'cc.client_id': clientId,
      }).whereNotIn('rsp.lifecycle_state', ['archived', 'superseded'])
        .select('rsp.obligation_id', 'cl.billing_profile_id as line_profile_id', 'cc.billing_profile_id as contract_profile_id');
      if (obligations.length === 0) {
        throw new Error('The selected client-cadence period does not resolve to an eligible persisted contract-line obligation for this client and tenant.');
      }
      for (const obligation of obligations) {
        resolvedProfileIds.add(obligation.line_profile_id ?? obligation.contract_profile_id ?? defaultProfileId);
      }
      continue;
    }
    if (executionWindow.contractLineId) {
      const assignment = await tenantDb(knex, tenant)
        .table('contract_lines as cl')
        .join('client_contracts as cc', function joinContract() {
          this.on('cc.contract_id', '=', 'cl.contract_id')
            .andOn('cc.tenant', '=', 'cl.tenant');
        })
        .where({
          'cl.contract_line_id': executionWindow.contractLineId,
          'cc.client_id': clientId,
        })
        .first(
          'cl.billing_profile_id as line_profile_id',
          'cc.billing_profile_id as contract_profile_id',
          'cc.contract_id as contract_id',
        );
      if (!assignment) {
        throw new Error(`Recurring selection line ${executionWindow.contractLineId} does not belong to client ${clientId} in this tenant.`);
      }
      if (executionWindow.contractId && executionWindow.contractId !== assignment.contract_id) {
        throw new Error(`Recurring selection line ${executionWindow.contractLineId} does not belong to contract ${executionWindow.contractId}.`);
      }
      resolvedProfileIds.add(assignment.line_profile_id ?? assignment.contract_profile_id ?? defaultProfileId);
      continue;
    }

    if (executionWindow.contractId) {
      const contract = await tenantDb(knex, tenant)
        .table('client_contracts')
        .where({ contract_id: executionWindow.contractId, client_id: clientId })
        .first('billing_profile_id');
      if (!contract) {
        throw new Error(`Recurring selection contract ${executionWindow.contractId} does not belong to client ${clientId} in this tenant.`);
      }
      resolvedProfileIds.add(contract.billing_profile_id ?? defaultProfileId);
    }
  }

  for (const billingProfileId of resolvedProfileIds) {
    // The default was already loaded for this client and tenant above.
    if (billingProfileId === defaultProfileId) continue;
    const ownedProfile = await tenantDb(knex, tenant)
      .table('client_billing_profiles')
      .where({ billing_profile_id: billingProfileId, client_id: clientId })
      .first('billing_profile_id');
    if (!ownedProfile) {
      throw new Error(`Billing profile ${billingProfileId} does not belong to client ${clientId} in this tenant.`);
    }
  }

  if (options.billingProfileId) {
    const profile = await tenantDb(knex, tenant).table('client_billing_profiles')
      .where({ client_id: clientId, billing_profile_id: options.billingProfileId, is_active: true })
      .first('billing_profile_id');
    if (!profile) {
      throw new ManualInvoiceError('BILLING_PROFILE_NOT_FOUND', 'The selected billing profile is not available for this client. Refresh and try again.');
    }
    return profile.billing_profile_id;
  }

  if (!defaultScope.isScoped) {
    return defaultScope.billingProfileId;
  }

  // The shared landing rule (also read by the contract billing trace): an
  // attribution that does not land on the default profile's invoice keeps its own.
  // A selection must land on exactly one invoice profile. Scoping the charges to
  // one profile would silently drop every other profile's charges, so a mixed
  // selection is an error, never "pick one" (the Generate UI splits such groups
  // into one selection per landing profile before it ever gets here).
  const landingProfileIds = new Set(
    [...resolvedProfileIds].map((billingProfileId) =>
      resolveInvoiceProfileForAttribution(billingProfileId, defaultScope),
    ),
  );
  if (landingProfileIds.size > 1) {
    throw new Error(
      'A recurring invoice selection cannot combine lines that land on different invoice profiles '
      + `(${[...landingProfileIds].join(', ')}). Select each invoice profile's lines separately.`,
    );
  }
  const [landingProfileId] = [...landingProfileIds];
  if (landingProfileId && landingProfileId !== defaultScope.billingProfileId) {
    return landingProfileId;
  }

  // Attributed profiles without separate invoicing remain reporting dimensions.
  return defaultScope.billingProfileId;
}

/**
 * Charge-level backstop for recurring SELECTION paths. The engine only returns
 * charges for the selected periods / source records, so any of them the invoice
 * profile scope would filter out is a selected charge that would silently go
 * unbilled (e.g. a time entry whose work item lands on another profile than the
 * selected contract line). Refuse instead. Not for the billing-cycle path, where
 * per-scope filtering of the whole client window is intended.
 */
function assertSelectionChargesFitProfileScope(
  charges: IBillingCharge[],
  scope: InvoiceProfileScope,
): void {
  const dropped = charges.filter((charge) => !chargeBelongsToScope(charge, scope));
  if (dropped.length === 0) return;
  throw new ManualInvoiceError(
    'BILLING_PROFILE_MISMATCH',
    `The selected billing profile would exclude ${dropped.length} charge(s). Choose the billing profile assigned to this work, or select each profile's lines separately.`,
    { count: String(dropped.length) },
  );
}

async function buildPreviewInvoiceForSelectionInput(params: {
  knex: Knex;
  tenant: string;
  selectorInput: IRecurringDueSelectionInput;
  billingProfileId?: string | null;
  consolidateFixedBundles?: boolean;
}): Promise<BuiltPreviewInvoice> {
  return buildPreviewInvoiceForSelectionInputs({
    knex: params.knex,
    tenant: params.tenant,
    selectorInputs: [params.selectorInput],
    billingProfileId: params.billingProfileId,
    consolidateFixedBundles: params.consolidateFixedBundles,
  });
}

export type RecurringGroupedPreviewSelectionInput = {
  previewGroupKey: string;
  selectorInputs: IRecurringDueSelectionInput[];
  billingProfileId?: string;
};

export type RecurringGroupedPreviewResponse = {
  success: true;
  invoiceCount: number;
  previews: Array<{
    previewGroupKey: string;
    data: WasmInvoiceViewModel;
    billingProfileId: string;
    selectorInputs: IRecurringDueSelectionInput[];
    /**
     * Usage-billed services in this preview's window whose due service period
     * has no eligible usage record; the preview UI surfaces them so recorded
     * charges are never mistaken for "all usage billed".
     */
    usageServicePeriodStatuses?: IUsageServicePeriodStatus[];
    /**
     * Full previewed identity of every period-total-backed usage charge, to
     * pass back through generation as expectedUsagePeriodTotals.
     */
    expectedUsagePeriodTotals?: IExpectedUsagePeriodTotal[];
    /** Set when the billed client/profile has no address to email the invoice to. */
    billingEmailWarning?: InvoiceBillingEmailWarning;
    /**
     * Reviewed recurring revision/catalog sources for scheduled charges, to
     * pass back through generation as expectedRecurringPricingSources. Always
     * present after a successful preview; `[]` means none were reviewed.
     */
    expectedRecurringPricingSources: IExpectedRecurringPricingSource[];
  }>;
} | {
  success: false;
  error: string;
  executionIdentityKey?: string;
  /** Safe, known failure code so the UI can render localized guidance. */
  code?: RecurringInvoiceFailureCode;
  /** Interpolation values for the localized failure copy (e.g. clientName). */
  params?: Record<string, string>;
  /**
   * Structured per-service diagnoses for coded usage failures, so an
   * all-unreported or all-error window still offers inline remediation.
   */
  usageServicePeriodStatuses?: IUsageServicePeriodStatus[];
};

export const previewGroupedInvoicesForSelectionInputs = withAuth(async (
  user,
  { tenant },
  groupedSelections: RecurringGroupedPreviewSelectionInput[],
  // LEVERAGE: pattern preview-vs-persisted-shape — the legacy draft emits per-service rows plus a $0 header,
  // persisted invoices emit one bundle parent. Default (true) matches persisted output; the operator
  // dialog passes false to keep its per-service layout.
  options: { consolidateFixedBundles?: boolean } = {},
): Promise<RecurringGroupedPreviewResponse> => {
  const { knex } = await createTenantKnex();
  let normalizedGroupedSelections = groupedSelections;

  try {
    if (!await hasPermission(user, 'invoice', 'create') && !await hasPermission(user, 'invoice', 'generate')) {
      throw new Error('Permission denied: Cannot preview invoices');
    }
    if (!Array.isArray(groupedSelections) || groupedSelections.length === 0) {
      throw new Error('No recurring selections were provided for preview.');
    }

    normalizedGroupedSelections = await Promise.all(
      groupedSelections.map(async (group) => ({
        previewGroupKey: group.previewGroupKey,
        billingProfileId: group.billingProfileId,
        selectorInputs: await Promise.all(
          (group.selectorInputs ?? []).map((selectorInput) =>
            normalizeRecurringSelectorInput({
              knex,
              tenant,
              selectorInput,
            }),
          ),
        ),
      })),
    );

    const previews = await Promise.all(
      normalizedGroupedSelections.map(async (group) => {
        const preview = await buildPreviewInvoiceForSelectionInputs({
          knex,
          tenant,
          selectorInputs: group.selectorInputs,
          billingProfileId: group.billingProfileId,
          consolidateFixedBundles: options.consolidateFixedBundles !== false,
        });
        return {
          previewGroupKey: group.previewGroupKey,
          selectorInputs: group.selectorInputs,
          data: preview.viewModel,
          billingProfileId: preview.billingProfileId,
          ...(preview.usageServicePeriodStatuses
            ? { usageServicePeriodStatuses: preview.usageServicePeriodStatuses }
            : {}),
          ...(preview.expectedUsagePeriodTotals
            ? { expectedUsagePeriodTotals: preview.expectedUsagePeriodTotals }
            : {}),
          expectedRecurringPricingSources: preview.expectedRecurringPricingSources,
          ...(preview.billingEmailWarning ? { billingEmailWarning: preview.billingEmailWarning } : {}),
        };
      }),
    );

    return {
      success: true,
      invoiceCount: previews.length,
      previews,
    };
  } catch (error) {
    logPreviewInvoiceFailure(
      'previewGroupedInvoicesForSelectionInputs',
      {
        tenant,
        executionIdentityKeys: normalizedGroupedSelections.flatMap((group) =>
          (group.selectorInputs ?? []).map(
            (selectorInput) => selectorInput?.executionWindow?.identityKey,
          ),
        ),
      },
      error,
    );
    const fallbackSelectorInput = normalizedGroupedSelections[0]?.selectorInputs?.[0];
    const previewInfo = previewInvoiceErrorInfo(error);
    return fallbackSelectorInput
      ? buildPreviewInvoiceFailure(
          fallbackSelectorInput,
          previewInfo.message,
          previewInfo.code,
          previewInfo.params,
          previewInfo.usageServicePeriodStatuses,
        )
      : {
          success: false,
          error: previewInfo.message,
          ...(previewInfo.code ? { code: previewInfo.code } : {}),
          ...(previewInfo.params ? { params: previewInfo.params } : {}),
          ...(previewInfo.usageServicePeriodStatuses
            ? { usageServicePeriodStatuses: previewInfo.usageServicePeriodStatuses }
            : {}),
        };
  }
});

export const previewInvoiceForSelectionInput = withAuth(async (
  user,
  { tenant },
  selectorInput: IRecurringDueSelectionInput,
  options: { consolidateFixedBundles?: boolean } = {},
): Promise<PreviewInvoiceResponse> => {
  const { knex } = await createTenantKnex();
  let normalizedSelectorInput = selectorInput;

  try {
    if (!await hasPermission(user, 'invoice', 'create') && !await hasPermission(user, 'invoice', 'generate')) {
      throw new Error('Permission denied: Cannot preview invoices');
    }
    normalizedSelectorInput = await normalizeRecurringSelectorInput({
      knex,
      tenant,
      selectorInput,
    });
    const preview = await buildPreviewInvoiceForSelectionInput({
      knex,
      tenant,
      selectorInput: normalizedSelectorInput,
      consolidateFixedBundles: options.consolidateFixedBundles !== false,
    });
    return {
      success: true,
      data: preview.viewModel,
      ...(preview.usageServicePeriodStatuses
        ? { usageServicePeriodStatuses: preview.usageServicePeriodStatuses }
        : {}),
      ...(preview.expectedUsagePeriodTotals
        ? { expectedUsagePeriodTotals: preview.expectedUsagePeriodTotals }
        : {}),
      expectedRecurringPricingSources: preview.expectedRecurringPricingSources,
      ...(preview.billingEmailWarning ? { billingEmailWarning: preview.billingEmailWarning } : {}),
    };
  } catch (error) {
    logPreviewInvoiceFailure(
      'previewInvoiceForSelectionInput',
      {
        tenant,
        executionIdentityKey: normalizedSelectorInput?.executionWindow?.identityKey,
      },
      error,
    );
    const previewInfo = previewInvoiceErrorInfo(error);
    return buildPreviewInvoiceFailure(
      normalizedSelectorInput,
      previewInfo.message,
      previewInfo.code,
      previewInfo.params,
      previewInfo.usageServicePeriodStatuses,
    );
  }
});

export const previewInvoice = withAuth(async (
  user,
  { tenant },
  billing_cycle_id: string
): Promise<PreviewInvoiceResponse> => {
  const { knex } = await createTenantKnex();
  let selectorInput: IRecurringDueSelectionInput | null = null;

  try {
    if (!await hasPermission(user, 'invoice', 'create') && !await hasPermission(user, 'invoice', 'generate')) {
      throw new Error('Permission denied: Cannot preview invoices');
    }

    const billingCycle = await withTransaction(knex, async (trx: Knex.Transaction) => {
      return await tenantDb(trx, tenant).table('client_billing_cycles')
        .where({
          billing_cycle_id,
        })
        .first();
    });

    if (!billingCycle) {
      return {
        success: false,
        error: 'Invalid billing cycle'
      };
    }

    const { client_id, period_start_date, period_end_date, effective_date } = billingCycle;

    let cycleStart: ISO8601String;
    let cycleEnd: ISO8601String;

    if (period_start_date && period_end_date) {
      cycleStart = normalizeRecurringWindowDate(period_start_date);
      cycleEnd = normalizeRecurringWindowDate(period_end_date);
    } else if (effective_date) {
      cycleStart = normalizeRecurringWindowDate(effective_date);
      cycleEnd = normalizeRecurringWindowDate(
        unwrapBillingHelperResult(await getNextBillingDate(client_id, cycleStart)),
      );
    } else {
      throw new Error('Invalid billing cycle dates');
    }

    selectorInput = await resolveCanonicalClientCadenceSelectorInput({
      knex,
      tenant,
      clientId: client_id,
      windowStart: cycleStart,
      windowEnd: cycleEnd,
    });

    const preview = await buildPreviewInvoiceForSelectionInput({
      knex,
      tenant,
      selectorInput,
      billingProfileId: await getCycleBillingProfileId(knex, tenant, billing_cycle_id, client_id),
      consolidateFixedBundles: true,
    });
    return {
      success: true,
      data: preview.viewModel,
      ...(preview.usageServicePeriodStatuses
        ? { usageServicePeriodStatuses: preview.usageServicePeriodStatuses }
        : {}),
      ...(preview.expectedUsagePeriodTotals
        ? { expectedUsagePeriodTotals: preview.expectedUsagePeriodTotals }
        : {}),
      expectedRecurringPricingSources: preview.expectedRecurringPricingSources,
      ...(preview.billingEmailWarning ? { billingEmailWarning: preview.billingEmailWarning } : {}),
    };
  } catch (error) {
    logPreviewInvoiceFailure(
      'previewInvoice',
      {
        tenant,
        billingCycleId: billing_cycle_id,
        executionIdentityKey: selectorInput?.executionWindow?.identityKey,
      },
      error,
    );
    const previewInfo = previewInvoiceErrorInfo(error);
    return selectorInput
      ? buildPreviewInvoiceFailure(
          selectorInput,
          previewInfo.message,
          previewInfo.code,
          previewInfo.params,
          previewInfo.usageServicePeriodStatuses,
        )
      : {
          success: false,
          error: previewInfo.message,
          ...(previewInfo.code ? { code: previewInfo.code } : {}),
          ...(previewInfo.params ? { params: previewInfo.params } : {}),
          ...(previewInfo.usageServicePeriodStatuses
            ? { usageServicePeriodStatuses: previewInfo.usageServicePeriodStatuses }
            : {}),
        };
  }
});

// Update return type to the interface InvoiceViewModel
export const generateProjectInvoice = withAuth(async (
  user,
  { tenant },
  projectId: string,
  entryIds?: string[],
): Promise<{ invoice_id: string; warnings: string[] } | InvoiceGenerationActionError> => {
  return withInvoiceGenerationActionErrors(async () => {
  if (!await hasPermission(user, 'invoice', 'create') && !await hasPermission(user, 'invoice', 'generate')) {
    throw new Error('Permission denied: Cannot generate invoices');
  }

  const { knex } = await createTenantKnex();
  const db = tenantDb(knex, tenant);
  const projectQuery = db.table('projects as project');
  db.tenantJoin(projectQuery, 'project_billing_configs as config', 'project.project_id', 'config.project_id');
  const project = await projectQuery
    .where('project.project_id', projectId)
    .select(
      'project.project_id',
      'project.client_id',
      'project.start_date',
      'project.created_at',
      'config.invoice_mode',
    )
    .first();

  if (!project) {
    throw new Error('Project billing configuration not found');
  }
  if (project.invoice_mode !== 'standalone') {
    throw new Error('Project is configured for recurring invoice generation');
  }

  const billingEngine = new BillingEngine();
  const billingResult = await billingEngine.calculateProjectBilling(projectId, entryIds);
  if (billingResult.error) {
    throw new Error(billingResult.error);
  }
  if (billingResult.charges.length === 0) {
    throw new Error(billingResult.warnings?.[0] ?? 'Nothing to bill');
  }
  const hasNonZeroContent = billingResult.charges.some((charge) => charge.total !== 0 || (charge.tax_amount || 0) !== 0);
  if (!hasNonZeroContent) {
    throw new Error('A product-only phase needs at least one billable assigned product before an invoice can be created.');
  }

  const cycleStart = toISOTimestamp(toPlainDate(project.start_date ?? project.created_at));
  const cycleEnd = toISOTimestamp(Temporal.Now.plainDateISO().add({ days: 1 }));
  const createdInvoice = await createInvoiceFromBillingResult(
    billingResult,
    project.client_id,
    cycleStart,
    cycleEnd,
    null,
    user.user_id,
    { projectId },
  );

  return {
    invoice_id: createdInvoice.invoice_id,
    warnings: billingResult.warnings ?? [],
  };
  });
});

export interface SeparateProjectProductInvoiceReviewRow {
  project_material_id: string;
  service_id: string;
  service_name: string;
  description: string | null;
  quantity: number;
  rate: number;
  currency_code: string;
  total: number;
}

export interface SeparateProjectProductInvoiceReview {
  project_id: string;
  client_id: string;
  rows: SeparateProjectProductInvoiceReviewRow[];
}

async function loadSeparateProjectProductRows(
  knex: Knex,
  tenant: string,
  projectId: string,
  materialIds?: string[],
): Promise<{ client_id: string; start_date: string | Date | null; created_at: string | Date; rows: SeparateProjectProductInvoiceReviewRow[] }> {
  const db = tenantDb(knex, tenant);
  const project = await db.table('projects')
    .where({ project_id: projectId })
    .first('project_id', 'client_id', 'start_date', 'created_at');
  if (!project) throw new Error('Project not found');

  const query = db.table('project_materials as material');
  db.tenantJoin(query, 'service_catalog as service', 'material.service_id', 'service.service_id');
  query.where({
    'material.project_id': projectId,
    'material.is_billed': false,
    'material.billing_destination': 'separate',
  });
  if (materialIds) query.whereIn('material.project_material_id', materialIds);
  const rows = await query
    .select(
      'material.project_material_id',
      'material.service_id',
      'service.service_name',
      'material.description',
      'material.quantity',
      'material.rate',
      'material.currency_code',
    )
    .orderBy('material.created_at', 'asc');

  return {
    client_id: project.client_id,
    start_date: project.start_date,
    created_at: project.created_at,
    rows: rows.map((row: Omit<SeparateProjectProductInvoiceReviewRow, 'total'>) => ({
      ...row,
      quantity: Number(row.quantity),
      rate: Number(row.rate),
      total: Number(row.quantity) * Number(row.rate),
    })),
  };
}

export const getSeparateProjectProductInvoiceReview = withAuth(async (
  user,
  { tenant },
  projectId: string,
): Promise<SeparateProjectProductInvoiceReview | InvoiceGenerationActionError> => {
  return withInvoiceGenerationActionErrors(async () => {
    if (!await hasPermission(user, 'project', 'read')) {
      throw new Error('Permission denied: Cannot read project products');
    }
    if (!await hasPermission(user, 'invoice', 'create') && !await hasPermission(user, 'invoice', 'generate')) {
      throw new Error('Permission denied: Cannot generate invoices');
    }
    const { knex } = await createTenantKnex();
    const result = await loadSeparateProjectProductRows(knex, tenant, projectId);
    return { project_id: projectId, client_id: result.client_id, rows: result.rows };
  });
});

export const createSeparateProjectProductInvoices = withAuth(async (
  user,
  { tenant },
  projectId: string,
  selectedMaterialIds: string[],
): Promise<{ invoices: Array<{ invoice_id: string; currency_code: string; product_count: number }> } | InvoiceGenerationActionError> => {
  return withInvoiceGenerationActionErrors(async () => {
    if (!await hasPermission(user, 'project', 'update')) {
      throw new Error('Permission denied: Cannot update project products');
    }
    if (!await hasPermission(user, 'invoice', 'create') && !await hasPermission(user, 'invoice', 'generate')) {
      throw new Error('Permission denied: Cannot generate invoices');
    }
    const uniqueIds = [...new Set(selectedMaterialIds)];
    if (uniqueIds.length === 0) throw new Error('Select at least one product to invoice');

    const { knex } = await createTenantKnex();
    const selection = await loadSeparateProjectProductRows(knex, tenant, projectId, uniqueIds);
    if (selection.rows.length !== uniqueIds.length) {
      throw new Error('One or more selected products are no longer eligible for a separate invoice. Refresh and review the batch.');
    }
    const rowsByCurrency = selection.rows.reduce((groups, row) => {
      const group = groups.get(row.currency_code) ?? [];
      group.push(row);
      groups.set(row.currency_code, group);
      return groups;
    }, new Map<string, SeparateProjectProductInvoiceReviewRow[]>());

    const cycleStart = toISOTimestamp(toPlainDate(selection.start_date ?? selection.created_at));
    const cycleEnd = toISOTimestamp(Temporal.Now.plainDateISO().add({ days: 1 }));
    const invoices: Array<{ invoice_id: string; currency_code: string; product_count: number }> = [];
    for (const [currencyCode, rows] of rowsByCurrency) {
      const billingResult = await new BillingEngine().calculateSeparateProjectProductBilling(
        projectId,
        rows.map((row) => row.project_material_id),
        currencyCode,
      );
      if (billingResult.charges.length !== rows.length) {
        throw new Error(`The ${currencyCode} product selection changed before the invoice could be created. Refresh and try again.`);
      }
      const invoice = await createInvoiceFromBillingResult(
        billingResult,
        selection.client_id,
        cycleStart,
        cycleEnd,
        null,
        user.user_id,
        { projectId },
      );
      invoices.push({ invoice_id: invoice.invoice_id, currency_code: currencyCode, product_count: rows.length });
    }
    return { invoices };
  });
});

export const generateInvoiceForSelectionInput = withAuth(async (
  user,
  { tenant },
  selectorInput: IRecurringDueSelectionInput,
  options: IInvoiceGenerationRequestOptions = {},
  bridgeMetadata?: RecurringBridgeMetadata,
): Promise<InvoiceViewModel | null | InvoiceGenerationActionError> => {
  return withInvoiceGenerationActionErrors(async () => {
  if (!await hasPermission(user, 'invoice', 'create') && !await hasPermission(user, 'invoice', 'generate')) {
    throw new Error('Permission denied: invoice create or generate required');
  }

  const { knex } = await createTenantKnex();
  let normalizedSelectorInput = selectorInput;

  try {
    normalizedSelectorInput = await normalizeRecurringSelectorInput({
      knex,
      tenant,
      selectorInput,
    });
  } catch (error) {
    throw withRecurringWindowErrorContext(
      error instanceof Error
        ? error
        : new Error('An error occurred while validating the recurring execution window.'),
      selectorInput,
    );
  }

  return generateInvoiceForNormalizedSelectionInputs({
    user,
    tenant,
    knex,
    normalizedSelectorInputs: [normalizedSelectorInput],
    options,
    bridgeMetadata,
  });
  });
});

/**
 * Transactional production implementation. Exported so DB-backed integration
 * tests can exercise the real persistence boundary without going through the
 * session-bound server-action wrapper.
 */
export async function generateInvoiceForNormalizedSelectionInputs(params: {
  user: Session;
  tenant: string;
  knex: Knex;
  normalizedSelectorInputs: IRecurringDueSelectionInput[];
  options?: IInvoiceGenerationRequestOptions;
  bridgeMetadata?: RecurringBridgeMetadata;
}): Promise<InvoiceViewModel | null> {
  return withTransaction(params.knex, async (trx) => {
    await lockTenantBilling(trx, params.tenant);
    return generateInvoiceForLockedSelectionInputs({ ...params, knex: trx });
  });
}

async function generateInvoiceForLockedSelectionInputs(params: Parameters<typeof generateInvoiceForNormalizedSelectionInputs>[0]): Promise<InvoiceViewModel | null> {
  const { user, tenant, knex } = params;
  const normalizedSelectorInput = assertSameRecurringSelectionWindow(params.normalizedSelectorInputs);
  let billing_cycle_id = resolveRecurringInvoiceBridgeId(params.bridgeMetadata);
  const client_id = normalizedSelectorInput.clientId;
  const cycleStart = normalizedSelectorInput.windowStart;
  const cycleEnd = normalizedSelectorInput.windowEnd;


  for (const selectorInput of params.normalizedSelectorInputs) {
    const existingInvoice = await findExistingRecurringInvoiceForSelectionInput({
      knex,
      tenant,
      selectorInput,
    });
    if (existingInvoice) {
      throw buildDuplicateRecurringInvoiceError({
        selectorInput,
        invoiceId: existingInvoice.invoiceId,
      });
    }
  }

  const approvalBlockerRows = await resolveApprovalBlockerRowsForSelectorInputs({
    knex,
    tenant,
    selectorInputs: params.normalizedSelectorInputs,
  });
  const approvalBlockedCountsByExecutionIdentityKey = await detectRecurringApprovalBlockers({
    knex,
    tenant,
    rows: approvalBlockerRows,
  });
  const approvalBlockedEntryCount = Array.from(approvalBlockedCountsByExecutionIdentityKey.values()).reduce(
    (sum, count) => sum + count,
    0,
  );
  if (approvalBlockedEntryCount > 0) {
    throw withRecurringWindowErrorContext(
      new ManualInvoiceError('TIME_APPROVAL_REQUIRED', formatApprovalBlockedReason(approvalBlockedEntryCount), {
        count: String(approvalBlockedEntryCount),
      }),
      normalizedSelectorInput,
    );
  }

  const billingResult = await calculateBillingWithReconciledAttribution({
    knex,
    tenant,
    selectorInputs: params.normalizedSelectorInputs,
    persistReconciliation: true,
  });
  if (billingResult.error) {
    throw withRecurringWindowErrorContext(
      buildBillingResultError(billingResult, normalizedSelectorInput),
      normalizedSelectorInput,
    );
  }

  // Validate legacy caller metadata, but never let it override the selection's profile.
  if (billing_cycle_id) {
    await getCycleBillingProfileId(knex, tenant, billing_cycle_id, client_id);
  }
  const intendedBillingProfileId = await resolveRecurringSelectionBillingProfileId(
    knex,
    tenant,
    params.normalizedSelectorInputs,
    { billingProfileId: params.options?.billingProfileId },
  );
  if (intendedBillingProfileId) {
    const intendedScope = await resolveInvoiceProfileScope(
      knex,
      tenant,
      client_id,
      intendedBillingProfileId,
    );
    assertSelectionChargesFitProfileScope(billingResult.charges, intendedScope);
    if (billing_cycle_id) {
      billing_cycle_id = await findRecurringInvoiceBillingCycle(knex, tenant, {
        clientId: client_id,
        windowStart: cycleStart,
        windowEnd: cycleEnd,
        billingProfileId: intendedScope.billingProfileId,
        isDefaultProfile: intendedScope.isDefaultProfile,
      });
    }
    const scopedCharges = scopeChargesToProfile(billingResult.charges, intendedScope);
    if (billingResult.charges.length > 0 && scopedCharges.length === 0) {
      throw withRecurringWindowErrorContext(
        new Error('The selected billing profile has no eligible charges in this recurring window. The service period remains eligible for billing.'),
        normalizedSelectorInput,
      );
    }
  }

  // Preview/generation consistency for period totals: when the caller passed
  // the revisions it previewed, the freshly recomputed charges must consume
  // exactly those revisions or generation refuses (stale preview). Legacy and
  // automated callers pass nothing and keep the recompute-from-database
  // behavior unchanged.
  const expectedUsagePeriodTotals = params.options?.expectedUsagePeriodTotals ?? [];
  if (params.options?.expectedUsagePeriodTotals !== undefined) {
    try {
      await assertExpectedUsagePeriodTotalsCurrent({
        knex,
        tenant,
        clientId: client_id,
        charges: billingResult.charges,
        expected: expectedUsagePeriodTotals,
        statuses: billingResult.usageServicePeriodStatuses,
      });
    } catch (error) {
      throw error instanceof ManualInvoiceError
        ? withRecurringWindowErrorContext(error, normalizedSelectorInput)
        : error;
    }
  }

  if (billingResult.fixedLineBlockers && billingResult.fixedLineBlockers.length > 0) {
    // Never finalize (and mark the period fulfilled) with an unpriceable
    // fixed line silently missing from the invoice.
    throw withRecurringWindowErrorContext(
      buildFixedLineBlockerError(billingResult.fixedLineBlockers),
      normalizedSelectorInput,
    );
  }

  // Preview/generation consistency for scheduled recurring pricing: when the
  // caller passed the revision/catalog sources it previewed, generation refuses
  // if any changed (replaced revision, new version, switched policy, moved
  // catalog price) rather than charging a different amount silently.
  if (params.options?.expectedRecurringPricingSources !== undefined) {
    try {
      assertExpectedRecurringPricingSourcesCurrent({
        charges: billingResult.charges,
        expected: params.options.expectedRecurringPricingSources,
      });
    } catch (error) {
      throw error instanceof ManualInvoiceError
        ? withRecurringWindowErrorContext(error, normalizedSelectorInput)
        : error;
    }
  }

  const usageStatusesForWindow = billingResult.usageServicePeriodStatuses ?? [];
  const calculationErrorStatuses = usageStatusesForWindow.filter(
    (status) => status.status === 'calculation_error',
  );
  if (calculationErrorStatuses.length > 0) {
    // Recorded usage the engine could not price must never be silently
    // omitted from a finalized window; there is no acknowledgement for it.
    throw withRecurringWindowErrorContext(
      buildUsageCalculationError(calculationErrorStatuses),
      normalizedSelectorInput,
    );
  }
  const unreportedUsageStatuses = selectUnreportedUsageStatuses(usageStatusesForWindow);
  if (unreportedUsageStatuses.length > 0) {
    if (billingResult.charges.length === 0) {
      // A window whose only due obligations are unreported usage services has
      // nothing acknowledged-omittable: it is simply unreported, and silently
      // finalizing (even at $0) would mark the period fulfilled.
      throw withRecurringWindowErrorContext(
        buildMissingUsageRecordsError(unreportedUsageStatuses),
        normalizedSelectorInput,
      );
    }
    if (!params.options?.acknowledgeUnreportedUsage) {
      // Mixed window: billable charges plus unreported usage. Omitting the
      // usage is a deliberate operator decision, never a default.
      throw withRecurringWindowErrorContext(
        buildUsageAcknowledgementRequiredError(unreportedUsageStatuses),
        normalizedSelectorInput,
      );
    }
    // Acknowledged: generate without the unreported usage. Their reports were
    // never created, so nothing is consumed and the obligations stay billable.
  }

  const clientContractId = getSingleClientContractIdFromCharges(billingResult.charges);
  if (clientContractId) {
    const poContext = await getClientContractPurchaseOrderContext({ knex, tenant, clientContractId });
    if (poContext.po_required && !poContext.po_number) {
      throw withRecurringWindowErrorContext(
        new Error(
          'Purchase Order is required for this contract but has not been provided. Please add a PO number to the contract before generating invoices.',
        ),
        normalizedSelectorInput,
      );
    }

    if (poContext.po_amount != null) {
      const defaultRegion = await getClientDefaultTaxRegionCode(knex, tenant, client_id);
      const invoiceTotal = await previewInvoiceTotalAfterDiscounts(
        knex,
        tenant,
        billingResult.charges,
        billingResult.totalAmount,
        client_id,
        cycleEnd,
        defaultRegion || '',
        billingResult.currency_code || 'USD',
      );
      const consumed = await getPurchaseOrderConsumedCents({ knex, tenant, clientContractId });
      const computed = computePurchaseOrderOverage({
        authorizedCents: poContext.po_amount,
        consumedCents: consumed,
        invoiceTotalCents: invoiceTotal,
      });
      if (computed.overageCents > 0 && !params.options?.allowPoOverage) {
        const currencyCode = billingResult.currency_code || 'USD';
        console.warn(
          `[generateInvoiceForNormalizedSelectionInputs] PO overage detected (client_contract_id=${clientContractId}). ` +
            `Over by ${formatCurrencyFromMinorUnits(computed.overageCents, 'en-US', currencyCode)}; continuing because PO limits are advisory.`,
        );
      }
    }
  }

  const clientSettings = await withTransaction(knex, async (trx: Knex.Transaction) => {
    return tenantDb(trx, tenant).table('client_billing_settings').where({ client_id }).first();
  });
  const defaultSettings = await withTransaction(knex, async (trx: Knex.Transaction) => {
    return tenantDb(trx, tenant).table('default_billing_settings').first();
  });
  const suppressZeroDollarInvoices =
    clientSettings?.suppress_zero_dollar_invoices ??
    defaultSettings?.suppress_zero_dollar_invoices ??
    DEFAULT_SUPPRESS_ZERO_DOLLAR_INVOICES;
  const zeroDollarInvoiceHandling =
    clientSettings?.zero_dollar_invoice_handling ??
    defaultSettings?.zero_dollar_invoice_handling ??
    DEFAULT_ZERO_DOLLAR_INVOICE_HANDLING;

  const zeroDollarInvoice = billingResult.finalAmount === 0;
  const zeroDollarHasPersistableContent = hasPersistedInvoiceContent(billingResult);
  if (billingResult.charges.length === 0 && !zeroDollarHasPersistableContent) {
    if (
      suppressZeroDollarInvoices ||
      billingResult.emptyReason?.code === 'NO_BILLABLE_ACTIVITY'
    ) {
      throw withRecurringWindowErrorContext(
        buildNoBillableActivityError(billingResult, normalizedSelectorInput),
        normalizedSelectorInput,
      );
    }
  }
  if (zeroDollarInvoice) {
    if (suppressZeroDollarInvoices && !zeroDollarHasPersistableContent) {
      throw withRecurringWindowErrorContext(
        buildNoBillableActivityError(billingResult, normalizedSelectorInput),
        normalizedSelectorInput,
      );
    }

    const createdInvoice = await createInvoiceFromBillingResultImpl(
      user,
      { tenant },
      billingResult,
      client_id,
      cycleStart,
      cycleEnd,
      billing_cycle_id,
      user.user_id,
      {
        knex,
        invoiceDate: params.options?.invoiceDate,
        recurringSelectorInputs: params.normalizedSelectorInputs,
        billingProfileId: intendedBillingProfileId,
      },
    );
    if (zeroDollarInvoiceHandling === 'finalized') {
      await finalizeInvoiceWithKnex(createdInvoice.invoice_id, knex, tenant, user.user_id);
    }
    return Invoice.getFullInvoiceById(knex, tenant, createdInvoice.invoice_id);
  }

  if (billingResult.charges.length === 0) {
    throw withRecurringWindowErrorContext(
      buildNoBillableActivityError(billingResult, normalizedSelectorInput),
      normalizedSelectorInput,
    );
  }
  for (const charge of billingResult.charges) {
    if (charge.rate === undefined || charge.rate === null) {
      throw withRecurringWindowErrorContext(
        new Error(`Service "${charge.serviceName}" has an undefined rate`),
        normalizedSelectorInput,
      );
    }
  }

  const createdInvoice = await createInvoiceFromBillingResultImpl(
    user,
    { tenant },
    billingResult,
    client_id,
    cycleStart,
    cycleEnd,
    billing_cycle_id,
    user.user_id,
    {
      knex,
      invoiceDate: params.options?.invoiceDate,
      recurringSelectorInputs: params.normalizedSelectorInputs,
      billingProfileId: intendedBillingProfileId,
    },
  );

  return Invoice.getFullInvoiceById(knex, tenant, createdInvoice.invoice_id);
}

export const generateInvoiceForSelectionInputs = withAuth(async (
  user,
  { tenant },
  selectorInputs: IRecurringDueSelectionInput[],
  options: IInvoiceGenerationRequestOptions = {},
  bridgeMetadata?: RecurringBridgeMetadata,
): Promise<InvoiceViewModel | null | InvoiceGenerationActionError> => {
  return withInvoiceGenerationActionErrors(async () => {
  if (!await hasPermission(user, 'invoice', 'create') && !await hasPermission(user, 'invoice', 'generate')) {
    throw new Error('Permission denied: invoice create or generate required');
  }

  const { knex } = await createTenantKnex();
  if (!Array.isArray(selectorInputs) || selectorInputs.length === 0) {
    throw new Error('No recurring execution windows selected');
  }

  let normalizedSelectorInputs: IRecurringDueSelectionInput[];
  try {
    normalizedSelectorInputs = await Promise.all(
      selectorInputs.map((selectorInput) =>
        normalizeRecurringSelectorInput({
          knex,
          tenant,
          selectorInput,
        }),
      ),
    );
  } catch (error) {
    throw withRecurringWindowErrorContext(
      error instanceof Error
        ? error
        : new Error('An error occurred while validating the recurring execution window.'),
      selectorInputs[0],
    );
  }

  return generateInvoiceForNormalizedSelectionInputs({
    user,
    tenant,
    knex,
    normalizedSelectorInputs,
    options,
    bridgeMetadata,
  });
  });
});

export const generateInvoiceNumber = withAuth(async (
  user,
  { tenant },
  _trx?: Knex.Transaction
): Promise<string> => {
  // Check permissions
  if (!await hasPermission(user, 'invoice', 'create') && !await hasPermission(user, 'invoice', 'generate')) {
    throw new Error('Permission denied: Cannot generate invoice numbers');
  }

  const { knex } = await createTenantKnex();
  return SharedNumberingService.getNextNumber('INVOICE', {
    knex: _trx ?? knex,
    tenant,
  });
});

export const generateInvoicePDF = withAuth(async (
  user,
  { tenant },
  invoiceId: string
): Promise<{ file_id: string } | InvoiceGenerationActionError> => {
  return withInvoiceGenerationActionErrors(async () => {
  const { knex } = await createTenantKnex();

  // Check permissions
  if (!await hasPermission(user, 'invoice', 'create') && !await hasPermission(user, 'invoice', 'generate')) {
    throw new Error('Permission denied: Cannot generate invoice PDFs');
  }

  // Use the factory function to create the PDF generation service
  const pdfGenerationService = createPDFGenerationService(tenant);

  const invoice = await withTransaction(knex, async (trx: Knex.Transaction) => {
    return await tenantDb(trx, tenant).table('invoices')
      .where({ invoice_id: invoiceId })
      .first(['invoice_number']);
  });

  if (!invoice?.invoice_number) {
    throw new Error('Invoice not found');
  }

  const fileRecord = await pdfGenerationService.generateAndStore({
    invoiceId,
    invoiceNumber: invoice.invoice_number,
    userId: user.user_id
  });

  return { file_id: fileRecord.file_id };
  });
});

export const downloadInvoicePDF = withAuth(async (
  user,
  { tenant },
  invoiceId: string,
  templateId?: string | null
): Promise<{ pdfData: number[]; invoiceNumber: string } | InvoiceGenerationActionError> => {
  return withInvoiceGenerationActionErrors(async () => {
  try {
    console.log('[downloadInvoicePDF] Called with invoiceId:', invoiceId, 'templateId:', templateId);

    const { knex } = await createTenantKnex();

    // Check permissions
    if (!await hasPermission(user, 'invoice', 'read')) {
      throw new Error('Permission denied: Cannot download invoice PDFs');
    }

    // Get invoice details
    const invoice = await withTransaction(knex, async (trx: Knex.Transaction) => {
      return await tenantDb(trx, tenant).table('invoices')
        .where({ invoice_id: invoiceId })
        .first();
    });

    if (!invoice) {
      throw new Error('Invoice not found');
    }

    console.log('[downloadInvoicePDF] Generating PDF for invoice:', invoice.invoice_number);
    // File the PDF as a document and hand back the stored bytes, so what the
    // biller downloads is the artifact on record rather than a throwaway render.
    const pdfBuffer = await getStoredInvoicePdf({
      tenant,
      invoiceId,
      invoiceNumber: invoice.invoice_number,
      userId: user.user_id,
      templateId: templateId || undefined,
      logLabel: '[downloadInvoicePDF]',
    });

    console.log('[downloadInvoicePDF] PDF generated, size:', pdfBuffer.length, 'bytes');
    // Convert Buffer to plain array for serialization across server/client boundary
    return {
      pdfData: Array.from(pdfBuffer),
      invoiceNumber: invoice.invoice_number
    };
  } catch (error) {
    console.error('[downloadInvoicePDF] Error:', error);
    console.error('[downloadInvoicePDF] Error stack:', error instanceof Error ? error.stack : 'No stack trace');
    throw error;
  }
  });
});

export async function createInvoiceFromBillingResultImpl(
  user,
  { tenant },
  billingResult: IBillingResult,
  clientId: string,
  cycleStart: ISO8601String,
  cycleEnd: ISO8601String,
  billing_cycle_id: string | null,
  userId: string,
  options: {
    projectId?: string;
    knex?: Knex;
    invoiceDate?: string;
    /**
     * The recurring execution windows this invoice was generated for. When
     * present, each fulfilled recurring service period those windows represent is
     * claimed for the invoice atomically with charge persistence — including
     * periods whose lines produced no charges (zero-dollar usage/bucket) and
     * would otherwise stay unclaimed, blind to the duplicate detector.
     * Unreported usage deliberately omitted from the invoice remains due.
     */
    recurringSelectorInputs?: IRecurringDueSelectionInput[];
    /** Resolved from the selected recurring execution window. */
    billingProfileId?: string | null;
  } = {},
): Promise<IInvoice> {
  // Verify that the userId matches the current user
  if (user.user_id !== userId) {
    throw new Error('Permission denied: User ID mismatch');
  }

  const knex = options.knex ?? (await createTenantKnex()).knex;

  const client = await getClientDetails(knex, tenant, clientId);
  let region_code = await getClientDefaultTaxRegionCode(knex, tenant, clientId);
  const taxService = new TaxService();

  if (!region_code) {
    console.warn(`[createInvoiceFromBillingResult] Client ${clientId} (${client.client_name}) has no default tax region. Attempting to create default tax settings automatically.`);
    try {
      await taxService.ensureDefaultTaxSettings(clientId);
      region_code = await getClientDefaultTaxRegionCode(knex, tenant, clientId);
    } catch (autoConfigError) {
      console.error(`[createInvoiceFromBillingResult] Failed to auto-configure default tax region for client ${clientId}:`, autoConfigError);
    }
  }

  if (!region_code) {
    console.error(`[createInvoiceFromBillingResult] Cannot create invoice for client ${clientId} (${client.client_name}) because it lacks a default tax region (region_code) even after auto-configuration attempt.`);
    throw new Error(`Client '${client.client_name}' does not have a default tax region configured. Please set one before generating invoices.`);
  }
  // `invoice_date` (and the due date computed from it) is the invoice's "today".
  // The calendar month-end close passes `options.invoiceDate` — the tenant-local
  // final calendar day its eligibility gate approved — so the draft is stamped on
  // the billing calendar. Every other caller omits it and gets the tenant-local
  // calendar date (never the server host's UTC date). `knex` may be a transaction.
  const currentDate = options.invoiceDate ?? (await resolveTenantToday(knex, tenant)).toString();
  // taxService initialized above
  // let subtotal = 0; // Subtotal will be calculated by persistInvoiceCharges

  // Determine tax source for this invoice based on client/tenant settings
  const taxSource = await getInitialInvoiceTaxSource(clientId);
  const useTaxDelegation = await shouldUseTaxDelegation(clientId);

  const clientContractId = getSingleClientContractIdFromCharges(billingResult.charges);

  // Which profile this invoice bills (F094–F096). For a cycle created before
  // S8, or a client nobody has segmented, this is the client's default profile
  // and nothing downstream changes.
  const cycleBillingProfileId = billing_cycle_id
    ? await getCycleBillingProfileId(knex, tenant, billing_cycle_id, clientId)
    : null;
  const profileScope = await resolveInvoiceProfileScope(
    knex,
    tenant,
    clientId,
    options.billingProfileId ?? cycleBillingProfileId,
  );
  // F095 — bill-to, PO, delivery, and tax identity come from the profile,
  // falling back to the client field by field.
  const billingIdentity = await resolveEffectiveBillingIdentity(
    knex,
    tenant,
    clientId,
    profileScope.billingProfileId,
  );

  const contractPoNumber = clientContractId
    ? (await getClientContractPurchaseOrderContext({ knex, tenant, clientContractId })).po_number
    : null;
  // A PO on the contract is specific to that agreement and outranks the
  // profile's standing PO number.
  const invoicePoNumber = contractPoNumber ?? billingIdentity.poNumber ?? null;
  // Terms and payment method come from the invoice's profile too. The method
  // is snapshotted so a later profile edit never changes an issued invoice,
  // including whether it offers online payment.
  const due_date = dueDateForPaymentTerms(currentDate, billingIdentity.paymentTerms);

  // Create base invoice object
  const invoiceData = {
    client_id: clientId,
    ...(options.projectId ? { project_id: options.projectId } : {}),
    client_contract_id: clientContractId,
    billing_profile_id: profileScope.billingProfileId,
    payment_method: billingIdentity.preferredPaymentMethod,
    po_number: invoicePoNumber,
    invoice_date: toISODate(Temporal.PlainDate.from(currentDate)),
    due_date,
    subtotal: 0,
    tax: 0,
    total_amount: 0,
    status: 'draft',
    invoice_number: '',
    credit_applied: 0,
    billing_cycle_id,
    tenant,
    currency_code: billingResult.currency_code || 'USD',
    is_manual: false,
    // `billing_period_start/end` stores the INVOICE WINDOW (when this cycle may be cut),
    // not the service period. Service periods live in `recurring_service_periods`.
    // Column rename to `invoice_window_*` is pending — do not treat these as customer-facing dates.
    billing_period_start: toPlainDate(cycleStart),
    billing_period_end: toPlainDate(cycleEnd),
    // Tax source: 'internal', 'pending_external', or 'external'
    tax_source: taxSource
  };

  const persistInvoice = async (trx: Knex.Transaction) => {
    if (!await hasPermission(user, 'invoice', 'create', trx) && !await hasPermission(user, 'invoice', 'generate', trx)) {
      throw new Error('Permission denied: Cannot create invoices');
    }
    const [invoice] = await tenantDb(trx, tenant).table('invoices').insert(invoiceData).returning('*');
    if (!invoice) {
      throw new Error('Invoice creation completed without returning an invoice.');
    }

    // Persist all items (including fixed details) using the dedicated service function
    const sessionObject: Session = {
      user: {
        id: user.user_id,
        email: user.email,
        name: `${user.first_name || ''} ${user.last_name || ''}`.trim() || user.username,
        username: user.username,
        image: user.icon,
        proToken: '', // Not available in user, using empty string
        tenant: user.tenant,
        user_type: user.user_type,
        clientId: undefined, // Not available in user
        contactId: user.contact_id
      },
      expires: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString() // 24 hours from now
    };
    // F094 — the charges this cycle's profile is responsible for. Returns the
    // full set unchanged unless some profile of this client bills separately,
    // so an unsegmented client's invoice is untouched.
    const scopedCharges = scopeChargesToProfile(billingResult.charges, profileScope);
    const scopedChargeSet = new Set(scopedCharges);
    const excludedServicePeriodRecordIds = billingResult.charges
      .filter((charge) => !scopedChargeSet.has(charge))
      .map((charge) => charge.servicePeriodRecordId)
      .filter((recordId): recordId is string => Boolean(recordId));
    const capDeltas = await prepareProjectCapChargesForPersistence(
      trx,
      scopedCharges,
      billingResult.currency_code ?? null,
    );
    const projectScheduleCharges = scopedCharges.filter(isProjectScheduleCharge);
    // One-time mid-period true-ups are owned by the reconcile ledger, not by the
    // engine's supplemental charge, so they keep their revision provenance and
    // reconcile in place on regeneration. Exclude them from ordinary
    // persistence and materialise them from the ledger instead.
    const standardCharges = scopedCharges.filter(
      (charge) => !isProjectScheduleCharge(charge) && !charge.contractChangeAdjustment,
    );
    const standardSubtotal = await persistInvoiceCharges(
      trx,
      invoice.invoice_id,
      standardCharges,
      client,
      sessionObject,
      tenant,
      {
        // Project invoices bill project work directly; their charges are not
        // backed by persisted recurring service periods, so the recurring
        // linkage assertion does not apply to them.
        requireRecurringServicePeriodLinkage: !options.projectId,
      }
    );
    const projectScheduleSubtotal = await persistProjectScheduleCharges(
      trx,
      invoice.invoice_id,
      projectScheduleCharges,
      client,
      tenant,
      userId,
    );
    // A deleted owner draft releases its settlement back to pending so this
    // invoice can claim it instead of stranding the true-up.
    await releaseOrphanedContractAdjustments({ trx, tenant });
    const reconciledAdjustments = await reconcileContractChangeAdjustmentsForInvoice({
      trx,
      tenant,
      invoiceId: invoice.invoice_id,
    });
    const calculatedSubtotal =
      standardSubtotal + projectScheduleSubtotal + reconciledAdjustments.amountCents;

    // Included recurring periods are linked to this invoice in this same
    // transaction, including legitimate zero-dollar leftovers. Profile-excluded
    // charge periods and deliberately omitted unreported usage stay due for the
    // invoice that can actually fulfill them.
    if (options.recurringSelectorInputs?.length && !options.projectId) {
      await claimRecurringServicePeriodsForSelectionInputs({
        tx: trx,
        tenant,
        invoiceId: invoice.invoice_id,
        // Unresolved time/usage selections identify source records, not
        // recurring obligations. Their invoice linkage is handled by charges.
        selectorInputs: options.recurringSelectorInputs.filter((selector) => !isNonPeriodSelectorInput(selector)),
        linkedAt: Temporal.Now.instant().toString(),
        omittedUsagePeriods: selectUnreportedUsageStatuses(billingResult.usageServicePeriodStatuses ?? []),
        excludedServicePeriodRecordIds,
      });
    }

    // Mark ticket/project materials in this billing window as billed by this invoice.
    // These materials were included by BillingEngine as non-contract charges (like usage/time).
    {
      const billedAt = Temporal.Now.instant().toString();
      const materialCharges = scopedCharges.filter((charge): charge is IProductCharge => (
        charge.type === 'product'
        && Boolean((charge as IProductCharge).material_source_id)
        && Boolean((charge as IProductCharge).material_source_type)
      ));
      const projectMaterialIds = materialCharges
        .filter((charge) => charge.material_source_type === 'project')
        .map((charge) => charge.material_source_id!);
      const ticketMaterialIds = materialCharges
        .filter((charge) => charge.material_source_type === 'ticket')
        .map((charge) => charge.material_source_id!);

      if (projectMaterialIds.length > 0) {
        const uniqueProjectMaterialIds = [...new Set(projectMaterialIds)];
        const updatedCount = await tenantDb(trx, tenant).table('project_materials')
          .where({ is_billed: false })
          .whereIn('project_material_id', uniqueProjectMaterialIds)
          .update({
            is_billed: true,
            billed_invoice_id: invoice.invoice_id,
            billed_at: billedAt,
            updated_at: billedAt
          });
        if (updatedCount !== uniqueProjectMaterialIds.length) {
          throw new ManualInvoiceError('SOURCE_CHANGED', 'A project product changed before the invoice could be committed. Refresh and try again.');
        }
      }
      if (ticketMaterialIds.length > 0) {
        const claims = materialCharges
          .filter((charge) => charge.material_source_type === 'ticket')
          .map((charge) => {
            if (!charge.material_source_updated_at) {
              throw new Error('Ticket material source version is required.');
            }
            return {
              sourceId: charge.material_source_id!,
              sourceUpdatedAt: charge.material_source_updated_at,
              expected: {
                serviceId: charge.service_id,
                quantity: charge.quantity,
                rate: charge.rate,
              },
            };
          });
        const claimedIds = await claimTicketChargeSources(
          trx, tenant, 'ticket_material', claims, invoice.invoice_id, billedAt,
        );
        if (claimedIds.size !== claims.length) {
          throw new ManualInvoiceError('SOURCE_CHANGED', 'A ticket product changed before the invoice could be committed. Refresh and try again.');
        }
      }
    }

    // One shared evaluator owns configured automatic discounts. It reads the
    // persisted rows, so generation, preview and draft refresh all apply the
    // same scopes, invoice-period eligibility and rounding. Discounts return a
    // positive magnitude.
    const { automaticDiscountAmount } =
      await reconcileAutomaticInvoiceAdjustments(trx, tenant, invoice.invoice_id);

    // Use the subtotal returned by persistInvoiceCharges minus the shared
    // automatic discount settlement.
    const subtotal = calculatedSubtotal - automaticDiscountAmount;

    // Leverage the shared tax helper so automated invoices mirror manual invoices
    const calculatedTax = await calculateAndDistributeTax(
      trx,
      invoice.invoice_id,
      client,
      taxService,
      tenant
    );

    const finalSubtotal = Math.ceil(subtotal);
    const finalTax = Math.ceil(calculatedTax);
    const totalAmount = finalSubtotal + finalTax;
    const availableCredit = await ClientContractLine.getClientCredit(clientId);
    const creditToApply = Math.min(availableCredit, Math.ceil(totalAmount));

    // Update the invoice with subtotal, tax, and total amount
    await tenantDb(trx, tenant).table('invoices')
      .where({ invoice_id: invoice.invoice_id })
      .update({
        subtotal: finalSubtotal,
        tax: finalTax,
        total_amount: Math.ceil(totalAmount),
        credit_applied: 0
      });

    // Corrected call signature: removed finalSubtotal and finalTax as they are recalculated internally
    await updateInvoiceTotalsAndRecordTransaction(
      trx,
      invoice.invoice_id,
      client,
      tenant,
      invoiceData.invoice_number
      // expirationDate is optional and not needed here
    );

    // Keep the action result aligned with the totals committed above. This is
    // especially important when persistence re-applies a project cap and
    // changes the previewed charge totals.
    const persistedInvoice: IInvoice = {
      ...invoice,
      subtotal: finalSubtotal,
      tax: finalTax,
      total_amount: Math.ceil(totalAmount),
      credit_applied: 0,
    };

    if (capDeltas.length > 0) {
      const invoiceTransaction = await tenantDb(trx, tenant).table('transactions')
        .where({
          invoice_id: invoice.invoice_id,
          type: 'invoice_generated',
        })
        .orderBy('created_at', 'desc')
        .first('transaction_id', 'metadata');
      if (!invoiceTransaction) {
        throw new Error(`Invoice transaction for ${invoice.invoice_id} was not found`);
      }
      const existingMetadata = invoiceTransaction.metadata
        && typeof invoiceTransaction.metadata === 'object'
        ? invoiceTransaction.metadata
        : {};
      await tenantDb(trx, tenant).table('transactions')
        .where({ transaction_id: invoiceTransaction.transaction_id })
        .update({
          metadata: {
            ...existingMetadata,
            project_billing_cap_deltas: capDeltas,
            project_billing_cap_rolled_back: false,
          },
        });
    }

    return { invoice: persistedInvoice, capDeltas };
  };

  let newInvoice: IInvoice | null = null;
  let persistedCapDeltas: ProjectCapPersistenceDelta[] = [];
  const maxRetries = 3;
  let retryCount = 0;
  while (retryCount < maxRetries) {
    try {
      invoiceData.invoice_number = await generateInvoiceNumber();
      const persisted = await withTransaction(knex, persistInvoice);
      newInvoice = persisted.invoice;
      persistedCapDeltas = persisted.capDeltas;
      break;
    } catch (error: unknown) {
      if (error instanceof Error &&
        'code' in error &&
        error.code === '23505' &&
        'constraint' in error &&
        error.constraint === 'unique_invoice_number_per_tenant') {
        retryCount++;
        if (retryCount >= maxRetries) {
          throw new Error('Unable to generate a unique invoice number after multiple attempts.');
        }
      } else {
        throw error;
      }
    }
  }

  if (!newInvoice) {
    throw new Error('Invoice creation completed without returning an invoice.');
  }

  const invoicedScheduleRows = await knex('project_billing_schedule_entries as entry')
    .join('project_billing_configs as config', function joinProjectBillingConfig() {
      this.on('config.tenant', '=', 'entry.tenant')
        .andOn('config.config_id', '=', 'entry.config_id');
    })
    .where('entry.tenant', tenant)
    .andWhere('entry.invoice_id', newInvoice.invoice_id)
    .select<Array<{
      schedule_entry_id: string;
      config_id: string;
      project_id: string;
      description: string;
      requires_payment_before_work: boolean;
    }>>(
      'entry.schedule_entry_id',
      'entry.config_id',
      'config.project_id',
      'entry.description',
      'entry.requires_payment_before_work',
    );
  const projectBillingCtx = { tenantId: tenant, actor: { actorType: 'USER' as const, actorUserId: userId } };
  for (const entry of invoicedScheduleRows) {
    await publishWorkflowEvent({
      eventType: 'PROJECT_BILLING_SCHEDULE_STATUS_CHANGED',
      payload: buildProjectBillingSchedulePayload({
        projectId: entry.project_id,
        configId: entry.config_id,
        entryId: entry.schedule_entry_id,
        description: entry.description,
        status: 'invoiced',
        previousStatus: 'approved',
        requiresPaymentBeforeWork: entry.requires_payment_before_work,
        userId,
        changes: { invoiceId: newInvoice.invoice_id },
      }),
      ctx: projectBillingCtx,
    });
  }

  for (const delta of persistedCapDeltas) {
    for (const threshold of delta.notifiedThresholds) {
      await publishWorkflowEvent({
        eventType: 'PROJECT_BUDGET_THRESHOLD_REACHED',
        payload: buildProjectBudgetThresholdReachedPayload({
          projectId: delta.projectId,
          threshold,
          billed: delta.billedAfter,
          cap: delta.cap,
        }),
        ctx: projectBillingCtx,
      });
    }
    if (isFirstProjectCapOverage(delta.writtenDownBefore, delta.writtenDownAfter)) {
      await publishWorkflowEvent({
        eventType: 'PROJECT_BUDGET_EXCEEDED',
        payload: buildProjectBudgetExceededPayload({
          projectId: delta.projectId,
          invoiceId: newInvoice.invoice_id,
          billed: delta.billedAfter,
          attempted: delta.billedAfter + delta.writtenDownAfter,
          cap: delta.cap,
          writtenDown: delta.writtenDownAfter,
        }),
        ctx: projectBillingCtx,
      });
    }
  }

  // Track analytics
  const { analytics, AnalyticsEvents } = await getAnalyticsAsync();
  analytics.capture(AnalyticsEvents.INVOICE_GENERATED, {
    invoice_id: newInvoice.invoice_id,
    invoice_number: newInvoice.invoice_number,
    client_id: clientId,
    subtotal: newInvoice.subtotal,
    tax: newInvoice.tax,
    total_amount: newInvoice.total_amount,
    billing_period_start: cycleStart,
    billing_period_end: cycleEnd,
    charge_count: billingResult.charges.length,
    discount_count: billingResult.discounts.length,
    is_manual: false
  }, userId);

  return newInvoice;
}

export const createInvoiceFromBillingResult = withAuth(
  createInvoiceFromBillingResultImpl,
);
