import { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { PROJECT_TASK_STATUS_ALIASES, type IProjectStatusMapping } from '@alga-psa/types';
import { coManagedColumnHidden } from '@alga-psa/co-managed/projectFieldMask';
import { isCoManagedReadFieldHidden } from '@alga-psa/co-managed/sharedWorkRedaction';

export type ProjectStatusMappingDetails = IProjectStatusMapping & {
  status_name: string;
  name: string;
  is_closed: boolean;
};

export async function getScopedProjectStatusMappings(
  trx: Knex.Transaction,
  tenant: string,
  projectId: string,
  phaseId?: string | null
): Promise<ProjectStatusMappingDetails[]> {
  const db = tenantDb(trx, tenant);
  const query = db
    .table('project_status_mappings as psm')
    .where({ 'psm.project_id': projectId })
    .select(
      'psm.*',
      trx.raw('COALESCE(psm.custom_name, s.name, ss.name, psm.project_status_mapping_id::text) as status_name'),
      trx.raw('COALESCE(psm.custom_name, s.name, ss.name, psm.project_status_mapping_id::text) as name'),
      trx.raw('COALESCE(s.is_closed, ss.is_closed, false) as is_closed')
    );
  db.tenantJoin(query, 'standard_statuses as ss', 'psm.standard_status_id', 'ss.standard_status_id', { type: 'left' });
  db.tenantJoin(query, 'statuses as s', 'psm.status_id', 's.status_id', { type: 'left' });

  if (phaseId) {
    query.andWhere('psm.phase_id', phaseId);
  } else {
    query.whereNull('psm.phase_id');
  }

  const rows = await query.orderBy('psm.display_order');
  return rows as unknown as ProjectStatusMappingDetails[];
}

export function projectStatusesHidden(redactedFields: readonly string[]): boolean {
  if (isCoManagedReadFieldHidden(redactedFields, PROJECT_TASK_STATUS_ALIASES)) return true;
  const fieldsByTable: Record<string, string[]> = {
    project_status_mappings: [
      // Picker rows expose the same identifier as mapping_id; either alias hides status rows.
      'project_status_mapping_id', 'mapping_id', 'project_id', 'phase_id', 'status_id', 'standard_status_id',
      'is_standard', 'custom_name', 'display_order', 'is_visible', 'status_name', 'name', 'is_closed',
    ],
    statuses: [
      'status_id', 'board_id', 'name', 'status_type', 'item_type', 'is_closed', 'is_default', 'order_number',
      'created_by', 'standard_status_id', 'is_custom', 'created_at', 'updated_at', 'color', 'icon', 'portal_selectable',
    ],
    standard_statuses: ['standard_status_id', 'name', 'item_type', 'display_order', 'is_closed', 'is_default'],
  };
  return Object.entries(fieldsByTable).some(([table, fields]) => fields.some((field) =>
    coManagedColumnHidden(redactedFields, table, field)
  ));
}
