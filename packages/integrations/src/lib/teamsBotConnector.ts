import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import { tenantDb } from '@alga-psa/db';
import { resolveDeploymentCapabilities } from '@alga-psa/shared/core/deploymentProfile';
import type { TeamsBotCredentialSourceMode } from '../actions/integrations/teamsContracts';

/**
 * Mirrors resolveBotCredentials() in the EE bot connector. Kept here, free of
 * any EE import, so the shared (CE-safe) callers — the Teams settings status
 * and the shell integration-health banner — report "configured" by exactly the
 * rules the runtime applies.
 *
 * Lives outside the 'use server' actions module so both callers read the same
 * condition; a 'use server' file may only export async functions.
 */

export interface TeamsBotConnectorStatus {
  configured: boolean;
  /** Where this deployment may read the credentials from. */
  source: TeamsBotCredentialSourceMode;
}

function normalize(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export function teamsBotCredentialSource(): TeamsBotCredentialSourceMode {
  return resolveDeploymentCapabilities().teamsBot.credentialSource;
}

/** All three variables or nothing; one or two of them count as unset. */
export function isBotConnectorConfiguredFromEnv(): boolean {
  return Boolean(
    normalize(process.env.TEAMS_BOT_APP_ID)
    && normalize(process.env.TEAMS_BOT_APP_TENANT_ID)
    && normalize(process.env.TEAMS_BOT_APP_PASSWORD)
  );
}

/**
 * Can the selected Microsoft profile supply bot credentials for this tenant?
 * Any install status except `not_configured` is accepted, matching the rule the
 * EE resolver applies to the runtime, so the banner clears as soon as a usable
 * profile is selected. (Only the EE setup-validation action looks past
 * `not_configured`, to check the profile before Teams is activated; nothing
 * here reports on that state.)
 */
async function isConfiguredFromSelectedProfile(knex: any, tenant: string): Promise<boolean> {
  const db = tenantDb(knex, tenant);
  const integration = await db.table('teams_integrations').first();
  const selectedProfileId = normalize(integration?.selected_profile_id);
  if (!integration || normalize(integration.install_status) === 'not_configured' || !selectedProfileId) {
    return false;
  }

  const profile = await db
    .table('microsoft_profiles')
    .where({ profile_id: selectedProfileId })
    .first();
  if (!profile || profile.is_archived) {
    return false;
  }

  const secretRef = normalize(profile.client_secret_ref);
  if (!normalize(profile.client_id) || !normalize(profile.tenant_id) || !secretRef) {
    return false;
  }

  const secretProvider = await getSecretProviderInstance();
  return Boolean(normalize(await secretProvider.getTenantSecret(tenant, secretRef)));
}

export async function resolveTeamsBotConnectorStatus(params: {
  knex: any;
  tenant: string;
}): Promise<TeamsBotConnectorStatus> {
  const source = teamsBotCredentialSource();
  if (isBotConnectorConfiguredFromEnv()) {
    return { configured: true, source };
  }
  if (source === 'env') {
    return { configured: false, source };
  }
  return { configured: await isConfiguredFromSelectedProfile(params.knex, params.tenant), source };
}
