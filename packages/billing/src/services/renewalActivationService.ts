import { lockTenantBilling } from '@alga-psa/shared/billingClients/billingMutationLock';
import { truncateRenewalServicePeriodRemainders } from './renewalServicePeriodRemainder';
import type { Knex } from 'knex';
import { registerAfterCommit, tenantDb } from '@alga-psa/db';
import { publishNonCatalogWorkflowEvent, publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { buildContractUpdatedPayload } from '@alga-psa/workflow-streams';
import type { RenewalWorkItemStatus } from '@alga-psa/types';
import { reownBlocksForRenewalActivation } from './prepaidBlockRenewalService';
import { syncRecurringServicePeriodsForContract } from '../actions/recurringServicePeriodSync';
import { toDateOnly } from '../lib/prepaidBlockDates';
// The refusals themselves are db-free (client bundles read them); re-exported here so the
// server-side callers keep one import.
import { RenewalActivationError } from './renewalActivationRefusal';

export {
  RenewalActivationError,
  describeRenewalActivationRefusal,
  type RenewalActivationRefusalCode,
} from './renewalActivationRefusal';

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
 * Everything is scoped to the client the activated successor belongs to: one contract can be
 * assigned to several clients, and renewing it for one of them must not touch another's term.
 *
 * Activation IS the renewal decision: it completes the item from `pending`, `renewing`,
 * `snoozed` and `non_renewing` alike. Idempotent for the same successor: an item already
 * `completed` by that successor, or a contract that is not a renewal, is a no-op.
 * A different successor is refused before it can start billing.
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
  await lockTenantBilling(trx, tenant);
  const db = tenantDb(trx, tenant);

  const activated = await db.table('contracts')
    .where({ contract_id: params.activatedContractId })
    .first('contract_id', 'status', 'renewal_of_contract_id');
  const sourceContractId: string | null =
    activated && typeof activated.renewal_of_contract_id === 'string' && activated.renewal_of_contract_id.length > 0
      ? activated.renewal_of_contract_id
      : null;
  if (!sourceContractId || activated.status !== 'active') {
    return { completed: false, reason: 'not_a_renewal' };
  }

  // The successor only bills once its own assignment is active. Until then there is nothing
  // to complete: closing the item here would leave the source term untruncated for good.
  // Read first, because the client it belongs to is what scopes the source term below.
  const successorAssignment = await db.table('client_contracts')
    .where({ contract_id: params.activatedContractId, is_active: true })
    .orderBy('start_date', 'asc')
    .first('client_contract_id', 'start_date', 'client_id');
  const successorStart = toDateOnly(successorAssignment?.start_date);
  if (!successorStart || !successorAssignment?.client_id) {
    return {
      completed: false,
      reason: 'no_successor_assignment',
      source_contract_id: sourceContractId,
    };
  }

  // The draft link identifies the work item even when several assignments remain active.
  // Legacy unlinked renewals are safe only when exactly one source assignment exists.
  const sourceAssignments = await db.table('client_contracts')
    .where({
      contract_id: sourceContractId,
      client_id: successorAssignment.client_id,
      is_active: true,
    })
    .forUpdate()
    .select('client_contract_id', 'status', 'start_date', 'end_date', 'contract_id', 'created_draft_contract_id');
  const linkedSources = sourceAssignments.filter((row) => row.created_draft_contract_id === params.activatedContractId);
  const candidates = linkedSources.length ? linkedSources : sourceAssignments;
  if (candidates.length > 1) {
    throw new RenewalActivationError(
      'ambiguous_source_assignment',
      'More than one source assignment matches this renewal. Link the draft to one renewal work item before activating it.',
      'msp/contracts:errors.renewals.activation.ambiguousSourceAssignment',
      {},
    );
  }
  const sourceAssignment = candidates[0];
  if (!sourceAssignment) {
    return { completed: false, reason: 'no_source_work_item', source_contract_id: sourceContractId };
  }

  const previousStatus = toStatus((sourceAssignment as any).status);
  // A completed item is idempotent only for the successor that completed it. Legacy
  // duplicate successors must not turn this no-op into permission to bill twice.
  const linkedSuccessor = sourceAssignment.created_draft_contract_id;
  if ((linkedSuccessor && linkedSuccessor !== params.activatedContractId)
    || (previousStatus === 'completed' && linkedSuccessor !== params.activatedContractId)) {
    throw new RenewalActivationError(
      'conflicting_successor',
      'This renewal work item is linked to another successor or is already completed. Refresh the renewals queue and open its linked contract.',
      'msp/contracts:errors.renewals.activation.conflictingSuccessor',
      {},
    );
  }
  if (previousStatus === 'completed') {
    return {
      completed: false,
      reason: 'already_completed',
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
        'successor_starts_before_source_start',
        `The renewal contract starts on ${successorStart}, on or before the expiring term's start (${sourceStart}). ` +
        'Adjust the renewal draft\'s start date so it follows the term it renews.',
        'msp/contracts:errors.renewals.activation.startsBeforeSourceStart',
        { successorStart, sourceStart },
      );
    }

    const newEnd = previousDay(successorStart);
    const invoicedPastBoundary = await findInvoicedPeriodPastBoundary(trx, tenant, {
      contractId: sourceContractId,
      clientId: successorAssignment.client_id,
      boundary: successorStart,
    });
    if (invoicedPastBoundary) {
      const invoice = invoicedPastBoundary.invoice_number ?? invoicedPastBoundary.invoice_id;
      throw new RenewalActivationError(
        'source_invoiced_past_boundary',
        `The expiring contract already has an invoice covering service on or after ${successorStart} ` +
        `(invoice ${invoice}). ` +
        'Adjust the renewal draft\'s start date so it begins after the billed period.',
        'msp/contracts:errors.renewals.activation.sourceInvoicedPastBoundary',
        { successorStart, invoice },
      );
    }

    await db.table('client_contracts')
      .where({ client_contract_id: sourceAssignment.client_contract_id })
      .update({ end_date: newEnd, updated_at: new Date().toISOString() });
    truncatedTo = newEnd;
    const occurredAt = new Date().toISOString();
    const changes = { end_date: { previous: sourceEnd, new: newEnd } };
    const ctx = {
      tenantId: tenant, occurredAt,
      actor: params.actorUserId
        ? { actorType: 'USER' as const, actorUserId: params.actorUserId }
        : { actorType: 'SYSTEM' as const },
    };
    registerAfterCommit(trx, async () => {
      await publishWorkflowEvent({
        eventType: 'CONTRACT_UPDATED',
        payload: buildContractUpdatedPayload({
          contractId: sourceContractId, clientId: successorAssignment.client_id,
          updatedAt: occurredAt, updatedFields: ['end_date'], changes,
        }),
        ctx,
        idempotencyKey: `renewal_activation_source:${sourceAssignment.client_contract_id}:${params.activatedContractId}`,
      });
    }, 'renewal activation source contract updated');
    registerAfterCommit(trx, async () => {
      await publishNonCatalogWorkflowEvent({
        eventType: 'CLIENT_CONTRACT_UPDATED',
        payload: {
          clientContractId: sourceAssignment.client_contract_id,
          contractId: sourceContractId, clientId: successorAssignment.client_id,
          ...(params.actorUserId ? { userId: params.actorUserId } : {}),
          changes, timestamp: occurredAt,
        },
        ctx,
        idempotencyKey: `renewal_activation_assignment:${sourceAssignment.client_contract_id}:${params.activatedContractId}`,
      });
    }, 'renewal activation source assignment updated');

    await truncateRenewalServicePeriodRemainders(trx, tenant, sourceContractId, successorStart);
    await syncRecurringServicePeriodsForContract(trx, {
      tenant,
      contractId: sourceContractId,
      sourceRunPrefix: 'renewal_activation_source_truncation',
    });

    // The term the source no longer has must not still sell a Prepaid Block for it: an
    // auto-renew extension scheduled a `renewal` issuance on the source for the term this
    // successor has just taken over, and the successor issues its own. Cancel the source's
    // issuances that fall past its new end (block expiry issuances are not touched here —
    // `reownBlocksForRenewalActivation` moves or supersedes those with their blocks).
    await db.table('contract_line_block_issuances')
      .where({ client_contract_id: sourceAssignment.client_contract_id, status: 'scheduled' })
      .whereIn('trigger_kind', ['renewal', 'contract_start'])
      .andWhere('due_date', '>', newEnd)
      .update({
        status: 'cancelled',
        cancel_reason: 'The renewal contract took over this term; the expiring term no longer issues its block',
        updated_at: new Date().toISOString(),
      });
  }

  const updatedAt = new Date().toISOString();
  await db.table('client_contracts')
    .where({ client_contract_id: sourceAssignment.client_contract_id })
    .update({
      status: 'completed',
      created_draft_contract_id: params.activatedContractId,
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
 * source coverage on or after `boundary`. Ledger ends are exclusive; canonical invoice
 * detail ends are inclusive. Historical invoices need not have a ledger link: the linkage
 * migration added nullable columns without backfilling existing invoices.
 */
async function findInvoicedPeriodPastBoundary(
  trx: Knex.Transaction,
  tenant: string,
  params: { contractId: string; clientId: string; boundary: string },
): Promise<{ invoice_id: string; invoice_number?: string | null } | null> {
  const db = tenantDb(trx, tenant);
  const lineIds: string[] = await db.table('contract_lines')
    .where({ contract_id: params.contractId })
    .pluck('contract_line_id');
  if (lineIds.length === 0) return null;

  const periodQuery = db.table('recurring_service_periods as rsp');
  db.tenantJoin(periodQuery, 'invoices as i', 'rsp.invoice_id', 'i.invoice_id');
  const periodInvoice = await periodQuery
    .whereIn('rsp.obligation_id', lineIds)
    .where('i.client_id', params.clientId)
    .andWhereRaw('COALESCE(rsp.activity_window_end, rsp.service_period_end) > ?', [params.boundary])
    .first('i.invoice_id', 'i.invoice_number');
  if (periodInvoice) return periodInvoice;

  // Follow the same canonical configuration -> charge relationship as line-edit history
  // protection. Do not filter invoice status: a draft can still be finalized later.
  const detailQuery = db.table('invoice_charge_details as iid');
  db.tenantJoin(detailQuery, 'contract_line_service_configuration as clsc', 'iid.config_id', 'clsc.config_id');
  db.tenantJoin(detailQuery, 'invoice_charges as ic', 'iid.item_id', 'ic.item_id');
  db.tenantJoin(detailQuery, 'invoices as i', 'ic.invoice_id', 'i.invoice_id');
  return await detailQuery
    .whereIn('clsc.contract_line_id', lineIds)
    .where('i.client_id', params.clientId)
    .andWhere('iid.service_period_end', '>=', params.boundary)
    .first('i.invoice_id', 'i.invoice_number') ?? null;
}
