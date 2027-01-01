import type { Knex } from 'knex';
import { z } from 'zod';
import { remapProjectTaskStatuses } from '@alga-psa/shared/lib/projects/projectTaskWriteCore';
import { tenantDb } from '@alga-psa/db';
import { actionError } from '@alga-psa/ui/lib/errorHandling';
import ProjectModel, { statusMappingSemanticKey } from '../models/project';
import { assertProjectChildFieldsWritable } from './projectReadProjection';
import { getScopedProjectStatusMappings, type ProjectStatusMappingDetails } from './projectStatusMappingUtils';

const projectStatusChangesSchema = z.object({
  phaseScopes: z.array(z.object({ phaseId: z.string().uuid(), mode: z.enum(['custom', 'defaults']) })),
  orders: z.array(z.object({ phaseId: z.string().uuid().nullable(), mappingIds: z.array(z.string().uuid()).min(1) })),
});

export type ProjectStatusChanges = z.infer<typeof projectStatusChangesSchema>;

export const statusScopeWrites = [
  { resource: 'project_status_mappings', fields: ['project_status_mapping_id', 'tenant', 'project_id', 'phase_id', 'status_id', 'standard_status_id', 'is_standard', 'custom_name', 'display_order', 'is_visible', 'created_at', 'updated_at'] },
  { resource: 'project_tasks', fields: ['project_status_mapping_id'] },
];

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
  trx: Knex.Transaction, tenant: string, projectId: string, phaseId: string, userId: string,
): Promise<void> {
  const phaseMappings = await getScopedProjectStatusMappings(trx, tenant, projectId, phaseId);
  if (phaseMappings.length === 0) {
    return;
  }

  const defaultMappings = await getScopedProjectStatusMappings(trx, tenant, projectId);
  if (defaultMappings.length === 0) {
    throw new Error('Cannot remove phase statuses without project default statuses');
  }

  const replacements = new Map<string, string>();
  for (const phaseMapping of phaseMappings) {
    const replacement = resolveReplacementStatusMapping(phaseMapping, defaultMappings);
    if (!replacement) {
      throw new Error('Phase task status removal could not resolve a replacement status mapping.');
    }
    replacements.set(phaseMapping.project_status_mapping_id, replacement.project_status_mapping_id);
  }

  await remapProjectTaskStatuses(trx, tenant, { userId }, { phaseId }, replacements);
  await tenantDb(trx, tenant).table('project_status_mappings').where({ project_id: projectId, phase_id: phaseId }).del();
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
  userId: string, redactedFields: readonly string[],
): Promise<void> {
  const { phaseScopes, orders } = projectStatusChangesSchema.parse(changes);
  if (phaseScopes.length > 0) {
    for (const { resource, fields } of statusScopeWrites) {
      assertProjectChildFieldsWritable(redactedFields, resource, fields);
    }
  }
  if (orders.length > 0) {
    assertProjectChildFieldsWritable(redactedFields, 'project_status_mappings', ['display_order']);
  }
  for (const { phaseId, mode } of phaseScopes) {
    const phase = await tenantDb(trx, tenant).table('project_phases')
      .where({ project_id: projectId, phase_id: phaseId })
      .first('phase_id');
    if (!phase) throw new Error('Project phase not found');

    if (mode === 'custom') {
      await ProjectModel.copyProjectStatusMappingsToPhase(trx, tenant, projectId, phaseId, { userId });
    } else {
      await removePhaseStatusMappings(trx, tenant, projectId, phaseId, userId);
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
