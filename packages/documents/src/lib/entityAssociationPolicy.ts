import { hasPermission } from '@alga-psa/auth';
import { tenantDb } from '@alga-psa/db';
import type { IUser } from '@alga-psa/types';
import type { Knex } from 'knex';
import { authorizeTicketRecordAccess } from '@alga-psa/tickets/lib/ticketRecordAuthorization';
import { createProjectReadAuthorizer } from '@alga-psa/projects/lib/projectReadAuthorization';

export type AssociationEntityType =
  | 'client' | 'contact' | 'asset' | 'project_task' | 'ticket' | 'contract' | 'opportunity';

type Policy = {
  permission: [string, 'create' | 'update'];
  table: string;
  idColumn: string;
  recordCheck?: (trx: Knex | Knex.Transaction, tenant: string, user: IUser, id: string) => Promise<void>;
  /** Permission plus tenant scoping are the available checks; no mutation record authorizer exists. */
  limitation?: string;
};

export const ASSOCIATION_POLICY: Record<AssociationEntityType, Policy> = {
  client: { permission: ['client', 'update'], table: 'clients', idColumn: 'client_id', limitation: 'No separate client record mutation authorizer exists.' },
  contact: { permission: ['contact', 'update'], table: 'contacts', idColumn: 'contact_name_id', limitation: 'No separate contact record mutation authorizer exists.' },
  asset: { permission: ['asset', 'update'], table: 'assets', idColumn: 'asset_id', limitation: 'No separate asset record mutation authorizer exists.' },
  project_task: {
    permission: ['project', 'update'], table: 'project_tasks', idColumn: 'task_id',
    recordCheck: async (trx, tenant, user, id) => {
      const task = await tenantDb(trx, tenant).table('project_tasks').where({ task_id: id }).first('project_id');
      if (!task?.project_id) throw new EntityAssociationDenied();
      const project = await tenantDb(trx, tenant).table('projects').where({ project_id: task.project_id }).first('project_id', 'assigned_to', 'client_id');
      if (!project) throw new EntityAssociationDenied();
      const allowed = await createProjectReadAuthorizer(trx, tenant, user as Parameters<typeof createProjectReadAuthorizer>[2], 'update');
      if (!await allowed(project)) throw new EntityAssociationDenied();
    },
  },
  ticket: {
    permission: ['ticket', 'update'], table: 'tickets', idColumn: 'ticket_id',
    recordCheck: async (trx, tenant, user, id) => { await authorizeTicketRecordAccess({ trx, tenant, user: user as Parameters<typeof authorizeTicketRecordAccess>[0]['user'], ticketId: id, action: 'update' }); },
  },
  contract: { permission: ['billing', 'update'], table: 'contracts', idColumn: 'contract_id', limitation: 'No separate contract record mutation authorizer exists.' },
  opportunity: { permission: ['opportunity', 'update'], table: 'opportunities', idColumn: 'opportunity_id', limitation: 'No separate opportunity record mutation authorizer exists.' },
};

export class EntityAssociationDenied extends Error {
  readonly permissionError: string;
  constructor() {
    super('Permission denied: Cannot associate documents');
    this.name = 'EntityAssociationDenied';
    this.permissionError = this.message;
  }
}

export async function assertEntityAssociationAllowed(
  trx: Knex | Knex.Transaction,
  tenant: string,
  user: IUser,
  entityType: AssociationEntityType,
  entityId: string,
): Promise<void> {
  const policy = ASSOCIATION_POLICY[entityType];
  if (!policy) throw new EntityAssociationDenied();
  if (!await hasPermission(user, policy.permission[0], policy.permission[1], trx as Knex)) {
    throw new EntityAssociationDenied();
  }
  const target = await tenantDb(trx, tenant).table(policy.table).where(policy.idColumn, entityId).first(policy.idColumn);
  if (!target) throw new EntityAssociationDenied();
  if (policy.recordCheck) await policy.recordCheck(trx, tenant, user, entityId);
}
