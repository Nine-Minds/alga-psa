/**
 * What a project deletion writes to. Both deletion paths, the server action and REST, lock and authorize from here.
 * Not a server action: keep it out of 'use server' files.
 */
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { resolveProjectDeletionEffects } from './projectDeletionFootprint';

/** The other projects that own a task joined by a dependency to one of these tasks. */
export async function resolveExternalDependencyProjectIds(
  trx: Knex.Transaction,
  tenant: string,
  taskIds: readonly string[],
): Promise<string[]> {
  if (taskIds.length === 0) return [];
  const dependencies = await tenantDb(trx, tenant).table('project_task_dependencies')
    .where(function () {
      this.whereIn('predecessor_task_id', taskIds).orWhereIn('successor_task_id', taskIds);
    })
    .select<{ predecessor_task_id: string; successor_task_id: string }[]>(
      'predecessor_task_id', 'successor_task_id',
    );
  const deletingTaskIds = new Set(taskIds);
  const externalTaskIds = Array.from(new Set(dependencies.flatMap((dependency) => [
    dependency.predecessor_task_id,
    dependency.successor_task_id,
  ]).filter((taskId) => !deletingTaskIds.has(taskId))));
  if (externalTaskIds.length === 0) return [];

  const rows = await tenantDb(trx, tenant).table('project_tasks as pt')
    .join('project_phases as ph', function () {
      this.on('ph.phase_id', '=', 'pt.phase_id').andOn('ph.tenant', '=', 'pt.tenant');
    })
    .whereIn('pt.task_id', externalTaskIds)
    .select<{ project_id: string }[]>('ph.project_id');
  return Array.from(new Set(rows.map((row) => row.project_id)));
}

/** The rows a project deletion starts from and every project it writes to. */
export async function resolveProjectDeletionScope(trx: Knex.Transaction, tenantId: string, projectId: string) {
    const phaseIds = await tenantDb(trx, tenantId).table('project_phases')
        .where({ project_id: projectId })
        .pluck('phase_id') as string[];
    const taskIds = phaseIds.length > 0
        ? await tenantDb(trx, tenantId).table('project_tasks')
            .whereIn('phase_id', phaseIds)
            .pluck('task_id') as string[]
        : [];
    const externalDependencyProjectIds = await resolveExternalDependencyProjectIds(trx, tenantId, taskIds);
    const effects = await resolveProjectDeletionEffects(trx, tenantId, [
        { table: 'projects', keyColumn: 'project_id', ids: [projectId], projectId },
        { table: 'project_phases', keyColumn: 'phase_id', ids: phaseIds, projectId },
        { table: 'project_tasks', keyColumn: 'task_id', ids: taskIds, projectId },
    ]);
    const projectIds = [projectId, ...externalDependencyProjectIds, ...effects.flatMap((effect) => effect.projectIds)];
    return { phaseIds, taskIds, externalDependencyProjectIds, effects, projectIds };
}
