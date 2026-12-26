import { hasPermission } from '@alga-psa/auth';
import { tenantDb } from '@alga-psa/db';
import type { IUser } from '@alga-psa/types';
import type { Knex } from 'knex';
import { authorizeTicketRecordAccess } from '@alga-psa/authorization/ticketRecordAuthorization';
import { createProjectReadAuthorizer } from '@alga-psa/authorization/projectReadAuthorization';
import { assertAuthorizedAssociationTarget } from '@shared/lib/documentAssociationTargetAuthorization';

export type AssociationEntityType =
  | 'client' | 'contact' | 'asset' | 'project_task' | 'ticket' | 'contract' | 'opportunity' | 'product';

type Policy = {
  permission: [string, 'create' | 'update'];
  table: string;
  idColumn: string;
  recordCheck?: (trx: Knex | Knex.Transaction, tenant: string, user: IUser, id: string) => Promise<void>;
};

export const ASSOCIATION_POLICY: Record<AssociationEntityType, Policy> = {
  client: { permission: ['client', 'update'], table: 'clients', idColumn: 'client_id' },
  contact: { permission: ['contact', 'update'], table: 'contacts', idColumn: 'contact_name_id' },
  asset: { permission: ['asset', 'update'], table: 'assets', idColumn: 'asset_id' },
  project_task: {
    permission: ['project', 'update'], table: 'project_tasks', idColumn: 'task_id',
    recordCheck: async (trx, tenant, user, id) => {
      const taskQuery = tenantDb(trx, tenant).table('project_tasks as pt');
      tenantDb(trx, tenant).tenantJoin(taskQuery, 'project_phases as pp', 'pt.phase_id', 'pp.phase_id');
      tenantDb(trx, tenant).tenantJoin(taskQuery, 'projects as p', 'pp.project_id', 'p.project_id');
      const project = await taskQuery.where('pt.task_id', id)
        .first('p.project_id', 'p.assigned_to', 'p.client_id');
      if (!project?.project_id) throw new EntityAssociationDenied();
      const allowed = await createProjectReadAuthorizer(trx, tenant, user as Parameters<typeof createProjectReadAuthorizer>[2], 'update');
      if (!await allowed(project)) throw new EntityAssociationDenied();
    },
  },
  ticket: {
    permission: ['ticket', 'update'], table: 'tickets', idColumn: 'ticket_id',
    recordCheck: async (trx, tenant, user, id) => { await authorizeTicketRecordAccess({ trx, tenant, user: user as Parameters<typeof authorizeTicketRecordAccess>[0]['user'], ticketId: id, action: 'update' }); },
  },
  contract: { permission: ['billing', 'update'], table: 'contracts', idColumn: 'contract_id' },
  opportunity: { permission: ['opportunity', 'update'], table: 'opportunities', idColumn: 'opportunity_id' },
  product: {
    permission: ['service', 'update'], table: 'service_catalog', idColumn: 'service_id',
    recordCheck: async (trx, tenant, _user, id) => {
      const product = await tenantDb(trx, tenant).table('service_catalog')
        .where({ service_id: id, item_kind: 'product' }).first('service_id');
      if (!product) throw new EntityAssociationDenied();
    },
  },
};

export class EntityAssociationDenied extends Error {
  readonly permissionError: string;
  readonly messageKey: string;
  constructor() {
    super('Permission denied: Cannot associate documents');
    this.name = 'EntityAssociationDenied';
    this.permissionError = this.message;
    this.messageKey = 'documents:errors.permissions.associate';
  }
}

/**
 * Throws `EntityAssociationDenied` unless `user` may attach a document to the target. Permission to create
 * documents never substitutes for this: the shared target check also requires the record to be inside the
 * user's scope (a portal user's own client). Needs a transaction because the product check locks its row.
 */
export async function assertEntityAssociationAllowed(
  trx: Knex.Transaction,
  tenant: string,
  user: IUser,
  entityType: AssociationEntityType,
  entityId: string,
): Promise<void> {
  const policy = ASSOCIATION_POLICY[entityType];
  if (!policy) throw new EntityAssociationDenied();
  if (!await hasEntityAssociationPermission(user, entityType, trx)) {
    throw new EntityAssociationDenied();
  }
  const target = await tenantDb(trx, tenant).table(policy.table).where(policy.idColumn, entityId).first(policy.idColumn);
  if (!target) throw new EntityAssociationDenied();
  if (policy.recordCheck) await policy.recordCheck(trx, tenant, user, entityId);
  if (!await assertAuthorizedAssociationTarget(trx, tenant, user, entityType, entityId, 'update')) {
    throw new EntityAssociationDenied();
  }
}

export async function hasEntityAssociationPermission(
  user: IUser,
  entityType: AssociationEntityType,
  conn?: Knex | Knex.Transaction,
): Promise<boolean> {
  const policy = ASSOCIATION_POLICY[entityType];
  return policy ? hasPermission(user, policy.permission[0], policy.permission[1], conn as Knex | undefined) : false;
}
