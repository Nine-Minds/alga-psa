/**
 * Row locks shared by project writers. Every writer takes them in one order: projects, then phases, then
 * tasks, then child rows, sorted by ID within each level. A relationship read before the project lock is
 * only a hint; it has to be read again under the lock before anything is written from it.
 */
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import ProjectTaskModel from '../models/projectTask';

export type TaskOwner = { taskId: string; phaseId: string; projectId: string };

/** Lowercased, distinct and sorted, so callers that received IDs in any case or order lock alike. */
export function sortedIds(ids: readonly string[]): string[] {
  return [...new Set(ids.map((id) => id.toLowerCase()))].sort();
}

export async function lockProjects(trx: Knex.Transaction, tenant: string, projectIds: readonly string[]): Promise<void> {
  for (const projectId of sortedIds(projectIds)) {
    await tenantDb(trx, tenant).table('projects').where({ project_id: projectId }).forUpdate().first('project_id');
  }
}

/** Call after authorizing every owning project, before taking task locks. */
export async function lockTaskPhases(
  trx: Knex.Transaction,
  tenant: string,
  phases: readonly { phaseId: string; projectId: string }[],
): Promise<void> {
  for (const { phaseId, projectId } of [...phases].sort((a, b) => a.phaseId.localeCompare(b.phaseId))) {
    const phase = await tenantDb(trx, tenant).table('project_phases')
      .where({ phase_id: phaseId, project_id: projectId })
      .forUpdate().first('phase_id');
    if (!phase) throw new Error('Project phase not found');
  }
}

export async function lockTaskInPhase(trx: Knex.Transaction, tenant: string, taskId: string, phaseId: string) {
  const task = await ProjectTaskModel.getTaskById(trx, tenant, taskId, true, phaseId);
  if (!task || task.phase_id !== phaseId) throw new Error('Task not found');
  return task;
}

/** Locks every owner's phase, then every task, after the owning projects are locked. */
export async function lockTaskOwners(trx: Knex.Transaction, tenant: string, owners: readonly TaskOwner[]): Promise<void> {
  await lockTaskPhases(trx, tenant, owners);
  for (const owner of [...owners].sort((a, b) => a.taskId.localeCompare(b.taskId))) {
    await lockTaskInPhase(trx, tenant, owner.taskId, owner.phaseId);
  }
}
