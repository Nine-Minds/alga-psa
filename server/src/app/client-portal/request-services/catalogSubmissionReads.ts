import { withAuth, type AuthContext } from '@alga-psa/auth';
import { createTenantKnex, withTransaction } from '@alga-psa/db';
import type { IUserWithRoles } from '@alga-psa/types';
import { isClientUserType } from '@alga-psa/types';
import { createServiceRequestReadScope } from '@alga-psa/authorization/serviceRequestReadAuthorization';
import {
  getClientServiceRequestSubmissionSuccessMessage,
  listClientServiceRequestSubmissions,
  type ServiceRequestClientSubmissionListRow,
} from '../../../lib/service-requests';

/** Both catalog reads use one authenticated visibility context and request cache. */
export const readMyCatalogSubmissions = withAuth(async (
  currentUser: IUserWithRoles,
  { tenant }: AuthContext,
  limit: number,
  submissionId?: string | null,
): Promise<{ recentSubmissions: ServiceRequestClientSubmissionListRow[]; successMessage: string | null }> => {
  if (!isClientUserType(currentUser.user_type)) {
    return { recentSubmissions: [], successMessage: null };
  }

  const { knex } = await createTenantKnex();
  return withTransaction(knex, async (trx) => {
    const readScope = await createServiceRequestReadScope(trx, tenant, currentUser);
    const submissions = await listClientServiceRequestSubmissions(trx, tenant, readScope);
    // Authorize the submitted ID independently of the recent-list limit.
    const successMessage = submissionId
      ? await getClientServiceRequestSubmissionSuccessMessage(trx, tenant, readScope, submissionId)
      : null;
    return { recentSubmissions: submissions.slice(0, Math.max(1, limit)), successMessage };
  });
});
