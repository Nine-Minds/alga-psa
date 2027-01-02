import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { hasPermission } from '@alga-psa/authorization/rbac';
import { assertResourceOperationOpen } from '@alga-psa/authorization/recordCreateAuthorization';
import { authorizeProjectRecordAccess } from '@alga-psa/authorization/projectReadAuthorization';
import { authorizeTicketRecordAccess, TicketRecordNotFoundError, type TicketRecordRow } from '@alga-psa/authorization/ticketRecordAuthorization';
import { isMspPrincipalUserType, type IUserWithRoles } from '@alga-psa/types';

export async function hasMspMaterialPermission(
  user: IUserWithRoles,
  tenant: string,
  resource: 'project' | 'ticket' | 'billing',
  action: 'read' | 'update' | 'create' | 'delete',
  trx?: Knex.Transaction,
): Promise<boolean> {
  return isMspPrincipalUserType(user.user_type) && hasPermission({ ...user, tenant }, resource, action, trx);
}

/** Authorize the owning record in the transaction that reads or changes its materials. */
export async function authorizeMaterialParent(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  parentType: 'ticket' | 'project',
  parentId: string,
  action: 'read' | 'update',
) {
  if (!isMspPrincipalUserType(user.user_type)) {
    throw new Error('Permission denied: MSP material access required');
  }
  if (parentType === 'project') {
    await assertResourceOperationOpen(trx, { tenant, user, resourceType: 'project', operation: 'project_materials' }, 'projects');
    return authorizeProjectRecordAccess(trx, tenant, user, parentId, action);
  }
  // Keep the authorization decision and addMaterial's client derivation on the same parent version.
  const ticketRow = action === 'update'
    ? await tenantDb(trx, tenant).table<TicketRecordRow>('tickets').where({ ticket_id: parentId }).forUpdate().first()
    : undefined;
  return authorizeTicketRecordAccess({ trx, tenant, user, ticketId: parentId, action, ticketRow });
}

export class MaterialRecordAccessDeniedError extends Error {
  constructor() {
    super('Permission denied: Cannot access material');
    this.name = 'MaterialRecordAccessDeniedError';
  }
}

/** Missing, foreign-tenant and inaccessible material IDs share the same public result. */
export async function authorizeMaterialParentById(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  parentType: 'ticket' | 'project',
  materialId: string,
) {
  const parentColumn = `${parentType}_id`;
  const material = await tenantDb(trx, tenant).table(`${parentType}_materials`)
    .where({ [`${parentType}_material_id`]: materialId })
    .first(parentColumn);
  if (!material) throw new MaterialRecordAccessDeniedError();
  try {
    await authorizeMaterialParent(trx, tenant, user, parentType, material[parentColumn], 'update');
  } catch (error) {
    if (error instanceof TicketRecordNotFoundError ||
      (error instanceof Error && error.message.startsWith('Permission denied:'))) {
      throw new MaterialRecordAccessDeniedError();
    }
    throw error;
  }
}
