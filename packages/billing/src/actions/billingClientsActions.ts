'use server';

import { RenewalAssignmentActivationRequiredError } from '@alga-psa/shared/billingClients/clientContracts';
import { projectClientForSubject, projectClientsForSubject } from '@alga-psa/auth/lib/clientBillingProjection';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import type { Knex } from 'knex';
import type { IClient, IClientContract } from '@alga-psa/types';
import { isMspPrincipalUserType } from '@alga-psa/types';
import {
  getAllClientsPaginated,
  getClientsWithBillingCycleRangePaginated,
  getClientById,
  getActiveClientContractsByClientIds,
  getClientContracts,
  getClientContractById,
  getDetailedClientContract,
  createClientContractAssignment,
  updateClientContractAssignment,
  activateClientContractAssignment,
  ContractAlreadyActiveScheduledError,
  checkAndReactivateExpiredContract,
  type ClientPaginationParams,
  type ClientContractAssignmentCreateInput,
  type PaginatedClientsResponse,
} from '@alga-psa/shared/billingClients';
import { withAuth } from '@alga-psa/auth';
import { withSerializableAuth } from './serializableAuth';
import { hasPermission } from '@alga-psa/auth/rbac';
import type { IUserWithRoles } from '@alga-psa/types';
import { getClientLogoUrl, getClientLogoUrlsBatch } from '@alga-psa/formatting/avatarUtils';
import { publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { buildContractCreatedPayload } from '@alga-psa/workflow-streams';
import { syncRecurringServicePeriodsForContract } from './recurringServicePeriodSync';
import { syncPrepaidBlockIssuancesForContract } from '../services/prepaidBlockIssuanceSync';
import { completeRenewalActivation, describeRenewalActivationRefusal } from '../services/renewalActivationService';
import { getClientLineBillingCycle } from '@alga-psa/shared/billingClients/clientCadenceLineFrequency';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import {
  actionError,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

export type BillingClientsActionError = ActionMessageError | ActionPermissionError;

function billingClientsActionErrorFrom(error: unknown): BillingClientsActionError | null {
  if (error instanceof RenewalAssignmentActivationRequiredError) {
    return actionError(error.message, 'msp/contracts:errors.renewals.activation.assignmentActivationRequired');
  }

  // "Set to Active" on a renewal draft completes the renewal; a refusal there is the
  // operator's to act on (adjust the draft's dates), so it is shown where they clicked.
  const activationRefusal = describeRenewalActivationRefusal(error);
  if (activationRefusal) {
    return actionError(activationRefusal.message, activationRefusal.translationKey, activationRefusal.params);
  }
  if (error instanceof ContractAlreadyActiveScheduledError) {
    return actionError(
      error.message,
      'msp/billing:errors.clientContract.alreadyActiveScheduled',
      { startDate: error.startDate },
    );
  }
  if (error instanceof Error) {
    if (error.message === CLIENT_CONTRACT_CLIENT_SCOPE_DENIED) {
      return permissionError(error.message, 'msp/billing:errors.clientContract.clientScopeDenied');
    }
    if (error.message.startsWith('Permission denied')) {
      return permissionError(error.message);
    }
    if (error.message.includes('System-managed default contracts are attribution-only')) {
      return actionError(error.message);
    }
    // LEVERAGE: pattern expected-action-error-matchers — same entry needed in contractWizardActionErrors and clients/clientContractActions
    if (error.message.includes('Mixed-currency contracts for the same client are not supported')) {
      return actionError(error.message);
    }
    if (/client contract.*not found/i.test(error.message) || /assignment.*not found/i.test(error.message)) {
      return actionError('Client contract assignment not found. It may have been updated or deleted. Please refresh and try again.', 'msp/billing:errors.clientContract.notFound');
    }
  }

  const dbError = error as { code?: string; column?: string };
  if (dbError?.code === '22P02') {
    return actionError('One of the selected client contract values is invalid. Please refresh and try again.', 'msp/billing:errors.clientContract.invalidValue');
  }
  if (dbError?.code === '23502') {
    return dbError.column
      ? actionError(
          `Missing required client contract field: ${dbError.column}.`,
          'msp/billing:errors.clientContract.missingFieldNamed',
          { field: dbError.column },
        )
      : actionError('Missing required client contract field.', 'msp/billing:errors.clientContract.missingField');
  }
  if (dbError?.code === '23503') {
    return actionError('The selected client, contract, or billing record no longer exists. Please refresh and try again.', 'msp/billing:errors.clientContract.referenceMissing');
  }
  if (dbError?.code === '23505') {
    return actionError('This client contract assignment already exists.', 'msp/billing:errors.clientContract.duplicate');
  }

  return null;
}

async function withBillingClientsActionErrors<T>(work: () => Promise<T>): Promise<T | BillingClientsActionError> {
  try {
    return await work();
  } catch (error) {
    const expected = billingClientsActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
}

function tenantScopedTable(
  conn: Knex | Knex.Transaction,
  tenant: string,
  table: string
): Knex.QueryBuilder {
  return tenantDb(conn, tenant).table(table);
}

async function attachClientLogos(clients: IClient[], tenant: string): Promise<IClient[]> {
  if (clients.length === 0) {
    return clients;
  }
  const clientIds = clients
    .map((client) => client.client_id)
    .filter((clientId): clientId is string => Boolean(clientId));
  const logoUrlsMap = await getClientLogoUrlsBatch(clientIds, tenant);
  return clients.map((client) => ({
    ...client,
    logoUrl: logoUrlsMap.get(client.client_id) ?? null,
  }));
}

async function assertClientContractAssignmentIsAuthorable(
  trx: Knex.Transaction,
  tenant: string,
  clientContractId: string,
): Promise<void> {
  const query = tenantScopedTable(trx, tenant, 'client_contracts as cc');
  tenantDb(trx, tenant).tenantJoin(query, 'contracts as c', 'cc.contract_id', 'c.contract_id');

  const row = await query
    .andWhere('cc.client_contract_id', clientContractId)
    .first('c.is_system_managed_default');

  if (row?.is_system_managed_default === true) {
    throw new Error(
      'System-managed default contracts are attribution-only; assignment lifecycle and date edits are disabled.',
    );
  }
}

/**
 * Refuses an assignment whose client the caller may not see (bundle-narrowed subjects only;
 * a tenant with no published bundle assignment is unnarrowed and never pays for this).
 * Thrown rather than returned so it travels the action's own error mapper, which turns it
 * into a translated permission error.
 */
// Not exported: this module is `'use server'`, where only async functions may be.
const CLIENT_CONTRACT_CLIENT_SCOPE_DENIED =
  'Permission denied: Cannot change contract assignments for this client';

function assertMspAssignmentActivation(user: IUserWithRoles, tenant: string): void {
  // Portal roles may hold client:update, and tenants without bundles have an
  // unrestricted client scope. Neither grants the MSP renewal handoff.
  if (user.tenant !== tenant || !isMspPrincipalUserType(user.user_type)) {
    throw new Error('Permission denied: Cannot activate client contract assignments');
  }
}

async function assertClientContractAssignmentInClientScope(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  clientContractId: string,
): Promise<void> {
  const row = await tenantScopedTable(trx, tenant, 'client_contracts')
    .where({ client_contract_id: clientContractId })
    .first('client_id');
  const clientId = typeof row?.client_id === 'string' ? row.client_id : null;
  if (!clientId) return;

  const clientScope = await createClientScopeContext(trx, tenant, user);
  if (!await clientScope.permits('client', clientId)) {
    throw new Error(CLIENT_CONTRACT_CLIENT_SCOPE_DENIED);
  }
}

async function requireClientReadPermission(user: IUserWithRoles): Promise<void> {
  if (!await hasPermission(user, 'client', 'read')) {
    throw new Error('Permission denied: Cannot read clients');
  }
}

export const getAllClientsPaginatedForBilling = withAuth(async (
  user,
  { tenant },
  params: ClientPaginationParams = {}
): Promise<PaginatedClientsResponse | BillingClientsActionError> => {
  return withBillingClientsActionErrors(async () => {
    await requireClientReadPermission(user);
  const { knex } = await createTenantKnex();
  const response = await getAllClientsPaginated(knex, tenant, params);
  return { ...response, clients: await projectClientsForSubject(user, await attachClientLogos(response.clients, tenant)) };
  });
});

export const getClientsWithBillingCycleRangePaginatedForBilling = withAuth(async (
  user,
  { tenant },
  params: ClientPaginationParams
): Promise<PaginatedClientsResponse | BillingClientsActionError> => {
  return withBillingClientsActionErrors(async () => {
    await requireClientReadPermission(user);
  const { knex } = await createTenantKnex();
  const response = await getClientsWithBillingCycleRangePaginated(knex, tenant, params);
  return { ...response, clients: await projectClientsForSubject(user, await attachClientLogos(response.clients, tenant)) };
  });
});

/** The client, plus the billing cycle a line of a contract on the named billing profile bills on. */
export type BillingClient = IClient & { line_billing_cycle?: string | null };

export const getClientByIdForBilling = withAuth(async (
  user,
  { tenant },
  clientId: string,
  contract?: { contractProfileId: string | null }
): Promise<BillingClient | null | BillingClientsActionError> => {
  return withBillingClientsActionErrors(async () => {
    await requireClientReadPermission(user);
  const { knex } = await createTenantKnex();
  const client = await getClientById(knex, tenant, clientId);
  if (!client) {
    return null;
  }
  // Resolve the uploaded logo so the client drawer (e.g. from a contract) shows
  // the real logo, not just initials.
  const logoUrl = await getClientLogoUrl(clientId, tenant);
  const projected = await projectClientForSubject(user, { ...client, logoUrl });
  // Without billing read access the projection drops the client's own cycle; this one is not told either.
  if (!contract || !projected.billing_cycle) return projected;
  return { ...projected, line_billing_cycle: await getClientLineBillingCycle(knex, tenant, clientId, contract) };
  });
});

/** Same by-id read for the draft adjustment loader, with auth rejection kept serializable. */
export const getClientByIdForBillingRecoverable = withSerializableAuth(getClientByIdForBilling);

export const getClientContractsForBilling = withAuth(async (
  user,
  { tenant },
  clientId: string
): Promise<IClientContract[] | BillingClientsActionError> => {
  return withBillingClientsActionErrors(async () => {
    await requireClientReadPermission(user);
  const { knex } = await createTenantKnex();
  return getClientContracts(knex, tenant, clientId);
  });
});

export const getClientContractByIdForBilling = withAuth(async (
  user,
  { tenant },
  clientContractId: string
): Promise<IClientContract | null | BillingClientsActionError> => {
  return withBillingClientsActionErrors(async () => {
    await requireClientReadPermission(user);
  const { knex } = await createTenantKnex();
  return getClientContractById(knex, tenant, clientContractId);
  });
});

export const getDetailedClientContractForBilling = withAuth(async (
  user,
  { tenant },
  clientContractId: string
): Promise<any | null | BillingClientsActionError> => {
  return withBillingClientsActionErrors(async () => {
    await requireClientReadPermission(user);
  const { knex } = await createTenantKnex();
  return getDetailedClientContract(knex, tenant, clientContractId);
  });
});

export const getActiveClientContractsByClientIdsForBilling = withAuth(async (
  user,
  { tenant },
  clientIds: string[]
): Promise<IClientContract[] | BillingClientsActionError> => {
  return withBillingClientsActionErrors(async () => {
    await requireClientReadPermission(user);
  const { knex } = await createTenantKnex();
  return getActiveClientContractsByClientIds(knex, tenant, clientIds);
  });
});

export const createClientContractForBilling = withAuth(async (
  user,
  { tenant },
  input: ClientContractAssignmentCreateInput
): Promise<IClientContract | BillingClientsActionError> => {
  return withBillingClientsActionErrors(async () => {
  if (!await hasPermission(user, 'client', 'create')) {
    throw new Error('Permission denied: Cannot create client contract assignments');
  }
  const { knex } = await createTenantKnex();

  return withTransaction(knex, async (trx: Knex.Transaction) => {
    const contract = await tenantScopedTable(trx, tenant, 'contracts')
      .where({ contract_id: input.contract_id })
      .first('is_system_managed_default');
    if (contract?.is_system_managed_default === true) {
      throw new Error(
        'System-managed default contracts are attribution-only; manual assignment authoring is disabled.',
      );
    }

    const created = await createClientContractAssignment(trx, tenant, input);
    if (created.is_active) {
      // LEVERAGE: pattern line-obligation-sync — prepaid block issuances follow the same line-obligation changes as recurring service periods
      await syncRecurringServicePeriodsForContract(trx, {
        tenant,
        contractId: created.contract_id,
        sourceRunPrefix: 'client_contract_assignment_create',
      });
      await syncPrepaidBlockIssuancesForContract(trx, tenant, created.contract_id);
    }
    return created;
  });
  });
});

export const updateClientContractForBilling = withAuth(async (
  user,
  { tenant },
  clientContractId: string,
  updateData: Partial<IClientContract>
): Promise<IClientContract | BillingClientsActionError> => {
  return withBillingClientsActionErrors(async () => {
  if (updateData.is_active === true) {
    assertMspAssignmentActivation(user, tenant);
  }
  if (!await hasPermission(user, 'client', 'update')) {
    throw new Error('Permission denied: Cannot update client contract assignments');
  }
  const { knex } = await createTenantKnex();

  const updated = await withTransaction(knex, async (trx: Knex.Transaction) => {
    await assertClientContractAssignmentIsAuthorable(trx, tenant, clientContractId);
    await assertClientContractAssignmentInClientScope(trx, tenant, user, clientContractId);
    const { is_active, ...fields } = updateData;
    let updatedAssignment = await updateClientContractAssignment(trx, tenant, clientContractId, {
      ...fields, ...(is_active === false ? { is_active: false } : {}),
    });
    if (is_active === true) {
      updatedAssignment = await activateClientContractAssignment(trx, tenant, clientContractId);
      await completeRenewalActivation(trx, tenant, {
        activatedContractId: updatedAssignment.contract_id,
        actorUserId: typeof user.user_id === 'string' ? user.user_id : null,
      });
    }
    // LEVERAGE: pattern line-obligation-sync — prepaid block issuances follow the same line-obligation changes as recurring service periods
    await syncRecurringServicePeriodsForContract(trx, {
      tenant,
      contractId: updatedAssignment.contract_id,
      sourceRunPrefix: 'client_contract_assignment_update',
    });
    await syncPrepaidBlockIssuancesForContract(trx, tenant, updatedAssignment.contract_id);
    return updatedAssignment;
  });

  await checkAndReactivateExpiredContract(knex, tenant, updated.contract_id);
  return updated;
  });
});

export const activateClientContractForBilling = withAuth(async (
  user,
  { tenant },
  clientContractId: string
): Promise<IClientContract | BillingClientsActionError> => {
  return withBillingClientsActionErrors(async () => {
  assertMspAssignmentActivation(user, tenant);
  if (!await hasPermission(user, 'client', 'update')) {
    throw new Error('Permission denied: Cannot update client contract assignments');
  }
  const { knex } = await createTenantKnex();

  const activated = await withTransaction(knex, async (trx: Knex.Transaction) => {
    await assertClientContractAssignmentIsAuthorable(trx, tenant, clientContractId);
    // Client-scope gate, as on the contract header update: activating a renewal draft here
    // re-owns the expiring term's prepaid blocks, truncates its term and re-materializes its
    // service periods for the owning client. A subject that may not see that client may not
    // do that to it.
    await assertClientContractAssignmentInClientScope(trx, tenant, user, clientContractId);
    const activatedAssignment = await activateClientContractAssignment(trx, tenant, clientContractId);
    // A renewal draft going live completes its renewal here: blocks re-owned, the expiring
    // term truncated to the day before this one starts, the work item closed.
    await completeRenewalActivation(trx, tenant, {
      activatedContractId: activatedAssignment.contract_id,
      actorUserId: typeof user.user_id === 'string' ? user.user_id : null,
    });
    // LEVERAGE: pattern line-obligation-sync — prepaid block issuances follow the same line-obligation changes as recurring service periods
    await syncRecurringServicePeriodsForContract(trx, {
      tenant,
      contractId: activatedAssignment.contract_id,
      sourceRunPrefix: 'client_contract_activate',
    });
    await syncPrepaidBlockIssuancesForContract(trx, tenant, activatedAssignment.contract_id);
    return activatedAssignment;
  });

  // Quote-converted contracts never emitted CONTRACT_CREATED, so activation is their first
  // chance to. The wizard's idempotency key shape dedupes the drafts it already announced.
  const occurredAt = new Date().toISOString();
  await publishWorkflowEvent({
    eventType: 'CONTRACT_CREATED',
    payload: buildContractCreatedPayload({
      contractId: activated.contract_id,
      clientId: activated.client_id,
      createdByUserId: user.user_id,
      createdAt: occurredAt,
      startDate: activated.start_date ?? undefined,
      endDate: activated.end_date ?? null,
      status: 'active',
    }),
    ctx: {
      tenantId: tenant,
      occurredAt,
      actor: user.user_id ? { actorType: 'USER' as const, actorUserId: user.user_id } : undefined,
    },
    idempotencyKey: `contract_created:${activated.contract_id}:${activated.client_id}`,
  });

  return activated;
  });
});
