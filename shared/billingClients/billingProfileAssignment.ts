import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { lockTenantBilling } from './billingMutationLock';
import { withProfileCadenceSync } from './billingProfileCadenceSync';
import { CLIENT_BILLING_PROFILES_TABLE } from './billingProfiles';

/**
 * Pointing a record at a billing profile. The profile decides which invoice a
 * charge lands on, so every writer checks the same thing: the profile belongs
 * to the client that owns the record, and it is not archived.
 */

export type BillingProfileAssignmentCode = 'recordNotFound' | 'otherClient' | 'archived' | 'noOwningClient';

const ASSIGNMENT_MESSAGES: Record<BillingProfileAssignmentCode, string> = {
  recordNotFound: 'That record or billing profile no longer exists.',
  otherClient: 'That billing profile belongs to a different client.',
  archived: 'That billing profile is archived.',
  noOwningClient: "A billing profile cannot be assigned: this line is not on a client's contract.",
};

export class BillingProfileAssignmentError extends Error {
  constructor(readonly code: BillingProfileAssignmentCode) {
    super(ASSIGNMENT_MESSAGES[code]);
    this.name = 'BillingProfileAssignmentError';
  }
}

/** The profile is the client's own and active. Locked, so it cannot be archived or deleted meanwhile. */
export async function assertAssignableBillingProfile(
  trx: Knex.Transaction,
  tenant: string,
  clientId: string,
  billingProfileId: string,
): Promise<void> {
  const profile = await tenantDb(trx, tenant)
    .table(CLIENT_BILLING_PROFILES_TABLE)
    .where({ billing_profile_id: billingProfileId })
    .forShare()
    .first('client_id', 'is_active');
  if (!profile) throw new BillingProfileAssignmentError('recordNotFound');
  if (profile.client_id !== clientId) throw new BillingProfileAssignmentError('otherClient');
  if (!profile.is_active) throw new BillingProfileAssignmentError('archived');
}

/** The client whose contract the line is on; null for a line on no client's contract. */
export async function resolveContractLineOwnerClientId(
  trx: Knex.Transaction,
  tenant: string,
  contractLineId: string,
): Promise<string | null> {
  const db = tenantDb(trx, tenant);
  const query = db.table('contract_lines as cl');
  db.tenantJoin(query, 'contracts as c', 'cl.contract_id', 'c.contract_id', { type: 'left' });
  db.tenantJoin(query, 'client_contracts as cc', 'cl.contract_id', 'cc.contract_id', { type: 'left' });
  const row = await query
    .where({ 'cl.contract_line_id': contractLineId })
    .first('c.owner_client_id', 'cc.client_id');
  return row?.owner_client_id ?? row?.client_id ?? null;
}

/**
 * Assign a contract line to a billing profile, or clear the assignment with
 * null: the line then follows its contract's profile, and after that the
 * client's default. A value that is already stored is left alone, so a line on
 * a since-archived profile can still be saved.
 */
export async function setContractLineBillingProfile(
  trx: Knex.Transaction,
  tenant: string,
  input: { contractLineId: string; billingProfileId: string | null },
): Promise<void> {
  await lockTenantBilling(trx, tenant);
  const lines = () => tenantDb(trx, tenant)
    .table('contract_lines')
    .where({ contract_line_id: input.contractLineId });

  const line = await lines().first('billing_profile_id');
  if (!line) throw new BillingProfileAssignmentError(input.billingProfileId ? 'noOwningClient' : 'recordNotFound');
  if ((line.billing_profile_id ?? null) === input.billingProfileId) return;

  const clientId = await resolveContractLineOwnerClientId(trx, tenant, input.contractLineId);
  if (input.billingProfileId) {
    if (!clientId) throw new BillingProfileAssignmentError('noOwningClient');
    await assertAssignableBillingProfile(trx, tenant, clientId, input.billingProfileId);
  }
  const write = () => lines().update({ billing_profile_id: input.billingProfileId, updated_at: trx.fn.now() });
  await (clientId ? withProfileCadenceSync(trx, tenant, clientId, write) : write());
}
