import { tenantDb, withTransaction } from '@alga-psa/db';
import { assertCoManagedOperationalWrite } from '@alga-psa/licensing/lifecycle';
import { resolveSlaPolicy } from '@alga-psa/shared/lib/sla/slaPolicyResolver';
import type { Knex } from 'knex';
import { CoManagedPolicyError, withCoManagedSponsorPolicy, type CoManagedPolicyTarget } from './policy';
import { isCoManagedUuid, type CoManagedSessionActor } from './sharedWorkIdentity';

export interface CoManagedSlaPriorityMapping { customerPriorityId: string; mspPriorityId: string }
export interface CoManagedSlaPolicyScreen {
  canWrite: boolean;
  /** Name of the MSP policy that will govern new obligations; null when none is configured. */
  policyName: string | null;
  customerPriorities: { priority_id: string; priority_name: string }[];
  mspPriorities: { priority_id: string; priority_name: string }[];
  mappings: CoManagedSlaPriorityMapping[];
}
const MAX_MAPPINGS = 200;

/** Mapping is the MSP's own configuration: only the sponsor reads or writes it, and only for a relationship the
 * sponsor-relationship primitive admits (read: co_management read or manage on its record; write: manage). The
 * authorization, its locks and the read or write all happen in one transaction. */
export async function readCoManagedSlaPolicyScreen(db: Knex, actor: CoManagedSessionActor, target: CoManagedPolicyTarget): Promise<CoManagedSlaPolicyScreen> {
  return withCoManagedSponsorPolicy(db, actor, target, false, async ({ trx, relationship, lifecycle, canManage }) => {
    const owner = tenantDb(trx, actor.tenant), customer = tenantDb(trx, target.customerTenant);
    const policy = await resolveSlaPolicy(trx, actor.tenant, relationship.sponsor_client_id, relationship.escalation_board_id);
    return {
      canWrite: canManage && lifecycle.canWrite, policyName: policy?.policy_name ?? null,
      customerPriorities: await customer.table('priorities').where('item_type', 'ticket').orderBy('order_number').select('priority_id', 'priority_name'),
      mspPriorities: await owner.table('priorities').where('item_type', 'ticket').orderBy('order_number').select('priority_id', 'priority_name'),
      mappings: (await owner.table('co_managed_sla_priority_mappings').where({ customer_tenant: target.customerTenant, relationship_id: target.relationshipId })
        .select('customer_priority_id', 'msp_priority_id')).map((row: any) => ({ customerPriorityId: row.customer_priority_id, mspPriorityId: row.msp_priority_id })),
    };
  });
}

/** Replaces the whole mapping set for one relationship. Open obligations snapshot their target at
 * start, so a change here only affects obligations started afterwards. */
export async function replaceCoManagedSlaPriorityMappings(db: Knex, actor: CoManagedSessionActor, target: CoManagedPolicyTarget,
  mappings: readonly CoManagedSlaPriorityMapping[]): Promise<void> {
  await withTransaction(db, async outer => {
    // Lifecycle admission first (entitlement -> sponsor -> relationship -> customer), then the policy lock and the
    // sponsor-relationship `manage` decision in the same transaction, held through the delete and insert below. Input is
    // validated only after that authorization.
    await assertCoManagedOperationalWrite(outer, target.customerTenant);
    await withCoManagedSponsorPolicy(outer, actor, target, true, async ({ trx }) => {
      if (!Array.isArray(mappings) || mappings.length > MAX_MAPPINGS) throw new CoManagedPolicyError('INVALID_POLICY');
      const desired = new Map<string, string>();
      for (const row of mappings) {
        if (!row || !isCoManagedUuid(row.customerPriorityId) || !isCoManagedUuid(row.mspPriorityId) || desired.has(row.customerPriorityId.toLowerCase())) {
          throw new CoManagedPolicyError('INVALID_POLICY');
        }
        desired.set(row.customerPriorityId.toLowerCase(), row.mspPriorityId.toLowerCase());
      }
      const owner = tenantDb(trx, actor.tenant), customer = tenantDb(trx, target.customerTenant);
      const ids = [...desired.keys()], mspIds = [...new Set(desired.values())];
      // Both ends must be real ticket priorities in their owning workspace.
      if (ids.length && (await customer.table('priorities').where('item_type', 'ticket').whereIn('priority_id', ids).forShare().pluck('priority_id')).length !== ids.length) {
        throw new CoManagedPolicyError('RESOURCE_NOT_FOUND');
      }
      if (mspIds.length && (await owner.table('priorities').where('item_type', 'ticket').whereIn('priority_id', mspIds).forShare().pluck('priority_id')).length !== mspIds.length) {
        throw new CoManagedPolicyError('RESOURCE_NOT_FOUND');
      }
      const scope = { customer_tenant: target.customerTenant, relationship_id: target.relationshipId };
      // write-admission: exempt — co-managed SLA mapping state; admitted above by assertCoManagedOperationalWrite in this same transaction (delete + insert below)
      await owner.table('co_managed_sla_priority_mappings').where(scope).delete();
      if (desired.size) await owner.table('co_managed_sla_priority_mappings').insert([...desired].map(([customer_priority_id, msp_priority_id]) =>
        ({ tenant: actor.tenant, ...scope, customer_priority_id, msp_priority_id })));
    });
  });
}
