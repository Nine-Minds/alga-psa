'use server';

import { lockTenantBilling } from '../lib/billing/billingMutationLock';
import type { Knex } from 'knex';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { assertMspResourcePermission, MspPermissionError } from '@alga-psa/authorization/rbac';
import { scopedBillingClientQuery } from '@alga-psa/shared/billingClients/billingClientAuthorization';
import { listPaymentTerms } from '@alga-psa/shared/billingClients/tenantPaymentTerms';
import { assertOwnedActiveBillingProfile } from '@alga-psa/shared/billingClients/billingProfileOwnership';
import { resolveInvoiceBillingTerms } from '../lib/billing/invoiceDueDate';
import { createTenantKnex, resolveTenantToday, tenantDb, withTransaction } from '@alga-psa/db';
import { withAuth, hasPermission } from '@alga-psa/auth';
import { withSerializableAuth } from './serializableAuth';
import { permissionError, type ActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import {
  listClientBillingProfiles,
  type ClientBillingProfileRow,
} from '@alga-psa/shared/billingClients/billingProfiles';

/**
 * Billing-profile reads and assignment for the billing surfaces (F044, F045).
 *
 * The list is a thin wrapper over the shared model, not a re-implementation:
 * the D6 invisibility rule keys off `profiles.length > 1`, and a second
 * implementation of that list would eventually disagree with the first about
 * whether a client is segmented.
 */

// Re-exported with an explicit `from` clause, not as a bare `export type { X }`
// over the local import binding: in a 'use server' file the latter is enumerated
// as an action export and emitted as registerServerReference(ClientBillingProfileRow),
// which throws ReferenceError at module evaluation once the type is erased.
export type { ClientBillingProfileRow } from '@alga-psa/shared/billingClients/billingProfiles';

async function assertBillingUpdate(user: any): Promise<void> {
  if (!(await hasPermission(user, 'billing', 'update'))) {
    throw new Error('Permission denied: Cannot assign billing profiles');
  }
}

async function assertBillingRead(user: any): Promise<void> {
  if (!(await hasPermission(user, 'billing', 'read'))) {
    throw new Error('Permission denied: Cannot read billing profiles');
  }
}

export const getClientBillingProfilesForBilling = withSerializableAuth(withAuth(async (
  user,
  { tenant },
  clientId: string,
): Promise<ClientBillingProfileRow[] | ActionPermissionError> => {
  if (!(await hasPermission(user, 'billing', 'read'))) {
    return permissionError('Permission denied: Cannot read billing profiles', 'msp/billing:errors.permissions.billingRead');
  }
  const { knex } = await createTenantKnex();
  return withTransaction(knex, async (trx: Knex.Transaction) =>
    listClientBillingProfiles(trx, tenant, clientId));
}));

/**
 * Assign a contract to a billing profile — step 3 of the resolution chain.
 * A contract assignment beats the work item, so this is what makes the
 * multi-site and shared-site customer shapes bill correctly.
 */
export const assignContractBillingProfile = withAuth(async (
  user,
  { tenant },
  input: { clientContractId: string; billingProfileId: string | null },
): Promise<{ success: true }> => {
  await assertBillingUpdate(user);
  const { knex } = await createTenantKnex();
  await withTransaction(knex, async (trx: Knex.Transaction) => {
    const db = tenantDb(trx, tenant);
    if (input.billingProfileId) {
      const contract = await db
        .table('client_contracts')
        .where({ client_contract_id: input.clientContractId })
        .first('client_id');
      const profile = await db
        .table('client_billing_profiles')
        .where({ billing_profile_id: input.billingProfileId })
        .first('client_id');
      if (!contract || !profile || contract.client_id !== profile.client_id) {
        throw new Error('That billing profile belongs to a different client.');
      }
    }
    await db
      .table('client_contracts')
      .where({ client_contract_id: input.clientContractId })
      .update({ billing_profile_id: input.billingProfileId, updated_at: knex.fn.now() });
  });
  return { success: true };
});

/**
 * Assign a contract line to a billing profile — step 2, the most specific
 * contract-side step. A line assignment overrides its contract's.
 */
export const assignContractLineBillingProfile = withAuth(async (
  user,
  { tenant },
  input: { contractLineId: string; billingProfileId: string | null },
): Promise<{ success: true }> => {
  await assertBillingUpdate(user);
  const { knex } = await createTenantKnex();
  await withTransaction(knex, async (trx: Knex.Transaction) => {
    await lockTenantBilling(trx, tenant);
    const db = tenantDb(trx, tenant);
    if (input.billingProfileId) {
      const query = db.table('contract_lines');
      db.tenantJoin(query, 'client_contracts', 'client_contracts.contract_id', 'contract_lines.contract_id');
      const owner = await query
        .where({ 'contract_lines.contract_line_id': input.contractLineId })
        .first('client_contracts.client_id');
      const profile = await db
        .table('client_billing_profiles')
        .where({ billing_profile_id: input.billingProfileId })
        .first('client_id');
      if (!owner || !profile || owner.client_id !== profile.client_id) {
        throw new Error('That billing profile belongs to a different client.');
      }
    }
    await db
      .table('contract_lines')
      .where({ contract_line_id: input.contractLineId })
      .update({ billing_profile_id: input.billingProfileId, updated_at: knex.fn.now() });
  });
  return { success: true };
});

/**
 * A project's billing profile — the work-item step of the chain for time logged
 * against project tasks, and for project milestone/deposit charges, which have
 * no contract line behind them at all (F048).
 */
export const getProjectBillingProfileId = withAuth(async (
  user,
  { tenant },
  projectId: string,
): Promise<{ clientId: string | null; billingProfileId: string | null }> => {
  await assertBillingRead(user);
  const { knex } = await createTenantKnex();
  const row = await tenantDb(knex, tenant)
    .table('projects')
    .where({ project_id: projectId })
    .first('client_id', 'billing_profile_id');
  return {
    clientId: (row?.client_id as string | null) ?? null,
    billingProfileId: (row?.billing_profile_id as string | null) ?? null,
  };
});

export const assignProjectBillingProfile = withAuth(async (
  user,
  { tenant },
  input: { projectId: string; billingProfileId: string | null },
): Promise<{ success: true }> => {
  const { knex } = await createTenantKnex();
  await withTransaction(knex, async (trx: Knex.Transaction) => {
    await assertMspResourcePermission(user, tenant, 'billing', 'update', 'Permission denied: billing update required', trx, false);
    const db = tenantDb(trx, tenant);
    const project = await db
      .table('projects')
      .where({ project_id: input.projectId })
      .forUpdate()
      .first('client_id');
    if (!project) throw new Error('Project not found');
    if (!project.client_id) throw new MspPermissionError('Permission denied: this project has no client.');
    const client = await scopedBillingClientQuery(trx, tenant, user, project.client_id, 'update');
    if (!await client.row.first('client_id')) {
      throw new MspPermissionError('Permission denied: you do not have access to this client’s billing.');
    }
    if (input.billingProfileId !== null) {
      await assertOwnedActiveBillingProfile(trx, tenant, project.client_id, input.billingProfileId);
    }
    await db
      .table('projects')
      .where({ project_id: input.projectId })
      .update({ billing_profile_id: input.billingProfileId, updated_at: knex.fn.now() });
  });
  return { success: true };
});

export const getInvoiceTermChoices = withAuth(async (user, { tenant }, clientId: string, profileId?: string | null) => {
  await assertBillingRead(user);
  const { knex } = await createTenantKnex();
  return withTransaction(knex, async (trx: Knex.Transaction) => {
    const scope = await createClientScopeContext(trx, tenant, user);
    if (!await scope.permits('client', clientId)) return null;
    if (profileId && !await tenantDb(trx, tenant).table('client_billing_profiles')
      .where({ client_id: clientId, billing_profile_id: profileId }).first('billing_profile_id')) return null;
    const date = (await resolveTenantToday(trx, tenant)).toString();
    const inherited = await resolveInvoiceBillingTerms(trx, tenant, clientId, date, profileId);
    return { date, inherited: inherited.term, catalog: await listPaymentTerms(trx, tenant) };
  });
});
