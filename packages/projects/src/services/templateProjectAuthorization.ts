import type { Knex } from 'knex';
import type { IUser } from '@alga-psa/types';
import ProjectModel from '../models/project';
import { assertProjectCreateAllowed, assertProjectCreateFieldsAllowed } from '../lib/projectReadAuthorization';
import { submittedProjectFields } from '../lib/projectCreateSubmittedFields';

export interface TemplateProjectAuthorization {
  user: IUser;
  apiKeyId?: string | null;
  /** The `project:create` grant as the calling surface decides it: session RBAC, or an API key's. */
  hasCreatePermission: boolean;
  /** What the new row will be decided on, chosen or not. */
  candidate: { client_id: string; assigned_to?: string };
  /** Only what the caller chose. Values taken from the template or filled in by the server are not submitted. */
  chosen: {
    project_name?: string;
    client_id?: string;
    assigned_to?: string;
    start_date?: string;
    status_id?: string;
  };
}

/** The checks every creation from a template makes, before anything is written. */
export async function assertTemplateProjectCreateAllowed(
  trx: Knex.Transaction,
  tenant: string,
  { user, apiKeyId, hasCreatePermission, candidate, chosen }: TemplateProjectAuthorization,
): Promise<void> {
  if (!hasCreatePermission) throw new Error('Permission denied: Cannot create project');
  await assertProjectCreateAllowed(trx, tenant, { ...user, ...(apiKeyId ? { apiKeyId } : {}) }, candidate);
  const [defaultStatus] = await ProjectModel.getStatusesByType(trx, tenant, 'project');
  const { status_id, ...fields } = chosen;
  await assertProjectCreateFieldsAllowed(
    trx,
    tenant,
    user,
    candidate,
    submittedProjectFields({ ...fields, status: status_id }, { status: defaultStatus?.status_id }),
    apiKeyId,
  );
}
