import { DEFAULT_CLIENT_PORTAL_CONFIG } from '@alga-psa/types';
import { clientPortalConfigSchema } from '../schemas/project.schemas';

/** The portal settings as they mean, whatever keys are spelled out or whatever order task fields were ticked in. */
function portalSettings(config: unknown): string {
  const settings = clientPortalConfigSchema.parse(config);
  return JSON.stringify({ ...settings, visible_task_fields: [...settings.visible_task_fields].sort() });
}

/**
 * The fields an app creation form actually chose. Forms send every key, so a value counts only if it differs from
 * what the server stores when the field is left out: nothing, except for the values given in `defaults`.
 */
export function submittedProjectFields(
  input: Record<string, unknown>,
  defaults: { status?: string },
): string[] {
  const stored: Record<string, unknown> = { is_inactive: false, status: defaults.status };
  return Object.entries(input).filter(([field, value]) => {
    if (value === undefined || value === null || value === '') return false;
    if (field === 'client_portal_config') {
      return portalSettings(value) !== portalSettings(DEFAULT_CLIENT_PORTAL_CONFIG);
    }
    return value !== stored[field];
  }).map(([field]) => field);
}
