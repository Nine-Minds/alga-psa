'use server';

import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { canReadMaterialCatalog, canReadProjectMaterialCatalog, type ProjectMaterialCatalogPicker } from '@alga-psa/authorization/catalogQuery';
import { createTenantKnex, withTransaction } from '@alga-psa/db';
import { assertResourceOperationOpen } from '@alga-psa/authorization/recordCreateAuthorization';
import type {
  IProjectMaterial,
  IServicePrice,
  AssetOwnership,
  ProjectMaterialBillingDestination,
} from '@alga-psa/types';
import type { Knex } from 'knex';
import {
  addMaterial,
  authorizeMaterialParent,
  authorizeMaterialParentById,
  hasMspMaterialPermission,
  deleteMaterial,
  listMaterials,
  MaterialRecordAccessDeniedError,
  MaterialValidationError,
  queryAvailableStockUnits,
  type MaterialStockUnitChoice,
  queryProjectCatalogPickerItems,
  queryServicePrices,
  updateProjectMaterialBilling,
} from '@alga-psa/inventory/lib';
import {
  InsufficientStockError,
  insufficientStockMessageFrom,
  stockConflictResultFrom,
} from '@alga-psa/inventory/lib/consume';
import type { StockConflictResult } from '@alga-psa/inventory/lib/stockConflict';
import {
  actionError,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

type ProjectMaterialActionError = ActionMessageError | ActionPermissionError;

function projectMaterialActionErrorFrom(
  error: unknown,
  includeStockCounts = false,
): ProjectMaterialActionError | null {
  if (error instanceof Error) {
    if (error.message.includes('Permission denied')) {
      return permissionError(error.message);
    }
    if (error instanceof InsufficientStockError) {
      return actionError(insufficientStockMessageFrom(error, { includeCounts: includeStockCounts }));
    }
    if (
      error instanceof MaterialValidationError ||
      error.message === 'Cannot delete a billed material.'
    ) {
      return actionError(error.message);
    }
  }

  const dbError = error as { code?: string; column?: string };
  if (dbError?.code === '23502') {
    return dbError.column
      ? actionError(
          `Missing required material field: ${dbError.column}.`,
          'projects:errors.material.missingFieldNamed',
          { field: dbError.column },
        )
      : actionError('Missing required material field.', 'projects:errors.material.missingField');
  }
  if (dbError?.code === '23503') {
    return actionError('The selected project, client, product, or stock unit is no longer valid. Please refresh and try again.', 'projects:errors.material.referenceMissing');
  }

  return null;
}

export interface CatalogPickerSearchOptions {
  search?: string;
  page?: number;
  limit?: number;
  is_active?: boolean;
  item_kinds?: Array<'service' | 'product'>;
  billing_methods?: Array<'fixed' | 'hourly' | 'usage' | 'per_unit'>;
}

export type CatalogPickerItem = ProjectMaterialCatalogPicker;

export interface ProjectMaterialBillingOption {
  schedule_entry_id: string;
  description: string;
  phase_name: string | null;
  status: string;
}

export const getProjectMaterialBillingOptions = withAuth(async (
  user,
  { tenant },
  projectId: string,
): Promise<{ project_currency: string | null; entries: ProjectMaterialBillingOption[] } | ProjectMaterialActionError> => {
  try {
    if (!await hasMspMaterialPermission(user, tenant, 'project', 'read')) {
      return permissionError('Permission denied: project read required', 'projects:errors.permissions.materialRead');
    }
    const { knex: db } = await createTenantKnex();
    return await withTransaction(db, async (trx) => {
      await authorizeMaterialParent(trx, tenant, user, 'project', projectId, 'read');
      const config = await trx('project_billing_configs')
        .where({ tenant, project_id: projectId })
        .first('config_id', 'currency');
      if (!config) return { project_currency: null, entries: [] };
      const entries = await trx('project_billing_schedule_entries as entry')
        .leftJoin('project_phases as phase', function joinPhase() {
          this.on('phase.tenant', '=', 'entry.tenant')
            .andOn('phase.phase_id', '=', 'entry.phase_id');
        })
        .where({ 'entry.tenant': tenant, 'entry.config_id': config.config_id })
        .whereNot('entry.status', 'canceled')
        .select(
          'entry.schedule_entry_id',
          'entry.description',
          'entry.status',
          'phase.phase_name',
        )
        .orderBy('entry.display_order', 'asc');
      return { project_currency: config.currency ?? null, entries };
    });
  } catch (error) {
    const expected = projectMaterialActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

export const searchServiceCatalogForPicker = withAuth(async (
  user,
  { tenant },
  options: CatalogPickerSearchOptions = {}
): Promise<{ items: CatalogPickerItem[]; totalCount: number }> => {
  const { knex: db } = await createTenantKnex();
  return withTransaction(db, async (trx: Knex.Transaction) => {
    await assertResourceOperationOpen(trx, { tenant, user, resourceType: 'project', operation: 'service_catalog' }, 'projects');
    if (!await canReadProjectMaterialCatalog(trx, tenant, user)) return { items: [], totalCount: 0 };
    return queryProjectCatalogPickerItems(trx, tenant, user, options);
  });
});

export const getServicePrices = withAuth(async (
  user,
  { tenant },
  serviceId: string
): Promise<IServicePrice[]> => {
  const { knex: db } = await createTenantKnex();
  return withTransaction(db, async (trx: Knex.Transaction) => {
    await assertResourceOperationOpen(trx, { tenant, user, resourceType: 'project', operation: 'service_catalog' }, 'projects');
    if (!await canReadProjectMaterialCatalog(trx, tenant, user)) return [];
    return queryServicePrices(trx, tenant, serviceId);
  });
});

export const listProjectMaterials = withAuth(async (
  user,
  { tenant },
  projectId: string
): Promise<IProjectMaterial[] | ProjectMaterialActionError> => {
  try {
    if (!await hasMspMaterialPermission(user, tenant, 'project', 'read')) {
      return permissionError('Permission denied: project read required', 'projects:errors.permissions.materialRead');
    }
    const { knex: db } = await createTenantKnex();
    return await withTransaction(db, async (trx) => {
      await authorizeMaterialParent(trx, tenant, user, 'project', projectId, 'read');
      return await listMaterials(trx, tenant, 'project', projectId, user) as IProjectMaterial[];
    });
  } catch (error) {
    const expected = projectMaterialActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

export const addProjectMaterial = withAuth(async (
  user,
  { tenant },
  input: {
    project_id: string;
    service_id: string;
    quantity: number;
    rate: number;
    currency_code: string;
    description?: string | null;
    unit_id?: string | null; // serialized: the picked stock unit to deliver
    /** Set only after the user confirmed a stockConflict result with overrideable=true. */
    allow_reserved_override?: boolean;
    /** Serialized: ownership for the created asset; omit to use the product default. */
    asset_ownership?: AssetOwnership | null;
    billing_destination?: ProjectMaterialBillingDestination;
    billing_schedule_entry_id?: string | null;
  }
): Promise<(IProjectMaterial & { warnings?: string[] }) | ProjectMaterialActionError | StockConflictResult> => {
  try {
    if (!await hasMspMaterialPermission(user, tenant, 'project', 'update')) {
      return permissionError('Permission denied: project update required', 'projects:errors.permissions.materialUpdate');
    }
    const { knex: db } = await createTenantKnex();
    // Asset-link problems are recorded by an after-commit hook that has run once withTransaction resolves.
    const assetWarnings: string[] = [];
    const material = await withTransaction(db, async (trx) => {
      await authorizeMaterialParent(trx, tenant, user, 'project', input.project_id, 'update');
      return await addMaterial(
        trx,
        tenant,
        { ...input, parent_type: 'project', parent_id: input.project_id },
        (user as any)?.user_id ?? null,
        { assetWarnings },
      ) as IProjectMaterial;
    });
    return assetWarnings.length ? { ...material, warnings: assetWarnings } : material;
  } catch (error) {
    // Stock-level refusals travel as a structured, serializable result so the dialog can
    // show the refusal or the override prompt (thrown messages do not cross the boundary).
    // LEVERAGE: pattern stock-conflict-action-mapping — the stockConflictResultFrom -> actionErrorFrom sequence repeats in tickets, projects and billing add actions.
    if (error instanceof InsufficientStockError) {
      const includeCounts = await hasPermission(user, 'inventory', 'read');
      const conflict = stockConflictResultFrom(error, { includeCounts });
      if (conflict) return conflict;
      return actionError(insufficientStockMessageFrom(error, { includeCounts }));
    }
    // Without inventory:read there are no units to pick, so "select a unit" would be a dead end.
    if (error instanceof MaterialValidationError && error.path === 'unit_id' && !input.unit_id
      && !await hasPermission(user, 'inventory', 'read')) {
      return actionError(
        'This product is tracked by serial number. Adding it requires inventory read permission so you can choose a unit.',
        'projects:errors.material.serialUnitNeedsInventory',
      );
    }
    const expected = projectMaterialActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

export const updateProjectMaterial = withAuth(async (
  user,
  { tenant },
  projectMaterialId: string,
  input: {
    rate: number;
    billing_destination: ProjectMaterialBillingDestination;
    billing_schedule_entry_id?: string | null;
  },
): Promise<IProjectMaterial | ProjectMaterialActionError> => {
  try {
    if (!await hasMspMaterialPermission(user, tenant, 'project', 'update')) {
      return permissionError('Permission denied: project update required', 'projects:errors.permissions.materialUpdate');
    }
    const { knex: db } = await createTenantKnex();
    return await withTransaction(db, async (trx) => {
      await authorizeMaterialParentById(trx, tenant, user, 'project', projectMaterialId);
      return await updateProjectMaterialBilling(trx, tenant, projectMaterialId, input) as IProjectMaterial;
    });
  } catch (error) {
    const expected = projectMaterialActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

/** In-stock serialized units available to pick when adding a serialized product as a material. */
export const listAvailableStockUnitsForMaterial = withAuth(async (
  user,
  { tenant },
  serviceId: string
): Promise<MaterialStockUnitChoice[]> => {
  const { knex: db } = await createTenantKnex();
  return withTransaction(db, async (trx: Knex.Transaction) => {
    await assertResourceOperationOpen(trx, { tenant, user, resourceType: 'project', operation: 'service_catalog' }, 'projects');
    if (!await canReadMaterialCatalog(trx, tenant, user)) return [];
    return queryAvailableStockUnits(trx, tenant, serviceId);
  });
});

export const deleteProjectMaterial = withAuth(async (
  user,
  { tenant },
  projectMaterialId: string
): Promise<void | ProjectMaterialActionError> => {
  try {
    if (!await hasMspMaterialPermission(user, tenant, 'project', 'update')) {
      return permissionError('Permission denied: project update required', 'projects:errors.permissions.materialUpdate');
    }
    const { knex: db } = await createTenantKnex();
    return await withTransaction(db, async (trx) => {
      await authorizeMaterialParentById(trx, tenant, user, 'project', projectMaterialId);
      if (!await deleteMaterial(trx, tenant, 'project', projectMaterialId, (user as any)?.user_id ?? null)) throw new MaterialRecordAccessDeniedError();
    });
  } catch (error) {
    const expected = projectMaterialActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});
