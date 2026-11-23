import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import type { RenewalWorkItemStatus } from '@alga-psa/types';
import { reownBlocksForRenewalActivation } from './prepaidBlockRenewalService';
import { syncRecurringServicePeriodsForContract } from '../actions/recurringServicePeriodSync';
import { toDateOnly } from '../lib/prepaidBlockDates';

/**
 * What happens when a renewal draft actually becomes active, in one place, on every path
 * a contract with `renewal_of_contract_id` goes draft -> active (the UI "Set to Active",
 * the REST assignment activation, the contract header update, the REST contract update and
 * the wizard finalize of a resumed draft):
 *
 *  1. the source assignment's unexpired Prepaid Blocks move to the successor's matching
 *     block lines (`reownBlocksForRenewalActivation`);
 *  2. the source assignment is truncated to the day before the successor starts when the
 *     two would otherwise overlap — the negotiated successor supersedes a system auto-renew
 *     extension with no gap and no double billing — and its recurring service periods are
 *     re-synced;
 *  3. the source renewal work item is completed, recording the status it came from.
 *
 * Activation IS the renewal decision: it completes the item from `pending`, `renewing`,
 * `snoozed` and `non_renewing` alike. Idempotent: an item already `completed`, or an
 * activated contract that is not a renewal, is a no-op, so call sites can be liberal.
 * Runs entirely in the caller's transaction.
 *
 * Nothing happens until the successor's own assignment is active, because only an active
 * assignment bills (`whereLiveRecurringContractLine`). Taking the contract header to active
 * on its own — the REST `PUT /api/v1/contracts/{id}` with `{"status":"active"}` — leaves
 * `client_contracts.is_active = false`, so completing there would close the work item and
 * re-own the blocks while the source term kept its (possibly auto-extended) end date: the
 * successor would start billing the moment its assignment went live and the source would
 * bill the same months over again. That call returns `no_successor_assignment` and changes
 * nothing; the activation of the assignment that follows completes the renewal in full.
 */
export class RenewalActivationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RenewalActivationError';
  }
}

export interface RenewalActivationCompletion {
  completed: boolean;
  reason?: 'not_a_renewal' | 'no_source_work_item' | 'already_completed' | 'no_successor_assignment';
  source_client_contract_id?: string;
  source_contract_id?: string;
  previous_status?: RenewalWorkItemStatus;
  /** The source's new end date when it was truncated, else null. */
  truncated_source_end_date?: string | null;
  reowned_block_count?: number;
}

const KNOWN_STATUSES: RenewalWorkItemStatus[] = ['pending', 'renewing', 'non_renewing', 'snoozed', 'completed'];
const toStatus = (value: unknown): RenewalWorkItemStatus =>
  typeof value === 'string' && KNOWN_STATUSES.includes(value as RenewalWorkItemStatus)
    ? (value as RenewalWorkItemStatus)
    : 'pending';

const previousDay = (dateOnly: string): string =>
  new Date(new Date(`${dateOnly}T00:00:00.000Z`).getTime() - 86400000).toISOString().slice(0, 10);

export async function completeRenewalActivation(
  trx: Knex.Transaction,
  tenant: string,
  params: { activatedContractId: string; actorUserId: string | null; note?: string | null },
): Promise<RenewalActivationCompletion> {
  const db = tenantDb(trx, tenant);

  const activated = await db.table('contracts')
    .where({ contract_id: params.activatedContractId })
    .first('contract_id', 'status', 'renewal_of_contract_id');
  const sourceContractId: string | null =
    activated && typeof activated.renewal_of_contract_id === 'string' && activated.renewal_of_contract_id.length > 0
      ? activated.renewal_of_contract_id
      : null;
  if (!sourceContractId) {
    return { completed: false, reason: 'not_a_renewal' };
  }

  // The source's current term: its active assignment (latest start when a contract was
  // assigned more than once).
  const sourceAssignment = await db.table('client_contracts')
    .where({ contract_id: sourceContractId, is_active: true })
    .orderBy('start_date', 'desc')
    .first('client_contract_id', 'status', 'start_date', 'end_date', 'contract_id');
  if (!sourceAssignment) {
    return { completed: false, reason: 'no_source_work_item', source_contract_id: sourceContractId };
  }

  const previousStatus = toStatus((sourceAssignment as any).status);
  if (previousStatus === 'completed') {
    return {
      completed: false,
      reason: 'already_completed',
      source_client_contract_id: sourceAssignment.client_contract_id,
      source_contract_id: sourceContractId,
      previous_status: previousStatus,
    };
  }

  // The successor only bills once its own assignment is active. Until then there is nothing
  // to complete: closing the item here would leave the source term untruncated for good.
  const successorAssignment = await db.table('client_contracts')
    .where({ contract_id: params.activatedContractId, is_active: true })
    .orderBy('start_date', 'asc')
    .first('client_contract_id', 'start_date');
  const successorStart = toDateOnly(successorAssignment?.start_date);
  if (!successorStart) {
    return {
      completed: false,
      reason: 'no_successor_assignment',
      source_client_contract_id: sourceAssignment.client_contract_id,
      source_contract_id: sourceContractId,
      previous_status: previousStatus,
    };
  }

  const reownership = await reownBlocksForRenewalActivation(trx, tenant, {
    sourceClientContractId: sourceAssignment.client_contract_id,
    renewalContractId: params.activatedContractId,
    userId: params.actorUserId,
  });

  const sourceStart = toDateOnly((sourceAssignment as any).start_date);
  const sourceEnd = toDateOnly((sourceAssignment as any).end_date);

  let truncatedTo: string | null = null;
  if (sourceEnd === null || sourceEnd >= successorStart) {
    if (sourceStart && successorStart <= sourceStart) {
      throw new RenewalActivationError(
        `The renewal contract starts on ${successorStart}, on or before the expiring term's start (${sourceStart}). ` +
        'Adjust the renewal draft\'s start date so it follows the term it renews.',
      );
    }

    const newEnd = previousDay(successorStart);
    const invoicedPastBoundary = await findInvoicedPeriodPastBoundary(trx, tenant, {
      contractId: sourceContractId,
      boundary: successorStart,
    });
    if (invoicedPastBoundary) {
      throw new RenewalActivationError(
        `The expiring contract already has an invoice covering service on or after ${successorStart} ` +
        `(invoice ${invoicedPastBoundary.invoice_number ?? invoicedPastBoundary.invoice_id}). ` +
        'Adjust the renewal draft\'s start date so it begins after the billed period.',
      );
    }

    await db.table('client_contracts')
      .where({ client_contract_id: sourceAssignment.client_contract_id })
      .update({ end_date: newEnd, updated_at: new Date().toISOString() });
    truncatedTo = newEnd;

    await syncRecurringServicePeriodsForContract(trx, {
      tenant,
      contractId: sourceContractId,
      sourceRunPrefix: 'renewal_activation_source_truncation',
    });
  }

  const updatedAt = new Date().toISOString();
  await db.table('client_contracts')
    .where({ client_contract_id: sourceAssignment.client_contract_id })
    .update({
      status: 'completed',
      last_action: 'complete_after_activation',
      last_action_by: params.actorUserId,
      last_action_at: updatedAt,
      last_action_note:
        params.note ??
        `Renewal contract ${params.activatedContractId} activated (previous status: ${previousStatus})` +
          (truncatedTo ? `; expiring term truncated to ${truncatedTo}` : ''),
      updated_at: updatedAt,
    });

  return {
    completed: true,
    source_client_contract_id: sourceAssignment.client_contract_id,
    source_contract_id: sourceContractId,
    previous_status: previousStatus,
    truncated_source_end_date: truncatedTo,
    reowned_block_count: reownership.reowned.length,
  };
}

/**
 * Any invoice — draft invoices included, since a draft still finalizes later — that claims
 * a service period of the source contract covering time on or after `boundary`. Service
 * period ends are exclusive, so a period ending exactly at the boundary is untouched.
 */
async function findInvoicedPeriodPastBoundary(
  trx: Knex.Transaction,
  tenant: string,
  params: { contractId: string; boundary: string },
): Promise<{ invoice_id: string; invoice_number?: string | null } | null> {
  const db = tenantDb(trx, tenant);
  const lineIds: string[] = await db.table('contract_lines')
    .where({ contract_id: params.contractId })
    .pluck('contract_line_id');
  if (lineIds.length === 0) return null;

  const period = await db.table('recurring_service_periods')
    .whereIn('obligation_id', lineIds)
    .whereNotNull('invoice_id')
    .andWhere('service_period_end', '>', params.boundary)
    .first('invoice_id');
  if (!period?.invoice_id) return null;

  const invoice = await db.table('invoices')
    .where({ invoice_id: period.invoice_id })
    .first('invoice_id', 'invoice_number');
  // A dangling link (the invoice is gone) is not a reason to refuse.
  return invoice ? { invoice_id: invoice.invoice_id, invoice_number: invoice.invoice_number ?? null } : null;
}
