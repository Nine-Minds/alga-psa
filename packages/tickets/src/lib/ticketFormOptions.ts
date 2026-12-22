import { sanitizeUserForResponse } from '@alga-psa/types';
import type { IUser } from '@alga-psa/types';
import type { AssignabilityMark } from './assignableAgents';

/**
 * The user fields required by the ticket form's assignee and user pickers. `assignable` is set by
 * `markAssignableAgents` (false for a person a seat technician may see but not assign to).
 */
export type TicketFormUserOption =
  Pick<IUser, 'user_id' | 'first_name' | 'last_name' | 'icon' | 'tenant' | 'user_type' | 'is_inactive'> & AssignabilityMark;

export function toTicketFormUserOption(row: Record<string, unknown>): TicketFormUserOption {
  const safeUser = sanitizeUserForResponse(row);
  return {
    user_id: safeUser.user_id,
    first_name: safeUser.first_name,
    last_name: safeUser.last_name,
    icon: safeUser.icon,
    tenant: safeUser.tenant,
    user_type: safeUser.user_type,
    is_inactive: safeUser.is_inactive,
  };
}
