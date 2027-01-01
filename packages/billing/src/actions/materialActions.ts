'use server';

import type { Knex } from 'knex';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { ITicketMaterial, IProjectMaterial, type IUserWithRoles, type TicketMaterialBillingMode, type AssetOwnership } from '@alga-psa/types';
import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { authorizeTicketRecordAccess } from '@alga-psa/authorization/ticketRecordAuthorization';
import { createProjectReadAuthorizer } from '@alga-psa/authorization/projectReadAuthorization';
import { addMaterial, deleteMaterial, listMaterials } from '@alga-psa/inventory/lib';
import { stockConflictResultFrom } from '@alga-psa/inventory/lib/consume';
import type { StockConflictResult } from '@alga-psa/inventory/lib/stockConflict';
import {
  actionError,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

export type MaterialActionError = ActionMessageError | ActionPermissionError;

function materialActionErrorFrom(error: unknown): MaterialActionError | null {
  if (error instanceof Error) {
    if (error.message.startsWith('Permission denied') || error.message === 'user is not logged in') {
      return permissionError(error.message);
    }
    if (
      error.name === 'MaterialValidationError' ||
      error.name === 'InsufficientStockError' ||
      error.message === 'Cannot delete a billed material.'
    ) {
      return actionError(error.message);
    }
  }

  const dbError = error as { code?: string; column?: string };
  if (dbError?.code === '22P02') {
    return actionError('One of the selected material values is invalid. Please refresh and try again.', 'msp/billing:errors.material.invalidValue');
  }
  if (dbError?.code === '23502') {
    return dbError.column
      ? actionError(
          `Missing required material field: ${dbError.column}.`,
          'msp/billing:errors.material.missingFieldNamed',
          { field: dbError.column },
        )
      : actionError('Missing required material field.', 'msp/billing:errors.material.missingField');
  }
  if (dbError?.code === '23503') {
    return actionError('One of the selected material records is no longer valid. Please refresh and try again.', 'msp/billing:errors.material.recordInvalid');
  }
  if (dbError?.code === '23505') {
    return actionError('This material record already exists.', 'msp/billing:errors.material.duplicate');
  }
  if (dbError?.code === '23514') {
    return actionError('One of the material values is not allowed. Please review the form and try again.', 'msp/billing:errors.material.notAllowed');
  }

  return null;
}

async function withMaterialActionErrors<T>(work: () => Promise<T>): Promise<T | MaterialActionError> {
  try {
    return await work();
  } catch (error) {
    const expected = materialActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
}

export const listTicketMaterials = withAuth(async (user, { tenant }, ticketId: string): Promise<ITicketMaterial[] | MaterialActionError> => {
  return withMaterialActionErrors(async () => {
  if (!await hasPermission(user, 'billing', 'read')) {
    throw new Error('Permission denied: billing read required');
  }
  const { knex: db } = await createTenantKnex();
  return await withTransaction(db, async (trx: Knex.Transaction) => {
    // Material rows belong to the ticket (and carry the delivered asset's ownership): the caller must be
    // allowed to read the ticket record, not just hold billing:read.
    await authorizeTicketRecordAccess({ trx, tenant, user: user as IUserWithRoles, ticketId, action: 'read' });
    return (await listMaterials(trx, tenant, 'ticket', ticketId)) as ITicketMaterial[];
  });
  });
});

export const addTicketMaterial = withAuth(async (user, { tenant }, input: {
  ticket_id: string;
  client_id: string;
  service_id: string;
  quantity: number;
  rate: number; // cents
  currency_code: string;
  description?: string | null;
  unit_id?: string | null; // serialized: the picked stock unit to deliver
  billing_mode?: TicketMaterialBillingMode;
  contract_id?: string | null;
  allow_reserved_override?: boolean;
  /** Serialized: ownership for the created asset; omit to use the product default. */
  asset_ownership?: AssetOwnership | null;
}): Promise<(ITicketMaterial & { warnings?: string[] }) | MaterialActionError | StockConflictResult> => {
  return withMaterialActionErrors(async () => {
  if (!await hasPermission(user, 'billing', 'create')) {
    throw new Error('Permission denied: billing create required');
  }
  const { knex: db } = await createTenantKnex();
  try {
    // Hooks have flushed by the time addMaterial resolves on a root connection; surface asset-link problems.
    const assetWarnings: string[] = [];
    const material = (await addMaterial(
      db,
      tenant,
      { ...input, parent_type: 'ticket', parent_id: input.ticket_id },
      (user as any)?.user_id ?? null,
      { assetWarnings },
    )) as ITicketMaterial;
    return assetWarnings.length ? { ...material, warnings: assetWarnings } : material;
  } catch (error) {
    // Stock-level refusals return a structured result (overrideable flag + quantities).
    const conflict = stockConflictResultFrom(error);
    if (conflict) return conflict;
    throw error;
  }
  });
});

export const deleteTicketMaterial = withAuth(async (user, { tenant }, ticketMaterialId: string): Promise<void | MaterialActionError> => {
  return withMaterialActionErrors(async () => {
  if (!await hasPermission(user, 'billing', 'delete')) {
    throw new Error('Permission denied: billing delete required');
  }
  const { knex: db } = await createTenantKnex();
  await deleteMaterial(db, tenant, 'ticket', ticketMaterialId, (user as any)?.user_id ?? null);
  });
});

/** The record-level read decision on the project that owns the material rows. */
async function assertMaterialProjectReadable(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  projectId: string | undefined,
): Promise<void> {
  const project = projectId
    ? await tenantDb(trx, tenant).table('projects')
      .where({ project_id: projectId })
      .first('project_id', 'client_id', 'assigned_to')
    : undefined;
  if (!project) throw new Error('Permission denied: Cannot read project');
  const authorize = await createProjectReadAuthorizer(trx, tenant, user, 'read');
  if (!(await authorize(project))) throw new Error('Permission denied: Cannot read project');
}

export const listProjectMaterials = withAuth(async (user, { tenant }, projectId: string): Promise<IProjectMaterial[] | MaterialActionError> => {
  return withMaterialActionErrors(async () => {
  if (!await hasPermission(user, 'billing', 'read')) {
    throw new Error('Permission denied: billing read required');
  }
  const { knex: db } = await createTenantKnex();
  return await withTransaction(db, async (trx: Knex.Transaction) => {
    // Same record-level decision as the projects package's listProjectMaterials.
    await assertMaterialProjectReadable(trx, tenant, user as IUserWithRoles, projectId);
    return (await listMaterials(trx, tenant, 'project', projectId)) as IProjectMaterial[];
  });
  });
});

export const addProjectMaterial = withAuth(async (user, { tenant }, input: {
  project_id: string;
  client_id: string;
  service_id: string;
  quantity: number;
  rate: number; // cents
  currency_code: string;
  description?: string | null;
  unit_id?: string | null; // serialized: the picked stock unit to deliver
  allow_reserved_override?: boolean;
  /** Serialized: ownership for the created asset; omit to use the product default. */
  asset_ownership?: AssetOwnership | null;
}): Promise<(IProjectMaterial & { warnings?: string[] }) | MaterialActionError | StockConflictResult> => {
  return withMaterialActionErrors(async () => {
  if (!await hasPermission(user, 'billing', 'create')) {
    throw new Error('Permission denied: billing create required');
  }
  const { knex: db } = await createTenantKnex();
  try {
    // Hooks have flushed by the time addMaterial resolves on a root connection; surface asset-link problems.
    const assetWarnings: string[] = [];
    const material = await withTransaction(db, async (trx: Knex.Transaction) => {
      await assertMaterialProjectReadable(trx, tenant, user as IUserWithRoles, input.project_id);
      return (await addMaterial(
        trx,
        tenant,
        { ...input, parent_type: 'project', parent_id: input.project_id },
        (user as any)?.user_id ?? null,
        { assetWarnings },
      )) as IProjectMaterial;
    });
    return assetWarnings.length ? { ...material, warnings: assetWarnings } : material;
  } catch (error) {
    // Stock-level refusals return a structured result (overrideable flag + quantities).
    const conflict = stockConflictResultFrom(error);
    if (conflict) return conflict;
    throw error;
  }
  });
});

export const deleteProjectMaterial = withAuth(async (user, { tenant }, projectMaterialId: string): Promise<void | MaterialActionError> => {
  return withMaterialActionErrors(async () => {
  if (!await hasPermission(user, 'billing', 'delete')) {
    throw new Error('Permission denied: billing delete required');
  }
  const { knex: db } = await createTenantKnex();
  await withTransaction(db, async (trx: Knex.Transaction) => {
    const row = await tenantDb(trx, tenant).table('project_materials')
      .where({ project_material_id: projectMaterialId })
      .first('project_id');
    await assertMaterialProjectReadable(trx, tenant, user as IUserWithRoles, row?.project_id);
    await deleteMaterial(trx, tenant, 'project', projectMaterialId, (user as any)?.user_id ?? null);
  });
  });
});
