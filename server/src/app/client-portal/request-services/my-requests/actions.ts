'use server';

import { withAuth, type AuthContext } from '@alga-psa/auth';
import { createTenantKnex, withTransaction } from '@alga-psa/db';
import type { IUserWithRoles } from '@alga-psa/types';
import { isClientUserType } from '@alga-psa/types';
import { createServiceRequestReadScope } from '@alga-psa/authorization/serviceRequestReadAuthorization';
import {
  listClientServiceRequestSubmissions,
  getClientServiceRequestSubmissionDetail,
  type ServiceRequestClientSubmissionListRow,
  type ServiceRequestClientSubmissionDetail,
} from '../../../../lib/service-requests';

export const listMyServiceRequestSubmissionsAction = withAuth(async (
  currentUser: IUserWithRoles,
  { tenant }: AuthContext
): Promise<ServiceRequestClientSubmissionListRow[]> => {
  if (!isClientUserType(currentUser.user_type)) {
    return [];
  }

  const { knex } = await createTenantKnex();
  return withTransaction(knex, async (trx) => {
    const readScope = await createServiceRequestReadScope(trx, tenant, currentUser);
    return listClientServiceRequestSubmissions(trx, tenant, readScope);
  });
});

export const getMyServiceRequestSubmissionDetailAction = withAuth(async (
  currentUser: IUserWithRoles,
  { tenant }: AuthContext,
  submissionId: string
): Promise<ServiceRequestClientSubmissionDetail | null> => {
  if (!isClientUserType(currentUser.user_type)) {
    return null;
  }

  const { knex } = await createTenantKnex();
  return withTransaction(knex, async (trx) => {
    const readScope = await createServiceRequestReadScope(trx, tenant, currentUser);
    return getClientServiceRequestSubmissionDetail(trx, tenant, readScope, submissionId);
  });
});
