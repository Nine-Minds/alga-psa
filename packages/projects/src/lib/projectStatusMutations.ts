import type { Knex } from 'knex';
import { z } from 'zod';
import { tenantDb } from '@alga-psa/db';
import { actionError } from '@alga-psa/ui/lib/errorHandling';
import ProjectModel, { statusMappingSemanticKey } from '../models/project';
import { getScopedProjectStatusMappings, type ProjectStatusMappingDetails } from './projectStatusMappingUtils';

const projectStatusChangesSchema = z.object({
  phaseScopes: z.array(z.object({ phaseId: z.string().uuid(), mode: z.enum(['custom', 'defaults']) })),
  orders: z.array(z.object({ phaseId: z.string().uuid().nullable(), mappingIds: z.array(z.string().uuid()).min(1) })),
});

export type ProjectStatusChanges = z.infer<typeof projectStatusChangesSchema>;

function resolveReplacementStatusMapping(
  sourceMapping: ProjectStatusMappingDetails,
  targetMappings: ProjectStatusMappingDetails[]
): ProjectStatusMappingDetails | null {
  const sourceKey = statusMappingSemanticKey(sourceMapping);
  if (sourceKey) {
    const matches = targetMappings.filter(mapping => statusMappingSemanticKey(mapping) === sourceKey);
    const original = matches.find(mapping => mapping.display_order === sourceMapping.display_order && mapping.custom_name === sourceMapping.custom_name)
      ?? matches.find(mapping => mapping.display_order === sourceMapping.display_order)
      ?? matches.find(mapping => mapping.custom_name === sourceMapping.custom_name)
      ?? matches[0];
    if (original) return original;
  }
  // A phase-only status has no corresponding default; retain the established
  // name/closed-state fallback for that case.
  const sourceName = sourceMapping.name ?? sourceMapping.status_name ?? null;

  if (sourceName) {
    const sameNameTarget = targetMappings.find((mapping) => {
      const targetName = mapping.name ?? mapping.status_name ?? null;
      return targetName === sourceName;
    });

    if (sameNameTarget) {
      return sameNameTarget;
    }
  }

  const sameClosedStateTarget = targetMappings.find(
    (mapping) => Boolean(mapping.is_closed) === Boolean(sourceMapping.is_closed)
  );

  return sameClosedStateTarget ?? targetMappings[0] ?? null;
}

export async function removePhaseStatusMappings(
  trx: Knex.Transaction, tenant: string, projectId: string, phaseId: string,
): Promise<void> {
  const phaseMappings = await getScopedProjectStatusMappings(trx, tenant, projectId, phaseId);
  if (phaseMappings.length === 0) {
    return;
  }

  const defaultMappings = await getScopedProjectStatusMappings(trx, tenant, projectId);
  if (defaultMappings.length === 0) {
    throw new Error('Cannot remove phase statuses without project default statuses');
  }

  const updatesByReplacement = new Map<string, string[]>();
  for (const phaseMapping of phaseMappings) {
    const replacementMapping = resolveReplacementStatusMapping(phaseMapping, defaultMappings);
    if (!replacementMapping) {
      throw new Error('Phase task status removal could not resolve a replacement status mapping.');
    }

    const oldIds = updatesByReplacement.get(replacementMapping.project_status_mapping_id) ?? [];
    oldIds.push(phaseMapping.project_status_mapping_id);
    updatesByReplacement.set(replacementMapping.project_status_mapping_id, oldIds);
  }

  const db = tenantDb(trx, tenant);
  for (const [replacementId, oldIds] of updatesByReplacement) {
    await db.table('project_tasks')
      .where({ phase_id: phaseId })
      .whereIn('project_status_mapping_id', oldIds)
      .update({ project_status_mapping_id: replacementId });
  }

  await db.table('project_status_mappings').where({ project_id: projectId, phase_id: phaseId }).del();
}

export async function reorderProjectStatusMappings(
  trx: Knex.Transaction,
  tenant: string,
  projectId: string,
  statusOrder: { mapping_id: string; display_order: number }[],
  phaseId?: string | null,
): Promise<number> {
  const db = tenantDb(trx, tenant);
  let updated = 0;
  for (const { mapping_id, display_order } of statusOrder) {
    const query = db.table('project_status_mappings').where({
      project_status_mapping_id: mapping_id,
      project_id: projectId,
    });
    if (phaseId) {
      query.andWhere('phase_id', phaseId);
    } else {
      query.whereNull('phase_id');
    }
    updated += await query.update({ display_order });
  }
  return updated;
}

/** The caller authorizes and locks the project in the same transaction. */
export async function applyProjectStatusChanges(
  trx: Knex.Transaction, tenant: string, projectId: string, changes: ProjectStatusChanges,
): Promise<void> {
  const { phaseScopes, orders } = projectStatusChangesSchema.parse(changes);
  for (const { phaseId, mode } of phaseScopes) {
    if (mode === 'custom') {
      await ProjectModel.copyProjectStatusMappingsToPhase(trx, tenant, projectId, phaseId);
    } else {
      const phase = await tenantDb(trx, tenant).table('project_phases')
        .where({ project_id: projectId, phase_id: phaseId })
        .first('phase_id');
      if (!phase) {
        throw new Error('Project phase not found');
      }
      await removePhaseStatusMappings(trx, tenant, projectId, phaseId);
    }
  }

  for (const { phaseId, mappingIds } of orders) {
    const statusOrder = mappingIds.map((id, index) => ({ mapping_id: id, display_order: index + 1 }));
    const updated = await reorderProjectStatusMappings(trx, tenant, projectId, statusOrder, phaseId);
    if (updated !== statusOrder.length) {
      throw actionError(
        'One of the selected project statuses no longer exists. Please refresh and try again.',
        'projects:errors.status.referenceMissing',
      );
    }
  }
}
