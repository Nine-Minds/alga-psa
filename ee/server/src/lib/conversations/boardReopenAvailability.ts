import { admits } from '@alga-psa/core/capability';
import { isTicketConversationsProAvailable } from '@alga-psa/licensing';

export async function canConfigureEmailConversationReopen(tenant: string): Promise<boolean> {
  if (!(await admits('ticket-conversations', tenant)).admitted) return false;
  return isTicketConversationsProAvailable(tenant).catch(() => false);
}
