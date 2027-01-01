'use server';

import { withAuth } from '@alga-psa/auth/withAuth';
import { getTeamsAvailability } from '../../lib/teamsAvailability';
import type { TeamsAppPackageStatusResponse } from './teamsContracts';

// The package has one builder, in the EE Teams package: the download route and
// the settings page must agree on what is in it.
export const getTeamsAppPackageStatus = withAuth(async (
  user,
  { tenant }
): Promise<TeamsAppPackageStatusResponse> => {
  const availability = await getTeamsAvailability({ tenantId: tenant, userId: (user as any)?.user_id });
  if (availability.enabled === false) {
    return { success: false, error: availability.message };
  }

  const { getTeamsAppPackageStatusImpl } = await import(
    '@alga-psa/ee-microsoft-teams/lib/actions/integrations/teamsPackageActions'
  );
  return getTeamsAppPackageStatusImpl(user, { tenant });
});
