'use server';

import { resolveUsageMeasurementRevision } from '../lib/billing/usageMeasurementTransitions';
import { lockTenantBilling } from '../lib/billing/billingMutationLock';

import { Knex } from 'knex'; // Ensure Knex type is imported
import { createTenantKnex, tenantDb } from '@alga-psa/db';
import {
  getEligibleContractLines,
  getEligibleContractLinesForUI as loadEligibleContractLinesForUI,
  type EligibleContractLineForUI,
} from '@alga-psa/billing/lib/contractLineDisambiguation';
import {
  buildContractLineAttributionDecision,
  resolveDeterministicContractLineSelection,
} from '../lib/contractLineDisambiguation.shared';
import {
  ICreateUsageRecord,
  IUpdateUsageRecord,
  IUsageFilter,
  IUsageRecord,
  CONTRACT_LINE_SOURCE_BY_SELECTION_REASON,
  type ContractLineSelectionReason,
  type ContractLineSource,
} from '@alga-psa/types';
import { revalidatePath } from 'next/cache';
import { getClientLogoUrlsBatch } from '@alga-psa/formatting/avatarUtils';
import { adjustQuantityDraw } from '@alga-psa/shared/billingClients/drawAdjustments';
import {
  bucketUsageErrorMessage,
  bucketUsageErrorMessageKey,
  findBucketUsageError,
  isBucketUsageError,
} from '@alga-psa/shared/billingClients/bucketUsageErrors';
import { withAuth } from '@alga-psa/auth';
import { assertMspResourcePermission } from '@alga-psa/authorization/rbac';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { requireBillingClient } from '@alga-psa/shared/billingClients/billingClientAuthorization';
import { getAnalyticsAsync } from '../lib/authHelpers';
import {
  actionError,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

type UsageActionError = ActionMessageError | ActionPermissionError;

/**
 * usage_tracking.usage_date is a timestamptz column; the pg driver materializes
 * it as a JS Date. Resolve any input (ISO string or Date) to a canonical ISO
 * instant BEFORE it crosses the contract-line attribution or bucket-draw
 * boundary. Those boundaries call `String(...)`/`toPlainDate(...)` and a raw
 * JS Date would otherwise arrive as `"Thu Sep 03 2026 …"`, which
 * `toPlainDate` rejects and rolls the whole insert back.
 *
 * Date-only strings (YYYY-MM-DD) pass through unchanged; a JS Date is
 * serialized deterministically via `.toISOString()`.
 */
function toCanonicalUsageDateISO(value: string | Date): string {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new Error(`Invalid usage_date value: ${String(value)}`);
    }
    return value.toISOString();
  }
  return value;
}

function tenantScopedTable(
  conn: Knex | Knex.Transaction,
  tenant: string,
  table: string
): Knex.QueryBuilder {
  return tenantDb(conn, tenant).table(table);
}

const INVALID_USAGE_ASSIGNMENT = 'The selected service and contract line must belong to the usage client.';

async function validateUsageAssignment(
  trx: Knex.Transaction,
  tenant: string,
  clientId: string,
  serviceId: string,
  lineId?: string | null,
): Promise<void> {
  const db = tenantDb(trx, tenant);
  const service = await db.table('service_catalog').where({ service_id: serviceId }).first('service_id');
  if (!service) throw new Error(INVALID_USAGE_ASSIGNMENT);
  if (!lineId) return;

  // Historical draws may belong to an inactive contract assignment. Verify its
  // ownership and service membership without applying today's eligibility dates.
  const query = db.table('client_contracts')
    .where('client_contracts.client_id', clientId)
    .where('contract_lines.contract_line_id', lineId)
    .where('contract_line_services.service_id', serviceId);
  db.tenantJoin(query, 'contract_lines', 'contract_lines.contract_id', 'client_contracts.contract_id');
  db.tenantJoin(query, 'contract_line_services', 'contract_line_services.contract_line_id', 'contract_lines.contract_line_id');
  if (!await query.first('contract_lines.contract_line_id')) throw new Error(INVALID_USAGE_ASSIGNMENT);
}

async function resolveUsageAttribution(params: {
  trx: Knex.Transaction;
  tenant: string;
  clientId: string;
  serviceId: string;
  usageDate: string | Date;
}) {
  const eligibleLines = await getEligibleContractLines(
    params.trx,
    params.tenant,
    params.clientId,
    params.serviceId,
    params.usageDate,
  );
  const selection = resolveDeterministicContractLineSelection(eligibleLines);
  return {
    selection,
    decision: buildContractLineAttributionDecision({
      kind: 'usage_record',
      recordId: 'usage-write',
      selection,
      allowBucketOverlay: true,
    }),
  };
}

async function rejectAdditiveWriteToPeriodTotalConfig(params: {
  trx: Knex.Transaction;
  tenant: string;
  clientId: string;
  serviceId: string;
  contractLineId: string | null | undefined;
  usageDate: string;
}): Promise<string | null> {
  const { trx, tenant, serviceId, contractLineId } = params;
  if (!contractLineId) {
    return null;
  }
  // A usage record whose (line, service) resolves to a Usage configuration in
  // period-total measurement mode is an additive write into a period-total
  // configuration. Such writes are rejected: mixing dated entries and one
  // replaceable period count in the same period would double-charge the
  // service. (clientId is part of the signature so the caller states the full
  // scope; the mode lives on the config, not the client.)
  const config = await tenantScopedTable(
    trx,
    tenant,
    'contract_line_service_configuration',
  )
    .where({
      tenant,
      contract_line_id: contractLineId,
      service_id: serviceId,
      configuration_type: 'Usage',
    })
    .first<{ config_id: string }>('config_id');
  if (!config) {
    return null;
  }
  const usageConfig = await tenantScopedTable(
    trx,
    tenant,
    'contract_line_service_usage_config',
  )
    .where({ tenant, config_id: config.config_id })
    .first<{ measurement_mode: string | null }>('measurement_mode');
  const revision = await resolveUsageMeasurementRevision(trx, tenant, config.config_id, params.usageDate);
  if ((revision?.measurement_mode ?? usageConfig?.measurement_mode ?? 'additive') === 'period_total') {
    return 'This service uses period-total reporting for this contract line: report one count for the whole service period instead of adding dated consumption entries.';
  }
  return null;
}

function normalizeUsageDayForComparison(value: string | Date): string {
  if (value instanceof Date) {
    return value.toISOString().slice(0, 10);
  }
  const text = String(value ?? '');
  return text.length >= 10 ? text.slice(0, 10) : text;
}

async function replayMatchesExistingUsage(
  existing: IUsageRecord,
  data: ICreateUsageRecord,
  contractLineId: string | null | undefined,
): Promise<boolean> {
  return (
    existing.client_id === data.client_id &&
    existing.service_id === data.service_id &&
    Number(existing.quantity) === Number(data.quantity) &&
    normalizeUsageDayForComparison(existing.usage_date) ===
      normalizeUsageDayForComparison(toCanonicalUsageDateISO(data.usage_date)) &&
    (existing.contract_line_id ?? null) === (contractLineId ?? null) &&
    (existing.comments ?? '') === (data.comments ?? '')
  );
}

function usageActionErrorFrom(error: unknown): UsageActionError | null {  // Typed bucket failures name their cause; prefer them over the string match.
  const bucketError = findBucketUsageError(error);
  if (bucketError) {
    return actionError(bucketUsageErrorMessage(bucketError), bucketUsageErrorMessageKey(bucketError));
  }

  if (error instanceof Error) {
    const message = error.message;
    if (message === INVALID_USAGE_ASSIGNMENT) return actionError(message, 'msp/billing:errors.usage.invalidValue');
    if (message.startsWith('Permission denied:')) {
      return permissionError(message);
    }
    if (message.includes('Usage record') && message.includes('not found')) {
      return actionError('Usage record not found. It may have been deleted. Please refresh and try again.', 'msp/billing:errors.usage.notFoundRefresh');
    }
    if (message.includes('Failed to update bucket usage') || message.includes('Bucket usage update failed')) {
      return actionError('Unable to update bucket usage for this usage record. Please refresh and try again.', 'msp/billing:errors.usage.bucketUpdateFailed');
    }
  }

  const dbError = error as { code?: string; column?: string };
  if (dbError?.code === '22P02') {
    return actionError('The selected usage record, client, service, or contract line is invalid. Please refresh and try again.', 'msp/billing:errors.usage.invalidValue');
  }
  if (dbError?.code === '23502') {
    return dbError.column
      ? actionError(
          `Missing required usage field: ${dbError.column}.`,
          'msp/billing:errors.usage.missingFieldNamed',
          { field: dbError.column },
        )
      : actionError('Missing required usage field.', 'msp/billing:errors.usage.missingField');
  }
  if (dbError?.code === '23503') {
    return actionError('The selected client, service, or contract line is no longer valid. Please refresh and try again.', 'msp/billing:errors.usage.referenceMissing');
  }
  if (dbError?.code === '23505') {
    return actionError('A conflicting usage record already exists. Please refresh and try again.', 'msp/billing:errors.usage.duplicate');
  }

  return null;
}

export const createUsageRecord = withAuth(async (user, { tenant }, data: ICreateUsageRecord): Promise<IUsageRecord | UsageActionError> => {
  try {
    const { knex } = await createTenantKnex();
    const usageDateISO = toCanonicalUsageDateISO(data.usage_date);

    return await knex.transaction(async (trx) => {
    await lockTenantBilling(trx, tenant);
    await requireBillingClient(trx, tenant, user, data.client_id, 'billing', 'create');
    // If no contract line ID is provided, try to determine the default one
    let contractLineId = data.contract_line_id;
    let contractLineSource: ContractLineSource | null = data.contract_line_id
      ? 'explicit'
      : null;
    let contractLineUnresolvedReason: ContractLineSelectionReason | null = null;
    if (!contractLineId && data.service_id && data.client_id) {
      try {
        const { selection, decision } = await resolveUsageAttribution({
          trx,
          tenant,
          clientId: data.client_id,
          serviceId: data.service_id,
          usageDate: usageDateISO,
        });
        if (decision.action === 'assign') {
          contractLineId = decision.contractLineId;
          contractLineSource = CONTRACT_LINE_SOURCE_BY_SELECTION_REASON[selection.reason];
        } else {
          contractLineSource = 'unresolved';
          contractLineUnresolvedReason = decision.reason;
        }
      } catch (error) {
        console.error('Error determining default contract line:', error);
        contractLineSource = 'unresolved';
        contractLineUnresolvedReason = 'error';
      }
    }

    await validateUsageAssignment(trx, tenant, data.client_id, data.service_id, contractLineId);
    // Additive entries may not be written into a period-total configuration.
    const modeGuard = await rejectAdditiveWriteToPeriodTotalConfig({
      trx,
      tenant,
      clientId: data.client_id,
      serviceId: data.service_id,
      contractLineId,
      usageDate: usageDateISO,
    });
    if (modeGuard) {
      return actionError(modeGuard);
    }

    // Request-id replay: an identical retry of the same additive event returns
    // the original record instead of creating a second consumption event;
    // reusing the id with different content is rejected. Distinct request ids
    // legitimately remain separate events even when their content matches.
    if (data.request_id) {
      const existingByRequest = await tenantScopedTable(trx, tenant, 'usage_tracking')
        .where({ tenant, request_id: data.request_id })
        .first<IUsageRecord | undefined>();
      if (existingByRequest) {
        if (await replayMatchesExistingUsage(existingByRequest, data, contractLineId)) {
          return existingByRequest;
        }
        return actionError(
          'This request id was already used for a different usage entry. Retrying an earlier request with changed content is not allowed; issue a new request.',
        );
      }
    }

    // Insert the usage record
    const [record] = await tenantScopedTable(trx, tenant, 'usage_tracking')
      .insert({
        tenant,
        client_id: data.client_id,
        service_id: data.service_id,
        quantity: data.quantity,
        comments: data.comments ?? null,
        usage_date: usageDateISO,
        contract_line_id: contractLineId, // Use determined or provided plan ID
        contract_line_source: contractLineSource,
        contract_line_unresolved_reason: contractLineUnresolvedReason,
        request_id: data.request_id ?? null,
      })
      .returning('*');

    if (!record) {
      throw new Error('Usage record insert completed without returning a saved row.');
    }

    // --- Bucket Usage Update Logic ---
    if (record.service_id && record.client_id) {
      // Scope-resolution gate + weighted burn, resolved under the record's own
      // (client, line) context (usage draws have no time span — member
      // multiplier only, no after-hours proration).
      try {
        const appliedDelta = await adjustQuantityDraw(
          trx,
          tenant,
          record.client_id,
          {
            service_id: record.service_id,
            quantity: record.quantity || 0,
            usage_date: toCanonicalUsageDateISO(record.usage_date),
            contract_line_id: record.contract_line_id ?? null,
          },
          1,
        );
        if (appliedDelta !== 0) {
          console.log(`Successfully updated bucket usage for usage record ${record.usage_id} (weighted delta ${appliedDelta})`);
        }
      } catch (bucketError) {
        console.error(`Error updating bucket usage for usage record ${record.usage_id}:`, bucketError);
        if (isBucketUsageError(bucketError)) throw bucketError;
        throw new Error(`Bucket usage update failed for usage record ${record.usage_id}: ${bucketError instanceof Error ? bucketError.message : String(bucketError)}`);
      }
    }
    // --- End Bucket Usage Update Logic ---

    // Revalidation should happen outside the transaction if possible,
    // but since it's a server action, it might be okay here.
    // Consider moving it after the transaction successfully commits if issues arise.
    revalidatePath('/msp/billing');
    return record;
    });
  } catch (error) {
    const expected = usageActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

export const updateUsageRecord = withAuth(async (user, { tenant }, data: IUpdateUsageRecord): Promise<IUsageRecord | UsageActionError> => {
  try {
    const { knex } = await createTenantKnex();

    return await knex.transaction(async (trx) => {
    await assertMspResourcePermission(user, tenant, 'billing', 'update', 'Permission denied: billing update required', trx);
    await lockTenantBilling(trx, tenant);
    // 1. Fetch the original record BEFORE update
    const originalRecord = await tenantScopedTable(trx, tenant, 'usage_tracking')
      .where({ usage_id: data.usage_id })
      .first<IUsageRecord | undefined>();

    if (!originalRecord) {
      throw new Error(`Usage record with ID ${data.usage_id} not found.`);
    }
    const targetClientId = data.client_id ?? originalRecord.client_id;
    const targetServiceId = data.service_id ?? originalRecord.service_id;
    await requireBillingClient(trx, tenant, user, originalRecord.client_id, 'billing', 'update');
    if (targetClientId !== originalRecord.client_id) {
      await requireBillingClient(trx, tenant, user, targetClientId, 'billing', 'update');
    }
    await validateUsageAssignment(trx, tenant, originalRecord.client_id, originalRecord.service_id, originalRecord.contract_line_id);
    const oldQuantity = originalRecord.quantity || 0;
    const originalUsageDateISO = toCanonicalUsageDateISO(originalRecord.usage_date);

    // 2. Determine the final contract line ID
    let finalContractLineId: string | null | undefined = data.contract_line_id;
    let finalContractLineSource: ContractLineSource | null = data.contract_line_id
      ? 'explicit'
      : (originalRecord.contract_line_source ?? null);
    let finalContractLineUnresolvedReason: ContractLineSelectionReason | null =
      originalRecord.contract_line_unresolved_reason ?? null;
    // If plan ID is explicitly set to null/undefined OR not provided in update payload, try determining default
    if (finalContractLineId === null || finalContractLineId === undefined) {
      const clientIdForPlan = targetClientId;
      const serviceIdForPlan = targetServiceId;
      if (clientIdForPlan && serviceIdForPlan) {
        try {
          const { selection, decision } = await resolveUsageAttribution({
            trx,
            tenant,
            clientId: clientIdForPlan,
            serviceId: serviceIdForPlan,
            usageDate: data.usage_date ? toCanonicalUsageDateISO(data.usage_date) : originalUsageDateISO,
          });
          if (decision.action === 'assign') {
            finalContractLineId = decision.contractLineId;
            finalContractLineSource = CONTRACT_LINE_SOURCE_BY_SELECTION_REASON[selection.reason];
            finalContractLineUnresolvedReason = null;
          } else {
            finalContractLineId = null;
            finalContractLineSource = 'unresolved';
            finalContractLineUnresolvedReason = decision.reason;
          }
        } catch (error) {
          console.error('Error determining default contract line during update:', error);
          // Resolver failure must not create a mixed attribution tuple. Keep
          // the original line/source/reason together until a later explicit
          // edit or reconciliation can replace the tuple atomically.
          finalContractLineId = originalRecord.contract_line_id ?? null;
          finalContractLineSource = originalRecord.contract_line_source ?? null;
          finalContractLineUnresolvedReason = originalRecord.contract_line_unresolved_reason ?? null;
        }
      } else {
        finalContractLineId = originalRecord.contract_line_id; // Fallback if client/service IDs are missing
      }
    }

    await validateUsageAssignment(trx, tenant, targetClientId, targetServiceId, finalContractLineId);
    // Additive entries may not be written into a period-total configuration.
    const targetServiceForGuard = targetServiceId;
    const targetClientForGuard = targetClientId;
    if (targetServiceForGuard && targetClientForGuard) {
      const modeGuard = await rejectAdditiveWriteToPeriodTotalConfig({
        trx,
        tenant,
        clientId: targetClientForGuard,
        serviceId: targetServiceForGuard,
        contractLineId: finalContractLineId,
        usageDate: data.usage_date ? toCanonicalUsageDateISO(data.usage_date) : originalUsageDateISO,
      });
      if (modeGuard) {
        return actionError(modeGuard);
      }
    }

    // 3. Update the usage record
    const updatePayload: Partial<IUsageRecord> = {
        // Only include fields that are present in the input data
        ...(data.client_id !== undefined && { client_id: data.client_id }),
        ...(data.service_id !== undefined && { service_id: data.service_id }),
        ...(data.quantity !== undefined && { quantity: data.quantity }),
        ...(data.comments !== undefined && { comments: data.comments }),
        ...(data.usage_date !== undefined && { usage_date: toCanonicalUsageDateISO(data.usage_date) }),
        contract_line_id: finalContractLineId, // Always update the plan ID based on determination logic
        contract_line_source: finalContractLineSource,
        contract_line_unresolved_reason: finalContractLineUnresolvedReason,
    };


    const [updatedRecord] = await tenantScopedTable(trx, tenant, 'usage_tracking')
      .where({ usage_id: data.usage_id })
      .update(updatePayload)
      .returning('*');

    if (!updatedRecord) {
      throw new Error(`Usage record with ID ${data.usage_id} not found.`);
    }

    const updatedUsageDateISO = toCanonicalUsageDateISO(updatedRecord.usage_date);

    // --- Bucket Usage Update Logic ---
    // Two independent draws, each resolved from ITS OWN record side: reverse
    // the OLD record's burn under the OLD record's own (client, line) context,
    // then apply the NEW record's burn under the NEW record's own (client,
    // line) context. This is correct when the record moves clients/lines and
    // when the record moves off a bucketed service (old burn reversed even
    // though the new side resolves no bucket).
    try {
      const reversedDelta = await adjustQuantityDraw(
        trx,
        tenant,
        originalRecord.client_id,
        {
          service_id: originalRecord.service_id,
          quantity: oldQuantity,
          usage_date: originalUsageDateISO,
          contract_line_id: originalRecord.contract_line_id ?? null,
        },
        -1,
      );
      if (reversedDelta !== 0) {
        console.log(`Reversed bucket usage for usage record ${updatedRecord.usage_id} (weighted ${reversedDelta})`);
      }
    } catch (bucketError) {
      console.error(`Error reversing bucket usage for usage record ${updatedRecord.usage_id}:`, bucketError);
      if (isBucketUsageError(bucketError)) throw bucketError;
      throw new Error(`Bucket usage reversal failed for usage record ${updatedRecord.usage_id}: ${bucketError instanceof Error ? bucketError.message : String(bucketError)}`);
    }

    if (updatedRecord.service_id && updatedRecord.client_id) {
      try {
        const appliedDelta = await adjustQuantityDraw(
          trx,
          tenant,
          updatedRecord.client_id,
          {
            service_id: updatedRecord.service_id,
            quantity: updatedRecord.quantity || 0,
            usage_date: updatedUsageDateISO,
            contract_line_id: updatedRecord.contract_line_id ?? null,
          },
          1,
        );
        if (appliedDelta !== 0) {
          console.log(`Successfully updated bucket usage for usage record ${updatedRecord.usage_id} (weighted delta ${appliedDelta})`);
        }
      } catch (bucketError) {
        console.error(`Error updating bucket usage for usage record ${updatedRecord.usage_id}:`, bucketError);
        if (isBucketUsageError(bucketError)) throw bucketError;
        throw new Error(`Bucket usage update failed for usage record ${updatedRecord.usage_id}: ${bucketError instanceof Error ? bucketError.message : String(bucketError)}`);
      }
    }
    // --- End Bucket Usage Update Logic ---

    revalidatePath('/msp/billing');
    return updatedRecord;
    });
  } catch (error) {
    const expected = usageActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

export const deleteUsageRecord = withAuth(async (user, { tenant }, usageId: string): Promise<void | UsageActionError> => {
  try {
    const { knex } = await createTenantKnex();

    const result = await knex.transaction(async (trx) => {
    await assertMspResourcePermission(user, tenant, 'billing', 'delete', 'Permission denied: billing delete required', trx);
    await lockTenantBilling(trx, tenant);
    // 1. Fetch the record BEFORE deleting
    const recordToDelete = await tenantScopedTable(trx, tenant, 'usage_tracking')
      .where({ usage_id: usageId })
      .first<IUsageRecord | undefined>();

    if (!recordToDelete) {
      console.warn(`Usage record ${usageId} not found for deletion.`);
      return actionError('Usage record not found. It may have already been deleted.', 'msp/billing:errors.usage.alreadyDeleted');
    }

    await requireBillingClient(trx, tenant, user, recordToDelete.client_id, 'billing', 'delete');
    await validateUsageAssignment(trx, tenant, recordToDelete.client_id, recordToDelete.service_id, recordToDelete.contract_line_id);

    // --- Bucket Usage Update Logic (Before Delete) ---
    if (recordToDelete.service_id && recordToDelete.client_id) {
      // Scope-resolution gate + weighted burn, resolved under the deleted
      // record's OWN (client, line) context, negative on delete.
      try {
        const reversedDelta = await adjustQuantityDraw(
          trx,
          tenant,
          recordToDelete.client_id,
          {
            service_id: recordToDelete.service_id,
            quantity: recordToDelete.quantity || 0,
            usage_date: toCanonicalUsageDateISO(recordToDelete.usage_date),
            contract_line_id: recordToDelete.contract_line_id ?? null,
          },
          -1,
        );
        if (reversedDelta !== 0) {
          console.log(`Successfully updated (decremented) bucket usage for deleted usage record ${usageId} (weighted delta ${reversedDelta})`);
        }
      } catch (bucketError) {
        console.error(`Error updating bucket usage before deleting usage record ${usageId}:`, bucketError);
        if (isBucketUsageError(bucketError)) throw bucketError;
        throw new Error(`Bucket usage update failed before deleting usage record ${usageId}: ${bucketError instanceof Error ? bucketError.message : String(bucketError)}`);
      }
    }
    // --- End Bucket Usage Update Logic ---

    // 2. Delete the record
    const deleteCount = await tenantScopedTable(trx, tenant, 'usage_tracking')
      .where({ usage_id: usageId })
      .delete();

     if (deleteCount > 0) {
         console.log(`Successfully deleted usage record ${usageId}`);
     } else {
         // Should not happen if fetch succeeded, but log defensively
         console.warn(`Attempted to delete usage record ${usageId}, but it was not found (possibly deleted concurrently).`);
     }
    });

    if (result) {
      return result;
    }

    // Revalidate outside the transaction after commit
    revalidatePath('/msp/billing');
  } catch (error) {
    const expected = usageActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

export const getUsageRecords = withAuth(async (user, { tenant }, filter?: IUsageFilter): Promise<IUsageRecord[] | UsageActionError> => {
  try {
    const { knex } = await createTenantKnex();

    await assertMspResourcePermission(user, tenant, 'billing', 'read', 'Permission denied: billing read required', knex);
    const scope = await createClientScopeContext(knex, tenant, user);

    const facade = tenantDb(knex, tenant);
    let query = facade.table('usage_tracking')
      .select(
        'usage_tracking.*',
        'clients.client_name',
        'service_catalog.service_name'
      );
    facade.tenantJoin(query, 'clients', 'clients.client_id', 'usage_tracking.client_id');
    facade.tenantJoin(query, 'service_catalog', 'service_catalog.service_id', 'usage_tracking.service_id');
    (await scope.narrowing('client', 'clients')).apply(query);

    if (filter?.client_id) {
      query = query.where('usage_tracking.client_id', filter.client_id);
    }

    if (filter?.service_id) {
      query = query.where('usage_tracking.service_id', filter.service_id);
    }

    if (filter?.start_date) {
      query = query.where('usage_tracking.usage_date', '>=', filter.start_date);
    }

    if (filter?.end_date) {
      query = query.where('usage_tracking.usage_date', '<=', filter.end_date);
    }

    const records = await query.orderBy('usage_tracking.usage_date', 'desc') as unknown as IUsageRecord[];

    // Logos for the distinct clients on these rows only (one batched lookup).
    const clientIds = Array.from(new Set(records.map((record) => record.client_id).filter(Boolean)));
    if (clientIds.length === 0) return records;
    const logoUrls = await getClientLogoUrlsBatch(clientIds, tenant);
    return records.map((record) => ({ ...record, client_logo_url: logoUrls.get(record.client_id) ?? null }));
  } catch (error) {
    const expected = usageActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

export type EligibleContractLinesForUIResult = EligibleContractLineForUI[] | UsageActionError;

/**
 * Loads the eligible contract lines the Usage Tracking "Add Usage" dialog offers
 * for a (client, service). Authenticated + tenant-bound: the lib resolver never
 * reads tenant context itself, so without this wrapper a direct server-action
 * call 500s on "Tenant context not found".
 */
export const getEligibleContractLinesForUI = withAuth(
  async (
    user,
    { tenant },
    clientId: string,
    serviceId: string,
    effectiveDate?: string | Date,
  ): Promise<EligibleContractLinesForUIResult> => {
    try {
      const { knex } = await createTenantKnex();
      return await loadEligibleContractLinesForUI(user, knex, tenant, clientId, serviceId, effectiveDate);
    } catch (error) {
      const expected = usageActionErrorFrom(error);
      if (expected) return expected;
      throw error;
    }
  },
);
