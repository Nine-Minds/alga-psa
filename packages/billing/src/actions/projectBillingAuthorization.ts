import { authorizeProjectRecordAccess } from '@alga-psa/authorization/projectReadAuthorization';
import type { IProject, IUserWithRoles } from '@alga-psa/types';
import type { Knex } from 'knex';

/**
 * Authorize record-level project access on the caller's connection/transaction
 * and map denials to the caller's not-found message so inaccessible and missing
 * records return the same error.
 */
export async function requireProjectRecordAccess(
  connection: Knex | Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  projectId: string,
  action: 'read' | 'update',
  notFoundMessage = 'Project not found',
): Promise<IProject> {
  try {
    return await authorizeProjectRecordAccess(connection, tenant, user, projectId, action);
  } catch (error) {
    if (error instanceof Error && error.message === 'Permission denied: Cannot access project') {
      throw new Error(notFoundMessage);
    }
    throw error;
  }
}

/** Authorize read access to a project and map denials to a uniform not-found error. */
export async function requireReadableProject(
  connection: Knex | Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  projectId: string,
  notFoundMessage = 'Project not found',
): Promise<IProject> {
  return requireProjectRecordAccess(connection, tenant, user, projectId, 'read', notFoundMessage);
}
