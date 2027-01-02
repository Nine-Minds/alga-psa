import { Temporal } from '@js-temporal/polyfill';
import { describeContributedEntry } from '../lib/billing/timeEntryWorkContext';
import { ManualInvoiceError, type HandledManualInvoiceErrorCode } from '../errors/manualInvoiceErrors';
import { createTenantKnex, tenantDb } from '@alga-psa/db';
import { v4 as uuidv4 } from 'uuid';
import { TaxService } from './taxService';
import { generateInvoiceNumber } from '@alga-psa/billing/actions/invoiceGeneration';
import type { InvoiceViewModel, IInvoiceCharge as ManualInvoiceItem, NetAmountItem, DiscountType, ManualInvoiceSourceLink } from '@alga-psa/types'; // Renamed for clarity
import type { IBillingCharge, IFixedPriceCharge, IService, TransactionType, RecurringChargeFamily, IHourBlockCharge, IPrepaidBlockCharge, IBucketCharge, ITimeBasedCharge, InvoiceTimeEntrySnapshot } from '@alga-psa/types'; // Added import
import type { IClientWithLocation } from '@alga-psa/types';
import { Knex } from 'knex';
import { Session } from 'next-auth';
import type { ISO8601String, IRecurringDueSelectionInput, IUsageServicePeriodStatus } from '@alga-psa/types';
import { getClientDefaultTaxRegionCode } from '@alga-psa/shared/billingClients';
import { resolveEffectiveBillingIdentity } from '@alga-psa/shared/billingClients/billingProfileSettings';
import { isOfflinePaymentMethod } from '@alga-psa/shared/billingClients/paymentPreferences';
import { canonicalizeRecurringServicePeriodScheduleKey } from '@alga-psa/shared/billingClients/recurringServicePeriodKeys';
import { DEFAULT_UNIT_CODE, HOUR_UNIT_CODE, resolveUnitOfMeasure } from '@alga-psa/core/unitOfMeasure';
import { computePrepaidBlockExpirationDate } from '../lib/prepaidBlockDates';
import { createPendingHourBlockForInvoiceCharge } from './pendingHourBlockService';
import { reconcileLineAllocations } from '@alga-psa/shared/billingClients/hourBlockService';
import { overPrepaidBlockDescription, prepaidBlockFeeDescription } from '../lib/billing/compute/prepaidBlockDescriptions';
import { getClientDefaultBillingProfileId } from '../lib/billing/billingProfileLookup';
import { resolveChargeProfile } from '../lib/billing/billingProfileResolution';
import { resolveInvoiceBillingRecipient } from './invoiceBillingRecipientService';
import { allocateDiscountsBeforeTax, buildDiscountTaxEntities, type DiscountPool, type DiscountTaxEntity, type DiscountTaxLineInput } from '../lib/discountAllocationBeforeTax';
import { discountPoolFromInvoiceRow, resolvePercentageDiscountAmounts } from '../lib/billing/invoiceDiscountPools';
import { getCurrentUserAsync, hasPermissionAsync, getSessionAsync, getAnalyticsAsync } from '../lib/authHelpers';
import { buildBundleSnapshot, loadPreviousBundlePeriods, type BundleSnapshotDetailInput, type PreviousPeriodRequest } from '../lib/invoiceBundleComponents';
import { resolveDelegatedChargeTaxPolicy } from './accountingSync/delegatedTaxPolicy';
import { isTaxProviderInvoice, markInvoiceTaxPending } from '@alga-psa/shared/billingClients/taxProvider/invoiceTaxPending';
import { distributeExternalTaxToFixedDetails, zeroFixedDetailTaxForInvoice } from './delegatedFixedDetailTax';
import { claimTicketChargeSources, type TicketChargeSourceClaim, type TicketChargeSourceKind } from '../lib/billing/ticketChargeClaims';
import { BILLABLE_TICKET_MATERIAL_MODE } from '../lib/billing/ticketMaterialBilling';


// Helper interface for tax calculation
interface ITaxableEntity {
  id: string; // item_id or item_detail_id
  type: 'item' | 'fixed_detail';
  amount: number; // net_amount or allocated_amount (in cents)
  taxRegion: string;
  isTaxable: boolean;
  parentId?: string; // item_id for fixed_detail
  calculatedTax?: number; // Calculated tax share (in cents)
  taxRate?: number; // Tax rate applied
}

interface InvoiceContext {
  session: Session;
  knex: Knex;
  tenant: string;
}

function tenantScopedTable(knexOrTrx: Knex | Knex.Transaction, tenant: string, table: string): Knex.QueryBuilder {
  return tenantDb(knexOrTrx, tenant).table(table);
}

async function linkRecurringServicePeriodToInvoiceDetail(params: {
  tx: Knex.Transaction;
  tenant: string;
  clientId: string;
  invoiceId: string;
  invoiceChargeId: string;
  invoiceChargeDetailId: string;
  servicePeriodRecordId?: string | null;
  configId?: string | null;
  contractLineId?: string | null;
  servicePeriodStart?: string | null;
  servicePeriodEnd?: string | null;
  billingTiming?: 'arrears' | 'advance' | null;
  linkedAt: string;
}) {
  const {
    tx,
    tenant,
    clientId,
    invoiceId,
    invoiceChargeId,
    invoiceChargeDetailId,
    servicePeriodRecordId,
    configId,
    contractLineId,
    servicePeriodStart,
    servicePeriodEnd,
    billingTiming,
    linkedAt,
  } = params;

  if ((!configId && !contractLineId) || !servicePeriodStart || !servicePeriodEnd || !billingTiming) {
    return 0;
  }

  if (!servicePeriodRecordId) {
    return 0;
  }

  return tenantScopedTable(tx, tenant, 'recurring_service_periods')
    .where({
      record_id: servicePeriodRecordId,
    })
    .whereIn('lifecycle_state', ['generated', 'edited', 'locked'])
    .whereNull('invoice_charge_detail_id')
    .update({
      lifecycle_state: 'billed',
      invoice_id: invoiceId,
      invoice_charge_id: invoiceChargeId,
      invoice_charge_detail_id: invoiceChargeDetailId,
      invoice_linked_at: linkedAt,
      updated_at: linkedAt,
    });
}

function assertRecurringPeriodLinked(params: {
  updatedCount: number;
  invoiceId: string;
  invoiceChargeId: string;
  invoiceChargeDetailId: string;
  servicePeriodRecordId?: string | null;
}) {
  if (!params.servicePeriodRecordId) {
    throw new Error(
      `Internal error: recurring invoice detail ${params.invoiceChargeDetailId} for invoice ${params.invoiceId} is missing servicePeriodRecordId.`,
    );
  }
  if (params.updatedCount !== 1) {
    throw new Error(
      `Internal error: recurring service period ${params.servicePeriodRecordId} could not be linked to invoice ${params.invoiceId}, charge ${params.invoiceChargeId}, detail ${params.invoiceChargeDetailId}.`,
    );
  }
}

/**
 * Truncates a recurring window boundary to its date-only (YYYY-MM-DD) form.
 * Selector inputs may carry full ISO timestamps; the `date` columns they are
 * compared against are calendar dates.
 */
function toRecurringWindowDate(value: string): string {
  return value.slice(0, 10);
}

/**
 * Claims each fulfilled recurring service period represented by the generated
 * selection's execution windows for `invoiceId` — atomically with charge
 * persistence, inside the same transaction.
 *
 * Charge persistence links a period only when a charge references it. A
 * grouped window whose lines produced NO charges (zero-dollar usage/bucket
 * periods with no activity in the month) would otherwise leave its
 * recurring_service_periods rows at lifecycle_state=generated with no
 * invoice_id: invisible to the duplicate detector, so the same window could
 * be invoiced twice. This sweep claims the leftover rows for the invoice (or
 * aborts the whole transaction if a row was concurrently claimed by another
 * invoice), making the created invoice the window's single owner.
 *
 * Explicitly omitted unreported usage and charges excluded by billing-profile
 * scope remain due for a later invoice. Included zero-charge periods are still
 * swept so legitimate zero-value billing remains complete.
 * Swept rows keep `invoice_charge_detail_id` NULL — honestly recording that
 * no charge line backs them — while `lifecycle_state='billed'` + `invoice_id`
 * removes them from due-work listings and arms the duplicate guard.
 */
export async function claimRecurringServicePeriodsForSelectionInputs(params: {
  tx: Knex.Transaction;
  tenant: string;
  invoiceId: string;
  selectorInputs: IRecurringDueSelectionInput[];
  linkedAt: string;
  /** Unreported usage deliberately omitted from this invoice remains due. */
  omittedUsagePeriods?: Pick<IUsageServicePeriodStatus, 'client_contract_line_id' | 'service_period_start' | 'service_period_end'>[];
  /** Charges excluded by billing-profile scope must leave their obligations due. */
  excludedServicePeriodRecordIds?: string[];
}): Promise<void> {
  const { tx, tenant, invoiceId, selectorInputs, linkedAt } = params;
  // Usage diagnoses expose inclusive ends; recurring period storage uses
  // half-open boundaries. Match the complete line/period identity so another
  // service period for the same line is still claimed when it was billed.
  const omitted = new Set((params.omittedUsagePeriods ?? []).map((period) => JSON.stringify([
    period.client_contract_line_id,
    toRecurringWindowDate(period.service_period_start),
    Temporal.PlainDate.from(toRecurringWindowDate(period.service_period_end)).add({ days: 1 }).toString(),
  ])));
  const storedDate = (value: string | Date) => value instanceof Date
    ? value.toISOString().slice(0, 10)
    : toRecurringWindowDate(value);
  const excludedRecordIds = new Set(params.excludedServicePeriodRecordIds ?? []);

  for (const selectorInput of selectorInputs) {
    const executionWindow = selectorInput.executionWindow;
    const windowStart = toRecurringWindowDate(String(selectorInput.windowStart));
    const windowEnd = toRecurringWindowDate(String(selectorInput.windowEnd));

    const query = tenantScopedTable(tx, tenant, 'recurring_service_periods')
      .where({
        invoice_window_start: windowStart,
        invoice_window_end: windowEnd,
      })
      .whereNotIn('lifecycle_state', ['archived', 'superseded']);

    // Prepaid Block issuance selectors identify an issuance, not a recurring
    // obligation: there are no recurring_service_periods rows to claim.
    if (
      executionWindow.kind === 'client_cadence_window'
      && /^schedule:[^:]+:prepaid_block:[^:]+$/.test(executionWindow.scheduleKey ?? '')
    ) {
      continue;
    }

    if (executionWindow.kind === 'client_cadence_window') {
      query
        .where({
          cadence_owner: 'client',
          schedule_key: executionWindow.scheduleKey
            ? canonicalizeRecurringServicePeriodScheduleKey(executionWindow.scheduleKey)
            : null,
          period_key: executionWindow.periodKey ?? null,
        });
    } else if (executionWindow.kind === 'contract_cadence_window') {
      if (!executionWindow.contractLineId) {
        // Without a line identity the window cannot be resolved to period
        // rows; those windows keep linking exclusively through their charges.
        continue;
      }
      query.where({
        cadence_owner: 'contract',
        obligation_id: executionWindow.contractLineId,
      });
    } else {
      continue;
    }

    const rows = await query.select<{
      record_id: string; invoice_id: string | null; obligation_id: string;
      charge_family: string; service_period_start: string | Date; service_period_end: string | Date;
      due_position: string | null; provenance_kind: string | null; reason_code: string | null;
    }[]>(
      'record_id',
      'invoice_id',
      'obligation_id',
      'charge_family',
      'service_period_start',
      'service_period_end',
      'due_position',
      'provenance_kind',
      'reason_code',
    );

    if (rows.length === 0) {
      throw new Error(
        'Recurring service periods were not materialized for this recurring execution window.',
      );
    }

    // The arrears-only line repair adds an arrears catch-up row beside an advance period that
    // was already billed for the same window. Only in that case is a row billed to another
    // invoice skipped; everywhere else a period billed elsewhere is an integrity error.
    const hasRepairCatchUpSibling = executionWindow.kind === 'contract_cadence_window'
      && rows.some((row) => (!row.invoice_id || row.invoice_id === invoiceId)
        && row.provenance_kind === 'repair'
        && row.reason_code === 'stranded_advance_catch_up');

    for (const row of rows) {
      if (
        hasRepairCatchUpSibling
        && row.invoice_id
        && row.invoice_id !== invoiceId
        && row.due_position === 'advance'
      ) {
        continue;
      }
      if (row.charge_family === 'usage' && omitted.has(JSON.stringify([
        row.obligation_id, storedDate(row.service_period_start), storedDate(row.service_period_end),
      ]))) {
        continue;
      }
      if (row.invoice_id === invoiceId) {
        continue; // Already linked through one of this invoice's charges.
      }
      if (excludedRecordIds.has(row.record_id)) {
        continue; // Its charge belongs on another profile's invoice.
      }
      if (row.invoice_id) {
        throw new Error(
          `Internal error: recurring service period ${row.record_id} is already claimed by invoice ${row.invoice_id}; cannot also claim it for invoice ${invoiceId}.`,
        );
      }

      const updatedCount = await tenantScopedTable(tx, tenant, 'recurring_service_periods')
        .where({ record_id: row.record_id })
        .whereNull('invoice_id')
        .whereIn('lifecycle_state', ['generated', 'edited', 'locked'])
        .update({
          lifecycle_state: 'billed',
          invoice_id: invoiceId,
          invoice_linked_at: linkedAt,
          updated_at: linkedAt,
        });

      if (updatedCount !== 1) {
        throw new Error(
          `Internal error: recurring service period ${row.record_id} could not be claimed for invoice ${invoiceId}.`,
        );
      }
    }
  }
}

export async function linkAndMarkSourceBillingRecord(params: {
  tx: Knex.Transaction;
  tenant: string;
  invoiceId: string;
  invoiceItemId: string;
  charge: IBillingCharge;
  linkedAt: string;
}) {
  const { tx, tenant, invoiceId, invoiceItemId, charge, linkedAt } = params;

  if (charge.type === 'time') {
    const entryId = (charge as { entryId?: string | null }).entryId;
    if (!entryId) {
      return;
    }

    // An overtime entry is billed as two segment charges; the first one on
    // this invoice marks the entry, the other only adds its link row.
    const alreadyLinkedHere =
      (charge as ITimeBasedCharge).timeSegment != null &&
      Boolean(
        await tenantScopedTable(tx, tenant, 'invoice_time_entries')
          .where({ invoice_id: invoiceId, entry_id: entryId })
          .first('invoice_time_entry_id')
      );

    if (!alreadyLinkedHere) {
      const updatedCount = await tenantScopedTable(tx, tenant, 'time_entries')
        .where({ entry_id: entryId, invoiced: false, approval_status: 'APPROVED' })
        .update({ invoiced: true });

      if (updatedCount !== 1) {
        throw new Error(`Internal error: Time entry ${entryId} could not be marked invoiced for invoice ${invoiceId}.`);
      }
    }

    // Freeze the work-item snapshot at generation time. This row is the only
    // source ticket-level PDF detail may render from — finalized invoices
    // never re-join the mutable tickets/time_entries tables.
    const workItemSnapshot =
      (charge as { workItemSnapshot?: InvoiceTimeEntrySnapshot | null }).workItemSnapshot ?? null;

    await tenantScopedTable(tx, tenant, 'invoice_time_entries').insert({
      invoice_time_entry_id: uuidv4(),
      invoice_id: invoiceId,
      item_id: invoiceItemId,
      entry_id: entryId,
      work_item_snapshot: workItemSnapshot ? JSON.stringify(workItemSnapshot) : null,
      tenant,
      created_at: linkedAt,
    });
    return;
  }

  if (charge.type === 'usage') {
    const periodTotalId = (charge as { usagePeriodTotalId?: string | null })
      .usagePeriodTotalId;
    if (periodTotalId) {
      // Period-total report: consume exactly the recorded total revision the
      // charge carried. The conditional UPDATE (recorded + matching revision)
      // is the single-consumption lock: concurrent generation or a retry
      // cannot bill the total twice, and an invoiced total cannot be consumed
      // again. The total row itself records invoice linkage.
      const expectedRevision = (charge as {
        usagePeriodTotalRevision?: number | null;
      }).usagePeriodTotalRevision;
      const totalUpdate = tenantScopedTable(tx, tenant, 'usage_period_totals')
        .where({ period_total_id: periodTotalId, tenant })
        .where('lifecycle_state', 'recorded');
      if (expectedRevision != null) {
        totalUpdate.where('revision', expectedRevision);
      }
      const updatedCount = await totalUpdate.update({
        lifecycle_state: 'billed',
        invoice_id: invoiceId,
        invoice_charge_id: invoiceItemId,
        consumed_at: linkedAt,
        updated_at: linkedAt,
      });

      if (updatedCount !== 1) {
        throw new Error(
          `Internal error: Usage period total ${periodTotalId} (revision ${expectedRevision ?? 'any'}) could not be marked invoiced for invoice ${invoiceId}. It may have been edited, already invoiced, or deleted.`,
        );
      }
      return;
    }

    const usageId = (charge as { usageId?: string | null }).usageId;
    if (!usageId) {
      return;
    }

    const updatedCount = await tenantScopedTable(tx, tenant, 'usage_tracking')
      .where({ usage_id: usageId, invoiced: false })
      .update({ invoiced: true });

    if (updatedCount !== 1) {
      throw new Error(`Internal error: Usage record ${usageId} could not be marked invoiced for invoice ${invoiceId}.`);
    }

    await tenantScopedTable(tx, tenant, 'invoice_usage_records').insert({
      invoice_usage_record_id: uuidv4(),
      invoice_id: invoiceId,
      usage_id: usageId,
      tenant,
      created_at: linkedAt,
    });
  }

  // Prepaid hour block informational line: mark the fully-covered time entries
  // invoiced and link invoice_time_entries rows so covered time does not linger
  // forever as "unbilled". Partially covered entries are already marked by
  // their hourly remainder charge. An entry already linked to an invoice
  // (e.g. a re-generated line) is skipped; a stale unlinked source aborts below.
  if (charge.type === 'hour_block') {
    const coveredEntryIds = (charge as { coveredEntryIds?: string[] }).coveredEntryIds ?? [];
    for (const entryId of coveredEntryIds) {
      const alreadyLinked = await tenantScopedTable(tx, tenant, 'invoice_time_entries')
        .where({ entry_id: entryId }).first('invoice_time_entry_id');
      if (alreadyLinked) continue;

      const updatedCount = await tenantScopedTable(tx, tenant, 'time_entries')
        .where({ entry_id: entryId, invoiced: false, approval_status: 'APPROVED' })
        .update({ invoiced: true });

      if (updatedCount === 1) {
        await tenantScopedTable(tx, tenant, 'invoice_time_entries').insert({
          invoice_time_entry_id: uuidv4(),
          invoice_id: invoiceId,
          item_id: invoiceItemId,
          entry_id: entryId,
          tenant,
          created_at: linkedAt,
        });
      } else {
        // A pre-existing invoice link is an idempotent duplicate. A source entry
        // that is still unlinked but no longer approved was concurrently reversed
        // (or otherwise changed) after charge calculation; abort the whole invoice
        // transaction so its already-persisted consumption line cannot go stale.
        const source = await tenantScopedTable(tx, tenant, 'time_entries')
          .where({ entry_id: entryId }).first('invoiced', 'approval_status');
        const linked = await tenantScopedTable(tx, tenant, 'invoice_time_entries')
          .where({ entry_id: entryId }).first('invoice_time_entry_id');
        if (!source) {
          throw new Error(`Time entry ${entryId} disappeared before hour block invoice linkage.`);
        }
        if (!linked) {
          throw new Error(`Time entry ${entryId} is no longer approved for hour block invoice linkage.`);
        }
      }
    }
  }
}

// LEVERAGE: pattern line-recurring-streams — maps a charge type back to a recurring family/stream; it should come from the same source as contractLineRecurringStreams once prepaid_block charges are linked
function getRecurringChargeFamilyForInvoiceLinkage(
  charge: IBillingCharge,
): RecurringChargeFamily | null {
  switch (charge.type) {
    case 'fixed':
    case 'product':
    case 'license':
    case 'bucket':
    case 'usage':
      return charge.type;
    case 'time':
      return 'hourly';
    case 'prepaid_block':
      // Only cadence blocks (no issuance) hold a recurring service period.
      return (charge as IPrepaidBlockCharge).issuance_id ? null : 'prepaid_block';
    default:
      return null;
  }
}

/**
 * Line description for a time charge: overtime segments say so, and late time
 * names the service period of the invoice that closed its window. Shared by the
 * preview and persist paths so the preview, PDF and API show the same wording.
 */
export function describeTimeCharge(
  charge: Pick<ITimeBasedCharge, 'serviceName' | 'timeSegment' | 'lateForServicePeriod' | 'overPrepaidBlock'>,
): string {
  const base = charge.timeSegment === 'overtime'
    ? `${charge.serviceName} (overtime)`
    : charge.overPrepaidBlock
      ? overPrepaidBlockDescription(charge.serviceName)
      : charge.serviceName;
  const late = charge.lateForServicePeriod;
  return late ? `${base} (late time, service period ${late.servicePeriodStart}–${late.servicePeriodEnd})` : base;
}

function requiresRecurringServicePeriodLinkage(charge: IBillingCharge): boolean {
  // Late time belongs to a period an earlier invoice already closed; this
  // invoice's own period is claimed by its own charges or the chargeless sweep.
  if (charge.lateForServicePeriod) return false;
  return Boolean(charge.servicePeriodRecordId || charge.client_contract_line_id);
}

export async function validateSessionAndTenant(): Promise<InvoiceContext> {
  const session = await getSessionAsync();
  if (!session?.user?.id) {
    throw new Error('Unauthorized');
  }
  const { knex, tenant } = await createTenantKnex();
  if (!tenant) {
    throw new Error('No tenant found');
  }
  return { session, knex, tenant };
}

export async function getClientDetails(knex: Knex, tenant: string, clientId: string): Promise<IClientWithLocation> {
  const db = tenantDb(knex, tenant);
  const clientQuery = db.table('clients as c')
    .select(
      'c.*',
      'cl.address_line1 as location_address'
    )
    .where({
      'c.client_id': clientId
    });
  db.tenantJoin(clientQuery, 'client_locations as cl', 'c.client_id', 'cl.client_id', {
    type: 'left',
    on(join) {
      join.andOn('cl.is_default', '=', knex.raw('true'));
    },
  });
  const client = (await clientQuery.first()) as unknown as IClientWithLocation | undefined;
  if (!client) {
    throw new ManualInvoiceError(
      'CLIENT_NOT_FOUND',
      `Client not found for tenant ${tenant}`,
    );
  }
  return client;
}

/**
 * Gets the billing email for a client: the address an invoice for this client
 * would actually be emailed to.
 *
 * Delegates to `resolveInvoiceBillingRecipient`, the shared resolver behind email
 * preview, direct and scheduled delivery, and Stripe customer creation, so that
 * "can this client be invoiced?" asks exactly the same question as "where does
 * that invoice get sent?". Precedence is the resolver's: active billing contact,
 * then clients.billing_email, then an active billing location, then an active
 * default location.
 *
 * Returns null when no candidate carries a valid email.
 */
export async function getClientBillingEmail(
  knex: Knex,
  tenant: string,
  clientId: string,
  billingProfileId?: string | null,
): Promise<string | null> {
  const recipient = await resolveInvoiceBillingRecipient({
    knexOrTrx: knex,
    tenantId: tenant,
    clientId,
    billingProfileId,
  });

  return recipient.recipientEmail || null;
}

export interface ValidationResult {
  valid: boolean;
  error?: string;
  code?: HandledManualInvoiceErrorCode;
  params?: Record<string, string>;
}

/**
 * Reports whether an invoice for this client (billed to this profile) could be
 * emailed or paid online. Advisory only: the email is consumed when the invoice
 * is sent or a payment link is created, and both of those paths refuse on their
 * own, so a missing address never blocks generating or previewing the invoice.
 *
 * A profile or client set to mail delivery with an offline payment method
 * (check, bank transfer) never needs an address, so it is not flagged.
 */
export async function validateClientBillingEmail(
  knex: Knex,
  tenant: string,
  clientId: string,
  clientName: string,
  billingProfileId?: string | null,
): Promise<ValidationResult> {
  // A segmented client may hold its billing address on the profile alone, so
  // the check has to ask about the profile this invoice bills.
  const billingEmail = await getClientBillingEmail(knex, tenant, clientId, billingProfileId);
  if (billingEmail) {
    return { valid: true };
  }

  const identity = await resolveEffectiveBillingIdentity(knex, tenant, clientId, billingProfileId);
  if (identity.invoiceDeliveryMethod === 'mail' && isOfflinePaymentMethod(identity.preferredPaymentMethod)) {
    return { valid: true };
  }

  return {
    valid: false,
    code: 'NO_BILLING_EMAIL',
    params: { clientName },
    error: `Cannot generate invoice: No billing email address for "${clientName}". ` +
      `Please set a billing contact, billing email, or a billing/default location email before generating invoices.`
  };
}

/** Unit snapshot for a manual line: its catalog service's unit, else what the caller sent, else Each. */
function manualChargeUnit(
  service: { unit_code?: string | null; unit_of_measure?: string | null } | null | undefined,
  item: { unit_code?: string | null; unit_label?: string | null },
): { unit_code: string; unit_label: string } {
  const resolved = resolveUnitOfMeasure({
    catalog: service ? { code: service.unit_code, label: service.unit_of_measure } : null,
    config: { code: item.unit_code, label: item.unit_label },
  });
  return { unit_code: resolved.code, unit_label: resolved.label };
}

// Renamed interface for clarity within manual context
interface ManualInvoiceItemInput extends NetAmountItem {
  /**
   * Client-supplied stable line id. When present it is reused so a repeated
   * save of the same editor payload updates the same row instead of minting a
   * new UUID (idempotent manual save); absent ids are generated.
   */
  item_id?: string;
  service_id?: string;
  unit_code?: string | null;
  unit_label?: string | null;
  description: string;
  is_taxable?: boolean; // Still needed for purely manual items without a service
  applies_to_service_id?: string;
  discount_percentage?: number;
  location_id?: string | null;
  client_contract_id?: string | null;
  service_period_start?: string | null;
  service_period_end?: string | null;
  adjustment_period_start?: string | null;
  adjustment_period_end?: string | null;
  /**
   * Explicit billing profile for this manual item — step 1 of the resolution
   * chain, and the only step a manual item can use, since it has no contract
   * line or work item behind it. Callers that omit it fall through to the
   * client default.
   */
  billing_profile_id?: string | null;
  /** Sales-order line this charge bills (reconciliation backlink — F047). */
  so_line_id?: string | null;
  /** Per-line tax override: takes precedence over the service's tax_rate_id (F045). */
  tax_rate_id?: string | null;
  /**
   * Provenance for automatic discounts/true-ups and manual adjustments. Manual
   * lines keep `is_manual = true`; these fields record what produced the row
   * and, for partial-period charges, the inputs behind the resolved amount.
   */
  adjustment_source_kind?: 'discount' | 'contract_change' | 'manual_adjustment' | null;
  adjustment_source_id?: string | null;
  adjustment_source_revision?: number | null;
  adjustment_scope?: 'invoice' | 'contract' | 'service' | 'item' | null;
  adjustment_base_amount?: number | null;
  adjustment_reason?: string | null;
  manual_line_metadata?: Record<string, unknown> | null;
  /**
   * Ticket source record this line claims (quick-invoice-a-ticket). When set,
   * the owning time entry / ticket material is marked billed and linked in the
   * same transaction as the charge, so an already-billed selection aborts.
   */
  source_link?: ManualInvoiceSourceLink;
}


/**
 * Resolves the region code a per-line tax treatment selects. A caller-provided
 * tax rate is validated against the tenant; an unknown or foreign id yields
 * null so the line is not silently taxed in the wrong region.
 */
export async function resolveTaxRegionCodeForRate(
  tx: Knex.Transaction,
  tenant: string,
  taxRateId: string,
): Promise<string | null> {
  const rate = await tenantScopedTable(tx, tenant, 'tax_rates')
    .where({ tax_rate_id: taxRateId, tenant })
    .first('region_code');
  return (rate?.region_code as string | null) ?? null;
}

/**
 * Tax region stored on a generated charge that carries no region of its own.
 *
 * The base rule (`charge.tax_region || client.tax_region`) applies unless the
 * invoice delegates tax to an adapter that taxes unrated lines (Xero today; see
 * `delegatedTaxPolicy.ts`). Only then is the client's `region_code` preferred,
 * because that provider's realm-scoped mapping is keyed by it.
 */
export function resolveGeneratedChargeTaxRegion(params: {
  providerTaxesUnratedLines: boolean;
  chargeTaxRegion?: string | null;
  client?: { region_code?: string | null; tax_region?: string | null } | null;
}): string | null | undefined {
  const { providerTaxesUnratedLines, chargeTaxRegion, client } = params;
  if (providerTaxesUnratedLines) {
    return chargeTaxRegion ?? client?.region_code ?? client?.tax_region ?? null;
  }
  return chargeTaxRegion || client?.tax_region;
}

export type GeneratedChargeTaxTreatment = 'taxable' | 'non_taxable';

/**
 * Derive the durable per-line tax intent for a generated (non-manual) charge.
 *
 * When `providerTaxesUnratedLines` holds (the invoice delegates tax AND the
 * active adapter opts in, Xero today; see `delegatedTaxPolicy.ts`), a line the engine
 * treats as exempt only because its service has no internal tax rate is still
 * intended taxable: the provider calculates it from its realm-scoped mapping.
 * Marking it taxable (rather than inferring exemption from the missing rate)
 * makes an unresolved mapping fail loudly at export instead of silently sending
 * NoTax. A line that is exempt for a real reason (tax-exempt client, an
 * explicitly non-taxable configuration) or is a discount stays non_taxable.
 */
export function deriveGeneratedChargeTaxTreatment(params: {
  providerTaxesUnratedLines: boolean;
  /**
   * A tax provider invoice: `non_taxable` records a deliberate choice only.
   * Exemption is carried by the customer the provider is sent, not by lines.
   */
  taxProviderInvoice?: boolean;
  isTaxable?: boolean | null;
  isDiscount?: boolean | null;
  clientIsTaxExempt?: boolean | null;
  explicitlyNonTaxable?: boolean | null;
}): GeneratedChargeTaxTreatment {
  if (params.isDiscount) return 'non_taxable';
  if (params.taxProviderInvoice) {
    return params.explicitlyNonTaxable ? 'non_taxable' : 'taxable';
  }
  if (params.providerTaxesUnratedLines) {
    if (params.clientIsTaxExempt || params.explicitlyNonTaxable) return 'non_taxable';
    return 'taxable';
  }
  return params.isTaxable === true ? 'taxable' : 'non_taxable';
}

export function calculateNetAmount(
  requestItem: NetAmountItem,
  currentSubtotal: number,
  applicableItemAmount?: number
): number {
  if (requestItem.is_discount) {
    if (requestItem.discount_type === 'percentage') {
      const applicableAmount = requestItem.applies_to_item_id
        ? (applicableItemAmount || 0)
        : currentSubtotal;
      const percentage = requestItem.discount_percentage !== undefined
        ? requestItem.discount_percentage
        : Math.abs(requestItem.rate); // Fallback for older manual discounts? Review this.
      return -Math.round((applicableAmount * percentage) / 100);
    } else {
      // Fixed amount discount - ensure it's always negative
      return -Math.abs(Math.round(requestItem.rate));
    }
  } else {
    // Regular line item
    return Math.round(requestItem.quantity * requestItem.rate);
  }
}

export async function recalculatePercentageDiscountInvoiceCharges(
  tx: Knex.Transaction,
  invoiceId: string,
  tenant: string,
  existingInvoiceItems?: ManualInvoiceItem[],
): Promise<ManualInvoiceItem[]> {
  const invoiceItems: ManualInvoiceItem[] = existingInvoiceItems ??
    await tenantScopedTable(tx, tenant, 'invoice_charges')
      .where('invoice_id', invoiceId)
      .select('*');

  const recalculatedAmounts = resolvePercentageDiscountAmounts(invoiceItems);
  if (recalculatedAmounts.size === 0) {
    return invoiceItems;
  }

  const normalizedInvoiceItems = invoiceItems.map((item) => ({ ...item }));

  for (const discountItem of normalizedInvoiceItems) {
    const recalculatedNetAmount = recalculatedAmounts.get(discountItem.item_id as string);
    if (recalculatedNetAmount === undefined) continue;

    if (
      Number(discountItem.net_amount || 0) !== recalculatedNetAmount ||
      Number(discountItem.total_price || 0) !== recalculatedNetAmount
    ) {
      await tenantScopedTable(tx, tenant, 'invoice_charges')
        .where({ item_id: discountItem.item_id, invoice_id: invoiceId })
        .update({
          net_amount: recalculatedNetAmount,
          total_price: recalculatedNetAmount,
        });
    }

    discountItem.net_amount = recalculatedNetAmount;
    discountItem.total_price = recalculatedNetAmount;
  }

  return normalizedInvoiceItems;
}

/** L6a1/T0-2 seam stand-in: manual-invoice time sources owned by a serving work-context contributor. */
async function validateContributedManualTimeSources(
  tx: Knex.Transaction,
  tenant: string,
  invoice: any,
  clientId: string,
  sourceItems: ManualInvoiceItemInput[],
  reject: () => Error,
): Promise<Map<ManualInvoiceItemInput, InvoiceTimeEntrySnapshot> | null> {
  if (invoice.client_id !== clientId || !invoice.is_manual || invoice.is_prepayment) return null;
  const snapshots = new Map<ManualInvoiceItemInput, InvoiceTimeEntrySnapshot>();
  const seen = new Set<string>();
  const ordered = [...sourceItems].sort((a, b) => String((a.source_link as any).entryId).localeCompare(String((b.source_link as any).entryId)));
  for (const item of ordered) {
    const entryId = (item.source_link as { entryId: string }).entryId;
    const described = await describeContributedEntry(tx, tenant, entryId);
    if (!described) return null;
    if (seen.has(entryId)) throw reject();
    seen.add(entryId);
    const entry = await tenantScopedTable(tx, tenant, 'time_entries').where({ entry_id: entryId }).forUpdate().first();
    if (!entry || entry.invoiced) {
      throw new ManualInvoiceError('SOURCE_ALREADY_BILLED', 'The selected time entry is already billed or removed.');
    }
    const { context } = described;
    if (!described.contributor.workItemTypes.includes(entry.work_item_type) || context.clientId !== invoice.client_id ||
        entry.approval_status !== 'APPROVED' || Number(entry.billable_duration) <= 0 || !entry.service_id) throw reject();
    const service = await tenantScopedTable(tx, tenant, 'service_catalog').where({ service_id: entry.service_id }).forShare().first();
    if (!service) throw reject();
    const minutes = Number(entry.billable_duration);
    const rate = Math.max(0, Math.round(Number(service.default_rate) || 0));
    if (item.service_id !== entry.service_id || item.quantity !== minutes / 60 || item.rate !== rate) throw reject();
    const isTicket = context.sourceKind === 'ticket';
    snapshots.set(item, {
      version: 2, rateKind: 'uniform', uniformRate: rate,
      workItemType: context.sourceKind, workItemId: context.sourceId,
      ticketNumber: isTicket ? context.ticketNumber : null, title: context.title ?? null,
      description: null, entryDate: entry.start_time ? new Date(entry.start_time).toISOString() : null,
      billedMinutes: minutes, rate, netAmount: Math.round(minutes / 60 * rate),
      serviceId: entry.service_id, serviceName: service.service_name,
    });
  }
  return snapshots;
}

/** Validate ticket sources under locks held until invoice creation commits. */
async function validateManualTicketSources(
  tx: Knex.Transaction,
  tenant: string,
  invoiceId: string,
  clientId: string,
  items: ManualInvoiceItemInput[],
): Promise<Map<ManualInvoiceItemInput, InvoiceTimeEntrySnapshot>> {
  const snapshots = new Map<ManualInvoiceItemInput, InvoiceTimeEntrySnapshot>();
  const invoice = await tenantScopedTable(tx, tenant, 'invoices')
    .where({ invoice_id: invoiceId }).first();
  const sourceItems = items.filter(item => item.source_link);
  if (!invoice?.ticket_id && sourceItems.length === 0) return snapshots;

  const reject = () => new ManualInvoiceError(
    'SOURCE_NOT_ELIGIBLE', 'The selected source does not match this ticket invoice or is no longer eligible.',
  );
  // L6a1/T0-2 seam stand-in (timeEntryWorkContext): a ticket-less manual invoice whose sources are all
  // time entries owned by a serving contributor (shared co-managed work) validates through that contributor.
  // Native tenants never reach this: no contributor serves them, so the native rejection below is unchanged.
  if (invoice && !invoice.ticket_id && sourceItems.every(item => item.source_link?.kind === 'time_entry' && !item.is_discount)) {
    const contributed = await validateContributedManualTimeSources(tx, tenant, invoice, clientId, sourceItems, reject);
    if (contributed) return contributed;
  }
  if (!invoice?.ticket_id || invoice.client_id !== clientId || !invoice.is_manual || invoice.is_prepayment) {
    throw reject();
  }
  const ticket = await tenantScopedTable(tx, tenant, 'tickets')
    .where({ ticket_id: invoice.ticket_id }).forShare().first();
  if (!ticket || ticket.client_id !== invoice.client_id) throw reject();

  // Stable lock order prevents overlapping selections from deadlocking.
  const key = (item: ManualInvoiceItemInput) => {
    const link = item.source_link!;
    if (link.kind === 'time_entry') return `time:${link.entryId}`;
    if (link.kind === 'ticket_fixed_fee') return `fixed:${link.entryId}`;
    return `material:${link.materialId}`;
  };
  const seen = new Set<string>();
  for (const item of [...sourceItems].sort((a, b) => key(a).localeCompare(key(b)))) {
    const link = item.source_link!;
    if (seen.has(key(item)) || item.is_discount) throw reject();
    seen.add(key(item));
    if (link.kind === 'time_entry') {
      const entry = await tenantScopedTable(tx, tenant, 'time_entries')
        .where({ entry_id: link.entryId }).forUpdate().first();
      if (!entry || entry.invoiced) {
        throw new ManualInvoiceError('SOURCE_ALREADY_BILLED', 'The selected time entry is already billed or removed.');
      }
      if (entry.work_item_type !== 'ticket' || entry.work_item_id !== ticket.ticket_id ||
          entry.approval_status !== 'APPROVED' || Number(entry.billable_duration) <= 0 || !entry.service_id) {
        throw reject();
      }
      const service = await tenantScopedTable(tx, tenant, 'service_catalog')
        .where({ service_id: entry.service_id }).forShare().first();
      if (!service) throw reject();
      const minutes = Number(entry.billable_duration);
      const rate = Math.max(0, Math.round(Number(service.default_rate) || 0));
      if (item.service_id !== entry.service_id || item.quantity !== minutes / 60 || item.rate !== rate) throw reject();
      snapshots.set(item, {
        version: 2, rateKind: 'uniform', uniformRate: rate,
        workItemType: 'ticket', workItemId: ticket.ticket_id,
        ticketNumber: ticket.ticket_number ?? null, title: ticket.title ?? null,
        description: null, entryDate: entry.start_time ? new Date(entry.start_time).toISOString() : null,
        billedMinutes: minutes, rate, netAmount: Math.round(minutes / 60 * rate),
        serviceId: entry.service_id, serviceName: service.service_name,
      });
    } else if (link.kind === 'ticket_material') {
      if (!link.updatedAt) {
        throw new ManualInvoiceError('SOURCE_CHANGED', 'The selected product has no loaded version. Refresh and try again.');
      }
      // Compare the version in SQL against the locked row: a JS Date drops microseconds.
      const material = await tenantScopedTable(tx, tenant, 'ticket_materials')
        .where({ ticket_material_id: link.materialId }).forUpdate()
        .first('*', tx.raw('(updated_at = ?::timestamptz) AS version_matches', [link.updatedAt]));
      if (!material || material.is_billed) {
        throw new ManualInvoiceError('SOURCE_ALREADY_BILLED', 'The selected product is already billed or removed.');
      }
      // Non-billable and contract-covered materials are never invoiced, even by a hand-built link.
      if (material.billing_mode !== BILLABLE_TICKET_MATERIAL_MODE) throw reject();
      if (material.ticket_id !== ticket.ticket_id || material.client_id !== invoice.client_id || Number(material.quantity) <= 0) {
        throw reject();
      }
      if (material.currency_code !== invoice.currency_code) {
        throw new ManualInvoiceError('SOURCE_CURRENCY_MISMATCH', 'The selected product currency does not match the invoice.');
      }
      // The claim matches the stored rate exactly, so validation applies the same rule.
      const materialRate = Number(material.rate);
      if (!Number.isSafeInteger(materialRate) || materialRate < 0) throw reject();
      if (item.service_id !== material.service_id || item.quantity !== Number(material.quantity) ||
          item.rate !== materialRate) throw reject();
      if (material.version_matches !== true) {
        throw new ManualInvoiceError('SOURCE_CHANGED', 'The selected product changed after selection. Refresh and try again.');
      }
    } else if (link.kind === 'ticket_fixed_fee') {
      if (!link.updatedAt) {
        throw new ManualInvoiceError('SOURCE_CHANGED', 'The selected fixed-fee service has no loaded version. Refresh and try again.');
      }
      const entry = await tenantScopedTable(tx, tenant, 'ticket_fixed_fee_services')
        .where({ entry_id: link.entryId }).forUpdate()
        .first('*', tx.raw('(updated_at = ?::timestamptz) AS version_matches', [link.updatedAt]));
      if (!entry || entry.is_billed) {
        throw new ManualInvoiceError('SOURCE_ALREADY_BILLED', 'The selected fixed-fee service is already billed or removed.');
      }
      if (entry.ticket_id !== ticket.ticket_id || entry.client_id !== invoice.client_id ||
          Number(entry.quantity) <= 0 || item.service_id !== entry.service_id ||
          item.quantity !== Number(entry.quantity) || item.rate !== Number(entry.rate)) throw reject();
      if (entry.version_matches !== true) {
        throw new ManualInvoiceError('SOURCE_CHANGED', 'The selected fixed-fee service changed after selection. Refresh and try again.');
      }
      if (entry.currency_code !== invoice.currency_code) {
        throw new ManualInvoiceError('SOURCE_CURRENCY_MISMATCH', 'The fixed-fee service currency does not match the invoice.');
      }
    } else {
      throw reject();
    }
  }
  return snapshots;
}

/**
 * Claims the source record behind a manual invoice line inside the caller's
 * transaction. Conditional updates are the lock: a record already billed by
 * another invoice updates zero rows and aborts the whole invoice, so a stale
 * or concurrent selection can never be billed twice.
 */
async function claimManualChargeSource(
  tx: Knex.Transaction,
  tenant: string,
  invoiceId: string,
  invoiceItemId: string,
  sourceLink: Extract<ManualInvoiceSourceLink, { kind: 'time_entry' }>,
  claimedAt: string,
  snapshot?: InvoiceTimeEntrySnapshot,
): Promise<void> {
  if (sourceLink.kind === 'time_entry') {
    const updated = await tenantScopedTable(tx, tenant, 'time_entries')
      .where({ entry_id: sourceLink.entryId, invoiced: false, approval_status: 'APPROVED' })
      .update({ invoiced: true });
    if (updated !== 1) {
      throw new ManualInvoiceError(
        'SOURCE_ALREADY_BILLED',
        `Time entry ${sourceLink.entryId} is no longer billable (already invoiced or removed).`,
        { recordId: sourceLink.entryId },
      );
    }

    await tenantScopedTable(tx, tenant, 'invoice_time_entries').insert({
      invoice_time_entry_id: uuidv4(),
      invoice_id: invoiceId,
      item_id: invoiceItemId,
      entry_id: sourceLink.entryId,
      work_item_snapshot: snapshot ? JSON.stringify(snapshot) : null,
      tenant,
      created_at: claimedAt,
    });
    return;
  }

}

/**
 * Rejects operator-supplied attribution that does not belong to the invoice's
 * client. The editor's location/billing-profile selects only constrain the
 * browser: a forged or stale id must not be persisted just because it exists
 * for another client.
 */
export async function validateManualChargeAttribution(
  tx: Knex.Transaction,
  tenant: string,
  clientId: string,
  items: Array<{
    location_id?: string | null;
    billing_profile_id?: string | null;
    tax_rate_id?: string | null;
    client_contract_id?: string | null;
    service_id?: string | null;
    description?: string | null;
    is_discount?: boolean | null;
    rate?: number | null;
  }>,
): Promise<void> {
  for (const item of items) {
    const serviceId = item.service_id?.trim();
    const requiresService = !item.is_discount && !(Number(item.rate) < 0);
    if (!serviceId && !requiresService) continue;
    if (!serviceId) {
      throw new ManualInvoiceError(
        'SERVICE_REQUIRED',
        `Assign a service to '${item.description?.trim() || 'manual charge'}' before saving.`,
        { description: item.description ?? 'manual charge' },
      );
    }
    const service = await tenantScopedTable(tx, tenant, 'service_catalog')
      .where({ service_id: serviceId, tenant })
      .first('service_id');
    if (!service) {
      throw new ManualInvoiceError(
        'SERVICE_NOT_FOUND',
        `The selected service for '${item.description?.trim() || 'manual charge'}' is not available in this workspace.`,
        { serviceId },
      );
    }
  }

  const locationIds = [...new Set(
    items
      .map((item) => item.location_id)
      .filter((value): value is string => Boolean(value)),
  )];
  if (locationIds.length > 0) {
    const owned = await tenantScopedTable(tx, tenant, 'client_locations')
      .where({ tenant, client_id: clientId })
      .whereIn('location_id', locationIds)
      .pluck('location_id');
    const ownedSet = new Set(owned as string[]);
    const foreign = locationIds.find((id) => !ownedSet.has(id));
    if (foreign) {
      throw new ManualInvoiceError(
        'LOCATION_NOT_FOUND',
        "The selected location does not belong to this invoice's client.",
        { locationId: foreign },
      );
    }
  }

  const profileIds = [...new Set(
    items
      .map((item) => item.billing_profile_id)
      .filter((value): value is string => Boolean(value)),
  )];
  if (profileIds.length > 0) {
    const owned = await tenantScopedTable(tx, tenant, 'client_billing_profiles')
      .where({ tenant, client_id: clientId })
      .whereIn('billing_profile_id', profileIds)
      .pluck('billing_profile_id');
    const ownedSet = new Set(owned as string[]);
    const foreign = profileIds.find((id) => !ownedSet.has(id));
    if (foreign) {
      throw new ManualInvoiceError(
        'BILLING_PROFILE_NOT_FOUND',
        "The selected billing profile does not belong to this invoice's client.",
        { billingProfileId: foreign },
      );
    }
  }

  // Tax treatments are tenant-wide (not client-scoped). An explicit per-line
  // tax_rate_id that does not resolve inside this tenant is a forged or stale
  // selection; reject it before any row is written rather than silently
  // persisting a taxable line with no region.
  const taxRateIds = [...new Set(
    items
      .map((item) => item.tax_rate_id)
      .filter((value): value is string => Boolean(value)),
  )];
  const contractIds = [...new Set(items.map((item) => item.client_contract_id).filter((value): value is string => Boolean(value)))];
  if (contractIds.length > 0) {
    const owned = await tenantScopedTable(tx, tenant, 'client_contracts')
      .where({ tenant, client_id: clientId }).whereIn('client_contract_id', contractIds).pluck('client_contract_id');
    const ownedSet = new Set(owned as string[]);
    const foreign = contractIds.find((id) => !ownedSet.has(id));
    if (foreign) throw new ManualInvoiceError('CLIENT_CONTRACT_NOT_FOUND', "The selected contract does not belong to this invoice's client.", { clientContractId: foreign });
  }
  if (taxRateIds.length > 0) {
    const owned = await tenantScopedTable(tx, tenant, 'tax_rates')
      .where({ tenant })
      .whereIn('tax_rate_id', taxRateIds)
      .pluck('tax_rate_id');
    const ownedSet = new Set(owned as string[]);
    const unknown = taxRateIds.find((id) => !ownedSet.has(id));
    if (unknown) {
      throw new ManualInvoiceError(
        'TAX_RATE_NOT_FOUND',
        "The selected tax treatment was not found for this tenant.",
        { taxRateId: unknown },
      );
    }
  }
}

/**
 * Persists manual invoice items to the database.
 * Handles both regular manual items and manual discount items.
 * Resolves service ID references for discounts.
 * Manual invoice rows remain intentionally periodless: they do not create
 * canonical invoice_charge_details rows or own recurring service-period truth.
 * @returns The subtotal of the persisted manual items.
 */
export async function persistManualInvoiceCharges(
  tx: Knex.Transaction,
  invoiceId: string,
  manualItems: ManualInvoiceItemInput[],
  client: any,
  session: Session,
  tenant: string
): Promise<number> {
  const sourceSnapshots = await validateManualTicketSources(tx, tenant, invoiceId, client.client_id, manualItems);
  await validateManualChargeAttribution(tx, tenant, client.client_id, manualItems);
  // When the invoice delegates tax to an adapter that taxes unrated lines
  // (Xero), a null internal rate is a mapping to resolve, not an exemption: an
  // unconfigured service line is marked taxable (resolvable by the provider)
  // rather than silently non-taxable.
  const invoiceTaxSourceRow = await tenantScopedTable(tx, tenant, 'invoices')
    .where({ invoice_id: invoiceId, tenant })
    .first('tax_source', 'tax_provider');
  const taxProviderInvoice = isTaxProviderInvoice(invoiceTaxSourceRow);
  // Only an adapter that taxes unrated lines (Xero) changes the null-rate rule;
  // every other provider and no connection keep the internal-tax behaviour.
  const { providerTaxesUnratedLines: manualProviderTaxesUnratedLines } =
    await resolveDelegatedChargeTaxPolicy(tx, tenant, invoiceTaxSourceRow?.tax_source);
  // A tax-exempt client keeps its exemption under delegation: a no-rate service
  // line is then non_taxable (exported as NONE), matching generated charges
  // (deriveGeneratedChargeTaxTreatment). Read lazily, only when such a line
  // exists, because callers pass differently shaped client objects.
  let clientTaxExempt: boolean | undefined;
  const isClientTaxExempt = async (): Promise<boolean> => {
    if (clientTaxExempt === undefined) {
      if (typeof client?.is_tax_exempt === 'boolean') {
        clientTaxExempt = client.is_tax_exempt;
      } else {
        const clientRow = await tenantScopedTable(tx, tenant, 'clients')
          .where({ client_id: client.client_id, tenant })
          .first('is_tax_exempt');
        clientTaxExempt = Boolean(clientRow?.is_tax_exempt);
      }
    }
    return clientTaxExempt === true;
  };
  let subtotal = 0;
  const serviceToItemMap = new Map<string, string>(); // Maps service_id to item_id for discount resolution
  const now = Temporal.Now.instant().toString();
  const ticketSourceClaims: Array<{
    sourceKind: TicketChargeSourceKind;
    claim: TicketChargeSourceClaim;
  }> = [];

  // A manual item has no contract line and no work item behind it, so the
  // resolution chain collapses to "explicit assignment, else client default"
  // (F031). Resolved once — the client default is the same for every item.
  const clientDefaultBillingProfileId = await getClientDefaultBillingProfileId(
    tx,
    tenant,
    client.client_id
  );
  const resolveItemProfile = (requestItem: ManualInvoiceItemInput) =>
    resolveChargeProfile({
      explicitBillingProfileId: requestItem.billing_profile_id ?? null,
      clientDefaultBillingProfileId
    });

  // --- First Pass: Process non-discount manual items ---
  const nonDiscountItems = manualItems.filter(item => !item.is_discount);
  for (const requestItem of nonDiscountItems) {
    // A negative unit rate is a quantity-derived manual credit and is
    // classified as a discount settlement below. It uses the discount
    // accounting mapping, so it does not require a service.
    const isCredit = requestItem.rate < 0;
    // Accounting classification is part of a manual charge's persisted
    // contract. Credits/discount settlements are classified by their
    // integration discount mapping and are the only serviceless exception.
    if (!requestItem.service_id && !isCredit) {
      throw new ManualInvoiceError(
        'SERVICE_REQUIRED',
        `Assign a service to '${requestItem.description?.trim() || 'manual charge'}' before saving.`,
        { description: requestItem.description ?? null }
      );
    }
    let service;
    if (requestItem.service_id) {
      service = await tenantScopedTable(tx, tenant, 'service_catalog')
        .where('service_id', requestItem.service_id)
        .select('*', 'tax_rate_id') // Fetch tax_rate_id
        .first();
      if (!service) {
        console.warn(`Service ID ${requestItem.service_id} provided for manual item but not found.`);
        throw new ManualInvoiceError(
          'SERVICE_NOT_FOUND',
          `Service not found: ${requestItem.service_id}`,
          { serviceId: requestItem.service_id },
        );
      }
    }
    // --- Determine Tax Info based on the item's (or service's) Tax Rate ID ---
    // An explicit per-item `tax_rate_id` is authoritative: a string taxes the
    // line in that rate's region, while an explicit `null` means the operator
    // chose Non-taxable and MUST override a taxable service default (otherwise a
    // catalog line can never be made non-taxable). Only an absent choice
    // (`undefined`) falls through to the linked service — this preserves legacy
    // callers such as sales-order lines that never saw the tax-treatment control.
    const hasExplicitTaxTreatment = requestItem.tax_rate_id !== undefined;
    const explicitTaxRateId = requestItem.tax_rate_id || null;
    const effectiveTaxRateId = hasExplicitTaxTreatment
      ? explicitTaxRateId
      : service?.tax_rate_id ?? null;
    let serviceTaxRegion: string | null = null;
    let serviceIsTaxable = true; // Default for purely manual items if no service
    let taxTreatment: 'taxable' | 'non_taxable' = 'taxable';
    if (effectiveTaxRateId) {
      serviceTaxRegion = await resolveTaxRegionCodeForRate(tx, tenant, effectiveTaxRateId);
      if (serviceTaxRegion) {
        serviceIsTaxable = true; // A valid tax_rate_id means taxable
        taxTreatment = 'taxable';
      } else {
        // tax_rate_id exists but doesn't link to a valid rate? Treat as non-taxable.
        console.warn(`Manual charge references tax_rate_id ${effectiveTaxRateId} but no matching tax_rate found.`);
        serviceIsTaxable = false;
        taxTreatment = 'non_taxable';
      }
    } else if (hasExplicitTaxTreatment && !(taxProviderInvoice && service && !service.tax_rate_id)) {
      // Explicit Non-taxable selection: authoritative even when the linked
      // service is taxable.
      // On a tax provider invoice, a null for an unrated service is not a
      // selection: the line editor sends it by default. Such a line stays
      // taxable; editing the saved line to Non-taxable records the choice.
      serviceIsTaxable = false;
      taxTreatment = 'non_taxable';
    } else if (service) {
      // Service exists but tax_rate_id is NULL. Under tax delegation this is a
      // line for the provider to tax via its realm-scoped mapping, so it must
      // stay taxable rather than be inferred exempt from the missing rate --
      // unless the client itself is tax exempt.
      const providerTaxes = taxProviderInvoice
        || (manualProviderTaxesUnratedLines && !(await isClientTaxExempt()));
      serviceIsTaxable = providerTaxes;
      taxTreatment = providerTaxes ? 'taxable' : 'non_taxable';
      if (providerTaxes) {
        serviceTaxRegion = client.region_code ?? null;
      }
    } else {
      // No service and no explicit treatment: purely manual fallback.
      serviceIsTaxable = requestItem.is_taxable ?? true;
      taxTreatment = serviceIsTaxable ? 'taxable' : 'non_taxable';
      serviceTaxRegion = client.region_code ?? null;
    }
    // --- End Determine Tax Info ---

    if ((requestItem.quantity ?? 0) <= 0) {
      throw new ManualInvoiceError('INVALID_QUANTITY', 'Quantity must be greater than 0');
    }

    const netAmount = calculateNetAmount(requestItem, subtotal); // No applicable amount needed here
    const partialPeriodMetadata = requestItem.manual_line_metadata?.partialPeriod as Record<string, unknown> | undefined;
    if (partialPeriodMetadata && Number.isFinite(Number(partialPeriodMetadata.resolved_amount_minor))
      && Number(partialPeriodMetadata.resolved_amount_minor) !== netAmount) {
      throw new ManualInvoiceError('SOURCE_NOT_ELIGIBLE', 'Partial-period amount must equal the saved quantity multiplied by its prorated unit rate.');
    }

    // Detect manual credits (negative rate, not explicitly marked as discount)
    const itemProfile = resolveItemProfile(requestItem);

    if (requestItem.item_id) {
      const alreadyPersisted = await tenantScopedTable(tx, tenant, 'invoice_charges')
        .where({ item_id: requestItem.item_id, invoice_id: invoiceId })
        .first();
      if (alreadyPersisted) {
        // Idempotent re-submission: the same editor payload arrived twice, so
        // reuse the row instead of minting a duplicate charge.
        if (requestItem.service_id && !alreadyPersisted.is_discount) {
          serviceToItemMap.set(requestItem.service_id, alreadyPersisted.item_id);
        }
        subtotal += Number(alreadyPersisted.net_amount ?? 0);
        continue;
      }
    }

    const invoiceItem = {
      item_id: requestItem.item_id ?? uuidv4(),
      invoice_id: invoiceId,
      service_id: requestItem.service_id || null,
      ...manualChargeUnit(service, requestItem),
      description: requestItem.description,
      quantity: requestItem.quantity,
      unit_price: Math.round(requestItem.rate), // Store the actual rate
      net_amount: netAmount,
      tax_amount: 0, // Placeholder
      tax_region: serviceTaxRegion, // Explicit treatment region, service region, or client fallback
      tax_rate: 0, // Placeholder
      total_price: netAmount, // Placeholder
      is_manual: true,
      is_discount: isCredit, // Mark manual credits as discounts for tax base calculation logic
      // Records that the amount is quantity × rate. Authored fixed discounts,
      // which are quantity-independent, keep the default false.
      is_manual_credit: isCredit,
      is_taxable: isCredit ? false : serviceIsTaxable, // Use derived taxable status
      // Durable intent so delegated export can distinguish an explicit
      // exemption from a taxable line whose external tax mapping is missing.
      tax_treatment: isCredit ? 'non_taxable' : taxTreatment,
      discount_type: isCredit ? 'fixed' : undefined, // Credits are like fixed discounts
      applies_to_item_id: null, // Manual non-discounts don't apply to others
      applies_to_service_id: null,
      location_id: requestItem.location_id ?? null,
      client_contract_id: requestItem.client_contract_id ?? null,
      adjustment_period_start: requestItem.adjustment_period_start ?? null,
      adjustment_period_end: requestItem.adjustment_period_end ?? null,
      billing_profile_id: itemProfile.billingProfileId,
      billing_profile_source: itemProfile.source,
      so_line_id: requestItem.so_line_id ?? null,
      adjustment_source_kind: requestItem.adjustment_source_kind ?? 'manual_adjustment',
      adjustment_source_id: requestItem.adjustment_source_id ?? null,
      adjustment_source_revision: requestItem.adjustment_source_revision ?? null,
      adjustment_scope: requestItem.adjustment_scope ?? null,
      adjustment_base_amount: requestItem.adjustment_base_amount ?? null,
      adjustment_reason: requestItem.adjustment_reason ?? null,
      manual_line_metadata: requestItem.manual_line_metadata
        ? JSON.stringify(requestItem.manual_line_metadata)
        : null,
      created_by: session.user.id,
      created_at: now,
      tenant
    };

    await tenantScopedTable(tx, tenant, 'invoice_charges').insert(invoiceItem);
    if (requestItem.source_link) {
      if (requestItem.source_link.kind === 'time_entry') {
        await claimManualChargeSource(
          tx,
          tenant,
          invoiceId,
          invoiceItem.item_id,
          requestItem.source_link,
          now,
          sourceSnapshots.get(requestItem),
        );
      } else {
        const sourceLink = requestItem.source_link;
        const sourceId = sourceLink.kind === 'ticket_material' ? sourceLink.materialId : sourceLink.entryId;
        ticketSourceClaims.push({
          sourceKind: sourceLink.kind,
          claim: {
            sourceId,
            sourceUpdatedAt: sourceLink.updatedAt,
            expected: {
              clientId: client.client_id,
              serviceId: requestItem.service_id ?? undefined,
              quantity: requestItem.quantity,
              rate: requestItem.rate,
            },
          },
        });
      }
    }
    // A manual credit carries the service of the line it refunds but is not a
    // target a discount can apply to: pointing a discount at it would leave
    // the discount with no taxable line to reduce.
    if (requestItem.service_id && !isCredit) {
      serviceToItemMap.set(requestItem.service_id, invoiceItem.item_id);
    }
    subtotal += netAmount;
  }

  for (const sourceKind of ['ticket_material', 'ticket_fixed_fee'] as const) {
    const claims = ticketSourceClaims
      .filter(({ sourceKind: kind }) => kind === sourceKind)
      .map(({ claim }) => claim);
    if (claims.length === 0) continue;

    const claimedIds = await claimTicketChargeSources(tx, tenant, sourceKind, claims, invoiceId, now);
    const failedClaim = claims.find(({ sourceId }) => !claimedIds.has(sourceId));
    if (failedClaim) {
      const isMaterial = sourceKind === 'ticket_material';
      throw new ManualInvoiceError(
        'SOURCE_ALREADY_BILLED',
        isMaterial
          ? `Ticket product ${failedClaim.sourceId} is no longer billable (already invoiced or removed).`
          : 'The fixed-fee service was already invoiced or removed.',
        { recordId: failedClaim.sourceId },
      );
    }
  }

  // --- Second Pass: Process manual discount items ---
  const discountItems = manualItems.filter(item => item.is_discount);
  for (const requestItem of discountItems) {
    let applicableItemId = requestItem.applies_to_item_id;
    let applicableAmount;

    // Manual discount/adjusment provenance may point at an existing invoice
    // charge (including a recurring parent charge), but that linkage remains an
    // advisory manual-row reference rather than canonical recurring timing data.
    // Resolve service ID reference if needed
    if (requestItem.applies_to_service_id && !applicableItemId) {
      applicableItemId = serviceToItemMap.get(requestItem.applies_to_service_id);
      if (!applicableItemId) {
        throw new ManualInvoiceError(
          'DISCOUNT_TARGET_NOT_FOUND',
          `Could not find invoice item for service: ${requestItem.applies_to_service_id} to apply discount.`,
          { serviceId: requestItem.applies_to_service_id },
        );
      }
    }

    // Get applicable item amount for percentage discounts. Scope the lookup to
    // this invoice so a client-supplied target that belongs to a different
    // invoice cannot be used as the discount base.
    if (applicableItemId) {
      const applicableItem = await tenantScopedTable(tx, tenant, 'invoice_charges')
        .where({ item_id: applicableItemId, invoice_id: invoiceId })
        .first();
      if (!applicableItem) {
        throw new ManualInvoiceError(
          'DISCOUNT_TARGET_NOT_FOUND',
          'The selected discount target is not a line on this invoice.',
          { itemId: applicableItemId },
        );
      }
      applicableAmount = applicableItem.net_amount;
    }

    // Resolve the base from the complete post-addition invoice state. The local
    // `subtotal` only contains rows submitted in this request; a discount-only
    // edit would therefore be saved as zero, and a mixed generated/manual
    // invoice would omit generated charges. Non-discount rows were inserted in
    // the first pass, so this includes persisted and current-request charges
    // exactly once while excluding every discount row.
    const eligibleInvoiceBase = await tenantScopedTable(tx, tenant, 'invoice_charges')
      .where({ invoice_id: invoiceId })
      .whereNot('is_discount', true)
      .sum({ eligible_total: 'net_amount' })
      .first();
    const completeSubtotal = Number(eligibleInvoiceBase?.eligible_total ?? 0);

    const netAmount = calculateNetAmount(
      { ...requestItem, applies_to_item_id: applicableItemId },
      completeSubtotal,
      applicableAmount
    );

    let service; // Discounts might optionally reference a service
    if (requestItem.service_id) {
      service = await tenantScopedTable(tx, tenant, 'service_catalog')
        .where('service_id', requestItem.service_id)
        .select('*', 'tax_rate_id') // Fetch tax_rate_id
        .first();
    }
    // --- Determine Tax Region for Discount (less critical as not taxed, but for consistency) ---
    let discountTaxRegion: string | null = null;
    if (service) {
      if (service.tax_rate_id) {
        const taxRateInfo = await tenantScopedTable(tx, tenant, 'tax_rates')
          .where('tax_rate_id', service.tax_rate_id)
          .select('region_code')
          .first();
        discountTaxRegion = taxRateInfo?.region_code ?? null;
      }
      // If service exists but no tax_rate_id, region remains null
    } else {
        // No service linked, use fallback
        discountTaxRegion = client.region_code ?? null; // Fallback to client region if no service
    }
    // --- End Determine Tax Region ---

    const discountProfile = resolveItemProfile(requestItem);

    if (requestItem.item_id) {
      const alreadyPersisted = await tenantScopedTable(tx, tenant, 'invoice_charges')
        .where({ item_id: requestItem.item_id, invoice_id: invoiceId })
        .first();
      if (alreadyPersisted) {
        subtotal += Number(alreadyPersisted.net_amount ?? 0);
        continue;
      }
    }

    const invoiceItem = {
      item_id: requestItem.item_id ?? uuidv4(),
      invoice_id: invoiceId,
      service_id: requestItem.service_id || null,
      ...manualChargeUnit(service, requestItem),
      description: requestItem.description,
      quantity: requestItem.quantity,
      // Unit price for percentage discount is tricky, maybe store percentage? Or keep 0?
      unit_price: requestItem.discount_type === 'percentage' ? 0 : -Math.abs(Math.round(requestItem.rate)),
      net_amount: netAmount,
      tax_amount: 0, // Discounts are not taxed
      tax_region: discountTaxRegion, // Use derived/fallback region
      tax_rate: 0,
      total_price: netAmount,
      is_manual: true,
      is_discount: true,
      is_taxable: false, // Discounts are never taxable
      tax_treatment: 'non_taxable',
      discount_type: requestItem.discount_type || 'fixed',
      discount_percentage: requestItem.discount_type === 'percentage' ? requestItem.discount_percentage : undefined,
      applies_to_item_id: applicableItemId,
      applies_to_service_id: requestItem.applies_to_service_id, // Store original reference
      location_id: requestItem.location_id ?? null,
      billing_profile_id: discountProfile.billingProfileId,
      billing_profile_source: discountProfile.source,
      adjustment_source_kind: requestItem.adjustment_source_kind ?? 'manual_adjustment',
      adjustment_source_id: requestItem.adjustment_source_id ?? null,
      adjustment_source_revision: requestItem.adjustment_source_revision ?? null,
      adjustment_scope: requestItem.adjustment_scope ?? null,
      adjustment_base_amount: requestItem.adjustment_base_amount ?? null,
      adjustment_reason: requestItem.adjustment_reason ?? null,
      manual_line_metadata: requestItem.manual_line_metadata
        ? JSON.stringify(requestItem.manual_line_metadata)
        : null,
      created_by: session.user.id,
      created_at: now,
      tenant
    };

    await tenantScopedTable(tx, tenant, 'invoice_charges').insert(invoiceItem);
    subtotal += netAmount;
  }

  return subtotal;
}


// Automatic discount settlement lives in a dedicated service so generation,
// preview and draft refresh share one evaluator.
export {
  reconcileAutomaticInvoiceDiscounts,
  reconcileAutomaticInvoiceAdjustments,
} from "./invoiceAutomaticAdjustments";


/**
 * Persists fixed-price invoice items generated by the billing engine.
 * Handles detailed fixed-price charges (V1) and contract-level fixed-price charges.
 * Creates consolidated invoice_charges and detail records as needed.
 * @returns The subtotal of the persisted fixed-price items.
 */
async function persistFixedInvoiceCharges(
  tx: Knex.Transaction,
  invoiceId: string,
  fixedCharges: IFixedPriceCharge[],
  client: any,
  session: Session,
  tenant: string,
  requireRecurringServicePeriodLinkage: boolean,
  claimedServicePeriodRecordIds: Set<string>,
): Promise<number> {
  let fixedSubtotal = 0;
  const now = Temporal.Now.instant().toString();
  // Mirror the manual-path delegated-tax derivation for generated fixed lines.
  const fixedInvoiceTaxSourceRow = await tenantScopedTable(tx, tenant, 'invoices')
    .where({ invoice_id: invoiceId, tenant })
    .first('tax_source', 'tax_provider');
  const taxProviderInvoice = isTaxProviderInvoice(fixedInvoiceTaxSourceRow);
  // Gated on the active adapter (Xero only): other providers keep main's rules.
  const { providerTaxesUnratedLines: fixedProviderTaxesUnratedLines } =
    await resolveDelegatedChargeTaxPolicy(tx, tenant, fixedInvoiceTaxSourceRow?.tax_source);
  const fixedClientTaxRegion = (client?.region_code ?? client?.tax_region ?? null) as string | null;
  const fixedTaxTreatmentFor = (charge: IFixedPriceCharge) =>
    deriveGeneratedChargeTaxTreatment({
      providerTaxesUnratedLines: fixedProviderTaxesUnratedLines,
      taxProviderInvoice,
      isTaxable: charge.is_taxable,
      isDiscount: (charge as { is_discount?: boolean | null }).is_discount,
      clientIsTaxExempt: Boolean(client?.is_tax_exempt),
      // Recurring charges flag exemption here, which a provider invoice does not record.
      explicitlyNonTaxable: !taxProviderInvoice && charge.non_taxable_explicit,
    });
  const isRecurringFixedCharge = (charge: IFixedPriceCharge) =>
    Boolean(
      charge.client_contract_line_id &&
        (charge.servicePeriodStart || charge.servicePeriodEnd || charge.billingTiming),
    );
  const fixedPlanDetailsMap = new Map<string, {
    sourceClientContractLineId: string;
    consolidatedItem: any;
    details: IFixedPriceCharge[];
  }>();
  const ticketFixedFeeClaims: TicketChargeSourceClaim[] = [];
  let invoiceCurrencyCode: string | null = null;
  if (fixedCharges.some((charge) => charge.ticket_fixed_fee_id)) {
    const invoice = await tenantScopedTable(tx, tenant, 'invoices')
      .where('invoice_id', invoiceId)
      .first('currency_code');
    if (!invoice) {
      throw new Error(`Cannot persist fixed-fee sources: invoice ${invoiceId} was not found.`);
    }
    invoiceCurrencyCode = invoice.currency_code;
  }

  for (const charge of fixedCharges) {
    // --- Handle Detailed Fixed Price Charges (V1 Scope) ---
    // --- DEBUG LOGGING ---
    console.log('[persistFixedInvoiceCharges] Checking charge:', JSON.stringify(charge, null, 2));
    console.log('[persistFixedInvoiceCharges] charge.config_id:', charge.config_id, 'Type:', typeof charge.config_id);
    // --- END DEBUG LOGGING ---
    // Rely on config_id being present and truthy, as 'in' check might be unreliable depending on object creation
    if (charge.config_id || isRecurringFixedCharge(charge)) {
      // Use assignment + line identity so sibling assignments that share a base line id
      // cannot collapse into one consolidated fixed recurring parent charge.
      const clientContractLineId = charge.client_contract_line_id;
      const clientContractId = charge.client_contract_id ?? null;
      if (!clientContractLineId) {
        // This shouldn't happen if billingEngine adds it correctly, but good to check.
        console.error("Detailed fixed price charge is missing client_contract_line_id:", charge);
        throw new Error("Internal error: Detailed fixed price charge must have a client_contract_line_id.");
      }
      const fixedPlanGroupKey = `${clientContractId ?? '__no_assignment__'}:${clientContractLineId}`;

      if (!fixedPlanDetailsMap.has(fixedPlanGroupKey)) {
          if (charge.base_rate === undefined || charge.base_rate === null) {
              console.error("Detailed fixed price charge is missing base_rate:", charge);
              throw new Error("Internal error: Detailed fixed price charge must have a base_rate.");
          }

          // --- Determine Consolidated Item Tax Region & Taxability (Derived from Charges) ---
          // Keep grouping scoped to one assignment + one line identity.
          const chargesForThisPlan = fixedCharges.filter((c) =>
            c.client_contract_line_id === clientContractLineId
            && (c.client_contract_id ?? null) === clientContractId,
          );

          // Determine if *any* charge in this group is taxable
          const isAnyChargeTaxable = chargesForThisPlan.some(c => c.is_taxable);

          // Determine the consolidated region
          const distinctChargeRegions = [...new Set(chargesForThisPlan.map(c => c.tax_region).filter((r): r is string => r !== null && r !== undefined))];
          let consolidatedRegion: string | null = null;
          if (distinctChargeRegions.length === 1) {
            consolidatedRegion = distinctChargeRegions[0];
            console.log(`[persistFixedInvoiceCharges] Using consistent charge region '${consolidatedRegion}' for consolidated item of plan assignment ${clientContractLineId}`);
          } else {
            // Fallback to client default if regions are inconsistent or all null/undefined
            consolidatedRegion = await getClientDefaultTaxRegionCode(tx, tenant, client.client_id);
            if (distinctChargeRegions.length > 1) {
              console.warn(`[persistFixedInvoiceCharges] Multiple distinct tax regions found among charges for plan assignment ${clientContractLineId}. Using client default region '${consolidatedRegion}'.`);
            } else {
              console.log(`[persistFixedInvoiceCharges] No single charge region found for plan assignment ${clientContractLineId}. Using client default region '${consolidatedRegion}'.`);
            }
          }
          // --- End Determine Consolidated Item Tax Region & Taxability ---

          console.log(`[INVOICE DEBUG] Setting fixedPlanDetailsMap for ${fixedPlanGroupKey}, charge.base_rate: ${charge.base_rate}`);
          const planClientContractId = clientContractId;

          fixedPlanDetailsMap.set(fixedPlanGroupKey, {
              sourceClientContractLineId: clientContractLineId,
              consolidatedItem: {
                  invoice_id: invoiceId,
                  service_id: null,
                  description: `Fixed Plan: ${charge.serviceName}`,
                  unit_code: charge.unit_code,
                  unit_label: charge.unit_label,
                  quantity: 1,
                  // base_rate is already in cents from billingEngine, no conversion needed
                  unit_price: Math.round(charge.base_rate),
                  net_amount: 0,
                  tax_amount: 0,
                  tax_region: consolidatedRegion, // Use the determined region
                  tax_rate: 0,
                  total_price: 0,
                  is_manual: false,
                  is_discount: false,
                  is_taxable: isAnyChargeTaxable, // Set based on whether *any* detail charge is taxable
                  discount_type: undefined,
                  discount_percentage: undefined,
                  applies_to_item_id: null,
                  applies_to_service_id: null,
                  client_contract_id: planClientContractId,
                  created_by: session.user.id,
                  created_at: now,
                  tenant
              },
              details: []
          });
      }

      const planEntry = fixedPlanDetailsMap.get(fixedPlanGroupKey)!;
      planEntry.details.push(charge);

    } else {
      // --- Handle Contract-Level Fixed Price Charges (V1 - Old Behavior) ---
      // These are treated like simple manual items for persistence
      const netAmount = charge.total; // Contract rate is already calculated
      const invoiceItem = {
        item_id: uuidv4(),
        invoice_id: invoiceId,
        service_id: charge.serviceId || null, // Contract-level charges might not reference a single service ID
        // contract_line_id: charge.planId ?? null, // Removed - planId not part of IFixedPriceCharge
        // client_contract_line_id could be added here if needed for the DB schema, but invoice_charges doesn't have it.
        description: charge.serviceName, // Use the name from the charge
        unit_code: charge.unit_code,
        unit_label: charge.unit_label,
        quantity: charge.quantity,
        unit_price: charge.rate, // The custom rate
        net_amount: netAmount,
        tax_amount: charge.tax_amount || 0, // Use tax from charge if available
        // Non-delegated invoices keep the base rule: a non-ticket fixed line
        // always takes the client region. The region_code-first fallback is
        // for delegated invoices only.
        tax_region: fixedProviderTaxesUnratedLines
          ? (charge.tax_region ?? fixedClientTaxRegion)
          : (charge.ticket_fixed_fee_id ? charge.tax_region : client.tax_region),
        tax_rate: charge.tax_rate || 0, // Use rate from charge if available
        total_price: netAmount + (charge.tax_amount || 0),
        is_manual: false,
        is_discount: false,
        is_taxable: fixedProviderTaxesUnratedLines || taxProviderInvoice
          ? fixedTaxTreatmentFor(charge) === 'taxable'
          : charge.is_taxable,
        tax_treatment: fixedTaxTreatmentFor(charge),
        discount_type: undefined,
        discount_percentage: undefined,
        applies_to_item_id: null,
        applies_to_service_id: null,
        client_contract_id: charge.client_contract_id ?? null,
        location_id: charge.location_id ?? null,
        billing_profile_id: charge.billing_profile_id ?? null,
        billing_profile_source: charge.billing_profile_source ?? null,
        created_by: session.user.id,
        created_at: now,
        tenant
      };
      await tenantScopedTable(tx, tenant, 'invoice_charges').insert(invoiceItem);
      if (charge.ticket_fixed_fee_id) {
        if (!charge.ticket_fixed_fee_updated_at) throw new Error('Ticket fixed-fee source version is required.');
        ticketFixedFeeClaims.push({
          sourceId: charge.ticket_fixed_fee_id,
          sourceUpdatedAt: charge.ticket_fixed_fee_updated_at,
          expected: {
            clientId: client.client_id,
            serviceId: charge.serviceId ?? undefined,
            quantity: charge.quantity,
            rate: charge.rate,
            currencyCode: invoiceCurrencyCode ?? undefined,
          },
        });
      }
      fixedSubtotal += netAmount;
    }
  }

  if (ticketFixedFeeClaims.length > 0) {
    const claimedIds = await claimTicketChargeSources(
      tx, tenant, 'ticket_fixed_fee', ticketFixedFeeClaims, invoiceId, now,
    );
    if (claimedIds.size !== ticketFixedFeeClaims.length) {
      throw new ManualInvoiceError('SOURCE_CHANGED', 'A ticket fixed-fee service changed or was already billed. Refresh and try again.');
    }
  }

  // --- Process Consolidated Fixed Plan Items and Details ---

  // Fetch plan details (name and fixed config base rate) for all consolidated items first
  const clientPlanIds = Array.from(
    new Set(
      Array.from(fixedPlanDetailsMap.values()).map(
        (planEntry) => planEntry.sourceClientContractLineId,
      ),
    ),
  );
  // Map: clientContractLineId -> { contract_line_name, invoice_line_description, contract_line_base_rate }
  const planInfoMap = new Map<string, { contract_line_name: string; invoice_line_description?: string | null; invoice_line_subtitle?: string | null; contract_line_base_rate: number | null }>();

  // Filter out virtual contract-association IDs that start with "contract-" as they're not real UUIDs in the database
  const validDbPlanIds = clientPlanIds.filter(id => !id.startsWith('contract-'));
  const contractLinkedPlanIds = clientPlanIds.filter(id => id.startsWith('contract-'));

  // Add default info for contract-associated plans that won't be found in the database
  for (const linkedPlanId of contractLinkedPlanIds) {
    planInfoMap.set(linkedPlanId, {
      contract_line_name: 'Contract Plan',
      contract_line_base_rate: null
    });
  }

  if (validDbPlanIds.length > 0) {
    // Query contract_lines directly since client_contract_line_id is actually a contract_line_id
    // (see billingEngine.ts getClientContractLinesAndCycle which sets 'cl.contract_line_id as client_contract_line_id')
    const planDetails = await tenantScopedTable(tx, tenant, 'contract_lines as cl')
      .whereIn('cl.contract_line_id', validDbPlanIds)
      .select(
        'cl.contract_line_id as client_contract_line_id',
        'cl.contract_line_name',
        'cl.invoice_line_description',
        'cl.invoice_line_subtitle',
        'cl.custom_rate as contract_line_base_rate'
       );

    for (const detail of planDetails) {
      planInfoMap.set(detail.client_contract_line_id, {
        contract_line_name: detail.contract_line_name,
        invoice_line_description: detail.invoice_line_description ?? null,
        invoice_line_subtitle: detail.invoice_line_subtitle ?? null,
        contract_line_base_rate: detail.contract_line_base_rate != null
          ? Number(detail.contract_line_base_rate)
          : null
    });
  }
  }

  // Bundle presentation inputs, batched once per invoice: service configuration
  // creation order (component order) and each line's previous billed period.
  const bundleConfigCreatedAt = new Map<string, string | Date | null>();
  const bundleConfigIds = Array.from(new Set(
    Array.from(fixedPlanDetailsMap.values())
      // Virtual contract associations have no stored service configuration.
      .filter((planEntry) => !planEntry.sourceClientContractLineId.startsWith('contract-'))
      .flatMap((planEntry) => planEntry.details.map((detail) => detail.config_id))
      .filter((id): id is string => Boolean(id)),
  ));
  if (bundleConfigIds.length > 0) {
    const configRows = await tenantScopedTable(tx, tenant, 'contract_line_service_configuration')
      .whereIn('config_id', bundleConfigIds)
      .select('config_id', 'created_at');
    for (const row of configRows) bundleConfigCreatedAt.set(row.config_id, row.created_at ?? null);
  }
  const previousPeriodRequests: PreviousPeriodRequest[] = [];
  for (const planEntry of fixedPlanDetailsMap.values()) {
    const lineId = planEntry.sourceClientContractLineId;
    if (lineId.startsWith('contract-')) continue;
    const starts = planEntry.details
      .map((detail) => detail.servicePeriodStart)
      .filter((value): value is string => Boolean(value))
      .sort();
    if (starts.length > 0 && !previousPeriodRequests.some((request) => request.contractLineId === lineId)) {
      previousPeriodRequests.push({ contractLineId: lineId, earliestPeriodStart: starts[0] });
    }
  }
  const previousBundlePeriods = await loadPreviousBundlePeriods(tx, tenant, invoiceId, previousPeriodRequests);

  // Iterate using clientContractLineId as the key
  for (const [fixedPlanGroupKey, planEntry] of fixedPlanDetailsMap.entries()) {
    const planInfo = planInfoMap.get(planEntry.sourceClientContractLineId);
    if (!planInfo) {
        console.error(`Could not find plan info for clientContractLineId: ${planEntry.sourceClientContractLineId}`);
        // Decide how to handle missing plan info (skip? throw error?)
        continue;
    }

    // Update the consolidated item's description and unit_price before insertion.
    // A hand-crafted per-line override wins over the engine-derived text.
    planEntry.consolidatedItem.description = planInfo.invoice_line_description
      ? planInfo.invoice_line_description
      : `Fixed Plan: ${planInfo.contract_line_name}`;
    // Use the plan-level base rate sourced from the contract line if available.
    // Fallback to the unit_price derived from the first service charge if plan-level rate is missing (shouldn't happen ideally).
    // contract_line_base_rate (from custom_rate) is already stored in cents, no conversion needed
    const oldUnitPrice = planEntry.consolidatedItem.unit_price;
    planEntry.consolidatedItem.unit_price = planInfo.contract_line_base_rate !== null
        ? Math.round(planInfo.contract_line_base_rate)
        : planEntry.consolidatedItem.unit_price; // Fallback to initially set price (from first service)
    console.log(`[INVOICE DEBUG] Updated unit_price for ${fixedPlanGroupKey}: contract_line_base_rate=${planInfo.contract_line_base_rate}, oldUnitPrice=${oldUnitPrice}, newUnitPrice=${planEntry.consolidatedItem.unit_price}`);

    let planNetTotal = 0;
    let planTaxTotal = 0;
    let planTaxRegion: string | null = null;
    let planIsTaxable = false;
    let planLocationId: string | null = null;
    // Every detail in a plan group comes from one contract line, so they share
    // a resolved profile; the first non-null is the group's profile.
    let planBillingProfileId: string | null = null;
    let planBillingProfileSource: IBillingCharge['billing_profile_source'] = null;

    for (const detail of planEntry.details) {
      const allocatedAmountCents = Number(detail.allocated_amount ?? detail.total ?? 0);
      const taxAmountCents = Number(detail.tax_amount || 0);

      planNetTotal += allocatedAmountCents;
      planTaxTotal += taxAmountCents;
      if (!planTaxRegion && detail.tax_region) {
        planTaxRegion = detail.tax_region;
      }
      if (detail.is_taxable) {
        planIsTaxable = true;
      }
      if (!planLocationId && detail.location_id) {
        planLocationId = detail.location_id;
      }
      if (!planBillingProfileId && detail.billing_profile_id) {
        planBillingProfileId = detail.billing_profile_id;
        planBillingProfileSource = detail.billing_profile_source ?? null;
      }
    }

    const parentItemId = uuidv4();
    // Detail ids are allocated up front so the parent's snapshot can reference them.
    const detailIds = planEntry.details.map(() => uuidv4());
    const bundlePresentation = buildBundleSnapshot({
      subtitle: planInfo.invoice_line_subtitle ?? null,
      previousPeriod: previousBundlePeriods.get(planEntry.sourceClientContractLineId) ?? null,
      details: planEntry.details
        .map((detail, index): BundleSnapshotDetailInput | null => detail.serviceId ? ({
          detailItemId: detailIds[index],
          serviceId: detail.serviceId,
          serviceName: detail.serviceName,
          rawQuantity: detail.raw_quantity !== undefined ? detail.raw_quantity : (Number(detail.quantity) || null),
          pricingBasis: detail.pricing_basis ?? 'bundle',
          configCreatedAt: detail.config_id ? bundleConfigCreatedAt.get(detail.config_id) ?? null : null,
          servicePeriodStart: detail.servicePeriodStart ?? null,
          servicePeriodEnd: detail.servicePeriodEnd ?? null,
        }) : null)
        .filter((entry): entry is BundleSnapshotDetailInput => entry !== null),
    });
    const aggregatedTaxRate = planNetTotal
      ? Number(((planTaxTotal / planNetTotal) * 100).toFixed(6))
      : 0;
    const planTaxTreatment = deriveGeneratedChargeTaxTreatment({
      providerTaxesUnratedLines: fixedProviderTaxesUnratedLines,
      taxProviderInvoice,
      isTaxable: planIsTaxable,
      isDiscount: false,
      clientIsTaxExempt: Boolean(client?.is_tax_exempt),
      explicitlyNonTaxable: !taxProviderInvoice
        && planEntry.details.some((detail) => detail.non_taxable_explicit),
    });
    await tenantScopedTable(tx, tenant, 'invoice_charges').insert({
      item_id: parentItemId,
      invoice_id: invoiceId,
      service_id: null,
      description: planInfo.invoice_line_description || planInfo.contract_line_name || 'Fixed Plan Charge',
      unit_code: planEntry.details[0]?.unit_code ?? null,
      unit_label: planEntry.details[0]?.unit_label ?? null,
      quantity: 1,
      unit_price: planNetTotal,
      net_amount: planNetTotal,
      tax_amount: planTaxTotal,
      total_price: planNetTotal + planTaxTotal,
      tax_region: fixedProviderTaxesUnratedLines
        ? (planTaxRegion ?? fixedClientTaxRegion)
        : (planTaxRegion ?? client.tax_region ?? null),
      tax_rate: aggregatedTaxRate,
      is_manual: false,
      is_discount: false,
      is_taxable: fixedProviderTaxesUnratedLines || taxProviderInvoice
        ? planTaxTreatment === 'taxable'
        : planIsTaxable,
      tax_treatment: planTaxTreatment,
      client_contract_id: planEntry.consolidatedItem.client_contract_id ?? null,
      location_id: planLocationId,
      billing_profile_id: planBillingProfileId,
      billing_profile_source: planBillingProfileSource,
      bundle_presentation: JSON.stringify(bundlePresentation),
      created_by: session.user.id,
      created_at: now,
      updated_at: now,
      tenant
    });

    for (const [detailIndex, detail] of planEntry.details.entries()) {
      const detailId = detailIds[detailIndex];
      const allocatedAmountCents = Number(detail.allocated_amount ?? detail.total ?? 0);
      const taxAmountCents = Number(detail.tax_amount || 0);
      const detailQuantity = Number(detail.quantity ?? 1) || 1;
      if (!detail.serviceId) {
        throw new Error('Internal error: Detailed fixed recurring charge must include a serviceId.');
      }
      if (!detail.config_id) {
        throw new Error('Internal error: Detailed fixed recurring charge must include a config_id.');
      }
      const unitPriceCents = detailQuantity !== 0
        ? Math.round(allocatedAmountCents / detailQuantity)
        : allocatedAmountCents;

      await tenantScopedTable(tx, tenant, 'invoice_charge_details').insert({
        item_detail_id: detailId,
        item_id: parentItemId,
        service_id: detail.serviceId,
        config_id: detail.config_id,
        quantity: detailQuantity,
        rate: unitPriceCents,
        service_period_start: detail.servicePeriodStart ?? null,
        service_period_end: detail.servicePeriodEnd ?? null,
        billing_timing: detail.billingTiming ?? null,
        effective_pricing: detail.recurringPricingSource
          ? JSON.stringify(detail.recurringPricingSource)
          : null,
        created_at: now,
        updated_at: now,
        tenant
      });

      await tenantScopedTable(tx, tenant, 'invoice_charge_fixed_details').insert({
        item_detail_id: detailId,
        base_rate: detail.base_rate,
        enable_proration: detail.enable_proration,
        fmv: Number(detail.fmv || 0),
        proportion: detail.proportion,
        allocated_amount: allocatedAmountCents,
        tax_amount: taxAmountCents,
        tax_rate: detail.tax_rate ?? 0,
        // Member tax decision from computeFixedCharges; read back by
        // calculateAndDistributeTax. The parent is taxable if ANY component is,
        // so neither tax nor discount allocation may read it from the parent.
        is_taxable: taxProviderInvoice || detail.is_taxable === true,
        tax_region: detail.tax_region ?? null,
        tenant
      });

      if (
        requireRecurringServicePeriodLinkage
        && isRecurringFixedCharge(detail)
        && !claimedServicePeriodRecordIds.has(detail.servicePeriodRecordId ?? '')
      ) {
        const linkedCount = await linkRecurringServicePeriodToInvoiceDetail({
          tx,
          tenant,
          clientId: client.client_id,
          invoiceId,
          invoiceChargeId: parentItemId,
          invoiceChargeDetailId: detailId,
          servicePeriodRecordId: detail.servicePeriodRecordId ?? null,
          configId: detail.config_id,
          contractLineId: detail.client_contract_line_id ?? null,
          servicePeriodStart: detail.servicePeriodStart ?? null,
          servicePeriodEnd: detail.servicePeriodEnd ?? null,
          billingTiming: detail.billingTiming ?? null,
          linkedAt: now,
        });
        assertRecurringPeriodLinked({
          updatedCount: linkedCount,
          invoiceId,
          invoiceChargeId: parentItemId,
          invoiceChargeDetailId: detailId,
          servicePeriodRecordId: detail.servicePeriodRecordId ?? null,
        });
        claimedServicePeriodRecordIds.add(detail.servicePeriodRecordId ?? '');
      }
    }

    fixedSubtotal += planNetTotal;
  }

  return fixedSubtotal;
}


/**
 * Materialises a Prepaid Block issuance on the invoice that bills it: creates
 * the pending block linked to the charge (expiry from the invoice date),
 * marks the issuance invoiced, then re-draws the line's uninvoiced time.
 *
 * Lock order (plan section 5): config and issuance rows first, then blocks
 * (reconcileLineAllocations locks them in canonical block_id order). The
 * issuance is locked and must still be 'scheduled', so two concurrent or
 * repeated generations for the same issuance fail fast instead of issuing two
 * blocks.
 */
export async function persistPrepaidBlockIssuance(params: {
  tx: Knex.Transaction;
  tenant: string;
  invoiceId: string;
  invoiceChargeId: string;
  /** The block terms; a full engine charge or the same fields read from the line config (usage-triggered follow-ons). */
  charge: Pick<
    IPrepaidBlockCharge,
    'issuance_id' | 'contract_line_id' | 'serviceId' | 'block_minutes' | 'block_price' | 'rate'
    | 'currency_code' | 'expiry_months' | 'scope_service_ids'
  >;
  clientId: string;
  createdBy: string | null;
  now: string;
  deferRedraw?: boolean;
}): Promise<void> {
  const { tx, tenant, invoiceId, invoiceChargeId, charge } = params;

  await tenantScopedTable(tx, tenant, 'contract_line_prepaid_blocks')
    .where({ contract_line_id: charge.contract_line_id })
    .forUpdate()
    .select('contract_line_id')
    .first();

  const issuance = await tenantScopedTable(tx, tenant, 'contract_line_block_issuances')
    .where({ issuance_id: charge.issuance_id })
    .forUpdate()
    .first();
  if (!issuance || issuance.status !== 'scheduled') {
    throw new Error(
      `Prepaid block issuance ${charge.issuance_id} is ${issuance?.status ?? 'missing'}, not scheduled; it has already been invoiced or is no longer due.`,
    );
  }

  const invoice = await tenantScopedTable(tx, tenant, 'invoices')
    .where({ invoice_id: invoiceId })
    .select('invoice_date')
    .first();
  if (!invoice?.invoice_date) {
    throw new Error(`Invoice ${invoiceId} has no invoice date; cannot compute prepaid block expiry.`);
  }

  const { blockId } = await createPendingHourBlockForInvoiceCharge(tx, {
    tenant,
    clientId: params.clientId,
    serviceId: charge.serviceId,
    minutes: charge.block_minutes,
    hourlyRate: charge.rate,
    purchaseAmount: charge.block_price,
    currencyCode: charge.currency_code,
    invoiceId,
    invoiceChargeId,
    expirationDate: computePrepaidBlockExpirationDate(invoice.invoice_date, charge.expiry_months),
    scopeServiceIds: charge.scope_service_ids,
    sourceType: 'contract',
    contractLineId: charge.contract_line_id,
    clientContractId: issuance.client_contract_id,
    issuanceId: charge.issuance_id,
    createdBy: params.createdBy,
  });

  await tenantScopedTable(tx, tenant, 'contract_line_block_issuances')
    .where({ issuance_id: charge.issuance_id })
    .update({
      status: 'invoiced',
      block_id: blockId,
      invoice_id: invoiceId,
      invoice_charge_id: invoiceChargeId,
      block_minutes: charge.block_minutes,
      block_price: charge.block_price,
      currency_code: charge.currency_code,
      updated_at: params.now,
    });

  if (!params.deferRedraw) {
    await reconcileLineAllocations(tx, tenant, charge.contract_line_id, params.clientId);
  }
}

/**
 * Creates the pending hour block a cadence Prepaid Block charge bills: dated
 * and linked to its service period by the charge, with no issuance. The caller
 * links the period and reconciles the line's time afterwards.
 */
async function persistCadencePrepaidBlock(params: {
  tx: Knex.Transaction;
  tenant: string;
  invoiceId: string;
  invoiceChargeId: string;
  charge: IPrepaidBlockCharge;
  clientId: string;
  createdBy: string | null;
}): Promise<void> {
  const { tx, tenant, charge } = params;
  if (!charge.servicePeriodRecordId || !charge.valid_from || !charge.expiration_date) {
    throw new Error(
      `Cadence prepaid block for line ${charge.contract_line_id} is missing its service period or validity dates.`,
    );
  }
  await tenantScopedTable(tx, tenant, 'contract_line_prepaid_blocks')
    .where({ contract_line_id: charge.contract_line_id })
    .forUpdate()
    .select('contract_line_id')
    .first();
  await createPendingHourBlockForInvoiceCharge(tx, {
    tenant,
    clientId: params.clientId,
    serviceId: charge.serviceId,
    minutes: charge.block_minutes,
    hourlyRate: charge.rate,
    purchaseAmount: charge.block_price,
    currencyCode: charge.currency_code,
    invoiceId: params.invoiceId,
    invoiceChargeId: params.invoiceChargeId,
    expirationDate: charge.expiration_date,
    validFrom: charge.valid_from,
    scopeServiceIds: charge.scope_service_ids,
    sourceType: 'contract',
    contractLineId: charge.contract_line_id,
    clientContractId: charge.client_contract_id ?? null,
    servicePeriodRecordId: charge.servicePeriodRecordId,
    createdBy: params.createdBy,
  });
}

/**
 * Persists invoice items generated by the billing engine.
 * Delegates fixed-price items to persistFixedInvoiceCharges.
 * Handles other billing charge types (usage, hourly, etc.).
 * @returns The total subtotal of all persisted billing items.
 */
export async function persistInvoiceCharges(
  tx: Knex.Transaction,
  invoiceId: string,
  billingCharges: IBillingCharge[],
  client: any,
  session: Session,
  tenant: string,
  options: {
    /**
     * Recurring (cadence-driven) invoices must consume exactly one persisted
     * recurring_service_periods row per charge, and generation aborts if a
     * charge cannot claim one. Project-driven invoices bill project work
     * directly and have no recurring service period to claim, so callers on
     * that path opt out.
     */
    requireRecurringServicePeriodLinkage?: boolean;
  } = {}
): Promise<number> {
  const requireRecurringServicePeriodLinkage =
    options.requireRecurringServicePeriodLinkage ?? true;
  let otherSubtotal = 0;
  const now = Temporal.Now.instant().toString();

  // Generated recurring/service charges need the same durable tax intent as
  // manual lines, or a delegated null-rate line silently exports as NoTax.
  const invoiceTaxSourceRow = await tenantScopedTable(tx, tenant, 'invoices')
    .where({ invoice_id: invoiceId, tenant })
    .first('tax_source', 'tax_provider');
  const taxProviderInvoice = isTaxProviderInvoice(invoiceTaxSourceRow);
  // Gated on the active adapter (Xero only): other providers keep main's rules.
  const { providerTaxesUnratedLines } =
    await resolveDelegatedChargeTaxPolicy(tx, tenant, invoiceTaxSourceRow?.tax_source);
  const taxTreatmentFor = (charge: IBillingCharge & { is_discount?: boolean | null }) =>
    deriveGeneratedChargeTaxTreatment({
      providerTaxesUnratedLines,
      taxProviderInvoice,
      isTaxable: charge.is_taxable,
      isDiscount: charge.is_discount,
      clientIsTaxExempt: Boolean(client?.is_tax_exempt),
      explicitlyNonTaxable: !taxProviderInvoice && charge.non_taxable_explicit,
    });

  // Snapshot the resolved unit onto every generated charge (catalog first,
  // usage config second — D4). Charges the engine already resolved (bucket
  // overage) keep their unit. Batched reads avoid one catalog query per line.
  type UnitRow = { unit_code: string | null; unit_of_measure: string | null };
  const unresolved = billingCharges.filter((charge) => !charge.unit_code);
  const serviceIds = [...new Set(unresolved.map((charge) => charge.serviceId).filter((id): id is string => Boolean(id)))];
  const configIds = [...new Set(unresolved.map((charge) => charge.config_id).filter((id): id is string => Boolean(id)))];
  const catalogRows: Array<UnitRow & { service_id: string }> = serviceIds.length
    ? await tenantScopedTable(tx, tenant, 'service_catalog').whereIn('service_id', serviceIds).select('service_id', 'unit_code', 'unit_of_measure')
    : [];
  const configRows: Array<UnitRow & { config_id: string }> = configIds.length
    ? await tenantScopedTable(tx, tenant, 'contract_line_service_usage_config').whereIn('config_id', configIds).select('config_id', 'unit_code', 'unit_of_measure')
    : [];
  const catalogById = new Map(catalogRows.map((row) => [row.service_id, row]));
  const configById = new Map(configRows.map((row) => [row.config_id, row]));
  const unitSource = (row?: UnitRow) => (row ? { code: row.unit_code, label: row.unit_of_measure } : null);
  for (const charge of unresolved) {
    const resolved = resolveUnitOfMeasure({
      catalog: unitSource(charge.serviceId ? catalogById.get(charge.serviceId) : undefined),
      config: unitSource(charge.config_id ? configById.get(charge.config_id) : undefined),
      fallback: charge.type === 'time' ? HOUR_UNIT_CODE : DEFAULT_UNIT_CODE,
    });
    charge.unit_code = resolved.code;
    charge.unit_label = resolved.label;
  }

  // One line period may produce fixed charges, multiple hourly/usage items,
  // and bucket overage. Persist every detail, but claim the period once across
  // all charge families on this invoice. A prior invoice still fails the DB
  // lifecycle/linkage guard because this set is local to this invocation.
  const claimedServicePeriodRecordIds = new Set<string>();

  // Separate fixed charges from others
  const fixedCharges: IFixedPriceCharge[] = [];
  const otherCharges: IBillingCharge[] = [];

  for (const charge of billingCharges) {
    if (charge.type === 'fixed') {
      // This assumes the billing engine correctly types fixed charges
      // and includes all necessary fields from IFixedPriceCharge
      fixedCharges.push(charge as IFixedPriceCharge);
    } else {
      otherCharges.push(charge);
    }
  }

  // Persist fixed charges (detailed and contract-level) using the dedicated function
  const fixedSubtotal = await persistFixedInvoiceCharges(
    tx,
    invoiceId,
    fixedCharges,
    client,
    session,
    tenant,
    requireRecurringServicePeriodLinkage,
    claimedServicePeriodRecordIds,
  );

  const prepaid = otherCharges.filter((charge): charge is IPrepaidBlockCharge => charge.type === 'prepaid_block');
  if (prepaid.length > 0) {
    // Later charges must not acquire a config lock after an earlier redraw locked the shared pool.
    await tenantScopedTable(tx, tenant, 'contract_line_prepaid_blocks')
      .whereIn('contract_line_id', [...new Set(prepaid.map((charge) => charge.contract_line_id))])
      .orderBy('contract_line_id', 'asc').forUpdate().select('contract_line_id');
    const issuanceIds = prepaid.flatMap((charge) => charge.issuance_id ? [charge.issuance_id] : []);
    if (issuanceIds.length > 0) {
      await tenantScopedTable(tx, tenant, 'contract_line_block_issuances')
        .whereIn('issuance_id', issuanceIds).orderBy('issuance_id', 'asc').forUpdate().select('issuance_id');
    }
  }

  // --- Handle Other Billing Charge Types (Usage, Hourly, Product, License etc.) ---
  for (const charge of otherCharges) {
    // Add specific handling for each type if needed, otherwise use generic approach
    const netAmount = charge.total; // Assuming 'total' is the net amount
    const description =
      charge.type === 'product'
        ? `Product: ${charge.serviceName}`
        : charge.type === 'license'
          ? `License: ${charge.serviceName}`
          : charge.type === 'prepaid_block'
            ? prepaidBlockFeeDescription({ name: charge.serviceName, hours: (charge as IPrepaidBlockCharge).quantity })
          : charge.type === 'hour_block'
            ? `Prepaid hour block (${charge.serviceName}) — ${(charge as IHourBlockCharge).hoursUsed.toFixed(1)} ${resolveUnitOfMeasure({ fallback: 'HUR' }).shortLabel} consumed, ${(charge as IHourBlockCharge).hoursRemaining.toFixed(1)} ${resolveUnitOfMeasure({ fallback: 'HUR' }).shortLabel} remaining`
            : charge.type === 'time'
              // LEVERAGE: pattern charge-line-description — preview (invoiceGeneration.timeChargeDescription,
              // formatHourBlockChargeDescription) and persist each derive line descriptions from a charge
              ? describeTimeCharge(charge as ITimeBasedCharge)
              : charge.serviceName;
    const invoiceItem = {
      item_id: uuidv4(),
      invoice_id: invoiceId,
      service_id: charge.serviceId,
      // Check if planId exists on the specific charge type if needed
      // For non-fixed types, planId might not be relevant or available
      // contract_line_id: ('planId' in charge ? (charge as any).planId : null), // Removed - planId not part of IFixedPriceCharge
      // Use client_contract_line_id if the schema requires it
      // client_contract_line_id: charge.client_contract_line_id ?? null,
      description,
      unit_code: charge.unit_code,
      unit_label: charge.unit_label,
      billing_charge_type: charge.type,
      quantity:
        charge.type === 'hour_block'
          ? (charge as IHourBlockCharge).hoursUsed
          : charge.type === 'bucket' && !(charge as IBucketCharge).isUsageBucket
            ? (charge as IBucketCharge).overageHours
            : (charge.quantity ?? 1),
      unit_price: charge.rate ?? 0,
      net_amount: netAmount,
      tax_amount: charge.tax_amount || 0,
      tax_region: resolveGeneratedChargeTaxRegion({
        providerTaxesUnratedLines,
        chargeTaxRegion: charge.tax_region,
        client,
      }), // Use charge region or client default
      tax_rate: charge.tax_rate || 0,
      total_price: netAmount + (charge.tax_amount || 0), // Will be updated by tax calculation
      is_manual: false,
      is_discount: false,
      is_taxable: providerTaxesUnratedLines || taxProviderInvoice
        ? taxTreatmentFor(charge) === 'taxable'
        : (charge.is_taxable ?? false),
      tax_treatment: taxTreatmentFor(charge),
      discount_type: undefined,
      discount_percentage: undefined,
      applies_to_item_id: null,
      applies_to_service_id: null,
      client_contract_id: charge.client_contract_id ?? null,
      location_id: charge.location_id ?? null,
      billing_profile_id: charge.billing_profile_id ?? null,
      billing_profile_source: charge.billing_profile_source ?? null,
      created_by: session.user.id,
      created_at: now,
      tenant
    };
    await tenantScopedTable(tx, tenant, 'invoice_charges').insert(invoiceItem);

    const recurringChargeFamily = getRecurringChargeFamilyForInvoiceLinkage(charge);
    // Detail rows carry a NOT NULL service_id FK, so a charge without a real
    // service (e.g. a dormant pool's overage, whose identity lives on
    // config_id) cannot persist a detail row — skip it rather than leak the
    // pool's id into the service FK.
    const shouldPersistDetail =
      recurringChargeFamily !== null
      && Boolean(charge.serviceId)
      && Boolean(charge.config_id)
      && Boolean(charge.servicePeriodStart || charge.servicePeriodEnd || charge.billingTiming);
    const shouldLinkRecurringServicePeriod =
      requireRecurringServicePeriodLinkage
      && shouldPersistDetail
      && requiresRecurringServicePeriodLinkage(charge);

    if (charge.type === 'prepaid_block' && !(charge as IPrepaidBlockCharge).issuance_id) {
      // Cadence block: created pending and linked to its service period (below)
      // like any recurring charge; no issuance row exists to flip.
      await persistCadencePrepaidBlock({
        tx,
        tenant,
        invoiceId,
        invoiceChargeId: invoiceItem.item_id,
        charge: charge as IPrepaidBlockCharge,
        clientId: client.client_id,
        createdBy: session.user.id,
      });
    } else if (charge.type === 'prepaid_block') {
      await persistPrepaidBlockIssuance({
        tx,
        tenant,
        invoiceId,
        invoiceChargeId: invoiceItem.item_id,
        charge: charge as IPrepaidBlockCharge,
        clientId: client.client_id,
        createdBy: session.user.id,
        now,
        deferRedraw: true,
      });
      otherSubtotal += netAmount;
      continue;
    }

    await linkAndMarkSourceBillingRecord({
      tx,
      tenant,
      invoiceId,
      invoiceItemId: invoiceItem.item_id,
      charge,
      linkedAt: now,
    });

    if (shouldPersistDetail) {
      const detailId = uuidv4();

      const detailQuantity = Number(charge.quantity ?? 1) || 1;
      const detailRate = Number(charge.rate ?? 0) || 0;

      await tenantScopedTable(tx, tenant, 'invoice_charge_details').insert({
        item_detail_id: detailId,
        item_id: invoiceItem.item_id,
        service_id: charge.serviceId,
        config_id: charge.config_id,
        quantity: detailQuantity,
        rate: detailRate,
        service_period_start: charge.servicePeriodStart ?? null,
        service_period_end: charge.servicePeriodEnd ?? null,
        billing_timing: charge.billingTiming ?? null,
        effective_pricing: charge.recurringPricingSource
          ? JSON.stringify(charge.recurringPricingSource)
          : null,
        created_at: now,
        updated_at: now,
        tenant
      });

      if (shouldLinkRecurringServicePeriod) {
        const servicePeriodRecordId = charge.servicePeriodRecordId ?? null;
        const alreadyClaimed =
          servicePeriodRecordId !== null
          && claimedServicePeriodRecordIds.has(servicePeriodRecordId);
        if (!alreadyClaimed) {
          const linkedCount = await linkRecurringServicePeriodToInvoiceDetail({
            tx,
            tenant,
            clientId: client.client_id,
            invoiceId,
            invoiceChargeId: invoiceItem.item_id,
            invoiceChargeDetailId: detailId,
            servicePeriodRecordId,
            configId: charge.config_id,
            contractLineId: charge.client_contract_line_id ?? null,
            servicePeriodStart: charge.servicePeriodStart ?? null,
            servicePeriodEnd: charge.servicePeriodEnd ?? null,
            billingTiming: charge.billingTiming ?? null,
            linkedAt: now,
          });
          assertRecurringPeriodLinked({
            updatedCount: linkedCount,
            invoiceId,
            invoiceChargeId: invoiceItem.item_id,
            invoiceChargeDetailId: detailId,
            servicePeriodRecordId,
          });
          if (servicePeriodRecordId !== null) {
            claimedServicePeriodRecordIds.add(servicePeriodRecordId);
          }
        }
      }
    }

    otherSubtotal += netAmount;
  }

  // Source links lock time entries. Take those locks before the block pool,
  // in the same order as edits, and redraw only time this invoice did not bill.
  for (const lineId of [...new Set(prepaid.map((charge) => charge.contract_line_id))].sort()) {
    await reconcileLineAllocations(tx, tenant, lineId, client.client_id);
  }

  return fixedSubtotal + otherSubtotal; // Return total subtotal
}

export async function calculateAndDistributeTax(
  tx: Knex.Transaction,
  invoiceId: string,
  client: any,
  taxService: TaxService,
  tenant: string
): Promise<number> {
  // Check invoice tax source before calculating
  const invoice = await tenantScopedTable(tx, tenant, 'invoices')
    .where('invoice_id', invoiceId)
    .select('tax_source', 'tax_provider')
    .first();

  const taxSource = invoice?.tax_source || 'internal';
  console.log(`[calculateAndDistributeTax] Invoice ${invoiceId} has tax_source: ${taxSource}`);

  // Handle external tax sources
  if (taxSource === 'external') {
    // External tax remains amount-authoritative: recurring detail periods preserve service timing
    // elsewhere, but imported tax amounts are applied exactly as received here.
    console.log(`[calculateAndDistributeTax] Using external tax amounts for invoice ${invoiceId}`);

    // Copy external_tax_amount to tax_amount and update total_price
    const items = await tenantScopedTable(tx, tenant, 'invoice_charges')
      .where('invoice_id', invoiceId)
      .select<{ item_id: string; net_amount?: unknown; external_tax_amount?: unknown }[]>(
        'item_id',
        'net_amount',
        'external_tax_amount'
      );

    for (const item of items) {
      const externalTax = Number(item.external_tax_amount || 0);
      const netAmount = Number(item.net_amount || 0);
      await tenantScopedTable(tx, tenant, 'invoice_charges')
        .where('item_id', item.item_id)
        .update({
          tax_amount: externalTax,
          total_price: netAmount + externalTax
        });
    }

    // A fixed-plan parent carries its tax through child allocation rows; push the
    // imported amount down so detail tax still sums to the parent exactly.
    await distributeExternalTaxToFixedDetails(tx, tenant, invoiceId);

    // Return total external tax
    const totalExternalTax = items.reduce((sum, item) => sum + Number(item.external_tax_amount || 0), 0);
    console.log(`[calculateAndDistributeTax] External tax total: ${totalExternalTax}`);
    return totalExternalTax;
  }

  if (taxSource === 'pending_external') {
    // Pending external tax is likewise import-state driven rather than service-period driven.
    console.log(`[calculateAndDistributeTax] Invoice ${invoiceId} has pending external tax - using zero tax`);

    const items = await tenantScopedTable(tx, tenant, 'invoice_charges')
      .where('invoice_id', invoiceId)
      .select<{ item_id: string; net_amount?: unknown }[]>('item_id', 'net_amount');

    for (const item of items) {
      const netAmount = Number(item.net_amount || 0);
      await tenantScopedTable(tx, tenant, 'invoice_charges')
        .where('item_id', item.item_id)
        .update({
          tax_amount: 0,
          total_price: netAmount
        });
    }

    // The engine still computes per-service tax for the preview path, so a
    // fixed-plan parent's allocation rows would keep it while the parent reads 0.
    await zeroFixedDetailTaxForInvoice(tx, tenant, invoiceId);

    return 0;
  }

  // A tax provider invoice is calculated after this transaction commits (see
  // lib/tax-provider/calculateInvoiceTaxNow). Alga's rates are never applied.
  if (isTaxProviderInvoice(invoice)) {
    // Discounts first: their amounts are inputs to that calculation.
    await recalculatePercentageDiscountInvoiceCharges(tx, invoiceId, tenant);
    await markInvoiceTaxPending(tx, tenant, { invoiceId, provider: invoice!.tax_provider as string });
    return 0;
  }

  // Internal tax calculation (default)
  // 1. Fetch all relevant data
  console.log(`[calculateAndDistributeTax] Starting for invoice: ${invoiceId}`);
  
  // Fetch invoice to get currency_code
  const invoiceForCurrency = await tenantScopedTable(tx, tenant, 'invoices')
    .select('currency_code')
    .where('invoice_id', invoiceId)
    .first();
  const currencyCode = invoiceForCurrency?.currency_code || 'USD';

  // Use ManualInvoiceItem type for base structure.
  let invoiceItems: ManualInvoiceItem[] = await tenantScopedTable(tx, tenant, 'invoice_charges')
    .where('invoice_id', invoiceId)
    .select('*');
  // Percentage discounts remain financial-only rows even when the invoice also
  // contains canonical recurring detail-backed charges. Recalculate them from
  // the current non-discount subtotal or targeted line amount before tax and
  // total recomputation so recurring detail provenance stays on the source rows.
  invoiceItems = await recalculatePercentageDiscountInvoiceCharges(
    tx,
    invoiceId,
    tenant,
    invoiceItems,
  );
  console.log(`[calculateAndDistributeTax] Fetched ${invoiceItems.length} invoice items:`, JSON.stringify(invoiceItems.map(i => ({id: i.item_id, desc: i.description, net: i.net_amount, tax: i.tax_amount, taxable: i.is_taxable, region: i.tax_region, is_discount: i.is_discount})), null, 2));

  // Only fixed-plan parents should be treated as consolidated tax carriers.
  const db = tenantDb(tx, tenant);
  const detailParentIdsQuery = db.table('invoice_charge_details')
    .where('invoice_charges.invoice_id', invoiceId)
    .distinct('invoice_charge_details.item_id');
  db.tenantJoin(detailParentIdsQuery, 'invoice_charge_fixed_details as iifd', 'iifd.item_detail_id', 'invoice_charge_details.item_detail_id');
  db.tenantJoin(detailParentIdsQuery, 'invoice_charges', 'invoice_charges.item_id', 'invoice_charge_details.item_id');
  const detailParentIdsResult = (await detailParentIdsQuery) as unknown as Array<{ item_id: string }>;
  const detailParentIds = new Set(detailParentIdsResult.map((row) => row.item_id));

  const consolidatedItemIds = invoiceItems
    .filter(item => detailParentIds.has(item.item_id)) // Item is consolidated if it's a parent in details table
    .map(item => item.item_id);

  console.log(`[calculateAndDistributeTax] Identified consolidatedItemIds: ${consolidatedItemIds.join(', ')}`);

  let fixedDetails: any[] = [];
  if (consolidatedItemIds.length > 0) {
    // Fetch details. Each member's own tax decision (is_taxable, tax_region) is stored on the
    // detail row at persist time; NULL means a legacy row that inherits from the parent charge.
    const fixedDetailsQuery = tenantDb(tx, tenant).table('invoice_charge_fixed_details as iifd')
        .whereIn('iid.item_id', consolidatedItemIds) // Filter by the correctly identified parent IDs
        .select(
            'iifd.item_detail_id',
            'iifd.allocated_amount',
            'iifd.is_taxable as detail_is_taxable',
            'iifd.tax_region as detail_tax_region',
            'iid.item_id as parent_item_id',
            'iid.service_id'
        );
    tenantDb(tx, tenant).tenantJoin(fixedDetailsQuery, 'invoice_charge_details as iid', 'iid.item_detail_id', 'iifd.item_detail_id');
    fixedDetails = await fixedDetailsQuery;
    console.log(`[calculateAndDistributeTax] Fetched ${fixedDetails.length} fixed details (member tax flags with parent fallback):`, JSON.stringify(fixedDetails.map(d => ({ detail_id: d.item_detail_id, parent_id: d.parent_item_id, amount: d.allocated_amount })), null, 2));
  } else {
      console.log(`[calculateAndDistributeTax] No consolidated items found, skipping fixed detail fetch.`);
  }

  // 2. Create unified list of taxable entities and credits
  const taxableEntities: ITaxableEntity[] = [];
  const creditItems = invoiceItems.filter(item => Number(item.net_amount) < 0 && item.is_discount !== true);

  // Process fixed details into entities using EACH DETAIL's own taxability and
  // region. The parent is taxable if any component is, so reading the parent
  // would tax exempt components. Components that carry no tax here are not tax
  // entities, but they stay in the discount allocation (below) so they absorb
  // their share of an untargeted discount, and they are written back with tax 0.
  // One lookup per call: the fixed-detail, per-item and discount-allocation
  // steps below all resolve the same client default region.
  // LEVERAGE: friction fixed-bundle-tax-carrier — fixed bundles are the only charges taxed through a child
  // table with its own tax rules; preview (computeFixedCharges) and this saved pass duplicate the decision.
  // A shared "taxable line" layer would remove that.
  let clientDefaultRegionLookup: Promise<string> | undefined;
  const resolveClientDefaultTaxRegion = (): Promise<string> =>
    (clientDefaultRegionLookup ??= getClientDefaultTaxRegionCode(tx, tenant, client.client_id).then((region) => region || ''));
  const untaxedFixedDetails: Array<{ id: string; parentId: string; amount: number; region: string; serviceId: string | null }> = [];
  const fixedDetailServiceIds = new Map<string, string | null>();
  for (const detail of fixedDetails) {
    const parentItem = invoiceItems.find(item => item.item_id === detail.parent_item_id);
    if (!parentItem) {
        console.error(`[calculateAndDistributeTax] Could not find parent item ${detail.parent_item_id} for detail ${detail.item_detail_id}`);
        continue; // Skip this detail if parent is missing
    }
    // Member decision wins; NULL (legacy row) inherits from the parent. A parent explicitly
    // marked non-taxable forces all of its details non-taxable.
    const isTaxable = parentItem.is_taxable !== false
      && (detail.detail_is_taxable ?? parentItem.is_taxable) === true;
    const allocatedAmount = Number(detail.allocated_amount || 0);
    // Member region first, then parent region, then client default; only a
    // positive amount reaches the tax engine or the discount allocation.
    const resolvedRegion = detail.detail_tax_region || parentItem.tax_region
      || (allocatedAmount > 0 ? await resolveClientDefaultTaxRegion() : '');
    fixedDetailServiceIds.set(detail.item_detail_id, detail.service_id ?? null);

    if (allocatedAmount > 0 && isTaxable) {
      taxableEntities.push({
        id: detail.item_detail_id,
        type: 'fixed_detail',
        amount: allocatedAmount,
        taxRegion: resolvedRegion,
        isTaxable: true,
        parentId: detail.parent_item_id,
      });
    } else {
      untaxedFixedDetails.push({
        id: detail.item_detail_id,
        parentId: detail.parent_item_id,
        amount: Math.max(0, allocatedAmount),
        region: resolvedRegion,
        serviceId: detail.service_id ?? null,
      });
    }
  }

  // Process other invoice items (non-consolidated fixed, usage, manual, etc.)
  for (const item of invoiceItems) {
    // Skip consolidated items (handled via details), credits, and discounts
    if (item.parent_item_id) {
      continue;
    }

    if (consolidatedItemIds.includes(item.item_id) || Number(item.net_amount) <= 0 || item.is_discount) {
      continue;
    }
    // Only include items marked as taxable
    if (item.is_taxable === true) {
      taxableEntities.push({
        id: item.item_id,
        type: 'item',
        amount: Number(item.net_amount),
        // Use item region first, then lookup client default. Provide empty string if null.
        taxRegion: item.tax_region || await resolveClientDefaultTaxRegion(),
        isTaxable: true,
      });
    }
  }
  console.log(`[calculateAndDistributeTax] Created ${taxableEntities.length} taxable entities:`, JSON.stringify(taxableEntities, null, 2));
  console.log(`[calculateAndDistributeTax] Identified ${creditItems.length} credit items (negative net, not discount).`);
  const explicitDiscountItemsLog = invoiceItems.filter(item => item.is_discount === true);
  console.log(`[calculateAndDistributeTax] Identified ${explicitDiscountItemsLog.length} explicit discount items.`);

  // 3. Group by tax region (including discounts)
  const regionGroups: Record<string, { taxable: ITaxableEntity[], credits: ManualInvoiceItem[], discounts: ManualInvoiceItem[] }> = {};

  // Initialize groups for all items to ensure all regions are captured
  for (const item of invoiceItems) {
      const region = item.tax_region || client.tax_region;
      if (!regionGroups[region]) {
          regionGroups[region] = { taxable: [], credits: [], discounts: [] };
      }
  }

  // Group taxable entities
  for (const entity of taxableEntities) {
    const region = entity.taxRegion;
    // Ensure group exists (should already from above, but safe check)
    if (!regionGroups[region]) regionGroups[region] = { taxable: [], credits: [], discounts: [] };
    regionGroups[region].taxable.push(entity);
  }

  // Group credit items (negative net_amount, NOT explicitly discount)
  for (const credit of creditItems) { // creditItems already filtered for net_amount < 0 and is_discount !== true
    const region = credit.tax_region || client.tax_region;
    if (!regionGroups[region]) regionGroups[region] = { taxable: [], credits: [], discounts: [] }; // Safety check
    regionGroups[region].credits.push(credit);
  }

  // Group explicit discount items (is_discount === true)
  const explicitDiscountItems = invoiceItems.filter(item => item.is_discount === true);
  for (const discount of explicitDiscountItems) {
      const region = discount.tax_region || client.tax_region;
      if (!regionGroups[region]) regionGroups[region] = { taxable: [], credits: [], discounts: [] }; // Safety check
      regionGroups[region].discounts.push(discount);
  }
  console.log(`[calculateAndDistributeTax] Region groups created:`, JSON.stringify(Object.keys(regionGroups)));

  // 3b. Apply discounts before tax. A seller-funded discount lowers the taxable
  // base of the lines it applies to; the shared allocation spreads each
  // discount over its lines (exempt lines absorb their share too) and the
  // reduced amounts below feed the unchanged tax distribution.
  {
    const itemsById = new Map(invoiceItems.map((item) => [item.item_id, item]));
    const allocationLines: DiscountTaxLineInput[] = [];

    for (const group of Object.values(regionGroups)) {
      for (const entity of group.taxable) {
        const owner = itemsById.get(entity.type === 'fixed_detail' ? entity.parentId! : entity.id);
        allocationLines.push({
          id: entity.id,
          itemId: owner?.item_id ?? entity.id,
          amount: entity.amount,
          region: entity.taxRegion,
          taxable: true,
          serviceId: entity.type === 'fixed_detail'
            ? fixedDetailServiceIds.get(entity.id) ?? null
            : owner?.service_id ?? null,
          clientContractId: owner?.client_contract_id ?? null,
        });
      }
    }
    // Untaxed fixed components take their pro rata share like any other line.
    for (const untaxed of untaxedFixedDetails) {
      allocationLines.push({
        id: untaxed.id,
        itemId: untaxed.parentId,
        amount: untaxed.amount,
        region: untaxed.region,
        taxable: false,
        serviceId: untaxed.serviceId,
        clientContractId: itemsById.get(untaxed.parentId)?.client_contract_id ?? null,
      });
    }
    // Positive non-discount lines that are not taxed still take a share of an
    // untargeted discount; a discount on exempt labor must not lower tax on
    // taxable hardware.
    for (const item of invoiceItems) {
      if (item.parent_item_id || item.is_discount || Number(item.net_amount) <= 0) continue;
      // Taxable lines are already represented above (as the item or, for a
      // consolidated fixed plan, as its detail entities); consolidated parents
      // are always represented by their details.
      if (item.is_taxable === true || consolidatedItemIds.includes(item.item_id)) continue;
      allocationLines.push({
        id: item.item_id,
        itemId: item.item_id,
        amount: Number(item.net_amount),
        region: item.tax_region || '', // empty falls back to the client default below
        taxable: false,
        serviceId: item.service_id ?? null,
        clientContractId: item.client_contract_id ?? null,
      });
    }
    // Look the default up only if some line has no region of its own;
    // buildDiscountTaxEntities applies it to exactly those lines.
    const clientDefaultRegion = allocationLines.some((line) => !line.region)
      ? await resolveClientDefaultTaxRegion()
      : '';
    const allocationEntities = buildDiscountTaxEntities(allocationLines, clientDefaultRegion);

    const pools = invoiceItems
      .filter((item) => item.is_discount === true)
      .map(discountPoolFromInvoiceRow)
      .filter((pool): pool is DiscountPool => pool !== null);

    if (pools.length > 0) {
      const allocation = allocateDiscountsBeforeTax({ entities: allocationEntities, pools });
      for (const group of Object.values(regionGroups)) {
        for (const entity of group.taxable) {
          entity.amount = allocation.taxableAmountById.get(entity.id) ?? entity.amount;
        }
      }
      console.log(`[calculateAndDistributeTax] Applied ${pools.length} discount pool(s) before tax.`);
    }
  }

  // 4. Calculate Regional Base & Tax and 5. Distribute Tax
  let computedTotalInvoiceTax = 0;
  const detailUpdates: { item_detail_id: string, tax_amount: number, tax_rate: number }[] = [];
  const itemTaxUpdates: { item_id: string, tax_amount: number, tax_rate: number }[] = []; // Renamed for clarity
  // Components that are not taxed in this pass carry no tax; write that
  // explicitly so a re-calculated draft cannot keep a stale amount and so the
  // step 7 sum onto the parent only includes tax computed here.
  for (const untaxed of untaxedFixedDetails) {
    detailUpdates.push({ item_detail_id: untaxed.id, tax_amount: 0, tax_rate: 0 });
  }

  for (const [region, group] of Object.entries(regionGroups)) {
    const positiveSum = group.taxable.reduce((sum, entity) => sum + entity.amount, 0);
    // Calculate base ONLY from positive taxable entities. Ignore credits/discounts for tax base calculation.
    const regionalTaxableBase = positiveSum;
    console.log(`[calculateAndDistributeTax] Region: ${region}, Positive Sum: ${positiveSum}, Taxable Base: ${regionalTaxableBase}`);

    let regionalTotalTax = 0;
    let taxRate = 0;

    if (regionalTaxableBase > 0) {
      // Errors propagate so the caller's transaction rolls back: an invoice
      // must never be saved with zero tax because the calculation failed.
      const regionalTaxResult = await taxService.calculateTax(
        client.client_id,
        regionalTaxableBase,
        Temporal.Now.plainDateISO().toString(), // Consider using invoice date if available
        region,
        true, // is_taxable
        currencyCode,
        { conn: tx, tenant },
      );
      regionalTotalTax = regionalTaxResult.taxAmount;
      taxRate = regionalTaxResult.taxRate;
      computedTotalInvoiceTax += regionalTotalTax;
      console.log(`[calculateAndDistributeTax] Region: ${region}, Calculated Tax: ${regionalTotalTax}, Rate: ${taxRate}`);
    } else {
      console.log(`[calculateAndDistributeTax] Region: ${region}, Taxable Base is 0 or less, skipping tax calculation.`);
    }

    // Distribute tax proportionally among taxable entities in the region
    let remainingTax = regionalTotalTax;
    // Sort entities by amount descending for consistent remainder allocation
    const sortedTaxableEntities = [...group.taxable].sort((a, b) => b.amount - a.amount);

    for (let i = 0; i < sortedTaxableEntities.length; i++) {
      const entity = sortedTaxableEntities[i];
      const isLastEntity = i === sortedTaxableEntities.length - 1;
      let entityTax = 0;

      // Calculate proportion only if there's a positive sum and tax to distribute
      if (positiveSum > 0 && regionalTotalTax > 0) {
        entityTax = isLastEntity
          ? remainingTax // Assign remainder to the last item
          : Math.floor((entity.amount / positiveSum) * regionalTotalTax);
      }

      remainingTax -= entityTax;
      entity.calculatedTax = entityTax; // Store calculated tax
      entity.taxRate = taxRate; // Store applied rate

      // Prepare updates based on entity type
      if (entity.type === 'fixed_detail') {
        detailUpdates.push({ item_detail_id: entity.id, tax_amount: entityTax, tax_rate: taxRate });
      } else { // type === 'item'
        itemTaxUpdates.push({ item_id: entity.id, tax_amount: entityTax, tax_rate: taxRate });
      }
    }
     console.log(`[calculateAndDistributeTax] Region: ${region}, Distributed tax. Detail Updates: ${group.taxable.filter(e => e.type === 'fixed_detail').length}, Item Updates: ${group.taxable.filter(e => e.type === 'item').length}`);
    // Sanity check for remainder after distribution
    if (remainingTax !== 0 && Math.abs(remainingTax) > 1) { // Allow ~1 cent rounding difference
      console.warn(`Tax distribution remainder issue in region ${region}. Remainder: ${remainingTax} cents.`);
      // Optional: Adjust the last item's tax slightly if needed, though floor/remainder should handle it.
    }
  }

  // 6. Update Detail and Item Tables (Tax Amounts)
  const updatePromises: Array<Promise<any>> = [];

  // Update fixed details tax amounts
  if (detailUpdates.length > 0) {
    for (const update of detailUpdates) {
      updatePromises.push(
        tenantScopedTable(tx, tenant, 'invoice_charge_fixed_details')
          .where('item_detail_id', update.item_detail_id)
          .update({ tax_amount: update.tax_amount, tax_rate: update.tax_rate })
      );
    }
  }

  // Update regular items tax amounts (those that received tax)
  if (itemTaxUpdates.length > 0) {
    for (const update of itemTaxUpdates) {
      updatePromises.push(
        tenantScopedTable(tx, tenant, 'invoice_charges')
          .where('item_id', update.item_id)
          .update({ tax_amount: update.tax_amount, tax_rate: update.tax_rate })
      );
      // This log was misplaced inside the loop, moving it after the loop in step 7
    }
  }

  // Execute tax amount updates before proceeding to consolidated item updates
  await Promise.all(updatePromises);

  // 7. Update Consolidated Items' Tax Amount by summing updated details
  const consolidatedUpdatePromises: Array<Promise<any>> = [];
  if (consolidatedItemIds.length > 0) {
      // Fetch the *updated* tax amounts from details
      const updatedDetailsTaxSumQuery = tenantDb(tx, tenant).table('invoice_charge_fixed_details as iifd')
          .whereIn('iid.item_id', consolidatedItemIds)
          .groupBy('iid.item_id')
          .select(
              'iid.item_id',
              tx.raw('SUM(iifd.tax_amount) as total_detail_tax')
          );
      tenantDb(tx, tenant).tenantJoin(updatedDetailsTaxSumQuery, 'invoice_charge_details as iid', 'iid.item_detail_id', 'iifd.item_detail_id');
      const updatedDetailsTaxSum = (await updatedDetailsTaxSumQuery) as unknown as Array<{
          item_id: string;
          total_detail_tax: string | number | null;
      }>;
      console.log(`[calculateAndDistributeTax] Fetched updated tax sums for consolidated items:`, JSON.stringify(updatedDetailsTaxSum, null, 2)); // Log moved here

      for (const consolidated of updatedDetailsTaxSum) {
          consolidatedUpdatePromises.push(
              tenantScopedTable(tx, tenant, 'invoice_charges')
                  .where('item_id', consolidated.item_id)
                  .update({ tax_amount: Number(consolidated.total_detail_tax || 0) }) // Update parent with sum
          );
      }
      // Execute consolidated item updates
      await Promise.all(consolidatedUpdatePromises);
      console.log(`[calculateAndDistributeTax] Updated tax_amount for ${consolidatedUpdatePromises.length} consolidated items.`);
  }

  // 8 & 9. Final Pass: Update total_price and apply final tax zeroing if needed
  const finalItemUpdatePromises: Array<Promise<any>> = [];
  // Fetch all items again to get potentially updated tax amounts (especially the consolidated ones from step 7)
  const allFinalItems = await tenantScopedTable(tx, tenant, 'invoice_charges')
    .where('invoice_id', invoiceId)
    .select('*');

  for (const item of allFinalItems) {
      const netAmount = Number(item.net_amount || 0); // Net amount already reflects discounts
      let finalTax = Number(item.tax_amount || 0); // Tax amount reflects pre-discount calculation from steps 6/7
      let finalRate = Number(item.tax_rate || 0);

      // Zero out tax ONLY if item is explicitly marked non-taxable.
      // Discounts should already have 0 tax from distribution as they weren't in the taxable base.
      if (item.is_taxable === false) {
          finalTax = 0;
          finalRate = 0;
      }

      // Calculate final total price: (Net Amount including discount) + (Pre-discount Tax)
      const finalTotalPrice = netAmount + finalTax;

      // Prepare final update for this item
      finalItemUpdatePromises.push(
          tenantScopedTable(tx, tenant, 'invoice_charges')
              .where('item_id', item.item_id)
              .update({
                  tax_amount: finalTax, // Persist the final tax amount (pre-discount, or 0 if non-taxable)
                  tax_rate: finalRate,   // Persist the final tax rate
                  total_price: finalTotalPrice // Persist the final total price
              })
      );
  }
  // Execute final updates for all items
  await Promise.all(finalItemUpdatePromises);
  console.log(`[calculateAndDistributeTax] Completed final pass updates for ${finalItemUpdatePromises.length} items.`);

  // 10. Return total calculated tax for the invoice
  // Recalculate from the final state of invoice_charges for definitive total
  const finalTaxSumResult = await tenantScopedTable(tx, tenant, 'invoice_charges')
    .where('invoice_id', invoiceId)
    .sum('tax_amount as totalTax')
    .first();

  const finalTotalTax = Number(finalTaxSumResult?.totalTax || 0);
  console.log(`[calculateAndDistributeTax] Finished. Final calculated total tax for invoice ${invoiceId}: ${finalTotalTax}`);
  return finalTotalTax;
}


/**
 * Reconcile an already-posted invoice after editing its draft charges. Generation
 * posts the principal before finalization; subsequent saves post only the delta.
 * Payments/credits are separate ledger activity and must not enter that base.
 * The caller holds the invoice lock and updates its totals in this transaction.
 */
export async function reconcileInvoiceAdjustmentTransaction(
  tx: Knex.Transaction,
  tenant: string,
  invoice: {
    invoice_id: string;
    client_id: string;
    invoice_number: string;
    currency_code?: string | null;
    billing_profile_id?: string | null;
  },
  totalAmount: number,
): Promise<void> {
  // Serialize this client's adjustment balance reads, including edits to two
  // different invoices. Lock order matches the writers: invoice, then client.
  await tenantScopedTable(tx, tenant, 'clients')
    .where({ client_id: invoice.client_id })
    .forUpdate()
    .first('client_id');

  const postings = await tenantScopedTable(tx, tenant, 'transactions')
    .where({ invoice_id: invoice.invoice_id, client_id: invoice.client_id, status: 'completed' })
    .whereIn('type', ['invoice_generated', 'invoice_adjustment'])
    .select<{ type: string; amount: unknown }[]>('type', 'amount');
  // Imported/unposted drafts do not acquire a financial posting just by editing.
  if (!postings.some((posting) => posting.type === 'invoice_generated')) return;

  const postedAmount = postings.reduce((sum, posting) => sum + Number(posting.amount), 0);
  const delta = Math.round(totalAmount) - postedAmount;
  if (delta === 0) return;

  const lastTransaction = await tenantScopedTable(tx, tenant, 'transactions')
    .where({ client_id: invoice.client_id })
    .orderBy('created_at', 'desc')
    .first('balance_after');
  await tenantScopedTable(tx, tenant, 'transactions').insert({
    tenant,
    transaction_id: uuidv4(),
    client_id: invoice.client_id,
    invoice_id: invoice.invoice_id,
    billing_profile_id: invoice.billing_profile_id ?? null,
    currency_code: invoice.currency_code ?? 'USD',
    type: 'invoice_adjustment',
    status: 'completed',
    amount: delta,
    balance_after: Number(lastTransaction?.balance_after ?? 0) + delta,
    description: `Adjusted invoice ${invoice.invoice_number}`,
    created_at: tx.raw('clock_timestamp()'),
  });
}

/**
 * The single derivation of an invoice's header totals: subtotal = sum of charge net
 * amounts, tax = sum of charge tax amounts, total = subtotal + tax (rounded to cents).
 * Persists them on the invoice header and returns them. Shared by invoice generation,
 * manual invoices and the REST create path so no caller computes totals on its own.
 */
export async function recomputeInvoiceHeaderTotals(
  tx: Knex.Transaction,
  invoiceId: string,
  tenant: string
): Promise<{ subtotal: number; tax: number; total_amount: number }> {
  const finalItems = await tenantScopedTable(tx, tenant, 'invoice_charges')
    .where('invoice_id', invoiceId)
    .select<{ net_amount?: unknown; tax_amount?: unknown }[]>('*');
  const finalSubtotal = finalItems.reduce((sum, item) => sum + Number(item.net_amount), 0);
  const finalTotalTax = finalItems.reduce((sum, item) => sum + Number(item.tax_amount), 0);
  const finalTotalAmount = finalSubtotal + finalTotalTax;

  const totals = {
    subtotal: Math.round(finalSubtotal), // Use Math.round for final cents
    tax: Math.round(finalTotalTax),
    total_amount: Math.round(finalTotalAmount)
  };
  await tenantScopedTable(tx, tenant, 'invoices')
    .where('invoice_id', invoiceId)
    .update(totals);
  return totals;
}

export async function updateInvoiceTotalsAndRecordTransaction(
  tx: Knex.Transaction,
  invoiceId: string,
  client: any,
  // subtotal and computedTotalTax are now calculated implicitly by summing items
  tenant: string,
  invoiceNumber: string,
  expirationDate?: string,
  options: {
    transactionType?: TransactionType;
    description?: string;
  } = {}
): Promise<void> {
  const {
    transactionType = 'invoice_generated',
    description
  } = options;

  const { total_amount: roundedTotalAmount } = await recomputeInvoiceHeaderTotals(tx, invoiceId, tenant);
  const finalTotalAmount = roundedTotalAmount;

  // Get current balance
  const lastTransaction = await tenantScopedTable(tx, tenant, 'transactions')
    .where('client_id', client.client_id)
    .orderBy('created_at', 'desc')
    .first<{ balance_after?: unknown }>();
  const currentBalance = Number(lastTransaction?.balance_after || 0);

  // Record transaction
  await tenantScopedTable(tx, tenant, 'transactions').insert({
    transaction_id: uuidv4(),
    client_id: client.client_id,
    invoice_id: invoiceId,
    amount: Math.round(finalTotalAmount), // Use rounded final amount
    type: transactionType,
    status: 'completed',
    description: description ?? (transactionType === 'invoice_generated'
      ? `Generated invoice ${invoiceNumber}`
      : `Adjusted invoice ${invoiceNumber}`),
    created_at: Temporal.Now.instant().toString(),
    tenant,
    balance_after: currentBalance + Math.round(finalTotalAmount), // Use rounded final amount
    expiration_date: expirationDate
  });
}
