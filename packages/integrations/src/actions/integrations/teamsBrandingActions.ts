'use server';

import { withAuth } from '@alga-psa/auth/withAuth';
import { getTeamsAvailability } from '../../lib/teamsAvailability';

type EeTeamsBrandingActions =
  typeof import('@alga-psa/ee-microsoft-teams/lib/actions/integrations/teamsBrandingActions');
export type TeamsBrandingSettingsResponse = Awaited<ReturnType<EeTeamsBrandingActions['getTeamsBrandingSettingsImpl']>>;
export type TeamsBrandingIconPreviewResponse = Awaited<ReturnType<EeTeamsBrandingActions['previewTeamsBrandingIconImpl']>>;

async function unavailableMessage(tenant: string, userId: string): Promise<string | null> {
  const availability = await getTeamsAvailability({ tenantId: tenant, userId });
  return availability.enabled === false ? availability.message : null;
}

function loadEeTeamsBrandingActions(): Promise<EeTeamsBrandingActions> {
  return import('@alga-psa/ee-microsoft-teams/lib/actions/integrations/teamsBrandingActions');
}

export const getTeamsBrandingSettings = withAuth(async (
  user,
  { tenant }
): Promise<TeamsBrandingSettingsResponse> => {
  const error = await unavailableMessage(tenant, user.user_id);
  if (error) return { success: false, error };
  return (await loadEeTeamsBrandingActions()).getTeamsBrandingSettingsImpl(user, { tenant });
});

export const previewTeamsBrandingIcon = withAuth(async (
  user,
  { tenant },
  formData: FormData
): Promise<TeamsBrandingIconPreviewResponse> => {
  const error = await unavailableMessage(tenant, user.user_id);
  if (error) return { success: false, error };
  return (await loadEeTeamsBrandingActions()).previewTeamsBrandingIconImpl(user, { tenant }, formData);
});

export const saveTeamsBrandingSettings = withAuth(async (
  user,
  { tenant },
  formData: FormData
): Promise<TeamsBrandingSettingsResponse> => {
  const error = await unavailableMessage(tenant, user.user_id);
  if (error) return { success: false, error };
  return (await loadEeTeamsBrandingActions()).saveTeamsBrandingSettingsImpl(user, { tenant }, formData);
});
