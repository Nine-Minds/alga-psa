import { lockTenantBilling } from '@shared/billingClients/billingMutationLock';
import { materializeRenewalServicePeriodRemainders } from '@alga-psa/billing/services/renewalServicePeriodRemainder';
import { randomUUID } from 'node:crypto';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import logger from '@alga-psa/core/logger';
import { publishNonCatalogWorkflowEvent, publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { buildContractUpdatedPayload } from '@alga-psa/workflow-streams';
import {
  computeRenewalTermEndDate,
  normalizeClientContract,
  resolveCurrentTermStartDate,
} from '@shared/billingClients/clientContracts';
import { checkAndReactivateExpiredContract } from '@shared/billingClients/contracts';
import { syncRecurringServicePeriodsForContract } from '@alga-psa/billing/actions/recurringServicePeriodSync';
import {
  buildRenewalTicketIdempotencyKey,
  createRenewalTicket,
  normalizeOptionalUuid,
  resolveRenewalTicketRouting,
} from '@shared/billingClients/renewalTicket';
import type { RenewalWorkItemStatus } from '@alga-psa/types';
import { scheduleRenewalIssuancesForRolledCycle } from '@alga-psa/billing/services/prepaidBlockRenewalService';
import { resolvePrepaidBlockBusinessDate, toDateOnly as toPrepaidBlockDateOnly } from '@alga-psa/billing/lib/prepaidBlockDates';
import type { Knex } from 'knex';

export interface RenewalQueueProcessorJobData extends Record<string, unknown> {
  tenantId: string;
  horizonDays?: number;
}

const DEFAULT_RENEWAL_PROCESSING_HORIZON_DAYS = 90;
const DEFAULT_RENEWAL_DUE_DATE_ACTION_POLICY = 'create_ticket' as const;
const KNOWN_RENEWAL_STATUSES: RenewalWorkItemStatus[] = [
  'pending',
  'renewing',
  'non_renewing',
  'snoozed',
  'completed',
];
const toDateOnly = (value: Date): string => value.toISOString().slice(0, 10);
const addDays = (base: Date, days: number): Date => {
  const shifted = new Date(base);
  shifted.setUTCDate(shifted.getUTCDate() + days);
  return shifted;
};
const isKnownRenewalStatus = (value: unknown): value is RenewalWorkItemStatus =>
  typeof value === 'string' && KNOWN_RENEWAL_STATUSES.includes(value as RenewalWorkItemStatus);
const isDateOnly = (value: unknown): value is string =>
  typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
const normalizeOptionalDateOnly = (value: unknown): string | null => {
  if (!isDateOnly(value)) return null;
  return value;
};
const resolveOptionalRenewalDueDateActionPolicy = (value: unknown): 'queue_only' | 'create_ticket' | null => (
  value === 'queue_only' || value === 'create_ticket'
    ? value
    : null
);
const resolveRenewalDueDateActionPolicy = (value: unknown): 'queue_only' | 'create_ticket' => (
  resolveOptionalRenewalDueDateActionPolicy(value) ??
    DEFAULT_RENEWAL_DUE_DATE_ACTION_POLICY
);
const resolveUseTenantRenewalDefaults = (value: unknown): boolean => (
  typeof value === 'boolean'
    ? value
    : true
);
function tenantScopedTable(conn: Knex | Knex.Transaction, table: string, tenant: string) {
  return tenantDb(conn, tenant).table(table);
}

/**
 * How many days before a term ends the auto-renew extension may fire. The extension must
 * land while the assignment is still live: the day after `end_date` every status reader
 * derives `expired` and the 01:30 forfeiture pass takes any Prepaid Block that still has
 * minutes. The lead tolerates a short outage of the 05:00 run; it is clamped to the
 * decision due date below, so the notice period has always fully elapsed first (with a
 * notice period of 0 the window is the last day of the term only).
 */
const AUTO_RENEWAL_EXTENSION_LEAD_DAYS = 3;

/** `audit_logs.operation` of one auto-renew extension (the durable record of the term move). */
export const AUTO_RENEWAL_EXTENSION_AUDIT_OPERATION = 'contract_auto_renewal_extension';

export type AutoRenewalExtensionOutcome =
  | {
      clientContractId: string;
      action: 'extended';
      previousEndDate: string;
      newEndDate: string;
      termMonths: number | null;
      status: RenewalWorkItemStatus;
      renewalIssuances: number;
    }
  | { clientContractId: string; action: 'skipped'; reason: string }
  | { clientContractId: string; action: 'failed'; reason: string };

/**
 * Auto-renew that renews (plan §3). A fixed-term assignment whose effective renewal mode is
 * `auto` — including one that only inherits the tenant default — extends itself in place on
 * the last days of its term unless a non-renewing decision was recorded: `end_date` moves on
 * by `renewal_term_months` (falling back to the expiring term's own length), the queue fields
 * follow, the Prepaid Block renewal trigger fires for the new term and the recurring service
 * periods of the new term are materialized.
 *
 * Extending the assignment in place (rather than activating a successor) keeps
 * `client_contract_id` and the line ids, so billing history, invoice attribution and Prepaid
 * Block ownership are continuous, and the `end_date` that every report and the engine read
 * moves with it.
 *
 * NO LOOKBACK: an assignment whose `end_date` already passed is never extended here — it is
 * on the read-only lapsed list and reviving it is the operator's decision, per client.
 * A rolled term must have begun before it can roll again, including short day-based terms.
 */
export async function runAutoRenewalExtensionPass(
  knex: Knex,
  tenantId: string,
  businessDate: string,
): Promise<AutoRenewalExtensionOutcome[]> {
  const windowEnd = toDateOnly(addDays(new Date(`${businessDate}T00:00:00.000Z`), AUTO_RENEWAL_EXTENSION_LEAD_DAYS));
  const db = tenantDb(knex, tenantId);
  const candidateQuery = db.table('client_contracts as cc');
  db.tenantJoin(candidateQuery, 'contracts as c', 'cc.contract_id', 'c.contract_id');
  db.tenantJoin(candidateQuery, 'default_billing_settings as dbs', 'cc.tenant', 'dbs.tenant', { type: 'left' });
  candidateQuery
    .where({ 'cc.is_active': true })
    // Eligibility is the assignment's, never a contract list read's: `Contract.getAll`
    // flips the header to `expired` as soon as `end_date < now`, which is already true on
    // the term's last day — exactly when the extension has to fire — so an ordinary page
    // load must not be able to stop a contract renewing. Statuses that really do mean "not
    // live" (draft, terminated, archived, published) are still excluded, and the header is
    // taken back to `active` after the extension below.
    .whereIn('c.status', ['active', 'expired'])
    .whereNotNull('cc.end_date')
    .andWhere('cc.end_date', '>=', businessDate)
    .andWhere('cc.end_date', '<=', windowEnd)
    .select([
      'cc.*',
      'c.status as contract_status',
      'dbs.default_renewal_mode as tenant_default_renewal_mode',
      'dbs.default_notice_period_days as tenant_default_notice_period_days',
    ]);

  const rows = await candidateQuery;
  const outcomes: AutoRenewalExtensionOutcome[] = [];

  for (const row of rows) {
    const clientContractId = (row as any).client_contract_id as string;
    try {
      const result = await withTransaction(knex, async (trx: Knex.Transaction) => {
        await lockTenantBilling(trx, tenantId);
        // The scan is only a shortlist. Recompute from current settings after any lock wait.
        const locked = await tenantScopedTable(trx, 'client_contracts', tenantId)
          .where({ client_contract_id: clientContractId }).forUpdate().first();
        if (!locked || !locked.is_active) return { skipped: 'inactive' };
        const header = await tenantScopedTable(trx, 'contracts', tenantId)
          .where({ contract_id: locked.contract_id }).forShare().first('status');
        const defaults = await tenantScopedTable(trx, 'default_billing_settings', tenantId)
          .forShare().first('default_renewal_mode', 'default_notice_period_days');
        if (!header || !['active', 'expired'].includes(header.status)) return { skipped: 'inactive_header' };
        const row = {
          ...locked,
          tenant_default_renewal_mode: defaults?.default_renewal_mode,
          tenant_default_notice_period_days: defaults?.default_notice_period_days,
        };
        const normalized = normalizeClientContract(row as any, { today: businessDate }) as unknown as Record<string, unknown>;
        const endDate = normalizeOptionalDateOnly(normalized.end_date);
        const startDate = normalizeOptionalDateOnly(normalized.start_date);
        if (!endDate || !startDate) {
          return { skipped: 'no_term_dates' };
        }
        if (normalized.effective_renewal_mode !== 'auto') {
          return { skipped: 'not_auto' };
        }

        const status = (row as any).status;
        if (status === 'non_renewing' || status === 'completed') {
          // "Mark non-renewing" always wins, right up to the moment the extension would fire.
          return { skipped: `status_${status}` };
        }

        // The window never opens before the notice period has elapsed.
        const decisionDueDate = normalizeOptionalDateOnly(normalized.decision_due_date);
        const leadStart = toDateOnly(addDays(new Date(`${endDate}T00:00:00.000Z`), -AUTO_RENEWAL_EXTENSION_LEAD_DAYS));
        const windowStart = decisionDueDate && decisionDueDate > leadStart ? decisionDueDate : leadStart;
        if (businessDate < windowStart || businessDate > endDate) {
          return { skipped: 'outside_window' };
        }

        // One term is one term: measured from the start of the CURRENT term (which this pass
        // records in `renewal_cycle_start`), never from the assignment start, so a 12-month
        // contract with no `renewal_term_months` renews for 12 months every time instead of
        // 12, then 24, then 48.
        const currentTermStartDate =
          normalizeOptionalDateOnly(normalized.current_term_start_date) ?? startDate;
        if (currentTermStartDate > businessDate) {
          return { skipped: 'next_term_not_started' };
        }
        const term = computeRenewalTermEndDate({
          currentStartDate: currentTermStartDate,
          currentEndDate: endDate,
          renewalTermMonths: (normalized.renewal_term_months as number | undefined) ?? null,
        });
        if (!term) {
          return { skipped: 'term_not_computable' };
        }

        const effectiveNoticeDays =
          typeof normalized.effective_notice_period_days === 'number' ? normalized.effective_notice_period_days : 0;
        const newDecisionDueDate = toDateOnly(
          addDays(new Date(`${term.endDate}T00:00:00.000Z`), -effectiveNoticeDays),
        );

        const nextStatus = await resolveStatusAcrossExtension(trx, tenantId, locked);
        const nowIso = new Date().toISOString();
        await tenantScopedTable(trx, 'client_contracts', tenantId)
          .where({ client_contract_id: clientContractId })
          .update({
            end_date: term.endDate,
            decision_due_date: newDecisionDueDate,
            // The rolled term's own first day: the only record of where this term began
            // once `end_date` has moved, and what the next term's length is measured from.
            renewal_cycle_start: term.startDate,
            renewal_cycle_end: term.endDate,
            renewal_cycle_key: `fixed-term:${term.endDate}`,
            status: nextStatus,
            ...(nextStatus === 'pending' ? { snoozed_until: null } : {}),
            // System action, recorded in the work item's own audit fields.
            last_action: 'system_auto_renewal_extension',
            last_action_by: null,
            last_action_at: nowIso,
            last_action_note:
              `Auto-renewed: term extended from ${endDate} to ${term.endDate}` +
              (term.termMonths ? ` (${term.termMonths} months)` : ''),
            created_ticket_id: null,
            automation_error: null,
            updated_at: nowIso,
          });

        // The contract renewed: block lines with trigger_on_renewal owe a block for the new
        // term, due on its first day. Idempotent per (line, assignment, cycle start).
        const issuances = await scheduleRenewalIssuancesForRolledCycle(trx, tenantId, {
          clientContractId,
          clientId: (row as any).client_id,
          contractId: (row as any).contract_id,
          endDate: term.endDate,
          newCycleStart: term.startDate,
        });

        await materializeRenewalServicePeriodRemainders(trx, {
          tenant: tenantId, contractId: (row as any).contract_id,
          termStart: term.startDate, newEnd: term.endDate,
        });

        // The new term has to have service periods to bill.
        await syncRecurringServicePeriodsForContract(trx, {
          tenant: tenantId,
          contractId: (row as any).contract_id,
          sourceRunPrefix: 'auto_renewal_extension',
        });

        // A contract list read may have flipped the header to `expired` on the term's last
        // day (Contract.getAll). The term now runs on, so take the header back with the same
        // shared writer the manual end-date edit uses.
        await checkAndReactivateExpiredContract(trx, tenantId, (row as any).contract_id);

        // Durable, append-only record of this extension. The work item's single-slot
        // `last_action*` fields are overwritten by the next action; this row is not, so
        // "the system renewed this term from X to Y, on Z" survives.
        await recordAutoRenewalExtensionAudit(trx, tenantId, {
          clientContractId,
          contractId: (row as any).contract_id,
          clientId: (row as any).client_id,
          previousEndDate: endDate,
          newEndDate: term.endDate,
          termStartDate: term.startDate,
          termMonths: term.termMonths,
          previousStatus: isKnownRenewalStatus(status) ? status : null,
          newStatus: nextStatus,
        });

        return { row, endDate, term, decisionDueDate, newDecisionDueDate, nextStatus,
          renewalIssuances: issuances.filter((outcome) => outcome.action === 'scheduled').length };
      });

      if ('skipped' in result) {
        outcomes.push({ clientContractId, action: 'skipped', reason: result.skipped! });
        continue;
      }

      const { row, endDate, term, decisionDueDate, newDecisionDueDate, nextStatus, renewalIssuances } = result;
      outcomes.push({
        clientContractId,
        action: 'extended',
        previousEndDate: endDate,
        newEndDate: term.endDate,
        termMonths: term.termMonths,
        status: nextStatus,
        renewalIssuances,
      });
      logger.info('Auto-renew extended a fixed-term assignment', {
        tenantId,
        clientContractId,
        previousEndDate: endDate,
        newEndDate: term.endDate,
        termMonths: term.termMonths,
      });
      // Published after commit, so a subscriber never sees a term that has not landed. The
      // same two events a person moving the end date by hand publishes, so whatever tells
      // an MSP about a changed contract term tells them about a renewal too.
      await publishAutoRenewalExtensionEvents(tenantId, {
        clientContractId,
        contractId: (row as any).contract_id,
        clientId: (row as any).client_id,
        previousEndDate: endDate,
        newEndDate: term.endDate,
        previousDecisionDueDate: decisionDueDate,
        newDecisionDueDate,
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      logger.error('Auto-renew extension failed; retried on the next run', {
        tenantId,
        clientContractId,
        error: reason,
      });
      outcomes.push({ clientContractId, action: 'failed', reason });
    }
  }

  return outcomes;
}

/**
 * Append-only record of one extension, in the extension's own transaction: which
 * assignment, the term it left, the term it entered, when, and that no person did it
 * (`user_id = null`). `audit_logs` carries a BEFORE INSERT trigger that reads
 * `app.current_tenant`, so the GUC is set transaction-locally first — the same pattern
 * `writeAccountingAudit` uses.
 */
async function recordAutoRenewalExtensionAudit(
  trx: Knex.Transaction,
  tenant: string,
  details: {
    clientContractId: string;
    contractId: string;
    clientId: string;
    previousEndDate: string;
    newEndDate: string;
    termStartDate: string;
    termMonths: number | null;
    previousStatus: RenewalWorkItemStatus | null;
    newStatus: RenewalWorkItemStatus;
  },
): Promise<void> {
  await trx.raw('select set_config(?, ?, true)', ['app.current_tenant', tenant]);
  await tenantScopedTable(trx, 'audit_logs', tenant).insert({
    audit_id: randomUUID(),
    tenant,
    // No person renewed this term.
    user_id: null,
    operation: AUTO_RENEWAL_EXTENSION_AUDIT_OPERATION,
    table_name: 'client_contracts',
    record_id: details.clientContractId,
    changed_data: {
      end_date: { previous: details.previousEndDate, new: details.newEndDate },
      renewal_cycle_start: { new: details.termStartDate },
      status: { previous: details.previousStatus, new: details.newStatus },
    },
    details: {
      actor: 'system',
      job: 'process-renewal-queue',
      client_contract_id: details.clientContractId,
      contract_id: details.contractId,
      client_id: details.clientId,
      term_start_date: details.termStartDate,
      term_months: details.termMonths,
    },
    timestamp: new Date().toISOString(),
  });
}

/**
 * CONTRACT_UPDATED + CLIENT_CONTRACT_UPDATED for an extension, matching what
 * `updateClientContract` publishes when a person moves the same end date. The derived
 * workflow status does not change (the assignment was live and stays live), so no
 * CONTRACT_STATUS_CHANGED; CONTRACT_RENEWAL_UPCOMING is emitted by the date-trigger scan
 * for the new cycle key. A publish failure never un-does the extension.
 */
async function publishAutoRenewalExtensionEvents(
  tenant: string,
  details: {
    clientContractId: string;
    contractId: string;
    clientId: string;
    previousEndDate: string;
    newEndDate: string;
    previousDecisionDueDate: string | null;
    newDecisionDueDate: string;
  },
): Promise<void> {
  const occurredAt = new Date().toISOString();
  const changes = {
    end_date: { previous: details.previousEndDate, new: details.newEndDate },
    decision_due_date: { previous: details.previousDecisionDueDate, new: details.newDecisionDueDate },
  };
  try {
    await publishWorkflowEvent({
      eventType: 'CONTRACT_UPDATED',
      payload: buildContractUpdatedPayload({
        contractId: details.contractId,
        clientId: details.clientId,
        updatedAt: occurredAt,
        updatedFields: ['end_date', 'decision_due_date'],
        changes,
      }),
      ctx: { tenantId: tenant, occurredAt, actor: { actorType: 'SYSTEM' } },
      idempotencyKey: `contract_auto_renewed:${details.clientContractId}:${details.newEndDate}`,
    });
    await publishNonCatalogWorkflowEvent({
      eventType: 'CLIENT_CONTRACT_UPDATED',
      payload: {
        clientContractId: details.clientContractId,
        contractId: details.contractId,
        clientId: details.clientId,
        // `userId` is OMITTED, not null: the payload schema types it
        // `z.string().guid().optional()`, so a null fails the parse the event bus runs —
        // and that parse sits inside the publish try/catch, which swallows it, so the
        // event would be silently dropped and the client-contract search index would keep
        // the old end date. The system actor is carried by `actorType: 'SYSTEM'` below.
        changes,
        timestamp: occurredAt,
      },
      ctx: { tenantId: tenant, occurredAt, actor: { actorType: 'SYSTEM' } },
      idempotencyKey: `client_contract_auto_renewed:${details.clientContractId}:${details.newEndDate}`,
    });
  } catch (error) {
    logger.error('Auto-renew extension events could not be published; the extension stands', {
      tenant,
      clientContractId: details.clientContractId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * The work item's status for the new term (plan §3f). `renewing` with the negotiated draft
 * still in hand stays `renewing` (its link is kept; activating it completes the item and
 * truncates this extended term). `renewing` with no live draft falls back to `pending`: a
 * flag left over from the previous term would show the next renewal as already in hand.
 * `snoozed` wakes to `pending` — a snooze defers queue work, it is not a renewal decision.
 */
async function resolveStatusAcrossExtension(
  trx: Knex.Transaction,
  tenant: string,
  row: { status?: unknown; created_draft_contract_id?: unknown },
): Promise<RenewalWorkItemStatus> {
  const status = row.status;
  if (status === 'renewing') {
    const draftContractId = normalizeOptionalUuid(row.created_draft_contract_id);
    if (draftContractId) {
      const liveDraft = await tenantScopedTable(trx, 'contracts', tenant)
        .where({ contract_id: draftContractId, status: 'draft' })
        .first('contract_id');
      if (liveDraft) return 'renewing';
    }
    return 'pending';
  }
  if (status === 'pending') return 'pending';
  return 'pending';
}

export async function processRenewalQueueHandler(data: RenewalQueueProcessorJobData): Promise<void> {
  const tenantId = typeof data.tenantId === 'string' ? data.tenantId : '';
  if (!tenantId) {
    throw new Error('Tenant ID is required for renewal queue processing job');
  }

  const horizonDays =
    Number.isInteger(data.horizonDays) && (data.horizonDays as number) > 0
      ? Math.trunc(data.horizonDays as number)
      : DEFAULT_RENEWAL_PROCESSING_HORIZON_DAYS;

  const { knex } = await createTenantKnex();
  const schema = knex.schema as any;
  const [
    hasDecisionDueDateColumn,
    hasStatusColumn,
    hasRenewalModeColumn,
    hasNoticePeriodDaysColumn,
    hasRenewalTermMonthsColumn,
    hasRenewalCycleStartColumn,
    hasRenewalCycleEndColumn,
    hasRenewalCycleKeyColumn,
    hasSnoozedUntilColumn,
    hasCreatedTicketIdColumn,
    hasCreatedDraftContractIdColumn,
    hasDefaultRenewalModeColumn,
    hasDefaultNoticePeriodColumn,
    hasTenantDueDateActionPolicyColumn,
    hasContractDueDateActionPolicyColumn,
    hasUseTenantRenewalDefaultsColumn,
    hasTenantRenewalTicketBoardColumn,
    hasTenantRenewalTicketStatusColumn,
    hasTenantRenewalTicketPriorityColumn,
    hasTenantRenewalTicketAssigneeColumn,
    hasContractRenewalTicketBoardColumn,
    hasContractRenewalTicketStatusColumn,
    hasContractRenewalTicketPriorityColumn,
    hasContractRenewalTicketAssigneeColumn,
    hasAutomationErrorColumn,
    hasLastActionColumn,
    hasLastActionByColumn,
    hasLastActionAtColumn,
    hasTicketsTable,
  ] = await Promise.all([
    schema?.hasColumn?.('client_contracts', 'decision_due_date') ?? false,
    schema?.hasColumn?.('client_contracts', 'status') ?? false,
    schema?.hasColumn?.('client_contracts', 'renewal_mode') ?? false,
    schema?.hasColumn?.('client_contracts', 'notice_period_days') ?? false,
    schema?.hasColumn?.('client_contracts', 'renewal_term_months') ?? false,
    schema?.hasColumn?.('client_contracts', 'renewal_cycle_start') ?? false,
    schema?.hasColumn?.('client_contracts', 'renewal_cycle_end') ?? false,
    schema?.hasColumn?.('client_contracts', 'renewal_cycle_key') ?? false,
    schema?.hasColumn?.('client_contracts', 'snoozed_until') ?? false,
    schema?.hasColumn?.('client_contracts', 'created_ticket_id') ?? false,
    schema?.hasColumn?.('client_contracts', 'created_draft_contract_id') ?? false,
    schema?.hasColumn?.('default_billing_settings', 'default_renewal_mode') ?? false,
    schema?.hasColumn?.('default_billing_settings', 'default_notice_period_days') ?? false,
    schema?.hasColumn?.('default_billing_settings', 'renewal_due_date_action_policy') ?? false,
    schema?.hasColumn?.('client_contracts', 'renewal_due_date_action_policy') ?? false,
    schema?.hasColumn?.('client_contracts', 'use_tenant_renewal_defaults') ?? false,
    schema?.hasColumn?.('default_billing_settings', 'renewal_ticket_board_id') ?? false,
    schema?.hasColumn?.('default_billing_settings', 'renewal_ticket_status_id') ?? false,
    schema?.hasColumn?.('default_billing_settings', 'renewal_ticket_priority') ?? false,
    schema?.hasColumn?.('default_billing_settings', 'renewal_ticket_assignee_id') ?? false,
    schema?.hasColumn?.('client_contracts', 'renewal_ticket_board_id') ?? false,
    schema?.hasColumn?.('client_contracts', 'renewal_ticket_status_id') ?? false,
    schema?.hasColumn?.('client_contracts', 'renewal_ticket_priority') ?? false,
    schema?.hasColumn?.('client_contracts', 'renewal_ticket_assignee_id') ?? false,
    schema?.hasColumn?.('client_contracts', 'automation_error') ?? false,
    schema?.hasColumn?.('client_contracts', 'last_action') ?? false,
    schema?.hasColumn?.('client_contracts', 'last_action_by') ?? false,
    schema?.hasColumn?.('client_contracts', 'last_action_at') ?? false,
    schema?.hasTable?.('tickets') ?? false,
  ]);

  const missingRenewalSchema: string[] = [];
  if (!hasDecisionDueDateColumn) missingRenewalSchema.push('client_contracts.decision_due_date');
  if (!hasStatusColumn) missingRenewalSchema.push('client_contracts.status');
  if (!hasRenewalModeColumn) missingRenewalSchema.push('client_contracts.renewal_mode');
  if (!hasNoticePeriodDaysColumn) missingRenewalSchema.push('client_contracts.notice_period_days');
  if (!hasRenewalTermMonthsColumn) missingRenewalSchema.push('client_contracts.renewal_term_months');
  if (!hasRenewalCycleStartColumn) missingRenewalSchema.push('client_contracts.renewal_cycle_start');
  if (!hasRenewalCycleEndColumn) missingRenewalSchema.push('client_contracts.renewal_cycle_end');
  if (!hasRenewalCycleKeyColumn) missingRenewalSchema.push('client_contracts.renewal_cycle_key');
  if (!hasSnoozedUntilColumn) missingRenewalSchema.push('client_contracts.snoozed_until');
  if (!hasCreatedTicketIdColumn) missingRenewalSchema.push('client_contracts.created_ticket_id');
  if (!hasCreatedDraftContractIdColumn) missingRenewalSchema.push('client_contracts.created_draft_contract_id');
  if (!hasTenantDueDateActionPolicyColumn) missingRenewalSchema.push('default_billing_settings.renewal_due_date_action_policy');
  if (!hasContractDueDateActionPolicyColumn) missingRenewalSchema.push('client_contracts.renewal_due_date_action_policy');
  if (!hasUseTenantRenewalDefaultsColumn) missingRenewalSchema.push('client_contracts.use_tenant_renewal_defaults');
  if (!hasDefaultRenewalModeColumn) missingRenewalSchema.push('default_billing_settings.default_renewal_mode');
  if (!hasDefaultNoticePeriodColumn) missingRenewalSchema.push('default_billing_settings.default_notice_period_days');
  if (!hasTenantRenewalTicketBoardColumn) missingRenewalSchema.push('default_billing_settings.renewal_ticket_board_id');
  if (!hasTenantRenewalTicketStatusColumn) missingRenewalSchema.push('default_billing_settings.renewal_ticket_status_id');
  if (!hasTenantRenewalTicketPriorityColumn) missingRenewalSchema.push('default_billing_settings.renewal_ticket_priority');
  if (!hasTenantRenewalTicketAssigneeColumn) missingRenewalSchema.push('default_billing_settings.renewal_ticket_assignee_id');
  if (!hasContractRenewalTicketBoardColumn) missingRenewalSchema.push('client_contracts.renewal_ticket_board_id');
  if (!hasContractRenewalTicketStatusColumn) missingRenewalSchema.push('client_contracts.renewal_ticket_status_id');
  if (!hasContractRenewalTicketPriorityColumn) missingRenewalSchema.push('client_contracts.renewal_ticket_priority');
  if (!hasContractRenewalTicketAssigneeColumn) missingRenewalSchema.push('client_contracts.renewal_ticket_assignee_id');
  if (!hasAutomationErrorColumn) missingRenewalSchema.push('client_contracts.automation_error');
  if (!hasLastActionColumn) missingRenewalSchema.push('client_contracts.last_action');
  if (!hasLastActionByColumn) missingRenewalSchema.push('client_contracts.last_action_by');
  if (!hasLastActionAtColumn) missingRenewalSchema.push('client_contracts.last_action_at');
  if (!hasTicketsTable) missingRenewalSchema.push('tickets (table)');

  if (missingRenewalSchema.length > 0) {
    throw new Error(
      `Renewal schema is not ready. Missing required columns: ${missingRenewalSchema.join(', ')}. ` +
      'Run the latest server database migrations, then retry renewal queue processing.'
    );
  }

  // Auto-renew first, in the tenant business date: the extension has to land while the
  // assignment is still live, and the maintenance loop below then sees the new term.
  const extensionBusinessDate = await resolvePrepaidBlockBusinessDate(knex, tenantId);
  const extensionOutcomes = await runAutoRenewalExtensionPass(knex, tenantId, extensionBusinessDate);
  const extendedCount = extensionOutcomes.filter((outcome) => outcome.action === 'extended').length;
  const extensionFailureCount = extensionOutcomes.filter((outcome) => outcome.action === 'failed').length;

  const today = extensionBusinessDate;
  const horizonDate = toDateOnly(addDays(new Date(`${today}T00:00:00.000Z`), horizonDays));
  const defaultSelections: string[] = [
    'dbs.default_renewal_mode as tenant_default_renewal_mode',
    'dbs.default_notice_period_days as tenant_default_notice_period_days',
    'dbs.renewal_due_date_action_policy as tenant_renewal_due_date_action_policy',
    'dbs.renewal_ticket_board_id as tenant_renewal_ticket_board_id',
    'dbs.renewal_ticket_status_id as tenant_renewal_ticket_status_id',
    'dbs.renewal_ticket_priority as tenant_renewal_ticket_priority',
    'dbs.renewal_ticket_assignee_id as tenant_renewal_ticket_assignee_id',
  ];

  const db = tenantDb(knex, tenantId);
  const contractQuery = db.table('client_contracts as cc');
  db.tenantJoin(contractQuery, 'contracts as c', 'cc.contract_id', 'c.contract_id');
  db.tenantJoin(contractQuery, 'clients as cl', 'cc.client_id', 'cl.client_id', { type: 'left' });
  db.tenantJoin(contractQuery, 'default_billing_settings as dbs', 'cc.tenant', 'dbs.tenant', { type: 'left' });
  contractQuery
    .where({
      'cc.is_active': true,
      'c.status': 'active',
    })
    .select(['cc.*', 'c.status as contract_status', 'c.contract_name', 'cl.client_name', ...defaultSelections]);

  const candidateRows = await contractQuery;
  let eligibleRows = 0;
  let upsertedCount = 0;
  let normalizedStatusCount = 0;
  let newCycleCount = 0;
  let queueOnlyPolicyCount = 0;
  let createTicketPolicyCount = 0;
  let contractOverridePolicyCount = 0;
  let createdTicketCount = 0;
  let ticketCreationSkippedMissingDefaultsCount = 0;
  let routingOverrideAppliedCount = 0;
  let duplicateTicketSkipCount = 0;
  let duplicateCycleSkipCount = 0;
  let automationErrorCount = 0;
  const nowIso = new Date().toISOString();
  const processedCycleKeys = new Set<string>();

  // Prepaid Block renewal trigger (captain decision 1a). Detected from the assignment dates alone,
  // independent of the decision-date horizon and of the stored renewal_cycle_* columns (after an
  // evergreen anniversary the next decision date is a year out, so the queue loop below would not
  // touch the row for months): an active assignment that continues and whose current cycle began
  // after its start date and on or before today owes each trigger_on_renewal line a `renewal`
  // block due on that cycle start. Idempotent per (line, assignment, cycle start); lines whose
  // block config post-dates the cycle are skipped (no back-fill at deploy). A failure is logged and
  // retried on the next run; it never blocks the queue processing.
  const prepaidBlockBusinessDate = extensionBusinessDate;
  for (const row of candidateRows) {
    if ((row as any).status === 'completed') continue;
    const normalized = normalizeClientContract(row as any, { today }) as unknown as Record<string, unknown>;
    const cycleStart = normalizeOptionalDateOnly(
      normalized.end_date ? normalized.current_term_start_date : normalized.renewal_cycle_start,
    );
    const assignmentStart = toPrepaidBlockDateOnly((row as any).start_date);
    if (!cycleStart || !assignmentStart || cycleStart <= assignmentStart || cycleStart > prepaidBlockBusinessDate) {
      continue;
    }
    try {
      const outcomes = await withTransaction(knex, async (trx: Knex.Transaction) => (
        scheduleRenewalIssuancesForRolledCycle(trx, tenantId, {
          clientContractId: (row as any).client_contract_id,
          clientId: (row as any).client_id,
          contractId: (row as any).contract_id,
          endDate: (row as any).end_date,
          newCycleStart: cycleStart,
        })
      ));
      for (const outcome of outcomes) {
        if (outcome.action === 'skipped_open_issuance' || outcome.action === 'skipped_pending_block') {
          logger.info('Prepaid Block renewal issuance skipped; retried on the next run', {
            tenantId,
            clientContractId: (row as any).client_contract_id,
            contractLineId: outcome.contractLineId,
            reason: outcome.action,
            openKind: 'openKind' in outcome ? outcome.openKind : undefined,
            openDueDate: 'openDueDate' in outcome ? outcome.openDueDate : undefined,
          });
        }
      }
    } catch (error) {
      logger.error('Prepaid Block renewal issuance failed; retried on the next run', {
        tenantId,
        clientContractId: (row as any).client_contract_id,
        error: error instanceof Error ? error.message : String(error),
      });
      automationErrorCount += 1;
    }
  }

  for (const row of candidateRows) {
    const normalized = normalizeClientContract(row as any, { today }) as unknown as Record<string, unknown>;
    const decisionDueDate = normalizeOptionalDateOnly(normalized.decision_due_date);
    if (!decisionDueDate || decisionDueDate < today || decisionDueDate > horizonDate) {
      continue;
    }
    eligibleRows += 1;
    const tenantDueDateActionPolicy = resolveRenewalDueDateActionPolicy(
      (row as any).tenant_renewal_due_date_action_policy
    );
    const useTenantRenewalDefaults = resolveUseTenantRenewalDefaults((row as any).use_tenant_renewal_defaults);
    const contractOverrideDueDateActionPolicy =
      resolveOptionalRenewalDueDateActionPolicy((row as any).renewal_due_date_action_policy);
    const effectiveDueDateActionPolicy = useTenantRenewalDefaults
      ? tenantDueDateActionPolicy
      : contractOverrideDueDateActionPolicy ?? tenantDueDateActionPolicy;
    if (!useTenantRenewalDefaults && contractOverrideDueDateActionPolicy) {
      contractOverridePolicyCount += 1;
    }

    if (effectiveDueDateActionPolicy === 'queue_only') {
      queueOnlyPolicyCount += 1;
    } else {
      createTicketPolicyCount += 1;
    }

    const currentStatus = (row as any).status;
    const previousCycleKey =
      typeof (row as any).renewal_cycle_key === 'string'
        ? ((row as any).renewal_cycle_key as string)
        : null;
    const nextCycleKey =
      typeof normalized.renewal_cycle_key === 'string'
        ? (normalized.renewal_cycle_key as string)
        : null;
    const cycleChanged =
      typeof nextCycleKey === 'string' &&
      nextCycleKey.length > 0 &&
      previousCycleKey !== null &&
      previousCycleKey !== nextCycleKey;
    const dedupeCycleKey = nextCycleKey ?? decisionDueDate;
    const cycleDedupeIdentity = `${(row as any).client_contract_id}:${dedupeCycleKey}`;
    if (processedCycleKeys.has(cycleDedupeIdentity)) {
      duplicateCycleSkipCount += 1;
      continue;
    }
    processedCycleKeys.add(cycleDedupeIdentity);

    // Decisions and linked drafts survive maintenance; only an explicit action replaces them.
    const protectedDecision = currentStatus === 'non_renewing' || Boolean((row as any).created_draft_contract_id);
    const shouldNormalizeStatus = !isKnownRenewalStatus(currentStatus) || (cycleChanged && !protectedDecision);
    const updates: Record<string, unknown> = {};

    if ((row as any).decision_due_date !== decisionDueDate) {
      updates.decision_due_date = decisionDueDate;
    }
    // A fixed-term row's cycle start is the start of its CURRENT term, which an extension
    // has already recorded here; re-deriving it from `start_date` would erase the only
    // record of where the running term began and double the next renewal's length.
    const nextCycleStart = normalizeOptionalDateOnly(normalized.end_date)
      ? normalizeOptionalDateOnly(normalized.current_term_start_date)
      : normalizeOptionalDateOnly(normalized.renewal_cycle_start);
    const previousCycleStart = normalizeOptionalDateOnly((row as any).renewal_cycle_start);
    if (nextCycleStart !== previousCycleStart) {
      updates.renewal_cycle_start = nextCycleStart;
    }
    const nextCycleEnd = normalizeOptionalDateOnly(normalized.renewal_cycle_end);
    const previousCycleEnd = normalizeOptionalDateOnly((row as any).renewal_cycle_end);
    if (nextCycleEnd !== previousCycleEnd) {
      updates.renewal_cycle_end = nextCycleEnd;
    }
    if (nextCycleKey !== previousCycleKey) {
      updates.renewal_cycle_key = nextCycleKey;
    }
    const existingPolicy = resolveOptionalRenewalDueDateActionPolicy((row as any).renewal_due_date_action_policy);
    if (existingPolicy !== effectiveDueDateActionPolicy) {
      updates.renewal_due_date_action_policy = effectiveDueDateActionPolicy;
    }

    if (shouldNormalizeStatus) {
      updates.status = 'pending';
      updates.snoozed_until = null;
      if (!isKnownRenewalStatus(currentStatus) || currentStatus !== 'pending') {
        normalizedStatusCount += 1;
      }
    }

    if (cycleChanged) {
      updates.created_ticket_id = null;
      newCycleCount += 1;
    }

    const hasExistingLinkedTicket = Boolean(normalizeOptionalUuid((row as any).created_ticket_id));
    const shouldCreateTicketAtDueDate =
      !hasExistingLinkedTicket
      && effectiveDueDateActionPolicy === 'create_ticket'
      && decisionDueDate <= today;
    if (shouldCreateTicketAtDueDate) {
      let ticketAutomationError: string | null = null;
      const routing = resolveRenewalTicketRouting(row as Record<string, unknown>, useTenantRenewalDefaults);
      const { clientId, boardId, statusId, priorityId } = routing;
      if (routing.overrideApplied) {
        routingOverrideAppliedCount += 1;
      }

      if (clientId && boardId && statusId && priorityId) {
        const cycleKey = typeof nextCycleKey === 'string' && nextCycleKey.length > 0
          ? nextCycleKey
          : decisionDueDate;
        const idempotencyKey = buildRenewalTicketIdempotencyKey({
          tenantId,
          clientContractId: (row as any).client_contract_id,
          cycleKey,
        });
        let createdTicketId: string | null = null;
        try {
          const existingTicket = await tenantScopedTable(knex, 'tickets', tenantId)
            .whereRaw("(attributes::jsonb ->> 'idempotency_key') = ?", [idempotencyKey])
            .first('ticket_id');
          const existingTicketId = normalizeOptionalUuid(existingTicket?.ticket_id);
          if (existingTicketId) {
            createdTicketId = existingTicketId;
            duplicateTicketSkipCount += 1;
          }
        } catch (error) {
          logger.warn('Failed idempotency lookup before renewal ticket creation', {
            tenantId,
            clientContractId: (row as any).client_contract_id,
            idempotencyKey,
            error: error instanceof Error ? error.message : String(error),
          });
        }

        if (!createdTicketId) {
          try {
            createdTicketId = await withTransaction(knex, async (trx: Knex.Transaction) => (
              await createRenewalTicket(trx, tenantId, {
                row: row as Record<string, unknown>,
                normalized,
                decisionDueDate,
                cycleKey,
                routing,
                actor: { type: 'system' },
              })
            ).ticketId);
          } catch (error) {
            ticketAutomationError = error instanceof Error ? error.message : String(error);
            logger.error('Renewal automation ticket creation failed', {
              tenantId,
              clientContractId: (row as any).client_contract_id,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }

        if (createdTicketId) {
          updates.created_ticket_id = createdTicketId;
          updates.automation_error = null;
          updates.last_action = 'system_ticket_automation_linked';
          updates.last_action_by = null;
          updates.last_action_at = nowIso;
          createdTicketCount += 1;
        } else {
          updates.automation_error = ticketAutomationError ?? 'Renewal ticket automation failed';
          automationErrorCount += 1;
        }
      } else {
        ticketCreationSkippedMissingDefaultsCount += 1;
        updates.automation_error = 'Missing renewal ticket routing defaults for create_ticket policy';
        automationErrorCount += 1;
      }
    }

    if (Object.keys(updates).length === 0) {
      continue;
    }

    await tenantScopedTable(knex, 'client_contracts', tenantId)
      .where({
        client_contract_id: (row as any).client_contract_id,
      })
      .whereRaw('status IS NOT DISTINCT FROM ?', [(row as any).status ?? null])
      .whereRaw('created_draft_contract_id IS NOT DISTINCT FROM ?', [(row as any).created_draft_contract_id ?? null])
      .whereRaw('renewal_cycle_key IS NOT DISTINCT FROM ?', [previousCycleKey])
      .update({
        ...updates,
        updated_at: nowIso,
      });
    upsertedCount += 1;
  }

  logger.info('Renewal queue processing completed', {
    tenantId,
    horizonDays,
    autoRenewalExtendedCount: extendedCount,
    autoRenewalExtensionFailureCount: extensionFailureCount,
    scannedRows: candidateRows.length,
    eligibleRows,
    upsertedCount,
    normalizedStatusCount,
    newCycleCount,
    queueOnlyPolicyCount,
    createTicketPolicyCount,
    contractOverridePolicyCount,
    createdTicketCount,
    ticketCreationSkippedMissingDefaultsCount,
    routingOverrideAppliedCount,
    duplicateTicketSkipCount,
    duplicateCycleSkipCount,
    automationErrorCount,
  });
}
